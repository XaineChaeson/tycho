// What became of a machine's external instance (docs/design/nodes.md §1.3): the quota's
// materials, and the two audits that record an instance kept or replaced. Split out of
// `ledger.ts` so the monolith keeps the ratchet; the SQL and shapes are unchanged.
import type { Db } from './db.ts';
import type { MachineEnds } from '../shared/labels.ts';
// Type-only, so there is no runtime import back into the ledger and no runtime cycle.
import type { InviteRow, MachineRecord } from './ledger.ts';

// What became of a quota's materials (nodes.md §1.3): how many could still let a machine in
// and until when, or when and why the last of them stopped being able to.
export function materialEnd(invite: InviteRow | undefined): MachineEnds['material'] {
  if (invite === undefined) return { live: 0, live_until: null, ended_at: null, ended_why: null };
  if (invite.live > 0) return { live: invite.live, live_until: invite.live_until, ended_at: null, ended_why: null };
  if (invite.revoked_at !== null) return { live: 0, live_until: null, ended_at: invite.revoked_at, ended_why: 'revoked' };
  if (invite.used >= invite.max_machines) return { live: 0, live_until: null, ended_at: invite.last_used_at, ended_why: 'used' };
  return { live: 0, live_until: null, ended_at: invite.last_expires_at, ended_why: invite.last_expires_at === null ? null : 'expired' };
}

export const MACHINE_EXTERNAL_RETAINED_ACTION = 'machine.external_retained';
export interface MachineRetainedFact {
  at: string;
  by: string;
}

// The registration that took an external instance's place when the same instance joined again.
// `by` is the new registration's machine id; the row it is recorded against is the old one.
export interface MachineSupersededFact {
  at: string;
  by: string;
}

export const MACHINE_EXTERNAL_SUPERSEDED_ACTION = 'machine.external_superseded';

// The one reader of both "what became of this registration's external instance" audits. Both are
// keyed by the machine's `uid` because that is what never gets reused: a row's `id` is what a page
// names, its `uid` is what a fact about that registration is bound to.
function readMachineFactAudit(
  db: Db,
  action: string,
): Map<string, { at: string; by: string }> {
  const rows = db.all<{ at: string; actor: string; detail_json: string | null }>(
    'SELECT at, actor, detail_json FROM change WHERE action = ?',
    action,
  );
  const map = new Map<string, { at: string; by: string }>();
  for (const row of rows) {
    if (!row.detail_json) continue;
    try {
      const detail = JSON.parse(row.detail_json) as { machine_uid?: unknown; at?: unknown; by?: unknown };
      if (typeof detail.machine_uid !== 'string' || map.has(detail.machine_uid)) continue;
      map.set(detail.machine_uid, {
        at: typeof detail.at === 'string' ? detail.at : row.at,
        by: typeof detail.by === 'string' ? detail.by : row.actor,
      });
    } catch {
      continue;
    }
  }
  return map;
}

// Indexed by `perf_change_by_action_at (action, at, run_id)` — zero schema change, zero table scan.
export function readRetainedMachines(db: Db): Map<string, MachineRetainedFact> {
  return readMachineFactAudit(db, MACHINE_EXTERNAL_RETAINED_ACTION);
}

export function readSupersededMachines(db: Db): Map<string, MachineSupersededFact> {
  return readMachineFactAudit(db, MACHINE_EXTERNAL_SUPERSEDED_ACTION);
}

// `lostRounds`: how many of its rounds ended judged gone (roundsOn's `unread`).
export function machineEnds(
  machine: MachineRecord,
  invite: InviteRow | undefined,
  lostRounds: number,
  retained: MachineRetainedFact | null = null,
  superseded: MachineSupersededFact | null = null,
): MachineEnds {
  return {
    material: materialEnd(invite),
    drain_at: machine.drainAt ?? null,
    evidence_at: machine.evidenceAt ?? null,
    left_at: machine.leftAt ?? null,
    left_reason: machine.leftReason ?? null,
    destroyed_at: machine.destroyedAt ?? null,
    destroyed_by: machine.destroyedBy ?? null,
    retained_at: retained?.at ?? null,
    retained_by: retained?.by ?? null,
    superseded_at: superseded?.at ?? null,
    superseded_by_id: superseded?.by ?? null,
    lost_rounds: lostRounds,
  };
}
