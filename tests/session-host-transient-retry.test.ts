// Guards the automatic retry of a lead turn that lost the network (docs/design/phase1-design.md
// §5.1) against: replaying a turn that really did commit something, leaving the half-written
// draft of the failed attempt in the conversation, retrying without an end, and answering an
// external project's ask as unconfirmed before the retries were even spent.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { test } from 'node:test';
import type { MessageRow } from '../service/messages.ts';
import { options, setup, until } from './session-host-fixture.ts';

const FLAKE = 'FLAKE';

// The two notifications a turn's ending can produce, as the Host asks for them.
function watcher(spoken: { id: string; reason?: string }[]) {
  return {
    finalReply: () => {},
    unverified: (message: MessageRow, options2: { reason?: string } = {}) => {
      spoken.push({ id: message.id, ...(options2.reason === undefined ? {} : { reason: options2.reason }) });
    },
  };
}

const outbound = (f: ReturnType<typeof setup>['f']) => f.peek<{ text: string; final: number }>(`SELECT text, final FROM message WHERE direction = 'out'`);
const requeues = (f: ReturnType<typeof setup>['f']) => f.peek(`SELECT 1 FROM change WHERE action = 'message.requeue'`).length;

test('a turn that lost the network with nothing committed is tried again, and its half-written draft goes with it', options, async (t) => {
  const context = setup(t, { FAKE_CLAUDE_NETWORK_WORD: FLAKE }, { transientRetryDelaysMs: [900, 900, 900] });
  const { f, host, send, settled } = context;
  // The link is broken for the first try only: the retry is what answers.
  process.env.FAKE_CLAUDE_NETWORK_ONCE = join(f.dir, 'network-flaked');
  await host.start(1);
  await settled(send('先来一条'));

  const id = send(`${FLAKE} 这一条`);
  await until(() => outbound(f).some((row) => row.final === 0), '中间稿');
  // The failed attempt's draft is dropped in the same transaction that puts the message back, so
  // the conversation never shows a half-sentence as if it were an answer — and the message waits
  // out its backoff before the next try reads it.
  await until(() => requeues(f) >= 1, '这一条回到队列');
  assert.equal(f.ledger.getMessage(id).state, 'received');
  assert.deepEqual(outbound(f).filter((row) => row.final === 0), [], '残稿在重试之前就清掉了');

  assert.equal(await settled(id), 'processed');
  assert.equal(host.status().error, null);
  assert.match(outbound(f)[0]!.text, /回复：/, '重试的那一轮才是回复');
});

test('a turn that lost the network after committing something is left to the owner, never replayed', options, async (t) => {
  const spoken: { id: string; reason?: string }[] = [];
  const { f, host, settled } = setup(t, { FAKE_CLAUDE_NETWORK_WORD: FLAKE }, { notify: watcher(spoken) });
  await host.start(1);
  await settled((() => {
    const row = f.ledger.receiveMessage({ channel: 'console', externalId: randomUUID(), actor: 'user', text: '先来一条', projectId: f.projectId });
    host.kick(row.id);
    return row.id;
  })());

  const row = f.ledger.receiveMessage({ channel: 'console', externalId: randomUUID(), actor: 'user', text: `${FLAKE} 这一条`, projectId: f.projectId });
  // What the turn committed before it lost the link: replaying the message would do it twice.
  f.ledger.createTask({ projectId: f.projectId, title: '已经建好的任务', goal: '目标' }, { actor: 'router', messageId: row.id });
  host.kick(row.id);

  assert.equal(await settled(row.id), 'unverified');
  assert.equal(requeues(f), 0, '有副作用的回合绝不自动重放');
  assert.deepEqual(spoken.filter((entry) => entry.id === row.id).map((entry) => entry.reason), [undefined], '不是重试耗尽，只是未完成');
});

test('a turn that keeps losing the network is left to the owner after the ladder, with the reason said', options, async (t) => {
  const spoken: { id: string; reason?: string }[] = [];
  const { f, host, send, settled } = setup(t, { FAKE_CLAUDE_NETWORK_WORD: FLAKE }, { notify: watcher(spoken) });
  await host.start(1);
  await settled(send('先来一条'));

  const id = send(`${FLAKE} 一直断`);
  assert.equal(await settled(id), 'unverified');
  assert.equal(requeues(f), 3, '阶梯只有三级');
  const said = spoken.filter((entry) => entry.id === id);
  assert.equal(said.length, 1);
  assert.match(said[0]!.reason ?? '', /已自动重试 3 次仍未恢复/);
});

test('an interrupted turn is not retried: the owner asked for it to stop', options, async (t) => {
  const { f, host, send, settled } = setup(t);
  await host.start(1);
  await settled(send('先来一条'));
  const id = send('长回合');
  await until(() => outbound(f).some((row) => row.final === 0), '中间稿');
  host.interrupt();
  assert.equal(await settled(id), 'unverified');
  assert.equal(requeues(f), 0);
});
