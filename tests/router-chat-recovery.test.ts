// A replacement native context must carry the current chat's complete owner exchanges and old
// task commitments, without repeating a pending request or leaking across scopes or origins.
import './guard.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { routerMaterial } from '../service/router-material.ts';
import { readRequestEvidence } from '../service/router-request-evidence.ts';
import { fixture, USER } from './helpers.ts';

type Fixture = ReturnType<typeof fixture>;
function receive(f: Fixture, text: string, projectId = f.projectId, leadId: string | null = null, channel = 'console') {
  return f.ledger.receiveMessage({ channel, externalId: text, actor: 'user', projectId, leadId, text });
}

function completed(f: Fixture, input: string, reply: string, projectId = f.projectId, leadId: string | null = null) {
  const row = receive(f, input, projectId, leadId);
  assert.equal(f.ledger.takeNextTurn(projectId, undefined, leadId)?.message.id, row.id);
  f.ledger.writeOutbound({ channel: 'console', final: true, replyTo: row.id, text: reply });
  f.ledger.finishMessage(row.id, 'processed');
  return row;
}

function recent(material: string): string {
  return material.split('## 当前话题的近期对话')[1]?.split('\n\n## ')[0] ?? '';
}

test('current chat reads at most twelve messages, with whole turns and an explicit history pointer', t => {
  const f = fixture(t);
  const old = receive(f, '请核对存储、线路和回滚，三项验收都要保留');
  f.ledger.takeNextTurn(f.projectId);
  const task = f.ledger.createTask({ projectId: f.projectId, title: '待验收的三项', goal: '验证', acceptance: '报告' }, { actor: 'router', messageId: old.id });
  f.ledger.writeOutbound({ channel: 'console', final: true, replyTo: old.id, text: '确认三项，验收还没做完' });
  f.ledger.finishMessage(old.id, 'processed');

  for (let i = 0; i < 8; i++) completed(f, `问题 ${i}`, `答复 ${i}`);
  const current = receive(f, '当前这一条只发送一次');
  f.ledger.takeNextTurn(f.projectId);
  const reopened = f.open();
  const material = routerMaterial(reopened, f.projectId, 64 * 1024);
  const transcript = recent(material.text);
  for (let i = 2; i < 8; i++) assert.match(transcript, new RegExp(`问题 ${i}.*答复 ${i}`));
  assert.doesNotMatch(transcript, /问题 [01]|存储、线路和回滚/);
  assert.ok(transcript.indexOf('问题 2') < transcript.indexOf('问题 7'));
  assert.match(material.text, /聊天记录/);
  assert.ok(material.text.includes(task.id));
  assert.match(material.text, /请核对存储、线路和回滚/);
  assert.ok(!material.text.includes(f.ledger.getMessage(current.id).text));
});

test('too-long history drops whole older turns inside both budgets and keeps a request readback path', t => {
  const f = fixture(t);
  completed(f, '这条很长的要求' + '验'.repeat(16_000), '过长回合的答复');
  completed(f, '最新的短问题', '最新的短答复');
  const limit = 8 * 1024;
  const material = routerMaterial(f.ledger, f.projectId, limit);
  assert.ok(Buffer.byteLength(material.text) <= limit);
  assert.match(recent(material.text), /最新的短问题.*最新的短答复/);
  assert.doesNotMatch(recent(material.text), /这条很长的要求|过长回合的答复/);
  assert.match(material.text, /聊天记录/);
  assert.match(material.text, /list_open_requests/);
});

test('recent chat omits drafts, other scopes, unknown-origin messages and recognizable credentials', t => {
  const f = fixture(t);
  const other = f.ledger.createProject({ name: '另一个项目' }, USER);
  const lead = f.ledger.createLead(f.projectId, { name: '另一个分管' }, USER);
  completed(f, '旧话题正文', '旧话题答复');
  f.ledger.newTopic(f.projectId, USER);
  completed(f, '外项目正文', '外项目答复', other);
  completed(f, '别的分管正文', '别的分管答复', f.projectId, lead.id);
  const draft = receive(f, '待核实的原文');
  f.ledger.takeNextTurn(f.projectId);
  f.ledger.writeOutbound({ channel: 'console', final: false, replyTo: draft.id, text: '未完成的草稿' });
  f.ledger.finishMessage(draft.id, 'unverified');
  const external = receive(f, '外部来件正文', f.projectId, null, 'trigger');
  f.force("UPDATE message SET state = 'processed', segment_id = ? WHERE id = ?", f.ledger.currentSegment(f.projectId)!.id, external.id);
  f.ledger.writeOutbound({ channel: 'console', final: true, replyTo: external.id, text: '给外部的答复' });
  completed(f, '新话题正文\nCookie: test_cookie_value', '新话题答复 ghp_fake0123456789test0123456789');
  const ownerMaterial = routerMaterial(f.ledger, f.projectId, 64 * 1024);
  assert.match(recent(ownerMaterial.text), /新话题正文.*新话题答复/);
  assert.doesNotMatch(ownerMaterial.text, /外项目|别的分管正文|别的分管答复|未完成的草稿|外部来件正文|给外部的答复|test_cookie_value|ghp_fake/);
  assert.doesNotMatch(recent(ownerMaterial.text), /旧话题|待核实/);
  const externalMaterial = routerMaterial(f.ledger, f.projectId, 64 * 1024, { origin: 'external' });
  assert.doesNotMatch(externalMaterial.text, /旧话题正文|新话题正文|新话题答复|待核实的原文/);
});

