// Last reader of the v59 two-contract configuration. This code runs inside one ledger
// migration transaction, with the pre-upgrade backup kept by Db. Never rewrite Run snapshots.
import type { DatabaseSync } from 'node:sqlite';
import { executorOf, writersOf } from './review.ts';
import { ulid } from './ids.ts';

type Fields = Record<string, unknown>;
type BinaryTier = 'light' | 'standard';

function fields(value: unknown): Fields {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Fields : {};
}

function tier(value: unknown): BinaryTier | null {
  if (value === 'light' || value === 'operate') return 'light';
  if (value === 'standard' || value === 'execute' || value === 'decide') return 'standard';
  return null;
}

type Discard = (column: 'v2' | 'legacy', keys: string[], executor?: string) => void;

function loginTiers(old: Fields, current: Fields, discard: Discard, executor?: string): Fields {
  // A v2 entry wins even when its model text is empty. Only the source actually
  // selected is consumed; the audit identifies everything left in either column.
  const result: Fields = {};
  for (const [column, entries, mapping] of [
    ['v2', current, { light: 'light', standard: 'standard' }],
    ['legacy', old, { operate: 'light', execute: 'standard', decide: 'standard' }],
  ] as const) {
    const unused = new Set(Object.keys(entries));
    for (const [key, target] of Object.entries(mapping)) {
      const entry = fields(entries[key]);
      if (!(target in result) && entry.kind === 'content' && typeof entry.text === 'string') {
        result[target] = entry;
        unused.delete(key);
      }
    }
    if (unused.size) discard(column, [...unused].sort(), executor);
  }
  return result;
}

function mergeOrders(left: unknown, right: unknown): unknown {
  if (left == null) return right;
  if (right == null) return left;
  if (Array.isArray(left) && Array.isArray(right)) return [...new Set([...left, ...right])];
  // V59 resolved conflicting lanes conservatively. Missing keys used secondary priority.
  // Keep logical executor/route keys, including credentials not currently connected.
  function slots(value: unknown): { p1: string[]; p2: string[]; off: string[] } {
    const ids = (v: unknown): string[] => Array.isArray(v) ? v.filter((id): id is string => typeof id === 'string') : [];
    if (Array.isArray(value)) return { p1: ids(value.slice(0, 1)), p2: ids(value.slice(1)), off: [] };
    const record = fields(value);
    return { p1: ids(record.p1), p2: ids(record.p2), off: ids(record.off) };
  }
  const a = slots(left), b = slots(right);
  const off = new Set([...a.off, ...b.off]);
  const p1 = a.p1.filter(id => b.p1.includes(id) && !off.has(id));
  const p2 = [...new Set([...a.p1, ...a.p2, ...b.p1, ...b.p2])].filter(id => !off.has(id) && !p1.includes(id));
  return { p1, p2, off: [...off] };
}

function dispatch(old: Fields, current: Fields): Fields {
  const light = current.light ?? old.operate;
  const standard = current.standard ?? mergeOrders(old.execute, old.decide);
  return { ...(light != null && { light }), ...(standard != null && { standard }) };
}

function mergeColumns(conn: DatabaseSync, table: string, primary: string, extra: string,
  convert: (old: Fields, current: Fields, discard: Discard) => Fields): void {
  const rows = conn.prepare(`SELECT id, ${primary} AS old, ${extra} AS current FROM ${table}
    WHERE ${primary} IS NOT NULL OR ${extra} IS NOT NULL`).all();
  const update = conn.prepare(`UPDATE ${table} SET ${primary} = ? WHERE id = ?`);
  const audit = conn.prepare(`INSERT INTO change (id,created_at,at,actor,action,detail_json)
    VALUES (?, ?, ?, 'migration', 'migration.tier_entries_discarded', ?)`);
  for (const row of rows) {
    const read = (raw: unknown) => fields(raw == null ? null : JSON.parse(String(raw)));
    const discard: Discard = (source, keys, executor) => {
      const at = new Date().toISOString();
      audit.run(ulid(), at, at, JSON.stringify({ table, id: row.id,
        column: source === 'v2' ? extra : primary, executor, keys }));
    };
    update.run(JSON.stringify(convert(read(row.old), read(row.current), discard)), row.id!);
  }
  conn.exec(`ALTER TABLE ${table} DROP COLUMN ${extra}`);
}

