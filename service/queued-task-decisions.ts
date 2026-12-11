import { sameConfig } from '../runner/snapshot.ts';
import { TASK_SELECT, writeChange, type Db } from './db.ts';
import type { TaskRow, Ctx } from './ledger.ts';

export function queuedTaskDecisions(db: Db, write: <T>(fn: () => T) => T, canDispatch: () => boolean,
  projectStopped: (projectId: string | null) => string | null, holdTask: (id: string, reason: string, ctx: Ctx) => void) {
  return {
    noteQueuedReason(task: TaskRow, reason: string): void {
      if (task.reason === reason) return;
      write(() => {
        const current = db.get<TaskRow>(`${TASK_SELECT} WHERE task.id = ?`, task.id);
        if (current?.state !== 'queued' || !sameConfig(current, task) || !canDispatch()
          || !db.mayWriteProject(current.project_id) || projectStopped(current.project_id)) return;
        db.run('UPDATE task SET reason = ? WHERE id = ?', reason, task.id);
        writeChange(db, 'task.queue_blocked', { actor: 'dispatcher' }, { taskId: task.id }, { reason });
      });
    },

    holdQueuedTask(task: TaskRow, reason: string, ctx: Ctx): boolean {
      return write(() => {
        const current = db.get<TaskRow>(`${TASK_SELECT} WHERE task.id = ?`, task.id);
        if (!current || current.state !== 'queued' || !sameConfig(current, task)
          || !canDispatch() || !db.mayWriteProject(current.project_id) || projectStopped(current.project_id)) return false;
        holdTask(task.id, reason, ctx);
        return true;
      });
    },
  };
}
