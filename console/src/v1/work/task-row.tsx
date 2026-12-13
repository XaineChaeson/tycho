import { useQueryClient } from '@tanstack/react-query';
import { Check, ChevronDown, ChevronRight, Pin, Play, Square } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { messageOf, post } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { invalidateDomains } from '@/lib/query-bus';
import type { Task } from '@/lib/types';
import { cn } from '@/lib/utils';
import { V1Button, V1ConfirmDialog, V1StatusGlyph } from '../primitives';
import { taskControls, taskElapsed } from '../task-presentation';
import { WorkInlineStream } from './inline-stream';
import { ChildToggle, useTaskHierarchy } from './task-hierarchy';
import { deriveTaskMicroProjection, type CockpitTone } from './thread-lifecycle';
import { useWorkCopy } from './work-copy';
import './task-row.css';

type QuickActionKind = 'interrupt' | 'resume' | 'accept' | 'archive';

const MICRO_TONE_CLASS: Record<CockpitTone, string> = {
  running: 'text-[var(--state-running)]',
  waiting: 'text-[var(--state-waiting)]',
  failed: 'text-[var(--state-failed)]',
  success: 'text-[var(--fg-tertiary)]',
  review: 'text-[var(--state-review)]',
  ended: 'text-[var(--fg-tertiary)]',
};

