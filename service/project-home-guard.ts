import { V72_NEW_TABLES } from './migrate-v72.ts';
import type { DatabaseSync } from 'node:sqlite';
import { PROJECT_HOME_KEY_PREFIX, type ProjectHome, type ProjectOwnership } from './project-home.ts';

// Every table is classified below. Names here follow direct foreign keys first, then the
// few persisted JSON references in agreements, audit and messages. A new table must make
// its ownership rule explicit before a guarded ledger can open.
const scopes: Record<string, (row: string) => readonly string[]> = {
  project: (r) => [`SELECT ${r}.id`],
  task: (r) => [`SELECT ${r}.project_id`, `SELECT project_id FROM task WHERE id = ${r}.parent_id`],
  run: (r) => [task(r, 'task_id')],
  message: (r) => [`SELECT ${r}.project_id`, task(r, 'task_id'), `SELECT project_id FROM router_segment WHERE id = ${r}.segment_id`],
  input: (r) => [task(r, 'task_id'), run(r, 'run_id'), message(r, 'message_id')],
  approval: (r) => [
    `SELECT ${r}.project_id`,
    task(r, 'task_id'),
    run(r, 'run_id'),
    task(r, 'review_task_id'),
    `SELECT m.project_id FROM accepted_event e JOIN message m ON m.id = e.message_id WHERE e.id = ${r}.origin_event_id`,
  ],
  accepted_event: (r) => [
    ...agentKeyProjects(`${r}.recipient_key`),
    message(r, 'message_id'),
    `SELECT project_id FROM task WHERE id = CASE WHEN substr(${r}.thread_key, 1, 5) = 'task:' THEN substr(${r}.thread_key, 6) ELSE ${r}.thread_key END`,
    `SELECT project_id FROM router_segment WHERE id = CASE WHEN substr(${r}.thread_key, 1, 8) = 'segment:' THEN substr(${r}.thread_key, 9) ELSE ${r}.thread_key END`,
  ],
  breaker_scope: (r) => [
    ...breakerScopeProjects(`${r}.scope_key`),
    ...agentKeyProjects(`CASE WHEN typeof(${r}.record_json) = 'text' AND json_valid(${r}.record_json) AND json_type(${r}.record_json) = 'object' THEN json_extract(${r}.record_json, '$.agentId') ELSE NULL END`),
  ],
  consolidation_cursor: (r) => agentKeyProjects(`${r}.agent_key`),
  router_segment: direct,
  router_context: direct,
  router_call: direct,
  router_exchange: (r) => [message(r, 'message_id'), `SELECT project_id FROM router_context WHERE id = ${r}.context_id`],
  push: (r) => [
    `SELECT ${r}.project_id`,
    ...agentKeyProjects(`${r}.recipient_key`),
    ...breakerScopeProjects(`${r}.breaker_scope`),
  ],
  notification_batch: (r) => [
    ...agentKeyProjects(`${r}.recipient_key`),
    `SELECT push.project_id FROM json_each(CASE WHEN typeof(${r}.item_ids_json) = 'text' AND json_valid(${r}.item_ids_json) AND json_type(${r}.item_ids_json) = 'array' THEN ${r}.item_ids_json ELSE '[]' END) item JOIN push ON push.id = item.value`,
    `SELECT p.id FROM json_each(CASE WHEN typeof(${r}.item_ids_json) = 'text' AND json_valid(${r}.item_ids_json) AND json_type(${r}.item_ids_json) = 'array' THEN ${r}.item_ids_json ELSE '[]' END) item JOIN push ON push.id = item.value JOIN project p ON p.id = push.recipient_key OR 'project:' || p.id = push.recipient_key OR (typeof(push.recipient_key) = 'text' AND substr(push.recipient_key, 1, length('project:' || p.id || ':lead:')) = 'project:' || p.id || ':lead:') OR (typeof(push.breaker_scope) = 'text' AND json_valid(push.breaker_scope) AND json_type(push.breaker_scope) = 'array' AND (json_extract(push.breaker_scope, '$[0]') = p.id OR json_extract(push.breaker_scope, '$[0]') = 'project:' || p.id OR (typeof(json_extract(push.breaker_scope, '$[0]')) = 'text' AND substr(json_extract(push.breaker_scope, '$[0]'), 1, length('project:' || p.id || ':lead:')) = 'project:' || p.id || ':lead:')))`,
    `SELECT pl.project_id FROM json_each(CASE WHEN typeof(${r}.item_ids_json) = 'text' AND json_valid(${r}.item_ids_json) AND json_type(${r}.item_ids_json) = 'array' THEN ${r}.item_ids_json ELSE '[]' END) item JOIN push ON push.id = item.value JOIN project_lead pl ON pl.id = push.recipient_key OR 'lead:' || pl.id = push.recipient_key OR (typeof(push.breaker_scope) = 'text' AND json_valid(push.breaker_scope) AND json_type(push.breaker_scope) = 'array' AND (json_extract(push.breaker_scope, '$[0]') = pl.id OR json_extract(push.breaker_scope, '$[0]') = 'lead:' || pl.id))`,
  ],
  trigger_rule: direct,
  trigger_cursor: (r) => [`SELECT project_id FROM trigger_rule WHERE id = ${r}.trigger_id`],
  trigger_fire: direct,
  inbound_receipt_reply: (r) => [`SELECT project_id FROM trigger_fire WHERE id = ${r}.fire_id`],
  machine_invite: direct,
  machine_material: (r) => [`SELECT project_id FROM machine_invite WHERE id = ${r}.invite_id`, run(r, 'run_id')],
  machine: (r) => [`SELECT project_id FROM machine_invite WHERE id = ${r}.invite_id`],
  outbox: projectOutboxScopes,
  inbound_source: (r) => [`SELECT value FROM json_each(${r}.projects_json)`, `SELECT ${r}.streak_project_id`],
  inbound_key: (r) => [`SELECT allowed.value FROM inbound_source, json_each(inbound_source.projects_json) AS allowed WHERE inbound_source.id = ${r}.source_id`],
  usage: (r) => [run(r, 'run_id'), `SELECT project_id FROM router_context WHERE id = ${r}.context_id`],
  project_file: (r) => [`SELECT ${r}.project_id`, message(r, 'message_id')],
  project_files_cleanup: direct,
  project_file_cleanup: direct,
  project_lead: direct,
  perf_task_state: (r) => [task(r, 'task_id')],
  perf_lead_poll: direct,
  work_cleanup: direct,
  im_group_binding: direct,
  wiki_grant: direct,
  config_proposal: direct,
  action_card: direct,
  change: (r) => [
    task(r, 'task_id'), run(r, 'run_id'), message(r, 'message_id'),
    `SELECT project_id FROM router_call WHERE id = ${r}.tool_call_id`,
    `SELECT json_extract(${r}.detail_json, '$.project_id')`,
    `SELECT COALESCE(approval.project_id, task.project_id) FROM approval LEFT JOIN task ON task.id = approval.task_id WHERE typeof(${r}.detail_json) = 'text' AND json_valid(${r}.detail_json) AND approval.id = json_extract(${r}.detail_json, '$.approval_id')`,
  ],
  setting: () => [],
};
const serviceTables = new Set([...V72_NEW_TABLES, 'account', 'machine_login', 'machine_login_refusal', 'login_state', 'node_pool', 'compute_instance', 'compute_operation', 'router_template', 'front_desk', 'im_group_context', 'wiki_vault', 'wiki_page', 'wiki_commit', 'consolidation_attempt', 'skill_source']);