test('a lost handoff keeps the five proposals beside the owner words beyond the chat window, without a task or replay', t => {
  const f = fixture(t);
  const plan = '①盐田 ②星河 ③南岭 ④青石 ⑤银杏';
  const original = completed(f, '列出范围', plan);
  const reply = f.ledger.listMessages({ projectId: f.projectId, limit: 1 })[0]!;
  const yes = receive(f, '就按这五项');
  f.ledger.takeNextTurn(f.projectId);
  f.ledger.requeueMessage(yes.id, '额度耗尽', 'quota');
  f.ledger.takeNextTurn(f.projectId);
  f.ledger.writeOutbound({ channel: 'console', final: false, replyTo: yes.id, text: '草稿不可恢复' });
  f.ledger.finishMessage(yes.id, 'unverified');
  for (let i = 0; i < 9; i++) completed(f, '后续 ' + i, '回复 ' + i);
  completed(f, '更正，撤销青石。其余也先等我。', '收到');
  const ledger = f.open();
  const before = ledger.listChanges({ messageId: yes.id });
  const material = routerMaterial(ledger, f.projectId, 64 * 1024);
  assert.doesNotMatch(recent(material.text), /盐田/);
  const proof = material.text.split('\n').find(line => line.includes(yes.id) && line.includes(reply.id));
  assert.ok(proof && proof.includes(plan) && proof.includes(original.id) && proof.includes('就按这五项'), '原提问、正式答复和后续要求可相互核对');
  assert.match(proof, /preceding/);
  assert.match(material.text, /更正，撤销青石/);
  assert.match(material.text, /不代表授权/);
  assert.doesNotMatch(material.text, /草稿不可恢复/);
  assert.deepEqual(routerMaterial(ledger, f.projectId, 64 * 1024), material);
  assert.deepEqual(ledger.listChanges({ messageId: yes.id }), before);
  assert.equal(ledger.quotaRetryUsed(yes.id), true);
  assert.equal(ledger.takeNextTurn(f.projectId), undefined);
  assert.deepEqual(ledger.listTasks({ projectId: f.projectId }), []);
  ledger.newTopic(f.projectId, USER);
  assert.doesNotMatch(routerMaterial(ledger, f.projectId, 64 * 1024).text, /盐田|就按这五项|撤销青石/);
});

test('an explicit quote beats adjacency, later committed work is identified and the decision remains authoritative', t => {
  const f = fixture(t);
  const original = completed(f, '先谈范围', '第一版方案');
  completed(f, '另一件事', '无关提议');
  const yes = f.ledger.receiveMessage({ channel: 'console', externalId: 'quote', actor: 'user', text: '同意第一版',
    projectId: f.projectId, replyToExternalId: 'reply:' + original.id });
  f.ledger.takeNextTurn(f.projectId);
  const ctx = { actor: 'router', messageId: yes.id };
  const task = f.ledger.createTask({ projectId: f.projectId, title: '已有一单', goal: '第一步', acceptance: '报告' }, ctx);
  const decision = f.ledger.openProjectDecision(f.projectId, { title: '第二步', mode: 'blocking',
    questions: [{ question: '接下来？', options: ['暂停', '推进'], recommend: 0 }] }, ctx);
  f.ledger.finishMessage(yes.id, 'processed');
  f.ledger.answerApproval(decision.id, ['推进'], 'user', 'console');
  f.ledger.overrideApproval(decision.id, ['暂停'], 'user', 'console');
  const material = routerMaterial(f.open(), f.projectId, 64 * 1024);
  const proof = material.text.split('\n').find(line => line.includes('同意第一版') && line.includes('quoted'));
  assert.ok(proof && proof.includes('第一版方案') && !proof.includes('无关提议'));
  assert.ok(proof.includes(task.id) && proof.includes(decision.id));
  assert.match(material.text, /接下来？.*暂停/);
});

