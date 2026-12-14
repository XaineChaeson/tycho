// Minimal SQLite storage for Desktop client identities (`setting.desktop_clients`),
// Console session ↔ Desktop installation bindings (on `setting.console_sessions`),
// indexed per-message / per-input verified origin reads, and task machine_uid pins.
// Uses existing v71 `setting` and `change` tables — zero second machine registry and
// zero DDL migration, preserving clean instant rollback to v1.6.4.
import {
  isValidInstallId,
  parseVerifiedOriginSnapshot,
  type DesktopClientRecord,
  type VerifiedOriginSnapshot,
} from '../shared/client-device.ts';
import { nowIso, writeChange, type Db } from './db.ts';
import { ulid } from './ids.ts';

const CONSOLE_SESSIONS_KEY = 'console_sessions';
const DESKTOP_CLIENTS_KEY = 'desktop_clients';
const MAX_DESKTOP_CLIENTS = 200;

export interface StoredConsoleSession {
  id: string;
  created_at: string;
  last_seen_at: string;
  outside?: true;
  device?: string;
  method?: 'link' | 'device' | 'wecom' | 'weixin' | 'passphrase';
  expires_at?: string;
  last_used_at?: string;
  // Server-verified Desktop installation bound to this Console session; cleared automatically
  // whenever the session is removed on logout, revoke, or expiry.
  desktop_install_id?: string;
  desktop_bound_at?: string;
}

export interface StoreCtx {
  actor: string;
  messageId?: string;
  toolCallId?: string;
}

export interface TaskMachinePin {
  machine_id: string | null;
  machine_uid: string | null;
}

function readJsonSetting<T>(db: Db, key: string, fallback: T): T {
  const row = db.get<{ value_json: string }>('SELECT value_json FROM setting WHERE key = ?', key);
  if (!row) return fallback;
  try {
    return JSON.parse(row.value_json) as T;
  } catch {
    return fallback;
  }
}

function writeJsonSetting(db: Db, key: string, value: unknown): void {
  const json = JSON.stringify(value);
  const existing = db.get<{ id: string }>('SELECT id FROM setting WHERE key = ?', key);
  if (existing) {
    db.run('UPDATE setting SET value_json = ? WHERE key = ?', json, key);
  } else {
    db.run('INSERT INTO setting (id, created_at, key, value_json) VALUES (?, ?, ?, ?)', ulid(), nowIso(), key, json);
  }
}

