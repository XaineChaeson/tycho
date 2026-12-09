// Access & Grants tab for Console v1 Wiki:
// Manages vault default shared visibility (`granted_only` vs `all_projects`) and per-Agent read/write prefixes.
import { Shield, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { wikiPageReadableByProject, type WikiPage, type WikiDefaultAccess, type WikiGrant } from '@shared/wiki.ts';
import { del, messageOf, patch, post } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import type { WikiVaultSummary } from '@/lib/types';
import {
  humanizeDisplayPath,
  V1Badge,
  V1Button,
  V1ConfirmDialog,
  V1SectionLabel,
} from '../primitives.tsx';
import { formatWikiPathForUi, parsePrefixInput } from './wiki-helpers.ts';

interface AccessProps {
  vault: WikiVaultSummary;
  agents: readonly { id: string; name: string }[];
  agentNames: ReadonlyMap<string, string>;
  pages?: readonly WikiPage[];
  defaultAgentId?: string | null;
  onMutated: () => Promise<void>;
}

export function WikiAccessPane(props: AccessProps) {
  const [selected, setSelected] = useState(props.defaultAgentId ?? props.agents[0]?.id ?? '');
  return (
    <div data-slot="v1-wiki-access" className="min-h-0 flex-1 overflow-y-auto [scrollbar-gutter:stable] bg-[var(--surface-primary)]">
      <div className="grid w-full min-w-0 items-start gap-6 px-4 py-6 shell:px-8 xl:grid-cols-[minmax(0,2fr)_minmax(0,3fr)] xl:gap-10">
        <div className="min-w-0"><DefaultAccessPolicy vault={props.vault} onMutated={props.onMutated} /></div>
        <div className="min-w-0"><VaultAccessEditor key={selected} {...props} targetAgentId={selected} setTargetAgentId={setSelected} /></div>
      </div>
    </div>
  );
}

function DefaultAccessPolicy({vault, onMutated}: Pick<AccessProps, 'vault' | 'onMutated'>) {
  const { t } = useI18n();
  const [defaultAccess, setDefaultAccess] = useState<WikiDefaultAccess>(vault.default_access);
  const [defaultPrefixesText, setDefaultPrefixesText] = useState(vault.default_path_prefixes.join(', '));
  const [policyBusy, setPolicyBusy] = useState(false);

  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  async function handleSavePolicy(): Promise<void> {
    if (policyBusy) return;
    setPolicyBusy(true);
    setError(null);
    setNotice(null);
    try {
      await patch(`/api/wiki/vaults/${encodeURIComponent(vault.id)}`, {
        default_access: defaultAccess,
        default_path_prefixes: defaultAccess === 'all_projects' ? parsePrefixInput(defaultPrefixesText) : [],
      });
      setNotice(t('v1b3.wiki.accessSaved'));
      await onMutated();
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setPolicyBusy(false);
    }
  }

  return (
    <>
        {error ? (
          <p role="alert" className="mb-4 rounded-[var(--radius-v1-sm)] bg-[var(--state-failed-soft)] px-3 py-2 text-xs text-[var(--state-failed)]">
            {error}
          </p>
        ) : null}
        {notice ? (
          <p role="status" className="mb-4 rounded-[var(--radius-v1-sm)] bg-[var(--state-success-soft)] px-3 py-2 text-xs text-[var(--state-success)]">
            {notice}
          </p>
        ) : null}

        <section className="flex flex-col gap-4 pb-6">
          <div className="flex flex-col gap-1">
            <h2 className="text-sm font-semibold text-[var(--fg-primary)]">{t('v1b3.wiki.accessPolicyTitle')}</h2>
            <p className="text-xs text-[var(--fg-secondary)]">{t('v1b3.wiki.accessPolicyDesc')}</p>
          </div>

          <div className="flex flex-wrap gap-2" role="radiogroup" aria-label={t('v1b3.wiki.accessPolicyTitle')}>
            {(['granted_only', 'all_projects'] as const).map((mode) => {
              const selected = defaultAccess === mode;
              return (
                <button
                  key={mode}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  onClick={() => setDefaultAccess(mode)}
                  className={
                    selected
                      ? 'cursor-pointer rounded-[var(--radius-v1-sm)] border border-[var(--fg-primary)] bg-[var(--bg-active)] px-3 py-1.5 text-xs font-medium text-[var(--fg-primary)]'
                      : 'cursor-pointer rounded-[var(--radius-v1-sm)] border border-[var(--border-input)] bg-[var(--surface-subtle)] px-3 py-1.5 text-xs text-[var(--fg-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--fg-primary)]'
                  }
                >
                  {mode === 'granted_only' ? t('v1b3.wiki.accessGrantedOnly') : t('v1b3.wiki.accessAllAgents')}
                </button>
              );
            })}
          </div>

          {defaultAccess === 'all_projects' ? (
            <div className="flex flex-col gap-1.5">
              <label htmlFor="wiki-default-prefixes" className="text-xs text-[var(--fg-secondary)]">
                {t('v1b3.wiki.accessDefaultPrefixes')}
              </label>
              <input
                id="wiki-default-prefixes"
                type="text"
                value={defaultPrefixesText}
                onChange={(event) => setDefaultPrefixesText(event.target.value)}
                placeholder={t('v1b3.wiki.accessDefaultPrefixesPlaceholder')}
                autoComplete="off"
                className="h-8 rounded-[var(--radius-v1-sm)] border border-[var(--border-input)] bg-[var(--surface-subtle)] px-2.5 font-mono text-xs text-[var(--fg-primary)] placeholder:text-[var(--fg-tertiary)]"
              />
            </div>
          ) : null}

          <div>
            <V1Button size="sm" variant="primary" disabled={policyBusy} onClick={() => void handleSavePolicy()}>
              {policyBusy ? t('common.saving') : t('common.save')}
            </V1Button>
          </div>
        </section>

    </>
  );
}

function VaultAccessEditor({vault, agents, agentNames, pages, onMutated, targetAgentId, setTargetAgentId}:
  AccessProps & { targetAgentId: string; setTargetAgentId: (id: string) => void }) {
  const { t } = useI18n();

  // Per-agent grant upsert draft
  const existing = vault.grants.find(grant => grant.project_id === targetAgentId);
  const [readMode, setReadMode] = useState<'dir' | 'all'>(existing?.path_prefixes.length === 0 ? 'all' : 'dir');
  const [readPrefixesText, setReadPrefixesText] = useState(existing?.path_prefixes.join(', ') ?? '');
  const [writePrefixesText, setWritePrefixesText] = useState(existing?.write_path_prefixes.join(', ') ?? '');
  const [pinnedCommit, setPinnedCommit] = useState(existing?.pinned_commit ?? '');
  const [grantBusy, setGrantBusy] = useState(false);

  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [revokeTarget, setRevokeTarget] = useState<WikiGrant | null>(null);

  const prefixes = parsePrefixInput(readPrefixesText);
  const matching = pages?.filter(page => (readMode === 'all' || prefixes.length > 0)
    && wikiPageReadableByProject(page, targetAgentId, readMode === 'all' ? [] : prefixes));
  async function handleSaveGrant(): Promise<void> {
    if (!targetAgentId || grantBusy) return;
    const parsedRead = readMode === 'all' ? [] : parsePrefixInput(readPrefixesText);
    if (readMode === 'dir' && parsedRead.length === 0) {
      setError(t('v1b3.wiki.accessDirRequired'));
      return;
    }
    setGrantBusy(true);
    setError(null);
    setNotice(null);
    try {
      await post(`/api/wiki/vaults/${encodeURIComponent(vault.id)}/grants`, {
        project_id: targetAgentId,
        pinned_commit: pinnedCommit.trim() || null,
        path_prefixes: parsedRead,
        write_path_prefixes: parsePrefixInput(writePrefixesText),
      });
      setNotice(t('v1b3.wiki.accessSaved'));
      await onMutated();
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setGrantBusy(false);
    }
  }

  async function handleConfirmRevoke(): Promise<void> {
    if (!revokeTarget || grantBusy) return;
    setGrantBusy(true);
    setError(null);
    setNotice(null);
    try {
      await del(`/api/wiki/vaults/${encodeURIComponent(vault.id)}/grants/${encodeURIComponent(revokeTarget.project_id)}`);
      setRevokeTarget(null);
      await onMutated();
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setGrantBusy(false);
    }
  }

  return (
    <>
        {error ? (
          <p role="alert" className="mb-4 rounded-[var(--radius-v1-sm)] bg-[var(--state-failed-soft)] px-3 py-2 text-xs text-[var(--state-failed)]">
            {error}
          </p>
        ) : null}
        {notice ? (
          <p role="status" className="mb-4 rounded-[var(--radius-v1-sm)] bg-[var(--state-success-soft)] px-3 py-2 text-xs text-[var(--state-success)]">
            {notice}
          </p>
        ) : null}

        {/* Section 2: Agent Read & Write Grants */}
        <section className="flex min-w-0 flex-col gap-5 wrap-anywhere">
          <div className="flex flex-col gap-1">
            <h2 className="text-sm font-semibold text-[var(--fg-primary)]">{t('v1b3.wiki.accessGrantsTitle')}</h2>
            <p className="text-xs text-[var(--fg-secondary)]">{t('v1b3.wiki.accessGrantsDesc')}</p>
          </div>

          {/* Existing grants list */}
          {vault.grants.length > 0 ? (
            <div className="flex flex-col divide-y divide-[var(--border-subtle)] border-y border-[var(--border-subtle)]">
              {vault.grants.map((grant) => {
                const name = agentNames.get(grant.project_id) ?? `#${grant.project_id.slice(-4).toLowerCase()}`;
                return (
                  <div key={grant.project_id} className="flex flex-wrap items-center justify-between gap-3 py-2.5 text-xs">
                    <div className="flex min-w-0 flex-col gap-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <Shield className="size-3.5 text-[var(--fg-tertiary)]" aria-hidden="true" />
                        <span className="font-medium text-[var(--fg-primary)]">{name}</span>
                        {grant.path_prefixes.length === 0 ? (
                          <V1Badge tone="neutral">{t('v1b3.wiki.accessReadAllShared')}</V1Badge>
                        ) : (
                          <span className="font-mono text-[11px] text-[var(--fg-secondary)]">
                            {grant.path_prefixes.map(path => formatWikiPathForUi(path, agentNames)).join(', ')}
                          </span>
                        )}
                        {grant.write_path_prefixes.length > 0 ? (
                          <V1Badge tone="success">
                            W: {grant.write_path_prefixes.map(path => formatWikiPathForUi(path, agentNames)).join(', ')}
                          </V1Badge>
                        ) : null}
                        {grant.pinned_commit ? (
                          <span className="font-mono text-[10.5px] text-[var(--fg-tertiary)]">
                            @{grant.pinned_commit.slice(0, 7)}
                          </span>
                        ) : null}
                      </div>
                    </div>
                    <div className="flex flex-none items-center gap-1">
                      <V1Button
                        size="xs"
                        variant="ghost"
                        onClick={() => setTargetAgentId(grant.project_id)}
                      >
                        {t('common.edit')}
                      </V1Button>
                      <V1Button
                        size="icon"
                        variant="ghost"
                        className="size-6 text-[var(--fg-tertiary)] hover:text-[var(--state-failed)]"
                        aria-label={t('v1b3.wiki.accessRevokeGrant')}
                        onClick={() => setRevokeTarget(grant)}
                      >
                        <Trash2 className="size-3.5" aria-hidden="true" />
                      </V1Button>
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            <p className="text-xs text-[var(--fg-tertiary)]">{t('v1b3.wiki.accessEmptyGrants')}</p>
          )}

          {/* Upsert grant form */}
          <div className="flex flex-col gap-3 rounded-[var(--radius-v1-md)] border border-[var(--border-subtle)] bg-[var(--surface-subtle)] p-4">
            <V1SectionLabel>{t('v1b3.wiki.accessSaveGrant')}</V1SectionLabel>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="flex flex-col gap-1">
                <label htmlFor="wiki-grant-agent" className="text-xs text-[var(--fg-secondary)]">
                  {t('v1b3.wiki.accessAgentLabel')}
                </label>
                <select
                  id="wiki-grant-agent"
                  value={targetAgentId}
                  onChange={(event) => setTargetAgentId(event.target.value)}
                  className="h-8 rounded-[var(--radius-v1-sm)] border border-[var(--border-input)] bg-[var(--surface-primary)] px-2 text-xs text-[var(--fg-primary)]"
                >
                  <option value="">{t('v1b3.wiki.accessAgentPlaceholder')}</option>
                  {agents.map((a) => (
                    <option key={a.id} value={a.id}>{a.name}</option>
                  ))}
                </select>
              </div>

              <div className="flex flex-col gap-1">
                <label htmlFor="wiki-grant-readmode" className="text-xs text-[var(--fg-secondary)]">
                  {t('v1b3.wiki.accessReadModeLabel')}
                </label>
                <select
                  id="wiki-grant-readmode"
                  value={readMode}
                  onChange={(event) => setReadMode(event.target.value === 'all' ? 'all' : 'dir')}
                  className="h-8 rounded-[var(--radius-v1-sm)] border border-[var(--border-input)] bg-[var(--surface-primary)] px-2 text-xs text-[var(--fg-primary)]"
                >
                  <option value="dir">{t('v1b3.wiki.accessReadByDir')}</option>
                  <option value="all">{t('v1b3.wiki.accessReadAllShared')}</option>
                </select>
              </div>
            </div>

            {readMode === 'dir' ? (
              <div className="flex flex-col gap-1">
                <label htmlFor="wiki-grant-read-prefixes" className="text-xs text-[var(--fg-secondary)]">
                  {t('v1b3.wiki.accessReadPrefixes')}
                </label>
                <input
                  id="wiki-grant-read-prefixes"
                  type="text"
                  value={readPrefixesText}
                  onChange={(event) => setReadPrefixesText(event.target.value)}
                  placeholder="env/, playbooks/"
                  autoComplete="off"
                  className="h-8 rounded-[var(--radius-v1-sm)] border border-[var(--border-input)] bg-[var(--surface-primary)] px-2.5 font-mono text-xs text-[var(--fg-primary)]"
                />
              </div>
            ) : null}

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="flex flex-col gap-1">
                <label htmlFor="wiki-grant-write-prefixes" className="text-xs text-[var(--fg-secondary)]">
                  {t('v1b3.wiki.accessWritePrefixes')}
                </label>
                <input
                  id="wiki-grant-write-prefixes"
                  type="text"
                  value={writePrefixesText}
                  onChange={(event) => setWritePrefixesText(event.target.value)}
                  placeholder="env/"
                  autoComplete="off"
                  className="h-8 rounded-[var(--radius-v1-sm)] border border-[var(--border-input)] bg-[var(--surface-primary)] px-2.5 font-mono text-xs text-[var(--fg-primary)]"
                />
                <span className="text-[11px] text-[var(--fg-tertiary)]">{t('v1b3.wiki.accessWriteHint')}</span>
              </div>

              <div className="flex flex-col gap-1">
                <label htmlFor="wiki-grant-commit" className="text-xs text-[var(--fg-secondary)]">
                  {t('v1b3.wiki.accessPinnedCommit')}
                </label>
                <input
                  id="wiki-grant-commit"
                  type="text"
                  value={pinnedCommit}
                  onChange={(event) => setPinnedCommit(event.target.value)}
                  placeholder="HEAD"
                  autoComplete="off"
                  spellCheck={false}
                  className="h-8 rounded-[var(--radius-v1-sm)] border border-[var(--border-input)] bg-[var(--surface-primary)] px-2.5 font-mono text-xs text-[var(--fg-primary)]"
                />
              </div>
            </div>

            <details className="text-xs text-[var(--fg-secondary)]">
              <summary className="cursor-pointer">{t('w2.wiki.matches', {count: matching?.length ?? '—'})}</summary>
              <ul className="mt-2 space-y-1">{matching?.map(page => <li key={page.page_id}>{humanizeDisplayPath(page.path)}</li>)}</ul>
            </details>
            <div>
              <V1Button
                size="sm"
                variant="primary"
                disabled={grantBusy || !targetAgentId}
                onClick={() => void handleSaveGrant()}
              >
                {grantBusy ? t('common.saving') : t('v1b3.wiki.accessSaveGrant')}
              </V1Button>
            </div>
          </div>
        </section>

      <V1ConfirmDialog
        open={Boolean(revokeTarget)}
        title={t('v1b3.wiki.accessRevokeTitle', {
          name: revokeTarget ? (agentNames.get(revokeTarget.project_id) ?? '') : '',
        })}
        description={t('v1b3.wiki.accessRevokeDesc')}
        confirmLabel={t('v1b3.wiki.accessRevokeConfirm')}
        destructive
        busy={grantBusy}
        onConfirm={handleConfirmRevoke}
        onClose={() => setRevokeTarget(null)}
      />
    </>
  );
}
