// The usage report's corpus: the rows a report is asked to handle, written straight into a v64
// ledger so that the same bytes can be read by the program that wrote them and by the v65 one.
//
// It is deliberately not built through the ledger's own API: the report under test is the whole
// subject here, and a `usageReport` call that needed `openLedger` to run could never be compared
// with the version of it that predates the narrow columns (tests/fixtures/usage/make-usage-golden.ts
// runs this against a pre-v65 checkout). Plain SQL inserts are also what makes every shape
// reachable: a round from before the role table was retired, a round whose snapshot records
// nothing, a round of a deleted project, and a row of use whose unit a deletion kept.
import type { DatabaseSync } from 'node:sqlite';

const AT = '2026-11-10T09:00:00.000Z';
const BIG_BRIEF = 'x'.repeat(200_000);

// A round that reported nothing is still a round: it is counted, with no figure (docs/design/usage.md §4).
const HISTORY_ROLE = {
  id: 'review', name: '独立复核', description: '读绑定的产物和证据，回 pass、reject 或 cannot。',
  default_tier: 'decide', permission: 'read', deliverable: 'verdict', needs_review: false,
};

function snapshot(value: unknown): string {
  return typeof value === 'string' ? value : JSON.stringify(value);
}

interface Run {
  id: string; task: string; ended: string; started: string | null;
  login: string | null; loginName: string | null; machine: string | null;
  snapshot: unknown;
}

// Shapes on purpose, one thing each:
//   current  a round as this program writes it: executor, its login's executor and a tier;
//   historical  the retired three tiers, a role object, and one round whose role is the bare
//     string an even older ledger held;
//   absent/nulls/blanks  a snapshot that says nothing, one whose every field is JSON null, and
//     one whose tier and executor are the empty string (a recorded value, not a missing one);
//   non-object  valid JSON that is not an object, where every path is NULL;
//   ownerless  a Task of no project (a knowledge gate belongs to none), which is what a deleted
//     project leaves behind that still has a Round: the deletion takes the Rounds themselves,
//     and their use survives as its own unit below.
const RUNS: readonly Run[] = [
  { id: 'r-current', task: 't-1', started: '2026-11-10T08:00:00.000Z', ended: '2026-11-10T08:30:00.000Z', login: 'acct-claude', loginName: 'h1/claude', machine: 'h1',
    snapshot: { brief: 'b', executor: 'claude', login: { executor: 'claude' }, tier: 'standard', tier_value: { kind: 'ref', value: '/tiers/standard.json' }, timeout_ms: 1000 } },
  { id: 'r-historical-decide', task: 't-2', started: '2026-11-10T23:30:00.000Z', ended: '2026-11-10T23:50:00.000Z', login: 'acct-codex', loginName: 'h1/codex', machine: 'h1',
    snapshot: { brief: 'b', executor: 'codex', login: { executor: 'codex' }, tier: 'decide', role: HISTORY_ROLE, tier_value: { kind: 'ref', value: '/tiers/decide.json' }, timeout_ms: 1000 } },
  { id: 'r-historical-execute', task: 't-1', started: '2026-11-11T01:00:00.000Z', ended: '2026-11-11T01:10:00.000Z', login: 'acct-claude', loginName: 'h1/claude', machine: 'h1',
    // No executor of its own: the login's stands in, as COALESCE read it.
    snapshot: { brief: 'b', login: { executor: 'claude' }, tier: 'execute', role: 'implement', tier_value: { kind: 'ref', value: '/tiers/execute.json' }, timeout_ms: 1000 } },
  { id: 'r-historical-operate', task: 't-3', started: '2026-11-11T02:00:00.000Z', ended: '2026-11-11T02:20:00.000Z', login: 'acct-gemini', loginName: 'h2/gemini', machine: 'h2',
    snapshot: { brief: 'b', executor: 'gemini', login: { executor: 'gemini' }, tier: 'operate', role: { id: 'verify', name: '运维操作' }, tier_value: { kind: 'ref', value: '/tiers/operate.json' }, timeout_ms: 1000 } },
  { id: 'r-absent', task: 't-2', started: '2026-11-11T03:00:00.000Z', ended: '2026-11-11T03:00:10.000Z', login: 'acct-claude', loginName: 'h1/claude', machine: 'h1',
    snapshot: {} },
  { id: 'r-nulls', task: 't-2', started: '2026-11-11T04:00:00.000Z', ended: '2026-11-11T04:00:10.000Z', login: null, loginName: null, machine: null,
    snapshot: { role: null, tier: null, executor: null, login: { executor: 'dsh' } } },
  { id: 'r-blank', task: 't-3', started: '2026-11-11T05:00:00.000Z', ended: '2026-11-11T05:00:10.000Z', login: 'acct-gemini', loginName: 'h2/gemini', machine: 'h2',
    // The empty string is a recorded value: COALESCE does not fall through to the login's executor.
    snapshot: { tier: '', executor: '', login: { executor: 'claude' } } },
  { id: 'r-non-object', task: 't-3', started: '2026-11-11T06:00:00.000Z', ended: '2026-11-11T06:00:10.000Z', login: 'acct-gemini', loginName: 'h2/gemini', machine: 'h2',
    snapshot: '[1,2]' },
  { id: 'r-ownerless', task: 't-ownerless', started: '2026-11-11T07:00:00.000Z', ended: '2026-11-11T07:00:10.000Z', login: 'acct-claude', loginName: 'h1/claude', machine: 'h1',
    snapshot: { executor: 'claude', tier: 'standard', role: { id: 'analyse', name: '只读调研' } } },
  { id: 'r-big', task: 't-3', started: '2026-11-11T08:00:00.000Z', ended: '2026-11-11T08:40:00.000Z', login: 'acct-codex', loginName: 'h1/codex', machine: 'h1',
    snapshot: { brief: BIG_BRIEF, executor: 'codex', login: { executor: 'codex' }, tier: 'standard', tier_value: { kind: 'ref', value: '/tiers/standard.json' }, timeout_ms: 1000 } },
  // One round that started and said nothing at all, and one that never started but reported use.
  { id: 'r-silent', task: 't-1', started: '2026-11-11T09:00:00.000Z', ended: '2026-11-11T09:01:00.000Z', login: 'acct-claude', loginName: 'h1/claude', machine: 'h1',
    snapshot: { executor: 'claude', tier: 'standard' } },
];

