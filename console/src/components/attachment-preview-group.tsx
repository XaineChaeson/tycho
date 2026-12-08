import { useQuery } from '@tanstack/react-query';
import { createContext, lazy, Suspense, useContext, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { canInlinePreview } from '@/lib/file-preview';
import { useI18n } from '@/lib/i18n';
import { projectFilesQuery } from '@/lib/queries';
import type { ProjectFileSummary } from '@/lib/types';

const Preview = lazy(async () => ({ default: (await import('@/components/file-preview')).ProjectFilePreview }));

type Opener = (trigger: HTMLButtonElement) => void;
const OpenAttachment = createContext<((project: string, id: string) => Opener | undefined) | null>(null);

export function useAttachmentPreview(project: string | undefined, id: string | null) {
  const opener = useContext(OpenAttachment);
  return project && id ? opener?.(project, id) : undefined;
}

export function attachmentReferenceId(url: unknown, projectId?: string): string | null {
  if (typeof url !== 'string') return null;
  const tycho = /^tycho-file:\/\/([A-Za-z0-9_-]{1,64})$/.exec(url);
  if (tycho) return tycho[1]!;
  if (!projectId) return null;
  const prefix = '/api/projects/' + encodeURIComponent(projectId) + '/files/';
  if (!url.startsWith(prefix)) return null;
  return /^([A-Za-z0-9_-]{1,64})\/raw(?:\?[^#]*)?$/.exec(url.slice(prefix.length))?.[1] ?? null;
}

interface GroupProps {
  projectId: string;
  files?: readonly ProjectFileSummary[];
  cited?: ReadonlySet<string>;
  draft?: boolean;
  children: ReactNode;
}

export function AttachmentPreviewGroup(props: GroupProps) {
  if (!props.files?.length && !props.cited?.size) return props.children;
  return <AttachmentGallery {...props} />;
}

function AttachmentGallery({ projectId, files = [], cited, draft, children }: GroupProps) {
  const { t } = useI18n();
  const [selected, setSelected] = useState<string | null>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const missing = cited ? [...cited].filter(id => !files.some(file => file.id === id)) : [];
  const catalog = useQuery({ ...projectFilesQuery(projectId), enabled: missing.length > 0, subscribed: missing.length > 0 });
  const sequence = [...files, ...missing.flatMap(id => catalog.data?.files.find(file => file.id === id) ?? [])]
    .filter(file => !file.unavailable && canInlinePreview(file));
  const index = sequence.findIndex(file => file.id === selected);
  const file = sequence[index];
  const open = (project: string, id: string): Opener | undefined => {
    if (project !== projectId || !sequence.some(candidate => candidate.id === id)) return undefined;
    return button => {
      trigger.current = button;
      setSelected(id);
    };
  };
  const select = (next: number) => {
    const candidate = sequence[next];
    if (candidate) setSelected(candidate.id);
  };
  return <>
    <OpenAttachment value={open}>{children}</OpenAttachment>
    {file && <Suspense fallback={<span role="status">{t('common.loading')}</span>}>
      <Preview projectId={projectId} file={file}
        navigation={{ index, count: sequence.length, onSelect: select }}
        footer={draft ? undefined : <Link className="text-xs text-[var(--fg-secondary)] underline"
          to={'/agents/' + encodeURIComponent(projectId) + '/files?file=' + encodeURIComponent(file.id)}>{t('v1.chat.artifactOpenFiles')}</Link>}
        onOpenChange={next => { if (!next) setSelected(null); }}
        onCloseAutoFocus={event => {
          event.preventDefault();
          trigger.current?.focus({ preventScroll: true });
        }} />
    </Suspense>}
  </>;
}
