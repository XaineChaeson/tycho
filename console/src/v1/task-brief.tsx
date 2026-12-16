import { useQuery } from '@tanstack/react-query';
import { ChevronRight } from 'lucide-react';
import { useMemo, useState } from 'react';
import { Link } from 'react-router';
import { splitTaskFileScope } from '@shared/task-file-scope.ts';
import { Markdown } from '@/components/markdown';
import { api, messageOf } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import type { Run, RunSnapshot, Task, TaskInput } from '@/lib/types';
import { humanizeDisplayPath } from './primitives';
import { QueuedInputCard } from './task-inputs';
import { TaskInputEntry } from './work/task-input-renderer';
import { useWorkCopy } from './work/work-copy';

// Preserve Markdown destinations while shortening opaque identifiers in the visible definition.
function briefText(value: string): string {
  return value.replace(/(\]\([^\s)]*\))|\b[0-9A-HJKMNP-TV-Z]{26}\b/g,
    (text, destination: string | undefined) => destination ? text : humanizeDisplayPath(text));
}

function FrozenRun({ runId, projectId }: { runId: string; projectId?: string }) {
  const { t } = useI18n();
  const [materialsOpen, setMaterialsOpen] = useState(false);
  const url = `/api/runs/${encodeURIComponent(runId)}/snapshot`;
  const query = useQuery({
    queryKey: ['run-snapshot', runId],
    queryFn: ({ signal }) => api<{ snapshot: RunSnapshot; prompt_preview?: string }>(url, { signal }),
    gcTime: 0,
    retry: false,
  });

  if (query.isPending) return <p role="status">{t('common.loading')}</p>;
  if (query.isError) return <p role="alert">
    {messageOf(query.error)} <button type="button" onClick={() => void query.refetch()}>{t('common.retry')}</button>
  </p>;

  const { brief, inputs, history, ...configuration } = query.data.snapshot;
  return <div className="grid min-w-0 gap-2">
    {query.data.prompt_preview && <div>
      <h4>{t('tsk.brief.prompt')}</h4>
      <p className="whitespace-pre-wrap">{query.data.prompt_preview}</p>
    </div>}
    <div>
      <h4 className="font-mono">brief.md</h4>
      {brief ? <Markdown text={briefText(brief)} projectId={projectId} /> : <p>{t('tsk.brief.missing')}</p>}
    </div>
    <div>
      <h4>{t('tsk.brief.context')}</h4>
      <pre className="max-w-full whitespace-pre-wrap wrap-anywhere">{humanizeDisplayPath(JSON.stringify({ inputs, history }, null, 2))}</pre>
    </div>
    <details onToggle={event => setMaterialsOpen(event.currentTarget.open)}>
      <summary className="cursor-pointer">{t('tsk.brief.materials')}</summary>
      {materialsOpen && <pre className="max-w-full whitespace-pre-wrap wrap-anywhere">{humanizeDisplayPath(JSON.stringify(configuration, null, 2))}</pre>}
    </details>
    <a className="underline" href={url} download="snapshot.json">{t('tsk.brief.download')}</a>
  </div>;
}

