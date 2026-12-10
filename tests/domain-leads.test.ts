// Guards the two-level lead boundary and keeps the editable lead settings visible in MCP.
import './guard.ts';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createAcceptor } from '../service/accept.ts';
import { openLedger } from '../service/ledger.ts';
import { createMachines } from '../service/machines.ts';
import { routerMaterial } from '../service/router-material.ts';
import { createSettings } from '../service/settings.ts';
import { createTools } from '../service/tools.ts';
import { consoleApp } from './console-helpers.ts';
import { fixture, holdMachine, memoryLogins, testMachine, USER } from './helpers.ts';

function makeTools(f: ReturnType<typeof fixture>) {
  const runner = {
    interrupt: async () => 'ended' as const,
    events: () => [],
    abandon: async () => {},
  };
  const machines = createMachines({ ledger: f.ledger });
  const accept = createAcceptor({
    ledger: f.ledger,
    runner: { fetchArtifacts: async () => ({ files: [], problem: null }) },
    dataDir: f.dir,
  });
  return createTools({
    ledger: f.ledger,
    runner,
    logins: memoryLogins({}),
    machines,
    accept,
  });
}

test('v55 -> v56 migration preserves existing rows with null lead_id and enables project_lead tables', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'v55-to-v56-'));
  const file = join(dir, 'ledger.db');
  const sql = readFileSync(new URL('./fixtures/ledger/schema-v55.sql', import.meta.url), 'utf8');
  const raw = new DatabaseSync(file);
  raw.exec(sql);
  // Seed populated v55 rows across project, task, message, approval, router_segment, trigger_rule.
  raw.exec(
    `INSERT INTO setting (id, created_at, key, value_json) VALUES ('sv', '2026-11-01T00:00:00Z', 'schema_version', '55');
     INSERT INTO project (id, name, created_at, sort_order) VALUES ('p1', '平台', '2026-11-01T00:00:00Z', 0);
     INSERT INTO task (id, project_id, title, goal, state, revision, created_by, created_at) VALUES ('t1', 'p1', '旧任务', '目标', 'queued', 1, 'user', '2026-11-01T00:00:00Z');
     INSERT INTO router_segment (id, project_id, seq, state, created_at) VALUES ('seg1', 'p1', 1, 'current', '2026-11-01T00:00:00Z');
     INSERT INTO message (id, direction, channel, external_id, actor, text, state, project_id, segment_id, created_at, at)
       VALUES ('m1', 'in', 'console', 'ext-1', 'console', '老消息', 'processed', 'p1', 'seg1', '2026-11-01T00:00:00Z', '2026-11-01T00:00:00Z');`,
  );
  raw.close();

  const ledger = openLedger(file);
  t.after(() => {
    ledger.close();
    rmSync(dir, { recursive: true, force: true });
  });
  assert.equal(ledger.getTask('t1').lead_id, null);
  assert.equal(ledger.getMessage('m1').lead_id, null);

  const lead = ledger.createLead('p1', { name: '告警值守', charter: '处理线上告警' }, USER);
  assert.equal(lead.state, 'active');
  assert.equal(lead.effective_dormant_days, 14);
  // Segment uniqueness allows one current segment for root AND one for each lead simultaneously.
  const leadSeg = ledger.ensureSegment('p1', lead.id);
  assert.notEqual(leadSeg.id, 'seg1');
  assert.equal(ledger.currentSegment('p1', null)?.id, 'seg1');
  assert.equal(ledger.currentSegment('p1', lead.id)?.id, leadSeg.id);
});