export function useTaskRows(
  hierarchy: ReturnType<typeof useTaskHierarchy>,
  nowMs: number,
  selectedTaskId: string | null,
  selectTask: (id: string) => void,
  projectId?: string,
) {
  const { t } = useI18n();
  const copy = useWorkCopy();
  const client = useQueryClient();
  const dispatch = projectId === undefined;
  const [expandedIds, setExpandedIds] = useState<Set<string>>(() => new Set());
  const [confirmAction, setConfirmAction] = useState<{ task: Task; action: QuickActionKind } | null>(null);
  const [actionBusy, setActionBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  function toggleExpand(taskId: string): void {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(taskId)) next.delete(taskId);
      else next.add(taskId);
      return next;
    });
  }

  function confirm(task: Task, action: QuickActionKind) {
    setActionError(null);
    setConfirmAction({ task, action });
  }

  async function runQuickAction(): Promise<void> {
    if (!confirmAction || actionBusy) return;
    setActionBusy(true);
    setActionError(null);
    try {
      const archive = confirmAction.action === 'archive';
      await post(`/api/tasks/${encodeURIComponent(confirmAction.task.id)}/${archive ? 'thread' : confirmAction.action}`, archive ? { archived: true } : {});
      await invalidateDomains(client, ['tasks', 'overview', 'approvals', 'projects'], {
        taskId: confirmAction.task.id,
        projectId: projectId ?? confirmAction.task.project_id ?? undefined,
      });
      setConfirmAction(null);
    } catch (err) {
      setActionError(messageOf(err));
    } finally {
      setActionBusy(false);
    }
  }

  const confirmCopy = (() => {
    if (!confirmAction) return null;
    const title = confirmAction.task.title;
    if (confirmAction.action === 'archive') return {
      title: t('v1.work.archiveThread'), description: title, confirmLabel: t('v1.work.archiveThread'), destructive: false,
    };
    if (confirmAction.action === 'interrupt') {
      return {
        title: t('v1.dispatch.confirmInterruptTitle'),
        description: t('v1.dispatch.confirmInterruptDesc', { title }),
        confirmLabel: t('v1.dispatch.confirmInterruptBtn'),
        destructive: true,
      };
    }
    if (confirmAction.action === 'resume') {
      return {
        title: t('v1.dispatch.confirmResumeTitle'),
        description: t('v1.dispatch.confirmResumeDesc', { title }),
        confirmLabel: t('v1.dispatch.confirmResumeBtn'),
        destructive: false,
      };
    }
    return {
      title: t('v1.dispatch.confirmAcceptTitle'),
      description: t('v1.dispatch.confirmAcceptDesc', { title }),
      confirmLabel: t('v1.dispatch.confirmAcceptBtn'),
      destructive: false,
    };
  })();

  const dialog = confirmCopy ? (
    <V1ConfirmDialog
      open
      title={confirmCopy.title}
      description={confirmCopy.description}
      confirmLabel={confirmCopy.confirmLabel}
      destructive={confirmCopy.destructive}
      busy={actionBusy}
      error={actionError}
      onConfirm={runQuickAction}
      onClose={() => { if (!actionBusy) setConfirmAction(null); }}
    />
  ) : null;

  function renderRow(task: Task, badges: ReactNode, metadata: ReactNode, menu?: ReactNode, quick = true) {
    const selected = selectedTaskId === task.id;
    const expanded = expandedIds.has(task.id);
    const roundCount = task.run_spans?.length ?? (task.latest_run ? 1 : 0);
    const micro = deriveTaskMicroProjection(task, copy);
    const label = micro.owner ? `${micro.stage} · ${micro.owner}` : micro.stage;
    const { isRunning, canResume, canAccept } = taskControls(task);
    const Icon = expanded ? ChevronDown : ChevronRight;
    const indent = 12 * Math.min(6, hierarchy.depths.get(task.id) ?? 0);
    return (
      <>
        <div
          style={{ paddingInlineStart: dispatch ? `calc(var(--table-cell-px) + ${indent}px)` : 16 + indent }}
          data-slot={dispatch ? 'v1-dispatch-row' : 'v1-work-row'}
          data-selected={selected ? 'true' : undefined}
          className={cn(
            'task-list-row group/row flex items-center py-1.5 text-[13px] transition-[background-color] duration-[75ms]',
            dispatch ? 'min-h-[var(--table-row-h)] gap-3 px-[var(--table-cell-px)]' : 'min-h-[40px] gap-2.5 px-4',
            selected ? 'bg-[var(--bg-active)]' : 'hover:bg-[var(--bg-hover)]',
          )}
        >
          <button
            type="button"
            aria-expanded={expanded}
            aria-label={expanded ? t('v1.dispatch.collapseStreamAria') : t('v1.dispatch.expandStreamAria')}
            onClick={() => toggleExpand(task.id)}
            className="-ml-1 inline-flex size-5 flex-none cursor-pointer items-center justify-center rounded-[var(--radius-v1-xs)] text-[var(--fg-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--fg-primary)]"
          >
            <Icon className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
          </button>

          <ChildToggle task={task} hierarchy={hierarchy} />
          <V1StatusGlyph state={task.summary?.dot ?? task.state} />

          <button
            type="button"
            data-task-open={task.id}
            onClick={() => selectTask(task.id)}
            aria-current={selected ? 'true' : undefined}
            className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-left"
          >
            <span className="min-w-0 truncate font-medium text-[var(--fg-primary)]" title={task.title}>
              {task.title}
            </span>
            {roundCount > 0 ? (
              <span className="flex-none font-mono text-[10.5px] text-[var(--fg-tertiary)] tabular-nums">
                {t('v1.dispatch.roundBadge', { count: roundCount })}
              </span>
            ) : null}
            {task.thread_pinned ? (
              <span
                title={t('v1.dispatch.pinnedBadge')}
                className="inline-flex flex-none items-center text-[var(--fg-tertiary)]"
              >
                <Pin className="size-3" strokeWidth={1.65} aria-hidden="true" />
              </span>
            ) : null}

            {badges}
          </button>
          {metadata}
          <div
            data-slot="v1-micro-projection"
            className={cn('flex flex-none items-center justify-end gap-2', dispatch ? 'w-40 text-[11.5px]' : 'max-w-[196px] text-[11px]')}
          >
            <span className={cn('truncate', MICRO_TONE_CLASS[micro.tone])} title={label}>{label}</span>
            <span className="w-14 flex-none text-right font-mono whitespace-nowrap text-[var(--fg-secondary)] tabular-nums">
              {taskElapsed(task, nowMs)}
            </span>
          </div>
          {menu}
          {quick ? (
            <div className={cn(
              'row-action flex flex-none items-center opacity-0 transition-opacity duration-[75ms] group-hover/row:opacity-100 group-focus-within/row:opacity-100 [@media(hover:none)]:opacity-100',
              dispatch && 'w-14 justify-end',
            )}>
              {isRunning ? (
                <V1Button size="xs" variant="danger" onClick={() => confirm(task, 'interrupt')}>
                  <Square className="size-2.5" aria-hidden="true" />
                  <span>{t('v1.dispatch.actionInterrupt')}</span>
                </V1Button>
              ) : canResume ? (
                <V1Button size="xs" variant="secondary" onClick={() => confirm(task, 'resume')}>
                  <Play className="size-2.5" aria-hidden="true" />
                  <span>{t('v1.dispatch.actionResume')}</span>
                </V1Button>
              ) : canAccept ? (
                <V1Button size="xs" variant="primary" onClick={() => confirm(task, 'accept')}>
                  <Check className="size-2.5" aria-hidden="true" />
                  <span>{t('v1.dispatch.actionAccept')}</span>
                </V1Button>
              ) : null}
            </div>
          ) : null}
        </div>
        {expanded ? <WorkInlineStream task={task} dispatch={dispatch} /> : null}
      </>
    );
  }

  return { renderRow, expandedIds, confirm, dialog };
}
