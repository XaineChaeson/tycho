// Direct consumer of `GET /api/projects/:id/file-catalog` with stable keyset pagination (`kind` / `cursor`)
// and zero side effects on directory browse. Ephemeral files are tracked separately so they never pollute
// persistent project library counts.
import { infiniteQueryOptions, useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useMemo } from 'react';
import { filePreviewKind } from '@/lib/file-preview';
import { projectFileCatalogQuery } from '../queries.ts';
import type { FileCatalogApiKind, ProjectFileCatalogItem } from '../types.ts';

import { inferMimeFromName, isCatalogImage, type FilesCategoryTab } from '@shared/file-catalog.ts';
export { inferMimeFromName, isCatalogImage, isCatalogData, isCatalogInteractiveArtifact, matchesCatalogCategory, type FilesCategoryTab } from '@shared/file-catalog.ts';

export function catalogPreviewKind(item: ProjectFileCatalogItem) {
  if (item.source === 'run_report' || item.kind === 'report') return 'markdown' as const;
  const mime = item.mime ?? inferMimeFromName(item.name);
  const isImage = item.is_image ?? isCatalogImage(item);
  const previewable = item.previewable ?? /\.(?:html?|svg)$/i.test(item.name);
  return filePreviewKind({ name: item.name, mime, previewable, is_image: isImage });
}

function apiKindFor(category: FilesCategoryTab): FileCatalogApiKind {
  if (category === 'ephemeral') return 'ephemeral';
  if (category === 'report') return 'report';
  return null;
}

const PAGE_LIMIT = 50;

export function fileCatalogPages(projectId: string, category: FilesCategoryTab, search = '') {
  const apiKind = apiKindFor(category);

  const options = search ? { q: search, category } : { kind: apiKind };
  const initial = projectFileCatalogQuery(projectId, { ...options, limit: PAGE_LIMIT });
  return infiniteQueryOptions({
    queryKey: [...initial.queryKey, 'pages'],
    enabled: Boolean(projectId),
    initialPageParam: null as string | null,
    queryFn: ({ pageParam, signal }) => projectFileCatalogQuery(projectId, {
      ...options, cursor: pageParam, limit: PAGE_LIMIT,
    }).queryFn({ signal }),
    getNextPageParam: page => page.next_cursor,
  });
}

export function useProjectFileCatalog(projectId: string, category: FilesCategoryTab, search = '') {
  const client = useQueryClient();
  const query = useInfiniteQuery(fileCatalogPages(projectId, category, search));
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
    total: firstPage?.total,
    counts: firstPage?.counts,
    isPending: query.isPending,
    error: query.error,
    hasMore: query.hasNextPage,
    loadingMore: query.isFetchingNextPage,
    loadMore: query.fetchNextPage,
    invalidate,
  };
}
