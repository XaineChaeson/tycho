import { Sheet, SheetContent } from '@/components/ui/dialog';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router';
import { FileReferenceDestination } from '@/components/file-reference-action';
import { useI18n } from '@/lib/i18n';
import { useV1Agent } from '../agent-workspace.tsx';
import { V1ResizeHandle } from '../primitives.tsx';
import type { ProjectFileCatalogItem } from '../types.ts';
import { FilesCatalogSidebar, type CatalogGroupMode } from './catalog-sidebar.tsx';
import { FilesPreviewStage, type OutlineHeading } from './preview-stage.tsx';
import { FilesPropertiesPane } from './properties-pane.tsx';
import {
  catalogWorklines,
  isReadableCatalogImage,
  matchesCatalogCategory,
  useProjectFileCatalog,
  type FilesCategoryTab,
} from './use-file-catalog.ts';

const CATALOG_WIDTH_KEY = 'tycho.v1.filesCatalogWidth';
const DEFAULT_CATALOG_WIDTH = 256;
const MIN_CATALOG_WIDTH = 220;
const MAX_CATALOG_WIDTH = 360;
const ULTRAWIDE_MEDIA = '(min-width: 1920px)';

function readCatalogWidth(): number {
  try {
    const raw = localStorage.getItem(CATALOG_WIDTH_KEY);
    if (!raw) return DEFAULT_CATALOG_WIDTH;
    const n = Number(raw);
    if (!Number.isFinite(n)) return DEFAULT_CATALOG_WIDTH;
    return Math.max(MIN_CATALOG_WIDTH, Math.min(MAX_CATALOG_WIDTH, Math.round(n)));
  } catch {
    return DEFAULT_CATALOG_WIDTH;
  }
}

function writeCatalogWidth(width: number): void {
  try {
    localStorage.setItem(CATALOG_WIDTH_KEY, String(width));
  } catch {
    // Ignore storage refusal.
  }
}

function isUltrawideViewport(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return window.matchMedia(ULTRAWIDE_MEDIA).matches;
}

export default function V1ProjectFilesPage() {
  const { agentId, hasCodeSources } = useV1Agent();
  return <FilesWorkbench key={agentId} agentId={agentId} hasCodeSources={hasCodeSources} />;
}

