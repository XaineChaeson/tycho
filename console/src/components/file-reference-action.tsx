import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { AtSign } from 'lucide-react';
import { attachCatalogFile, attachmentReferenceId, findProjectFile, canAttachCatalogFile, MAX_ATTACHMENTS } from '@/lib/file-reference';
import { messageOf, uploadProjectFile } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import type { DraftAttachment, ProjectFileSummary } from '@/lib/types';
import type { ProjectFileCatalogItem } from '@/v1/types';

type InlineImage = { src: string; name: string };
export type FileReferenceSource = ProjectFileCatalogItem | ProjectFileSummary | InlineImage;
type ReferenceTarget = { busy: boolean; focus?: () => void; attach: (source: FileReferenceSource) => Promise<boolean> };
const Target = createContext<ReferenceTarget | null>(null);
export const useFileReferenceTarget = () => useContext(Target);

export const CloseReferencedPreview = createContext<(() => void) | undefined>(undefined);

export function FileReferenceDestination({ onSelect, children }: {
  onSelect?: (source: FileReferenceSource) => void; children: ReactNode;
}) {
  return <Target value={onSelect ? { busy:false, attach: async source => { onSelect(source); return true; } } : null}>{children}</Target>;
}

export function FileReferenceTarget({ project, attachments, onAttach, onError, focus, children }: {
  project: string; attachments: readonly DraftAttachment[]; focus: () => void; onAttach?: (file: DraftAttachment) => void; onError: (message: string) => void; children: ReactNode;
}) {
  const { t } = useI18n();
  const [busy, setBusy] = useState(false);
  const active = useRef(false);
  const mounted = useRef(false);
  const inlineIds = useRef(new Map<string, string>());
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  async function resolve(source: FileReferenceSource): Promise<DraftAttachment> {
    if ('source' in source) return attachCatalogFile(project, source);
    if (!('src' in source)) return source;
    const id = attachmentReferenceId(source.src, project);
    if (id) return findProjectFile(project, id);
    if (!/^(?:data:image\/(?:png|jpeg|gif|webp);base64,|blob:)/i.test(source.src)) throw new Error(t('v1.chat.fileUnavailable'));
    const response = await fetch(source.src);
    if (!response.ok) throw new Error(t('v1.chat.fileUnavailable'));
    const blob = await response.blob();
    if (!/^image\/(?:png|jpeg|gif|webp)$/i.test(blob.type)) throw new Error(t('v1.chat.fileUnavailable'));
    // Web Crypto is available on HTTPS and loopback. Plain HTTP can still
    // identify the same inline source for the life of the active composer.
    const digest = globalThis.crypto?.subtle && await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
    const idKey = digest ? 'image:' + Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('') : undefined;
    const previous = attachments.find(file => idKey ? file.catalogId === idKey : file.id === inlineIds.current.get(source.src));
    if (previous) return previous;
    if (attachments.length >= MAX_ATTACHMENTS) throw new Error(t('proj.chat.maxAttachments', { max: MAX_ATTACHMENTS }));
    const image = new File([blob], 'image.' + blob.type.slice(6), { type: blob.type });
    const { file } = await uploadProjectFile(project, image, { draft: true });
    if (!idKey) {
      const kept = new Set(attachments.map(file => file.id));
      for (const [src, id] of inlineIds.current) if (!kept.has(id)) inlineIds.current.delete(src);
      inlineIds.current.set(source.src, file.id);
    }
    return { ...file, catalogId: idKey };

  }

  async function attach(source: FileReferenceSource) {
    if (!onAttach || active.current) return false;
    active.current = true;
    setBusy(true);
    try {
      const projectId = 'src' in source ? attachmentReferenceId(source.src, project) : 'source' in source ? source.file_id : source.id;
      const existing = attachments.find(file => file.id === projectId || ('source' in source && file.catalogId === source.id));
      if (!existing && !('src' in source && !projectId) && attachments.length >= MAX_ATTACHMENTS) throw new Error(t('proj.chat.maxAttachments', { max: MAX_ATTACHMENTS }));
      const file = existing || await resolve(source);
      if (!mounted.current) return false;
      onAttach(file);
      return true;
    } catch (error) {
      if (mounted.current) onError(messageOf(error));
      return false;
    } finally {
      active.current = false;
      if (mounted.current) setBusy(false);
    }
  }
  return <Target value={onAttach ? { busy, attach, focus } : null}>{children}</Target>;
}

export function FileReferenceAction({ source, image, iconOnly, overlay }: {
  source: FileReferenceSource; image?: boolean; iconOnly?: boolean; overlay?: boolean;
}) {
  const target = useFileReferenceTarget();
  const closePreview = useContext(CloseReferencedPreview);
  const { t } = useI18n();
  if (!target) return null;
  const label = t(image ? 'v1.files.quoteImage' : 'v1.files.actionQuote');
  return <button type="button" aria-label={label} title={label}
    disabled={target.busy || ('source' in source && !canAttachCatalogFile(source))}
    className={'inline-flex min-h-7 shrink-0 items-center justify-center gap-1 rounded px-1.5 text-xs text-[var(--fg-secondary)] hover:bg-[var(--bg-hover)] focus-visible:outline-ring disabled:opacity-50 ' +
      (overlay ? 'absolute bottom-1 right-1 border border-[var(--border-subtle)] bg-[var(--surface-elevated)] [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-hover/image:opacity-100 [@media(hover:hover)]:group-focus-within/image:opacity-100' : '')}
    onClick={() => { void target.attach(source).then(ok => { if (ok) closePreview?.(); }); }}>
    <AtSign className="size-3.5" aria-hidden="true" />
    {!iconOnly && label}
  </button>;
}