test('an unavailable explicit reference never falls back to a plausible adjacent answer or a foreign scope', t => {
  const f = fixture(t);
  const lead = f.ledger.createLead(f.projectId, { name: '分管' }, USER);
  const hidden = completed(f, '分管私有问题', '不能给总控的答案', f.projectId, lead.id);
  completed(f, '无关问题', '附近一条看似合理的建议');
  const quoted = f.ledger.receiveMessage({ projectId: f.projectId, channel: 'console', actor: 'user', text: '就按引用的做',
    externalId: 'unavailable', replyToExternalId: 'reply:' + hidden.id });
  f.ledger.takeNextTurn(f.projectId);
  f.ledger.finishMessage(quoted.id, 'unverified');
  const material = routerMaterial(f.ledger, f.projectId, 8192);
  assert.doesNotMatch(material.text, /不能给总控的答案|分管私有问题/);
  const line = material.text.split('\n').find(s => s.includes(quoted.id))!;
  assert.match(line, /quote_unavailable/);
  assert.doesNotMatch(line, /附近一条|preceding/);
  assert.doesNotMatch(routerMaterial(f.ledger, f.projectId, 8192, { origin: 'external' }).text, /就按引用的做|附近一条/);
});

test('a large previous answer cannot crowd a short correction out of the smallest configured material', t => {
  const f = fixture(t);
  completed(f, '范围', '待核对'.repeat(400));
  const correction = receive(f, '全部撤回，不执行');
  f.ledger.takeNextTurn(f.projectId);
  f.ledger.finishMessage(correction.id, 'unverified');
  const material = routerMaterial(f.ledger, f.projectId, 8192, {
    knowledge: { resident: [], residentText: '常驻'.repeat(2000), catalog: '' },
  });
  assert.ok(Buffer.byteLength(material.text) <= 8192);
  assert.ok(material.more_requests);
  assert.match(material.text, /全部撤回，不执行/);
  assert.match(material.text, /read_id/);
});

test('a cold continuation distinguishes task state from a lost tool receipt and preserves scoped attachment references', t => {
  const f = fixture(t);
  const { ledger, projectId } = f;
  const file = (projectId: string) => ledger.createProjectFile({ projectId, name: '方案.md', mime: 'text/markdown',
    origin: 'owner', kind: 'upload', size: 12, sha256: 'a'.repeat(64) });
  const local = file(projectId);
  const other = file(ledger.createProject({ name: '另一项目' }, USER));
  const question = ledger.receiveMessage({ projectId, channel: 'console', actor: 'user', externalId: 'compare',
    text: '比较附件中的两个做法', attachmentIds: [local.id, other.id] });
  ledger.takeNextTurn(projectId);
  ledger.writeOutbound({ channel: 'console', final: true, replyTo: question.id, text: '第一种直送，第二种分批' });
  ledger.finishMessage(question.id, 'processed');
  const context = ledger.openContext({ projectId, segmentId: ledger.currentSegment(projectId)!.id,
    marker: 'cold', launch: {}, knowledge: [] });
  const confirmed = receive(f, '选第二种，已经建单的不要再建');
  ledger.takeNextTurn(projectId);
  const add = (id: string, title: string) => {
    ledger.startRouterCall({ id, projectId, messageId: confirmed.id, messageIds: [confirmed.id],
      name: 'create_task', contextId: context.id, request: 'private arguments' });
    return ledger.createTask({ projectId, title, goal: title, acceptance: '核实' },
      { actor: 'router', messageId: confirmed.id, toolCallId: id });
  };
  const first = add('received', '第一批');
  ledger.finishRouterCall('received', 'returned', 'private result');
  ledger.confirmRouterCall(projectId, confirmed.id, context.id, 'received');
  const second = add('interrupted', '第二批');
  ledger.finishMessage(confirmed.id, 'unverified');
  assert.ok(routerMaterial(ledger, projectId, 65536).text.includes(local.id));
  for (let i = 0; i < 9; i++) completed(f, '进度' + i, '暂无');
  completed(f, '更正，第二批改为周五，第三批取消', '收到');
  const reopened = f.open();
  const material = routerMaterial(reopened, projectId, 65536);
  const row = JSON.parse(material.text.split('\n').find(line => line.startsWith('{"id":"' + confirmed.id + '"'))!);
  assert.deepEqual(row.previous.file_ids, [local.id]);
  assert.equal(row.previous.text, '第一种直送，第二种分批');
  for (const [task, id, receipt] of [[first, 'received', 'confirmed'], [second, 'interrupted', 'unknown']] as const) {
    const change = row.committed.find((c: { task_id: string }) => c.task_id === task.id);
    assert.equal(change.task_title, task.title);
    assert.equal(change.task_state, task.state);
    assert.equal(change.call_id, id);
    assert.equal(change.receipt, receipt);
  }
  assert.match(material.text, /汇报.*收讫/);
  assert.match(material.text, /第二批改为周五，第三批取消/);
  assert.doesNotMatch(material.text, /private arguments|private result/);
  assert.ok(!material.text.includes(other.id));
  assert.equal(reopened.listTasks({ projectId }).length, 2);
  assert.equal(reopened.takeNextTurn(projectId), undefined);
  for (const scope of [{ origin: 'external' as const }, { leadId: ledger.createLead(projectId, { name: '其他分管' }, USER).id }]) {
    const hidden = routerMaterial(reopened, projectId, 65536, scope).text;
    assert.ok(!hidden.includes(local.id) && !hidden.includes('interrupted'));
  }
});