export function createDesktopLedgerStore(db: Db, write: <T>(fn: () => T) => T) {
  const listConsoleSessions = (): StoredConsoleSession[] =>
    readJsonSetting<StoredConsoleSession[]>(db, CONSOLE_SESSIONS_KEY, []);

  const listDesktopClients = (): DesktopClientRecord[] => {
    const raw = readJsonSetting<unknown>(db, DESKTOP_CLIENTS_KEY, []);
    if (!Array.isArray(raw)) return [];
    return raw.filter((item): item is DesktopClientRecord => (
      Boolean(item)
      && typeof item === 'object'
      && isValidInstallId((item as DesktopClientRecord).install_id)
      && typeof (item as DesktopClientRecord).secret_hash === 'string'
    ));
  };

  function saveDesktopClients(records: DesktopClientRecord[]): void {
    // Keep bounded: prune oldest unlinked revoked/console-only records if above ceiling.
    let kept = records;
    if (kept.length > MAX_DESKTOP_CLIENTS) {
      kept = [...kept].sort((a, b) => {
        const aLinked = a.machine_uid ? 1 : 0;
        const bLinked = b.machine_uid ? 1 : 0;
        if (aLinked !== bLinked) return bLinked - aLinked;
        return b.last_seen_at.localeCompare(a.last_seen_at);
      }).slice(0, MAX_DESKTOP_CLIENTS);
    }
    writeJsonSetting(db, DESKTOP_CLIENTS_KEY, kept);
  }

  return {
    listConsoleSessions,

    addConsoleSession(session: StoredConsoleSession, ctx: StoreCtx, expiredBefore: string): void {
      write(() => {
        const live = listConsoleSessions().filter(
          (each) => (each.last_used_at ?? each.created_at) > expiredBefore
            && (each.expires_at === undefined || each.expires_at > session.created_at),
        );
        writeJsonSetting(db, CONSOLE_SESSIONS_KEY, [...live, session]);
        writeChange(db, 'console.login', ctx, {}, { session_id: session.id });
      });
    },

    touchConsoleSession(id: string, at: string, usageOnly = false): void {
      write(() => {
        const sessions = listConsoleSessions();
        writeJsonSetting(
          db,
          CONSOLE_SESSIONS_KEY,
          sessions.map((session) => (
            session.id === id
              ? { ...session, last_used_at: at, ...(usageOnly ? {} : { last_seen_at: at }) }
              : session
          )),
        );
      });
    },

    extendConsoleSession(id: string, expiresAt: string): void {
      write(() => {
        const sessions = listConsoleSessions();
        if (!sessions.some((session) => session.id === id)) return;
        writeJsonSetting(
          db,
          CONSOLE_SESSIONS_KEY,
          sessions.map((session) => (session.id === id ? { ...session, expires_at: expiresAt } : session)),
        );
      });
    },

    removeConsoleSessions(ids: readonly string[], ctx: StoreCtx): void {
      write(() => {
        const sessions = listConsoleSessions();
        const removed = new Set(ids);
        writeJsonSetting(db, CONSOLE_SESSIONS_KEY, sessions.filter((session) => !removed.has(session.id)));
        for (const session of sessions) {
          if (!removed.has(session.id)) continue;
          writeChange(db, 'console.logout', ctx, {}, {
            session_id: session.id,
            device: session.device ?? '未知设备',
            entry: session.outside ? 'outside' : 'inside',
            ...(session.desktop_install_id ? { desktop_install_id: session.desktop_install_id } : {}),
          });
        }
      });
    },

    listDesktopClients,

    getDesktopClient(installId: string): DesktopClientRecord | undefined {
      return listDesktopClients().find((each) => each.install_id === installId);
    },

    // Atomically upserts the Desktop client record AND binds it to the still-live Console session.
    // Returns false if the session disappeared before commit (e.g. concurrent logout/revoke).
    upsertAndBindDesktopClient(
      sessionId: string,
      record: DesktopClientRecord,
      boundAt: string,
      ctx: StoreCtx,
    ): boolean {
      return write(() => {
        const sessions = listConsoleSessions();
        const target = sessions.find((each) => each.id === sessionId);
        if (!target) return false;
        const clients = listDesktopClients();
        const exists = clients.some((each) => each.install_id === record.install_id);
        const nextClients = exists
          ? clients.map((each) => (each.install_id === record.install_id ? record : each))
          : [...clients, record];
        saveDesktopClients(nextClients);
        const nextSessions = sessions.map((each) => (
          each.id === sessionId
            ? { ...each, desktop_install_id: record.install_id, desktop_bound_at: boundAt }
            : each
        ));
        writeJsonSetting(db, CONSOLE_SESSIONS_KEY, nextSessions);
        writeChange(db, 'desktop_client.bind', ctx, {}, {
          install_id: record.install_id,
          session_id: sessionId,
          device_label: record.device_label,
          platform: record.platform,
          app_version: record.app_version,
        });
        return true;
      });
    },

    updateDesktopClient(
      installId: string,
      patch: Partial<Pick<DesktopClientRecord, 'machine_uid' | 'execution_opt_in' | 'revoked_at' | 'last_seen_at' | 'device_label' | 'app_version'>>,
      auditAction: string,
      auditDetail: Record<string, unknown>,
      ctx: StoreCtx,
      unbindSessions = false,
    ): DesktopClientRecord | undefined {
      return write(() => {
        const clients = listDesktopClients();
        const existing = clients.find((each) => each.install_id === installId);
        if (!existing) return undefined;
        const updated: DesktopClientRecord = { ...existing, ...patch };
        saveDesktopClients(clients.map((each) => (each.install_id === installId ? updated : each)));
        if (unbindSessions) {
          const sessions = listConsoleSessions();
          const nextSessions = sessions.map((session) => {
            if (session.desktop_install_id !== installId) return session;
            const copy = { ...session };
            delete copy.desktop_install_id;
            delete copy.desktop_bound_at;
            return copy;
          });
          writeJsonSetting(db, CONSOLE_SESSIONS_KEY, nextSessions);
        }
        writeChange(db, auditAction, ctx, {}, { install_id: installId, ...auditDetail });
        return updated;
      });
    },

    // Indexed lookup via `perf_change_by_action_at` (`action = 'message.receive'` bounded by min
    // message timestamp): `message.receive` stores `message_id` inside `detail_json`, keeping
    // `change.message_id` reserved for committed business effects.
    readMessageOrigins(messageIds: readonly string[]): Map<string, VerifiedOriginSnapshot> {
      const out = new Map<string, VerifiedOriginSnapshot>();
      if (messageIds.length === 0) return out;
      const unique = [...new Set(messageIds)];
      for (let i = 0; i < unique.length; i += 200) {
        const chunk = unique.slice(i, i + 200);
        const placeholders = chunk.map(() => '?').join(', ');
        const rows = db.all<{ message_id: string; origin_json: string | null }>(
          `SELECT json_extract(detail_json, '$.message_id') AS message_id,
                  json_extract(detail_json, '$.sender_origin') AS origin_json
           FROM change
           WHERE action = 'message.receive'
             AND at >= COALESCE((SELECT min(created_at) FROM message WHERE id IN (${placeholders})), '')
             AND json_extract(detail_json, '$.message_id') IN (${placeholders})
           ORDER BY seq ASC`,
          ...chunk,
          ...chunk,
        );
        for (const row of rows) {
          if (!row.message_id || out.has(row.message_id) || !row.origin_json) continue;
          try {
            const parsed = parseVerifiedOriginSnapshot(JSON.parse(row.origin_json));
            if (parsed) out.set(row.message_id, parsed);
          } catch {
            // Malformed historical detail is treated as unknown rather than throwing.
          }
        }
      }
      return out;
    },

    // Indexed lookup via `change_by_task_seq`: returns each Worker input's immutable send-time origin.
    readTaskInputOrigins(taskId: string): Map<string, VerifiedOriginSnapshot> {
      const out = new Map<string, VerifiedOriginSnapshot>();
      const rows = db.all<{ input_id: string | null; origin_json: string | null }>(
        `SELECT json_extract(detail_json, '$.input_id') AS input_id,
                json_extract(detail_json, '$.sender_origin') AS origin_json
         FROM change
         WHERE task_id = ? AND action IN ('input.add', 'task.continue', 'task.rework')
         ORDER BY seq ASC`,
        taskId,
      );
      for (const row of rows) {
        if (!row.input_id || out.has(row.input_id) || !row.origin_json) continue;
        try {
          const parsed = parseVerifiedOriginSnapshot(JSON.parse(row.origin_json));
          if (parsed) out.set(row.input_id, parsed);
        } catch {
          // Ignore malformed rows; missing origin resolves to unknown.
        }
      }
      return out;
    },

    // Immutable `machine_uid` pin associated with `task.machine_id` so deleting a machine and
    // re-joining a new installation under the same display name never silently inherits tasks.
    recordTaskMachinePin(taskId: string, machineId: string | null, machineUid: string | null, ctx: StoreCtx): void {
      writeChange(db, 'task.machine_pin', ctx, { taskId }, {
        machine_id: machineId,
        machine_uid: machineUid,
      });
    },

    readTaskMachinePin(taskId: string): TaskMachinePin | null {
      const row = db.get<{ detail_json: string }>(
        `SELECT detail_json FROM change WHERE task_id = ? AND action = 'task.machine_pin' ORDER BY seq DESC LIMIT 1`,
        taskId,
      );
      if (!row) return null;
      try {
        const parsed = JSON.parse(row.detail_json) as { machine_id?: unknown; machine_uid?: unknown };
        return {
          machine_id: typeof parsed.machine_id === 'string' ? parsed.machine_id : null,
          machine_uid: typeof parsed.machine_uid === 'string' ? parsed.machine_uid : null,
        };
      } catch {
        return null;
      }
    },
  };
}

export type DesktopLedgerStore = ReturnType<typeof createDesktopLedgerStore>;
