// A replacement native context must carry the current chat's complete owner exchanges and old
// task commitments, without repeating a pending request or leaking across scopes or origins.
import './guard.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { routerMaterial } from '../service/router-material.ts';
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
