// Guards the Wave B2 contract: every Project / Lead, Knowledge (skills + Git Wiki) and
// Channels / Triggers configuration action is registered with the tier, delivery, rollback mode
// and lead policy the brief names; every project-scoped action refuses another project's target;
// L2 and `project.machines.update` never auto-apply; each action writes through the ledger (and
// the one-click undo restores what it changed); wiki grants keep their read/write matrix; IM group
// and inbound-source writes carry no secret; a trigger delete comes back through `deleted_at=NULL`;
// and `create_trigger` / `update_trigger` accept the broadcast fields the HTTP body has.
import './guard.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createConfigActions } from '../service/config-actions/index.ts';
import { createConfigProposals } from '../service/config-proposals.ts';
import { openLedger } from '../service/ledger.ts';
import { createSettings } from '../service/settings.ts';
import { createTools } from '../service/tools.ts';
import { claudeTier, memoryLogins } from './helpers.ts';

const UPDATE_ACTIONS = [
  'project.create', 'project.reorder', 'project.category.rename', 'project.sidebar_groups.set', 'project.meta.update',
  'project.dispatch_slots.set', 'project.router.set', 'project.machines.update', 'project.logins.set',
  'project.sources.set', 'project.grants.set', 'project.spawn_machines.set', 'project.pause.set',
  'project.archive.set', 'project.file.pin', 'project.file.delete',
  'lead.governance.update', 'lead.activate', 'lead.retire', 'lead.revoke_merge',
  'skill.binding.update', 'skill_source.create', 'skill_source.update', 'skill_source.delete', 'skill_source.sync',
  'wiki.patrol.run', 'wiki.vault.create', 'wiki.vault.update', 'wiki.vault.delete', 'wiki.vault.revert',
  'wiki.vault.sync', 'wiki.vault.push', 'wiki.grant.upsert', 'wiki.grant.revoke',
  'trigger.delete', 'im.group.create', 'im.group.update', 'im.group.delete',
  'inbound.source.create', 'inbound.source.update', 'inbound.source.set_enabled', 'inbound.source.delete',
  'im.wecom.reconnect', 'github.check',
] as const;

