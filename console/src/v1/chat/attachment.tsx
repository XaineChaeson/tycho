import { useFileDeskUrl } from '@/hooks/use-file-desk-url';
import { fileTitle, imageThumbnail } from '@/lib/file-reference';
import { FileText } from 'lucide-react';
import { useAttachmentPreview } from '@/components/attachment-preview-group';
import { Link } from 'react-router';
import { projectFileRawUrl } from '@/lib/api';
import { canInlinePreview } from '@/lib/file-preview';
import { useI18n } from '@/lib/i18n';
import type { ProjectFileSummary } from '@/lib/types';
import { ConversationImage, FilePlaceholder } from '@/components/artifact-preview';

export function ChatAttachment({ projectId, file, draft, imageClass }: {
  projectId: string; file: ProjectFileSummary; draft?: boolean; imageClass?: string;
}) {
  const { t } = useI18n();
  const open = useAttachmentPreview(projectId, file.id);
  const fileDesk = useFileDeskUrl(projectId);
  const locate = <Link className="text-xs text-[var(--fg-secondary)] underline" to={fileDesk({ file: file.id })}>{t('v1.chat.artifactOpenFiles')}</Link>;
  const title = fileTitle(file);
  if (file.unavailable) return <FilePlaceholder name={file.name} />;
  if (!canInlinePreview(file)) return (
    <span className="inline-flex min-w-0 flex-col gap-0.5 px-2 py-1 text-xs">
      <span className="truncate" title={file.name}>{title}</span>
      <span className="text-[var(--fg-secondary)]">{t('w3a.chat.unsupportedPreview')}</span>
      {!draft && locate}
    </span>
  );
  if (imageClass) return <ConversationImage src={projectFileRawUrl(projectId, file.id)} alt={title} caption={title}
    ariaLabel={title} projectFile imageClass={imageClass} onPreview={open} />;
  return (
    <button type="button" aria-label={t('proj.files.previewNamed', { name: file.name })}
      onClick={event => open?.(event.currentTarget)}
      className="inline-flex max-w-full min-w-0 items-center gap-1.5 rounded-[var(--radius-v1-sm)] px-2 py-1 text-left text-xs font-medium text-[var(--fg-primary)] hover:bg-[var(--bg-hover)]">
      {imageThumbnail(file) && draft
        ? <img src={projectFileRawUrl(projectId, file.id)} alt="" width={32} height={32} className="size-8 rounded object-cover" />
        : <FileText className="size-3.5 shrink-0 text-[var(--fg-secondary)]" aria-hidden="true" />}
      <span className="truncate" title={file.name}>{title}</span>
    </button>
  );
}
