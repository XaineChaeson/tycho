import type { RecoveryIntent } from '../shared/executor-updates.ts';
import type { Db } from './db.ts';

export function repairStore(db: Db) {
  return {
    pending(taskId: string): RecoveryIntent | undefined {
      const row = db.get<{ recovery_json: string; revision: number; recovery_consumed_epoch: number | null }>(
        "SELECT recovery_json,revision,recovery_consumed_epoch FROM task WHERE id=? AND state='held' AND recovery_json IS NOT NULL",taskId);
      if (!row) return;
      const intent: RecoveryIntent = JSON.parse(row.recovery_json);
      if (intent.task_id === taskId && intent.expected_revision === row.revision && intent.auto_recover_on_recheck === true
        && intent.blocked_layer === 'executor_env_error' && Number.isSafeInteger(intent.blocked_epoch)
        && intent.blocked_epoch > (row.recovery_consumed_epoch ?? -1)) return intent;
    },
  };
}