test('emergent ensure_lead: routine advisory auto-creation, one-click revoke-merge, dormant wake, and blocking escalation', async (t) => {
  const { f, post } = await consoleApp(t);
  const pid = f.projectId;
  createSettings({ ledger: f.ledger }).set('lead.softMaxActive', 2, USER);

  // 1. Routine advisory emergence under softMaxActive -> auto-created immediately with advisory card.
  const first = f.ledger.ensureLead(pid, { name: '告警值守', charter: '处理线上告警与巡检' }, { actor: 'router' });
  assert.equal(first.outcome, 'created');
  assert.ok(first.advisory_approval_id);
  const firstApproval = f.ledger.getApprovalCard(first.advisory_approval_id)!;
  assert.equal(firstApproval.mode, 'advisory');
  assert.equal(firstApproval.state, 'answered');
  const firstAction = JSON.parse(firstApproval.action_json!) as { kind: string; lead_id: string };
  assert.equal(firstAction.kind, 'emergent_lead_created');
  assert.equal(firstAction.lead_id, first.lead.id);

  // Assign a task & queued message to the emergent lead, then owner clicks one-click "撤回并归并".
  const task = f.ledger.createTask({ projectId: pid, leadId: first.lead.id, title: '查告警', goal: '排查' }, USER);
  const msg = f.ledger.receiveMessage({ channel: 'console', externalId: 'lead-q1', actor: 'console', text: '继续查', projectId: pid, leadId: first.lead.id });
  const revokeRes = await post(`/api/projects/${encodeURIComponent(pid)}/leads/${encodeURIComponent(first.lead.id)}/revoke-merge`, {});
  assert.equal(revokeRes.status, 200);
  const revokeBody = await revokeRes.json() as { lead: { state: string }; migrated_tasks: number; migrated_messages: number };
  assert.equal(revokeBody.lead.state, 'retired');
  assert.equal(revokeBody.migrated_tasks, 1);
  assert.equal(revokeBody.migrated_messages, 1);
  assert.equal(f.ledger.getTask(task.id).lead_id, null, '撤回归并后任务回到项目总负责人名下');
  assert.equal(f.ledger.getMessage(msg.id).lead_id, null, '撤回归并后排队消息回到项目总负责人名下');

  // 2. Deduplication + dormant wake.
  const ops = f.ledger.ensureLead(pid, { name: '门户研发', charter: '研发门户前端和后端' }, { actor: 'router' });
  assert.equal(ops.outcome, 'created');
  const dup = f.ledger.ensureLead(pid, { name: '门户研发', charter: '重复创建' }, { actor: 'router' });
  assert.equal(dup.outcome, 'existing');
  assert.equal(dup.lead.id, ops.lead.id);

  // Put ops into dormant via sweep 15 days later, then ensure_lead wakes it in place!
  const future = new Date(Date.now() + 15 * 86_400_000);
  const swept = f.ledger.dormantSweepLeads(future);
  assert.equal(swept.length, 1);
  assert.equal(f.ledger.getLead(ops.lead.id).state, 'dormant');
  const woken = f.ledger.ensureLead(pid, { name: '门户研发', charter: '继续研发' }, { actor: 'router' });
  assert.equal(woken.outcome, 'reactivated');
  assert.equal(woken.lead.state, 'active');

  // 3. Routine second lead under softMaxActive = 2 creates directly (machine-hosted stays readonly).
  holdMachine(f.ledger, testMachine('win-box'));
  const second = f.ledger.ensureLead(pid, {
    name: '集群研究',
    charter: '通过公司节点调度集群',
    placement_mode: 'machine',
    placement_machines: ['win-box'],
  }, { actor: 'router' });
  assert.equal(second.outcome, 'created');
  assert.equal(second.lead.local_access, 'readonly');
  assert.equal(second.lead.placement_mode, 'machine');

  // 4. Active leads now == 2 (reached softMaxActive = 2) -> next ensure_lead escalates to blocking approval!
  const overCap = f.ledger.ensureLead(pid, { name: '数据监控', charter: '看数据质量' }, { actor: 'router' });
  assert.equal(overCap.outcome, 'pending_approval');
  const overCapApproval = f.ledger.getApprovalCard(overCap.approval_id)!;
  assert.equal(overCapApproval.mode, 'blocking');
  assert.equal(f.ledger.findLeadByName(pid, '数据监控'), undefined);

  // Owner approves -> lead is automatically created!
  f.ledger.answerApproval(overCap.approval_id, ['同意新建该分管负责人'], 'console', 'console');
  const createdByApproval = f.ledger.findLeadByName(pid, '数据监控');
  assert.ok(createdByApproval);
  assert.equal(createdByApproval.local_access, 'readonly');
});

