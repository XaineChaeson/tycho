// Minimal SQLite storage for Desktop client identities (per-device `setting` rows keyed by
// `desktop_client:<install_id>` with transparent legacy `setting.desktop_clients` migration —
// zero silent truncation cap and clean swap point for WP0's v72 `desktop_client` table),
// Console session ↔ Desktop installation bindings, atomic revocation (sessions + node token),
// indexed per-message / per-input verified origin reads, and task machine_uid pins.
// Stays on v71 schema here so WP0 stays the single owner of v72 DDL migrations.
import {
  isValidInstallId,
  parseVerifiedOriginSnapshot,
  type DesktopClientRecord,
  type VerifiedOriginSnapshot,
} from '../shared/client-device.ts';
import { nowIso, writeChange, type Db } from './db.ts';
import { ulid } from './ids.ts';

const CONSOLE_SESSIONS_KEY = 'console_sessions';
const LEGACY_DESKTOP_CLIENTS_KEY = 'desktop_clients';
const DESKTOP_CLIENT_KEY_PREFIX = 'desktop_client:';

export interface DesktopRevokeResult {
  record: DesktopClientRecord;
  revokedSessionIds: string[];
  revokedMachineId: string | null;
}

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
  db.run(
    `INSERT INTO setting (id, created_at, key, value_json) VALUES (?, ?, ?, ?)
     ON CONFLICT (key) DO UPDATE SET value_json = excluded.value_json`,
    ulid(),
    nowIso(),
    key,
    JSON.stringify(value),
  );
}

