// Polls can deliver a new start while a previous cleanup is still checking processes.
// Sequence operations on one task's files while status, stop, and other tasks remain independent.
import type { NodeCommand } from '../shared/node-protocol.ts';
import { boxOf, taskDirRelative } from './runbox.ts';

export function serializeTaskStorage(dataDir: string, execute: (command: NodeCommand) => Promise<unknown>) {
  const pending = new Map<string, Promise<unknown>>();
  return async (command: NodeCommand): Promise<unknown> => {
    let key: string;
    switch (command.kind) {
      case 'prepare':
      case 'prepare_capture':
      case 'start':
        key = boxOf(dataDir, command.run_dir).taskId;
        break;
      case 'prune_task_cache':
      case 'drop_task_code':
        key = taskDirRelative(command.task_dir).slice('tasks/'.length);
        break;
      default:
        return execute(command);
    }
    const previous = pending.get(key);
    const next = previous ? previous.then(() => execute(command), () => execute(command)) : execute(command);
    pending.set(key, next);
    try { return await next; }
    finally { if (pending.get(key) === next) pending.delete(key); }
  };
}
