// A completed process may have requested a timer or an answer. A rejected receipt cannot override its exit.
import type { Run, TaskRunSpan } from '@/lib/types';

export type RoundStatusKind = 'running' | 'done' | 'failed' | 'interrupted' | 'waiting';

export function roundStatus(run: Run | TaskRunSpan): RoundStatusKind {
  if (run.state === 'running' || run.state === 'launching' || run.state === 'stopping') return 'running';
  if (run.state === 'unknown') return 'waiting';
  if (run.exit_kind === 'interrupted') return 'interrupted';
  if (run.exit_kind && run.exit_kind !== 'completed') return 'failed';
  const status = 'receipt' in run ? run.receipt?.status : run.receipt_status;
  if (status === 'waiting') return 'waiting';
  if (status === 'failed') return 'failed';
  return status === 'done' || run.exit_kind === 'completed' ? 'done' : 'failed';
}
