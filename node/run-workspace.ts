import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { RunBox } from './runbox.ts';

// Every v60 launch carries the task kind before its worker can receive credentials.
export function reviewRound(box: RunBox): boolean {
  let text: string;
  try {
    text = readFileSync(join(box.runDir, 'snapshot', 'task-kind.json'), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return false;
  }
  const kind: unknown = JSON.parse(text);
  if (!kind || typeof kind !== 'object' || !('review' in kind) || typeof kind.review !== 'boolean') {
    throw new Error('Invalid task-kind.json');
  }
  return kind.review;
}

// Per-run scratch space for source preparation and transient askpass files.
export const scratchOf = (box: RunBox): string => join(box.procDir, 'scratch');

// Remove the isolated checkout and transient files when this round ends.
export function dropOwn(box: RunBox): void {
  for (const dir of [join(box.runDir, 'repo'), scratchOf(box)]) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // A file the system still holds stays: it is never read again.
    }
  }
}
