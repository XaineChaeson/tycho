// Guards the self-healing a provider's own refusal of a request buys
// (`error_kind: 'request_rejected'`, `agy`'s `INVALID_ARGUMENT (code 400)`), and the floor under
// it: the session the refused request was asked in is never resumed — however well it did before —
// a turn that provably did nothing is put back exactly once into a fresh one, and a turn that
// already admitted a tool call, or that is refused a second time, is left to the owner instead of
// being run twice. Without the close, the next message resumes the same `session_ref` and is
// refused the same way, for good.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import type { MessageRow } from '../service/messages.ts';
import { options, setup, until } from './session-host-fixture.ts';

const REFUSED = 'REFUSED';

const outbound = (f: ReturnType<typeof setup>['f']) => f.peek<{ text: string; final: number }>(`SELECT text, final FROM message WHERE direction = 'out'`);
const requeues = (f: ReturnType<typeof setup>['f']) => f.peek(`SELECT 1 FROM change WHERE action = 'message.requeue'`).length;

// The two notifications a turn's ending can produce, as the Host asks for them.
function watcher(spoken: { id: string; reason?: string }[]) {
  return {
    finalReply: () => {},
    unverified: (message: MessageRow, options2: { reason?: string } = {}) => {
      spoken.push({ id: message.id, ...(options2.reason === undefined ? {} : { reason: options2.reason }) });
    },
  };
}

test('a refused request closes the poisoned session and is replayed once into a fresh one', options, async (t) => {
  const { f, host, send, settled, starts } = setup(t, { FAKE_CLAUDE_REJECT_WORD: REFUSED });
  // The provider refuses the first try only: the one replay in a fresh session is what answers.
  process.env.FAKE_CLAUDE_REJECT_ONCE = join(f.dir, 'refused-once');
  await host.start(1);
  await settled(send('先来一条'));
  const poisoned = f.ledger.currentContext(f.projectId)!;
  assert.ok(poisoned.session_ref, '先来的那一条让这个会话有了引用');

  const id = send(`${REFUSED} 这一条`);
  assert.equal(await settled(id), 'processed', '换新会话的那一次重放把它答完了');
  assert.equal(requeues(f), 1, '一次性：只放回一次');
  assert.equal(f.ledger.getContext(poisoned.id)!.state, 'closed', '有毒的会话作废，不管它此前是否被确认过');
  const fresh = f.ledger.currentContext(f.projectId)!;
  assert.notEqual(fresh.id, poisoned.id, '下一条消息起的是新上下文');
  assert.ok(!starts().at(-1)!.argv!.includes('--resume'), '重放起的是全新会话，绝不续接坏会话');
});

test('a refused request after a tool call was admitted is never replayed', options, async (t) => {
  const spoken: { id: string; reason?: string }[] = [];
  const { f, host, send, settled } = setup(
    t,
    { FAKE_CLAUDE_REJECT_WORD: REFUSED, FAKE_CLAUDE_REJECT_DELAY_MS: '400' },
    { notify: watcher(spoken) },
  );
  await host.start(1);
  await settled(send('先来一条'));
  const poisoned = f.ledger.currentContext(f.projectId)!;

  const id = send(`${REFUSED} 但已经调过工具`);
  await until(() => outbound(f).some((row) => row.final === 0), '回合在跑');
  const call = host.admitTool(host.toolTokens()[0]);
  assert.ok('messageId' in call);
  call.done();

  assert.equal(await settled(id), 'unverified');
  assert.equal(requeues(f), 0, '有已收单工具调用的回合绝不重放');
  assert.match(spoken.find((entry) => entry.id === id)?.reason ?? '', /已提交过操作，不再自动重放/);
  assert.equal(f.ledger.getContext(poisoned.id)!.state, 'closed', '坏上下文照样作废，下一条消息起新会话');
});

test('a refused request that is refused again is left to the owner after the one replay', options, async (t) => {
  const spoken: { id: string; reason?: string }[] = [];
  const { f, host, send, settled } = setup(t, { FAKE_CLAUDE_REJECT_WORD: REFUSED }, { notify: watcher(spoken) });
  await host.start(1);
  await settled(send('先来一条'));

  const id = send(`${REFUSED} 一直拒绝`);
  assert.equal(await settled(id), 'unverified');
  assert.equal(requeues(f), 1, '第二次拒绝不再重放：那已经是在说请求本身有问题');
  assert.match(spoken.find((entry) => entry.id === id)?.reason ?? '', /重放过一次仍未成功，不再重放/);
});
