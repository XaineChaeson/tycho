// Left Catalog Pane (`260px`, draggable `220–360px`, `--surface-subtle`).
// Always-visible `h-7` instant search box, category/workline grouping toggle, separate ephemeral count,
// middle-truncated extension-preserving filenames, pagination load-more, and multi-file drag-drop upload.
import {
  AppWindow,
  Clock,
  CloudOff,
  File as FileIcon,
  FileCode2,
  FileSpreadsheet,
  FileText,
  FolderOpen,
  Image as ImageIcon,
  Layers,
  Loader2,
  Search,
  Upload,
} from 'lucide-react';
import { useMemo, useRef, useState, type ChangeEvent, type DragEvent } from 'react';
import { FINAL_MESSAGE_REF } from '@shared/report.ts';
import { formatResetCountdown } from '@/components/account-quota-popover';
import { formatFileSize } from '@/components/project-files';
import { messageOf, uploadProjectFile } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { cn } from '@/lib/utils';
import {
  humanizeDisplayPath,
  middleTruncateFilename,
  V1Button,
  V1Empty,
  V1SectionLabel,
} from '../primitives.tsx';
import type { ProjectFileCatalogItem } from '../types.ts';
import {
  isCatalogData,
  isCatalogImage,
  isCatalogInteractiveArtifact,
  matchesCatalogCategory,
  type FilesCategoryTab,
} from './use-file-catalog.ts';

export type CatalogGroupMode = 'category' | 'workline';

function CatalogRowIcon({ item }: { item: ProjectFileCatalogItem }) {
  if (isCatalogImage(item) && item.availability === 'local' && item.raw_url) {
    return (
      <span className="size-6 flex-none overflow-hidden rounded-[var(--radius-v1-xs)] border border-[var(--border-subtle)] bg-[var(--surface-muted)]">
        <img
          src={item.raw_url}
          alt=""
          width={24}
          height={24}
          loading="lazy"
          className="size-full object-cover"
        />
      </span>
    );
  }
  const Icon = isCatalogInteractiveArtifact(item)
    ? AppWindow
    : item.source === 'run_report' || item.kind === 'report'
      ? FileText
      : isCatalogImage(item)
        ? ImageIcon
        : isCatalogData(item)
          ? FileSpreadsheet
          : /\.(?:ts|tsx|js|jsx|py|rs|go|sh|css|md)$/i.test(item.name)
            ? FileCode2
            : FileIcon;

  return (
    <span
      aria-hidden="true"
      className="inline-flex size-6 flex-none items-center justify-center rounded-[var(--radius-v1-xs)] bg-[var(--surface-muted)] text-[var(--fg-secondary)]"
    >
      <Icon className="size-3.5" strokeWidth={1.65} />
    </span>
  );
}

