// Authoritative v72 SQLite storage for Desktop client registrations (`desktop_client` table with
// SQLite `desktop_no_rebind` trigger), Console session ↔ Desktop installation bindings, atomic
// one-way revocation (sessions + device + linked node token), and first-class v72 per-message /
// per-input verified origin columns (`message.origin_json` / `input.origin_json`, with read-only
// fallback to historical pre-v72 `change.detail_json` entries).
import { createHmac, timingSafeEqual } from 'node:crypto';
import {
  parseVerifiedOriginSnapshot,
  type DesktopClient,
  type DesktopClientRecord,
  type VerifiedOriginSnapshot,
} from '../shared/client-device.ts';
import { nowIso, writeChange, type Db } from './db.ts';
import { ulid } from './ids.ts';

const CONSOLE_SESSIONS_KEY = 'console_sessions';
export const DEFAULT_DESKTOP_HOST_ID = 'local';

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
  desktop_unverified?: boolean;
}

export interface StoreCtx {
  actor: string;
  messageId?: string;
  toolCallId?: string;
}

interface DesktopClientRow {
  install_id: string;
  host_id: string;
  public_key: string;
  name: string;
  platform: string;
  created_at: string;
  last_seen_at: string | null;
  execution_opt_in: number;
  machine_uid: string | null;
  node_id: string | null;
  revoked_at: string | null;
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

// WP0 canonical `ledger.desktopStore` + full v72 operational Desktop/Origin persistence.
// Zero `setting` storage bypass for desktop devices and zero `change('task.machine_pin')` bypass.
export function desktopStore(db: Db, write: <T>(fn: () => T) => T = (fn) => db.transaction(fn)) {
  // Volatile display-only metadata (`arch`, `app_version`) refreshed on bind; never used for trust or auth.
  const displayMeta = new Map<string, { arch: string; app_version: string }>();

  const listConsoleSessions = (): StoredConsoleSession[] =>
    readJsonSetting<StoredConsoleSession[]>(db, CONSOLE_SESSIONS_KEY, []);

  const toRecord = (row: DesktopClientRow): DesktopClientRecord => {
    const meta = displayMeta.get(row.install_id);
    return {
      host_id: row.host_id,
      install_id: row.install_id,
      secret_hash: row.public_key,
      device_label: row.name,
      platform: row.platform,
      arch: meta?.arch ?? 'unknown',
      app_version: meta?.app_version ?? '0.0.0',
      machine_uid: row.machine_uid,
      node_id: row.node_id,
      execution_opt_in: row.execution_opt_in === 1,
      created_at: row.created_at,
      last_seen_at: row.last_seen_at ?? row.created_at,
      revoked_at: row.revoked_at,
    };
  };

  const getPublic = (hostId: string, installId: string): DesktopClient | undefined => {
    const row = db.get<Omit<DesktopClient, 'execution_opt_in'> & { execution_opt_in: number }>(
      `SELECT host_id, install_id, name, platform, created_at, last_seen_at,
              execution_opt_in, machine_uid, node_id, revoked_at
       FROM desktop_client WHERE host_id = ? AND install_id = ?`,
      hostId,
      installId,
    );
    return row && { ...row, execution_opt_in: row.execution_opt_in === 1 };
  };

  // Public read-only query (strictly omits `public_key`) for machine retirement / #226 preview reuse.
  const listByMachineUid = (machineUid: string, hostId = DEFAULT_DESKTOP_HOST_ID): DesktopClient[] =>
    db.all<Omit<DesktopClient, 'execution_opt_in'> & { execution_opt_in: number }>(
      `SELECT host_id, install_id, name, platform, created_at, last_seen_at,
              execution_opt_in, machine_uid, node_id, revoked_at
       FROM desktop_client
       WHERE host_id = ? AND machine_uid = ? AND revoked_at IS NULL
       ORDER BY created_at ASC`,
      hostId,
      machineUid,
    ).map((row) => ({ ...row, execution_opt_in: row.execution_opt_in === 1 }));

  const getDesktopClient = (installId: string, hostId = DEFAULT_DESKTOP_HOST_ID): DesktopClientRecord | undefined => {
    const row = db.get<DesktopClientRow>(
      `SELECT install_id, host_id, public_key, name, platform, created_at, last_seen_at,
              execution_opt_in, machine_uid, node_id, revoked_at
       FROM desktop_client WHERE host_id = ? AND install_id = ?`,
      hostId,
      installId,
    );
    return row ? toRecord(row) : undefined;
  };

  const listDesktopClients = (hostId = DEFAULT_DESKTOP_HOST_ID): DesktopClientRecord[] =>
    db.all<DesktopClientRow>(
      `SELECT install_id, host_id, public_key, name, platform, created_at, last_seen_at,
              execution_opt_in, machine_uid, node_id, revoked_at
       FROM desktop_client WHERE host_id = ?`,
      hostId,
    ).map(toRecord);

  return {
    // Keep the verifier inside the store. Neither a bearer nor its hash leaves the trust boundary.
    verifyNodeProof(nodeId: string, installId: string, ticket: string, proof: string, managed: boolean): string | undefined {
      const row = db.get<{ uid: string; token_hash: string }>(
        `SELECT uid, token_hash FROM machine WHERE node_id = ? AND token_hash IS NOT NULL
         AND left_at IS NULL AND pool_id IS NULL AND ephemeral = 0`, nodeId);
      if (!row || !/^[a-f0-9]{64}$/.test(proof)) return undefined;
      const expected = createHmac('sha256', row.token_hash)
        .update(`tycho-${managed ? 'managed' : 'cli'}-v1:${ticket}:${installId}:${nodeId}`).digest();
      return timingSafeEqual(expected, Buffer.from(proof, 'hex')) ? row.uid : undefined;
    },

    // WP0 canonical public reads — strictly omit `public_key`!
    get: getPublic,
    listByMachineUid,
    listConsoleSessions,

    addConsoleSession(session: StoredConsoleSession, ctx: StoreCtx, expiredBefore: string): void {
      write(() => {
        const live = listConsoleSessions().filter(
          (each) =>
            (each.last_used_at ?? each.created_at) > expiredBefore &&
            (each.expires_at === undefined || each.expires_at > session.created_at),
        );
        writeJsonSetting(db, CONSOLE_SESSIONS_KEY, [...live, session]);
        writeChange(db, 'console.login', ctx, {}, { session_id: session.id });
      });
    },

    // Display data like touchRun: no change row, and a failure is the caller's to ignore.
    touchConsoleSession(id: string, at: string, usageOnly = false): void {
      write(() => {
        const sessions = listConsoleSessions();
        writeJsonSetting(
          db,
          CONSOLE_SESSIONS_KEY,
          sessions.map((session) =>
            session.id === id ? { ...session, last_used_at: at, ...(usageOnly ? {} : { last_seen_at: at }) } : session,
          ),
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
        writeJsonSetting(
          db,
          CONSOLE_SESSIONS_KEY,
          sessions.filter((session) => !removed.has(session.id)),
        );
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

    upsertAndBindDesktopClient(
      sessionId: string,
      record: DesktopClientRecord,
      at: string,
      ctx: StoreCtx,
      hostId = record.host_id ?? DEFAULT_DESKTOP_HOST_ID,
      discovery?: { uid?: string; managed: boolean },
    ): { ok: true; record: DesktopClientRecord } | { ok: false; reason: 'session_missing' | 'session_already_bound' | 'device_revoked' | 'duplicate_key' } {
      return write(() => {
        const sessions = listConsoleSessions();
        const idx = sessions.findIndex((each) => each.id === sessionId);
        if (idx < 0) return { ok: false as const, reason: 'session_missing' as const };
        const currentSession = sessions[idx]!;
        if (currentSession.desktop_install_id && currentSession.desktop_install_id !== record.install_id) {
          return { ok: false as const, reason: 'session_already_bound' as const };
        }

        const existingByInstall = db.get<DesktopClientRow>(
          `SELECT install_id, host_id, public_key, name, platform, created_at, last_seen_at,
                  execution_opt_in, machine_uid, node_id, revoked_at
           FROM desktop_client WHERE install_id = ?`,
          record.install_id,
        );
        if (existingByInstall) {
          // O-01: one-way revocation (also enforced by SQLite `desktop_no_rebind` trigger) and host isolation.
          if (existingByInstall.revoked_at !== null || existingByInstall.host_id !== hostId) {
            return { ok: false as const, reason: 'device_revoked' as const };
          }
          try {
            db.run(
              `UPDATE desktop_client SET name = ?, platform = ?, last_seen_at = ?
               WHERE host_id = ? AND install_id = ?`,
              record.device_label,
              record.platform,
              at,
              hostId,
              record.install_id,
            );
          } catch (err) {
            if (String((err as Error)?.message ?? '').includes('DEVICE_REVOKED')) {
              return { ok: false as const, reason: 'device_revoked' as const };
            }
            throw err;
          }
        } else {
          try {
            db.run(
              `INSERT INTO desktop_client
                 (install_id, host_id, public_key, name, platform, created_at, last_seen_at,
                  execution_opt_in, machine_uid, node_id, revoked_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, 0, NULL, NULL, NULL)`,
              record.install_id,
              hostId,
              record.secret_hash,
              record.device_label,
              record.platform,
              record.created_at,
              at,
            );
          } catch (err) {
            if (String((err as Error)?.message ?? '').includes('UNIQUE')) {
              return { ok: false as const, reason: 'duplicate_key' as const };
            }
            throw err;
          }
        }

        displayMeta.set(record.install_id, { arch: record.arch, app_version: record.app_version });

        const nextSessions = sessions.slice();
        nextSessions[idx] = {
          ...currentSession,
          desktop_install_id: record.install_id,
          desktop_bound_at: at,
          desktop_unverified: discovery
            ? Boolean(record.machine_uid && discovery.uid !== record.machine_uid)
            : currentSession.desktop_unverified,
          last_seen_at: at,
        };
        writeJsonSetting(db, CONSOLE_SESSIONS_KEY, nextSessions);

        writeChange(db, 'desktop_client.bind', ctx, {}, {
          install_id: record.install_id,
          host_id: hostId,
          session_id: sessionId,
          ...(discovery?.uid && !discovery.managed && discovery.uid === record.machine_uid ? { external_cli_uid: discovery.uid } : {}),
          device_label: record.device_label,
          platform: record.platform,
        });
        const saved = getDesktopClient(record.install_id, hostId)!;
        return { ok: true as const, record: saved };
      });
    },

    updateDesktopClient(
      installId: string,
      patch: Partial<Pick<DesktopClientRecord, 'device_label' | 'platform' | 'arch' | 'app_version' | 'machine_uid' | 'node_id' | 'execution_opt_in' | 'last_seen_at'>>,
      action: string,
      detail: Record<string, unknown>,
      ctx: StoreCtx,
      hostId = DEFAULT_DESKTOP_HOST_ID,
    ): DesktopClientRecord | undefined {
      return write(() => {
        const current = getDesktopClient(installId, hostId);
        if (!current || current.revoked_at !== null) return undefined;

        const nextOptIn = patch.execution_opt_in !== undefined ? patch.execution_opt_in : current.execution_opt_in;
        let nextMachineUid = patch.machine_uid !== undefined ? patch.machine_uid : current.machine_uid;
        let nextNodeId = patch.node_id !== undefined ? patch.node_id : (current.node_id ?? null);
        // Satisfy v72 CHECK ((machine_uid IS NULL) = (node_id IS NULL)) AND (machine_uid IS NULL OR execution_opt_in = 1).
        if (!nextOptIn || nextMachineUid === null || nextNodeId === null) {
          nextMachineUid = null;
          nextNodeId = null;
        }
        const nextLabel = patch.device_label ?? current.device_label;
        const nextPlatform = patch.platform ?? current.platform;
        const nextLastSeen = patch.last_seen_at ?? current.last_seen_at;

        db.run(
          `UPDATE desktop_client
           SET name = ?, platform = ?, last_seen_at = ?, execution_opt_in = ?, machine_uid = ?, node_id = ?
           WHERE host_id = ? AND install_id = ?`,
          nextLabel,
          nextPlatform,
          nextLastSeen,
          nextOptIn ? 1 : 0,
          nextMachineUid,
          nextNodeId,
          hostId,
          installId,
        );

        if (patch.arch !== undefined || patch.app_version !== undefined) {
          displayMeta.set(installId, {
            arch: patch.arch ?? current.arch,
            app_version: patch.app_version ?? current.app_version,
          });
        }

        writeChange(db, action, ctx, {}, { install_id: installId, ...detail });
        return getDesktopClient(installId, hostId);
      });
    },

    // O-01: One-way atomic revocation in v72 `desktop_client` — permanently sets `revoked_at`
    // (locked forever by SQLite `desktop_no_rebind`), deletes ALL Console sessions bound to this
    // installation, and voids the linked managed machine's `node_token` so neither sessions nor
    // local node credentials survive revocation.
    revokeDesktopClient(
      installId: string,
      at: string,
      ctx: StoreCtx,
      hostId = DEFAULT_DESKTOP_HOST_ID,
    ): DesktopRevokeResult | undefined {
      return write(() => {
        const current = getDesktopClient(installId, hostId);
        if (!current) return undefined;
        // A verified CLI registration has an independent lifecycle, including after a Host restart.
        // The immutable registration UID prevents inheritance by a replacement with the same name.
        const external = current.machine_uid && db.get(
          `SELECT 1 FROM change WHERE action IN ('desktop_client.link_machine', 'desktop_client.bind')
           AND json_extract(detail_json, '$.external_cli_uid') = ? LIMIT 1`, current.machine_uid);
        const linkedMachineUid = external ? null : current.machine_uid;

        if (current.revoked_at === null) {
          db.run(
            `UPDATE desktop_client
             SET revoked_at = ?, execution_opt_in = 0, machine_uid = NULL, node_id = NULL, last_seen_at = ?
             WHERE host_id = ? AND install_id = ?`,
            at,
            at,
            hostId,
            installId,
          );
        }

        const sessions = listConsoleSessions();
        const revokedSessionIds: string[] = [];
        const remaining: StoredConsoleSession[] = [];
        for (const sess of sessions) {
          if (sess.desktop_install_id === installId) {
            revokedSessionIds.push(sess.id);
          } else {
            remaining.push(sess);
          }
        }
        if (revokedSessionIds.length > 0) {
          writeJsonSetting(db, CONSOLE_SESSIONS_KEY, remaining);
          for (const sid of revokedSessionIds) {
            writeChange(db, 'console.logout', ctx, {}, {
              id: sid,
              reason: 'desktop_client_revoked',
              desktop_install_id: installId,
            });
          }
        }

        let revokedMachineId: string | null = null;
        if (linkedMachineUid) {
          const machine = db.get<{ uid: string; id: string; left_at: string | null; ephemeral: number; pool_id: string | null }>(
            `SELECT uid, id, left_at, ephemeral, pool_id FROM machine WHERE uid = ?`,
            linkedMachineUid,
          );
          if (machine && machine.left_at === null && machine.ephemeral === 0 && machine.pool_id === null) {
            db.run(
              `UPDATE machine SET token_hash = NULL, left_at = ?, left_reason = 'revoked',
                 drain_at = COALESCE(drain_at, ?), updated_at = ? WHERE uid = ? AND left_at IS NULL`,
              at,
              at,
              at,
              linkedMachineUid,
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
          host_id: hostId,
          revoked_sessions: revokedSessionIds.length,
          ...(revokedMachineId ? { revoked_machine_id: revokedMachineId } : {}),
        });
        const updated = getDesktopClient(installId, hostId)!;
        return { record: updated, revokedSessionIds, revokedMachineId };
      });
    },

    // Persists verified origin directly into v72 `message.origin_json` inside the receiving transaction.
    writeMessageOrigin(messageId: string, origin: VerifiedOriginSnapshot | undefined): void {
      if (!origin) return;
      db.run('UPDATE message SET origin_json = ? WHERE id = ?', JSON.stringify(origin), messageId);
    },

    // Persists verified origin directly into v72 `input.origin_json` inside the accepting transaction.
    writeInputOrigin(inputId: string, origin: VerifiedOriginSnapshot | undefined): void {
      if (!origin) return;
      db.run('UPDATE input SET origin_json = ? WHERE id = ?', JSON.stringify(origin), inputId);
    },

    // Reads v72 `message.origin_json` first; falls back read-only to historical pre-v72 `change` rows
    // ONLY when `origin_json` is NULL (preserving full compatibility with upgraded ledgers).
    readMessageOrigins(messageIds: readonly string[]): Map<string, VerifiedOriginSnapshot> {
      const out = new Map<string, VerifiedOriginSnapshot>();
      if (messageIds.length === 0) return out;
      const unique = [...new Set(messageIds)];
      const missing: string[] = [];
      for (let i = 0; i < unique.length; i += 200) {
        const chunk = unique.slice(i, i + 200);
        const placeholders = chunk.map(() => '?').join(', ');
        const rows = db.all<{ id: string; origin_json: string | null }>(
          `SELECT id, origin_json FROM message WHERE id IN (${placeholders})`,
          ...chunk,
        );
        const seen = new Set<string>();
        for (const row of rows) {
          seen.add(row.id);
          if (!row.origin_json) {
            missing.push(row.id);
            continue;
          }
          try {
            const parsed = parseVerifiedOriginSnapshot(JSON.parse(row.origin_json));
            if (parsed) out.set(row.id, parsed);
          } catch {
            // Malformed JSON resolves as unknown rather than crashing read.
          }
        }
        for (const id of chunk) {
          if (!seen.has(id)) missing.push(id);
        }
      }
      if (missing.length === 0) return out;
      for (let i = 0; i < missing.length; i += 200) {
        const chunk = missing.slice(i, i + 200);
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
            // Ignore malformed pre-v72 historical detail.
          }
        }
      }
      return out;
    },

    // Reads v72 `input.origin_json` first; falls back read-only to pre-v72 `change` entries when NULL.
    // Callers that already fetched full `InputRow` rows via `listInputs` may pass `existingRows` to
    // avoid a redundant full scan of `input` while keeping identical null/malformed/legacy semantics.
    readTaskInputOrigins(
      taskId: string,
      existingRows?: readonly { id: string; origin_json?: string | null }[],
    ): Map<string, VerifiedOriginSnapshot> {
      const out = new Map<string, VerifiedOriginSnapshot>();
      const rows = existingRows ?? db.all<{ id: string; origin_json: string | null }>(
        `SELECT id, origin_json FROM input WHERE task_id = ? ORDER BY rowid ASC`,
        taskId,
      );
      let hasNullOrigin = false;
      for (const row of rows) {
        if (!row.origin_json) {
          hasNullOrigin = true;
          continue;
        }
        try {
          const parsed = parseVerifiedOriginSnapshot(JSON.parse(row.origin_json));
          if (parsed) out.set(row.id, parsed);
        } catch {
          // Malformed JSON resolves as unknown.
        }
      }
      if (!hasNullOrigin) return out;
      const legacyRows = db.all<{ input_id: string | null; origin_json: string | null }>(
        `SELECT json_extract(detail_json, '$.input_id') AS input_id,
                json_extract(detail_json, '$.sender_origin') AS origin_json
         FROM change
         WHERE task_id = ? AND action IN ('input.add', 'task.continue', 'task.rework')
         ORDER BY seq ASC`,
        taskId,
      );
      for (const row of legacyRows) {
        if (!row.input_id || out.has(row.input_id) || !row.origin_json) continue;
        try {
          const parsed = parseVerifiedOriginSnapshot(JSON.parse(row.origin_json));
          if (parsed) out.set(row.input_id, parsed);
        } catch {
          // Ignore malformed historical rows.
        }
      }
      return out;
    },
  };
}

export const createDesktopLedgerStore = desktopStore;
export type DesktopLedgerStore = ReturnType<typeof desktopStore>;
