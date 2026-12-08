import { useQuery, useQueryClient } from '@tanstack/react-query';
import { BookOpen, Menu as MenuIcon, Plus } from 'lucide-react';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import type { WikiPage } from '@shared/wiki.ts';
import { api, messageOf, post } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { PAGE, projectCollaborationQuery, projectsQuery, WIKI, wikiQuery } from '@/lib/queries';
import type { WikiVaultSummary } from '@/lib/types';
import { cn } from '@/lib/utils';
import { useV1Agent } from '../agent-workspace.tsx';
import { moveTabFocus, V1Button, V1Empty } from '../primitives.tsx';
import { MobileQuotaButton, useV1MobileNav } from '../mobile-nav.tsx';
import { KnowledgeNav } from './knowledge-nav.tsx';
import { WikiAccessPane } from './access-pane.tsx';
import { WikiAuditFeedPane } from './audit-feed.tsx';
import { WikiContextBudgetBar } from './context-budget-bar.tsx';
import { WikiDocsPane } from './docs-pane.tsx';
import { WikiPatrolPane } from './patrol-pane.tsx';

type WikiTabId = 'docs' | 'audit' | 'access' | 'patrol';

function AddVaultDialog({
  open,
  onClose,
  onCreated,
}: {
  open: boolean;
  onClose: () => void;
  onCreated: (vaultId: string) => Promise<void>;
}) {
  const { t } = useI18n();
  const titleId = useId();
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const cancelRef = useRef<HTMLButtonElement | null>(null);
  const [name, setName] = useState('');
  const [sourceMode, setSourceMode] = useState<'remote' | 'local'>('remote');
  const [remoteUrl, setRemoteUrl] = useState('');
  const [repoPath, setRepoPath] = useState('');
  const [branch, setBranch] = useState('main');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const el = dialogRef.current;
    if (!el) return;
    if (open) {
      if (!el.open) {
        if (typeof el.showModal === 'function') el.showModal();
        else el.setAttribute('open', '');
      }
      cancelRef.current?.focus();
    } else if (el.open || el.hasAttribute('open')) {
      if (typeof el.close === 'function') el.close();
      else el.removeAttribute('open');
    }
  }, [open]);

  async function handleSubmit(): Promise<void> {
    if (busy || !name.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const body = sourceMode === 'remote'
        ? { name: name.trim(), remote_url: remoteUrl.trim(), branch: branch.trim() || 'main', auto_sync: true }
        : { name: name.trim(), repo_path: repoPath.trim(), branch: branch.trim() || 'main', auto_sync: true };
      const res = await post<{ vault: { id: string } }>('/api/wiki/vaults', body);
      setName('');
      setRemoteUrl('');
      setRepoPath('');
      onClose();
      await onCreated(res.vault.id);
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={titleId}
      className="v1-dialog"
      onCancel={(event) => { if (busy) event.preventDefault(); else onClose(); }}
      onClose={(event) => {
        event.currentTarget.returnValue = '';
        if (open) onClose();
      }}
    >
      <div className="flex flex-col gap-3.5 p-5">
        <div className="flex flex-col gap-1">
          <h2 id={titleId} className="text-sm font-semibold text-[var(--fg-primary)]">
            {t('v1b3.wiki.addVaultTitle')}
          </h2>
          <p className="text-xs text-[var(--fg-secondary)]">{t('v1b3.wiki.addVaultDesc')}</p>
        </div>

        {error ? (
          <p role="alert" className="rounded-[var(--radius-v1-xs)] bg-[var(--state-failed-soft)] px-2.5 py-1.5 text-xs text-[var(--state-failed)]">
            {error}
          </p>
        ) : null}

        <div className="flex flex-col gap-2.5 text-xs">
          <div className="flex flex-col gap-1">
            <label htmlFor="v1-vault-name" className="text-[var(--fg-secondary)]">{t('know.wiki.fieldName')}</label>
            <input
              id="v1-vault-name"
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={t('know.wiki.fieldNamePlaceholder')}
              autoComplete="off"
              className="h-8 rounded-[var(--radius-v1-sm)] border border-[var(--border-input)] bg-[var(--surface-subtle)] px-2.5 text-xs text-[var(--fg-primary)]"
            />
          </div>

          <div className="flex gap-1.5">
            <V1Button size="xs" variant={sourceMode === 'remote' ? 'primary' : 'secondary'} onClick={() => setSourceMode('remote')}>
              {t('know.wiki.sourceModeGithub')}
            </V1Button>
            <V1Button size="xs" variant={sourceMode === 'local' ? 'primary' : 'secondary'} onClick={() => setSourceMode('local')}>
              {t('know.wiki.sourceModeLocal')}
            </V1Button>
          </div>

          {sourceMode === 'remote' ? (
            <div className="flex flex-col gap-1">
              <label htmlFor="v1-vault-remote" className="text-[var(--fg-secondary)]">{t('know.wiki.fieldRemoteUrl')}</label>
              <input
                id="v1-vault-remote"
                type="text"
                value={remoteUrl}
                onChange={(e) => setRemoteUrl(e.target.value)}
                placeholder="owner/repo"
                autoComplete="off"
                spellCheck={false}
                className="h-8 rounded-[var(--radius-v1-sm)] border border-[var(--border-input)] bg-[var(--surface-subtle)] px-2.5 font-mono text-xs text-[var(--fg-primary)]"
              />
            </div>
          ) : (
            <div className="flex flex-col gap-1">
              <label htmlFor="v1-vault-path" className="text-[var(--fg-secondary)]">{t('know.wiki.fieldRepoPath')}</label>
              <input
                id="v1-vault-path"
                type="text"
                value={repoPath}
                onChange={(e) => setRepoPath(e.target.value)}
                placeholder="/srv/wiki/ops"
                autoComplete="off"
                spellCheck={false}
                className="h-8 rounded-[var(--radius-v1-sm)] border border-[var(--border-input)] bg-[var(--surface-subtle)] px-2.5 font-mono text-xs text-[var(--fg-primary)]"
              />
            </div>
          )}

          <div className="flex flex-col gap-1">
            <label htmlFor="v1-vault-branch" className="text-[var(--fg-secondary)]">{t('know.wiki.fieldBranch')}</label>
            <input
              id="v1-vault-branch"
              type="text"
              value={branch}
              onChange={(e) => setBranch(e.target.value)}
              autoComplete="off"
              spellCheck={false}
              className="h-8 rounded-[var(--radius-v1-sm)] border border-[var(--border-input)] bg-[var(--surface-subtle)] px-2.5 font-mono text-xs text-[var(--fg-primary)]"
            />
          </div>
        </div>

        <div className="mt-1 flex items-center justify-end gap-2">
          <V1Button ref={cancelRef} size="sm" variant="secondary" autoFocus disabled={busy} onClick={onClose}>
            {t('common.cancel')}
          </V1Button>
          <V1Button
            size="sm"
            variant="primary"
            disabled={busy || !name.trim() || (sourceMode === 'remote' ? !remoteUrl.trim() : !repoPath.trim())}
            onClick={() => void handleSubmit()}
          >
            {busy ? t('common.saving') : t('v1b3.wiki.addVaultSubmit')}
          </V1Button>
        </div>
      </div>
    </dialog>
  );
}

