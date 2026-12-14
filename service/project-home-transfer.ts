import { routerModelKey } from './router-model-store.ts';
import { collectHandoffFiles, parseHandoffFiles, handoffFileWire, prepareHandoffFiles, verifyHandoffFiles, type HandoffFile } from './project-handoff-files.ts';
import { hasSnapshotObjectRefs, readRunSnapshot } from './snapshot-objects.ts';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { SQLInputValue } from 'node:sqlite';
import { lockFile } from './config.ts';
import { Db, SCHEMA_VERSION, nowIso } from './db.ts';
import { InputError } from './errors.ts';
import { ulid } from './ids.ts';
import { parseLanding } from './land.ts';
import { acquireLock } from './lock.ts';
import { parseReviewOf } from './review.ts';
import { openProjectHome, PROJECT_HOME_KEY_PREFIX, type ProjectHandoff, type ProjectHome, type ProjectHomeIdentity, type ProjectOwnership } from './project-home.ts';
import { projectOutboxScopes } from './project-home-guard.ts';

const FORMAT = 'tycho-project-handoff-v2';
const LEGACY_FORMAT = 'tycho-project-handoff-v1';
const LIMIT = 64 * 1024 * 1024;
const PROJECT = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const INSTALL_KEY = (id: string) => 'handoff-installed:' + id;
const digestOf = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');

type Row = Record<string, string | number | null>;
const byProject = 'project_id = ?1';
const leadIds = `SELECT id FROM project_lead WHERE ${byProject}`;
const taskIds = `SELECT id FROM task WHERE ${byProject}`;
const runIds = `SELECT id FROM run WHERE task_id IN (${taskIds})`;
const contextIds = `SELECT id FROM router_context WHERE ${byProject}`;
const messageIds = `SELECT id FROM message WHERE ${byProject} OR task_id IN (${taskIds})`;
const approvalIds = `SELECT id FROM approval WHERE project_id = ?1 OR task_id IN (${taskIds})`;
const ruleIds = `SELECT id FROM trigger_rule WHERE ${byProject}`;
const calls = `SELECT id FROM router_call WHERE ${byProject}`;
const agentKeyMatchesProjectSql = (expr: string): string =>
  `(${expr} = ?1 OR ${expr} = 'project:' || ?1
    OR (typeof(${expr}) = 'text' AND substr(${expr}, 1, length('project:' || ?1 || ':lead:')) = 'project:' || ?1 || ':lead:')
    OR ${expr} IN (${leadIds})
    OR (typeof(${expr}) = 'text' AND substr(${expr}, 1, 5) = 'lead:' AND substr(${expr}, 6) IN (${leadIds})))`;
const breakerScopeMatchesProjectSql = (expr: string): string =>
  `(typeof(${expr}) = 'text' AND json_valid(${expr}) AND json_type(${expr}) = 'array'
    AND ${agentKeyMatchesProjectSql(`json_extract(${expr}, '$[0]')`)})`;
const acceptedEventScopeSql = `(${agentKeyMatchesProjectSql('recipient_key')} OR message_id IN (${messageIds}))`;
const breakerScopeSelectSql = `((typeof(record_json) = 'text' AND json_valid(record_json) AND json_type(record_json) = 'object'
    AND ${agentKeyMatchesProjectSql("json_extract(record_json, '$.agentId')")})
  OR ${breakerScopeMatchesProjectSql('scope_key')})`;
const pushBelongsToProjectSql = `(${byProject}
  OR (project_id IS NULL AND route_status IS NOT NULL
      AND (${agentKeyMatchesProjectSql('recipient_key')} OR ${breakerScopeMatchesProjectSql('breaker_scope')})))`;
const projectPushIds = `SELECT id FROM push WHERE ${pushBelongsToProjectSql}`;
const contextAuditActions = new Set(['router.material', 'router.session_ref']);
const contextAuditSql = [...contextAuditActions].map((action) => `'${action}'`).join(', ');
const approvalAuditActions = new Set(['approval.question_register', 'approval.answer_consume']);
const approvalAuditSql = [...approvalAuditActions].map((action) => `'${action}'`).join(', ');
const audit = `projectScope.id IS NOT NULL OR task_id IN (${taskIds}) OR run_id IN (${runIds})
  OR message_id IN (${messageIds}) OR tool_call_id IN (${calls})
  OR (change.action IN (${contextAuditSql}) AND json_extract(change.detail_json, '$.router_context_id') IN (${contextIds}))
  OR (change.action IN (${approvalAuditSql}) AND json_valid(change.detail_json) AND json_extract(change.detail_json, '$.approval_id') IN (${approvalIds}))`;
const auditProject = "LEFT JOIN project AS projectScope ON projectScope.id = ?1 AND json_extract(change.detail_json, '$.project_id') = projectScope.id";

