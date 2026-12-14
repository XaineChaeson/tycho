// Guards the v1.4.0 Wave B4 contract: one placement model for the Project Router and a Domain
// Lead, and the owner's two local-access grants (`readonly` / `controller`).
//
// The failures this file stands in the way of:
//   - the v69 -> v70 migration losing, reshaping or not converging the `project` table, so an
//     upgraded ledger is not the ledger a fresh program makes;
//   - a Router with `placement_mode = 'machine'` silently running on the Host (or a Host
//     placement silently being sent to a machine);
//   - a machine that is offline, unconfigured, or not upgraded being read as "run it here";
//   - the owner's `controller` grant being handed out without the owner, or a node that cannot
//     host one silently getting a read-only turn instead;
//   - an untrusted inbound turn inheriting the owner's controller grant;
//   - the prompt keeping the read-only orchestration clause the grant contradicts;
//   - the read projections saying something other than what a launch would do.
import './guard.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { localAccessForTurn, placementOf } from '../service/agent-placement.ts';
import { createConfigRegistry } from '../service/config-registry.ts';
import { Db, SCHEMA_VERSION } from '../service/db.ts';
import { createLeadTurnAuth } from '../service/lead-turn-auth.ts';
import { V70_PROJECT_COLUMNS, V70_SCHEMA_VERSION } from '../service/migrate-v70.ts';
import { applyV71Migration } from '../service/migrate-v71.ts';
import { createNodes } from '../service/nodes.ts';
import { createRemoteLeadTurns } from '../service/remote-lead-turns.ts';
import { basePromptForScope, routerPromptForLocale } from '../service/router-prompt.ts';
import { createSessionHost, type RemoteLeadTurnRunner, type RouterLaunch } from '../service/session-host.ts';
import { createSettings } from '../service/settings.ts';
import { createTools } from '../service/tools.ts';
import { claudeTier, fixture, NODES_TUNED, USER } from './helpers.ts';

const SCHEMA_V69_URL = new URL('./fixtures/ledger/schema-v69.sql', import.meta.url);
const SCHEMA_V68_URL = new URL('./fixtures/ledger/v68.sql', import.meta.url);
const FACTS = { node_id: 'b4b4b4b4b4b4b4b4', name: 'b4-box', hostname: 'b4-box', platform: 'test' };

const waitUntil = async (done: () => boolean, ms = 8000): Promise<void> => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (done()) return;
    await nextTurn();
  }
  assert.fail('condition not reached in time');
};

const hashOf = (path: string): string => createHash('sha256').update(readFileSync(path)).digest('hex');

// The whole shape a ledger's schema makes: tables, their columns with defaults, and their indexes.
// Two ledgers of the same version answer identically.
function schemaShape(conn: DatabaseSync): unknown {
  const tables = (conn.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[])
    .map((row) => row.name);
  const columns = Object.fromEntries(tables.map((table) => [table,
    conn.prepare(`SELECT name, type, "notnull", dflt_value, pk FROM pragma_table_info('${table}') ORDER BY cid`).all()]));
  const indexes = (conn.prepare("SELECT name, tbl_name, sql FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL ORDER BY name").all() as { name: string; tbl_name: string; sql: string }[])
    .map((row) => ({ name: row.name, table: row.tbl_name, sql: row.sql.replace(/\s+/g, ' ').trim() }));
  return { tables, columns, indexes };
}

const projectDefaults = (conn: DatabaseSync): Record<string, unknown> => Object.fromEntries(
  (conn.prepare("SELECT name, dflt_value FROM pragma_table_info('project')").all() as { name: string; dflt_value: unknown }[])
    .filter((column) => V70_PROJECT_COLUMNS.some((each) => each.name === column.name))
    .map((column) => [column.name, column.dflt_value]));

function seedFrom(sqlPath: URL, name: string): { dir: string; path: string } {
  const dir = mkdtempSync(join(tmpdir(), `tycho-${name}-`));
  const path = join(dir, 'ledger.db');
  const conn = new DatabaseSync(path);
  try {
    conn.exec(readFileSync(sqlPath, 'utf8'));
  } finally {
    conn.close();
  }
  return { dir, path };
}

const openWritable = (path: string): void => {
  const db = new Db(path, false, {}, { log: () => {} });
  db.close();
};