test('dormantSweepLeads respects pinned, open tasks, and open decisions; retireLead enforces migration', (t) => {
  const f = fixture(t);
  const pid = f.projectId;
  const pinned = f.ledger.createLead(pid, { name: '常驻值守', charter: '永不休眠', pinned: true }, USER);
  const busy = f.ledger.createLead(pid, { name: '研发线', charter: '有进行中任务' }, USER);
  const idle = f.ledger.createLead(pid, { name: '临时线', charter: '5天休眠', dormant_after_days: 5 }, USER);

  const openTask = f.ledger.createTask({ projectId: pid, leadId: busy.id, title: '在做', goal: '目标' }, USER);

  // 6 days later: only `idle` (5d override) transitions to dormant.
  const day6 = new Date(Date.now() + 6 * 86_400_000);
  const swept6 = f.ledger.dormantSweepLeads(day6);
  assert.deepEqual(swept6.map((s) => s.id), [idle.id]);
  assert.equal(f.ledger.getLead(pinned.id).state, 'active');
  assert.equal(f.ledger.getLead(busy.id).state, 'active');
  assert.equal(f.ledger.getLead(idle.id).state, 'dormant');

  // 20 days later: `pinned` stays active, `busy` stays active (has open task).
  const day20 = new Date(Date.now() + 20 * 86_400_000);
  const swept20 = f.ledger.dormantSweepLeads(day20);
  assert.equal(swept20.length, 0);

  // retireLead refuses while busy has openTask unless migration target is specified.
  assert.throws(() => f.ledger.retireLead(busy.id, {}, USER), /还有 1 项未结案任务/);
  const retired = f.ledger.retireLead(busy.id, { migrateToLeadId: pinned.id, reason: '并入值守线' }, USER);
  assert.equal(retired.lead.state, 'retired');
  assert.equal(retired.migrated_tasks, 1);
  assert.equal(f.ledger.getTask(openTask.id).lead_id, pinned.id);
});

test('structural 2-level tool ceiling, cross-lead task isolation, narrowed grants, and compressed lead report', async (t) => {
  const f = fixture(t);
  const pid = f.projectId;
  f.ledger.setProjectGrants(pid, ['accept', 'integrate', 'release'], USER);
  const tools = makeTools(f);

  const leadA = f.ledger.createLead(pid, { name: '告警值守', charter: '只读排查告警', grants_override: ['accept'] }, USER);
  const leadB = f.ledger.createLead(pid, { name: '门户开发', charter: '门户迭代' }, USER);

  // Tool visibility matrix:
  const rootNames = tools.namesFor({ projectId: pid, leadId: null });
  const leadNames = tools.namesFor({ projectId: pid, leadId: leadA.id });
  for (const name of ['list_leads', 'ensure_lead', 'update_lead', 'route_to_lead', 'propose_lead_retire']) {
    assert.ok(rootNames.includes(name), `项目总负责人可见 ${name}`);
    assert.equal(leadNames.includes(name), false, `分管负责人不可见 ${name}`);
  }
  assert.equal(rootNames.includes('report_to_project_router'), false);
  assert.ok(leadNames.includes('report_to_project_router'));

  // Calling root-only tools from a Domain Lead scope is structurally rejected.
  const forbidden = await tools.call('ensure_lead', { name: '三级分管', charter: '禁止嵌套' }, USER, { projectId: pid, leadId: leadA.id });
  assert.equal(forbidden.isError, true);
  assert.match(forbidden.content[0]!.text, /分管负责人不能调用/);

  // Lead A creates a task -> automatically stamped with leadA.id.
  const createdRes = await tools.call('create_task', { title: '排查报错', goal: '定位原因' }, USER, { projectId: pid, leadId: leadA.id });
  assert.equal(createdRes.isError, undefined);
  const taskA = f.ledger.listTasks({ projectId: pid, leadId: leadA.id })[0]!;
  assert.equal(taskA.lead_id, leadA.id);

  // Lead B CANNOT read or modify Lead A's task!
  const crossGet = await tools.call('get_task', { task_id: taskA.id }, USER, { projectId: pid, leadId: leadB.id });
  assert.equal(crossGet.isError, true);
  assert.match(crossGet.content[0]!.text, /无权操作任务/);

  // Independent per-lead grants_override: Lead A narrowed to ['accept'], Lead B inherited all three,
  // and Lead C can even be independently granted 'integrate' when the project only grants ['accept'].
  assert.deepEqual(f.ledger.effectiveProjectGrants(pid, leadA.id), ['accept']);
  assert.deepEqual(f.ledger.effectiveProjectGrants(pid, leadB.id), ['accept', 'integrate', 'release']);
  f.ledger.setProjectGrants(pid, ['accept'], USER);
  const leadC = f.ledger.createLead(pid, { name: '线上发布', charter: '负责生产同步合入', grants_override: ['accept', 'integrate'] }, USER);
  assert.deepEqual(f.ledger.effectiveProjectGrants(pid, null), ['accept']);
  assert.deepEqual(f.ledger.effectiveProjectGrants(pid, leadC.id), ['accept', 'integrate']);

  // Lead A reports milestone back to Project Router -> compressed by context.leadSummaryMaxChars.
  createSettings({ ledger: f.ledger }).set('context.leadSummaryMaxChars', 220, USER);
  const longSummary = '告警排查完整经过与根因分析细节。'.repeat(40);
  const reportRes = await tools.call('report_to_project_router', { summary: longSummary, kind: 'milestone' }, USER, { projectId: pid, leadId: leadA.id });
  assert.equal(reportRes.isError, undefined);
  const rootMsgs = f.ledger.listMessages({ projectId: pid, leadId: null, limit: 20 })
    .filter((m) => m.channel === 'internal' && m.text.includes('告警值守'));
  assert.equal(rootMsgs.length, 1);
  assert.ok(rootMsgs[0]!.text.length < longSummary.length);
  assert.match(rootMsgs[0]!.text, /里程碑回执/);
});

