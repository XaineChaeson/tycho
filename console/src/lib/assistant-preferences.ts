import type { ContextWikiPage } from '@shared/collaboration';
import type { QueryClient } from '@tanstack/react-query';
import { t } from '@shared/i18n.ts';
import { withWikiFrontmatter } from '@shared/wiki.ts';
import { api, post } from './api';
import { projectCollaborationQuery } from './queries';
import type { WikiPageDetail } from './types';

export type PreferencePage = {
  projectId: string;
  path: string;
  vaultId: string;
  vaultName: string;
  commit: string;
  pinned: boolean;
  writable: boolean;
  pages: ContextWikiPage[];
  page: WikiPageDetail | null;
};
type PreferenceAccess = { target: PreferencePage; problem?: never; choices?: never }
  | { target?: never; problem: string; choices?: {id:string; name:string}[] };

export async function readPreferences(client: QueryClient, projectId: string, vaultId?: string): Promise<PreferenceAccess> {
  const access = await client.fetchQuery({...projectCollaborationQuery(projectId), staleTime: 0});
  const path = 'projects/' + projectId + '/assistant.md';
  const candidates = (access.wiki_vaults ?? []).map(vault => {
    const pages = [...vault.resident, ...vault.on_demand_pages, ...vault.deprecated_pages];
    return {vault, pages, page:pages.find(page => page.path === path)};
  });
  const existing = candidates.filter(({page}) => page);
  const rooms = candidates.filter(({vault}) => vault.own_room_writable);
  const writable = rooms.filter(({vault}) => !vault.grant.pinned_commit);
  const choices = existing.length ? existing : writable.length ? writable : rooms;
  const chosen = choices.find(({vault}) => vault.id === vaultId)
    ?? choices.find(({vault}) => vault.is_default) ?? (choices.length === 1 ? choices[0] : undefined);
  if (!chosen) return choices.length
    ? {problem:t('proj.pref.chooseVault'), choices:choices.map(({vault})=>({id:vault.id,name:vault.name}))}
    : {problem:t('proj.pref.noVault')};
  const {vault, page} = chosen;
  const commit = vault.effective_commit;
  if (!commit || vault.page_count === null) return {problem: t('proj.pref.noVersion')};
  const params = new URLSearchParams({page_id: page?.page_id ?? '', project_id: projectId, commit});
  return {target: { projectId, path, pages:chosen.pages, vaultId: vault.id, vaultName: vault.name, commit,
    pinned: Boolean(vault.grant.pinned_commit), writable:vault.own_room_writable,
    page: page ? await api<WikiPageDetail>('/api/wiki/vaults/' + encodeURIComponent(vault.id) + '/page?' + params) : null }};
}

export const preferencesQuery = (projectId: string, vaultId?: string) => ({
  queryKey: ['assistant-preferences', projectId, vaultId],
  queryFn: ({client}: {client: QueryClient}) => readPreferences(client, projectId, vaultId),
});

export async function writePreferences(target: PreferencePage, body: string, operationKey: string) {
  if (!target.writable) throw new Error(t('proj.pref.noVault'));
  if (target.pinned) throw new Error(t('proj.pref.pinned'));
  if (target.page?.status === 'deprecated') throw new Error(t('proj.pref.retired'));
  const header = withWikiFrontmatter('', target.page ? {loading:'resident'} : {title:t('proj.pref.title'), loading:'resident'});
  return post<{commit: string}>('/api/wiki/vaults/' + encodeURIComponent(target.vaultId) + '/pages', {
    project_id: target.projectId, path: target.path, new_content: header + body, operation_key: operationKey,
    base_commit: target.commit, base_content_sha256: target.page?.content_sha256 ?? null,
    base_mutation_version: target.page ? target.page.mutation_version ?? undefined : 0,
  });
}

export function preferenceOperationKey() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
}

export function rememberPreferenceDraft(projectId: string, value: string | null) {
  try {
    const key = 'tycho.assistant.preferences.' + projectId;
    if (value === null) sessionStorage.removeItem(key);
    else sessionStorage.setItem(key, value);
  } catch { /* The active form still holds the draft when storage is unavailable. */ }
}

export function savedPreferenceDraft(projectId: string) {
  try { return sessionStorage.getItem('tycho.assistant.preferences.' + projectId); }
  catch { return null; }
}