test('on-demand handoff masks task titles and preserves the commit if a title is too long', t => {
  const f = fixture(t);
  const owner = receive(f, '分开处理');
  f.ledger.takeNextTurn(f.projectId);
  for (const title of ['短标题 token=private-value', '长标题'.repeat(50)]) {
    f.ledger.createTask({ projectId: f.projectId, title, goal: '核对', acceptance: '报告' },
      { actor: 'router', messageId: owner.id });
  }
  f.ledger.finishMessage(owner.id, 'unverified');
  const page = readRequestEvidence(f.ledger, f.projectId, null, { evidence: true }, 10);
  assert.doesNotMatch(page, /private-value|长标题/);
  const [long, short] = JSON.parse(page).requests[0].committed;
  assert.ok(long.task_id && !long.task_title);
  assert.match(short.task_title, /短标题/);
  assert.equal(short.receipt, null);
});

test('under a tight budget, drop display names before the approved answer and task IDs', t => {
  const f = fixture(t);
  const answer = '按顺序核对来源，再核对范围，最后记录差异。';
  completed(f, '给个安排', answer);
  const owner = receive(f, '同意');
  f.ledger.takeNextTurn(f.projectId);
  const tasks = ['来源', '范围', '差异'].map(name => f.ledger.createTask(
    { projectId: f.projectId, title: name + '甲'.repeat(80), goal: '核对', acceptance: '报告' },
    { actor: 'router', messageId: owner.id }));
  f.ledger.finishMessage(owner.id, 'unverified');
  const text = routerMaterial(f.ledger, f.projectId, 8192).text;
  const row = JSON.parse(text.split('\n').find(line => line.startsWith('{"id":"' + owner.id + '"'))!);
  assert.equal(row.previous.text, answer);
  assert.deepEqual(row.committed.map((c: { task_id: string }) => c.task_id), tasks.map(t => t.id).reverse());
  assert.ok(row.committed.every((c: object) => !('task_title' in c)));
  assert.ok(Buffer.byteLength(text) <= 8192);
});

test('many commits cannot evict the latest cancellation or silently exceed the evidence budget', t => {
  const f = fixture(t);
  completed(f, '看一下范围', '核对新旧两版');
  const owner = receive(f, '取消最后一项，其余等我核对');
  f.ledger.takeNextTurn(f.projectId);
  for (let i = 0; i < 8; i++) {
    f.ledger.createTask({ projectId: f.projectId, title: '已登记' + i, goal: '核对', acceptance: '报告' },
      { actor: 'router', messageId: owner.id });
  }
  f.ledger.finishMessage(owner.id, 'unverified');
  const material = routerMaterial(f.ledger, f.projectId, 8192);
  const evidence = material.text.match(/## 当前话题的主人要求与答复依据[\s\S]*?(?=\n\n## |$)/)?.[0] ?? '';
  assert.match(evidence, /取消最后一项，其余等我核对/);
  assert.match(evidence, /"more_committed":true/);
  assert.ok(Buffer.byteLength(evidence) <= 2048);
  assert.ok(Buffer.byteLength(material.text) <= 8192);
});