export function FilesCatalogSidebar({
  projectId,
  width,
  items,
  allLoadedItems,
  ephemeralCount,
  category,
  groupMode,
  search,
  selectedId,
  isPending,
  hasMore,
  loadingMore,
  onSelectCategory,
  onSelectGroupMode,
  onSearchChange,
  onSelectFile,
  onLoadMore,
  onUploaded,
}: {
  projectId: string;
  width: number;
  items: readonly ProjectFileCatalogItem[];
  allLoadedItems: readonly ProjectFileCatalogItem[];
  ephemeralCount: number;
  category: FilesCategoryTab;
  groupMode: CatalogGroupMode;
  search: string;
  selectedId: string | null;
  isPending: boolean;
  hasMore: boolean;
  loadingMore: boolean;
  onSelectCategory: (next: FilesCategoryTab) => void;
  onSelectGroupMode: (next: CatalogGroupMode) => void;
  onSearchChange: (next: string) => void;
  onSelectFile: (item: ProjectFileCatalogItem) => void;
  onLoadMore: () => void;
  onUploaded: () => Promise<void>;
}) {
  const { t } = useI18n();
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const dragDepthRef = useRef(0);
  const [dragging, setDragging] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);

  const counts = useMemo(() => {
    const persistent = allLoadedItems.filter((item) => !item.is_ephemeral);
    return {
      all: persistent.length,
      artifact: persistent.filter((i) => matchesCatalogCategory(i, 'artifact')).length,
      report: persistent.filter((i) => matchesCatalogCategory(i, 'report')).length,
      image: persistent.filter((i) => matchesCatalogCategory(i, 'image')).length,
      data: persistent.filter((i) => matchesCatalogCategory(i, 'data')).length,
      upload: persistent.filter((i) => matchesCatalogCategory(i, 'upload')).length,
      ephemeral: ephemeralCount,
    };
  }, [allLoadedItems, ephemeralCount]);

  const categories: readonly { id: FilesCategoryTab; label: string; count: number }[] = [
    { id: 'all', label: t('v1.files.catAll'), count: counts.all },
    { id: 'artifact', label: t('v1.files.catArtifact'), count: counts.artifact },
    { id: 'report', label: t('v1.files.catReport'), count: counts.report },
    { id: 'image', label: t('v1.files.catImage'), count: counts.image },
    { id: 'data', label: t('v1.files.catData'), count: counts.data },
    { id: 'upload', label: t('v1.files.catUpload'), count: counts.upload },
    { id: 'ephemeral', label: t('v1.files.catEphemeral'), count: counts.ephemeral },
  ];

  // Workline grouping when `groupMode === 'workline'`.
  const worklineGroups = useMemo(() => {
    if (groupMode !== 'workline') return [];
    const groups = new Map<string, { label: string; items: ProjectFileCatalogItem[] }>();
    for (const item of items) {
      const key = item.task_id ?? '__standalone__';
      const label = item.task_title || t('v1.files.worklineStandalone');
      const existing = groups.get(key);
      if (existing) existing.items.push(item);
      else groups.set(key, { label, items: [item] });
    }
    return [...groups.entries()].map(([key, value]) => ({ key, ...value }));
  }, [groupMode, items, t]);

  async function doUpload(list: File[]): Promise<void> {
    if (list.length === 0 || uploading) return;
    setUploading(true);
    setUploadError(null);
    const errors: string[] = [];
    let okCount = 0;
    try {
      for (const file of list) {
        try {
          await uploadProjectFile(projectId, file, { kind: 'upload' });
          okCount += 1;
        } catch (err) {
          errors.push(`${file.name}: ${messageOf(err)}`);
        }
      }
      if (okCount > 0) await onUploaded();
      if (errors.length > 0) setUploadError(errors.join(' · '));
    } finally {
      setUploading(false);
    }
  }

  function onInputChange(event: ChangeEvent<HTMLInputElement>): void {
    const selected = event.target.files ? Array.from(event.target.files) : [];
    event.target.value = '';
    void doUpload(selected);
  }

  function onDragEnter(event: DragEvent<HTMLElement>): void {
    event.preventDefault();
    dragDepthRef.current += 1;
    setDragging(true);
  }

  function onDragOver(event: DragEvent<HTMLElement>): void {
    event.preventDefault();
  }

  function onDragLeave(event: DragEvent<HTMLElement>): void {
    event.preventDefault();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) setDragging(false);
  }

  function onDrop(event: DragEvent<HTMLElement>): void {
    event.preventDefault();
    dragDepthRef.current = 0;
    setDragging(false);
    const dropped = event.dataTransfer.files ? Array.from(event.dataTransfer.files) : [];
    void doUpload(dropped);
  }

  function renderFileRow(item: ProjectFileCatalogItem) {
    const selected = selectedId === item.id;
    const rawName = item.source === 'run_report' && item.ref === FINAL_MESSAGE_REF
      ? t('v1.files.finalReplyName')
      : humanizeDisplayPath(item.name);
    const displayName = middleTruncateFilename(rawName, 26);
    const expiryCountdown = item.is_ephemeral && item.expires_at ? formatResetCountdown(item.expires_at) : null;
    const unavailable = item.availability !== 'local';

    return (
      <button
        key={item.id}
        type="button"
        data-slot="v1-catalog-row"
        aria-current={selected ? 'true' : undefined}
        onClick={() => onSelectFile(item)}
        title={rawName}
        className={cn(
          'flex w-full cursor-pointer items-center gap-2 rounded-[var(--radius-v1-sm)] px-2 py-1.5 text-left',
          'transition-[background-color,color] duration-[75ms]',
          selected
            ? 'bg-[var(--bg-active)] text-[var(--fg-primary)]'
            : 'text-[var(--fg-primary)] hover:bg-[var(--bg-hover)]',
        )}
      >
        <CatalogRowIcon item={item} />
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <div className="flex min-w-0 items-center gap-1.5">
            <span className={cn('min-w-0 flex-1 truncate text-xs', selected ? 'font-medium' : 'font-normal')}>
              {displayName}
            </span>
            {unavailable ? (
              <span
                title={item.availability === 'not_retrieved' ? t('v1.files.statusNotRetrieved') : t('v1.files.statusMissing')}
                className="inline-flex flex-none items-center text-[var(--state-waiting)]"
              >
                <CloudOff className="size-3" strokeWidth={1.75} aria-hidden="true" />
              </span>
            ) : null}
          </div>
          <div className="flex items-center gap-1.5 font-mono text-[10px] leading-3.5 text-[var(--fg-tertiary)] tabular-nums">
            {typeof item.size === 'number' ? <span>{formatFileSize(item.size)}</span> : null}
            {item.source === 'run_report' ? <span>{t('v1.files.sourceRunReport')}</span> : null}
            {item.is_ephemeral ? (
              <span className="inline-flex items-center gap-0.5 text-[var(--state-waiting)]">
                <Clock className="size-2.5" aria-hidden="true" />
                <span>{expiryCountdown ?? t('v1.files.expiredSoon')}</span>
              </span>
            ) : null}
            {item.availability === 'not_retrieved' ? (
              <span className="text-[var(--state-waiting)]">{t('v1.files.statusNotRetrieved')}</span>
            ) : item.availability === 'cleared' ? (
              <span className="text-[var(--fg-faint)]">{t('v1.files.statusCleared')}</span>
            ) : null}
          </div>
        </div>
      </button>
    );
  }

  return (
    <aside
      data-slot="v1-files-catalog"
      aria-label={t('v1.files.title')}
      style={{ width: `${width}px` }}
      onDragEnter={onDragEnter}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
      className={cn(
        'flex h-full min-h-0 flex-none flex-col border-r border-[var(--border-subtle)] bg-[var(--surface-subtle)]',
        dragging && 'ring-1 ring-inset ring-[var(--accent-focus)]',
      )}
    >
      {/* Always-visible h-7 instant search + group mode toggle */}
      <div className="flex flex-none flex-col gap-2 border-b border-[var(--border-subtle)] p-2.5">
        <div className="relative">
          <Search
            className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-[var(--fg-tertiary)]"
            strokeWidth={1.65}
            aria-hidden="true"
          />
          <input
            type="search"
            value={search}
            onChange={(event) => onSearchChange(event.target.value)}
            placeholder={t('v1.files.searchPlaceholder')}
            aria-label={t('v1.files.searchAria')}
            autoComplete="off"
            className="h-7 w-full rounded-[var(--radius-v1-sm)] border border-[var(--border-input)] bg-[var(--surface-primary)] pr-2 pl-7 text-xs text-[var(--fg-primary)] placeholder:text-[var(--fg-tertiary)] focus-visible:outline-2 focus-visible:outline-offset-0 focus-visible:outline-[var(--accent-focus)]"
          />
        </div>

        {/* Mode toggle: By Type vs By Workline */}
        <div className="grid grid-cols-2 gap-1 rounded-[var(--radius-v1-sm)] border border-[var(--border-subtle)] bg-[var(--surface-primary)] p-0.5">
          <button
            type="button"
            aria-pressed={groupMode === 'category'}
            onClick={() => onSelectGroupMode('category')}
            className={cn(
              'h-5.5 cursor-pointer rounded-[var(--radius-v1-xs)] text-[11px] font-medium transition-[background-color,color] duration-[75ms]',
              groupMode === 'category'
                ? 'bg-[var(--bg-active)] text-[var(--fg-primary)]'
                : 'text-[var(--fg-secondary)] hover:text-[var(--fg-primary)]',
            )}
          >
            {t('v1.files.groupModeCategory')}
          </button>
          <button
            type="button"
            aria-pressed={groupMode === 'workline'}
            onClick={() => onSelectGroupMode('workline')}
            className={cn(
              'inline-flex h-5.5 cursor-pointer items-center justify-center gap-1 rounded-[var(--radius-v1-xs)] text-[11px] font-medium transition-[background-color,color] duration-[75ms]',
              groupMode === 'workline'
                ? 'bg-[var(--bg-active)] text-[var(--fg-primary)]'
                : 'text-[var(--fg-secondary)] hover:text-[var(--fg-primary)]',
            )}
          >
            <Layers className="size-3" strokeWidth={1.65} aria-hidden="true" />
            <span>{t('v1.files.groupModeWorkline')}</span>
          </button>
        </div>

        {/* Category filter pills (ephemeral counted separately, never added to persistent total) */}
        {groupMode === 'category' ? (
          <div className="flex flex-wrap gap-1" role="group" aria-label={t('v1.files.groupModeCategory')}>
            {categories.map((cat) => {
              const active = category === cat.id;
              return (
                <button
                  key={cat.id}
                  type="button"
                  aria-pressed={active}
                  onClick={() => onSelectCategory(cat.id)}
                  className={cn(
                    'inline-flex h-6 cursor-pointer items-center gap-1 rounded-[var(--radius-v1-xs)] px-1.5 text-[11px] transition-[background-color,color] duration-[75ms]',
                    active
                      ? 'bg-[var(--cta-bg)] font-medium text-[var(--cta-fg)]'
                      : cat.id === 'ephemeral'
                        ? 'bg-[var(--state-waiting-soft)] text-[var(--state-waiting)] hover:opacity-90'
                        : 'bg-[var(--surface-muted)] text-[var(--fg-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--fg-primary)]',
                  )}
                >
                  <span>{cat.label}</span>
                  <span className="font-mono text-[10px] opacity-80 tabular-nums">{cat.count}</span>
                </button>
              );
            })}
          </div>
        ) : null}
      </div>

      {/* Scrollable catalog items */}
      <div className="min-h-0 flex-1 overflow-y-auto [scrollbar-gutter:stable] p-1.5">
        {isPending ? (
          <div className="flex flex-col gap-1.5 p-2 text-xs text-[var(--fg-tertiary)]">
            {t('common.loading')}
          </div>
        ) : items.length === 0 ? (
          <V1Empty
            icon={<FolderOpen className="size-5" strokeWidth={1.5} />}
            title={t('v1.files.emptyCatalogTitle')}
            description={t('v1.files.emptyCatalogDesc')}
            className="px-3 py-8"
          />
        ) : groupMode === 'workline' ? (
          <div className="flex flex-col gap-3">
            {worklineGroups.map((group) => (
              <div key={group.key} className="flex flex-col gap-0.5">
                <div className="flex items-center justify-between px-2 py-1">
                  <V1SectionLabel className="truncate">{group.label}</V1SectionLabel>
                  <span className="font-mono text-[10px] text-[var(--fg-faint)] tabular-nums">
                    {group.items.length}
                  </span>
                </div>
                {group.items.map(renderFileRow)}
              </div>
            ))}
          </div>
        ) : (
          <div className="flex flex-col gap-0.5">
            {items.map(renderFileRow)}
          </div>
        )}

        {hasMore ? (
          <div className="p-2">
            <V1Button
              size="sm"
              variant="secondary"
              disabled={loadingMore}
              onClick={onLoadMore}
              className="w-full justify-center"
            >
              {loadingMore ? <Loader2 className="size-3.5 motion-safe:animate-turn" aria-hidden="true" /> : null}
              <span>{loadingMore ? t('v1.files.loadingMore') : t('v1.files.loadMore')}</span>
            </V1Button>
          </div>
        ) : null}
      </div>

      {/* Bottom multi-file drag-and-drop & click upload bar */}
      <div className="flex flex-none flex-col gap-1.5 border-t border-[var(--border-subtle)] p-2.5">
        {uploadError ? (
          <p role="alert" className="text-[11px] text-[var(--state-failed)] wrap-anywhere">{uploadError}</p>
        ) : null}
        <input
          ref={fileInputRef}
          type="file"
          multiple
          className="sr-only"
          aria-label={t('v1.files.uploadBtn')}
          onChange={onInputChange}
        />
        <button
          type="button"
          disabled={uploading}
          onClick={() => fileInputRef.current?.click()}
          className={cn(
            'flex h-8 w-full cursor-pointer items-center justify-center gap-1.5 rounded-[var(--radius-v1-sm)] border border-dashed text-xs transition-[background-color,border-color,color] duration-[75ms]',
            dragging
              ? 'border-[var(--accent-focus)] bg-[var(--bg-active)] text-[var(--fg-primary)]'
              : 'border-[var(--border-input)] bg-[var(--surface-primary)] text-[var(--fg-secondary)] hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)] hover:text-[var(--fg-primary)]',
          )}
        >
          {uploading ? (
            <Loader2 className="size-3.5 motion-safe:animate-turn" aria-hidden="true" />
          ) : (
            <Upload className="size-3.5" strokeWidth={1.65} aria-hidden="true" />
          )}
          <span>
            {uploading ? t('v1.files.uploading') : dragging ? t('v1.files.uploadDropHint') : t('v1.files.uploadBtn')}
          </span>
        </button>
      </div>
    </aside>
  );
}