// The transaction defers foreign keys for the existing segment/message and causal
// graph. The current database schema supplies the column shapes for this one version.
//
// Service-level v67 tables intentionally excluded from the project bundle (aligned with
// `docs/design/project-handoff-materials.md`):
//   - `consolidation_cursor` & `consolidation_attempt` bind to the source Host's `wiki_vault.id`
//     (Git Wiki vaults/pages/grants/commits stay on the source Host); unresolved room attempts
//     block export in `requirePortable`.
//   - `notification_batch` is a per-recipient digest envelope (e.g. `owner`) that can span
//     multiple projects like `outbox`; unsettled batches block export in `requirePortable`.
//   - `machine` (including `machine.external_isolation_trust_json`) is host-local fleet state.
const queries = {
  project: 'WHERE id = ?1',
  project_lead: `WHERE ${byProject}`,
  task: `WHERE ${byProject}`,
  run: `WHERE id IN (${runIds})`,
  router_segment: `WHERE ${byProject}`,
  router_context: `WHERE id IN (${contextIds})`,
  message: `WHERE id IN (${messageIds})`,
  accepted_event: `WHERE ${acceptedEventScopeSql}`,
  input: `WHERE task_id IN (${taskIds})`,
  approval: `WHERE project_id = ?1 OR task_id IN (${taskIds})`,
  breaker_scope: `WHERE ${breakerScopeSelectSql}`,
  trigger_rule: `WHERE ${byProject}`,
  trigger_fire: `WHERE ${byProject}`,
  trigger_cursor: `WHERE trigger_id IN (${ruleIds})`,
  router_call: `WHERE ${byProject}`,
  router_exchange: `WHERE message_id IN (${messageIds})`,
  router_template: `WHERE hash IN (SELECT template_hash FROM router_exchange WHERE message_id IN (${messageIds}))`,
  push: `WHERE ${pushBelongsToProjectSql}`,
  usage: `WHERE run_id IN (${runIds}) OR context_id IN (${contextIds})`,
  change: `${auditProject} WHERE ${audit}`,
} as const;
type CoreTable = keyof typeof queries;
// Performance observations belong to the recording Host. On import the task trigger
// records the initial local observation. The bundle carries only business rows.
const coreTables = Object.keys(queries) as CoreTable[];
const tables: CoreTable[] = [...coreTables];
const directProjectTables = ['project_lead', 'task', 'router_segment', 'router_context', 'trigger_rule', 'trigger_fire', 'router_call'] satisfies CoreTable[];

function agentKeyBelongsToProject(key: string, projectId: string, leadIdsSet: ReadonlySet<string>): boolean {
  if (key === projectId || key === `project:${projectId}`) return true;
  if (key.startsWith('project:')) {
    const rest = key.slice('project:'.length);
    const leadIdx = rest.indexOf(':lead:');
    if (leadIdx <= 0) return false;
    const targetProject = rest.slice(0, leadIdx);
    const targetLead = rest.slice(leadIdx + ':lead:'.length);
    return targetProject === projectId && targetLead.length > 0;
  }
  if (key.startsWith('lead:')) {
    return leadIdsSet.has(key.slice('lead:'.length));
  }
  return leadIdsSet.has(key);
}

function agentKeyNamesForeignProject(key: string, projectId: string, leadIdsSet: ReadonlySet<string>): boolean {
  if (key === projectId || key === `project:${projectId}`) return false;
  if (key.startsWith('project:')) {
    return !agentKeyBelongsToProject(key, projectId, leadIdsSet);
  }
  if (key.startsWith('lead:')) {
    return !leadIdsSet.has(key.slice('lead:'.length));
  }
  return PROJECT.test(key) && key !== projectId && !leadIdsSet.has(key);
}

function parseBreakerScopeAgentId(scopeKey: string): string | null {
  try {
    const parsed: unknown = JSON.parse(scopeKey);
    if (!Array.isArray(parsed) || parsed.length !== 3 || typeof parsed[0] !== 'string' || parsed[0].length === 0) return null;
    return parsed[0];
  } catch {
    return null;
  }
}

interface Bundle {
  format: typeof FORMAT | typeof LEGACY_FORMAT;
  files: HandoffFile[];
  schema: number;
  project_id: string;
  source: ProjectHomeIdentity;
  generation: number;
  rows: Record<CoreTable, Row[]>;
}

function offline<T>(dataDir: string, action: (db: Db, home: ProjectHome) => T): T {
  const path = join(dataDir, 'ledger.db');
  if (!existsSync(path)) throw new InputError('找不到 Tycho 账本，先初始化目标服务');
  const lock = lockFile(dataDir);
  const unlock = acquireLock(lock, (line) => console.error(line));
  try {
    const home = openProjectHome(dataDir);
    try {
      const db = new Db(path, false, {}, { projectHome: home });
      try {
        return action(db, home);
      } finally {
        db.close();
      }
    } finally {
      home.close();
    }
  } finally {
    unlock();
  }
}

function readInstalled(db: Db, project: string): ProjectOwnership | undefined {
  const row = db.get<{ value_json: string }>('SELECT value_json FROM setting WHERE key = ?', PROJECT_HOME_KEY_PREFIX + project);
  return row === undefined ? undefined : JSON.parse(row.value_json) as ProjectOwnership;
}

