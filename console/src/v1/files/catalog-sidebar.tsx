import { TemporaryCleanup } from './temporary-cleanup';
// Left Catalog Pane (`256px`, draggable `220–360px`, `--surface-subtle`).
// Top 40px (`h-10`) search & grouping header aligns pixel-for-pixel with the center preview
// toolbar and right properties header. Uses featherweight borderless filter tabs, muted icons,
// separate persistent vs ephemeral counts, and a sleek bottom upload bar (zero heavy boxes).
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
  LayoutGrid,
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

function CatalogRowIcon({ item, selected }: { item: ProjectFileCatalogItem; selected: boolean }) {
  if (isCatalogImage(item) && item.availability === 'local' && item.raw_url) {
    return (
      <span className="size-5 flex-none overflow-hidden rounded-[3px] border border-[var(--border-subtle)] bg-[var(--surface-muted)]">
        <img
          src={item.raw_url}
          alt=""
          width={20}
          height={20}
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
      className={cn(
        'inline-flex size-5 flex-none items-center justify-center',
        selected ? 'text-[var(--fg-primary)]' : 'text-[var(--fg-tertiary)]',
      )}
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
  searchTotal,
  searchCounts,
  category,
  groupMode,
  search,
  selectedId,
  isPending,
  error,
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
  searchTotal?: number;
  searchCounts?: Record<FilesCategoryTab, number>;
  category: FilesCategoryTab;
  groupMode: CatalogGroupMode;
  search: string;
  selectedId: string | null;
  isPending: boolean;
  error?: string;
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
    if (searchCounts) return searchCounts;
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
  }, [allLoadedItems, ephemeralCount, searchCounts]);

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
          'flex w-full cursor-pointer items-center gap-2 rounded-[var(--radius-v1-sm)] px-2.5 py-1.5 text-left',
          'transition-[background-color,color] duration-[75ms]',
          selected
            ? 'bg-[var(--bg-active)] text-[var(--fg-primary)]'
            : 'text-[var(--fg-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--fg-primary)]',
        )}
      >
        <CatalogRowIcon item={item} selected={selected} />
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <div className="flex min-w-0 items-center gap-1.5">
            <span className={cn('min-w-0 flex-1 truncate text-[12.5px] leading-4', selected ? 'font-medium text-[var(--fg-primary)]' : 'font-normal text-[var(--fg-primary)]')}>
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
          <div className="flex items-center gap-1.5 font-mono text-[10.5px] leading-3.5 text-[var(--fg-tertiary)] tabular-nums">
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
        'flex h-full min-h-0 flex-none flex-col @max-[619px]/files:w-full! @max-[619px]/files:flex-auto border-r border-[var(--border-subtle)] bg-[var(--surface-subtle)]',
        dragging && 'ring-1 ring-inset ring-[var(--accent-focus)]',
      )}
    >
      {/* Top 40px (`h-10`) search & mode header: pixel-aligned with center toolbar & right properties header */}
      <div
        data-slot="v1-catalog-toolbar"
        className="flex h-10 flex-none items-center gap-1.5 border-b border-[var(--border-subtle)] px-2.5"
      >
        <div className="relative flex min-w-0 flex-1 items-center">
          <Search
            className="pointer-events-none absolute left-1 size-3.5 text-[var(--fg-tertiary)]"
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
            className="h-7 w-full rounded-[var(--radius-v1-xs)] bg-transparent pr-1.5 pl-6 text-xs text-[var(--fg-primary)] placeholder:text-[var(--fg-tertiary)] focus-visible:outline-2 focus-visible:outline-offset-0 focus-visible:outline-[var(--accent-focus)]"
          />
        </div>

        {/* Compact borderless grouping switcher: By Type vs By Workline */}
        <div
          role="group"
          aria-label={t('v1.files.groupModeCategory')}
          className="inline-flex flex-none items-center gap-0.5 rounded-[var(--radius-v1-xs)] bg-[var(--surface-muted)] p-0.5"
        >
          <button
            type="button"
            aria-pressed={groupMode === 'category'}
            aria-label={t('v1.files.groupModeCategory')}
            title={t('v1.files.groupModeCategory')}
            onClick={() => onSelectGroupMode('category')}
            className={cn(
              'inline-flex size-5.5 cursor-pointer items-center justify-center rounded-[var(--radius-v1-xs)] transition-[background-color,color] duration-[75ms]',
              groupMode === 'category'
                ? 'bg-[var(--surface-primary)] text-[var(--fg-primary)]'
                : 'text-[var(--fg-tertiary)] hover:text-[var(--fg-primary)]',
            )}
          >
            <LayoutGrid className="size-3" strokeWidth={1.7} aria-hidden="true" />
          </button>
          <button
            type="button"
            aria-pressed={groupMode === 'workline'}
            aria-label={t('v1.files.groupModeWorkline')}
            title={t('v1.files.groupModeWorkline')}
            onClick={() => onSelectGroupMode('workline')}
            className={cn(
              'inline-flex size-5.5 cursor-pointer items-center justify-center rounded-[var(--radius-v1-xs)] transition-[background-color,color] duration-[75ms]',
              groupMode === 'workline'
                ? 'bg-[var(--surface-primary)] text-[var(--fg-primary)]'
                : 'text-[var(--fg-tertiary)] hover:text-[var(--fg-primary)]',
            )}
          >
            <Layers className="size-3" strokeWidth={1.7} aria-hidden="true" />
          </button>
        </div>
      </div>

      {/* Featherweight category filter row (separate persistent vs ephemeral counts, no harsh CTA blocks) */}
      {groupMode === 'category' ? (
        <div
          role="group"
          aria-label={t('v1.files.groupModeCategory')}
          className="flex flex-none flex-wrap items-center gap-x-1 gap-y-1 border-b border-[var(--border-subtle)] px-2.5 py-2"
        >
          {categories.map((cat) => {
            const active = category === cat.id;
            const isHotEphemeral = cat.id === 'ephemeral' && cat.count > 0;
            return (
              <button
                key={cat.id}
                type="button"
                aria-pressed={active}
                onClick={() => onSelectCategory(cat.id)}
                className={cn(
                  'inline-flex h-5.5 cursor-pointer items-center gap-1 rounded-[var(--radius-v1-xs)] px-1.5 text-[11px] transition-[background-color,color] duration-[75ms]',
                  active
                    ? 'bg-[var(--bg-active)] font-medium text-[var(--fg-primary)]'
                    : 'bg-transparent text-[var(--fg-tertiary)] hover:bg-[var(--bg-hover)] hover:text-[var(--fg-primary)]',
                )}
              >
                <span>{cat.label}</span>
                <span
                  className={cn(
                    'font-mono text-[10px] tabular-nums',
                    isHotEphemeral
                      ? 'text-[var(--state-waiting)]'
                      : active
                        ? 'text-[var(--fg-secondary)]'
                        : 'text-[var(--fg-faint)]',
                  )}
                >
                  {cat.count}
                </span>
              </button>
            );
          })}
        </div>
      ) : null}

      {/* Scrollable catalog items */}
      <div className="min-h-0 flex-1 overflow-y-auto [scrollbar-gutter:stable] p-2">
        {search.trim() && searchTotal !== undefined && <p role="status" className="px-2 pb-1 text-xs text-[var(--fg-secondary)]">{t('w3a.files.matches', { n: searchTotal })}</p>}
        {error && <p role="alert" className="p-2 text-xs text-[var(--state-failed)]">{items.length ? t('v1.w2.stale', { reason: error }) : error}</p>}
        {isPending ? (
          <div className="flex flex-col gap-1.5 p-2 text-xs text-[var(--fg-tertiary)]">
            {t('common.loading')}
          </div>
        ) : error && items.length === 0 ? null : items.length === 0 && (search.trim() || category !== 'all') ? (
          <div className="p-3 text-xs">
            <p>{t('proj.files.noMatchTitle')}</p>
            <V1Button size="xs" onClick={() => { onSearchChange(''); onSelectCategory('all'); }}>{t('v1.dispatch.filterClear')}</V1Button>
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
                <div className="flex items-center justify-between px-2.5 py-1">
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
              variant="ghost"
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

      {/* Sleek flush bottom upload bar (replaces bulky dashed box) */}
      <div className="flex flex-none flex-col gap-1 border-t border-[var(--border-subtle)] px-2.5 py-2">
        {category === 'ephemeral' && <TemporaryCleanup projectId={projectId} count={ephemeralCount} onMutated={async () => { await onUploaded(); }} />}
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
            'flex h-7 w-full cursor-pointer items-center justify-center gap-1.5 rounded-[var(--radius-v1-sm)] text-xs font-medium transition-[background-color,color] duration-[75ms]',
            dragging
              ? 'bg-[var(--bg-active)] text-[var(--fg-primary)]'
              : 'text-[var(--fg-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--fg-primary)]',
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
