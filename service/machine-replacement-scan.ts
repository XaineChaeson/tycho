// Read-only ledger queries and batch reference scans for permanent-machine replacement
// and stale-registration discovery.
import { SKILL_REGISTRY_SETTING_KEY } from '../shared/skill-catalog.ts';
import { PENDING_MACHINE_UID, type Source, type TaskSource } from '../shared/sources.ts';
import type { MachineReferenceSummary, StaleRegistrationSummary } from '../shared/machine-replacement.ts';
import type { Db } from './db.ts';
import type { MachineRecord } from './ledger.ts';

export interface ProjectScanRow {
  id: string;
  name: string;
  archived_at: string | null;
  machines_json: string;
  sources_json: string;
  placement_mode: string;
  placement_machines_json: string;
  offline_policy: string;
  local_access: string;
  router_account: string | null;
  logins_json: string;
}

export interface LeadScanRow {
  id: string;
  project_id: string;
  name: string;
  state: string;
  placement_mode: string;
  placement_machines_json: string;
  offline_policy: string;
  local_access: string;
  router_account: string | null;
  default_machine_id: string | null;
}

export interface UnfinishedTaskScanRow {
  id: string;
  project_id: string | null;
  title: string;
  state: string;
  revision: number;
  source_json: string | null;
  machine_id: string | null;
  machine_uid: string | null;
  prefer_machine_id: string | null;
  login_id: string | null;
  review_of_json: string | null;
  last_run_machine_id: string | null;
  last_run_node_id: string | null;
  active_run_count: number;
  active_run_on_old: number;
}

export interface OldHistoryMeta {
  lastKnownName: string | null;
  lastKnownHost: string | null;
  deletedAt: string | null;
}

