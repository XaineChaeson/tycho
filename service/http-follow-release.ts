// A confirmation advances the existing automatic check. It cannot select a package or a command.
import { randomUUID } from 'node:crypto';
import type { HttpOptions } from './http.ts';
import { HttpError } from './http-response.ts';
import { NodeAway, NodeCommandTimeout } from './node-delivery.ts';
import type { MachineRecord } from './ledger.ts';

interface Review {
  uid: string;
  version: string;
  target: string;
  nonce: string;
  ticket: string;
  expires: number;
  used: boolean;
}

export function createFollowRelease(options: HttpOptions) {
  const { ledger, nodes, settings } = options;
  const reviews = new Map<string, Review>();
  const now = options.now ?? Date.now;
  const timeout = () => settings.get('node.commandTimeoutMs');

  function snapshot(machine: MachineRecord | undefined) {
    if (!machine || machine.poolId || machine.ephemeral || machine.leftAt || machine.transport === 'ssh_bridge') return;
    const facts = nodes.followFacts?.(machine.id);
    const target = options.releases.version;
    if (!nodes.send || !facts || typeof facts.release_check !== 'string' || facts.node_id !== machine.nodeId || facts.auto_update !== true ||
      !facts.release_check || !/^[a-f0-9-]{36}$/.test(facts.release_check) || !facts.tycho_version ||
      !target || facts.tycho_version === target || !nodes.connected(machine.id)) return;
    return { uid: machine.uid, nonce: facts.release_check, version: facts.tycho_version, target };
  }

  function matches(review: Review, current: ReturnType<typeof snapshot>) {
    return current && review.uid === current.uid && review.nonce === current.nonce &&
      review.version === current.version && review.target === current.target;
  }

  function ticket(machine: MachineRecord): string | null | undefined {
    const state = snapshot(machine);
    if (!state) return;
    const old = reviews.get(machine.id);
    if (old && matches(old, state)) {
      if (old.used) return null;
      if (old.expires > now()) return old.ticket;
    }
    const review = { ...state, ticket: randomUUID(), expires: now() + timeout(), used: false };
    reviews.set(machine.id, review);
    return review.ticket;
  }

  async function request(id: string, body: Record<string, unknown>) {
    const review = reviews.get(id);
    const fresh = () => review && review.expires > now() && matches(review, snapshot(ledger.getMachine(id)));
    if (!review || review.used || body.confirm !== true || review.ticket !== body.ticket ||
      review.uid !== body.uid || review.version !== body.version || review.target !== body.target || !fresh()) {
      throw new HttpError(409, '确认已失效、已提交或节点不支持立即跟版，请刷新机器状态');
    }
    const { uid, version, target, nonce, expires } = review;
    const audit = (state: string) => ledger.noteAction('machine.release_check', { actor: 'console' }, {},
      { machine: id, uid, version, target, attempt: review.ticket, state });
    audit('requested');
    review.used = true;
    const valid = () => !!fresh() && reviews.get(id) === review;
    let result: unknown;
    try {
      result = await nodes.send!(id, { kind: 'check_release', target, nonce, expires_at: expires },
        Math.max(1, expires - now()), valid);
    } catch (error) {
      const queued = (error instanceof NodeAway || error instanceof NodeCommandTimeout) && error.phase === 'queued';
      audit(queued ? 'not_sent' : 'unverified');
      if (queued && reviews.get(id) === review) reviews.delete(id);
      throw new HttpError(409, queued ? '检查未送出，请刷新并重新确认' : '跟版结果待核实，请查看原机器的版本和回执');
    }
    const report = result as { target?: unknown; state?: unknown } | null;
    if (!report || report.target !== target || (report.state !== 'failed' && report.state !== 'waiting')) {
      audit('unverified');
      throw new HttpError(409, '节点未返回有效的换版检查结果，请核对版本');
    }
    audit(report.state);
    options.stream.publish('changed', {});
    return { state: report.state, target };
  }

  return { ticket, request };
}