async function setup(t: TestContext, options: { wiki?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-cfg-b2-'));
  const ledger = openLedger(join(dir, 'ledger.db'));
  t.after(() => {
    ledger.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  const ctx = { actor: 'test' };
  const settings = createSettings({ ledger });
  ledger.joinMachine({ id: 'm1', host: 'm1', nodeId: 'n1', tokenHash: 'h1', platform: 'linux', source: null, ephemeral: false }, ctx);
  ledger.putAccount({ id: 'acc-codex', name: 'codex 账号', executor: 'codex', tiers: { standard: claudeTier('/x') } }, ctx, 'cred-1');
  const project = ledger.createProject({ name: 'alpha', loginMode: 'all' }, ctx);
  const other = ledger.createProject({ name: 'beta', loginMode: 'all' }, ctx);
  const logins = memoryLogins({
    'acc-codex': { id: 'acc-codex', name: 'codex 账号', executor: 'codex', tiers: { standard: claudeTier('/x') } },
  });
  const liveLogins = {
    get: (id: string) => ledger.getAccount(id) ?? ledger.getMachineLoginById(id) ?? logins.get(id),
    list: () => [...ledger.listAccounts(), ...ledger.listMachineLogins()],
  };
  const calls: string[] = [];
  const channel = { wecom: true };
  const proposals = createConfigProposals({
    ledger, settings, logins: liveLogins, connected: () => true,
    ops: {
      dataDir: dir,
      wecomReconnect: () => { calls.push('wecom'); return channel.wecom ? { connected: true, since: null, error: null } : null; },
      githubCheck: async () => { calls.push('github'); return { connected: true }; },
      log: () => {},
    },
  });
  if (options.wiki === true) await ledger.wiki.ensureDefaultVault();
  const propose = (actionId: string, params: Record<string, unknown> = {}, extra: { projectId?: string | null; leadId?: string | null } = {}) =>
    proposals.proposeAction({ actionId, params, projectId: project, actor: 'router', reason: '测试', ...extra });
  return { dir, ledger, settings, project, other, proposals, propose, calls, channel, logins: liveLogins };
}

const approve = (s: Awaited<ReturnType<typeof setup>>, id: string) => s.proposals.approve(id, { actor: 'owner' });

async function until<T>(what: string, read: () => T | undefined, timeoutMs = 10_000): Promise<T> {
  const started = Date.now();
  for (;;) {
    const value = read();
    if (value !== undefined) return value;
    if (Date.now() - started > timeoutMs) throw new Error(`等不到${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

// A directory a source may name: `createSource` accepts a local path and, with `auto_sync: false`,
// does not touch it. (No `git clone` runs here, so this file has no child process to wait for.)
function localDir(path: string): string {
  mkdirSync(path, { recursive: true });
  return path;
}

test('Wave B2+B3+B4+WP4 register 85 actions; every L2 and project.machines.update refuses auto-apply and only dispatch slots allows a lead', () => {
  const actions = createConfigActions();
  assert.equal(actions.length, 85);
  const byId = new Map(actions.map((action) => [action.actionId, action]));
  for (const id of UPDATE_ACTIONS) assert.ok(byId.has(id), `missing action ${id}`);
  for (const action of actions) {
    if (action.riskLevel === 'L2') assert.equal(action.allowAgentAutoApply, false, `${action.actionId} is L2 and must never auto-apply`);
  }
  // Wave B4: the one action whose tier depends on its own parameters. It is declared L1 and raises
  // a `controller` grant to L2 in `normalize`, so it must stay auto-appliable only for `readonly`.
  const placement = byId.get('agent.placement.set')!;
  assert.equal(placement.riskLevel, 'L1');
  assert.equal(placement.allowAgentAutoApply, true);
  assert.equal(placement.allowLead, false, 'a domain lead may never grant itself local access');
  const machines = byId.get('project.machines.update')!;
  assert.equal(machines.riskLevel, 'L2');
  assert.equal(machines.allowAgentAutoApply, false);
  assert.equal(machines.allowLead, false, 'a domain lead may never propose the machine range');
  assert.equal(byId.get('project.dispatch_slots.set')!.allowLead, true);
  for (const id of UPDATE_ACTIONS) {
    if (id === 'project.dispatch_slots.set') continue;
    assert.notEqual(byId.get(id)!.allowLead, true, `${id} must not be proposed by a domain lead`);
  }
  for (const id of ['project.sources.set', 'project.grants.set', 'project.spawn_machines.set', 'project.archive.set', 'project.file.delete',
    'lead.governance.update', 'lead.retire', 'lead.revoke_merge', 'skill_source.create', 'skill_source.delete', 'wiki.vault.delete',
    'wiki.grant.upsert', 'wiki.grant.revoke', 'im.group.create', 'inbound.source.create', 'inbound.source.delete']) {
    assert.equal(byId.get(id)!.riskLevel, 'L2', `${id} is an L2 action`);
  }
  for (const id of ['project.reorder', 'project.category.rename', 'project.sidebar_groups.set', 'project.meta.update',
    'project.file.pin', 'lead.activate', 'wiki.patrol.run', 'wiki.vault.sync', 'im.wecom.reconnect', 'github.check']) {
    assert.equal(byId.get(id)!.delivery, 'direct', `${id} is L0 direct`);
  }
  assert.equal(byId.get('trigger.delete')!.rollbackMode, 'snapshot');
  assert.equal(byId.get('project.dispatch_slots.set')!.rollbackMode, 'snapshot');
  assert.equal(byId.get('project.create')!.rollbackMode, 'compensating');
});

test('a project-scoped action refuses another project and a turn with no project, and writes only through the ledger', async (t) => {
  const s = await setup(t);
  assert.throws(() => s.propose('project.meta.update', { project_id: s.other, name: '偷改' }), /跨项目/);
  assert.throws(() => s.propose('project.meta.update', { name: '无项目' }, { projectId: null }), /缺少目标项目编号/);

  const renamed = s.propose('project.meta.update', { name: 'alpha 二号' });
  assert.equal(renamed.proposal.status, 'direct_applied');
  assert.equal(s.ledger.getProject(s.project).name, 'alpha 二号');
  s.proposals.revert(renamed.proposal.id, { actor: 'owner' });
  assert.equal(s.ledger.getProject(s.project).name, 'alpha', 'undo puts the old name back');

  // PR #124: the sidebar identity and the group table move together, and undo has both.
  const identity = { kind: 'abbr' as const, value: 'AL', color: 'indigo' as const };
  // v1.3.3 gives a project made without a chosen look one of its own, stored in the same step, so
  // undo restores whichever identity stood before this change rather than an empty one.
  const identityBefore = s.ledger.projectIdentity(s.project);
  const meta = s.propose('project.meta.update', { identity, pinned: true, category: '研究' });
  assert.equal(meta.proposal.status, 'direct_applied');
  assert.deepEqual(s.ledger.projectIdentity(s.project), identity);
  assert.equal(s.ledger.getProject(s.project).pinned, 1);
  s.proposals.revert(meta.proposal.id, { actor: 'owner' });
  assert.deepEqual(s.ledger.projectIdentity(s.project), identityBefore);
  assert.equal(s.ledger.getProject(s.project).pinned, 0);
  assert.equal(s.ledger.getProject(s.project).category, null);

  const groupsBefore = s.ledger.sidebarGroups();
  const groups = s.propose('project.sidebar_groups.set', { create: '研究', order: ['研究'] });
  assert.equal(groups.proposal.status, 'direct_applied');
  assert.deepEqual(s.ledger.sidebarGroups().order, ['研究']);
  s.proposals.revert(groups.proposal.id, { actor: 'owner' });
  assert.deepEqual(s.ledger.sidebarGroups(), groupsBefore);

  const renameBefore = s.ledger.sidebarGroups();
  const rename = s.propose('project.category.rename', { from: '研究', to: '实验' });
  assert.equal(rename.proposal.status, 'direct_applied');
  s.proposals.revert(rename.proposal.id, { actor: 'owner' });
  assert.deepEqual(s.ledger.sidebarGroups(), renameBefore);
});

test('project.dispatch_slots.set keeps the legacy kind, auto-applies when allowed, and a domain lead may propose it', async (t) => {
  const s = await setup(t);
  const lead = s.ledger.createLead(s.project, { name: '研究分管', charter: '研究' }, { actor: 'test' });
  s.settings.set('config.agentAutoApply', true, { actor: 'owner' });
  const slots = { p1: ['acc-codex'], p2: [], off: [] };
  const legacy = s.proposals.propose({
    projectId: s.project, actor: 'router', reason: '旧版槽位', leadId: lead.id,
    change: { kind: 'project_dispatch_slots', project_id: s.project, tier: 'standard', slots },
  });
  assert.equal(legacy.proposal.action_id, 'project.dispatch_slots.set');
  assert.equal(legacy.proposal.status, 'auto_applied');
  assert.deepEqual(s.ledger.projectDispatchSlots(s.project)?.standard, slots);
  s.proposals.revert(legacy.proposal.id, { actor: 'owner' });
  assert.equal(s.ledger.projectDispatchSlots(s.project)?.standard ?? null, null);

  const order = s.propose('project.dispatch_slots.set', { dispatch_order: { standard: ['acc-codex'] } }, { leadId: lead.id });
  assert.equal(order.proposal.status, 'auto_applied');
  assert.deepEqual(s.ledger.projectDispatchOrder(s.project)?.standard, ['acc-codex']);

  // Everything else project-scoped is outside a domain lead's reach.
  for (const [actionId, params] of [
    ['project.machines.update', { machines: ['m1'] }],
    ['project.router.set', { account: 'acc-codex', tier: 'standard' }],
    ['project.meta.update', { name: 'x' }],
    ['project.logins.set', { login_mode: 'all' }],
  ] as const) {
    assert.throws(() => s.propose(actionId, params as Record<string, unknown>, { leadId: lead.id }), /不在分管负责人可提议的范围/);
  }
});

test('project.router.set and project.machines.update keep their Wave A ids and the machine range never auto-applies', async (t) => {
  const s = await setup(t);
  const router = s.ledger.setProjectRouter;
  assert.equal(typeof router, 'function');
  s.settings.set('config.agentAutoApply', true, { actor: 'owner' });
  const legacyRouter = s.proposals.propose({
    projectId: s.project, actor: 'router', reason: '换负责人',
    change: { kind: 'project_router', project_id: s.project, account: 'acc-codex', tier: 'standard' },
  });
  assert.equal(legacyRouter.proposal.action_id, 'project.router.set');
  assert.equal(legacyRouter.proposal.status, 'auto_applied');
  assert.equal(s.ledger.getProject(s.project).router_account, 'acc-codex');
  s.proposals.revert(legacyRouter.proposal.id, { actor: 'owner' });
  assert.equal(s.ledger.getProject(s.project).router_account, null);

  const machine = s.ledger.getMachine('m1')!;
  const add = s.proposals.propose({
    projectId: s.project, actor: 'router', reason: '加入机器',
    change: { kind: 'project_machines', project_id: s.project, action: 'add', machine_id: 'm1' },
  });
  assert.equal(add.proposal.action_id, 'project.machines.update');
  assert.equal(add.auto_applied, false, 'the machine range is L2 and never auto-applies');
  assert.equal(add.proposal.status, 'pending');
  approve(s, add.proposal.id);
  assert.deepEqual(s.ledger.projectMachines(s.project).machines.map((each) => each.uid), [machine.uid]);
  s.proposals.revert(add.proposal.id, { actor: 'owner' });
  assert.deepEqual(s.ledger.projectMachines(s.project).machines, []);

  const full = s.propose('project.machines.update', { machines: ['m1'] });
  assert.equal(full.proposal.status, 'pending');
  approve(s, full.proposal.id);
  assert.deepEqual(s.ledger.projectMachines(s.project).machines.map((each) => each.uid), [machine.uid]);
});

test('project.create is an L1 diff and its compensating undo removes the empty project', async (t) => {
  const s = await setup(t);
  const created = s.propose('project.create', { name: 'gamma', category: '研究' });
  assert.equal(created.proposal.risk_level, 'L1');
  assert.equal(created.proposal.status, 'pending');
  assert.equal(s.ledger.listProjects().some((project) => project.name === 'gamma'), false, 'a create waits for the owner');
  assert.doesNotMatch(created.proposal.after_text, /\b[0-9A-HJKMNP-TV-Z]{26}\b/);
  approve(s, created.proposal.id);
  const project = s.ledger.listProjects().find((each) => each.name === 'gamma')!;
  assert.ok(project);
  assert.equal(project.category, '研究');
  s.proposals.revert(created.proposal.id, { actor: 'owner' });
  assert.equal(s.ledger.listProjects().some((each) => each.name === 'gamma'), false);

  const orderBefore = s.ledger.listProjects().map((each) => each.id);
  const reorder = s.propose('project.reorder', { project_ids: [orderBefore[1]!, orderBefore[0]!] });
  assert.equal(reorder.proposal.status, 'direct_applied');
  assert.deepEqual(s.ledger.listProjects().map((each) => each.id), [orderBefore[1], orderBefore[0]]);
  s.proposals.revert(reorder.proposal.id, { actor: 'owner' });
  assert.deepEqual(s.ledger.listProjects().map((each) => each.id), orderBefore);
});

test('lead governance, waking, retiring and revoking keep their tier and their honest undo', async (t) => {
  const s = await setup(t);
  const lead = s.ledger.createLead(s.project, { name: '研究分管', charter: '研究', grants_override: ['accept'] }, { actor: 'test' });
  assert.throws(() => s.propose('lead.governance.update', { project_id: s.other, lead_id: lead.id, grants_override: ['integrate'] }), /跨项目/);

  const governed = s.propose('lead.governance.update', { lead_id: lead.id, grants_override: ['accept', 'integrate'], router_account: 'acc-codex', router_tier: 'standard' });
  assert.equal(governed.proposal.status, 'pending');
  assert.equal(governed.proposal.risk_level, 'L2');
  assert.match(governed.proposal.after_text, /验收|并入/, 'the grant diff is in the owner words');
  assert.doesNotMatch(governed.proposal.after_text, /\b[0-9A-HJKMNP-TV-Z]{26}\b/);
  approve(s, governed.proposal.id);
  assert.deepEqual(s.ledger.findLead(lead.id)!.grants_override, ['accept', 'integrate']);
  assert.equal(s.ledger.findLead(lead.id)!.router_account, 'acc-codex');
  s.proposals.revert(governed.proposal.id, { actor: 'owner' });
  assert.deepEqual(s.ledger.findLead(lead.id)!.grants_override, ['accept']);
  assert.equal(s.ledger.findLead(lead.id)!.router_account, null);

  // Waking is L0 direct and one-way; the ledger has no way back to dormant, so there is no undo.
  const woken = s.propose('lead.activate', { lead_id: lead.id });
  assert.equal(woken.proposal.status, 'direct_applied');
  assert.equal(s.ledger.findLead(lead.id)!.state, 'active');
  assert.throws(() => s.proposals.revert(woken.proposal.id, { actor: 'owner' }), /不支持一键回滚/);

  const retired = s.propose('lead.retire', { lead_id: lead.id, reason: '合并' });
  assert.equal(retired.proposal.status, 'pending');
  approve(s, retired.proposal.id);
  assert.equal(s.ledger.findLead(lead.id)!.state, 'retired');
  assert.throws(() => s.proposals.revert(retired.proposal.id, { actor: 'owner' }), /不支持一键回滚/);

  const second = s.ledger.createLead(s.project, { name: '工程分管', charter: '工程' }, { actor: 'test' });
  const revoked = s.propose('lead.revoke_merge', { lead_id: second.id });
  assert.equal(revoked.proposal.status, 'pending');
  approve(s, revoked.proposal.id);
  assert.equal(s.ledger.findLead(second.id)!.state, 'retired');
});

test('skill binding and skill sources: L1 diff for the binding, L2 for source writes, and sync covers one or all', async (t) => {
  const s = await setup(t);
  const binding = { enabled: true, loading: 'on_demand', project_ids: [s.project], machine_ids: null };
  const set = s.propose('skill.binding.update', { slug: 'demo-skill', binding });
  assert.equal(set.proposal.status, 'pending');
  assert.equal(set.proposal.risk_level, 'L1');
  approve(s, set.proposal.id);
  assert.deepEqual(s.ledger.skillRegistry()['demo-skill'], binding);
  s.proposals.revert(set.proposal.id, { actor: 'owner' });
  // A slug that had no entry goes back to the default binding: the ledger's writer is upsert-only.
  assert.deepEqual(s.ledger.skillRegistry()['demo-skill'], { enabled: true, loading: 'on_demand', project_ids: null, machine_ids: null });

  const repo = localDir(join(s.dir, 'skill-source'));
  const created = s.propose('skill_source.create', { name: '演示技能源', remote_url: repo, auto_sync: false });
  assert.equal(created.proposal.status, 'pending');
  approve(s, created.proposal.id);
  const source = await until('技能源登记', () => s.ledger.skillSources.listSources().find((each) => each.name === '演示技能源'));
  assert.equal(source.remote_url, repo);

  const updated = s.propose('skill_source.update', { source_id: source.id, branch: 'release' });
  assert.equal(updated.proposal.status, 'pending');
  approve(s, updated.proposal.id);
  await until('技能源分支更新', () => (s.ledger.skillSources.listSources().find((each) => each.id === source.id)!.branch === 'release' ? true : undefined));
  s.proposals.revert(updated.proposal.id, { actor: 'owner' });
  await until('技能源分支回滚', () => (s.ledger.skillSources.listSources().find((each) => each.id === source.id)!.branch === 'main' ? true : undefined));

  // The sync actions are covered by their normalized targets: the single-source write and the
  // whole-set one share the action, and both are the L1 write an Agent may auto-apply. Nothing is
  // applied here — a real `git` fetch from a plain directory would sit in the source queue and
  // starve the delete assertion below (and the concurrent suite's own clones).
  const spec = createConfigActions().find((action) => action.actionId === 'skill_source.sync')!;
  assert.equal(spec.riskLevel, 'L1');
  assert.equal(spec.allowAgentAutoApply, true);
  const sync = s.propose('skill_source.sync', { source_id: source.id });
  assert.equal(sync.proposal.risk_level, 'L1');
  assert.equal(sync.proposal.status, 'pending');
  assert.equal(sync.proposal.input.source_id, source.id);
  const syncAll = s.propose('skill_source.sync', {});
  assert.equal(syncAll.proposal.status, 'pending');
  assert.equal(syncAll.proposal.input.source_id, undefined);

  const removed = s.propose('skill_source.delete', { source_id: source.id });
  approve(s, removed.proposal.id);
  await until('技能源删除', () => (s.ledger.skillSources.listSources().some((each) => each.id === source.id) ? undefined : true));
});

test('wiki vault and grant actions carry the read/write matrix and their one-click undo', async (t) => {
  const s = await setup(t, { wiki: true });
  const vault = s.ledger.wiki.listVaults()[0]!;
  assert.ok(vault, 'the default vault is there');

  const patrol = s.propose('wiki.patrol.run', { vault_id: vault.id });
  assert.equal(patrol.proposal.status, 'direct_applied');
  const sync = s.propose('wiki.vault.sync', { vault_id: vault.id });
  assert.equal(sync.proposal.status, 'direct_applied');

  const update = s.propose('wiki.vault.update', { vault_id: vault.id, description: '共享研究知识', default_access: 'all_projects' });
  assert.equal(update.proposal.status, 'pending');
  approve(s, update.proposal.id);
  const changed = await until('知识库更新', () => {
    const live = s.ledger.wiki.listVaults().find((each) => each.id === vault.id);
    return live?.description === '共享研究知识' ? live : undefined;
  });
  assert.equal(changed.default_access, 'all_projects');
  s.proposals.revert(update.proposal.id, { actor: 'owner' });
  await until('知识库描述回滚', () => (s.ledger.wiki.listVaults().find((each) => each.id === vault.id)!.description === vault.description ? true : undefined));

  const grant = s.propose('wiki.grant.upsert', { vault_id: vault.id, project_id: s.other, path_prefixes: ['shared'], write_path_prefixes: ['shared/team'] });
  assert.equal(grant.proposal.status, 'pending');
  assert.equal(grant.proposal.risk_level, 'L2');
  approve(s, grant.proposal.id);
  const granted = await until('Wiki 授权', () => s.ledger.wiki.listVaults().find((each) => each.id === vault.id)!.grants.find((each) => each.project_id === s.other));
  assert.deepEqual(granted.path_prefixes, ['shared/']);
  assert.deepEqual(granted.write_path_prefixes, ['shared/team/']);
  s.proposals.revert(grant.proposal.id, { actor: 'owner' });
  await until('新增授权被撤销', () => (s.ledger.wiki.listVaults().find((each) => each.id === vault.id)!.grants.some((each) => each.project_id === s.other) ? undefined : true));

  const regrant = s.propose('wiki.grant.upsert', { vault_id: vault.id, project_id: s.other, path_prefixes: ['shared'] });
  approve(s, regrant.proposal.id);
  await until('授权再次生效', () => s.ledger.wiki.listVaults().find((each) => each.id === vault.id)!.grants.find((each) => each.project_id === s.other));

  const revoke = s.propose('wiki.grant.revoke', { vault_id: vault.id, project_id: s.other });
  approve(s, revoke.proposal.id);
  await until('授权撤销', () => (s.ledger.wiki.listVaults().find((each) => each.id === vault.id)!.grants.some((each) => each.project_id === s.other) ? undefined : true));
  s.proposals.revert(revoke.proposal.id, { actor: 'owner' });
  await until('授权恢复', () => s.ledger.wiki.listVaults().find((each) => each.id === vault.id)!.grants.find((each) => each.project_id === s.other));

  const push = s.propose('wiki.vault.push', { vault_id: vault.id });
  assert.equal(push.proposal.risk_level, 'L1');
  approve(s, push.proposal.id);
});

test('IM groups and inbound sources are non-secret metadata, and their delete undo puts the target back', async (t) => {
  const s = await setup(t);
  const group = s.propose('im.group.create', { channel: 'wecom', chat_id: 'chat-1', chat_name: '研发群', project_id: s.project });
  assert.equal(group.proposal.status, 'pending');
  approve(s, group.proposal.id);
  const binding = s.ledger.listImGroupBindings().find((each) => each.chat_id === 'chat-1')!;
  assert.equal(binding.project_id, s.project);
  assert.doesNotMatch(group.proposal.after_text, /\b[0-9A-HJKMNP-TV-Z]{26}\b/);

  const updated = s.propose('im.group.update', { group_id: binding.id, trigger_mode: 'mention_or_rules', rule_keywords: ['发布'] });
  approve(s, updated.proposal.id);
  assert.equal(s.ledger.getImGroupBinding(binding.id).trigger_mode, 'mention_or_rules');
  s.proposals.revert(updated.proposal.id, { actor: 'owner' });
  assert.equal(s.ledger.getImGroupBinding(binding.id).trigger_mode, 'mention_only');

  const deleted = s.propose('im.group.delete', { group_id: binding.id });
  approve(s, deleted.proposal.id);
  assert.throws(() => s.ledger.getImGroupBinding(binding.id));
  s.proposals.revert(deleted.proposal.id, { actor: 'owner' });
  assert.equal(s.ledger.listImGroupBindings().some((each) => each.chat_id === 'chat-1'), true, 'undo re-binds the chat');

  const source = s.propose('inbound.source.create', { name: 'github 入口', kind: 'github', project_ids: [s.project], note: 'CI' });
  assert.equal(source.proposal.status, 'pending');
  approve(s, source.proposal.id);
  const created = s.ledger.listInboundSources().find((each) => each.name === 'github 入口')!;
  assert.equal(created.kind, 'github');
  assert.deepEqual(created.keys, [], 'a source action never issues a key');
  assert.doesNotMatch(JSON.stringify(source.proposal.input), /secret|key_id|token/i);

  const enabled = s.propose('inbound.source.set_enabled', { source_id: created.id, enabled: false });
  approve(s, enabled.proposal.id);
  assert.equal(s.ledger.listInboundSources().find((each) => each.id === created.id)!.enabled, false);
  s.proposals.revert(enabled.proposal.id, { actor: 'owner' });
  assert.equal(s.ledger.listInboundSources().find((each) => each.id === created.id)!.enabled, true);

  const removed = s.propose('inbound.source.delete', { source_id: created.id });
  approve(s, removed.proposal.id);
  assert.equal(s.ledger.listInboundSources().some((each) => each.id === created.id), false);
  s.proposals.revert(removed.proposal.id, { actor: 'owner' });
  const restored = s.ledger.listInboundSources().find((each) => each.id === created.id)!;
  assert.ok(restored, 'the soft-deleted source comes back under its id');
});

test('trigger.delete soft-deletes, refuses another project, and its snapshot undo sets deleted_at back to NULL', async (t) => {
  const s = await setup(t);
  const trigger = s.ledger.createTrigger(s.project, {
    name: '每十分钟', instruction: '看一下构建',
    schedule: { kind: 'every', every_ms: 600_000, anchor: new Date().toISOString() },
  }, { actor: 'test' });
  assert.throws(() => s.propose('trigger.delete', { trigger_id: trigger.id, project_id: s.other }), /跨项目/);

  const deleted = s.propose('trigger.delete', { trigger_id: trigger.id });
  assert.equal(deleted.proposal.status, 'pending');
  assert.equal(deleted.proposal.risk_level, 'L1');
  assert.equal(deleted.proposal.rollback_mode, 'snapshot');
  approve(s, deleted.proposal.id);
  assert.equal(s.ledger.getTrigger(trigger.id), undefined, 'a deleted rule is not readable');
  s.proposals.revert(deleted.proposal.id, { actor: 'owner' });
  const back = s.ledger.getTrigger(trigger.id)!;
  assert.ok(back, 'undo brings the row back');
  assert.equal(back.enabled, true, 'enabled as it was before the delete');
});

test('create_trigger and update_trigger accept the broadcast fields the HTTP body has', async (t) => {
  const s = await setup(t);
  const tools = createTools({
    ledger: s.ledger,
    runner: { interrupt: async () => 'ended', events: () => [], abandon: async () => {} },
    logins: s.logins,
    machines: { list: () => [] },
    accept: { accept: async () => ({ adopted: false, artifacts: [] }), sweep: () => {} } as never,
  });
  const group = s.ledger.createImGroupBinding({ channel: 'wecom', chat_id: 'chat-9', chat_name: '发布群', project_id: s.project }, { actor: 'test' });
  const made = await tools.call('create_trigger', {
    name: '群播报', instruction: '跑一下发布检查', broadcast_groups: true, broadcast_group_ids: [group.id],
    schedule: { kind: 'every', every_minutes: 10 },
  }, { actor: 'router' }, { projectId: s.project });
  assert.equal(made.isError, undefined, made.content[0]?.text);
  const trigger = s.ledger.listTriggers(s.project).find((each) => each.name === '群播报')!;
  assert.equal(trigger.broadcast_groups, true);
  assert.deepEqual(trigger.broadcast_group_ids, [group.id]);

  const updated = await tools.call('update_trigger', { trigger_id: trigger.id, broadcast_groups: false }, { actor: 'router' }, { projectId: s.project });
  assert.equal(updated.isError, undefined, updated.content[0]?.text);
  assert.equal(s.ledger.getTrigger(trigger.id)!.broadcast_groups, false);
});

test('the two live-channel operations forward to the injected executors and fail loudly when unconfigured', async (t) => {
  const s = await setup(t);
  const github = s.propose('github.check', {});
  assert.equal(github.proposal.status, 'direct_applied');
  assert.ok(s.calls.includes('github'));
  const wecom = s.propose('im.wecom.reconnect', {});
  assert.equal(wecom.proposal.status, 'direct_applied');
  assert.ok(s.calls.includes('wecom'));
  // The action forwards to the live channel; an answer of null is "not configured here".
  s.channel.wecom = false;
  assert.throws(() => s.proposals.proposeAction({ actionId: 'im.wecom.reconnect', params: {}, projectId: s.project, actor: 'router', reason: '未配置' }), /还没有启用企业微信/);
});

test('project and lead proposals cannot bypass the login allow-list or router capability', async t => {
  const s = await setup(t);
  const lead = s.ledger.createLead(s.project, { name: '分管' }, { actor: 'owner' });
  s.ledger.putAccount({ id: 'worker', name: 'worker', executor: 'dsh', tiers: {} }, { actor: 'owner' }, 'fixture');
  const proposeRouter = (account: string) => s.propose('project.router.set', { account });
  const proposeLead = (router_account: string) => s.propose('lead.governance.update', { lead_id: lead.id, router_account });
  assert.throws(() => proposeRouter('worker'), /Worker/);
  assert.throws(() => proposeLead('worker'), /Worker/);
  s.ledger.setProjectLogins(s.project, ['worker'], { actor: 'owner' });
  assert.throws(() => proposeRouter('acc-codex'), /项目/);
  assert.throws(() => proposeLead('acc-codex'), /项目/);
});