test('triggers and inbound lead_routes deliver directly to target lead without polluting Project Router', (t) => {
  const f = fixture(t);
  const pid = f.projectId;
  const lead = f.ledger.createLead(pid, { name: '告警值守', charter: '处理 Webhook 告警' }, USER);

  // Put lead dormant to prove deterministic delivery wakes it automatically.
  f.ledger.dormantSweepLeads(new Date(Date.now() + 20 * 86_400_000));
  assert.equal(f.ledger.getLead(lead.id).state, 'dormant');

  // 1. Trigger bound to lead_id.
  const trigger = f.ledger.createTrigger(pid, {
    name: '告警巡检',
    instruction: '检查 Prometheus 报警',
    source: 'schedule',
    schedule: { kind: 'once', at: new Date(Date.now() + 86_400_000).toISOString() },
    lead_id: lead.id,
  }, USER);
  assert.equal(trigger.lead_id, lead.id);

  // 2. Inbound source with lead_routes mapping pid -> lead.id.
  const source = f.ledger.createInboundSource({
    name: 'Alertmanager',
    kind: 'tycho-v1',
    project_ids: [pid],
    lead_routes: { [pid]: lead.id },
  }, USER);
  assert.deepEqual(source.lead_routes, { [pid]: lead.id });
  f.ledger.issueInboundKey(source.id, 'key-1', USER);

  const delivered = f.ledger.receiveInbound({
    sourceId: source.id,
    keyId: 'key-1',
    verdict: {
      status: 'events',
      eventIdSigned: true,
      events: [{
        projectId: pid,
        eventId: 'evt-alert-1',
        data: { summary: 'CPU > 95%', severity: 'critical' },
      }],
    },
    body: new TextEncoder().encode('{"summary":"CPU > 95%"}'),
  });
  assert.equal(delivered?.status, 'accepted');
  assert.equal(f.ledger.getLead(lead.id).state, 'active', '定向入站事件自动唤醒休眠分管');
  const leadMsgs = f.ledger.listMessages({ projectId: pid, leadId: lead.id, limit: 10 });
  const rootMsgs = f.ledger.listMessages({ projectId: pid, leadId: null, limit: 10 });
  assert.equal(leadMsgs.length, 1);
  assert.match(leadMsgs[0]!.text, /CPU > 95%/);
  assert.equal(rootMsgs.length, 0, '告警直达分管，零污染项目总负责人上下文');
});

