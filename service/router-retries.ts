// Host and machine turns share the same evidence and retry budgets. Quota transfers
// additionally record each input's spent attempt across Host restarts and rebatching.
import type { Ledger } from './ledger.ts';
import type { MessageRow } from './messages.ts';

// A lead turn that lost the network before doing anything is tried again, but each try waits
// longer and a message gets only as many tries as there are rungs here. A provider outage lasts
// minutes, not seconds, so hammering it is worse than waiting it out; and past the last rung the
// turn is left to the owner, as every unfinished request already is.
export const TRANSIENT_RETRY_MS = [3_000, 10_000, 25_000] as const;
export const TRANSIENT_RETRY_REASON = '上游服务网络临时中断，已自动重试';
// A provider that refused the request itself (`agy`'s `INVALID_ARGUMENT (code 400)`, reported as
// `error_kind: 'request_rejected'`) has left the session it was asked in unusable: resuming its
// `session_ref` asks the same refused question again. The context goes every time, and a turn that
// provably did nothing is put back once, into the fresh session the next start opens. A second
// refusal there is evidence about the request rather than the session, so nothing is replayed past
// that and the owner is told instead.
export const REQUEST_REJECTED_CLOSED = '上游拒绝了这次请求，会话已作废';
export const REQUEST_REJECTED_REASON = '上游拒绝了这次请求，已作废旧会话并换新会话重试一次';
export const REQUEST_REJECTED_ADMITTED = '上游拒绝了这次请求，会话已作废；这一轮已提交过操作，不再自动重放，请主人处理';
export const REQUEST_REJECTED_EXHAUSTED = '上游拒绝了这次请求，会话已作废；已自动重放过一次仍未成功，不再重放';

export type RouterRetryKind = 'transient' | 'rejected' | 'quota';

type RetryLedger = Pick<Ledger, 'quotaRetryUsed' | 'listChanges' | 'transaction' | 'clearUnfinalizedReply' | 'requeueMessage' | 'getMessage'>;

export function createRouterRetries(args: {
  ledger: RetryLedger;
  publish: (event: 'message' | 'changed', data: unknown) => void;
  log: (line: string) => void;
  // The ladder in force, read at each use: a test may shorten it, and a shorter ladder is a
  // smaller number of tries.
  delays: () => readonly number[];
}) {
  // How many automatic tries a message has already had, by the turn's first message id. In memory
  // and per message: a Host that restarts also starts the evidence over, and a message the owner
  // deals with in the console must not be tried again on the strength of a count nobody can see any
  // more. The count is the message's, across failure kinds — a message that has already spent tries on
  // a lost link has fewer left, never more. Cleared when the turn settles either way.
  const attempts = new Map<string, number>();

  // Whether a failed turn left nothing behind that another try would do twice. The `change` rows
  // hanging on a message are exactly "what was committed because of it" (messages.ts `lifecycle`),
  // so a reply of its own is not an operation. Anything else — a Task created, an approval opened,
  // a group card sent — is a real side effect, and the turn goes to `unverified` for the owner
  // instead (docs/design/phase1-design.md §5.1: not redelivered).
  function committedNothing(messageIds: readonly string[]): boolean {
    for (const id of messageIds) {
      for (const change of args.ledger.listChanges({ messageId: id })) {
        if (change.action !== 'message.reply') return false;
      }
    }
    return true;
  }

  return {
    // A turn whose only failure was the provider, and which provably did nothing, is put back in
    // its place and tried again — after a backoff for a link that broke, immediately and once for a
    // request the provider refused. Returns true when it was: the caller must then not settle the
    // turn.
    plan(request: {
      headId: string;
      messageIds: readonly string[];
      admitted: number;
      kind: RouterRetryKind;
      // The failing session goes before the message does, whether or not it was ever confirmed.
      closeContext(): void;
      // Starts the wait before the next try, on whatever clock the caller keeps a pending retry on.
      retry(delayMs: number): void;
    }): boolean {
      if (request.admitted > 0 || !committedNothing(request.messageIds)) return false;
      if (request.kind === 'quota' && request.messageIds.some(id => args.ledger.quotaRetryUsed(id))) return false;
      const delays = request.kind === 'transient' ? args.delays() : [0];
      const tried = attempts.get(request.headId) ?? 0;
      if (tried >= delays.length) return false;
      attempts.set(request.headId, tried + 1);
      const delay = delays[tried]!;
      request.closeContext();
      const reason = request.kind === 'transient'
        ? `${TRANSIENT_RETRY_REASON} ${tried + 1} 次`
        : request.kind === 'quota' ? '负责人额度用完，保留原消息等待接续一次' : REQUEST_REJECTED_REASON;
      args.ledger.transaction(() => {
        for (const id of request.messageIds) {
          args.ledger.clearUnfinalizedReply(id);
          args.ledger.requeueMessage(id, reason, request.kind === 'quota' ? 'quota' : undefined);
        }
      });
      for (const id of request.messageIds) args.publish('message', args.ledger.getMessage(id));
      args.publish('changed', {});
      if (request.kind === 'transient') {
        args.log(`消息 ${request.headId} 因瞬态网络中断没有任何已提交的操作，第 ${tried + 1} 次自动重试将在 ${delay} 毫秒后开始`);
      } else if (request.kind === 'rejected') {
        args.log(`消息 ${request.headId} 被上游拒绝且没有任何已提交的操作：已作废旧会话并放回队列，换新会话重试一次`);
      } else {
        args.log(`消息 ${request.headId}：${reason}`);
      }
      request.retry(delay);
      return true;
    },

    // The attempts of a turn that is over, either way: its first message and everything taken with
    // it. Only counting a turn's tries while that turn is in flight is what keeps this bounded.
    forget(turn: { message: MessageRow; attached: readonly MessageRow[] }): void {
      attempts.delete(turn.message.id);
      for (const each of turn.attached) attempts.delete(each.id);
    },

    // How many tries a message has already had, for the one sentence the owner is told when the
    // ladder is used up.
    tried(headId: string): number {
      return attempts.get(headId) ?? 0;
    },
  };
}