function requirePortable(db: Db, projectId: string, materials = false): void {
  const project = db.get<Row>('SELECT * FROM project WHERE id = ?', projectId);
  if (!project) throw new InputError('项目不存在');
  if (project.paused_at === null || project.archived_at !== null) throw new InputError('请先暂停项目，移交后在目标服务恢复');
  if (db.get('SELECT 1 FROM setting WHERE key = ?', routerModelKey(projectId))) throw new InputError('请先清除负责人的独立模型和强度设置再移交');
  if (project.router_account !== null || project.login_mode !== 'all' || project.logins_json !== '[]' || project.machines_json !== '[]' || project.spawn_machines !== 0) {
    throw new InputError('项目还依赖本服务的负责人、执行登录或机器配置，请解除这些绑定后再移交');
  }
  const rules: [string, string, boolean?][] = [
    ['运行或待核实的轮次', `SELECT 1 FROM run WHERE id IN (${runIds}) AND state != 'ended'`],
    ['运行中的负责人', `SELECT 1 FROM router_context WHERE id IN (${contextIds}) AND (live_at IS NOT NULL OR pid IS NOT NULL)`],
    ['未结算的负责人工具', `SELECT 1 FROM router_call WHERE project_id = ?1 AND finished_at IS NULL`],
    ['未结算的负责人回合', `SELECT 1 FROM router_exchange WHERE message_id IN (${messageIds}) AND finished_at IS NULL`],
    ['正在处理或待核实的消息', `SELECT 1 FROM message WHERE id IN (${messageIds}) AND state IN ('processing', 'unverified')`],
    // Check physical in-flight/unsettled outbox rows before batch and logical push rows: routed
    // interrupts keep push.route_status='pending' until outbox settles, so checking push first
    // would shadow active outbox delivery failures/uncertain rows.
    ['还在发送、失败待核实的通知', `SELECT 1 FROM outbox queued WHERE state != 'sent' AND ?1 IN (${projectOutboxScopes('queued').join(' UNION ')})`],
    ['存在尚未送达或待核实的汇总通知批次', `SELECT 1 FROM notification_batch WHERE status NOT IN ('delivered', 'released') AND (${agentKeyMatchesProjectSql('recipient_key')} OR EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(item_ids_json) AND json_type(item_ids_json) = 'array' THEN item_ids_json ELSE '[]' END) item WHERE item.value IN (${projectPushIds})))`],
    ['还在等待发送的成果或提醒', `SELECT 1 FROM push WHERE ${pushBelongsToProjectSql} AND (state = 'open' OR route_status IN ('pending', 'batched'))`],
    ['领域分管仍绑定本服务的负责人、机器、节点池或远程放置配置', `SELECT 1 FROM project_lead WHERE project_id = ?1 AND (router_account IS NOT NULL OR default_machine_id IS NOT NULL OR default_pool_id IS NOT NULL OR placement_mode != 'host' OR placement_machines_json != '[]')`],
    ['存在进行中的熔断探针或异常熔断记录', `SELECT 1 FROM breaker_scope WHERE ${breakerScopeSelectSql} AND (NOT json_valid(record_json) OR json_type(record_json) != 'object' OR json_extract(record_json, '$.state') = 'half_open' OR json_extract(record_json, '$.probeLeaseId') IS NOT NULL)`],
    ['存在未确认结果的知识整理提交', `SELECT 1 FROM consolidation_attempt WHERE status != 'committed' AND substr(target_path, 1, length('projects/' || ?1 || '/')) = 'projects/' || ?1 || '/'`],
    ['受理事件引用了其他项目的消息', `SELECT 1 FROM accepted_event WHERE ${acceptedEventScopeSql} AND message_id IS NOT NULL AND message_id NOT IN (${messageIds})`],
    ['审批记录引用了包外或缺失的受理事件', `SELECT 1 FROM approval WHERE (project_id = ?1 OR task_id IN (${taskIds})) AND origin_event_id IS NOT NULL AND origin_event_id NOT IN (SELECT id FROM accepted_event WHERE ${acceptedEventScopeSql})`],
    ['通知记录引用了包外或缺失的首条熔断通知', `SELECT 1 FROM push WHERE ${pushBelongsToProjectSql} AND first_notification_id IS NOT NULL AND first_notification_id NOT IN (${projectPushIds})`],
    ['派生节点接入记录', 'SELECT 1 FROM machine_invite WHERE project_id = ?1'],
    ['本机代码目录', "SELECT 1 FROM project, json_each(sources_json) item WHERE project.id = ?1 AND json_extract(item.value, '$.kind') != 'repo'"],
    ['工作绑定了本机代码目录、登录或技能', `SELECT 1 FROM task WHERE id IN (${taskIds}) AND
      (login_id IS NOT NULL OR machine_id IS NOT NULL OR machine_uid IS NOT NULL OR origin_message_id IS NOT NULL OR recovery_json IS NOT NULL OR prefer_json IS NOT NULL OR json_extract(source_json, '$.pinned.kind') = 'folder')`],
    ['需单独迁移的文件证据或技能知识', `SELECT 1 FROM run WHERE id IN (${runIds}) AND
      ((artifacts_json IS NOT NULL AND releases_dropped_at IS NULL)
       OR COALESCE(json_array_length(snapshot_json, '$.knowledge'), 0) > 0
       OR COALESCE(json_array_length(snapshot_json, '$.skills'), 0) > 0
       OR EXISTS(SELECT 1 FROM json_each(receipt_json, '$.artifacts') receipt WHERE json_extract(receipt.value, '$.kind') = 'file'))`, true],
    ['外部入站授权或历史，需在环境间另行核对', `SELECT 1 FROM inbound_source, json_each(projects_json) project WHERE project.value = ?1
       UNION SELECT 1 FROM trigger_fire WHERE project_id = ?1 AND source_id IS NOT NULL`],
    ['项目文件与交互产物', 'SELECT 1 FROM project_file WHERE project_id = ?1'],
  ];
  for (const [reason, query, legacyOnly] of rules) {
    if (materials && legacyOnly) continue;
    if (db.get(query, projectId) !== undefined) throw new InputError('项目目前无法移交：' + reason);
  }
}

