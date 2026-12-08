import { useQuery } from '@tanstack/react-query';
import { ChevronRight } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router';
import { splitTaskFileScope } from '@shared/task-file-scope.ts';
import { Markdown } from '@/components/markdown';
import { api, messageOf } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import type { Run, RunSnapshot, Task } from '@/lib/types';
import { humanizeDisplayPath } from './primitives';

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
    queryFn: () => api<{ snapshot: RunSnapshot; prompt_preview?: string }>(url),
    staleTime: Infinity,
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

export function TaskBrief({ task, run, round }: { task: Task; run: Run | null; round: number }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [frozenOpen, setFrozenOpen] = useState(false);
  const { scope, files } = splitTaskFileScope(task.scope);
  const projectId = task.project_id ?? undefined;
  const definition = [
    { label: t('tsk.brief.goal'), value: task.goal },
    { label: t('tsk.brief.scope'), value: scope },
    { label: t('task.acceptance'), value: task.acceptance },
  ];

  return <section data-slot="task-brief" className="min-w-0 flex-none text-xs">
    <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}
      className="flex min-h-7 w-full cursor-pointer items-center gap-1.5 rounded-sm text-left font-medium">
      <ChevronRight aria-hidden="true" className={open ? 'size-3.5 rotate-90' : 'size-3.5'} />
      {t('tsk.brief.title')}
    </button>
    {open && <div className="grid min-w-0 gap-3 border-s border-[var(--border-subtle)] ps-3 pt-2 wrap-anywhere">
      <h3 className="font-semibold">{t('tsk.brief.current', { revision: task.revision ?? '—' })}</h3>
      <dl className="grid min-w-0 gap-2">
        {definition.map(({ label, value }) => <div key={label}>
          <dt className="text-[var(--fg-secondary)]">{label}</dt>
          <dd>{value ? <Markdown text={briefText(value)} projectId={projectId} /> : t('common.none')}</dd>
        </div>)}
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
      {run && <div className="min-w-0">
        <button type="button" aria-expanded={frozenOpen} onClick={() => setFrozenOpen(!frozenOpen)}
          className="flex min-h-7 cursor-pointer items-center gap-1.5 text-left font-semibold">
          <ChevronRight aria-hidden="true" className={frozenOpen ? 'size-3.5 shrink-0 rotate-90' : 'size-3.5 shrink-0'} />
          {t('tsk.brief.frozen', { round, revision: run.task_revision ?? '—' })}
        </button>
        {frozenOpen && <FrozenRun key={run.id} runId={run.id} projectId={projectId} />}
      </div>}
    </div>}
  </section>;
}
