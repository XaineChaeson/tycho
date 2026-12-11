import { useQueries } from '@tanstack/react-query';
import { api, ApiError } from '@/lib/api';
import { PAGE } from '@/lib/queries';
import type { WikiPageDetail } from '@/lib/types';
import { wikiPageIndex } from './wiki-link-resolver';

export function wikiPageQuery(vault: string, id: string, commit: string | null, agent?: string | null) {
  const params = new URLSearchParams({page_id:id});
  if (commit) params.set('commit', commit);
  if (agent) params.set('project_id', agent);
  return {
    queryKey:[PAGE, 'v1-wiki-page', vault, agent ?? '', id, commit ?? ''],
    queryFn:({signal}: {signal:AbortSignal}) => api<WikiPageDetail>('/api/wiki/vaults/' + encodeURIComponent(vault) + '/page?' + params, {signal}),
    retry:false,
  };
}

// Only the page endpoint can resolve an identity at an older commit. Keep the project
// on every read and try the canonical file path only after a confirmed missing identity.
export function useFrozenLinkIndex(detail: WikiPageDetail | undefined, vault: string, commit: string | null, agent?: string | null) {
  const targets = commit && detail ? [...new Set([...detail.links, ...detail.backlinks].map(id => id.replace(/^\/+/, '')))] : [];
  const results = useQueries({queries:targets.map(target => {
    const query = wikiPageQuery(vault, target, commit, agent);
    return {...query, queryKey:[...query.queryKey, 'link'],
      queryFn:async (ctx: {signal:AbortSignal}) => {
        try { return await query.queryFn(ctx); }
        catch (error) {
          if (!(error instanceof ApiError && error.status === 404) || /\.md$/i.test(target)) throw error;
          return wikiPageQuery(vault, target + '.md', commit, agent).queryFn(ctx);
        }
      },
    };
  })});
  const index = wikiPageIndex(results.flatMap(result => result.data ? [result.data] : []));
  const unverified = new Set<string>();
  results.forEach((result, i) => {
    if (result.data) index.set(targets[i]!, result.data);
    else if (result.isPending || !(result.error instanceof ApiError && [400,403,404].includes(result.error.status))) {
      unverified.add(targets[i]!);
    }
  });
  return {index, unverified};
}