function migrateSettings(conn: DatabaseSync): void {
  const saved = conn.prepare('SELECT value_json FROM setting WHERE key = ?');
  const read = (key: string): unknown => {
    const row = saved.get(key);
    return row ? JSON.parse(String(row.value_json)) : undefined;
  };
  // Keep the identity and creation time of an existing configuration row. A v59
  // database with only canonical overrides may have no primary tunables/slots row.
  function write(key: string, value: unknown, sources: string[]): void {
    const source = [key, ...sources].find(name => saved.get(name));
    if (source) conn.prepare('UPDATE setting SET key = ?, value_json = ? WHERE key = ?').run(key, JSON.stringify(value), source);
  }
  const oldSlots = read('dispatch_slots_v1'), newSlots = read('dispatch_slots_v2');
  if (oldSlots != null || newSlots != null) write('dispatch_slots', dispatch(fields(oldSlots), fields(newSlots)), ['dispatch_slots_v2', 'dispatch_slots_v1']);
  const tunables = fields(read('tunables'));
  const orders = dispatch({
    operate: tunables['dispatch.order.operate'], execute: tunables['dispatch.order.execute'], decide: tunables['dispatch.order.decide'],
  }, fields(read('dispatch_order_v2')));
  for (const name of ['operate', 'execute', 'decide', 'standard', 'light']) delete tunables['dispatch.order.' + name];
  for (const [name, order] of Object.entries(orders)) tunables['dispatch.order.' + name] = order;
  const router = read('router_tier_v2') ?? tunables['router.tier'];
  if (router !== undefined) tunables['router.tier'] = tier(router) ?? '';
  if (Object.keys(tunables).length || saved.get('tunables')) write('tunables', tunables, ['dispatch_order_v2', 'router_tier_v2']);
  conn.exec("DELETE FROM setting WHERE key IN ('dispatch_slots_v1', 'dispatch_slots_v2', 'dispatch_order_v2', 'router_tier_v2')");
}

