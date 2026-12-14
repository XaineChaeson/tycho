import { useQueryClient } from '@tanstack/react-query';
import { Pencil, Trash2 } from 'lucide-react';
import { useState, useEffect } from 'react';
import { TIERS } from '@shared/tiers.ts';
import { IndependentReviewFields } from '@/components/independent-review-fields';
import { Note, Problem, Time } from '@/components/bits';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/input';
import { Option, Select } from '@/components/ui/select';
import { api, del, messageOf, put } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { useMounted } from '@/hooks/use-mounted';
import { taskQuery } from '@/lib/queries';
import type { TaskInput, TaskPage as TaskPageData } from '@/lib/types';
import { formatWorkerModel } from './chat/chat-choice';
import { TaskInputBody } from './work/task-input-renderer';
import { MessageOriginBadge } from './desktop-device/origin-hint.tsx';

export function QueuedInputCard({
  taskId,
  input,
  projectId,
  showModel = false,
}: {
  taskId: string;
  input: TaskInput;
  projectId?: string;
  showModel?: boolean;
}) {
  const { t } = useI18n();
  const client = useQueryClient();
  const mounted = useMounted();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(input.text);
  const [busy, setBusy] = useState<'save' | 'delete' | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!editing) setDraft(input.text);
  }, [input.text, editing]);

  async function saveEdit(): Promise<void> {
    const trimmed = draft.trim();
    if (!trimmed || busy) return;
    setBusy('save');
    setError(null);
    try {
      await api(`/api/tasks/${encodeURIComponent(taskId)}/inputs/${encodeURIComponent(input.id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: trimmed }),
      });
      await client.invalidateQueries({ queryKey: taskQuery(taskId).queryKey });
      if (mounted()) setEditing(false);
    } catch (caught) {
      if (mounted()) setError(messageOf(caught));
    } finally {
      if (mounted()) setBusy(null);
    }
  }

  async function withdraw(): Promise<void> {
    if (busy) return;
    setBusy('delete');
    setError(null);
    try {
      await del(`/api/tasks/${encodeURIComponent(taskId)}/inputs/${encodeURIComponent(input.id)}`);
      await client.invalidateQueries({ queryKey: taskQuery(taskId).queryKey });
    } catch (caught) {
      if (mounted()) setError(messageOf(caught));
    } finally {
      if (mounted()) setBusy(null);
    }
  }

  return (
    <div data-slot="task-input-queued" className="grid min-w-0 gap-2 rounded-[var(--radius-v1-sm)] border border-[var(--border-strong)] bg-[var(--surface-primary)] px-3 py-2.5 text-xs">
      {editing ? (
        <div className="grid gap-2">
          <Textarea
            rows={3}
            aria-label={t('tsk.queued.editAria')}
            value={draft}
            disabled={busy !== null}
            onChange={(event) => setDraft(event.target.value)}
          />
          <div className="flex flex-wrap items-center justify-end gap-1.5">
            <Button
              size="sm"
              variant="ghost"
              disabled={busy !== null}
              onClick={() => {
                setEditing(false);
                setDraft(input.text);
                setError(null);
              }}
            >
              {t('common.cancel')}
            </Button>
            <Button
              size="sm"
              variant="primary"
              disabled={busy !== null || !draft.trim()}
              onClick={() => void saveEdit()}
            >
              {busy === 'save' ? t('common.saving') : t('common.save')}
            </Button>
          </div>
        </div>
      ) : (
        <TaskInputBody text={input.text} projectId={projectId} />
      )}
      {error ? <Problem role="alert" className="text-xs">{error}</Problem> : null}
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <Note className="text-2xs"><Time at={input.created_at} suffix={` · ${t('tsk.input.queued')}`} /></Note>
          {(input.worker_model != null || showModel) ? (() => {
            const modelLabel = formatWorkerModel(input.worker_model, t('router.choice.default'));
            return (
              <span
                data-slot="queued-input-model"
                aria-label={t('chat.queuedInputModelAria', { model: modelLabel })}
                title={t('chat.queuedInputModelAria', { model: modelLabel })}
                className="inline-flex max-w-full items-center rounded border border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-1.5 py-0.5 text-xs leading-4 text-[var(--fg-secondary)]"
              >
                <span className="truncate">{modelLabel}</span>
              </span>
            );
          })() : null}
          <MessageOriginBadge origin={input.sender_origin} />
        </div>
        {!editing ? (
          <div className="flex flex-wrap items-center gap-1">
            <Button size="sm" variant="ghost" className="h-7 px-2 text-xs" disabled={busy !== null} onClick={() => setEditing(true)}>
              <Pencil className="size-3" aria-hidden="true" />
              {t('tsk.queued.editBtn')}
            </Button>
            <Button size="sm" variant="ghost" className="h-7 px-2 text-xs" disabled={busy !== null} onClick={() => void withdraw()}>
              <Trash2 className="size-3" aria-hidden="true" />
              {busy === 'delete' ? t('tsk.queued.withdrawing') : t('tsk.queued.withdrawBtn')}
            </Button>

          </div>
        ) : null}
      </div>
    </div>
  );
}

export function DispatchForm({ task, systemTask }: { task: TaskPageData['task']; systemTask: boolean }) {
  const { t } = useI18n();
  const client = useQueryClient();
  const mounted = useMounted();
  const original = {
    tier: task.tier ?? 'standard',
    review: Boolean(task.independent_review),
    focus: task.review_focus ?? '',
    owner: Boolean(task.owner_accept_required),
  };
  const [draft, setDraft] = useState<typeof original | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const shown = draft ?? original;
  const edit = (patch: Partial<typeof original>) => setDraft({ ...shown, ...patch });
  const reviewMoved = shown.review !== original.review || shown.focus.trim() !== original.focus || shown.owner !== original.owner;
  const moved = reviewMoved || shown.tier !== original.tier;
  async function save() {
    if (saving || !moved) return;
    setSaving(true);
    setError(null);
    try {
      await put(`/api/tasks/${encodeURIComponent(task.id)}/dispatch`, {
        expected_revision: task.revision,
        ...(task.state === 'ready' && reviewMoved ? { requeue: true } : {}),
        ...(shown.tier !== original.tier ? { tier: shown.tier } : {}),
        ...(shown.review !== original.review ? { independent_review: shown.review } : {}),
        ...(shown.focus.trim() !== original.focus ? { review_focus: shown.focus.trim() || null } : {}),
        ...(shown.owner !== original.owner ? { owner_accept_required: shown.owner } : {}),
      });
      await client.invalidateQueries({ queryKey: taskQuery(task.id).queryKey });
      if (mounted()) setDraft(null);
    } catch (err) {
      if (mounted()) setError(messageOf(err));
    } finally {
      if (mounted()) setSaving(false);
    }
  }
  return (
    <section aria-label={t('tsk.dispatch.title')} className="grid gap-3 pt-1 pb-2">
      <label className="grid gap-1.5 text-sm">
        {t('tsk.dispatch.tier')}
        <Select wrapperClassName="flex" value={shown.tier} disabled={saving} onChange={(event) => edit({ tier: event.target.value })}>
          {TIERS.map((tier) => <Option key={tier.id} value={tier.id}>{tier.label}</Option>)}
        </Select>
      </label>
      {!systemTask && task.project_id != null ? (
        <IndependentReviewFields {...shown} disabled={saving || task.state === 'running' || task.state === 'stopping'}
          onReview={(review) => edit({ review })} onFocus={(focus) => edit({ focus })} onOwner={(owner) => edit({ owner })} />
      ) : null}
      <div className="flex items-center gap-2">
        <Button size="sm" disabled={saving || !moved} onClick={() => void save()}>{reviewMoved && task.state === 'ready' ? t('tsk.reviewPolicy.requeue') : t('common.save')}</Button>
        {draft ? <Button size="sm" variant="ghost" disabled={saving} onClick={() => { setDraft(null); setError(null); }}>{t('common.cancel')}</Button> : null}
      </div>
      {error ? <Problem role="alert">{error}</Problem> : null}
    </section>
  );
}
