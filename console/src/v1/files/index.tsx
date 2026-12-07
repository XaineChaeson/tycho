// Complete Screen #2 — Agent Three-Pane Files & Artifacts Workbench (`#/v1/agents/:id/files`).
// Solves classic preview-over-list occlusion completely:
// - Left Catalog (256px default, draggable 220–360px, aligned 40px top search header)
// - Center Full-Width Preview Stage (flex-1, >= 65% width at 1440px, 74ch editorial typography)
// - Right Properties & Outline Pane (280px, auto-expanded at >= 1920px, auto-collapsed at 1280–1919px)
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router';
import { useI18n } from '@/lib/i18n';
import { useV1Agent } from '../agent-workspace.tsx';
import { V1ResizeHandle } from '../primitives.tsx';
import type { ProjectFileCatalogItem } from '../types.ts';
import { FilesCatalogSidebar, type CatalogGroupMode } from './catalog-sidebar.tsx';
import { FilesPreviewStage, type OutlineHeading } from './preview-stage.tsx';
import { FilesPropertiesPane } from './properties-pane.tsx';
import {
  isCatalogImage,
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
  const { t } = useI18n();
  const [params, setParams] = useSearchParams();

  const [catalogWidth, setCatalogWidth] = useState<number>(readCatalogWidth);
  const [category, setCategory] = useState<FilesCategoryTab>('all');
  const [groupMode, setGroupMode] = useState<CatalogGroupMode>('category');
  const [search, setSearch] = useState('');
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

  const catalog = useProjectFileCatalog(agentId, category);

  const visibleItems = useMemo(() => {
    const kw = search.trim().toLowerCase();
    return catalog.rawItems.filter((item) => {
      if (groupMode === 'category' && !matchesCatalogCategory(item, category)) return false;
      if (groupMode === 'workline' && item.is_ephemeral) return false;
      if (!kw) return true;
      const hay = `${item.name} ${item.summary ?? ''} ${item.task_title ?? ''}`.toLowerCase();
      return hay.includes(kw);
    });
  }, [catalog.rawItems, groupMode, category, search]);

  const selectedFileParam = params.get('file');
  const selectedItem = useMemo<ProjectFileCatalogItem | null>(() => {
    if (selectedFileParam) {
      const exact = catalog.rawItems.find((i) => i.id === selectedFileParam || i.file_id === selectedFileParam);
      if (exact) return exact;
    }
    return visibleItems[0] ?? null;
  }, [selectedFileParam, catalog.rawItems, visibleItems]);

  // Select a file while pushing history entry so browser Back/Forward switches between previewed files.
  const handleSelectFile = useCallback((item: ProjectFileCatalogItem) => {
    const next = new URLSearchParams(params);
    next.set('file', item.id);
    setParams(next);
  }, [params, setParams]);

  const allImages = useMemo(
    () => catalog.rawItems.filter((item) => isCatalogImage(item) && item.availability === 'local'),
    [catalog.rawItems],
  );

  const handleDeleted = useCallback(async () => {
    const next = new URLSearchParams(params);
    next.delete('file');
    setParams(next, { replace: true });
    await catalog.invalidate();
  }, [params, setParams, catalog]);

  return (
    <div
      data-slot="v1-files-workbench"
      className="flex min-h-0 min-w-0 flex-1 overflow-clip bg-[var(--surface-primary)]"
    >
      {/* Pane 1: Left Catalog (256px default, 220–360px draggable) */}
      <FilesCatalogSidebar
        projectId={agentId}
        width={catalogWidth}
        items={visibleItems}
        allLoadedItems={catalog.rawItems}
        ephemeralCount={catalog.ephemeralCount}
        category={category}
        groupMode={groupMode}
        search={search}
        selectedId={selectedItem?.id ?? null}
        isPending={catalog.isPending}
        hasMore={catalog.hasMore}
        loadingMore={catalog.loadingMore}
        onSelectCategory={setCategory}
        onSelectGroupMode={setGroupMode}
        onSearchChange={setSearch}
        onSelectFile={handleSelectFile}
        onLoadMore={() => void catalog.loadMore()}
        onUploaded={catalog.invalidate}
      />

      <V1ResizeHandle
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

      {/* Pane 2: Center Full-Width Preview Stage (flex-1, >= 65% at 1440px, min 420px) */}
      <FilesPreviewStage
        projectId={agentId}
        item={selectedItem}
        allImages={allImages}
        propertiesOpen={propertiesOpen}
        onToggleProperties={() => setPropertiesOpen((prev) => !prev)}
        onOutlineChange={setOutline}
        onDeleted={handleDeleted}
        onMutated={catalog.invalidate}
      />

      {/* Pane 3: Right Properties & Outline Pane (280px, auto-open >= 1920px, collapsible at 1280–1919px) */}
      {propertiesOpen && selectedItem ? (
        <FilesPropertiesPane item={selectedItem} outline={outline} hasCodeSources={hasCodeSources} />
      ) : null}
    </div>
  );
}
