import type { NodeCommand, NodeFacts, NodeReleaseHeld, NodeReleaseReport } from '../shared/node-protocol.ts';
import type { Delivery } from './node-delivery.ts';
import { SETTINGS } from './settings.ts';
import { InputError } from './errors.ts';

type Held = { report: NodeReleaseHeld; legacy: 'pending' | 'connected' | null };

export function recordReleasePoll(releases: Map<string, Held>, id: string, facts: NodeFacts, sameClient: boolean, at: string, limit: number) {
  const old = releases.get(id);
  if (facts?.tycho_version !== undefined) {
    const report = asReleaseReport({ version: facts.tycho_version }, limit);
    const previous = old?.report;
    const keep = previous?.version === report.version && previous.upgrade && facts.auto_update !== false;
    releases.set(id, { report: keep ? previous : { ...report, at }, legacy: null });
  } else if (old?.legacy === 'pending' || (old?.legacy === 'connected' && sameClient)) {
    old.legacy = 'connected';
  } else {
    releases.delete(id);
  }
}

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

const observations = new Set<NodeCommand['kind']>(['state', 'list', 'read_output', 'read_capture', 'read_result',
  'read_file', 'artifacts', 'browse_dirs', 'probe', 'lead_turn_status', 'lead_turn_output']);

export function yieldToReport(head: NodeCommand, id: string, pending: Iterable<Delivery>): boolean {
  if (!observations.has(head.kind)) return false;
  for (const prior of pending) {
    if (prior.machineId === id && prior.received && observations.has(prior.command.kind)) return true;
  }
  return false;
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
  const sample = up.sample;
  const valid = sample && typeof sample.at === 'string' && Number.isFinite(Date.parse(sample.at)) &&
    [sample.workers, sample.unknown, sample.unowned, sample.leads, sample.rescan, sample.commands, sample.sign_ins]
      .every(value => Number.isSafeInteger(value) && value >= 0);
  return { version, upgrade: { state, target: line(target, '目标版本'), detail: line(detail, '换版说明'),
    ...(valid && { sample: {
      at: new Date(sample.at).toISOString(), workers: sample.workers, unknown: sample.unknown, unowned: sample.unowned,
      leads: sample.leads, rescan: sample.rescan, commands: sample.commands, sign_ins: sample.sign_ins,
      ...(Array.isArray(sample.command_kinds) && { command_kinds: sample.command_kinds.slice(0, 16)
        .filter(k => typeof k === 'string' && /^[a-z_]{1,40}$/.test(k)) }),
      ...((sample.worker_gate === 'evidence' || sample.worker_gate === 'receipt' || sample.worker_gate === 'local')
        && { worker_gate: sample.worker_gate }),
    } }),
  } };
}
