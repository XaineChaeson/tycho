import type { MachineReplacementPlan } from '../shared/machine-replacement.ts';
import type { Db } from './db.ts';

export function replacementStore(db: Db) {
  return {
    get(actorId: string, scopeHash: string, planId: string): MachineReplacementPlan | undefined {
      const row = db.get<Omit<MachineReplacementPlan,'decision'> & { decision_json: string }>(
        `SELECT plan_id,actor_id,scope_hash,decision_json,decision_hash,state_fingerprint,created_at,expires_at
         FROM machine_replacement_plan WHERE actor_id=? AND scope_hash=? AND plan_id=?`,actorId,scopeHash,planId);
      if (!row) return;
      const { decision_json, ...rest } = row;
      return { ...rest, decision: JSON.parse(decision_json) };
    },
  };
}
