import { FileText } from 'lucide-react';
import { useState } from 'react';
import { ImageLightbox } from './artifact-preview';
import { FileReferenceAction } from './file-reference-action';
import { fileTitle, imageThumbnail } from '@/lib/file-reference';
import { useI18n } from '@/lib/i18n';
import type { ProjectFileCatalogItem } from '@/v1/types';

export function CatalogThumbnail({ item }: { item: ProjectFileCatalogItem }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const src = imageThumbnail(item);
  const name = fileTitle(item);
  if (!src) return <FileText className="mx-1 size-4 shrink-0 text-muted-foreground" aria-hidden="true" />;
  return <>
    <button type="button" title={name} aria-label={t('core.markdown.zoomImageAlt', { alt: name })}
      className="size-11 shrink-0 cursor-zoom-in overflow-hidden rounded border border-[var(--border-subtle)] bg-[var(--surface-muted)]"
      onClick={() => setOpen(true)}>
      <img src={src} alt="" width={44} height={44} loading="lazy" className="size-full object-cover" />
    </button>
    {open && <ImageLightbox src={src} alt={name} open onOpenChange={setOpen}
      status={<FileReferenceAction image source={item} />} />}
  </>;
}