export default function V1WikiPage() {
  const { t } = useI18n();
  const mobileNav = useV1MobileNav();
  const client = useQueryClient();
  const [params, setParams] = useSearchParams();
  const [addVaultOpen, setAddVaultOpen] = useState(false);

  const { data: wikiPage, isPending: wikiPending, error: wikiError } = useQuery(wikiQuery);
  const { data: allProjects = [] } = useQuery(projectsQuery);

  const vaults = wikiPage?.vaults ?? [];
  const agents = useMemo(() => {
    if (allProjects.length > 0) return allProjects.map((p) => ({ id: p.id, name: p.name }));
    return wikiPage?.projects ?? [];
  }, [allProjects, wikiPage?.projects]);

  const agentNames = useMemo(
    () => new Map<string, string>(agents.map((a) => [a.id, a.name])),
    [agents],
  );

  const vaultParam = params.get('vault');
  const selectedVault: WikiVaultSummary | null = useMemo(() => {
    if (vaultParam) {
      const exact = vaults.find((v) => v.id === vaultParam);
      return exact ?? null;
    }
    return vaults.find((v) => v.is_default) ?? vaults[0] ?? null;
  }, [vaultParam, vaults]);

  const rawTab = params.get('tab');
  const activeTab: WikiTabId = rawTab === 'audit' || rawTab === 'access' || rawTab === 'patrol' ? rawTab : 'docs';
  const selectedPageId = params.get('page');
  const commit = params.get('commit');
  const needsCurrentIndex = activeTab === 'docs' && !(commit && selectedPageId);

  const pagesQuery = useQuery({
    queryKey: [PAGE, 'v1-wiki-pages', selectedVault?.id ?? ''],
    queryFn: async ({ signal }) => {
      const res = await api<{ pages: WikiPage[] }>(
        `/api/wiki/vaults/${encodeURIComponent(selectedVault!.id)}/pages`,
        { signal },
      );
      return res.pages;
    },
    enabled: Boolean(selectedVault?.id),
    retry: false,
  });

  function updateParams(patchMap: Record<string, string | null>): void {
    const next = new URLSearchParams(params);
    for (const [k, v] of Object.entries(patchMap)) {
      if (!v) next.delete(k);
      else next.set(k, v);
    }
    setParams(next, { replace: true });
  }

  async function invalidateWiki(): Promise<void> {
    await Promise.all([
      client.invalidateQueries({ queryKey: WIKI }),
      selectedVault ? client.invalidateQueries({ queryKey: [PAGE, 'v1-wiki-pages', selectedVault.id] }) : Promise.resolve(),
      selectedVault ? client.invalidateQueries({ queryKey: [PAGE, 'v1-wiki-page', selectedVault.id] }) : Promise.resolve(),
    ]);
  }

  const tabs: readonly { id: WikiTabId; label: string }[] = [
    { id: 'docs', label: t('v1b3.wiki.tabDocs') },
    { id: 'audit', label: t('v1b3.wiki.tabAudit') },
    { id: 'access', label: t('v1b3.wiki.tabAccess') },
    { id: 'patrol', label: t('v1b3.wiki.tabPatrol') },
  ];

  const tabBar = (
    <div
      role="tablist" onKeyDown={moveTabFocus}
      aria-label={t('v1b3.wiki.tabsAria')}
      className="flex h-full min-w-0 items-stretch gap-0.5 overflow-x-auto [scrollbar-width:none]"
    >
      {tabs.map((tab) => {
        const active = activeTab === tab.id;
        return (
          <button
            key={tab.id}
            type="button"
            role="tab"
            aria-selected={active} tabIndex={active ? 0 : -1}
            onClick={() => updateParams({ tab: tab.id === 'docs' ? null : tab.id })}
            className={cn(
              'relative inline-flex h-full flex-none cursor-pointer items-center px-2.5 text-[12.5px] whitespace-nowrap transition-[color] duration-[75ms]',
              active
                ? 'font-medium text-[var(--fg-primary)] after:absolute after:inset-x-0 after:bottom-0 after:border-b-[1.5px] after:border-[var(--fg-primary)]'
                : 'text-[var(--fg-secondary)] hover:text-[var(--fg-primary)]',
            )}
          >
            {tab.label}
          </button>
        );
      })}
    </div>
  );

  return (
    <div data-slot="v1-wiki-page" data-wiki-mode="global" className="flex min-h-0 min-w-0 flex-1 flex-col overflow-clip bg-[var(--surface-primary)]">
      <header
        data-slot="v1-topbar"
        className="flex h-12 flex-none items-center justify-between gap-3 border-b border-[var(--border-subtle)] px-4"
      >
        <div className="flex h-full min-w-0 items-center gap-3">
          <button
            type="button"
            onClick={mobileNav.openDrawer}
            aria-label={t('v1.shell.openNav')}
            className="inline-flex size-7 flex-none cursor-pointer items-center justify-center rounded-[var(--radius-v1-sm)] text-[var(--fg-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--fg-primary)] shell:hidden"
          >
            <MenuIcon className="size-4" strokeWidth={1.65} aria-hidden="true" />
          </button>
        <MobileQuotaButton />
          <h1 className="flex-none text-[13.5px] font-semibold tracking-[-0.015em] text-[var(--fg-primary)]">
            {t('v1b3.wiki.title')}
          </h1>
          <KnowledgeNav />
        </div>

        <div className="flex flex-none items-center gap-2">
          {vaults.length > 1 && selectedVault ? (
            <select
              aria-label={t('v1b3.wiki.vaultSelectAria')}
              value={selectedVault.id}
              onChange={(event) => updateParams({ vault: event.target.value, page: null, commit: null })}
              className="h-7 max-w-[200px] rounded-[var(--radius-v1-sm)] border border-[var(--border-input)] bg-[var(--surface-subtle)] px-2 text-xs text-[var(--fg-primary)]"
            >
              {vaults.map((v) => (
                <option key={v.id} value={v.id}>{v.name}</option>
              ))}
            </select>
          ) : selectedVault ? (
            <span className="hidden text-xs text-[var(--fg-tertiary)] sm:inline">{selectedVault.name}</span>
          ) : null}

            <V1Button size="xs" variant="secondary" onClick={() => setAddVaultOpen(true)}>
              <Plus className="size-3" aria-hidden="true" />
              <span>{t('v1b3.wiki.addVaultBtn')}</span>
            </V1Button>
        </div>
      </header>

      <div className="h-10 flex-none border-b border-[var(--border-subtle)] px-3">{tabBar}</div>

      {/* Main Workspace Body */}
      {(wikiError || pagesQuery.error) && <p role="alert" className="px-4 py-2 text-xs">{t((wikiError && wikiPage) || pagesQuery.data ? 'w2.stale' : 'w2.loadError')} · {String(wikiError || pagesQuery.error)}</p>}
      {wikiPending || (needsCurrentIndex && selectedVault && pagesQuery.isPending) ? (
        <div role="status" className="flex min-h-0 flex-1 items-center justify-center text-xs text-[var(--fg-tertiary)]">
          {t('common.loading')}
        </div>
      ) : (wikiError && !wikiPage) || (needsCurrentIndex && pagesQuery.error && !pagesQuery.data) ? null : !selectedVault && vaultParam ? <V1Empty title={t('w2.missing')} /> : !selectedVault ? (
        <V1Empty
          icon={<BookOpen className="size-7" strokeWidth={1.4} />}
          title={t('v1b3.wiki.emptyVaultTitle')}
          description={t('v1b3.wiki.emptyVaultDesc')}
          action={(
            <V1Button size="sm" variant="primary" onClick={() => setAddVaultOpen(true)}>
              <Plus className="size-3.5" aria-hidden="true" />
              <span>{t('v1b3.wiki.addVaultBtn')}</span>
            </V1Button>
          )}
          className="my-auto"
        />
      ) : activeTab === 'docs' ? (
        <WikiDocsPane
          vault={selectedVault}
          pages={pagesQuery.data ?? []}
          selectedPageId={selectedPageId}
          commit={commit}
          agentNames={agentNames}
          onSelectPage={(pageId) => updateParams({ page: pageId })}
        />
      ) : activeTab === 'audit' ? (
        <WikiAuditFeedPane
          vault={selectedVault}
          agentNames={agentNames}
          onMutated={invalidateWiki}
        />
      ) : activeTab === 'access' ? (
        <WikiAccessPane
          key={selectedVault.id}
          pages={pagesQuery.data}
          vault={selectedVault}
          agents={agents}
          agentNames={agentNames}
          onMutated={invalidateWiki}
        />
      ) : (
        <WikiPatrolPane
          key={selectedVault.id}
          onRemoved={async () => {
            updateParams({ vault: null, page: null, commit: null, tab: null });
            await invalidateWiki();
          }}
          vault={selectedVault}
          onJumpToPage={(pageId) => updateParams({ tab: null, page: pageId })}
          onMutated={invalidateWiki}
        />
      )}

      <AddVaultDialog
        open={addVaultOpen}
        onClose={() => setAddVaultOpen(false)}
        onCreated={async (id) => {
          await invalidateWiki();
          updateParams({ vault: id, page: null });
        }}
      />
    </div>
  );
}

