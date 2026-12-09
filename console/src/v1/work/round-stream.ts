// Pure SSOT derivation for Wave 2G Multi-Round Execution Stream boundaries:
// Classifies each round's trigger (`initial`, `followup`, `approval_reply`, `review_rework`),
// binds round-scoped inputs & review verdicts, builds sanitized 2-line previews (reusing
// `task-input-parser` so zero raw JSON or literal `\n` leaks), and isolates queued handoff inputs.
import type { Run, Task, TaskInput, TaskPage } from '@/lib/types';
import { formatElapsedCompact, humanizeDisplayPath, isBareUlid } from '../primitives';
import { normalizeEscapedProse, parseTaskInput } from './task-input-parser';

export type RoundTriggerKind = 'initial' | 'followup' | 'approval_reply' | 'review_rework';
export type RoundStatusKind = 'running' | 'done' | 'failed' | 'interrupted' | 'waiting';

export interface RoundTurnModel {
  run: Run;
  round: number;
  triggerKind: RoundTriggerKind;
  status: RoundStatusKind;
  executorLabel: string | null;
  machineLabel: string | null;
  timestamp: string;
  elapsed: string | null;
  boundInputs: TaskInput[];
  initialGoal: string | null;
  initialAcceptance: string | null;
  reviewNote: string | null;
  instructionPreview: string | null;
  hasExpandableInstruction: boolean;
  receiptSummary: string | null;
  receiptPreview: string | null;
  isErrorReceipt: boolean;
}

function classifyStatus(run: Run): RoundStatusKind {
  if (run.state === 'running' || run.state === 'launching' || run.state === 'stopping') return 'running';
  if (run.state === 'unknown') return 'waiting';
  if (run.receipt?.status === 'waiting') return 'waiting';
  if (run.receipt?.status === 'done' || run.exit_kind === 'completed') return 'done';
  if (run.exit_kind === 'interrupted') return 'interrupted';
  return 'failed';
}

function stripMarkdownToPreview(raw: string): string {
  const normalized = normalizeEscapedProse(raw);
  const plain = normalized
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^>\s?/gm, '')
    .replace(/[*_~]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return humanizeDisplayPath(plain);
}

function previewFromInput(input: TaskInput): string {
  const parsed = parseTaskInput(input.text);
  if (parsed.kind === 'approval_qa') {
    return parsed.items
      .map((item) => {
        const q = stripMarkdownToPreview(item.question);
        const a = stripMarkdownToPreview(item.answer);
        return a ? `${q} → ${a}` : q;
      })
      .filter(Boolean)
      .join(' · ');
  }
  return stripMarkdownToPreview(parsed.text);
}

function cleanMachineLabel(run: Run): string | null {
  const raw = (run.host || run.machine_id || '').trim();
  if (!raw || isBareUlid(raw)) return null;
  return humanizeDisplayPath(raw);
}

function cleanExecutorLabel(run: Run): string | null {
  const raw = (run.executor || '').trim();
  if (!raw || isBareUlid(raw)) return null;
  return raw;
}

export function queuedInputsOf(inputs: readonly TaskInput[]): TaskInput[] {
  return inputs
    .filter((item) => item.state === 'queued')
    .sort((a, b) => a.created_at.localeCompare(b.created_at));
}

