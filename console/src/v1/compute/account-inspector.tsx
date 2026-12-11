import type { LoginView } from '@shared/claude-login.ts';
import type { CodexLoginView } from '@shared/codex-login.ts';
import { formatSpecialQuotaWindow } from '@shared/labels.ts';
import type { ProviderDraft } from '@shared/provider-form.ts';
import { formatTime } from '@shared/time.ts';
import { useQueryClient } from '@tanstack/react-query';
import { RefreshCw, RotateCcw, Trash2 } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Field, Problem } from '@/components/bits';
import { ClaudeLoginSteps, type LoginTarget } from '@/components/claude-login';
import { CodexLoginSteps } from '@/components/codex-login';
import { LoginEditor } from '@/components/login-form';
import { LineFields, sendableLine } from '@/components/provider-steps';
import { Input } from '@/components/ui/input';
import { accountBody, formOf, tierEditorOf, tierRefusal, withField, type AccountForm, type TierProblem, type TierRow } from '@/lib/accounts';
import { ApiError, del, messageOf, post, put } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import type { ResolvedLogicalAccount, UsageFigure } from '@/lib/logical-accounts';
import { accountsQuery } from '@/lib/queries';
import type { Account, AccountsAndMachines } from '@/lib/types';
import { Inspector } from '../inspector';
import { humanizeDisplayPath, V1Button, V1ConfirmDialog } from '../primitives.tsx';
import { AccountMembers } from './account-members';
import { InlineSlot } from './inline-policy';
import { QuotaCell } from './quota-meter';

function findWindow(usage: readonly UsageFigure[], kind: '5h' | '7d'): UsageFigure | null {
  for (const fig of usage) {
    const w = fig.window.toLowerCase();
    if (kind === '5h' && (w === '5h' || w.includes('5h') || w.includes('five_hour'))) return fig;
    if (kind === '7d' && (w === '7d' || w.includes('7d') || w.includes('seven_day') || w.includes('week'))) return fig;
  }
  return null;
}