export function createDesktopLedgerStore(db: Db, write: <T>(fn: () => T) => T) {
  const listConsoleSessions = (): StoredConsoleSession[] =>
    readJsonSetting<StoredConsoleSession[]>(db, CONSOLE_SESSIONS_KEY, []);

  const isDesktopClientRecord = (item: unknown): item is DesktopClientRecord => (
    Boolean(item)
    && typeof item === 'object'
    && isValidInstallId((item as DesktopClientRecord).install_id)
    && typeof (item as DesktopClientRecord).secret_hash === 'string'
  );

  const clientKey = (installId: string): string => `${DESKTOP_CLIENT_KEY_PREFIX}${installId}`;

  const readLegacyDesktopClients = (): DesktopClientRecord[] => {
    const raw = readJsonSetting<unknown>(db, LEGACY_DESKTOP_CLIENTS_KEY, []);
    if (!Array.isArray(raw)) return [];
    return raw.filter(isDesktopClientRecord);
  };

  // Transparently promotes any v1 legacy array rows into per-device `desktop_client:<id>` rows
  // inside an active write transaction so no device (especially revoked devices) is ever evicted.
  const migrateLegacyClientsInTx = (): void => {
    const legacyRow = db.get<{ value_json: string }>('SELECT value_json FROM setting WHERE key = ?', LEGACY_DESKTOP_CLIENTS_KEY);
    if (!legacyRow) return;
    let parsed: unknown;
    try { parsed = JSON.parse(legacyRow.value_json); } catch { parsed = []; }
    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        if (!isDesktopClientRecord(item)) continue;
        const key = clientKey(item.install_id);
        if (!db.get<{ key: string }>('SELECT key FROM setting WHERE key = ?', key)) {
          writeJsonSetting(db, key, item);
        }
      }
    }
    db.run('DELETE FROM setting WHERE key = ?', LEGACY_DESKTOP_CLIENTS_KEY);
  };

  const listDesktopClients = (): DesktopClientRecord[] => {
    const byId = new Map<string, DesktopClientRecord>();
    for (const item of readLegacyDesktopClients()) byId.set(item.install_id, item);
    const rows = db.all<{ value_json: string }>(
      `SELECT value_json FROM setting WHERE key GLOB ?`,
      `${DESKTOP_CLIENT_KEY_PREFIX}*`,
    );
    for (const row of rows) {
      try {
        const parsed: unknown = JSON.parse(row.value_json);
        if (isDesktopClientRecord(parsed)) byId.set(parsed.install_id, parsed);
      } catch {
        // Ignore malformed row; never crash enumeration.
      }
    }
    return [...byId.values()];
  };

  const getDesktopClient = (installId: string): DesktopClientRecord | undefined => {
    if (!isValidInstallId(installId)) return undefined;
    const direct = readJsonSetting<unknown>(db, clientKey(installId), null);
    if (isDesktopClientRecord(direct)) return direct;
    return readLegacyDesktopClients().find((each) => each.install_id === installId);
  };

  const saveDesktopClientRecord = (record: DesktopClientRecord): void => {
    migrateLegacyClientsInTx();
    writeJsonSetting(db, clientKey(record.install_id), record);
  };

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

    getDesktopClient,

    // Atomically upserts the Desktop client record AND binds it to the still-live Console session.
    // Returns false if the session disappeared before commit (e.g. concurrent logout/revoke).
    // Refuses to silently overwrite a session already bound to a different installation or resurrect
    // a revoked installation even under concurrent writes.
    upsertAndBindDesktopClient(
      sessionId: string,
      record: DesktopClientRecord,
      boundAt: string,
      ctx: StoreCtx,
    ): { ok: true } | { ok: false; reason: 'session_missing' | 'session_already_bound' | 'device_revoked' } {
      return write(() => {
        const sessions = listConsoleSessions();
        const target = sessions.find((each) => each.id === sessionId);
        if (!target) return { ok: false, reason: 'session_missing' };
        if (target.desktop_install_id && target.desktop_install_id !== record.install_id) {
          return { ok: false, reason: 'session_already_bound' };
        }
        const existing = getDesktopClient(record.install_id);
        if (existing && existing.revoked_at !== null) {
          return { ok: false, reason: 'device_revoked' };
        }
        saveDesktopClientRecord(record);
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
        return { ok: true };
      });
    },

    updateDesktopClient(
      installId: string,
      patch: Partial<Pick<DesktopClientRecord, 'machine_uid' | 'execution_opt_in' | 'revoked_at' | 'last_seen_at' | 'device_label' | 'app_version'>>,
      auditAction: string,
      auditDetail: Record<string, unknown>,
      ctx: StoreCtx,
    ): DesktopClientRecord | undefined {
      return write(() => {
        const existing = getDesktopClient(installId);
        if (!existing) return undefined;
        const updated: DesktopClientRecord = { ...existing, ...patch };
        saveDesktopClientRecord(updated);
        writeChange(db, auditAction, ctx, {}, { install_id: installId, ...auditDetail });
        return updated;
      });
    },

    // O-01 atomic one-way revocation:
    // 1. Permanently marks the Desktop installation `revoked_at = at` (never evicted or resurrected).
    // 2. Deletes ALL Console sessions bound to this installation (`console.logout` audit).
    // 3. Voids any linked active machine's `token_hash` + sets `left_at` (`machine.revoke` audit).
    revokeDesktopClient(installId: string, at: string, ctx: StoreCtx): DesktopRevokeResult | undefined {
      return write(() => {
        const existing = getDesktopClient(installId);
        if (!existing) return undefined;
        const linkedMachineUid = existing.machine_uid;
        const updated: DesktopClientRecord = {
          ...existing,
          execution_opt_in: false,
          machine_uid: null,
          revoked_at: existing.revoked_at ?? at,
          last_seen_at: at,
        };
        saveDesktopClientRecord(updated);

        // Invalidate ALL Console sessions bound to this revoked Desktop installation.
        const sessions = listConsoleSessions();
        const revokedSessionIds: string[] = [];
        const remainingSessions: StoredConsoleSession[] = [];
        for (const session of sessions) {
          if (session.desktop_install_id === installId) {
            revokedSessionIds.push(session.id);
            writeChange(db, 'console.logout', ctx, {}, {
              session_id: session.id,
              device: session.device ?? '未知设备',
              entry: session.outside ? 'outside' : 'inside',
              desktop_install_id: installId,
              reason: 'desktop_client_revoked',
            });
          } else {
            remainingSessions.push(session);
          }
        }
        if (revokedSessionIds.length > 0) {
          writeJsonSetting(db, CONSOLE_SESSIONS_KEY, remainingSessions);
        }

        // Void the linked active machine's node_token immediately so its next poll/status fails 401.
        let revokedMachineId: string | null = null;
        if (linkedMachineUid) {
          const machine = db.get<{ id: string; uid: string; node_id: string }>(
            'SELECT id, uid, node_id FROM machine WHERE uid = ? AND left_at IS NULL',
            linkedMachineUid,
          );
          if (machine) {
            db.run(
              `UPDATE machine SET token_hash = NULL, left_at = ?, left_reason = 'revoked',
                 drain_at = COALESCE(drain_at, ?), updated_at = ? WHERE uid = ? AND left_at IS NULL`,
              at, at, at, linkedMachineUid,
            );
            revokedMachineId = machine.id;
            writeChange(db, 'machine.revoke', ctx, {}, {
              machine_id: machine.id,
              machine_uid: machine.uid,
              at,
              desktop_install_id: installId,
              reason: 'desktop_client_revoked',
            });
          }
        }

        writeChange(db, 'desktop_client.revoke', ctx, {}, {
          install_id: installId,
          revoked_sessions: revokedSessionIds.length,
          ...(revokedMachineId ? { revoked_machine_id: revokedMachineId } : {}),
        });
        return { record: updated, revokedSessionIds, revokedMachineId };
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