export function TaskBrief({
  task,
  run,
  runs = [],
  inputs = [],
  round,
  hideQueued = false,
  showQueuedModel = false,
}: {
  task: Task;
  run: Run | null;
  runs?: readonly Run[];
  inputs?: readonly TaskInput[];
  round: number;
  hideQueued?: boolean;
  showQueuedModel?: boolean;
}) {
  const { t } = useI18n();
  const copy = useWorkCopy();
  const [open, setOpen] = useState(false);
  const [frozenOpen, setFrozenOpen] = useState(false);
  const { scope, files } = splitTaskFileScope(task.scope);
  const projectId = task.project_id ?? undefined;
  const definition = [
    { label: t('tsk.brief.goal'), value: task.goal },
    { label: t('tsk.brief.scope'), value: scope },
    { label: t('task.acceptance'), value: task.acceptance },
  ];

  // Partition inputs so queued instructions and inputs bound to the viewed round appear directly
  // under `派发 Brief 与本轮输入`, while earlier rounds & void inputs stay cleanly tucked away.
  const { primaryInputs, earlierInputs } = useMemo(() => {
    const primary: TaskInput[] = [];
    const earlier: TaskInput[] = [];
    for (const input of inputs) {
      if (input.state === 'queued') {
        if (!hideQueued) primary.push(input);
      } else if (input.state === 'void') {
        earlier.push(input);
      } else if (!run || input.run_id === run.id) {
        primary.push(input);
      } else {
        earlier.push(input);
      }
    }
    if (run?.instruction) {
      const originals = new Map(primary.map(item => [item.id, item]));
      const frozen = run.instruction.inputs.map(({ id, text }) => ({
        id, text, run_id: run.id, state: originals.get(id)?.state ?? 'attached', created_at: originals.get(id)?.created_at ?? '',
      }));
      return { primaryInputs: [...frozen, ...primary.filter(item => item.state === 'queued')], earlierInputs: earlier };
    }
    return { primaryInputs: primary, earlierInputs: earlier };
  }, [hideQueued, inputs, run]);

  return (
    <section data-slot="task-brief" className="grid min-w-0 flex-none gap-2 text-xs">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="flex min-h-7 w-full cursor-pointer items-center gap-1.5 rounded-sm text-left font-medium text-[var(--fg-primary)] transition-[color] duration-[75ms] hover:text-[var(--accent)]"
      >
        <ChevronRight aria-hidden="true" className={open ? 'size-3.5 shrink-0 rotate-90 transition-transform duration-150' : 'size-3.5 shrink-0 transition-transform duration-150'} />
        <span className="truncate">{t('tsk.brief.title')}</span>
      </button>

      {open ? (
        <div className="grid min-w-0 gap-3 border-s border-[var(--border-subtle)] ps-3 pt-1 wrap-anywhere">
          <h3 className="font-semibold">{t('tsk.brief.current', { revision: task.revision ?? '—' })}</h3>
          <dl className="grid min-w-0 gap-2">
            {definition.map(({ label, value }) => (
              <div key={label}>
                <dt className="text-[var(--fg-secondary)]">{label}</dt>
                <dd>{value ? <Markdown text={briefText(value)} projectId={projectId} /> : t('common.none')}</dd>
              </div>
            ))}
            <div>
              <dt className="text-[var(--fg-secondary)]">{t('tsk.brief.files')}</dt>
              <dd>{files.length ? <ul>{files.map((file, index) => <li key={index}>
                {projectId ? <Link className="underline" to={`/agents/${encodeURIComponent(projectId)}/files?file=${encodeURIComponent(file.id)}`}>
                  {humanizeDisplayPath(file.name)}
                </Link> : humanizeDisplayPath(file.name)}
              </li>)}</ul> : t('common.none')}</dd>
            </div>
            <div>
              <dt className="text-[var(--fg-secondary)]">{t('tsk.source.selectedLabel')}</dt>
              <dd>{task.source_label ? humanizeDisplayPath(task.source_label) : t('tsk.source.noneConfigured')}</dd>
            </div>
          </dl>
          {run ? (
            <div className="min-w-0">
              <button
                type="button"
                aria-expanded={frozenOpen}
                onClick={() => setFrozenOpen(!frozenOpen)}
                className="flex min-h-7 cursor-pointer items-center gap-1.5 text-left font-semibold"
              >
                <ChevronRight aria-hidden="true" className={frozenOpen ? 'size-3.5 shrink-0 rotate-90' : 'size-3.5 shrink-0'} />
                {t('tsk.brief.frozen', { round, revision: run.task_revision ?? '—' })}
              </button>
              {frozenOpen ? <FrozenRun key={run.id} runId={run.id} projectId={projectId} /> : null}
            </div>
          ) : null}
        </div>
      ) : null}

      {/* Queued and round-bound inputs belong directly to `派发 Brief 与本轮输入`, never under `派发设置`. */}
      {primaryInputs.length > 0 || earlierInputs.length > 0 ? (
        <div data-slot="task-brief-inputs" className="grid min-w-0 gap-2">
          {primaryInputs.map((input) => (
            input.state === 'queued'
              ? <QueuedInputCard key={input.id} input={input} taskId={task.id} projectId={projectId} showModel={showQueuedModel} />
              : <TaskInputEntry key={input.id} input={input} runs={runs} projectId={projectId} />
          ))}
          {earlierInputs.length > 0 ? (
            <details className="v1-disclosure min-w-0">
              <summary className="inline-flex min-h-6 cursor-pointer items-center gap-1 text-[11px] text-[var(--fg-tertiary)] hover:text-[var(--fg-primary)]">
                <ChevronRight className="v1-disclosure-chevron size-3 flex-none" aria-hidden="true" />
                <span>{copy('input.earlierRounds', { count: earlierInputs.length })}</span>
              </summary>
              <div className="mt-1.5 grid min-w-0 gap-2">
                {earlierInputs.map((input) => (
                  <TaskInputEntry key={input.id} input={input} runs={runs} projectId={projectId} />
                ))}
              </div>
            </details>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
