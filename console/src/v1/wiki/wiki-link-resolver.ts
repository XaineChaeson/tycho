import { slugifyWikiHeading, wikiPathRoom } from '@shared/wiki';
import { t } from '@shared/i18n';
import type { WikiLinkResolver } from '@/components/markdown';
import { humanizeDisplayPath } from '../primitives';
import { formatWikiPathForUi, type WikiTreePage } from './wiki-helpers';

export function wikiPageIndex(pages: readonly WikiTreePage[]) {
  const index = new Map<string, WikiTreePage>();
  for (const page of pages) {
    if (!index.has(page.title)) index.set(page.title, page);
  }
  for (const page of pages) {
    index.set(page.path.replace(/^\/+/, '').replace(/\.md$/i, ''), page);
    index.set(page.path.replace(/^\/+/, ''), page);
  }
  for (const page of pages) index.set(page.page_id, page);
  return index;
}

export function makeWikiLinkResolver(options: {
  index: ReadonlyMap<string, WikiTreePage>;
  vault: string;
  agentId?: string | null;
  commit: string | null;
  names: ReadonlyMap<string, string>;
  unverified?: ReadonlySet<string>;
}): WikiLinkResolver {
  const {index, vault, agentId, commit, names} = options;
  const base = agentId ? '/agents/' + encodeURIComponent(agentId) + '/wiki' : '/wiki';
  return ({target, alias, section}) => {
    const key = target.replace(/^\/+/, '');
    const stem = key.replace(/\.md$/i, '');
    const found = index.get(key) ?? index.get(stem);
    const title = found?.title;
    const room = wikiPathRoom(stem);
    const fallback = room && names.has(room)
      ? formatWikiPathForUi(stem, names)
      : humanizeDisplayPath(stem.split('/').at(-1) || stem);
    const readable = title ? formatWikiPathForUi(title, names) : fallback;
    const label = alias || (section ? readable + ' · ' + section : readable);
    if (!found && !options.unverified?.has(key)) {
      return {label, tone:'missing', hint:t('v1b3.wiki.lintCode.broken_link')};
    }
    const params = new URLSearchParams({vault, page:found?.page_id ?? key});
    if (commit) params.set('commit', commit);
    const fragment = section ? '#heading-' + encodeURIComponent(slugifyWikiHeading(section)) : '';
    const deprecated = found?.status === 'deprecated';
    const replacement = found?.superseded_by && index.get(found.superseded_by);
    return {label, to:base + '?' + params + fragment, tone:deprecated ? 'deprecated' : undefined,
      hint:deprecated ? (replacement ? t('v1b3.wiki.deprecatedBanner', {target:replacement.title}) : t('v1b3.wiki.deprecatedNoReplacement')) : undefined};
  };
}
