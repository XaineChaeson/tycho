import { type Db, nowIso } from './db.ts';
import { ulid } from './ids.ts';
import type { Ledger, Ctx } from './ledger.ts';
import type { Nodes } from './nodes.ts';

export interface StopTarget {
  turnId: string;
  machineId: string;
  machineUid: string;
  expiresAt: number;
}

// Host-local service state, independent of the lifetime of a message or project.
const PREFIX = 'lead_stop.';
export function leadStopStore(db: Db, write: <T>(fn: () => T) => T) {
  return {
    list(): StopTarget[] {
      return db.all<{ key: string; value_json: string }>(
        'SELECT key, value_json FROM setting WHERE key GLOB ?', PREFIX + '*',
      ).map(row => ({ ...JSON.parse(row.value_json), turnId: row.key.slice(PREFIX.length) }));
    },
    put({ turnId, machineId, machineUid, expiresAt }: StopTarget): void {
      write(() => db.run(
        'INSERT INTO setting (id, created_at, key, value_json) VALUES (?, ?, ?, ?) ON CONFLICT(key) DO NOTHING',
        ulid(), nowIso(), PREFIX + turnId, JSON.stringify({ machineId, machineUid, expiresAt }),
      ));
    },
    remove(turnId: string): void {
      write(() => db.run('DELETE FROM setting WHERE key = ?', PREFIX + turnId));
    },
  };
}

export function recordInterrupts(
  ledger: Ledger, projects: readonly { turn: string | null; project_id: string; lead_id?: string | null }[],
  projectId: string | undefined, leadId: string | null | undefined, actor: Ctx['actor'],
  recordStop?: (projectId: string, leadId: string | null) => void,
): boolean {
  const turns = projects.filter((each) =>
    each.turn !== null
    && (projectId === undefined || each.project_id === projectId)
    && (leadId === undefined || (each.lead_id ?? null) === leadId),
  );
  if (!turns.length) return false;
  ledger.transaction(() => {
    for (const scope of turns) {
      ledger.noteInterrupt(scope.turn!, { actor });
      recordStop?.(scope.project_id, scope.lead_id ?? null);
    }
  });
  return true;
}

export type StopDelivery = 'unconfirmed' | 'unverified_reply' | 'accepted';
export const STOP_REQUEST_MS = 2_000;

export function createStopDelivery(
  ledger: Ledger, nodes: Nodes, now: () => number, log: (line: string) => void,
  retryMs: number, timeout: () => number,
) {
  type Entry = { target: StopTarget; retryAt: number; expiry: NodeJS.Timeout };
  const pending = new Map<string, Map<string, Entry>>();

  function sameMachine({ machineId, machineUid }: Pick<StopTarget, 'machineId' | 'machineUid'>) {
    const machine = ledger.getMachine(machineId);
    return machine?.uid === machineUid && !machine.leftAt;
  }

  function forget({ machineId, turnId }: StopTarget) {
    const turns = pending.get(machineId);
    const entry = turns?.get(turnId);
    if (turns && entry) {
      clearTimeout(entry.expiry);
      turns.delete(turnId);
      if (!turns.size) pending.delete(machineId);
    }
    try {
      ledger.leadStops.remove(turnId);
    } catch {
      log(`lead_turn turn_id=${turnId} phase=stop_cleanup_failed`);
    }
  }

  // Only the original destination survives settlement. No turn callbacks or grants.
  function defer({ turnId, machineId, machineUid, expiresAt }: StopTarget) {
    const target = { turnId, machineId, machineUid, expiresAt };
    const left = expiresAt - now();
    if (!(left > 0)) return forget(target);
    const turns = pending.get(machineId) ?? new Map<string, Entry>();
    if (turns.has(turnId)) return;
    const expiry = setTimeout(() => forget(target), left);
    expiry.unref();
    turns.set(turnId, { target, retryAt: 0, expiry });
    pending.set(machineId, turns);
  }

  for (const target of ledger.leadStops.list()) defer(target);

  async function requestStop(target: StopTarget, budget: number): Promise<StopDelivery> {
    const { machineId, turnId, expiresAt } = target;
    const valid = () => now() < expiresAt && sameMachine(target);
    try {
      if (!valid() || !nodes.connected(machineId)) return 'unconfirmed';
      const reply = await nodes.send(machineId, { kind: 'lead_turn_stop', turn_id: turnId },
        Math.max(1, Math.min(budget, expiresAt - now())), valid) as { stopped?: unknown; state?: unknown } | null;
      if (!sameMachine(target) || !(reply?.state === 'running' && reply.stopped === false
        || reply?.stopped === true && (reply.state === 'failed' || reply.state === 'completed' || reply.state === 'interrupted'))) {
        return 'unverified_reply';
      }
      forget(target);
      return 'accepted';
    } catch {
      log(`lead_turn turn_id=${turnId} phase=stop_unconfirmed`);
      return 'unconfirmed';
    }
  }

  function onNodePoll(machineId: string) {
    const turns = pending.get(machineId);
    if (!turns) return;
    for (const entry of turns.values()) {
      const { target } = entry;
      if (now() >= target.expiresAt) {
        forget(target);
        continue;
      }
      if (now() < entry.retryAt) continue;
      entry.retryAt = Infinity;
      void requestStop(target, timeout()).then(() => { entry.retryAt = now() + retryMs; });
    }
  }

  return { sameMachine, requestStop, defer, forget, onNodePoll };
}