function agentKeyProjects(expr: string): readonly string[] {
  return [
    `SELECT CASE
       WHEN typeof(${expr}) = 'text' AND substr(${expr}, 1, 8) = 'project:' AND instr(substr(${expr}, 9), ':lead:') > 0
         THEN substr(${expr}, 9, instr(substr(${expr}, 9), ':lead:') - 1)
       WHEN typeof(${expr}) = 'text' AND substr(${expr}, 1, 8) = 'project:'
         THEN substr(${expr}, 9)
       ELSE NULL
     END`,
    `SELECT id FROM project WHERE id = ${expr}`,
    `SELECT project_id FROM project_lead WHERE id = ${expr}
       OR (typeof(${expr}) = 'text' AND substr(${expr}, 1, 5) = 'lead:' AND id = substr(${expr}, 6))
       OR (typeof(${expr}) = 'text' AND substr(${expr}, 1, 8) = 'project:' AND instr(substr(${expr}, 9), ':lead:') > 0
           AND id = substr(substr(${expr}, 9), instr(substr(${expr}, 9), ':lead:') + 6))`,
  ];
}

function breakerScopeProjects(expr: string): readonly string[] {
  return agentKeyProjects(
    `CASE WHEN typeof(${expr}) = 'text' AND json_valid(${expr}) AND json_type(${expr}) = 'array' THEN json_extract(${expr}, '$[0]') ELSE NULL END`,
  );
}

function direct(row: string): readonly string[] {
  return [`SELECT ${row}.project_id`];
}

function task(row: string, id: string): string {
  return `SELECT project_id FROM task WHERE id = ${row}.${id}`;
}

