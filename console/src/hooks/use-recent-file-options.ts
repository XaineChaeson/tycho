import { useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';
import { recentFiles } from '@/lib/file-reference';
import { projectFileCatalogQuery } from '@/v1/queries';

// Search the names the Host stores and the human-readable names on the
// recent rows. A screenshot shown as a time-labelled image may be stored as image.png.
export function useRecentFileOptions(project: string, search: string, enabled: boolean) {
  const recent = useQuery({ ...projectFileCatalogQuery(project, { limit: 50 }), enabled, retry: false });
  const matches = useQuery({ ...projectFileCatalogQuery(project, { q: search, limit: 50 }), enabled: enabled && Boolean(search), retry: false });
  const data = useMemo(() => {
    const rows = new Map([...recent.data?.items ?? [], ...matches.data?.items ?? []].map(item => [item.id, item]));
    return recentFiles([...rows.values()]);
  }, [recent.data, matches.data]);
  return { data, isPending: recent.isPending || Boolean(search && matches.isPending), isError: recent.isError || matches.isError, error: recent.error ?? matches.error };
}
