import type { NodeCommand, NodeFacts, NodeReleaseReport } from '../shared/node-protocol.ts';
import { SETTINGS } from './settings.ts';
import { InputError } from './errors.ts';

export function awaitingRelease(host: string | undefined, poll: { facts: NodeFacts; at: number; boundedOutput: boolean } | undefined, report: NodeReleaseReport | undefined, now: number, refused: boolean): boolean {
  const facts = poll?.facts;
  if (!host || facts?.auto_update === false) return false;
  if (refused) return true;
  const version = facts?.tycho_version ?? report?.version;
  if (!version || host === version) return false;
  const retry = facts?.release_retry;
  if (poll?.boundedOutput && facts?.auto_update === true && facts.tycho_version && retry?.target === host
      && (retry.reason === 'missing' || retry.reason === 'download') && Number.isSafeInteger(retry.remaining_ms)
      && retry.remaining_ms > 0 && retry.remaining_ms <= SETTINGS['node.releaseCheckMs'].max
      && now >= poll.at && now - poll.at < retry.remaining_ms) return false;
  return facts?.auto_update === true || report?.upgrade?.target === host;
}

export function startsWork(kind: NodeCommand['kind']): boolean {
  return kind === 'prepare_capture' || kind === 'prepare' || kind === 'start' || kind === 'lead_turn_start'
    || kind === 'apply_executor_update' || kind === 'executor_assist';
}

// What a client reports about the version it runs (docs/design/nodes.md §1.4). Frozen shape
// (shared/node-protocol.ts): a report out of it is a machine and a host that disagree about
// the shape, which is said as a refusal rather than kept as a page's fact.
export function asReleaseReport(value: unknown, maxChars: number): NodeReleaseReport {
  const held = value as Partial<NodeReleaseReport> | undefined;
  const line = (text: unknown, what: string): string => {
    if (typeof text !== 'string' || text.trim() === '' || text.length > maxChars || /[\u0000-\u001f\u007f]/.test(text)) {
      throw new InputError(`机器报的${what}读不出来`);
    }
    return text;
  };
  const version = line(held?.version, '版本');
  const up = held?.upgrade;
  if (up === null || up === undefined) return { version, upgrade: null };
  if (typeof up !== 'object') throw new InputError('机器报的换版状态读不出来');
  const state = (up as { state?: unknown }).state;
  if (state !== 'waiting' && state !== 'failed') throw new InputError('机器报的换版状态不是 waiting 或 failed');
  const { target, detail } = up as { target?: unknown; detail?: unknown };
  return { version, upgrade: { state, target: line(target, '目标版本'), detail: line(detail, '换版说明') } };
}
