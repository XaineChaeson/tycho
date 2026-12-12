// A busy router must not hide a stranded lead. Repair must neither replay a taken
// input nor settle a live turn, even when the repair transaction itself is lost.
import './guard.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Ledger } from '../service/ledger.ts';
import { fixture, USER } from './helpers.ts';
import { stage, until } from './stage.ts';

function send(db: Ledger, projectId: string, leadId: string | null, text: string) {
  return db.receiveMessage({ channel: 'console', externalId: text, actor: 'console', projectId, leadId, text }).id;
}

function strand(db: Ledger, projectId: string, leadId: string | null, label: string) {
  const take = () => db.takeNextTurn(projectId, undefined, leadId)?.message.id;
  const id = send(db, projectId, leadId, label);
  assert.equal(take(), id);
  const next = send(db, projectId, leadId, label + '下一条');
  assert.equal(take(), undefined);
  return { projectId, leadId, id, next, take };
}

for (let mask = 0; mask < 8; mask++) {
  test(`repair respects router and two leads, busy mask ${mask}`, t => {
    const { ledger: db, projectId, peek } = fixture(t);
    db.setWhitelist({ console: ['console'] }, USER);
    const other = db.createProject({ name: '乙', loginMode: 'all' }, USER);
    const rows = [projectId, other].flatMap((project, index) => {
      const leads = ['值班', '开发'].map(name => db.createLead(project, { name, charter: name }, USER).id);
      return [null, ...leads].map((lead, bit) => ({
        ...strand(db, project, lead, `${index}-${bit}`),
        busy: Boolean(mask & (1 << bit)) !== Boolean(index),
      }));
    });
    const busy = (pid: string, lead: string | null) =>
      rows.some(row => row.busy && row.projectId === pid && row.leadId === lead);
    assert.deepEqual(db.markProcessingUnverified(busy), rows.filter(row => !row.busy).map(row => row.id));
    assert.deepEqual(db.markProcessingUnverified(busy), []);
    for (const { id, next, take, busy } of rows) {
      assert.equal(db.getMessage(id).state, busy ? 'processing' : 'unverified');
      if (busy) {
        assert.equal(take(), undefined);
        db.finishMessage(id, 'processed');
      } else {
        assert.throws(() => db.finishMessage(id, 'processed'), /不能收尾/);
        assert.throws(() => db.requeueMessage(id, '迟到的重试'), /不能放回队列/);
      }
      assert.equal(take(), next);
      db.finishMessage(next, 'processed');
      assert.equal(take(), undefined);
    }
    assert.deepEqual(db.markProcessingUnverified(), []);
    for (const action of ['message.take', 'message.finish']) {
      assert.equal(peek('SELECT 1 FROM change WHERE action = ?', action).length, rows.length * 2);
    }
  });
}

test('degraded recovery retries the failed settlement while the same project router stays live', async t => {
  const { start, say, greet, turnsSeen, project } = stage(t);
  let reject = false;
  let failures = 0;
  const service = await start({ ledgerHooks: {
    beforeCommit(actions) {
      if (reject && actions.includes('message.finish')) {
        failures++;
        throw Object.assign(new Error('disk I/O error'), { errcode: 10 });
      }
    },
  } });
  const { ledger: db, session } = service;
  await greet(service);
  const router = say(service, '长回合');
  await until(() => turnsSeen().includes('长回合'), '总控已接手');
  const pid = project(service);
  const lead = db.createLead(pid, { name: '值班', charter: '核对' }, USER);
  const { id, next } = strand(db, pid, lead.id, '分管中断');
  reject = true;
  assert.throws(() => db.finishMessage(id, 'processed'), /降级/);
  await until(() => failures >= 2 || !db.dispatchConditions().degraded, '恢复尝试');
  assert.ok(failures >= 2);
  assert.equal(db.dispatchConditions().degraded, true);
  assert.equal(db.getMessage(id).state, 'processing');
  assert.equal(db.getMessage(next).state, 'received');
  reject = false;
  await until(() => db.getMessage(next).state === 'processed', '分管下一条完成');
  assert.equal(db.getMessage(id).state, 'unverified');
  assert.equal(db.getMessage(router).state, 'processing');
  assert.equal(session.status().turn, router);
  assert.deepEqual(turnsSeen().filter(text => text.startsWith('分管中断')), ['分管中断下一条']);
  assert.ok(session.interrupt(pid, null));
});

for (const when of ['before', 'after'] as const) {
  test(`restart after crash ${when} repair commit preserves the settled member of a merged turn`, async t => {
    const { start, startThroughCrash, wreck, project, crashAt, turnsSeen } = stage(t);
    const first = await start();
    const db = first.ledger;
    const pid = project(first);
    const { id: leadId } = db.createLead(pid, { name: '接管', charter: '核对' }, USER);
    const [head, tail] = ['已完成', '待核实'].map(text =>
      db.receiveMessage({ channel: 'internal', externalId: text, actor: 'test', projectId: pid, leadId, text }).id);
    const turn = db.takeNextTurn(pid, undefined, leadId)!;
    assert.equal(turn.message.id, head);
    assert.equal(turn.attached[0]!.id, tail);
    db.finishMessage(head!, 'processed');
    const next = send(db, pid, leadId, '重启后继续');
    await wreck(first);
    const crashed = crashAt('message.finish', when);
    if (when === 'before') await assert.rejects(start(), /降级/);
    else await startThroughCrash();
    await crashed;
    await wreck();
    const live = await start();
    await until(() => live.ledger.getMessage(next).state === 'processed', '接管完成');
    assert.equal(live.ledger.getMessage(head!).state, 'processed');
    assert.equal(live.ledger.getMessage(tail!).state, 'unverified');
    assert.deepEqual(live.ledger.markProcessingUnverified(), []);
    assert.deepEqual(turnsSeen().filter(text => ['已完成', '待核实', '重启后继续'].includes(text)), ['重启后继续']);
  });
}