export const USAGE_WINDOWS = [
  { name: 'two days, UTC', from: '2026-11-10T00:00:00.000Z', to: '2026-11-12T00:00:00.000Z', tzOffsetMinutes: 0 },
  { name: 'two days, eight hours east', from: '2026-11-10T00:00:00.000Z', to: '2026-11-12T00:00:00.000Z', tzOffsetMinutes: 480 },
  { name: 'two days, five hours west', from: '2026-11-10T00:00:00.000Z', to: '2026-11-12T00:00:00.000Z', tzOffsetMinutes: -300 },
  { name: 'the second day only', from: '2026-11-11T00:00:00.000Z', to: '2026-11-12T00:00:00.000Z', tzOffsetMinutes: 0 },
  { name: 'a window that ends inside the first day', from: '2026-11-10T00:00:00.000Z', to: '2026-11-10T23:59:00.000Z', tzOffsetMinutes: 0 },
  { name: 'a window that holds nothing', from: '2026-11-01T00:00:00.000Z', to: '2026-11-02T00:00:00.000Z', tzOffsetMinutes: 0 },
] as const;

export function seedUsageCorpus(conn: DatabaseSync): void {
  conn.prepare('INSERT INTO project (id, created_at, name) VALUES (?, ?, ?)').run('p-alpha', AT, '试跑');
  conn.prepare('INSERT INTO project (id, created_at, name) VALUES (?, ?, ?)').run('p-beta', AT, '另一个项目');
  // The project of `t-ownerless` is none at all: a Task of no project is one a knowledge gate
  // makes, and it is the only shape left after a project's deletion that still has a Round.
  const task = conn.prepare('INSERT INTO task (id, created_at, project_id, title, goal, state, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)');
  task.run('t-1', AT, 'p-alpha', '第一个任务', '目标', 'done', 'owner');
  task.run('t-2', AT, 'p-alpha', '第二个任务', '目标', 'done', 'owner');
  task.run('t-3', AT, 'p-beta', '第三个任务', '目标', 'done', 'owner');
  task.run('t-ownerless', AT, null, '不属于任何项目的任务', '目标', 'done', 'owner');
  const run = conn.prepare(`INSERT INTO run (id, created_at, task_id, task_revision, login_id, login_name, host, state, marker, snapshot_json, started_at, ended_at, machine_id)
    VALUES (?, ?, ?, 1, ?, ?, ?, 'ended', ?, ?, ?, ?, ?)`);
  for (const each of RUNS) {
    run.run(each.id, AT, each.task, each.login, each.loginName, each.machine ?? 'h1', `tycho-run:${each.id}`, snapshot(each.snapshot), each.started, each.ended, each.machine);
  }
  const context = conn.prepare(`INSERT INTO router_context (id, created_at, project_id, marker, state, login_id, login_name, launch_json)
    VALUES (?, ?, ?, ?, 'open', ?, ?, ?)`);
  context.run('rc-1', AT, 'p-alpha', 'router-1', 'acct-codex', 'h1/codex', JSON.stringify({ executor: 'codex' }));
  context.run('rc-2', AT, 'p-beta', 'router-2', 'acct-gemini', 'h2/gemini', JSON.stringify({}));
  const usage = conn.prepare(`INSERT INTO usage (id, at, run_id, context_id, login_id, model, model_basis, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, list_cost_usd, duration_ms, dropped_source, dropped_unit)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  // A round's use, two models of it, one of them priced and one of them not.
  usage.run('u-1', '2026-11-10T08:30:00.000Z', 'r-current', null, null, 'claude-sonnet-4-6', 'reported', 100, 20, 5, 4, 0.5, null, null, null);
  usage.run('u-2', '2026-11-10T08:30:00.000Z', 'r-current', null, null, 'gpt-5', 'tier', 10, 2, null, null, null, null, null, null);
  usage.run('u-3', '2026-11-10T23:50:00.000Z', 'r-historical-decide', null, null, null, 'tier', 7, 1, null, null, null, null, null, null);
  usage.run('u-4', '2026-11-11T01:10:00.000Z', 'r-historical-execute', null, null, 'claude-opus-4-7', 'reported', 40, 8, 2, 0, 0.25, null, null, null);
  usage.run('u-5', '2026-11-11T02:20:00.000Z', 'r-historical-operate', null, null, 'gemini-3-pro', 'reported', 30, 6, null, null, 0.1, null, null, null);
  // A round that never started but reported use.
  usage.run('u-6', '2026-11-11T08:40:00.000Z', 'r-big', null, null, 'gpt-5-codex', 'reported', 900, 90, 10, 0, 1.5, null, null, null);
  // A Router turn, and a quota read the login itself stands for.
  usage.run('u-7', '2026-11-10T10:00:00.000Z', null, 'rc-1', null, 'claude-sonnet-4-6', 'reported', 50, 5, null, null, 0.2, null, null, null);
  usage.run('u-8', '2026-11-10T11:00:00.000Z', null, null, 'acct-x', null, 'tier', 12, 3, null, null, null, null, null, null);
  // What a project's deletion kept: one round's use and one turn's, each kept as its own unit
  // (the round and the context they stood for are gone from the ledger).
  usage.run('u-9', '2026-11-11T07:00:10.000Z', null, null, 'acct-claude', null, null, null, null, null, null, null, 1234, 'run', 'run:r-deleted');
  usage.run('u-10', '2026-11-11T07:30:00.000Z', null, null, 'acct-gemini', null, null, null, null, null, null, null, 4567, 'router', 'router:rc-deleted@2026-11-11T07:30:00.000Z');
}