export function parseStringList(json: string): string[] {
  try {
    const parsed = JSON.parse(json) as unknown;
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

export function parseSourcesSafe(json: string): Source[] {
  try {
    const parsed = JSON.parse(json) as unknown;
    return Array.isArray(parsed) ? (parsed as Source[]) : [];
  } catch {
    return [];
  }
}

export function parseTaskSourceSafe(json: string | null): TaskSource | null {
  if (!json) return null;
  try {
    return JSON.parse(json) as TaskSource;
  } catch {
    return null;
  }
}

export function isPermanentActive(machine: MachineRecord): boolean {
  return machine.poolId === undefined && machine.ephemeral !== true && machine.leftAt === undefined;
}

export function dedupeStrings(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    if (!seen.has(value)) {
      seen.add(value);
      out.push(value);
    }
  }
  return out;
}

export function replaceUidInList(list: readonly string[], matchSet: ReadonlySet<string>, nextUid: string): string[] {
  return dedupeStrings(list.map((entry) => (matchSet.has(entry) ? nextUid : entry)));
}

export function removeUidFromList(list: readonly string[], matchSet: ReadonlySet<string>): string[] {
  return list.filter((entry) => !matchSet.has(entry));
}

export function hasAnyMatch(list: readonly string[], matchSet: ReadonlySet<string>): boolean {
  return list.some((entry) => matchSet.has(entry));
}

export function loadProjects(db: Db): ProjectScanRow[] {
  return db.all<ProjectScanRow>(
    `SELECT id, name, archived_at, machines_json, sources_json,
            placement_mode, placement_machines_json, offline_policy, local_access,
            router_account, logins_json
     FROM project ORDER BY rowid`,
  );
}

export function loadLeads(db: Db): LeadScanRow[] {
  return db.all<LeadScanRow>(
    `SELECT id, project_id, name, state,
            placement_mode, placement_machines_json, offline_policy, local_access,
            router_account, default_machine_id
     FROM project_lead WHERE state != 'retired' ORDER BY rowid`,
  );
}

export function desktopBindingsFor(db: Db, oldUid: string) {
  return db.all<{ host_id: string; install_id: string; node_id: string }>(
    `SELECT host_id, install_id, node_id FROM desktop_client
     WHERE machine_uid = ? AND revoked_at IS NULL ORDER BY install_id`,
    oldUid,
  );
}

// Finds historical machine_login IDs that belonged to an already-deleted `oldUid`
// and are no longer live in `account` or `machine_login` (so stale cleanup can clear
// dangling `router_account` references without touching any live account/login).
export function lookupDeletedLoginIdsForUid(db: Db, oldUid: string): Set<string> {
  const out = new Set<string>();
  const liveAccounts = new Set(db.all<{ id: string }>('SELECT id FROM account').map((r) => r.id));
  const liveLogins = new Set(db.all<{ id: string }>('SELECT id FROM machine_login').map((r) => r.id));

  // Direct UID match on `machine_login.delete` audit rows (written on retirement/deletion).
  const directRows = db.all<{ login_id: string | null }>(
    `SELECT json_extract(detail_json, '$.login_id') AS login_id
     FROM change
     WHERE action = 'machine_login.delete' AND json_valid(detail_json)
       AND json_extract(detail_json, '$.machine_uid') = ?`,
    oldUid,
  );
  for (const row of directRows) {
    if (row.login_id && !liveAccounts.has(row.login_id) && !liveLogins.has(row.login_id)) {
      out.add(row.login_id);
    }
  }

  // Fallback for pre-v72 `machine_login.delete` rows lacking `machine_uid`: match ONLY rows
  // recorded at the exact `machine.delete` timestamp & machine_id of this `oldUid`.
  const delRow = db.get<{ at: string; machine_id: string | null }>(
    `SELECT at, json_extract(detail_json, '$.machine_id') AS machine_id
     FROM change
     WHERE action = 'machine.delete' AND json_valid(detail_json)
       AND json_extract(detail_json, '$.machine_uid') = ?
     ORDER BY seq DESC LIMIT 1`,
    oldUid,
  );
  if (delRow?.machine_id) {
    const sameTxRows = db.all<{ login_id: string | null }>(
      `SELECT json_extract(detail_json, '$.login_id') AS login_id
       FROM change
       WHERE action = 'machine_login.delete' AND json_valid(detail_json)
         AND at = ? AND json_extract(detail_json, '$.machine_id') = ?`,
      delRow.at, delRow.machine_id,
    );
    for (const row of sameTxRows) {
      if (row.login_id && !liveAccounts.has(row.login_id) && !liveLogins.has(row.login_id)) {
        out.add(row.login_id);
      }
    }
  }
  return out;
}

export function countUndisposedOutputs(db: Db, oldUid: string, oldMachine: MachineRecord | undefined): number {
  const oldId = oldMachine?.id ?? '';
  const oldNodeId = oldMachine?.nodeId ?? '';
  return db.get<{ n: number }>(
    `SELECT COUNT(*) AS n FROM run
     WHERE state = 'ended'
       AND capture_result_json IS NOT NULL
       AND (
         NOT json_valid(capture_result_json)
         OR COALESCE(json_extract(capture_result_json, '$.disposition'), '') NOT IN ('adopted', 'not_adopted')
       )
       AND (
         (json_valid(snapshot_json) AND json_extract(snapshot_json, '$.machine_uid') = ?)
         OR (
           (NOT json_valid(snapshot_json) OR json_extract(snapshot_json, '$.machine_uid') IS NULL)
           AND ? != '' AND machine_id = ? AND (node_id IS NULL OR node_id = ?)
         )
       )`,
    oldUid, oldId, oldId, oldNodeId,
  )?.n ?? 0;
}

export function countPendingLeadStops(db: Db, oldUid: string, oldMachine: MachineRecord | undefined): number {
  const rows = db.all<{ value_json: string }>(
    `SELECT value_json FROM setting WHERE key GLOB 'lead_stop.*'`,
  );
  const now = Date.now();
  let count = 0;
  for (const row of rows) {
    try {
      const parsed = JSON.parse(row.value_json) as { machineUid?: string; machineId?: string; expiresAt?: number };
      if (typeof parsed.expiresAt === 'number' && parsed.expiresAt <= now) continue;
      if (parsed.machineUid === oldUid || (oldMachine && parsed.machineId === oldMachine.id)) {
        count += 1;
      }
    } catch {
      // Ignore malformed legacy stop rows.
    }
  }
  return count;
}

export function loadUnfinishedTasks(db: Db, oldUid: string, oldActive: MachineRecord | undefined): UnfinishedTaskScanRow[] {
  const oldId = oldActive?.id ?? '';
  const oldNodeId = oldActive?.nodeId ?? '';
  return db.all<UnfinishedTaskScanRow>(
    `SELECT t.id, t.project_id, t.title, t.state, t.revision, t.source_json,
            t.machine_id, t.machine_uid, t.prefer_machine_id, t.login_id, t.review_of_json,
            (SELECT r.machine_id FROM run r WHERE r.task_id = t.id AND r.machine_id IS NOT NULL ORDER BY r.rowid DESC LIMIT 1) AS last_run_machine_id,
            (SELECT r.node_id FROM run r WHERE r.task_id = t.id AND r.machine_id IS NOT NULL ORDER BY r.rowid DESC LIMIT 1) AS last_run_node_id,
            (SELECT count(*) FROM run r WHERE r.task_id = t.id AND r.state != 'ended') AS active_run_count,
            (SELECT count(*) FROM run r WHERE r.task_id = t.id AND r.state != 'ended'
              AND (
                (json_valid(r.snapshot_json) AND json_extract(r.snapshot_json, '$.machine_uid') = ?)
                OR (
                  (NOT json_valid(r.snapshot_json) OR json_extract(r.snapshot_json, '$.machine_uid') IS NULL)
                  AND ? != '' AND r.machine_id = ? AND (r.node_id IS NULL OR r.node_id = ?)
                )
              )) AS active_run_on_old
     FROM task t
     WHERE t.state NOT IN ('done', 'abandoned')
     ORDER BY t.rowid DESC`,
    oldUid, oldId, oldId, oldNodeId,
  );
}

export function skillBindingCountFor(db: Db, machineId: string): number {
  const row = db.get<{ value_json: string }>('SELECT value_json FROM setting WHERE key = ?', SKILL_REGISTRY_SETTING_KEY);
  if (!row) return 0;
  try {
    const raw = JSON.parse(row.value_json) as unknown;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return 0;
    let count = 0;
    for (const binding of Object.values(raw as Record<string, unknown>)) {
      if (binding && typeof binding === 'object'
        && Array.isArray((binding as { machine_ids?: unknown }).machine_ids)
        && ((binding as { machine_ids: unknown[] }).machine_ids).includes(machineId)) {
        count += 1;
      }
    }
    return count;
  } catch {
    return 0;
  }
}

export function readHostMachineUid(db: Db): string | null {
  const row = db.get<{ value_json: string }>('SELECT value_json FROM setting WHERE key = ?', 'host_machine_uid');
  if (!row) return null;
  try {
    const parsed = JSON.parse(row.value_json);
    return typeof parsed === 'string' && parsed.trim() ? parsed : null;
  } catch {
    return null;
  }
}

export function lookupHistoryMeta(db: Db, uids: readonly string[]): Map<string, OldHistoryMeta> {
  const out = new Map<string, OldHistoryMeta>();
  if (uids.length === 0) return out;
  const joinRows = db.all<{ machine_uid: string | null; machine_id: string | null; host: string | null }>(
    `SELECT json_extract(detail_json, '$.machine_uid') AS machine_uid,
            json_extract(detail_json, '$.machine_id') AS machine_id,
            json_extract(detail_json, '$.host') AS host
     FROM change
     WHERE action IN ('machine.join', 'machine.join_local') AND json_valid(detail_json)
     ORDER BY seq DESC`,
  );
  const want = new Set(uids);
  const nameToUids = new Map<string, string[]>();
  for (const row of joinRows) {
    if (!row.machine_uid || !want.has(row.machine_uid) || out.has(row.machine_uid)) continue;
    const name = row.machine_id?.trim() || null;
    const host = row.host?.trim() || null;
    out.set(row.machine_uid, { lastKnownName: name, lastKnownHost: host, deletedAt: null });
    if (name) {
      const list = nameToUids.get(name);
      if (list) list.push(row.machine_uid);
      else nameToUids.set(name, [row.machine_uid]);
    }
  }
  const deleteRows = db.all<{ at: string; machine_uid: string | null; machine_id: string | null; host: string | null }>(
    `SELECT at,
            json_extract(detail_json, '$.machine_uid') AS machine_uid,
            json_extract(detail_json, '$.machine_id') AS machine_id,
            json_extract(detail_json, '$.machine.host') AS host
     FROM change
     WHERE action = 'machine.delete' AND json_valid(detail_json)
     ORDER BY seq DESC`,
  );
  for (const row of deleteRows) {
    if (row.machine_uid && want.has(row.machine_uid)) {
      const existing = out.get(row.machine_uid);
      if (existing) {
        if (!existing.deletedAt) existing.deletedAt = row.at;
        if (!existing.lastKnownName && row.machine_id) existing.lastKnownName = row.machine_id;
        if (!existing.lastKnownHost && row.host) existing.lastKnownHost = row.host;
      } else {
        out.set(row.machine_uid, { lastKnownName: row.machine_id?.trim() || null, lastKnownHost: row.host?.trim() || null, deletedAt: row.at });
      }
      continue;
    }
    if (row.machine_id) {
      for (const uid of nameToUids.get(row.machine_id) ?? []) {
        const meta = out.get(uid);
        if (meta && !meta.deletedAt) meta.deletedAt = row.at;
      }
    }
  }
  return out;
}

export function scanStaleRegistrations(db: Db, machines: readonly MachineRecord[]): StaleRegistrationSummary[] {
  const liveUids = new Set(machines.map((m) => m.uid));
  const liveIds = new Set(machines.map((m) => m.id));
  const projects = loadProjects(db);
  const leads = loadLeads(db);
  const tasks = db.all<{ id: string; project_id: string | null; source_json: string | null; machine_uid: string | null }>(
    `SELECT id, project_id, source_json, machine_uid FROM task
     WHERE state NOT IN ('done', 'abandoned') AND (source_json IS NOT NULL OR machine_uid IS NOT NULL)`,
  );

  interface Acc {
    projects: Set<string>;
    soleProjects: Set<string>;
    folderSources: number;
    defaultSources: number;
    placements: number;
    unfinishedTasks: Set<string>;
    desktopClients: number;
  }
  const byUid = new Map<string, Acc>();
  const touch = (uid: string): Acc => {
    let acc = byUid.get(uid);
    if (!acc) {
      acc = { projects: new Set(), soleProjects: new Set(), folderSources: 0, defaultSources: 0, placements: 0, unfinishedTasks: new Set(), desktopClients: 0 };
      byUid.set(uid, acc);
    }
    return acc;
  };

  for (const project of projects) {
    const mList = parseStringList(project.machines_json);
    const validCount = mList.filter((u) => liveUids.has(u)).length;
    for (const uid of mList) {
      if (!uid || liveUids.has(uid)) continue;
      const acc = touch(uid);
      acc.projects.add(project.id);
      if (validCount === 0) acc.soleProjects.add(project.id);
    }
    const sources = parseSourcesSafe(project.sources_json);
    sources.forEach((source, index) => {
      if (source.kind !== 'folder' || !source.machine_uid || source.machine_uid === PENDING_MACHINE_UID || liveUids.has(source.machine_uid)) return;
      const acc = touch(source.machine_uid);
      acc.projects.add(project.id);
      acc.folderSources += 1;
      if (index === 0) acc.defaultSources += 1;
    });
    for (const ref of parseStringList(project.placement_machines_json)) {
      if (!ref || liveUids.has(ref) || liveIds.has(ref)) continue;
      const acc = touch(ref);
      acc.projects.add(project.id);
      acc.placements += 1;
    }
  }
  for (const lead of leads) {
    for (const ref of parseStringList(lead.placement_machines_json)) {
      if (!ref || liveUids.has(ref) || liveIds.has(ref)) continue;
      const acc = touch(ref);
      acc.projects.add(lead.project_id);
      acc.placements += 1;
    }
  }
  for (const task of tasks) {
    const pinned = parseTaskSourceSafe(task.source_json);
    if (pinned?.pinned.kind === 'folder') {
      const uid = pinned.pinned.machine_uid;
      if (uid && uid !== PENDING_MACHINE_UID && !liveUids.has(uid)) {
        const acc = touch(uid);
        if (task.project_id) acc.projects.add(task.project_id);
        acc.unfinishedTasks.add(task.id);
      }
    }
    if (task.machine_uid && !liveUids.has(task.machine_uid)) {
      const acc = touch(task.machine_uid);
      if (task.project_id) acc.projects.add(task.project_id);
      acc.unfinishedTasks.add(task.id);
    }
  }
  for (const row of db.all<{ machine_uid: string; n: number }>(
    `SELECT machine_uid, COUNT(*) AS n FROM desktop_client
     WHERE revoked_at IS NULL AND machine_uid IS NOT NULL AND machine_uid != ''
     GROUP BY machine_uid`,
  )) {
    if (!row.machine_uid || liveUids.has(row.machine_uid)) continue;
    touch(row.machine_uid).desktopClients += row.n;
  }

  const uids = [...byUid.keys()];
  const meta = lookupHistoryMeta(db, uids);
  return uids.map((uid) => {
    const acc = byUid.get(uid)!;
    const info = meta.get(uid);
    return {
      uid,
      last_known_name: info?.lastKnownName ?? null,
      last_known_host: info?.lastKnownHost ?? null,
      deleted_at: info?.deletedAt ?? null,
      project_count: acc.projects.size,
      sole_machine_project_count: acc.soleProjects.size,
      folder_source_count: acc.folderSources,
      default_source_count: acc.defaultSources,
      placement_count: acc.placements,
      unfinished_task_count: acc.unfinishedTasks.size,
      desktop_client_count: acc.desktopClients,
    };
  });
}

export function scanMachineReferences(db: Db, machines: readonly MachineRecord[]): Map<string, MachineReferenceSummary> {
  const liveUids = new Set(machines.map((m) => m.uid));
  const byId = new Map(machines.map((m) => [m.id, m]));
  const projects = loadProjects(db);
  const leads = loadLeads(db);
  const tasks = db.all<{
    id: string;
    state: string;
    source_json: string | null;
    machine_uid: string | null;
    prefer_machine_id: string | null;
    last_run_machine_id: string | null;
    active_runs: number;
  }>(
    `SELECT t.id, t.state, t.source_json, t.machine_uid, t.prefer_machine_id,
            (SELECT r.machine_id FROM run r WHERE r.task_id = t.id AND r.machine_id IS NOT NULL ORDER BY r.rowid DESC LIMIT 1) AS last_run_machine_id,
            (SELECT count(*) FROM run r WHERE r.task_id = t.id AND r.state != 'ended') AS active_runs
     FROM task t
     WHERE t.state NOT IN ('done', 'abandoned')`,
  );

  const out = new Map<string, MachineReferenceSummary>();
  const projectSets = new Map<string, Set<string>>();
  const soleSets = new Map<string, Set<string>>();
  const taskSets = new Map<string, { queued: Set<string>; running: Set<string>; other: Set<string> }>();

  for (const machine of machines) {
    out.set(machine.uid, {
      project_count: 0,
      sole_machine_project_count: 0,
      folder_source_count: 0,
      default_source_count: 0,
      placement_count: 0,
      queued_task_count: 0,
      running_task_count: 0,
      other_unfinished_task_count: 0,
    });
    projectSets.set(machine.uid, new Set());
    soleSets.set(machine.uid, new Set());
    taskSets.set(machine.uid, { queued: new Set(), running: new Set(), other: new Set() });
  }

  for (const project of projects) {
    const mList = parseStringList(project.machines_json);
    const validUids = mList.filter((u) => liveUids.has(u));
    for (const uid of validUids) {
      projectSets.get(uid)!.add(project.id);
      if (validUids.length === 1) soleSets.get(uid)!.add(project.id);
    }
    const sources = parseSourcesSafe(project.sources_json);
    sources.forEach((source, index) => {
      if (source.kind !== 'folder' || !liveUids.has(source.machine_uid)) return;
      projectSets.get(source.machine_uid)!.add(project.id);
      const ref = out.get(source.machine_uid)!;
      ref.folder_source_count += 1;
      if (index === 0) ref.default_source_count += 1;
    });
    for (const entry of parseStringList(project.placement_machines_json)) {
      const uid = liveUids.has(entry) ? entry : byId.get(entry)?.uid;
      if (!uid) continue;
      projectSets.get(uid)!.add(project.id);
      out.get(uid)!.placement_count += 1;
    }
  }
  for (const lead of leads) {
    for (const entry of parseStringList(lead.placement_machines_json)) {
      const uid = liveUids.has(entry) ? entry : byId.get(entry)?.uid;
      if (!uid) continue;
      projectSets.get(uid)!.add(lead.project_id);
      out.get(uid)!.placement_count += 1;
    }
    if (lead.default_machine_id) {
      const uid = byId.get(lead.default_machine_id)?.uid;
      if (uid) {
        projectSets.get(uid)!.add(lead.project_id);
        out.get(uid)!.placement_count += 1;
      }
    }
  }
  for (const task of tasks) {
    const touched = new Set<string>();
    const pinned = parseTaskSourceSafe(task.source_json);
    if (pinned?.pinned.kind === 'folder' && liveUids.has(pinned.pinned.machine_uid)) touched.add(pinned.pinned.machine_uid);
    if (task.machine_uid && liveUids.has(task.machine_uid)) touched.add(task.machine_uid);
    if (task.prefer_machine_id && byId.has(task.prefer_machine_id)) touched.add(byId.get(task.prefer_machine_id)!.uid);
    if (task.last_run_machine_id && byId.has(task.last_run_machine_id)) touched.add(byId.get(task.last_run_machine_id)!.uid);
    for (const uid of touched) {
      const bucket = taskSets.get(uid)!;
      if (task.active_runs > 0 || task.state === 'running') bucket.running.add(task.id);
      else if (task.state === 'queued') bucket.queued.add(task.id);
      else bucket.other.add(task.id);
    }
  }
  for (const machine of machines) {
    const ref = out.get(machine.uid)!;
    ref.project_count = projectSets.get(machine.uid)!.size;
    ref.sole_machine_project_count = soleSets.get(machine.uid)!.size;
    const bucket = taskSets.get(machine.uid)!;
    ref.queued_task_count = bucket.queued.size;
    ref.running_task_count = bucket.running.size;
    ref.other_unfinished_task_count = bucket.other.size;
  }
  return out;
}
