import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { NodeCodeCheck } from '../shared/node-protocol.ts';
import type { RunBox } from './runbox.ts';

// Every v60 launch carries the task kind before its worker can receive credentials.
export function reviewRound(box: RunBox): boolean {
  let text: string;
  try {
    text = readFileSync(join(box.runDir, 'snapshot', 'task-kind.json'), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    // A previously staged v59 run already has its immutable fetch instructions.
    try {
      const old = JSON.parse(readFileSync(join(box.runDir, 'snapshot', 'access.json'), 'utf8'));
      return old.permission === 'read' || old.mode === 'read-only' || old.read_only === true;
    } catch (legacyError) {
      if ((legacyError as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw legacyError;
    }
  }
  const kind: unknown = JSON.parse(text);
  if (!kind || typeof kind !== 'object' || !('review' in kind) || typeof kind.review !== 'boolean') {
    throw new Error('Invalid task-kind.json');
  }
  return kind.review;
}

// Per-run scratch space for source preparation and transient askpass files.
export const scratchOf = (box: RunBox): string => join(box.procDir, 'scratch');

// Older watches may still have a diagnostic record on disk.
export function readCodeCheck(box: RunBox): NodeCodeCheck | null {
  let text: string;
  try {
    text = readFileSync(join(box.procDir, 'code-check'), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    return { result: 'unverifiable', why: `核对记录读不出来：${(error as Error).message}` };
  }
  try {
    const check = JSON.parse(text) as NodeCodeCheck;
    if (['no-code', 'same', 'changed', 'unverifiable'].includes(check.result)) return check;
  } catch {
    // Said below.
  }
  return { result: 'unverifiable', why: '核对记录的内容不对' };
}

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
