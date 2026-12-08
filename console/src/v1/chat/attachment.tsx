import { FileText } from 'lucide-react';
import { lazy, Suspense, useRef, useState } from 'react';
import { Link } from 'react-router';
import { projectFileRawUrl } from '@/lib/api';
import { canInlinePreview } from '@/lib/file-preview';
import { useI18n } from '@/lib/i18n';
import type { ProjectFileSummary } from '@/lib/types';
import { FilePlaceholder } from '@/components/artifact-preview';

const Preview = lazy(async () => ({ default: (await import('@/components/file-preview')).ProjectFilePreview }));

export function ChatAttachment({ projectId, file, draft }: {
  projectId: string; file: ProjectFileSummary; draft?: boolean;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const locate = <Link className="text-xs text-[var(--fg-secondary)] underline" to={`/agents/${encodeURIComponent(projectId)}/files?file=${encodeURIComponent(file.id)}`}>{t('v1.chat.artifactOpenFiles')}</Link>;
  if (file.unavailable) return <FilePlaceholder name={file.name} />;
  if (!canInlinePreview(file)) return (
    <span className="inline-flex min-w-0 flex-col gap-0.5 px-2 py-1 text-xs">
      <span className="truncate" title={file.name}>{file.name}</span>
      <span className="text-[var(--fg-secondary)]">{t('w3a.chat.unsupportedPreview')}</span>
      {!draft && locate}
    </span>
  );
  return <>
    <button type="button" ref={button} aria-label={t('proj.files.previewNamed', { name: file.name })}
      onClick={() => setOpen(true)}
      className="inline-flex max-w-full min-w-0 items-center gap-1.5 rounded-[var(--radius-v1-sm)] px-2 py-1 text-left text-xs font-medium text-[var(--fg-primary)] hover:bg-[var(--bg-hover)]">
      {file.is_image && draft
        ? <img src={projectFileRawUrl(projectId, file.id)} alt="" width={32} height={32} className="size-8 rounded object-cover" />
        : <FileText className="size-3.5 shrink-0 text-[var(--fg-secondary)]" aria-hidden="true" />}
      <span className="truncate" title={file.name}>{file.name}</span>
    </button>
    {open && <Suspense fallback={<span role="status">{t('common.loading')}</span>}>
      <Preview projectId={projectId} file={file} footer={draft ? undefined : locate}
        onOpenChange={setOpen} onCloseAutoFocus={event => { event.preventDefault(); button.current?.focus(); }} />
    </Suspense>}
  </>;
}