function run(row: string, id: string): string {
  return `SELECT task.project_id FROM run JOIN task ON task.id = run.task_id WHERE run.id = ${row}.${id}`;
}

function message(row: string, id: string): string {
  return `SELECT project_id FROM message WHERE id = ${row}.${id}`;
}

export function projectOutboxScopes(row: string): readonly string[] {
  const payload = `${row}.payload_json`;
  // `results` and `remind` wrap original payloads; inspect both before licensing an effect.
  const items = `SELECT ${payload} AS value UNION ALL SELECT value FROM json_each(${payload}, '$.items')`;
  const possible = [
    ['project_id', 'p.id'], ['task_id', 'task.id'], ['run_id', 'run.id'],
    ['message_id', 'message.id'], ['approval_id', 'approval.id'], ['trigger_id', 'trigger_rule.id'],
  ].map(([key, value]) =>
    `${value} IN (json_extract(item.value, '$.${key}'), json_extract(item.value, '$.payload.${key}'))`,
  );
  return [
    `SELECT p.id FROM (${items}) item JOIN project p ON ${possible[0]}
     UNION SELECT task.project_id FROM (${items}) item JOIN task ON ${possible[1]}
     UNION SELECT task.project_id FROM (${items}) item JOIN run ON ${possible[2]} JOIN task ON task.id = run.task_id
     UNION SELECT message.project_id FROM (${items}) item JOIN message ON ${possible[3]}
     UNION SELECT COALESCE(approval.project_id, task.project_id) FROM (${items}) item JOIN approval ON ${possible[4]} LEFT JOIN task ON task.id = approval.task_id
     UNION SELECT trigger_rule.project_id FROM (${items}) item JOIN trigger_rule ON ${possible[5]}`,
  ];
}

export function bindProjectHomeGuard(connection: DatabaseSync, home: ProjectHome) {
  const tables = connection.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all();
  const unknown = tables.filter(({ name }) => typeof name !== 'string' || (!Object.hasOwn(scopes, name) && !serviceTables.has(name)));
  if (unknown.length) throw new Error('这些账本表未声明项目归属：' + unknown.map(({ name }) => name).join('、'));
  const ownership = connection.prepare('SELECT value_json FROM setting WHERE key = ?');
  let refusal: unknown;
  const assertGuarded = (fn: () => void): number => {
    try {
      if (!home.isGuarded()) throw new Error('项目账本写入必须在归属锁内');
      fn();
      return 1;
    } catch (error) {
      refusal = error;
      throw error;
    }
  };
  connection.function('tycho_assert_project_write', (id) => assertGuarded(() => {
    if (typeof id !== 'string') throw new Error('账本行引用了无效的项目');
    const raw = ownership.get(PROJECT_HOME_KEY_PREFIX + id)?.value_json;
    const installed = typeof raw === 'string' ? JSON.parse(raw) as ProjectOwnership : undefined;
    home.assertLedgerWrite(id, installed);
  }));
  connection.function('tycho_assert_project_install', (key, raw) => assertGuarded(() => {
    if (typeof key !== 'string' || typeof raw !== 'string') throw new Error('账本行引用了无效的项目归属');
    home.assertInstall(key.slice(PROJECT_HOME_KEY_PREFIX.length), JSON.parse(raw) as ProjectOwnership);
  }));
  for (const { name } of tables) {
    if (typeof name !== 'string' || !Object.hasOwn(scopes, name)) continue;
    for (const operation of ['INSERT', 'UPDATE', 'DELETE']) {
      // The old scope may itself be the only scope if an update tries to detach it.
      const rows = operation === 'INSERT' ? ['NEW'] : operation === 'DELETE' ? ['OLD'] : ['OLD', 'NEW'];
      const statements = name === 'setting'
        ? rows.map((row) => `SELECT tycho_assert_project_install(${row}.key, ${operation === 'UPDATE' ? 'NEW.value_json' : row + '.value_json'})
           WHERE substr(${row}.key, 1, ${PROJECT_HOME_KEY_PREFIX.length}) = '${PROJECT_HOME_KEY_PREFIX}'`)
        : [`SELECT tycho_assert_project_write(project) FROM (
            WITH projects(project) AS (${rows.flatMap(scopes[name]!).join(' UNION ')}) SELECT project FROM projects
          ) WHERE project IS NOT NULL`];
      connection.exec(`
        CREATE TEMP TRIGGER project_guard_${name}_${operation} BEFORE ${operation} ON main."${name}"
        BEGIN
          ${statements.join(';\n          ')};
        END;
      `);
    }
  }
  return {
    takeRefusal(): unknown {
      const captured = refusal;
      refusal = undefined;
      return captured;
    },
  };
}