export function AccountDetailInspector({
  detail,
  accountsPage,
  logicalAccounts,
  scopeText,
  busyKey,
  error,
  setBusyKey,
  setError,
  onClose,
  onRefreshCaches,
  onRefreshQuota,
  onOpenAdd,
}: {
  detail: ResolvedLogicalAccount;
  accountsPage: AccountsAndMachines;
  logicalAccounts: ResolvedLogicalAccount[];
  scopeText: (acc: ResolvedLogicalAccount) => string;
  busyKey: string | null;
  error: string | null;
  setBusyKey: (next: string | null) => void;
  setError: (next: string | null) => void;
  onClose: () => void;
  onRefreshCaches: () => Promise<void>;
  onRefreshQuota: (loginId?: string) => Promise<void>;
  onOpenAdd: () => void;
}) {
  const { t } = useI18n();
  const client = useQueryClient();
  const editorPanel = useRef<HTMLDivElement>(null);
  const claudeSession = useRef<LoginView | undefined>(undefined);
  const codexSession = useRef<CodexLoginView | undefined>(undefined);

  const [aliasDraft, setAliasDraft] = useState<string | null>(null);
  const [checkResult, setCheckResult] = useState<{ target: string; at: string; output: string } | null>(null);
  const [confirmRelogin, setConfirmRelogin] = useState(false);
  const [reloginPageTarget, setReloginPageTarget] = useState<Extract<LoginTarget, { mode: 'relogin' }> | null>(null);
  const [reloginDeviceTarget, setReloginDeviceTarget] = useState<Extract<LoginTarget, { mode: 'relogin' }> | null>(null);
  const [editingAccount, setEditingAccount] = useState<{ account: Account; form: AccountForm; line?: ProviderDraft; error: string | null; tierProblem: TierProblem | null } | null>(() => {
    const central = detail.centralAccount;
    return central ? { account: central, form: formOf(central), line: central.provider ?? undefined, error: null, tierProblem: null } : null;
  });
  const [tokenAccount, setTokenAccount] = useState<{ account: Account; value: string; error: string | null } | null>(null);
  const [removeTarget, setRemoveTarget] = useState<{ id: string; name: string; forceInfo?: { queued: number; active: number } } | null>(null);

  useEffect(() => {
    const central = detail.centralAccount;
    setEditingAccount(central ? { account: central, form: formOf(central), line: central.provider ?? undefined, error: null, tierProblem: null } : null);
    setAliasDraft(null);
    setCheckResult(null);
    setConfirmRelogin(false);
    setReloginDeviceTarget(null);
    setReloginPageTarget(null);
    setTokenAccount(null);
    setRemoveTarget(null);
  }, [detail.key]);

  const editDirty = (aliasDraft !== null && aliasDraft !== detail.name) || Boolean(editingAccount && (
    JSON.stringify(editingAccount.form) !== JSON.stringify(formOf(editingAccount.account)) ||
    JSON.stringify(editingAccount.line) !== JSON.stringify(editingAccount.account.provider ?? undefined)));

  function discardEdit() {
    setAliasDraft(null);
    const central = detail.centralAccount;
    if (central) setEditingAccount({ account: central, form: formOf(central), line: central.provider ?? undefined, error: null, tierProblem: null });
  }

  async function handleRetryEarly(acc: ResolvedLogicalAccount): Promise<void> {
    if (busyKey) return;
    setBusyKey(`retry:${acc.key}`);
    setError(null);
    try {
      if (acc.centralAccount) {
        await post(`/api/accounts/${encodeURIComponent(acc.centralAccount.id)}/retry`, {});
      } else {
        await post(`/api/logins/${encodeURIComponent(acc.refreshLoginId)}/retry`, {});
      }
      await onRefreshCaches();
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setBusyKey(null);
    }
  }

  async function handleCheckAccount(accountId: string): Promise<void> {
    if (busyKey) return;
    setBusyKey(`check:${accountId}`);
    setError(null);
    try {
      const reply = await post<Record<string, unknown>>(`/api/accounts/${encodeURIComponent(accountId)}/check`, {});
      const { account_id, ...result } = reply;
      setCheckResult({ target: accountId, at: new Date().toISOString(), output: JSON.stringify(result, null, 2) });
      await onRefreshCaches();
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setBusyKey(null);
    }
  }

  async function handleSaveEditAccount(): Promise<void> {
    if (busyKey) return;
    if (!editingAccount) {
      if (aliasDraft === null) return;
      setBusyKey('alias');
      setError(null);
      try {
        await put('/api/logins/alias', { target: detail.aliasTarget, name: aliasDraft.trim() || null });
        await onRefreshCaches();
        setAliasDraft(null);
      } catch (err) { setError(messageOf(err)); }
      finally { setBusyKey(null); }
      return;
    }
    const { account, form, line } = editingAccount;
    const providerForm = accountsPage.provider_forms?.[account.executor];
    const providerDraft = line && providerForm ? sendableLine(line, providerForm) : undefined;
    const lineRoute = providerDraft && providerForm
      ? providerForm.lines.find((l) => l.id === providerDraft.line)?.route
      : undefined;
    const editor = tierEditorOf(accountsPage.tier_forms, account.executor);
    const tiers = lineRoute
      ? withField(form.tiers, editor, 'provider', lineRoute)
      : form.tiers;
    const problem = tierRefusal(tiers, editor);
    if (problem) {
      setEditingAccount((prev) => (prev ? { ...prev, tierProblem: problem, error: null } : null));
      return;
    }
    const nextForm: AccountForm = { ...form, tiers };
    setBusyKey(`edit:${account.id}`);
    setEditingAccount((prev) => (prev ? { ...prev, error: null, tierProblem: null } : null));
    try {
      await put(
        `/api/accounts/${encodeURIComponent(account.id)}`,
        { ...accountBody(nextForm, accountsPage.permission_modes?.[account.executor] ?? [], providerDraft), config_version: account.config_version },
      );
      await onRefreshCaches();
      const fresh = client.getQueryData<AccountsAndMachines>(accountsQuery.queryKey)?.accounts.find(a => a.id === account.id);
      if (fresh) setEditingAccount({ account: fresh, form: formOf(fresh), line: fresh.provider ?? undefined, error: null, tierProblem: null });
    } catch (err) {
      setEditingAccount((prev) => (prev ? { ...prev, error: messageOf(err) } : null));
    } finally {
      setBusyKey(null);
    }
  }

  async function handleSaveCredential(): Promise<void> {
    if (!tokenAccount || busyKey) return;
    const { account, value } = tokenAccount;
    setBusyKey(`cred:${account.id}`);
    setTokenAccount((prev) => (prev ? { ...prev, error: null } : null));
    try {
      await put(`/api/accounts/${encodeURIComponent(account.id)}/credential`, { value });
      setTokenAccount(null);
      await onRefreshCaches();
    } catch (err) {
      setTokenAccount((prev) => (prev ? { ...prev, error: messageOf(err) } : null));
    } finally {
      setBusyKey(null);
    }
  }

  async function handleConfirmRemove(): Promise<void> {
    if (!removeTarget || busyKey) return;
    setBusyKey(`remove:${removeTarget.id}`);
    setError(null);
    try {
      const qs = removeTarget.forceInfo ? '?confirm=1' : '';
      await del(`/api/accounts/${encodeURIComponent(removeTarget.id)}${qs}`);
      setRemoveTarget(null);
      await onRefreshCaches();
    } catch (err) {
      if (err instanceof ApiError && err.status === 409 && !removeTarget.forceInfo) {
        const body = err.body as { queued_tasks?: number; active_runs?: number } | undefined;
        setRemoveTarget({
          ...removeTarget,
          forceInfo: {
            queued: body?.queued_tasks ?? 0,
            active: body?.active_runs ?? 0,
          },
        });
      } else {
        setError(messageOf(err));
      }
    } finally {
      setBusyKey(null);
    }
  }

  function openRelogin(acc: ResolvedLogicalAccount): void {
    if (!acc.centralAccount) return;
    const offers = accountsPage.account_logins?.[acc.executor] ?? [];
    const target: Extract<LoginTarget, { mode: 'relogin' }> = {
      mode: 'relogin',
      account: acc.centralAccount.id,
      name: acc.centralAccount.name,
    };
    if (offers.some((o) => o.way === 'device')) {
      setReloginDeviceTarget(target);
    } else if (offers.some((o) => o.way === 'page')) {
      setReloginPageTarget(target);
    } else {
      onOpenAdd();
    }
  }

  const central = detail.centralAccount;
  const offers = central ? (accountsPage.account_logins?.[detail.executor] ?? []) : [];
  const signInOffer = offers.find((o) => o.way === 'page' || o.way === 'device') ?? null;
  const wantsRelogin = Boolean(
    central && signInOffer
    && (central.signed_in === true
      || (central.signed_in == null && !offers.some((o) => o.way === 'key'))
      || detail.needsRelogin),
  );
  const wantsKeyReplace = Boolean(
    central && !wantsRelogin && !central.signed_in
    && (accountsPage.credential_executors ?? []).includes(detail.executor),
  );

  return (
    <Inspector
      open
      title={humanizeDisplayPath(detail.name)}
      dirty={editDirty}
      busy={Boolean(busyKey)}
      onClose={onClose}
      onDiscard={discardEdit}
      onSave={() => { if (editorPanel.current?.querySelector('form')?.reportValidity() !== false) void handleSaveEditAccount(); }}
      error={editingAccount?.error}
    >
      <div data-account-inspector>
        {reloginPageTarget || reloginDeviceTarget ? (
          <section className="grid gap-4">
            <h3 className="font-semibold">{t('acct.oauth.reloginTitle', { name: detail.name })}</h3>
            {reloginPageTarget && <ClaudeLoginSteps target={reloginPageTarget} page={accountsPage} seen={claudeSession} onDone={() => setReloginPageTarget(null)} />}
            {reloginDeviceTarget && <CodexLoginSteps target={reloginDeviceTarget} page={accountsPage} seen={codexSession} onDone={() => setReloginDeviceTarget(null)} />}
            <V1Button onClick={() => { setReloginDeviceTarget(null); setReloginPageTarget(null); }}>{t('common.cancel')}</V1Button>
          </section>
        ) : (
          <div className="grid min-w-0 gap-4 text-sm">
            <p className="text-xs text-[var(--fg-secondary)]">{[detail.providerLabel, scopeText(detail), detail.planLabel].filter(Boolean).join(' · ')}</p>
            <div className="flex flex-wrap gap-5">
              {(['5h', '7d'] as const).map(w => (
                <div key={w} className="grid gap-1">
                  <span className="font-mono text-[11px] text-[var(--fg-tertiary)]">{w}</span>
                  <QuotaCell figure={findWindow(detail.usage, w)} unlimited={null} t={t} />
                </div>
              ))}
              {detail.usage.map(w => { const label = formatSpecialQuotaWindow(w.window, w.used); return label ? <span key={w.window} className="text-xs">{label}</span> : null; })}
            </div>
            <div className="flex flex-wrap items-end gap-4">
              {(['standard', 'light'] as const).map(tier => (
                <div key={tier}>
                  <p className="mb-1 text-xs text-[var(--fg-secondary)]">{t(tier === 'standard' ? 'v1.dispatch.tierStandard' : 'v1.dispatch.tierLight')}</p>
                  <InlineSlot tier={tier} account={detail} accounts={logicalAccounts} page={accountsPage} />
                </div>
              ))}
            </div>
            {!editingAccount && (
              <label className="grid gap-1 text-xs font-medium">
                {t('w3b.compute.alias')}
                <Input value={aliasDraft ?? detail.name} onChange={e => setAliasDraft(e.target.value)} />
              </label>
            )}
            {editingAccount && (
              <div ref={editorPanel} className="compute-account-form">
                <LoginEditor
                  account={editingAccount.account}
                  form={editingAccount.form}
                  saving={busyKey === `edit:${editingAccount.account.id}`}
                  busy={Boolean(busyKey)}
                  page={accountsPage}
                  problem={editingAccount.tierProblem}
                  {...(editingAccount.line && accountsPage.provider_forms?.[editingAccount.account.executor] ? {
                    hidden: ['provider'] as const,
                    before: (
                      <LineFields
                        form={accountsPage.provider_forms[editingAccount.account.executor]!}
                        draft={editingAccount.line}
                        disabled={Boolean(busyKey)}
                        onChange={(next) => setEditingAccount((prev) => (prev ? { ...prev, line: next } : null))}
                      />
                    ),
                  } : {})}
                  onEdit={(name, value) => setEditingAccount((prev) => {
                    if (!prev) return null;
                    return {
                      ...prev,
                      form: { ...prev.form, [name]: value as string & TierRow[] },
                      ...(name === 'tiers' ? { tierProblem: null } : {}),
                    };
                  })}
                  onSave={() => void handleSaveEditAccount()}
                  onCancel={discardEdit}
                />
              </div>
            )}
            <AccountMembers key={detail.key} account={detail} page={accountsPage} refresh={onRefreshCaches} />
            <div className="flex flex-wrap gap-2">
              {wantsRelogin && signInOffer ? (
                <V1Button
                  size="xs"
                  variant={detail.needsRelogin ? 'primary' : 'ghost'}
                  disabled={Boolean(busyKey) || !signInOffer.available}
                  title={signInOffer.available ? undefined : signInOffer.why}
                  onClick={() => setConfirmRelogin(true)}
                >
                  {t('acct.action.relogin')}
                </V1Button>
              ) : null}
              {wantsKeyReplace && central ? (
                <V1Button
                  size="xs"
                  variant="ghost"
                  disabled={Boolean(busyKey)}
                  onClick={() => setTokenAccount({ account: central, value: '', error: null })}
                >
                  {t('sh.labels.cred.typed.change')}
                </V1Button>
              ) : null}
              {detail.resting ? (
                <V1Button
                  size="xs"
                  variant="secondary"
                  disabled={Boolean(busyKey)}
                  onClick={() => void handleRetryEarly(detail)}
                >
                  <RotateCcw className="size-3" aria-hidden="true" />
                  <span>{t('v1b3.compute.retryEarlyBtn')}</span>
                </V1Button>
              ) : null}
              {!detail.needsRelogin ? (
                <V1Button
                  size="xs"
                  variant="ghost"
                  disabled={Boolean(busyKey)}
                  onClick={() => void onRefreshQuota(detail.refreshLoginId)}
                >
                  <RefreshCw className="size-3" aria-hidden="true" />
                  <span>{t('v1b3.compute.refreshOneBtn')}</span>
                </V1Button>
              ) : null}
              {central ? (
                <V1Button
                  size="xs"
                  variant="ghost"
                  disabled={Boolean(busyKey)}
                  onClick={() => void handleCheckAccount(central.id)}
                >
                  {t('v1b3.compute.testBtn')}
                </V1Button>
              ) : null}
              {central ? (
                <V1Button
                  size="icon"
                  variant="ghost"
                  className="size-6 text-[var(--fg-tertiary)] hover:text-[var(--state-failed)]"
                  aria-label={t('v1b3.compute.removeAccountBtn')}
                  onClick={() => setRemoveTarget({ id: central.id, name: central.name })}
                >
                  <Trash2 className="size-3.5" aria-hidden="true" />
                </V1Button>
              ) : null}
            </div>
            {checkResult?.target === central?.id && checkResult && (
              <div role="status">
                <p>{t('w3b.compute.probe')} · {detail.name} · {formatTime(checkResult.at)}</p>
                <pre className="whitespace-pre-wrap wrap-anywhere">{humanizeDisplayPath(checkResult.output)}</pre>
              </div>
            )}
            {error && <Problem role="alert">{error}</Problem>}
          </div>
        )}
        {confirmRelogin && (
          <V1ConfirmDialog
            open
            title={t('acct.oauth.reloginTitle', { name: detail.name })}
            description={t('acct.oauth.reloginDesc')}
            confirmLabel={t('acct.action.relogin')}
            onClose={() => setConfirmRelogin(false)}
            onConfirm={() => { setConfirmRelogin(false); openRelogin(detail); }}
          />
        )}
        {tokenAccount && (
          <V1ConfirmDialog
            open
            title={t('acct.dialog.replaceCredTitle', { name: tokenAccount.account.name, label: t('sh.labels.cred.typed.label') })}
            description={t('acct.dialog.replaceCredDesc')}
            confirmLabel={t('common.save')}
            busy={Boolean(busyKey)}
            confirmDisabled={!tokenAccount.value.trim()}
            onClose={() => setTokenAccount(null)}
            onConfirm={handleSaveCredential}
          >
            <Field label={t('sh.labels.cred.typed.label')} htmlFor="v1-replace-cred-input">
              <Input
                id="v1-replace-cred-input"
                type="password"
                autoFocus
                autoComplete="off"
                value={tokenAccount.value}
                disabled={Boolean(busyKey)}
                onChange={(event) => setTokenAccount((prev) => (prev ? { ...prev, value: event.target.value } : null))}
              />
            </Field>
            {tokenAccount.error ? <Problem role="alert">{tokenAccount.error}</Problem> : null}
          </V1ConfirmDialog>
        )}
        {removeTarget && (
          <V1ConfirmDialog
            open
            title={t('v1b3.compute.removeAccountTitle', { name: removeTarget.name })}
            description={
              removeTarget.forceInfo
                ? t('v1b3.compute.removeAccountForceDesc', {
                    queued: removeTarget.forceInfo.queued,
                    active: removeTarget.forceInfo.active,
                  })
                : t('v1b3.compute.removeAccountDesc')
            }
            confirmLabel={t('v1b3.compute.removeAccountConfirm')}
            destructive
            busy={busyKey?.startsWith('remove:') ?? false}
            onConfirm={handleConfirmRemove}
            onClose={() => setRemoveTarget(null)}
          />
        )}
      </div>
    </Inspector>
  );
}