export function migrateTo60(conn: DatabaseSync): void {
  conn.exec(`ALTER TABLE task ADD COLUMN tier TEXT NOT NULL DEFAULT 'standard' CHECK (tier IN ('light', 'standard'));
    ALTER TABLE task ADD COLUMN independent_review INTEGER NOT NULL DEFAULT 0 CHECK (independent_review IN (0, 1));
    ALTER TABLE task ADD COLUMN review_focus TEXT;`);
  // An unreadable binding cannot authorize a verdict or a new dispatch. Invalidate
  // active runs by revision and leave terminal history in its original state.
  conn.exec(`UPDATE task SET review_of_json = NULL, verdict_json = NULL, owner_accept_required = 1,
      revision = revision + CASE WHEN state IN ('done','abandoned') THEN 0 ELSE 1 END,
      reason = CASE WHEN state IN ('done','abandoned') THEN reason ELSE '升级时无法读取复核绑定，请主人核对' END,
      state = CASE WHEN state IN ('done','abandoned') THEN state ELSE 'held' END
    WHERE review_of_json IS NOT NULL AND CASE WHEN json_valid(review_of_json) THEN json_type(review_of_json) <> 'object' ELSE 1 END;
    UPDATE task SET verdict_json = NULL WHERE verdict_json IS NOT NULL
      AND CASE WHEN json_valid(verdict_json) THEN json_type(verdict_json) <> 'object' ELSE 1 END;
    UPDATE trigger_rule SET enabled = 0, params_json = '{}' WHERE
      CASE WHEN json_valid(params_json) THEN json_type(params_json) <> 'object' ELSE 1 END`);
  const updateTask = conn.prepare('UPDATE task SET tier = ?, independent_review = ? WHERE id = ?');
  const normalizeBinding = conn.prepare('UPDATE task SET review_of_json = ? WHERE id = ?');
  const productState = conn.prepare('SELECT state FROM task WHERE id = ?');
  const authorRuns = conn.prepare('SELECT started_at, exit_kind, error_json, snapshot_json FROM run WHERE task_id = ?');
  const verdictRun = conn.prepare('SELECT snapshot_json FROM run WHERE id = ? AND task_id = ?');
  const updateVerdict = conn.prepare('UPDATE task SET verdict_json = ? WHERE id = ?');
  const tasks = conn.prepare(`SELECT task.id, task.tier_override, task.legacy_tier_hint, task.review_of_json, task.verdict_json, task.review_policy,
    role.default_tier, role.needs_review FROM task LEFT JOIN role ON role.id = task.role_id`).all();
  for (const row of tasks) {
    const binding = row.review_of_json == null ? null : fields(JSON.parse(String(row.review_of_json)));
    const selected = tier(row.tier_override) ?? tier(binding?.tier) ?? tier(row.legacy_tier_hint) ?? tier(row.default_tier) ?? 'standard';
    const review = binding == null && (row.review_policy == null ? row.needs_review === 1 : row.review_policy !== 'none');
    updateTask.run(selected, Number(review), row.id!);
    if (!binding) continue;
    const before = JSON.stringify(binding);
    delete binding.review_policy;
    if (binding.tier != null) binding.tier = tier(binding.tier) ?? selected;
    const parent = typeof binding.task_id === 'string' ? productState.get(binding.task_id) : undefined;
    if (parent && parent.state !== 'done' && parent.state !== 'abandoned') {
      // V59 could omit a read-only report's authors. Preserve every previously bound
      // author as well, even if some of the source history has since expired.
      const saved = Array.isArray(binding.writers) ? binding.writers.filter((x): x is string => typeof x === 'string') : [];
      const rounds = authorRuns.all(String(binding.task_id)) as unknown as Parameters<typeof writersOf>[0];
      const writers = [...new Set([...saved, ...writersOf(rounds)])].sort();
      binding.writers = writers;
      if (row.verdict_json != null) {
        const verdict = fields(JSON.parse(String(row.verdict_json)));
        if (verdict.current === true && verdict.result === 'pass') {
          const run = typeof verdict.run_id === 'string' ? verdictRun.get(verdict.run_id, row.id!) : undefined;
          const reviewer = run && executorOf(String(run.snapshot_json));
          if (!reviewer || writers.includes(reviewer) || verdict.same_executor) {
            updateVerdict.run(JSON.stringify({ ...verdict, current: false }), row.id!);
          }
        }
      }
    }
    if (JSON.stringify(binding) !== before) normalizeBinding.run(JSON.stringify(binding), row.id!);
  }
  // The old dispatcher parked otherwise runnable work with a dedicated reason.
  // A genuine open approval or active Run must keep its existing state.
  conn.exec(`UPDATE task SET state = 'queued', reason = NULL
    WHERE state = 'waiting_person' AND role_id IS NULL
    AND reason IN ('这个任务还没有职能，选一个职能再继续', 'This task has no role yet; select a role to continue')
    AND NOT EXISTS(SELECT 1 FROM approval WHERE task_id = task.id AND state = 'open')
    AND NOT EXISTS(SELECT 1 FROM run WHERE task_id = task.id AND state <> 'ended')`);
  for (const column of ['role_id', 'tier_override', 'tier_escalated', 'review_policy', 'legacy_tier_hint', 'tier_override_contract']) {
    conn.exec(`ALTER TABLE task DROP COLUMN ${column}`);
  }
  conn.exec('DROP TABLE role');
  for (const table of ['account', 'machine_login']) mergeColumns(conn, table, 'tiers_json', 'tiers_v2_json', loginTiers);
  mergeColumns(conn, 'node_pool', 'tier_defaults_json', 'tier_defaults_v2_json', (old, current, discard) =>
    Object.fromEntries([...new Set([...Object.keys(old), ...Object.keys(current)])].map(executor =>
      [executor, loginTiers(fields(old[executor]), fields(current[executor]), discard, executor)])));
  mergeColumns(conn, 'project', 'dispatch_order_json', 'dispatch_order_v2_json', dispatch);
  for (const table of ['project', 'project_lead']) {
    conn.exec(`UPDATE ${table} SET router_tier_v2 = COALESCE(router_tier_v2,
      CASE router_tier WHEN 'operate' THEN 'light' WHEN 'execute' THEN 'standard' WHEN 'decide' THEN 'standard' END);
      ALTER TABLE ${table} DROP COLUMN router_tier;
      ALTER TABLE ${table} RENAME COLUMN router_tier_v2 TO router_tier`);
  }
  migrateSettings(conn);
  for (const row of conn.prepare('SELECT id, params_json FROM trigger_rule').all()) {
    const params = fields(JSON.parse(String(row.params_json)));
    const intent = fields(params.task_intent);
    const changed = 'review_policy_authorized' in params || 'review_policy' in intent || 'tier' in intent;
    if (!changed) continue;
    delete params.review_policy_authorized;
    if ('review_policy' in intent) {
      if (intent.review_policy != null) intent.independent_review = intent.review_policy !== 'none';
      delete intent.review_policy;
    }
    if ('tier' in intent) intent.tier = tier(intent.tier) ?? 'standard';
    conn.prepare('UPDATE trigger_rule SET params_json = ? WHERE id = ?').run(JSON.stringify(params), row.id!);
  }
  // A queued router message can carry owner intent before a task exists. Its
  // original audit is immutable. Append the v60 intent for messages still live.
  const carry = conn.prepare(`INSERT INTO change (id, created_at, at, actor, message_id, action, detail_json)
    VALUES (?, ?, ?, 'migration', ?, 'message.task_intent', '{"independent_review":true}')`);
  const pending = conn.prepare(`SELECT change.message_id, max(change.at) AS at
    FROM change JOIN message ON message.id = change.message_id
    WHERE change.action = 'message.task_intent' AND change.actor = 'console'
      AND message.state IN ('unassigned', 'received', 'processing', 'unverified')
      AND CASE WHEN json_valid(change.detail_json) THEN json_extract(change.detail_json, '$.review_policy') END IN ('fast_diff', 'strict')
    GROUP BY change.message_id ORDER BY change.message_id`).all();
  for (const row of pending) carry.run(ulid(), row.at!, row.at!, row.message_id!);
  if (conn.prepare('PRAGMA foreign_key_check').get()) throw new Error('v60 迁移后外键引用不完整');
  if (conn.prepare('PRAGMA integrity_check').get()?.integrity_check !== 'ok') throw new Error('v60 迁移后账本完整性检查失败');
}
