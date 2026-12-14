// What this file prevents: the Router binding chain and the Router's working-directory rule
// being written out more than once and drifting — a lead whose account fell back to the project
// but whose tier did not (or a tier resolved on its own instead of following the account level),
// a folder source on another machine, or no source at all, read as if the folder were on this
// host, and a read projection that shows a bare id where the owner reads a name: the raw tier id
// or a machine ULID in a proposal card, and an empty-string account shown instead of null.
// The owner-facing settings must reject Worker-only logins for both agent scopes.
import './guard.ts';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { resolveRouterTarget } from '../service/router-placement.ts';
import { effectiveRuntime, resolveRouterBinding, resolveRouterCwd } from '../service/router-binding.ts';
import type { AgentPlacement } from '../service/agent-placement.ts';
import { createConfigProposals } from '../service/config-proposals.ts';
import { openLedger } from '../service/ledger.ts';
import { createSettings } from '../service/settings.ts';
import { createTools } from '../service/tools.ts';
import { tierLabel } from '../shared/tiers.ts';
import type { Source } from '../shared/sources.ts';
import { consoleApp } from './console-helpers.ts';
import { accepting, claudeTier, memoryLogins } from './helpers.ts';

// A test file gets its own data and program directories: nothing here may reach the owner's.
const dataDir = mkdtempSync(join(tmpdir(), 'tycho-router-binding-data-'));
const prefixDir = mkdtempSync(join(tmpdir(), 'tycho-router-binding-prefix-'));
process.env.TYCHO_DATA = dataDir;
process.env.TYCHO_PREFIX = prefixDir;
process.on('exit', () => {
  rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  rmSync(prefixDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

// The name shape this file is about: a bare Crockford Base32 ULID, which is what an id reaches
// proposal text as before the machine's own name is resolved.
const ULID_RE = /\b[0-9A-HJKMNP-TV-Z]{26}\b/;
const MACHINE_ULID = '01M9RBNDGSTVWXYZ0123456789';

test('the binding chain is lead, then project, then global — account and tier at one level', () => {
  // The lead wins, even when its account is the same one the project names: the level that
  // supplied the account is also the one whose tier applies.
  assert.deepEqual(
    resolveRouterBinding({
      lead: { router_account: 'acc-a', router_tier: 'light' },
      project: { router_account: 'acc-a', router_tier: 'standard' },
      globalAccount: 'acc-global',
      globalTier: 'standard',
    }),
    { account: 'acc-a', tier: 'light', source: 'lead' },
  );
  // A lead with no account of its own falls through to the project, tier and all.
  assert.deepEqual(
    resolveRouterBinding({
      lead: { router_account: null, router_tier: 'light' },
      project: { router_account: 'acc-p', router_tier: 'standard' },
      globalAccount: 'acc-global',
      globalTier: 'light',
    }),
    { account: 'acc-p', tier: 'standard', source: 'project' },
  );
  // Neither names one: the global default, tier and all.
  assert.deepEqual(
    resolveRouterBinding({
      lead: { router_account: null, router_tier: null },
      project: { router_account: null, router_tier: 'light' },
      globalAccount: 'acc-global',
      globalTier: 'standard',
    }),
    { account: 'acc-global', tier: 'standard', source: 'global' },
  );
  // No lead at all is the same fall-through.
  assert.deepEqual(
    resolveRouterBinding({ project: { router_account: null, router_tier: null }, globalAccount: 'acc-global', globalTier: 'standard' }),
    { account: 'acc-global', tier: 'standard', source: 'global' },
  );
  // The tier follows the account level and is never taken from another one: a lead bound to an
  // account with no tier of its own yields no tier, not the project's.
  assert.deepEqual(
    resolveRouterBinding({
      lead: { router_account: 'acc-a', router_tier: null },
      project: { router_account: 'acc-p', router_tier: 'standard' },
      globalAccount: 'acc-global',
      globalTier: 'light',
    }),
    { account: 'acc-a', tier: '', source: 'lead' },
  );
  assert.deepEqual(
    resolveRouterBinding({
      lead: { router_account: null, router_tier: null },
      project: { router_account: 'acc-p', router_tier: null },
      globalAccount: '',
      globalTier: '',
    }),
    { account: 'acc-p', tier: '', source: 'project' },
  );
  // Nothing configured anywhere is an empty account, which the callers read as "none".
  assert.deepEqual(
    resolveRouterBinding({ globalAccount: '', globalTier: '' }),
    { account: '', tier: '', source: 'global' },
  );
});

test("the working-directory decision reads the project's default source, never the disk", () => {
  const folderHere: Source = { id: 's1', kind: 'folder', machine_uid: 'uid-1', path: '/srv/code' };
  const folderElsewhere: Source = { id: 's2', kind: 'folder', machine_uid: 'uid-2', path: '/other/code' };
  const repo: Source = { id: 's3', kind: 'repo', url: 'https://example.com/x.git' };
  assert.deepEqual(resolveRouterCwd({ defaultSource: folderHere, hostMachineUid: 'uid-1' }), { mode: 'host_folder', path: '/srv/code', reason: null });
  assert.deepEqual(resolveRouterCwd({ defaultSource: repo, hostMachineUid: 'uid-1' }), { mode: 'router_empty', path: null, reason: 'repo_source' });
  assert.deepEqual(resolveRouterCwd({ defaultSource: folderElsewhere, hostMachineUid: 'uid-1' }), { mode: 'router_empty', path: null, reason: 'remote_machine_folder' });
  // A host that has not joined itself as a machine knows no folder of its own.
  assert.deepEqual(resolveRouterCwd({ defaultSource: folderHere, hostMachineUid: null }), { mode: 'router_empty', path: null, reason: 'remote_machine_folder' });
  assert.deepEqual(resolveRouterCwd({ defaultSource: undefined, hostMachineUid: 'uid-1' }), { mode: 'router_empty', path: null, reason: 'no_source' });
  assert.deepEqual(resolveRouterCwd({ defaultSource: undefined, hostMachineUid: null }), { mode: 'router_empty', path: null, reason: 'no_source' });
});

test('the effective runtime collapses the empty sentinels and carries the directory plan through', () => {
  // The one placement model's own defaults, which every scope projects whether or not it set them.
  const hostReadonly: AgentPlacement = {
    placement_mode: 'host', placement_machines: [], offline_policy: 'queue', local_access: 'readonly',
  };
  const project = resolveRouterBinding({ project: { router_account: 'acc-p', router_tier: null }, globalAccount: '', globalTier: '' });
  const global = resolveRouterBinding({ globalAccount: 'acc-global', globalTier: 'light' });
  const unset = resolveRouterBinding({ globalAccount: '', globalTier: '' });
  for (const [choice, source] of [[global, 'global'], [project, 'project'], [unset, 'default']] as const) {
    const target = resolveRouterTarget({ location: { mode: 'host' }, choice, leadId: null, hostId: 'h', hostUid: 'uid-1',
      sources: [{ id: 's1', kind: 'folder', machine_uid: 'uid-1', path: '/srv/code' }], exhausted: false,
      login: choice.account ? { id: choice.account, name: '账号', executor: 'codex' } : undefined });
    const runtime = effectiveRuntime({ choice, target, placement: hostReadonly, toolCount: 42 });
    assert.deepEqual(runtime, { account_id: choice.account || null, account_name: choice.account ? '账号' : null,
      executor: choice.account ? 'codex' : null, tier: choice.tier || null, source, mode: 'host', problem: null, substituted: null,
      cwd: { mode: 'host_folder', path: '/srv/code', reason: null }, cwd_mode: 'host_folder', cwd_path: '/srv/code',
      cwd_fallback_reason: null, tool_count: 42, ...hostReadonly });
  }
});

function withLedger(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-router-binding-'));
  const ledger = openLedger(join(dir, 'ledger.db'));
  t.after(() => {
    ledger.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  const settings = createSettings({ ledger });
  const ctx = { actor: 'test' };
  const projectId = ledger.createProject({ name: 'alpha', loginMode: 'all' }, ctx);
  const proposals = createConfigProposals({ ledger, settings, logins: memoryLogins({}), connected: () => true });
  return { ledger, projectId, proposals, ctx };
}

test('a dispatch-slot proposal names the tier as the owner reads it, not by its id', (t) => {
  const { projectId, proposals } = withLedger(t);
  const project = proposals.propose({
    projectId,
    actor: 'router:alpha',
    reason: '轻量档要单独排',
    change: { kind: 'project_dispatch_slots', project_id: projectId, tier: 'light', slots: { p1: [], p2: [], off: [] } },
  }).proposal;
  const global = proposals.propose({
    projectId,
    actor: 'router:alpha',
    reason: '轻量档要单独排',
    change: { kind: 'global_dispatch_slots', tier: 'light', slots: { p1: [], p2: [], off: [] } },
  }).proposal;
  assert.ok(project.summary.includes(tierLabel('light')), project.summary);
  assert.ok(global.summary.includes(tierLabel('light')), global.summary);
  assert.doesNotMatch(project.summary, /\blight\b/i);
  assert.doesNotMatch(global.summary, /\blight\b/i);
});

test('a machine proposal names the machine, never the registration ULID', (t) => {
  const { ledger, projectId, proposals, ctx } = withLedger(t);
  assert.equal(MACHINE_ULID.length, 26);
  assert.ok(ULID_RE.test(MACHINE_ULID), 'the fixture id must be the bare ULID shape this test is about');
  const machine = ledger.joinMachine(
    { id: MACHINE_ULID, host: 'build-box', nodeId: 'node-1', tokenHash: 'hash-1', platform: 'linux', source: null, ephemeral: false },
    ctx,
  );
  const card = proposals.propose({
    projectId,
    actor: 'router:alpha',
    reason: '这台机器要接这个项目',
    change: { kind: 'project_machines', project_id: projectId, action: 'add', machine_id: machine.id },
  }).proposal;
  assert.ok(card.summary.includes('build-box'), card.summary);
  assert.doesNotMatch(card.summary, ULID_RE);
  assert.ok(card.after_text.includes('build-box'), card.after_text);
  assert.doesNotMatch(card.after_text, ULID_RE);
});

test('the read projection answers with the effective Router, once, for the scope that asks', async (t) => {
  const { ledger, projectId, ctx } = withLedger(t);
  ledger.putAccount({ id: 'acc-global', name: 'codex 账号', executor: 'codex', tiers: { light: claudeTier('/x') } }, ctx, 'cred-1');
  const logins = memoryLogins({ 'acc-global': { id: 'acc-global', name: 'codex 账号', executor: 'codex', tiers: { light: claudeTier('/x') } } });
  const tools = createTools({
    ledger,
    logins,
    machines: { list: () => [] },
    accept: accepting(ledger),
    runner: { interrupt: async () => 'ended', events: () => [], abandon: async () => {} },
    dispatchPolicy: (id) => {
      const project = ledger.getProject(id);
      return {
        warn_percent: 85,
        max_runs_per_machine: 0,
        agent_auto_apply: false,
        global_slots: ledger.dispatchSlots(),
        project_slots: ledger.projectDispatchSlots(id),
        project_router: { account: project.router_account, tier: project.router_tier },
        global_router: { account: 'acc-global', tier: 'light' },
      };
    },
  });
  const answer = JSON.parse((await tools.call('get_project', {}, { actor: 'router' }, { projectId })).content[0]!.text) as { effective_router: Record<string, unknown> };
  assert.deepEqual(answer.effective_router, {
    mode: 'host', substituted: null, problem: null, cwd: { mode: 'router_empty', path: null, reason: 'no_source' },
    account_id: 'acc-global', account_name: 'codex 账号', executor: 'codex', tier: 'light', source: 'global',
    cwd_mode: 'router_empty', cwd_path: null, cwd_fallback_reason: 'no_source',
    tool_count: tools.namesFor({ projectId }).length,
    // The scope's own placement rides in the same projection, resolved by the one model.
    placement_mode: 'host', placement_machines: [], offline_policy: 'queue', local_access: 'readonly',
  });
  const policy = JSON.parse((await tools.call('get_dispatch_policy', {}, { actor: 'router' }, { projectId })).content[0]!.text) as { effective_router: Record<string, unknown> };
  assert.deepEqual(policy.effective_router, answer.effective_router);
  // A lead projects its own binding and its own tool count, not the project's.
  const lead = ledger.createLead(projectId, { name: '分管', charter: '管一下', router_account: 'acc-global', router_tier: 'light' }, ctx);
  const listed = JSON.parse((await tools.call('list_leads', {}, { actor: 'router' }, { projectId })).content[0]!.text) as {
    leads: { router_account: string | null; router_tier: string | null; effective_router: Record<string, unknown> }[];
  };
  const [row] = listed.leads;
  assert.deepEqual([row!.router_account, row!.router_tier], ['acc-global', 'light']);
  // A lead-level binding is the project's own scope rather than a global one (EffectiveRuntime
  // reports only project/global/default), and its tool count is the lead's.
  assert.deepEqual(row!.effective_router, {
    mode: 'host', substituted: null, problem: null, cwd: { mode: 'router_empty', path: null, reason: 'no_source' },
    account_id: 'acc-global', account_name: 'codex 账号', executor: 'codex', tier: 'light', source: 'project',
    cwd_mode: 'router_empty', cwd_path: null, cwd_fallback_reason: 'no_source',
    tool_count: tools.namesFor({ projectId, leadId: lead.id }).length,
    placement_mode: 'host', placement_machines: [], offline_policy: 'queue', local_access: 'readonly',
  });
});

test('machine placement uses its own directory and only inherited accounts may be replaced', async () => {
  const { resolveRouterTarget } = await import('../service/router-placement.ts');
  const facts = {
    location: { mode: 'machine', machineId: 'build', machineUid: 'm', localAccess: 'readonly' },
    choice: { account: 'other', tier: 'light', source: 'project' },
    login: { id: 'other', name: 'Other', machine: 'desktop', executor: 'codex' },
    leadId: null, hostId: 'host', hostUid: 'h', sources: [
      { id: 'repo', kind: 'folder', machine_uid: 'm', path: '/srv/project' },
    ], fallback: { id: 'local', name: 'Build', executor: 'codex' }, exhausted: false,
  } as const;
  const explicit = resolveRouterTarget(facts);
  assert.match(explicit.problem ?? '', /desktop/);
  assert.equal(explicit.substituted, null);
  const inherited = resolveRouterTarget({ ...facts, leadId: 'lead' });
  assert.deepEqual(inherited.cwd, { mode: 'machine_folder', path: '/srv/project', reason: null });
  assert.equal(inherited.account_id, 'local');
  assert.equal(inherited.substituted?.configured, 'Other');
  assert.equal(inherited.substituted?.used, 'Build');
  const removed = resolveRouterTarget({ ...facts, leadId: 'lead', login: undefined });
  assert.equal(removed.substituted?.configured, '已删除的账号');
  assert.equal(resolveRouterTarget({ ...facts, leadId: 'lead', login: undefined, deletedAccountName: 'Old team login' }).substituted?.configured, 'Old team login');
});

test('project and lead saves enforce the same own-machine scope and reject Worker-only logins', async t => {
  const { f, send, get } = await consoleApp(t);
  const owner = { actor: 'test' };
  const machine = f.ledger.joinMachine({ id: 'build', host: 'build', nodeId: 'node-build', tokenHash: 'hash',
    platform: 'linux', ephemeral: false, source: null }, owner);
  for (const executor of ['codex', 'dsh']) f.ledger.putMachineLogin({ machine: machine.id, executor, tiers: {} }, owner);
  const login = f.ledger.getMachineLogin(machine.id, 'codex')!;
  const worker = f.ledger.getMachineLogin(machine.id, 'dsh')!;
  const endpoint = '/api/projects/' + f.projectId;
  const router = { account: login.id, tier: null };
  const workerRouter = { account: worker.id, tier: null };
  const rejected = await send('PUT', endpoint, { router: workerRouter });
  assert.equal(rejected.status, 400);
  assert.match(await rejected.text(), /Worker/);
  assert.equal((await send('PUT', endpoint, { router })).status, 400);
  const placement = { placement_mode: 'machine' as const, placement_machines: [machine.uid] };
  const saved = await send('PUT', endpoint, { ...placement, router });
  assert.equal(saved.status, 200, await saved.text());
  const rejectedRemote = await send('PUT', endpoint, { router: workerRouter });
  assert.equal(rejectedRemote.status, 400);
  assert.match(await rejectedRemote.text(), /Worker/);
  const { project } = await (await get(endpoint)).json() as { project: { router_candidates: { id: string; reason: string }[] } };
  assert.equal(project.router_candidates.find((c: {id: string}) => c.id === login.id)!.reason, null);
  assert.match(project.router_candidates.find((c: {id: string}) => c.id === worker.id)!.reason, /Worker/);
  assert.equal((await send('PUT', endpoint, { placement_mode: 'host' })).status, 400);
  const lead = f.ledger.createLead(f.projectId, { ...placement, name: 'Build', charter: 'test', router_account: login.id }, owner);
  assert.throws(() => f.ledger.updateLead(lead.id, { placement_mode: 'host' }, owner), /候选机器/);
  const rejectedLead = await send('PUT', endpoint + '/leads/' + lead.id, { router_account: worker.id });
  assert.equal(rejectedLead.status, 400);
  assert.match(await rejectedLead.text(), /Worker/);
  assert.equal(f.ledger.findLead(lead.id)?.router_account, login.id);
});

test('project view reuses the subscription candidates for the saved name without a second identity scan', async t => {
  const { f, get, settings } = await consoleApp(t);
  const { ledger, projectId } = f;
  const owner = { actor: 'test' };
  ledger.joinMachine({ id: 'desk', host: 'desk', nodeId: 'desk', tokenHash: 'hash',
    platform: 'linux', ephemeral: false, source: null }, owner);
  ledger.putMachineLogin({ machine: 'desk', executor: 'gemini', tiers: {} }, owner);
  const login = ledger.getMachineLogin('desk', 'gemini')!;
  ledger.noteIdentity(login.id, { quotaOwner: 'test-subscription', accountLabel: 'desk@e***.test' });
  const scans = t.mock.method(ledger, 'loginStates');
  const read = async () => (await (await get('/api/projects/' + projectId)).json() as {
    project: { router_inheritance: unknown; router_candidates: { id: string; name: string; subscription?: boolean }[]; router: { account_name: string } };
  }).project;
  const choice = (await read()).router_candidates.find(c => c.subscription && c.name.startsWith('desk@'));
  assert.ok(choice);
  assert.equal(scans.mock.callCount(), 1);
  ledger.setProjectRouter(projectId, choice.id, null, owner);
  scans.mock.resetCalls();
  assert.equal((await read()).router.account_name, choice.name);
  assert.equal(scans.mock.callCount(), 1);
  const inherited = async () => (await read()).router_inheritance;
  assert.deepEqual(await inherited(), {router:null, lead:{account:choice.id, source:'project', tier:''}});
  settings.set('router.account', choice.id, owner);
  settings.set('router.tier', 'light', owner);
  const global = {account:choice.id, source:'global', tier:'light'};
  assert.deepEqual(await inherited(), {router:global, lead:{account:choice.id, source:'project', tier:''}});
  ledger.setProjectRouter(projectId, null, null, owner);
  assert.deepEqual(await inherited(), {router:global, lead:global});
  ledger.setProjectRouter(projectId, login.id, null, owner);
  assert.deepEqual(await inherited(), {router:global, lead:null}, 'a fixed login blocks fallback');
  ledger.putMachineLogin({machine:'desk', executor:'gemini', tiers:{
    light:{kind:'content', text:'provider=other'}, standard:{kind:'content', text:'provider=default'},
  }}, owner);
  assert.deepEqual(await inherited(), {router:null, lead:null}, 'the selected tier no longer resolves the same identity');
  settings.set('router.tier', '', owner);
  assert.equal((await read()).router_candidates.some(c => c.id === choice.id), true);
  ledger.setProjectLogins(projectId, [], owner, 'selected');
  assert.deepEqual(await inherited(), {router:null, lead:null});
});