function exportBundle(db: Db, home: ProjectHome, projectId: string, installed: ProjectOwnership, dataDir: string, format: Bundle['format'] = FORMAT): Buffer {
  requirePortable(db, projectId, format === FORMAT);
  const rows = Object.fromEntries(coreTables.map((table) => [table, db.all<Row>(`SELECT "${table}".* FROM "${table}" ${queries[table]} ORDER BY "${table}".rowid`, projectId)]));
  let files: HandoffFile[] = [];
  if(format === FORMAT){
    rows.change!.sort((a,b)=>Number(a.seq)-Number(b.seq));
    files=collectHandoffFiles(dataDir,rows.run!,rows.change!);
  }
  for (const row of rows.run ?? []) {
    row.capture_result_json = null;
    const json = String(row.snapshot_json);
    if (hasSnapshotObjectRefs(JSON.parse(json))) row.snapshot_json = JSON.stringify(readRunSnapshot(dataDir, json));
  }
  // Output disposal and rehost release audits belong to the source service, never to the recipient.
  rows.change=(rows.change??[]).filter(row=>row.action!=='run.capture_release');
  const bytes = Buffer.from(JSON.stringify({
    format, schema: SCHEMA_VERSION, project_id: projectId, source: home.identity,
    generation: installed.generation + 1,
    rows, ...(format===FORMAT?{files: handoffFileWire(files)}:{}),
  }), 'utf8');
  if (bytes.length > LIMIT) throw new InputError('项目移交包超过 64 MiB');
  parseBundle(db, bytes);
  return bytes;
}