function FilesWorkbench({ agentId, hasCodeSources }: { agentId: string; hasCodeSources: boolean }) {
  const { t } = useI18n();
  const { agent } = useV1Agent();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();

  const [catalogWidth, setCatalogWidth] = useState<number>(readCatalogWidth);
  const [category, setCategory] = useState<FilesCategoryTab>('all');
  const [groupMode, setGroupMode] = useState<CatalogGroupMode>('category');
  const search = params.get('q') ?? '';
  const container = useRef<HTMLDivElement>(null);
  const propertiesTrigger = useRef<HTMLButtonElement | null>(null);
  const [narrow, setNarrow] = useState(false);
  useEffect(() => {
    const node = container.current;
    if (!node) return;
    const observer = new ResizeObserver(([entry]) => { if (entry) setNarrow(entry.contentRect.width < 620); });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  const [propertiesOpen, setPropertiesOpen] = useState<boolean>(isUltrawideViewport);
  const [outline, setOutline] = useState<OutlineHeading[]>([]);

  // Follow viewport breakpoint across 1920px threshold automatically.
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return undefined;
    const media = window.matchMedia(ULTRAWIDE_MEDIA);
    setPropertiesOpen(media.matches);
    const onChange = (event: MediaQueryListEvent) => setPropertiesOpen(event.matches);
    media.addEventListener('change', onChange);
    return () => media.removeEventListener('change', onChange);
  }, []);

  const catalog = useProjectFileCatalog(agentId, category, search.trim());
  const visibleItems = useMemo(() => catalog.rawItems.filter(item => matchesCatalogCategory(item, category)), [catalog.rawItems, category]);

  const selectedFileParam = params.get('file');
  const selectedItem = useMemo<ProjectFileCatalogItem | null>(() => {
    if (selectedFileParam) {
      const exact = catalog.rawItems.find((i) => i.id === selectedFileParam || i.file_id === selectedFileParam);
      return exact ?? null;
    }
    return visibleItems[0] ?? null;
  }, [selectedFileParam, catalog.rawItems, visibleItems]);

  const { hasMore, loadingMore, loadMore, error } = catalog;
  useEffect(() => {
    if (selectedFileParam && !selectedItem && hasMore && !loadingMore && !error) {
      void loadMore({ cancelRefetch: false });
    }
  }, [selectedFileParam, selectedItem, hasMore, loadingMore, loadMore, error]);

  // Select a file while pushing history entry so browser Back/Forward switches between previewed files.
  const handleSelectFile = useCallback((item: ProjectFileCatalogItem) => {
    const next = new URLSearchParams(params);
    next.set('file', item.id);
    setParams(next);
  }, [params, setParams]);

  const worklines = useMemo(() => groupMode === 'workline' ? catalogWorklines(visibleItems) : undefined, [groupMode, visibleItems]);
  const worklineOrder = useMemo(() => worklines && [...worklines.keys()], [worklines]);
  const allImages = useMemo(
    () => visibleItems.filter(isReadableCatalogImage),
    [visibleItems],
  );

  function clearSelection() {
    if (!params.has('file')) return;
    const next = new URLSearchParams(params);
    next.delete('file');
    setParams(next, { replace: true });
  }

  async function handleDeleted() {
    clearSelection();
    await catalog.invalidate();
  }

  return (
    <FileReferenceDestination onSelect={agent?.archived_at ? undefined : source => {
      void navigate('/agents/' + encodeURIComponent(agentId) + '/chat' + (params.get('lead') ? '?lead=' + encodeURIComponent(params.get('lead')!) : ''), { state: { referenceProject: agentId, referenceSource: source } });
    }}>
    <div
      ref={container}
      data-slot="v1-files-workbench"
      className="@container/files relative flex min-h-0 min-w-0 flex-1 overflow-clip bg-[var(--surface-primary)]"
    >
      <div className="flex min-h-0 min-w-0 flex-1 @max-[619px]/files:flex-col">
        <div className="flex min-h-0 min-w-0 flex-col @max-[619px]/files:max-h-[40%] @max-[619px]/files:w-full">
          <FilesCatalogSidebar
            projectId={agentId}
            width={catalogWidth}
            items={visibleItems}
            allLoadedItems={catalog.rawItems}
            ephemeralCount={catalog.ephemeralCount}
            searchTotal={catalog.total}
            searchCounts={catalog.counts}
            category={category}
            groupMode={groupMode}
            worklines={worklines}
            search={search}
            selectedId={selectedItem?.id ?? null}
            isPending={catalog.isPending}
            error={catalog.error?.message}
            hasMore={catalog.hasMore}
            loadingMore={catalog.loadingMore}
            onSelectCategory={value => { setCategory(value); clearSelection(); }}
            onSelectGroupMode={value => { setGroupMode(value); setCategory('all'); clearSelection(); }}
            onSearchChange={value => {
              const next = new URLSearchParams(params);
              if (value) next.set('q', value); else next.delete('q');
              next.delete('file');
              setParams(next, { replace: true });
            }}
            onSelectFile={handleSelectFile}
            onLoadMore={() => void catalog.loadMore()}
            onUploaded={catalog.invalidate}
          />
        </div>
        <V1ResizeHandle
          className="@max-[619px]/files:hidden"
          side="right"
          value={catalogWidth}
          min={MIN_CATALOG_WIDTH}
          max={MAX_CATALOG_WIDTH}
          label={t('v1.files.resizeCatalog')}
          onResize={(next) => {
            setCatalogWidth(next);
            writeCatalogWidth(next);
          }}
          onReset={() => {
            setCatalogWidth(DEFAULT_CATALOG_WIDTH);
            writeCatalogWidth(DEFAULT_CATALOG_WIDTH);
          }}
        />

        {catalog.isPending || (selectedFileParam && !selectedItem) || (error && !selectedItem) ? (
          <p role={catalog.isPending || loadingMore ? 'status' : 'alert'} className="min-w-0 flex-1 p-5 text-sm text-[var(--fg-secondary)]">
            {error ? error.message : hasMore || catalog.isPending || loadingMore ? t('common.loading') : t('v1.w2.fileMissing')}
          </p>
        ) : <FilesPreviewStage key={selectedItem?.id ?? 'empty'}
          projectId={agentId}
          item={selectedItem}
          allImages={allImages}
          worklineOrder={worklineOrder}
          category={category}
          search={search.trim()}
          hasMore={Boolean(catalog.hasMore)}
          propertiesOpen={propertiesOpen}
          onToggleProperties={trigger => { propertiesTrigger.current = trigger; setPropertiesOpen(prev => !prev); }}
          onOutlineChange={setOutline}
          onDeleted={handleDeleted}
          onMutated={catalog.invalidate}
        />}

        {narrow && selectedItem ? (
          <Sheet open={propertiesOpen} onOpenChange={setPropertiesOpen}>
            <SheetContent title={t('v1.files.propsTitle')} className="w-[min(340px,100%)]" bodyClassName="p-0" onCloseAutoFocus={event => {
              event.preventDefault();
              propertiesTrigger.current?.focus({ preventScroll: true });
            }}>
              <FilesPropertiesPane item={selectedItem} outline={outline} hasCodeSources={hasCodeSources} inSheet onClose={() => setPropertiesOpen(false)} />
            </SheetContent>
          </Sheet>
        ) : propertiesOpen && selectedItem ? (
          <div className="absolute inset-y-0 right-0 z-20 flex max-w-full border-l border-[var(--border-subtle)] bg-[var(--surface-primary)] shadow-[var(--shadow-popover)] @min-[1060px]/files:static @min-[1060px]/files:shadow-none">
            <FilesPropertiesPane item={selectedItem} outline={outline} hasCodeSources={hasCodeSources} onClose={() => setPropertiesOpen(false)} />
          </div>
        ) : null}
      </div>
    </div>
    </FileReferenceDestination>
  );
}