test('routerMaterial aggregates leads for Project Router and scopes tasks + wiki_prefixes for Domain Leads', (t) => {
  const f = fixture(t);
  const pid = f.projectId;
  const leadOps = f.ledger.createLead(pid, {
    name: '告警值守',
    charter: '专注线上告警处置',
    wiki_prefixes: ['ops/'],
  }, USER);
  const leadDev = f.ledger.createLead(pid, { name: '门户开发', charter: '开发控制台' }, USER);

  f.ledger.createTask({ projectId: pid, leadId: null, title: '总控直派任务', goal: '根目标' }, USER);
  f.ledger.createTask({ projectId: pid, leadId: leadOps.id, title: '告警排查任务', goal: '告警目标' }, USER);
  f.ledger.createTask({ projectId: pid, leadId: leadDev.id, title: '门户需求任务', goal: '门户目标' }, USER);

  const rootMat = routerMaterial(f.ledger, pid, 64_000, { leadId: null });
  assert.match(rootMat.text, /告警值守/);
  assert.match(rootMat.text, /门户开发/);
  assert.match(rootMat.text, /总控直派任务/);
  // Root material summarizes leads instead of expanding every lead's tasks.
  assert.equal(rootMat.text.includes('告警排查任务'), false);
  assert.equal(rootMat.text.includes('门户需求任务'), false);

  const opsMat = routerMaterial(f.ledger, pid, 64_000, { leadId: leadOps.id });
  assert.match(opsMat.text, /专注线上告警处置/);
  assert.match(opsMat.text, /告警排查任务/);
  assert.equal(opsMat.text.includes('门户需求任务'), false);
  assert.equal(opsMat.text.includes('总控直派任务'), false);
});

test('list_leads returns the configuration accepted by ensure_lead and update_lead', async (t) => {
  const f = fixture(t);
  const tools = makeTools(f);
  const here = { projectId: f.projectId };
  f.ledger.nodePools.createPool({ id: 'pool-a', name: 'Pool A' }, USER);
  f.ledger.setProjectSources(f.projectId, [{ kind: 'repo', url: 'https://example.test/ops.git' }], USER);
  const [source] = f.ledger.projectSources(f.projectId);
  const settings = {
    wiki_prefixes: ['global/ops/'], default_pool_id: 'pool-a', default_source_id: source!.id,
    offline_policy: 'fallback_host',
  };
  async function call(name: string, args: Record<string, unknown> = {}) {
    const result = await tools.call(name, args, USER, here);
    assert.equal(result.isError, undefined, result.content[0]!.text);
    return JSON.parse(result.content[0]!.text);
  }
  async function check(expected: Record<string, unknown>) {
    const { leads: [row] } = await call('list_leads');
    for (const [key, value] of Object.entries(expected)) assert.deepEqual(row[key], value, key);
  }

  const { lead } = await call('ensure_lead', { name: '运维', charter: '负责运维', ...settings });
  await check({ ...settings, default_machine_id: null, dormant_after_days: null, pinned: false });

  const changed = { wiki_prefixes: ['global/alerts/'], default_pool_id: null, default_machine_id: 'h1', dormant_after_days: 21, pinned: true };
  const { lead: updated } = await call('update_lead', { lead_id: lead.id, ...changed, default_pool_id: '' });
  for (const key of Object.keys(changed)) assert.deepEqual(updated[key], changed[key as keyof typeof changed], key);
  await check(changed);

  await call('update_lead', { lead_id: lead.id, wiki_prefixes: [], default_machine_id: '', default_source_id: '' });
  await check({ wiki_prefixes: [], default_pool_id: null, default_machine_id: null, default_source_id: null });
});

test('the console may grant a lead local controller access since v70, and a status other than the two is refused', async t => {
  const { f, post } = await consoleApp(t);
  // v1.4.0 Wave B4 removed the hardcoded `readonly`: the owner's console is one of the two writers
  // that may hand out the grant (the registry action escalates it to L2 for an Agent).
  const granted = await post(`/api/projects/${f.projectId}/leads`, { name: '本机编排', local_access: 'controller' });
  assert.equal(granted.status, 201);
  const grantedBody = await granted.json() as { lead: { local_access: string } };
  assert.equal(grantedBody.lead.local_access, 'controller');
  // Anything that is not one of the two legal values is refused loudly rather than stored.
  const refused = await post(`/api/projects/${f.projectId}/leads`, { name: '非法值', local_access: 'write' });
  assert.equal(refused.status, 400);
});

