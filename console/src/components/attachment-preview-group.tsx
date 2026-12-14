import { useFileDeskUrl } from '@/hooks/use-file-desk-url';
import { useQuery } from '@tanstack/react-query';
import { createContext, useContext, useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { Link } from 'react-router';
import { canInlinePreview } from '@/lib/file-preview';
import { useI18n } from '@/lib/i18n';
import { projectFilesQuery } from '@/lib/queries';
import type { ProjectFileSummary } from '@/lib/types';

import { ProjectFilePreview } from './project-file-preview';

interface ActiveAttachment {
  trigger: HTMLButtonElement;
  select: (id: string | null) => void;
}

const AttachmentPreviewScope = createContext<RefObject<ActiveAttachment | null> | null>(null);

export function AttachmentPreviewLog({ label, className, children }: {
  label: string; className: string; children: ReactNode;
}) {
  const active = useRef<ActiveAttachment | null>(null);
  return <AttachmentPreviewScope value={active}>
    <div role="log" aria-label={label} className={className} onKeyDown={event => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.nativeEvent.isComposing) return;
      if (active.current?.trigger !== event.target) return;
      event.preventDefault();
      event.stopPropagation();
      active.current.select(null);
    }}>{children}</div>
  </AttachmentPreviewScope>;
}

type Opener = (trigger: HTMLButtonElement) => void;
const OpenAttachment = createContext<((project: string, id: string) => Opener | undefined) | null>(null);

export function useAttachmentPreview(project: string | undefined, id: string | null) {
  const opener = useContext(OpenAttachment);
  return project && id ? opener?.(project, id) : undefined;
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
  const fileDesk = useFileDeskUrl(projectId);
  const [selected, setSelected] = useState<string | null>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const scope = useContext(AttachmentPreviewScope);
  const active = selected !== null;
  useEffect(() => {
    if (!active || !scope) return;
    return () => {
      if (scope.current?.select === setSelected) scope.current = null;
    };
  }, [active, scope]);
  const missing = cited ? [...cited].filter(id => !files.some(file => file.id === id)) : [];
  const catalog = useQuery({ ...projectFilesQuery(projectId), enabled: missing.length > 0, subscribed: missing.length > 0 });
  const sequence = [...files, ...missing.flatMap(id => catalog.data?.files.find(file => file.id === id) ?? [])]
    .filter(file => !file.unavailable && canInlinePreview(file));
  const index = sequence.findIndex(file => file.id === selected);
  const file = sequence[index];
  const open = (project: string, id: string): Opener | undefined => {
    if (project !== projectId || !sequence.some(candidate => candidate.id === id)) return undefined;
    return button => {
      // A second message can be clicked before the lazy dialog takes focus.
      if (scope) {
        if (scope.current?.select !== setSelected) scope.current?.select(null);
        scope.current = { trigger: button, select: setSelected };
      }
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
    {file && <ProjectFilePreview projectId={projectId} file={file}
        navigation={{ index, count: sequence.length, onSelect: select }}
        footer={draft ? undefined : <Link className="text-xs text-[var(--fg-secondary)] underline"
          to={fileDesk({ file: file.id })}>{t('v1.chat.artifactOpenFiles')}</Link>}
        onOpenChange={next => { if (!next) setSelected(null); }}
        onCloseAutoFocus={event => {
          event.preventDefault();
          trigger.current?.focus({ preventScroll: true });
        }} />}
  </>;
}