test('v69 -> v70 upgrades `project` column-for-column to a fresh latest ledger, and reruns converge', (t) => {
  assert.equal(SCHEMA_VERSION, 72);
  assert.equal(V70_SCHEMA_VERSION, 70);
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { tycho: { ledger: number; basis: string } };
  assert.equal(pkg.tycho.ledger, 72);
  assert.ok(pkg.tycho.basis.includes('70 → 71'), 'the ledger basis names the step it upgrades from');

  const { dir, path } = seedFrom(SCHEMA_V69_URL, 'b4-v70');
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const freshPath = join(dir, 'fresh.db');
  openWritable(path);
  openWritable(freshPath);

  using upgraded = new DatabaseSync(path, { readOnly: true });
  using fresh = new DatabaseSync(freshPath, { readOnly: true });
  assert.equal(String(upgraded.prepare("SELECT value_json FROM setting WHERE key = 'schema_version'").get()!['value_json']), '72');
  assert.equal((upgraded.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, 0);
  assert.deepEqual(schemaShape(upgraded), schemaShape(fresh), 'an upgraded ledger is the ledger a fresh program makes');

  // The four columns arrive with the same defaults a fresh ledger writes.
  assert.deepEqual(projectDefaults(upgraded), projectDefaults(fresh));
  assert.deepEqual(projectDefaults(upgraded), {
    placement_mode: "'host'",
    placement_machines_json: "'[]'",
    offline_policy: "'queue'",
    local_access: "'readonly'",
  });
  assert.equal(upgraded.prepare('SELECT count(*) AS n FROM project').get()!['n'], 0, 'the fixture holds no project row, so upgrade invents none');

  // A rerun adds nothing and writes not one byte: the migration converges at the file level.
  const before = hashOf(path);
  openWritable(path);
  assert.equal(hashOf(path), before, 'a rerun of the same version writes nothing');
  {
    using conn = new DatabaseSync(path);
    assert.throws(() => applyV71Migration(conn), /schema_version 为 72/);
  }
});

test('v68 -> v69 -> v70 -> v71 chains losslessly to the same schema a fresh latest ledger has', (t) => {
  const { dir, path } = seedFrom(SCHEMA_V68_URL, 'b4-chain');
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const freshPath = join(dir, 'fresh.db');
  openWritable(path);
  openWritable(freshPath);
  using chained = new DatabaseSync(path, { readOnly: true });
  using fresh = new DatabaseSync(freshPath, { readOnly: true });
  assert.equal(String(chained.prepare("SELECT value_json FROM setting WHERE key = 'schema_version'").get()!['value_json']), '72');
  assert.deepEqual(schemaShape(chained), schemaShape(fresh));
});

test('the project placement writer refuses what cannot run and records what the owner asked for', (t) => {
  const f = fixture(t);
  const projectId = f.projectId;
  // `machine` with no candidate machine names nowhere to run, and an unknown value is refused.
  assert.throws(() => f.ledger.setProjectPlacement(projectId, { placement_mode: 'machine' }, USER), /至少要配置 1 台候选机器/);
  assert.throws(() => f.ledger.setProjectPlacement(projectId, { local_access: 'write' }, USER), /本机执行权不对/);
  assert.throws(() => f.ledger.setProjectPlacement(projectId, { offline_policy: 'sometimes' }, USER), /离线策略不对/);
  assert.deepEqual(f.ledger.agentPlacement(projectId, null), {
    placement_mode: 'host', placement_machines: [], offline_policy: 'queue', local_access: 'readonly',
  });

  // Handing out the grant closes the Router's own context: the process started under the old grant
  // must not serve another turn.
  const segment = f.ledger.ensureSegment(projectId, null);
  const context = f.ledger.openContext({
    projectId, segmentId: segment.id, marker: 'b4-router', hostMachineUid: null,
    launch: { executor: 'claude', local_access: 'readonly' }, knowledge: [],
  });
  assert.equal(f.ledger.getContext(context.id)!.state, 'open');
  f.ledger.setProjectPlacement(projectId, { local_access: 'controller' }, USER);
  assert.equal(f.ledger.getContext(context.id)!.state, 'closed');
  assert.equal(f.ledger.currentContext(projectId, null), undefined);
  assert.equal(f.ledger.agentPlacement(projectId, null).local_access, 'controller');
  assert.equal(f.peek<{ action: string }>('SELECT action FROM change WHERE action = ?', 'project.placement').length, 1);
});

test('an untrusted inbound turn is read-only whatever the owner granted, and a broken row grants nothing', () => {
  assert.equal(localAccessForTurn('controller', 'external'), 'readonly');
  assert.equal(localAccessForTurn('controller', 'owner'), 'controller');
  assert.equal(localAccessForTurn('controller', 'internal'), 'controller');
  assert.equal(localAccessForTurn('controller', null), 'controller');
  assert.deepEqual(placementOf({
    placement_mode: 'machine', placement_machines_json: '["uid-1"]', offline_policy: 'fallback_host', local_access: 'controller',
  }), { placement_mode: 'machine', placement_machines: ['uid-1'], offline_policy: 'fallback_host', local_access: 'controller' });
  // A record this build cannot read is read as the safe one, never as the permissive one.
  assert.deepEqual(placementOf({
    placement_mode: 'elsewhere' as never,
    placement_machines_json: 'not json',
    offline_policy: 'whenever' as never,
    local_access: 'admin' as never,
  }), { placement_mode: 'host', placement_machines: [], offline_policy: 'queue', local_access: 'readonly' });
});

function registryFixture(t: TestContext) {
  const f = fixture(t);
  const settings = createSettings({ ledger: f.ledger });
  f.ledger.joinMachine({ id: 'm-b4', host: 'b4-box', nodeId: 'n-b4', tokenHash: 'h-b4', platform: 'linux', source: null, ephemeral: false }, USER);
  const machine = f.ledger.getMachine('m-b4')!;
  const logins = {
    get: (id: string) => f.ledger.getAccount(id) ?? f.ledger.getMachineLoginById(id),
    list: () => [...f.ledger.listAccounts(), ...f.ledger.listMachineLogins()],
  };
  const registry = createConfigRegistry({ ledger: f.ledger, settings, logins, connected: () => true });
  return { ...f, settings, registry, machine };
}

test('the registry escalates a controller grant to L2 and never auto-applies it, and a revert restores readonly', (t) => {
  const h = registryFixture(t);
  h.settings.set('config.agentAutoApply', true, USER);
  const remote = h.registry.propose({
    actionId: 'agent.placement.set', actor: 'router', origin: 'internal', projectId: h.projectId,
    params: { project_id: h.projectId, placement_mode: 'machine', placement_machines: [h.machine.uid], local_access: 'controller' },
    reason: '主人要求这个项目总控直接在本机改代码',
  });
  assert.equal(remote.auto_applied, false, 'a controller grant is never applied without the owner');
  assert.equal(remote.proposal.risk_level, 'L2');
  assert.equal(remote.proposal.delivery, 'approve_diff');
  assert.equal(remote.proposal.status, 'pending');
  assert.equal(h.ledger.agentPlacement(h.projectId, null).local_access, 'readonly', 'the grant is not in force before approval');
  assert.ok(remote.proposal.diff.some((item) => item.after_text?.includes('可直接在本机修改文件与执行命令')),
    'the diff says in words what the owner is approving');

  const applied = h.registry.approve(remote.proposal.id, USER, '同意');
  assert.equal(applied.status, 'applied');
  assert.deepEqual(h.ledger.agentPlacement(h.projectId, null), {
    placement_mode: 'machine', placement_machines: [h.machine.uid], offline_policy: 'queue', local_access: 'controller',
  });
  h.registry.revert(remote.proposal.id, USER);
  assert.deepEqual(h.ledger.agentPlacement(h.projectId, null), {
    placement_mode: 'host', placement_machines: [], offline_policy: 'queue', local_access: 'readonly',
  }, 'the rollback takes back everything the proposal changed');

  // Readonly project router placement MUST also be L2 approve_diff and NEVER auto-apply!
  const routerReadonly = h.registry.propose({
    actionId: 'agent.placement.set', actor: 'router', origin: 'internal', projectId: h.projectId,
    params: { project_id: h.projectId, placement_mode: 'machine', placement_machines: [h.machine.uid], local_access: 'readonly' },
    reason: '总控改为指定机器只读运行',
  });
  assert.equal(routerReadonly.proposal.risk_level, 'L2');
  assert.equal(routerReadonly.proposal.delivery, 'approve_diff');
  assert.equal(routerReadonly.auto_applied, false, 'readonly project router placement must never auto-apply');
  assert.equal(routerReadonly.proposal.status, 'pending');
  assert.equal(h.ledger.agentPlacement(h.projectId, null).placement_mode, 'host');
  h.registry.approve(routerReadonly.proposal.id, USER, '同意总控只读放置');
  assert.deepEqual(h.ledger.agentPlacement(h.projectId, null), {
    placement_mode: 'machine', placement_machines: [h.machine.uid], offline_policy: 'queue', local_access: 'readonly',
  });

  // Domain Lead readonly AND controller placements MUST both be L2 approve_diff and NEVER auto-apply!
  const lead = h.ledger.createLead(h.projectId, { name: '本机编排分管' }, USER);
  const plain = h.registry.propose({
    actionId: 'agent.placement.set', actor: 'router', origin: 'internal', projectId: h.projectId,
    params: { project_id: h.projectId, lead_id: lead.id, placement_mode: 'machine', placement_machines: [h.machine.uid] },
    reason: '这个分管要在内网机器上直接排查',
  });
  assert.equal(plain.proposal.risk_level, 'L2');
  assert.equal(plain.proposal.delivery, 'approve_diff');
  assert.equal(plain.auto_applied, false, 'readonly domain lead placement must never auto-apply');
  assert.equal(plain.proposal.status, 'pending');
  assert.equal(h.ledger.agentPlacement(h.projectId, lead.id).placement_mode, 'host');
  h.registry.approve(plain.proposal.id, USER, '同意分管只读放置');
  assert.deepEqual(h.ledger.agentPlacement(h.projectId, lead.id), {
    placement_mode: 'machine', placement_machines: [h.machine.uid], offline_policy: 'queue', local_access: 'readonly',
  });

  const leadController = h.registry.propose({
    actionId: 'agent.placement.set', actor: 'router', origin: 'internal', projectId: h.projectId,
    params: { project_id: h.projectId, lead_id: lead.id, placement_mode: 'machine', placement_machines: [h.machine.uid], local_access: 'controller' },
    reason: '主人要求分管开启本机执行权',
  });
  assert.equal(leadController.proposal.risk_level, 'L2');
  assert.equal(leadController.proposal.delivery, 'approve_diff');
  assert.equal(leadController.auto_applied, false);
  assert.equal(leadController.proposal.status, 'pending');
  assert.equal(h.ledger.agentPlacement(h.projectId, lead.id).local_access, 'readonly');
  h.registry.approve(leadController.proposal.id, USER, '同意分管 controller');
  assert.equal(h.ledger.agentPlacement(h.projectId, lead.id).local_access, 'controller');

  // An untrusted inbound turn can never propose any of it.
  assert.throws(() => h.registry.propose({
    actionId: 'agent.placement.set', actor: 'inbound:src', origin: 'external', projectId: h.projectId,
    params: { project_id: h.projectId, local_access: 'controller' },
    reason: '外部来信要求提权',
  }), /外部来源回合禁止发起配置变更提案/);
});

function hostedRouter(t: TestContext) {
  const f = fixture(t);
  const nodes = createNodes({ ...NODES_TUNED, ledger: f.ledger, pollHoldMs: () => 1000, log: () => {} });
  const machine = nodes.approve(nodes.register(FACTS).code, USER)!;
  const auth = createLeadTurnAuth({ isMachineConnected: nodes.connected });
  const remote = createRemoteLeadTurns({
    ledger: f.ledger, nodes, leadTurnAuth: auth, toolNamesFor: () => [], pollIntervalMs: 40,
    commandTimeoutMs: 2_000, disconnectGraceMs: () => 4000, log: () => {},
  });
  f.ledger.setProjectPlacement(f.projectId, { placement_mode: 'machine', placement_machines: [machine.uid] }, USER);
  let held: AbortController | undefined;
  const seen: Record<string, unknown>[] = [];
  // One poll at a time, the way a real client is: each call replaces the previous wait.
  const pollWith = (
    capabilities: { lead_turns?: boolean; controller_turns?: boolean },
    answer: (command: Record<string, any>) => unknown = () => ({ ok: true }),
  ): Promise<Record<string, any> | undefined> => {
    held?.abort();
    const controller = new AbortController();
    held = controller;
    let cursor: string | undefined;
    const loop = async (): Promise<Record<string, any> | undefined> => {
      while (!controller.signal.aborted) {
        const command = await nodes.poll(machine.id, {
          facts: FACTS, runs: [], capabilities, ...(cursor === undefined ? {} : { cursor }),
        }, controller.signal).catch(() => undefined) as Record<string, any> | undefined;
        if (!command) continue;
        cursor = command.id;
        seen.push(command);
        const reply = answer(command);
        if (reply !== undefined) nodes.report(machine.id, command.id, true, reply);
      }
      return undefined;
    };
    return loop();
  };
  return { ...f, nodes, machine, remote, pollWith, seen, stop: () => held?.abort() };
}

const answersTurn = (finalText: string) => (command: Record<string, any>): unknown => {
  if (command.kind === 'lead_turn_start') return { turn_id: command.turn_id, started: true, pid: null };
  if (command.kind === 'lead_turn_status') {
    return { turn_id: command.turn_id, state: 'completed', final_text: finalText, init_seen: true, session_ref: 'sess-b4' };
  }
  return { ok: true };
};

test('a Router with a machine placement runs there; offline, unconfigured and un-upgraded cases are decided once', async (t) => {
  const h = hostedRouter(t);
  t.after(() => h.stop());

  // Nothing is connected yet: the message waits in the ledger rather than running here.
  assert.deepEqual(h.remote.shouldHandle(h.projectId, null), { mode: 'queue', reason: '托管机器（b4-box）当前离线，上线后将自动续接' });
  // The owner asked for the Host when the machines are away.
  h.ledger.setProjectPlacement(h.projectId, { offline_policy: 'fallback_host' }, USER);
  assert.deepEqual(h.remote.shouldHandle(h.projectId, null), { mode: 'host', fallbackReason: '托管机器（b4-box）当前离线，上线后将自动续接' });
  h.ledger.setProjectPlacement(h.projectId, { offline_policy: 'queue' }, USER);

  // The client is online and declares the capability the turn needs.
  void h.pollWith({ lead_turns: true });
  await waitUntil(() => h.nodes.connected(h.machine.id));
  assert.deepEqual(h.remote.shouldHandle(h.projectId, null), {
    mode: 'machine', machineId: h.machine.id, machineUid: h.machine.uid, localAccess: 'readonly',
  });

  // The owner's grant needs a client that says it hosts one: without it the turn waits, and it is
  // never quietly read-only and never quietly somewhere else.
  h.ledger.setProjectPlacement(h.projectId, { local_access: 'controller' }, USER);
  const waiting = h.remote.shouldHandle(h.projectId, null);
  assert.equal(waiting.mode, 'queue');
  assert.match(waiting.mode === 'queue' ? waiting.reason : '', /尚未声明支持本机执行权（controller）/);

  // A client that declares it takes the turn.
  void h.pollWith({ lead_turns: true, controller_turns: true });
  await waitUntil(() => h.nodes.reportedCapabilities(h.machine.id).controller_turns);
  assert.deepEqual(h.remote.shouldHandle(h.projectId, null), {
    mode: 'machine', machineId: h.machine.id, machineUid: h.machine.uid, localAccess: 'controller',
  });
});

test('a Router turn goes down the reverse channel with its own scope, its granted access and the machine-side folder cwd', async (t) => {
  const h = hostedRouter(t);
  t.after(() => h.stop());
  const folder = join(h.dir, 'code');
  h.ledger.setProjectSources(h.projectId, [{ kind: 'folder', path: folder, machine_uid: h.machine.uid }], USER);
  const first = h.ledger.projectSources(h.projectId)[0]!;
  assert.equal(first.kind === 'folder' ? first.path : null, folder);
  h.ledger.setProjectPlacement(h.projectId, { local_access: 'controller' }, USER);
  void h.pollWith({ lead_turns: true, controller_turns: true }, answersTurn('done'));
  await waitUntil(() => h.nodes.reportedCapabilities(h.machine.id).controller_turns);

  const message = h.ledger.receiveMessage({
    projectId: h.projectId, leadId: null, channel: 'console', externalId: 'b4-router-turn', actor: 'console', text: '把本机代码改一下',
  });
  const segment = h.ledger.ensureSegment(h.projectId, null);
  const context = h.ledger.openContext({
    projectId: h.projectId, segmentId: segment.id, marker: 'b4-router-turn', hostMachineUid: h.machine.uid,
    launch: { executor: 'claude', local_access: 'controller' }, knowledge: [],
  });
  const result = await h.remote.runner.runTurn({
    projectId: h.projectId, leadId: null, machineId: h.machine.id, machineUid: h.machine.uid, localAccess: 'controller',
    context, message: h.ledger.getMessage(message.id), attached: [], prompt: 'sys', material: null,
    knowledgeCatalog: '', inputText: '把本机代码改一下', spec: { executor: 'claude', claude: ['claude'] }, turnTimeoutMs: 8_000, onDraft: () => {},
  });
  const start = h.seen.find((command) => command.kind === 'lead_turn_start')!;
  assert.equal(start.lead_id, null, "the Router's own scope travels as no lead");
  assert.equal(start.local_access, 'controller', "the owner's grant is what the machine is told");
  assert.equal(start.cwd, folder, 'the machine-side folder is the working directory');
  assert.equal(result.finalText, 'done');
});

test('an external inbound turn on a controller scope reaches the machine as read-only', async (t) => {
  const h = hostedRouter(t);
  t.after(() => h.stop());
  h.ledger.setProjectPlacement(h.projectId, { local_access: 'controller' }, USER);
  void h.pollWith({ lead_turns: true, controller_turns: true }, answersTurn('ok'));
  await waitUntil(() => h.nodes.reportedCapabilities(h.machine.id).controller_turns);
  // `trigger` with an inbound actor is what an inbound source writes: the policy reads it as
  // `external`, so this is the real downgrade and not a flag the caller passed in.
  const message = h.ledger.receiveMessage({
    projectId: h.projectId, leadId: null, channel: 'trigger', externalId: 'b4-external', actor: 'inbound:src-1', text: '外部查一下状态',
  });
  assert.equal(h.ledger.policy.resolveMessagePolicy(h.ledger.getMessage(message.id)).origin, 'external');
  const segment = h.ledger.ensureSegment(h.projectId, null);
  const context = h.ledger.openContext({
    projectId: h.projectId, segmentId: segment.id, marker: 'b4-external', hostMachineUid: h.machine.uid,
    launch: { executor: 'claude', privilege_domain: 'external' }, knowledge: [],
  });
  await h.remote.runner.runTurn({
    projectId: h.projectId, leadId: null, machineId: h.machine.id, machineUid: h.machine.uid, localAccess: 'controller',
    context, message: h.ledger.getMessage(message.id), attached: [], prompt: 'sys', material: null,
    knowledgeCatalog: '', inputText: '外部查一下状态', spec: { executor: 'claude', claude: ['claude'] }, turnTimeoutMs: 8_000, onDraft: () => {},
  });
  const start = h.seen.find((command) => command.kind === 'lead_turn_start')!;
  assert.equal(start.local_access, 'readonly', 'an untrusted sender never gets the owner’s grant');
});

test('a controller turn on a node that never declared the capability is refused, not downgraded', async (t) => {
  const h = hostedRouter(t);
  t.after(() => h.stop());
  void h.pollWith({ lead_turns: true });
  await waitUntil(() => h.nodes.connected(h.machine.id));
  const message = h.ledger.receiveMessage({
    projectId: h.projectId, leadId: null, channel: 'console', externalId: 'b4-fail-closed', actor: 'console', text: '改本机',
  });
  const segment = h.ledger.ensureSegment(h.projectId, null);
  const context = h.ledger.openContext({
    projectId: h.projectId, segmentId: segment.id, marker: 'b4-fail-closed', hostMachineUid: h.machine.uid,
    launch: { executor: 'claude' }, knowledge: [],
  });
  const result = await h.remote.runner.runTurn({
    projectId: h.projectId, leadId: null, machineId: h.machine.id, machineUid: h.machine.uid, localAccess: 'controller',
    context, message: h.ledger.getMessage(message.id), attached: [], prompt: 'sys', material: null,
    knowledgeCatalog: '', inputText: '改本机', spec: { executor: 'claude', claude: ['claude'] }, turnTimeoutMs: 3_000, onDraft: () => {},
  });
  assert.equal(result.ok, false);
  assert.equal(result.notDelivered, true, 'the turn is put back rather than run as something else');
  assert.match(result.error ?? '', /尚未声明支持本机执行权（controller）/);
  assert.deepEqual(h.seen.filter((command) => command.kind === 'lead_turn_start'), [],
    'nothing was sent, so there is nothing that could have been downgraded');
});

test('the prompt loses the read-only clause exactly when the owner granted controller, for both scopes', () => {
  for (const leadId of [null, 'lead-1']) {
    const readonly = basePromptForScope(leadId, 'readonly');
    assert.match(readonly, /改代码改机派有回执线程|改代码或机器派有回执的 Worker 线程/);
    assert.doesNotMatch(readonly, /本机执行权（主人已授权/);
    const controller = basePromptForScope(leadId, 'controller');
    assert.doesNotMatch(controller, /改代码改机派有回执线程|改代码或机器派有回执的 Worker 线程/,
      'the grant contradicts that clause, so it is gone rather than argued with');
    assert.match(controller, /本机执行权（主人已授权：controller）/);
    assert.match(controller, /create_task/, 'every Tycho dispatch tool is still named');
    assert.match(controller, /只在主人配置的机器与目录里行动/);
    // The default is the read-only prompt, so a caller that forgets cannot grant anything.
    assert.equal(basePromptForScope(leadId), readonly);
    assert.ok(routerPromptForLocale(leadId, 'controller').startsWith(controller));
  }
});

test('the read projections answer with the placement a launch would follow, for the Router and a lead', async (t) => {
  const h = registryFixture(t);
  h.ledger.putAccount({ id: 'acc-b4', name: 'b4 账号', executor: 'claude', tiers: { standard: claudeTier('/x') } }, USER, 'cred-b4');
  const tools = createTools({
    ledger: h.ledger,
    runner: { interrupt: async () => 'ended', events: () => [], abandon: async () => {} },
    logins: {
      get: (id: string) => h.ledger.getAccount(id) ?? h.ledger.getMachineLoginById(id),
      list: () => [...h.ledger.listAccounts(), ...h.ledger.listMachineLogins()],
    },
    machines: { list: () => [] },
    accept: { accept: async () => ({ adopted: false, artifacts: [] }), sweep: () => {} } as never,
    dispatchPolicy: (id) => ({
      warn_percent: 85, max_runs_per_machine: 0, agent_auto_apply: false,
      global_slots: h.ledger.dispatchSlots(), project_slots: h.ledger.projectDispatchSlots(id),
      project_router: { account: h.ledger.getProject(id).router_account, tier: null },
      global_router: { account: 'acc-b4', tier: 'standard' },
    }),
  });
  const read = async (tool: string, args: Record<string, unknown> = {}): Promise<Record<string, any>> =>
    JSON.parse((await tools.call(tool, args, { actor: 'router' }, { projectId: h.projectId })).content[0]!.text) as Record<string, any>;

  const hostScope = (await read('get_project')).effective_router;
  assert.deepEqual(
    [hostScope.placement_mode, hostScope.placement_machines, hostScope.offline_policy, hostScope.local_access],
    ['host', [], 'queue', 'readonly'],
  );
  h.ledger.setProjectPlacement(h.projectId, {
    placement_mode: 'machine', placement_machines: [h.machine.uid], offline_policy: 'fallback_host', local_access: 'controller',
  }, USER);
  const machineScope = (await read('get_project')).effective_router;
  assert.deepEqual(
    [machineScope.placement_mode, machineScope.placement_machines, machineScope.offline_policy, machineScope.local_access],
    ['machine', [h.machine.uid], 'fallback_host', 'controller'],
  );
  // A lead reports its own placement, never the project's.
  const lead = h.ledger.createLead(h.projectId, { name: '只读分管' }, USER);
  const listed = (await read('list_leads')).leads.find((row: { id: string }) => row.id === lead.id);
  assert.deepEqual([listed.effective_router.placement_mode, listed.effective_router.local_access], ['host', 'readonly']);
});

test('a poisoned Router session is retired and the turn is asked again in a fresh one', { timeout: 30_000 }, async (t) => {
  const f = fixture(t);
  f.ledger.setWhitelist({ console: ['console'] }, USER);
  const launched: { leadId: string | null; prompt: string; localAccess: string; contextId: string }[] = [];
  let attempts = 0;
  const remoteRunner: RemoteLeadTurnRunner = {
    shouldHandle: (_projectId, leadId) => (leadId === null
      ? { mode: 'machine', machineId: 'b4-box', machineUid: 'uid-b4', localAccess: 'controller' }
      : { mode: 'host' }),
    resolveLaunch: async (): Promise<RouterLaunch> => ({ claude: ['claude'], executor: 'claude' }),
    runTurn: async (args) => {
      attempts += 1;
      launched.push({ leadId: args.leadId, prompt: args.prompt, localAccess: args.localAccess, contextId: args.context.id });
      if (attempts === 1) {
        // What the provider's own refusal looks like once the machine's executor reported it.
        return { ok: false, replied: false, error: 'agy refused the request (400)', initSeen: true, resumed: false, toolsAdmitted: 0, errorKind: 'request_rejected' };
      }
      args.onDraft('第二次');
      return {
        ok: true, replied: true, finalText: '第二次', sessionRef: `sess-${attempts}`,
        initSeen: true, resumed: Boolean(args.context.session_ref), toolsAdmitted: 0,
      };
    },
    steerTurn: async () => ({ steered: false, reason: 'unsupported' }),
  };
  const logs: string[] = [];
  const session = createSessionHost({
    ledger: f.ledger,
    dataDir: f.dir,
    launchWith: async () => ({ claude: ['claude'], executor: 'claude' }),
    remoteLeadTurn: remoteRunner,
    toolNames: [],
    turnTimeoutMs: () => 15_000,
    initTimeoutMs: () => 15_000,
    interruptGraceMs: () => 5_000,
    pollMs: 60_000,
    contextTokens: () => 200_000,
    notify: { finalReply: () => {}, unverified: () => {} },
    publish: () => {},
    log: (line) => logs.push(line),
  });
  t.after(async () => { await session.stop().catch(() => {}); });
  await session.start(9300 + (process.pid % 400));
  f.ledger.setProjectPlacement(f.projectId, {
    placement_mode: 'machine', placement_machines: ['uid-b4'], local_access: 'controller',
  }, USER);
  const message = f.ledger.receiveMessage({
    projectId: f.projectId, leadId: null, channel: 'console', externalId: 'b4-poison', actor: 'console', text: '接着干',
  });
  session.kick();
  await waitUntil(() => f.ledger.getMessage(message.id).state === 'processed')
    .catch((err: Error) => { throw new Error(`${err.message} | state=${f.ledger.getMessage(message.id).state} | logs=${JSON.stringify(logs)}`); });
  assert.equal(attempts, 2, 'exactly one retry, in a fresh context');
  const trace = f.ledger.routerTurnTrace(f.projectId, message.id, null);
  assert.deepEqual(trace.exchanges.map(exchange => exchange.template), launched.map(each => each.prompt));
  assert.deepEqual(launched.map((each) => each.leadId), [null, null], 'the Router scope travels as no lead');
  assert.deepEqual(launched.map((each) => each.localAccess), ['controller', 'controller']);
  assert.notEqual(launched[0]!.contextId, launched[1]!.contextId, 'the poisoned session is not the one asked again');
  assert.equal(f.ledger.getContext(launched[0]!.contextId)!.state, 'closed');
  for (const each of launched) {
    assert.ok(each.prompt.includes('本机执行权（主人已授权：controller）'));
    assert.ok(!each.prompt.includes('改代码改机派有回执线程'), 'the prompt no longer argues with the grant');
  }
  const reply = f.ledger.listMessages({ projectId: f.projectId, limit: 20 }).find((row) => row.direction === 'out');
  assert.equal(reply?.text, '第二次');
  // The ledger belongs to this test's fixture, whose own teardown closes it: the Host is stopped
  // here, before that, so its inventory never reads a closed database.
  await session.stop();
});