export function deriveRoundTurnModels(
  task: Task | undefined,
  runs: readonly Run[],
  inputs: readonly TaskInput[],
  detail: TaskPage | undefined,
  nowMs = Date.now(),
): RoundTurnModel[] {
  const reviews = detail?.review?.reviews ?? [];

  // Map each rejected independent review to the worker round it judged (mirrors `deriveRoundLoop`).
  const rejectedReviewByRunId = new Map<string, { title: string; summary: string | null }>();
  for (const rev of reviews) {
    if (rev.verdict?.result !== 'reject') continue;
    let targetRun = rev.verdict.run_id ? runs.find((run) => run.id === rev.verdict?.run_id) : undefined;
    if (!targetRun && rev.verdict.at) {
      const verdictMs = Date.parse(rev.verdict.at);
      if (Number.isFinite(verdictMs)) {
        for (let i = runs.length - 1; i >= 0; i -= 1) {
          const candidate = runs[i]!;
          const startMs = Date.parse(candidate.started_at ?? candidate.created_at);
          if (Number.isFinite(startMs) && startMs <= verdictMs) {
            targetRun = candidate;
            break;
          }
        }
      }
    }
    if (targetRun) {
      rejectedReviewByRunId.set(targetRun.id, {
        title: rev.title,
        summary: rev.verdict.summary?.trim() ? humanizeDisplayPath(normalizeEscapedProse(rev.verdict.summary.trim())) : null,
      });
    }
  }

  return runs.map((run, index) => {
    const prevRun = index > 0 ? runs[index - 1] : undefined;
    const boundInputs = inputs
      .filter((item) => item.state !== 'queued' && item.state !== 'void' && item.run_id === run.id)
      .sort((a, b) => a.created_at.localeCompare(b.created_at));

    const hasQaInput = boundInputs.some((item) => parseTaskInput(item.text).kind === 'approval_qa');
    const prevRejectedReview = prevRun ? rejectedReviewByRunId.get(prevRun.id) ?? null : null;

    let triggerKind: RoundTriggerKind;
    if (index === 0) {
      triggerKind = 'initial';
    } else if (hasQaInput) {
      triggerKind = 'approval_reply';
    } else if (prevRejectedReview) {
      triggerKind = 'review_rework';
    } else if (prevRun?.receipt?.status === 'waiting') {
      triggerKind = 'approval_reply';
    } else {
      triggerKind = 'followup';
    }

    const initialGoal = index === 0 && task?.goal?.trim() ? normalizeEscapedProse(task.goal.trim()) : null;
    const initialAcceptance = index === 0 && task?.acceptance?.trim() ? normalizeEscapedProse(task.acceptance.trim()) : null;
    const reviewNote = triggerKind === 'review_rework' && prevRejectedReview
      ? (prevRejectedReview.summary ?? humanizeDisplayPath(prevRejectedReview.title))
      : null;

    const previewParts: string[] = [];
    if (boundInputs.length > 0) {
      for (const item of boundInputs) {
        const snippet = previewFromInput(item);
        if (snippet) previewParts.push(snippet);
      }
    } else if (initialGoal) {
      const snippet = stripMarkdownToPreview(initialGoal);
      if (snippet) previewParts.push(snippet);
    } else if (reviewNote) {
      const snippet = stripMarkdownToPreview(reviewNote);
      if (snippet) previewParts.push(snippet);
    }

    const instructionPreview = previewParts.length > 0 ? previewParts.join(' · ') : null;
    const hasExpandableInstruction = Boolean(
      boundInputs.length > 0 || initialGoal || reviewNote,
    );

    const rawElapsed = run.state === 'ended' && !run.ended_at
      ? null
      : formatElapsedCompact(run.started_at ?? run.created_at, run.ended_at, nowMs);
    const elapsed = rawElapsed && rawElapsed !== '—' ? rawElapsed : null;

    const rawReceipt = run.receipt?.summary?.trim()
      || run.error?.reason?.trim()
      || run.error?.message?.trim()
      || null;
    const isErrorReceipt = !run.receipt?.summary?.trim() && Boolean(run.error?.reason || run.error?.message);
    const receiptSummary = rawReceipt ? normalizeEscapedProse(rawReceipt) : null;
    const receiptPreview = receiptSummary ? stripMarkdownToPreview(receiptSummary) : null;

    return {
      run,
      round: index + 1,
      triggerKind,
      status: classifyStatus(run),
      executorLabel: cleanExecutorLabel(run),
      machineLabel: cleanMachineLabel(run),
      timestamp: run.started_at ?? run.created_at,
      elapsed,
      boundInputs,
      initialGoal,
      initialAcceptance,
      reviewNote,
      instructionPreview,
      hasExpandableInstruction,
      receiptSummary,
      receiptPreview,
      isErrorReceipt,
    };
  });
}
