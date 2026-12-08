// Direct consumer of `GET /api/projects/:id/file-catalog` with stable keyset pagination (`kind` / `cursor`)
// and zero side effects on directory browse. Ephemeral files are tracked separately so they never pollute
// persistent project library counts.
import { infiniteQueryOptions, useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useMemo } from 'react';
import { filePreviewKind, isArtifactPreview } from '@/lib/file-preview';
import { projectFileCatalogQuery } from '../queries.ts';
import type { FileCatalogApiKind, ProjectFileCatalogItem } from '../types.ts';

export type FilesCategoryTab = 'all' | 'artifact' | 'report' | 'image' | 'data' | 'upload' | 'ephemeral';

const DATA_EXT_RE = /\.(?:csv|tsv|json|jsonl|ndjson|yaml|yml|toml|sql|parquet|xml)$/i;
const IMAGE_EXT_RE = /\.(?:png|jpe?g|gif|webp|bmp|avif)$/i;

export function catalogPreviewKind(item: ProjectFileCatalogItem) {
  if (item.source === 'run_report' || item.kind === 'report') return 'markdown' as const;
  const mime = item.mime ?? inferMimeFromName(item.name);
  const isImage = item.is_image ?? IMAGE_EXT_RE.test(item.name);
  const previewable = item.previewable ?? /\.(?:html?|svg)$/i.test(item.name);
  return filePreviewKind({ name: item.name, mime, previewable, is_image: isImage });
}

export function inferMimeFromName(name: string): string {
  const lower = name.toLowerCase();
  if (lower.endsWith('.html') || lower.endsWith('.htm')) return 'text/html';
  if (lower.endsWith('.svg')) return 'image/svg+xml';
  if (lower.endsWith('.md') || lower.endsWith('.markdown') || lower.endsWith('.mdx')) return 'text/markdown';
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.gif')) return 'image/gif';
  if (lower.endsWith('.csv')) return 'text/csv';
  if (lower.endsWith('.tsv')) return 'text/tab-separated-values';
  if (lower.endsWith('.json') || lower.endsWith('.jsonl')) return 'application/json';
  if (lower.endsWith('.pdf')) return 'application/pdf';
  if (lower.endsWith('.txt') || lower.endsWith('.log') || lower.endsWith('.ts') || lower.endsWith('.tsx')) return 'text/plain';
  return 'application/octet-stream';
}

export function isCatalogImage(item: ProjectFileCatalogItem): boolean {
  if (item.source === 'run_report') return false;
  const mime = item.mime ?? inferMimeFromName(item.name);
  if (isArtifactPreview({ previewable: Boolean(item.previewable), is_image: Boolean(item.is_image), mime })) {
    return false;
  }
  return Boolean(item.is_image) || IMAGE_EXT_RE.test(item.name) || /^image\/(?!svg)/i.test(mime);
}

export function isCatalogInteractiveArtifact(item: ProjectFileCatalogItem): boolean {
  if (item.source === 'run_report') return false;
  const mime = item.mime ?? inferMimeFromName(item.name);
  if (item.previewable && (!item.is_image || /svg/i.test(mime))) return true;
  if (item.kind === 'artifact' && /\.(?:html?|svg)$/i.test(item.name)) return true;
  return item.kind === 'artifact' && item.source === 'project_file';
}

export function isCatalogData(item: ProjectFileCatalogItem): boolean {
  if (item.source === 'run_report') return false;
  const mime = (item.mime ?? '').toLowerCase();
  return DATA_EXT_RE.test(item.name) || mime === 'text/csv' || mime === 'application/json' || mime === 'text/tab-separated-values';
}

export function matchesCatalogCategory(item: ProjectFileCatalogItem, category: FilesCategoryTab): boolean {
  if (category === 'ephemeral') return item.is_ephemeral;
  if (item.is_ephemeral) return false;
  switch (category) {
    case 'all':
      return true;
    case 'artifact':
      return isCatalogInteractiveArtifact(item) || item.source === 'run_artifact';
    case 'report':
      return item.source === 'run_report' || item.kind === 'report';
    case 'image':
      return isCatalogImage(item);
    case 'data':
      return isCatalogData(item);
    case 'upload':
      return item.source === 'project_file' && item.kind === 'upload' && !isCatalogImage(item) && !isCatalogData(item);
  }
}

function apiKindFor(category: FilesCategoryTab): FileCatalogApiKind {
  if (category === 'ephemeral') return 'ephemeral';
  if (category === 'report') return 'report';
  return null;
}

const PAGE_LIMIT = 50;

export function fileCatalogPages(projectId: string, category: FilesCategoryTab) {
  const apiKind = apiKindFor(category);

  const initial = projectFileCatalogQuery(projectId, { kind: apiKind, limit: PAGE_LIMIT });
  return infiniteQueryOptions({
    queryKey: [...initial.queryKey, 'pages'],
    enabled: Boolean(projectId),
    initialPageParam: null as string | null,
    queryFn: ({ pageParam, signal }) => projectFileCatalogQuery(projectId, {
      kind: apiKind, cursor: pageParam, limit: PAGE_LIMIT,
    }).queryFn({ signal }),
    getNextPageParam: page => page.next_cursor,
  });
}

export function useProjectFileCatalog(projectId: string, category: FilesCategoryTab) {
  const client = useQueryClient();
  const query = useInfiniteQuery(fileCatalogPages(projectId, category));
  const rawItems = useMemo(() => {
    const byId = new Map<string, ProjectFileCatalogItem>();
    for (const page of query.data?.pages ?? []) {
      for (const item of page.items) byId.set(item.id, item);
    }
    return [...byId.values()];
  }, [query.data]);
  const invalidate = useCallback(async () => {
    await client.invalidateQueries({ queryKey: ['page', 'v1-file-catalog', projectId] });
  }, [client, projectId]);

  const firstPage = query.data?.pages[0];
  const ephemeralCount = firstPage && 'ephemeral_count' in firstPage && typeof firstPage.ephemeral_count === 'number'
    ? firstPage.ephemeral_count : 0;
  return {
    rawItems,
    ephemeralCount,
    isPending: query.isPending,
    error: query.error,
    hasMore: query.hasNextPage,
    loadingMore: query.isFetchingNextPage,
    loadMore: query.fetchNextPage,
    invalidate,
  };
}