test('update_lead applies metadata in place, forbids grant/local_access mutation, and HTTP exposes lead_name + active_leads', async (t) => {
  const { f, get } = await consoleApp(t);
  const pid = f.projectId;
  const tools = makeTools(f);
  const lead = f.ledger.createLead(pid, { name: '集群运维', charter: '初版职责' }, USER);

  // Non-privileged update applies directly without creating an approval card.
  const directRes = await tools.call(
    'update_lead',
    {
      lead_id: lead.id,
      charter: '负责整个研究集群底层基础设施与运维保障',
      wiki_prefixes: ['cluster/', 'ops/'],
      dormant_after_days: 21,
      pinned: true,
    },
    USER,
    { projectId: pid, leadId: null },
  );
  assert.equal(directRes.isError, undefined);
  const directBody = JSON.parse(directRes.content[0]!.text) as { outcome: string; lead: { charter: string; wiki_prefixes: string[]; dormant_after_days: number; pinned: boolean } };
  assert.equal(directBody.outcome, 'updated');
  assert.equal(directBody.lead.charter, '负责整个研究集群底层基础设施与运维保障');
  assert.deepEqual(directBody.lead.wiki_prefixes, ['cluster/', 'ops/']);
  assert.equal(directBody.lead.dormant_after_days, 21);
  assert.equal(directBody.lead.pinned, true);

  // Domain Lead cannot call update_lead.
  const denied = await tools.call('update_lead', { lead_id: lead.id, charter: '越权修改' }, USER, { projectId: pid, leadId: lead.id });
  assert.equal(denied.isError, true);

  // Router tools cannot mutate delivery grants or elevate local_access (unknown args refused by schema).
  const badLocal = await tools.call('update_lead', { lead_id: lead.id, local_access: 'controller' }, USER, { projectId: pid, leadId: null });
  assert.equal(badLocal.isError, true);
  const badGrants = await tools.call('update_lead', { lead_id: lead.id, grants_override: ['accept', 'integrate'] }, USER, { projectId: pid, leadId: null });
  assert.equal(badGrants.isError, true);
  assert.equal(f.ledger.getLead(lead.id).local_access, 'readonly');

  // HTTP /api/projects exposes active_leads & compact leads, and /api/tasks exposes lead_name.
  const leadTask = f.ledger.createTask({ projectId: pid, leadId: lead.id, title: '巡检集群', goal: '巡检' }, USER);
  const projJson = await (await get('/api/projects')).json() as { projects: { id: string; active_leads: number; leads: { id: string; name: string; paused_at: string | null; open_decisions: number }[] }[] };
  const proj = projJson.projects.find((p) => p.id === pid)!;
  assert.equal(proj.active_leads, 1);
  assert.equal(proj.leads[0]!.name, '集群运维');
  assert.equal(proj.leads[0]!.paused_at, f.ledger.getLead(lead.id).paused_at);
  assert.equal(proj.leads[0]!.open_decisions, f.ledger.getLead(lead.id).open_decisions);

  const tasksJson = await (await get('/api/tasks?top=1')).json() as { tasks: { id: string; lead_id: string | null; lead_name: string | null }[] };
  const shown = tasksJson.tasks.find((each) => each.id === leadTask.id)!;
  assert.equal(shown.lead_id, lead.id);
  assert.equal(shown.lead_name, '集群运维');
});

test('readyAcceptanceHandoffs tracks queued/processing settlement messages and clears once handled', (t) => {
  const f = fixture(t);
  const pid = f.projectId;
  const { task, run } = f.runningRun();
  f.ledger.settleRun(run.id, 0, { status: 'done', summary: '已完成交付' });

  // Settlement message is still `received` in Router inbox -> router_queued.
  assert.equal(f.ledger.readyAcceptanceHandoffs().get(task.id), 'router_queued');

  // Claim message for processing -> router_processing.
  const turn = f.ledger.takeNextTurn(pid, undefined, null);
  assert.ok(turn);
  assert.equal(f.ledger.readyAcceptanceHandoffs().get(task.id), 'router_processing');

  // Router finishes turn without accepting -> cleared (UI falls back to owner).
  f.ledger.finishMessage(turn!.message.id, 'processed');
  assert.equal(f.ledger.readyAcceptanceHandoffs().has(task.id), false);
});