export function V1ProjectWikiRoomPage() {
  const { agentId, agent, leads } = useV1Agent();
  const { t } = useI18n();
  const [params, setParams] = useSearchParams();
  const access = useQuery(projectCollaborationQuery(agentId));
  const vaults = access.data?.wiki_vaults ?? [];
  const vault = params.has('vault') ? vaults.find(v => v.id === params.get('vault'))
    : vaults.find(v => v.is_default) ?? vaults[0];
  const pages = useMemo(() => vault ? [...vault.resident, ...vault.on_demand_pages, ...(vault.deprecated_pages ?? [])] : [], [vault]);
  const agentNames = useMemo(() => new Map([[agentId, agent?.name ?? '']]), [agentId, agent?.name]);
  const setPage = (page: string) => {
    const next = new URLSearchParams(params);
    next.set('page', page);
    setParams(next);
  };
  return <div data-slot="v1-wiki-page" data-wiki-mode="agent" className="flex min-h-0 min-w-0 flex-1 flex-col">
    <header className="flex h-12 flex-none items-center justify-between gap-3 border-b border-[var(--border-subtle)] px-4 text-xs">
      {vaults.length > 1 ? <select aria-label={t('v1b3.wiki.vaultSelectAria')} value={vault?.id ?? ''}
        onChange={e => setParams({vault:e.target.value})}>
        {vaults.map(v => <option value={v.id} key={v.id}>{v.name}</option>)}
      </select> : <span>{vault?.name}</span>}
      <Link to="/wiki" className="text-[var(--fg-secondary)] hover:underline">{t('know.memory.manageGlobal')} ↗</Link>
    </header>
    <WikiContextBudgetBar key={agentId} vaultId={vault?.id} agentId={agentId} leads={leads} />
    {access.error && <p role="alert" className="p-4 text-xs">{access.error.message}</p>}
    {vault ? <>
      {vault.page_count === null && <p role="status" className="px-4 py-2 text-xs">{t('know.memory.directoryUnavailable')}</p>}
      <WikiDocsPane key={agentId + vault.id} vault={vault} pages={pages} selectedPageId={params.get('page')}
        commit={params.get('commit') ?? vault.effective_commit} agentId={agentId} agentNames={agentNames} onSelectPage={setPage} />
    </> : access.isPending ? <p role="status" className="p-4 text-xs">{t('common.loading')}</p>
      : !access.error && <V1Empty title={t(params.has('vault') ? 'w2.missing' : 'v1b3.wiki.emptyVaultTitle')} />}
  </div>;
}