// This is the sole wire boundary. Downstream code receives exact ledger rows and decoded bytes.
function parseBundle(db: Db, bytes: Buffer): Bundle {
  if (!Buffer.isBuffer(bytes) || bytes.length > LIMIT) throw new InputError('项目移交包大小无效');
  try {
    const raw: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
    const exact = (value: unknown, keys: readonly string[]): value is Record<string, unknown> => object(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
    if (!object(raw) || (raw.format !== FORMAT && raw.format !== LEGACY_FORMAT)) throw new InputError('项目移交包版本无效');
    const keys = ['format', 'schema', 'project_id', 'source', 'generation', 'rows', ...(raw.format === FORMAT ? ['files'] : [])];
    if (!exact(raw, keys) || raw.schema !== SCHEMA_VERSION || typeof raw.project_id !== 'string' || !PROJECT.test(raw.project_id)
      || !Number.isSafeInteger(raw.generation) || Number(raw.generation) < 2 || !exact(raw.source, ['id', 'public_key'])
      || typeof raw.source.id !== 'string' || typeof raw.source.public_key !== 'string') throw new InputError('项目移交包的身份或结构无效');
    // Both formats carry the same table set: the knowledge half of v2 lives in the Git Wiki
    // now, so the only thing `files` still distinguishes is the registered handoff files.
    const included: readonly CoreTable[] = coreTables;
    if (!exact(raw.rows, included)) throw new InputError('项目移交包的表集合无效');
    const rows = {} as Record<CoreTable, Row[]>;
    for (const table of tables) {
      if (!included.includes(table)) { rows[table] = []; continue; }
      const supplied = raw.rows[table];
      if (!Array.isArray(supplied)) throw new InputError('项目移交包的表不是列表：' + table);
      const columns = db.all<{ name: string; type: string; notnull: number; pk: number }>(`PRAGMA table_info("${table}")`);
      const primary = columns.filter(column => column.pk).sort((a, b) => a.pk - b.pk);
      const seen = new Set<string>(), identifiers = new Set<string>();
      rows[table] = supplied.map(value => {
        if (!exact(value, columns.map(column => column.name))) throw new InputError('项目移交包的数据与账本列不一致：' + table);
        for (const column of columns) {
          const cell = value[column.name];
          const pauseEpochDualAffinity = table === 'accepted_event' && column.name === 'pause_epoch';
          if (cell === null) { if (column.notnull || column.pk) throw new InputError('项目移交包缺少必填列：' + table + '.' + column.name); }
          else if (pauseEpochDualAffinity) {
            const validInt = typeof cell === 'number' && Number.isSafeInteger(cell) && cell >= 0;
            const validToken = typeof cell === 'string' && cell.length > 0;
            if (!validInt && !validToken) throw new InputError('项目移交包的列类型无效：' + table + '.' + column.name);
          }
          else if (column.type === 'INTEGER' ? !Number.isSafeInteger(cell) : column.type === 'REAL' ? typeof cell !== 'number' || !Number.isFinite(cell) : typeof cell !== 'string') throw new InputError('项目移交包的列类型无效：' + table + '.' + column.name);
          if (cell !== null && column.name.endsWith('_json')) {
            const parsed = JSON.parse(String(cell));
            if (table === 'run' && column.name === 'snapshot_json' && hasSnapshotObjectRefs(parsed)) {
              throw new InputError('移交包的冻结附件缺少正文');
            }
          }
        }
        const key = JSON.stringify(primary.map(column => value[column.name]));
        if (seen.has(key) || typeof value.id === 'string' && identifiers.has(value.id)) throw new InputError('项目移交包包含重复记录：' + table);
        seen.add(key);
        if (typeof value.id === 'string') identifiers.add(value.id);
        return value as Row;
      });
    }
    if (rows.project.length !== 1 || rows.project[0]!.id !== raw.project_id || typeof rows.project[0]!.paused_at !== 'string' || rows.project[0]!.archived_at !== null) throw new InputError('项目移交包缺少暂停中的项目');
    const files = parseHandoffFiles(raw.format === FORMAT ? raw.files : [], rows.run, rows.change);
    const bundle: Bundle = { format: raw.format, schema: raw.schema as number, project_id: raw.project_id, source: raw.source as unknown as ProjectHomeIdentity, generation: raw.generation as number, rows, files };
    validateBundleScope(db, bundle);
    return bundle;
  } catch (error) {
    if (error instanceof InputError) throw error;
    throw new InputError('项目移交包包含无效 JSON 或引用结构');
  }
}

function requireTargetReady(db: Db, bundle: Bundle): void {
  if (db.get('SELECT 1 FROM project WHERE id = ? OR name = ? COLLATE NOCASE', bundle.project_id, bundle.rows.project[0]!.name)) {
    throw new InputError('目标已有同编号或同名项目，请处理冲突后再准备移交');
  }
  for (const table of tables) {
    if (table === 'project' || table === 'router_template') continue;
    const primary = table === 'change' ? ['id'] : db.all<{ name: string; pk: number }>(`PRAGMA table_info("${table}")`).filter(column => column.pk).sort((a, b) => a.pk - b.pk).map(column => column.name);
    for (const row of bundle.rows[table]) {
      if (db.get(`SELECT 1 FROM "${table}" WHERE ${primary.map(key => '"' + key + '" = ?').join(' AND ')}`, ...primary.map(key => row[key]))) {
        throw new InputError('目标存在同编号的账本记录：' + table + ' / ' + primary.map(key => String(row[key])).join('@'));
      }
      if (table === 'accepted_event') {
        if (db.get('SELECT 1 FROM accepted_event WHERE recipient_key = ? AND seq = ?', row.recipient_key, row.seq)) {
          throw new InputError(`目标存在同序号的受理事件：${String(row.recipient_key)}#${String(row.seq)}`);
        }
        if (row.dedup_key !== null && db.get('SELECT 1 FROM accepted_event WHERE dedup_key = ?', row.dedup_key)) {
          throw new InputError(`目标存在同去重键的受理事件：${String(row.dedup_key)}`);
        }
      }
      if (table === 'push') {
        if (db.get('SELECT 1 FROM push WHERE key = ?', row.key)) {
          throw new InputError(`目标存在同去重键的通知记录：${String(row.key)}`);
        }
        if (
          row.event_type === 'breaker_opened'
          && row.delivery_tier === 'interrupt'
          && row.route_status !== null
          && row.route_status !== 'suppressed'
          && row.breaker_scope !== null
          && row.breaker_epoch !== null
          && db.get(
            `SELECT 1 FROM push
              WHERE event_type = 'breaker_opened'
                AND delivery_tier = 'interrupt'
                AND route_status IS NOT NULL
                AND route_status != 'suppressed'
                AND breaker_scope = ?
                AND breaker_epoch = ?`,
            row.breaker_scope,
            row.breaker_epoch,
          )
        ) {
          throw new InputError(`目标存在同代次的熔断中断通知：${String(row.breaker_scope)}#${String(row.breaker_epoch)}`);
        }
      }
    }
  }
}

function validateBundleScope(db: Db, bundle: Bundle): void {
  const { project_id: projectId, rows } = bundle;
  const project = rows.project[0]!;
  if (Number(project.pause_epoch) < 0) throw new InputError('项目移交包的暂停代次无效');
  if (project.router_account !== null || project.login_mode !== 'all' || project.logins_json !== '[]' || project.machines_json !== '[]' || project.spawn_machines !== 0) throw new InputError('项目移交包依赖源服务的登录或机器绑定');
  if(rows.run.some(row=>row.capture_result_json!==null)||rows.change.some(row=>row.action==='run.capture_release'))throw new InputError('项目移交包不能携带源节点输出释放权');
  if (rows.run.some(row => row.state !== 'ended') || rows.router_context.some(row => row.live_at !== null || row.pid !== null)
    || rows.router_call.some(row => row.finished_at === null) || rows.router_exchange.some(row => row.finished_at === null)
    || rows.message.some(row => row.state === 'processing' || row.state === 'unverified')
    || rows.push.some(row => row.state === 'open' || row.route_status === 'pending' || row.route_status === 'batched')) throw new InputError('项目移交包仍有在途工作');
  if (rows.task.some(row => row.login_id !== null || row.prefer_json !== null || row.machine_id !== null || row.machine_uid !== null || row.origin_message_id !== null || row.recovery_json !== null)) throw new InputError('任务仍绑定源服务的登录或设备');
  const ids = Object.fromEntries(tables.map((table) => [table, new Set(rows[table].map((row) => row?.id))]));
  const leadIdSet = new Set(rows.project_lead.map((row) => String(row.id)));
  const contained = (table: string, field: string, value: unknown, target: string): void => {
    if (value !== null && !ids[target]?.has(value as string)) throw new InputError(`项目移交包引用了包外的账本对象（${table}.${field}）`);
  };
  for (const lead of rows.project_lead) {
    if (Number(lead.pause_epoch) < 0) throw new InputError('项目移交包的领域分管暂停代次无效');
    if (
      lead.router_account !== null
      || lead.default_machine_id !== null
      || lead.default_pool_id !== null
      || lead.placement_mode !== 'host'
      || lead.placement_machines_json !== '[]'
    ) {
      throw new InputError('项目移交包的领域分管仍依赖源服务的登录、机器或节点池绑定');
    }
  }
  for (const table of directProjectTables) {
    if (rows[table].some((row) => row?.project_id !== projectId)) throw new InputError('项目移交包的账本记录缺少本项目归属：' + table);
  }
  for (const row of rows.push) {
    if (row.project_id !== null && row.project_id !== projectId) throw new InputError('项目移交包包含其他项目的账本记录');
    const recipient = typeof row.recipient_key === 'string' ? row.recipient_key : null;
    const breakerAgent = typeof row.breaker_scope === 'string' ? parseBreakerScopeAgentId(row.breaker_scope) : null;
    if (row.breaker_scope !== null && breakerAgent === null) throw new InputError('项目移交包的熔断通知作用域无效');
    if (recipient !== null && agentKeyNamesForeignProject(recipient, projectId, leadIdSet)) {
      throw new InputError('项目移交包的通知记录引用其他项目');
    }
    if (breakerAgent !== null && !agentKeyBelongsToProject(breakerAgent, projectId, leadIdSet)) {
      throw new InputError('项目移交包的熔断通知归属其他项目');
    }
    if (row.project_id === null) {
      const ownedByRoute = row.route_status !== null && (
        (recipient !== null && agentKeyBelongsToProject(recipient, projectId, leadIdSet))
        || (breakerAgent !== null && agentKeyBelongsToProject(breakerAgent, projectId, leadIdSet))
      );
      if (!ownedByRoute) throw new InputError('项目移交包的账本记录缺少本项目归属：push');
    }
    contained('push', 'first_notification_id', row.first_notification_id, 'push');
  }
  for (const row of rows.accepted_event) {
    if (Number(row.seq) < 0) throw new InputError('项目移交包的受理事件序号无效');
    if (typeof row.recipient_key !== 'string' || !agentKeyBelongsToProject(row.recipient_key, projectId, leadIdSet)) {
      throw new InputError('项目移交包的受理事件缺少本项目归属');
    }
    contained('accepted_event', 'message_id', row.message_id, 'message');
  }
  for (const row of rows.breaker_scope) {
    const scopeKey = String(row.scope_key);
    const scopeAgent = parseBreakerScopeAgentId(scopeKey);
    const record: unknown = JSON.parse(String(row.record_json));
    if (record === null || typeof record !== 'object' || Array.isArray(record)) {
      throw new InputError('项目移交包的熔断记录结构无效');
    }
    const obj = record as Record<string, unknown>;
    if (
      scopeAgent === null
      || obj.scopeKey !== scopeKey
      || typeof obj.agentId !== 'string'
      || obj.agentId !== scopeAgent
      || !agentKeyBelongsToProject(scopeAgent, projectId, leadIdSet)
    ) {
      throw new InputError('项目移交包的熔断记录缺少本项目归属');
    }
    if (obj.state === 'half_open' || (obj.probeLeaseId !== null && obj.probeLeaseId !== undefined)) {
      throw new InputError('项目移交包仍有进行中的熔断探针');
    }
  }
  for (const table of tables) {
    const refs = db.all<{ table: string; from: string }>(`PRAGMA foreign_key_list("${table}")`);
    for (const row of rows[table]) {
      if (row === null || typeof row !== 'object' || Array.isArray(row)) throw new InputError('项目移交包的数据无效：' + table);
      if (row.project_id != null && row.project_id !== projectId) throw new InputError('项目移交包包含其他项目的账本记录');
      for (const ref of refs) {
        if (ref.table === 'router_template') continue;
        contained(table, ref.from, row[ref.from], ref.table);
      }
    }
  }
  const templates = new Set(rows.router_exchange.map(({ template_hash }) => template_hash));
  for (const { hash, text } of rows.router_template) {
    if (typeof text !== 'string' || !templates.delete(hash) || digestOf(Buffer.from(text)) !== hash) throw new InputError('项目移交包的负责人模板摘要无效');
  }
  if (templates.size !== 0) throw new InputError('项目移交包缺少负责人模板');
  for (const row of rows.message) {
    if (row.project_id === null && row.task_id === null) throw new InputError('项目移交包的消息缺少项目归属');
  }
  for (const row of rows.usage) {
    if (row.run_id === null && row.context_id === null) throw new InputError('项目移交包的用量记录缺少项目归属');
  }
  for (const row of rows.change) {
    const detail = row.detail_json === null ? null : JSON.parse(String(row.detail_json));
    if (detail?.project_id != null && detail.project_id !== projectId) throw new InputError('项目移交包的审计记录引用其他项目');
    if (detail?.turn_message_id !== undefined) contained('change', 'turn_message_id', detail.turn_message_id, 'message');
    const contextAudit = contextAuditActions.has(String(row.action));
    const routerContext = contextAudit ? detail?.router_context_id : undefined;
    if (contextAudit) {
      if (typeof routerContext !== 'string') throw new InputError('项目移交包的负责人审计缺少上下文');
      contained('change', 'router_context_id', routerContext, 'router_context');
    }
    const approvalAudit = approvalAuditActions.has(String(row.action));
    const approvalId = approvalAudit ? detail?.approval_id : undefined;
    if (approvalAudit) {
      if (typeof approvalId !== 'string') throw new InputError('项目移交包的审批审计缺少审批编号');
      contained('change', 'approval_id', approvalId, 'approval');
      if (detail?.origin_event_id !== undefined) contained('change', 'origin_event_id', detail.origin_event_id, 'accepted_event');
    }
    if (row.task_id === null && row.run_id === null && row.message_id === null && row.tool_call_id === null && detail?.project_id !== projectId && routerContext === undefined && approvalId === undefined) {
      throw new InputError('项目移交包的审计记录缺少项目归属');
    }
  }
  for (const row of rows.approval) {
    if (Number(row.answer_revision) < 0) throw new InputError('项目移交包的审批答复修订号无效');
    contained('approval', 'review_task_id', row.review_task_id, 'task');
    contained('approval', 'origin_event_id', row.origin_event_id, 'accepted_event');
  }
  for (const row of rows.task) {
    contained('task', 'trigger_fire_id', row.trigger_fire_id, 'trigger_fire');
    if (typeof row.review_of_json === 'string') {
      const binding = parseReviewOf(row.review_of_json);
      if (!binding) throw new InputError('项目移交包包含无效的审阅绑定');
      contained('task', 'review_of_json', binding.task_id, 'task');
      contained('task', 'review_of_json', binding.run_id, 'run');
    }
    if (typeof row.landing_json === 'string') {
      const binding = parseLanding(row.landing_json);
      if (!binding) throw new InputError('项目移交包包含无效的合入绑定');
      contained('task', 'landing_json', binding.of, 'task');
    }
  }
  for (const { message_ids_json } of rows.router_call) {
    const messages: unknown = JSON.parse(String(message_ids_json));
    if (!Array.isArray(messages)) throw new InputError('项目移交包的调用消息无效');
    for (const message of messages) contained('router_call', 'message_ids_json', message, 'message');
  }
}

function insertBundle(db: Db, bundle: Bundle, ownership: ProjectOwnership, transfer: ProjectHandoff): string {
  const { project_id: projectId, rows } = bundle;
  return db.transaction(() => {
    const prior = db.get<{ value_json: string }>('SELECT value_json FROM setting WHERE key = ?', INSTALL_KEY(projectId));
    const marker = JSON.stringify({ transfer_id: transfer.transfer_id, bundle_sha256: transfer.bundle_sha256 });
    if (prior?.value_json === marker && readInstalled(db, projectId)?.generation === ownership.generation) return transfer.bundle_sha256;
    if (prior) throw new InputError('目标已经存在另一份项目安装记录');
    requireTargetReady(db, bundle);
    db.get('PRAGMA defer_foreign_keys = ON');
    db.installProjectOwnership(projectId, ownership);
    for (const table of tables) {
      const columns = db.all<{ name: string }>(`PRAGMA table_info("${table}")`).map(({ name }) => name);
      const installColumns = columns.filter((name) => table !== 'change' || name !== 'seq');
      for (const row of rows[table]) {
        if (table === 'router_template') {
          const shared = db.get<{ text: string }>('SELECT text FROM router_template WHERE hash = ?', row.hash);
          if (shared !== undefined) {
            if (shared.text !== row.text) throw new InputError('目标已保存内容不一致的负责人模板');
            continue;
          }
        }
        db.run(`INSERT INTO "${table}" (${installColumns.map((name) => '"' + name + '"').join(', ')}) VALUES (${installColumns.map(() => '?').join(', ')})`,
          ...installColumns.map((name) => {
            // An orderly service stop keeps a reusable but inactive local context.
            // Preserve its history while forcing the receiving service to start clean.
            if (table === 'router_context' && row.state === 'open') {
              if (name === 'state') return 'closed';
              if (name === 'closed_at') return nowIso();
              if (name === 'closed_reason') return '项目归属已移交';
            }
            return row[name] as SQLInputValue;
          }),
        );
      }
    }
    db.run('INSERT INTO setting (id, created_at, key, value_json) VALUES (?, ?, ?, ?)', ulid(), nowIso(), INSTALL_KEY(projectId), marker);
    return transfer.bundle_sha256;
  });
}

export function exportProjectHandoff(dataDir: string, projectId: string): Buffer {
  if (!PROJECT.test(projectId)) throw new InputError('项目编号无效');
  return offline(dataDir, (db, home) => {
    const installed = readInstalled(db, projectId);
    home.assertWritable(projectId, installed);
    return exportBundle(db, home, projectId, installed!, dataDir);
  });
}

export function stageProjectHandoff(dataDir: string, bytes: Buffer, trustedSource: ProjectHomeIdentity, replace = false): ProjectHomeIdentity {
  return offline(dataDir, (db, home) => {
    const bundle = parseBundle(db, bytes);
    if (bundle.source.id !== trustedSource.id || bundle.source.public_key !== trustedSource.public_key) throw new InputError('移交包与已核实的源服务身份不一致');
    requireTargetReady(db, bundle);
    home.stageIncoming({ project_id: bundle.project_id, source: trustedSource, generation: bundle.generation, bundle_sha256: digestOf(bytes) }, replace);
    return home.identity;
  });
}

export function freezeProjectHandoff(dataDir: string, bytes: Buffer, targetServiceId: string): ProjectHandoff {
  return offline(dataDir, (db, home) => {
    const bundle = parseBundle(db, bytes);
    if (bundle.source.id !== home.identity.id || bundle.source.public_key !== home.identity.public_key) throw new InputError('这份移交包来自另一服务');
    const installed = readInstalled(db, bundle.project_id);
    if (installed === undefined || bundle.generation !== installed.generation + 1) throw new InputError('项目移交包的数据代次未核实');
    return home.freezeForTransfer({ project_id: bundle.project_id, target: targetServiceId, bundle_sha256: digestOf(bytes) }, installed,
      () => digestOf(exportBundle(db, home, bundle.project_id, installed, dataDir, bundle.format)));
  });
}

export function importProjectHandoff(
  dataDir: string, bytes: Buffer, receipt: ProjectHandoff,
  testHooks: { afterLedgerInstall?: () => void } = {},
): ProjectOwnership {
  const digest = digestOf(bytes);
  return offline(dataDir, (db, home) => {
    const bundle = parseBundle(db, bytes);
    if (receipt.bundle_sha256 !== digest || receipt.project_id !== bundle.project_id || receipt.source_service !== bundle.source.id || receipt.generation !== bundle.generation) throw new InputError('移交凭证与待接管的数据不一致');
    const ownership = home.acceptIncoming(receipt, (claim, handoff) => {
      const prior = db.get<{ value_json: string }>('SELECT value_json FROM setting WHERE key = ?', INSTALL_KEY(bundle.project_id));
      const retry = JSON.stringify({ transfer_id: handoff.transfer_id, bundle_sha256: digest });
      if (prior?.value_json !== retry) requireTargetReady(db, bundle);
      prepareHandoffFiles(dataDir, bundle.files, handoff.transfer_id, digest);
      const installed = insertBundle(db, bundle, claim, handoff);
      testHooks.afterLedgerInstall?.();
      return installed;
    });
    const marker = db.get<{ value_json: string }>('SELECT value_json FROM setting WHERE key = ?', INSTALL_KEY(bundle.project_id));
    const installed = readInstalled(db, bundle.project_id);
    if (!db.get('SELECT 1 FROM project WHERE id = ?', bundle.project_id)
      || installed?.service_id !== ownership.service_id || installed.generation !== ownership.generation
      || marker?.value_json !== JSON.stringify({ transfer_id: receipt.transfer_id, bundle_sha256: digest })) {
      throw new InputError('目标账本缺少接管记录，请恢复接管后的目标账本再核实');
    }
    verifyHandoffFiles(dataDir, bundle.files);
    return ownership;
  });
}
