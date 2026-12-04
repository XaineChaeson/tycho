import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { Link, useSearchParams } from 'react-router';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Check, Ellipsis, KeyRound, Layers, LogIn, Pencil, Plus, RefreshCw, Search, ShieldCheck, SlidersHorizontal, UserCheck, X } from 'lucide-react';
import { t as translate } from '@shared/i18n.ts';
import { NEEDS_LOGIN_TEXT, credentialText, loginFull, loginStatusLine, machineLoginRefusedText, modelText, remainingPercent, tierDisplayLabel, tierText, usageReadLine } from '@shared/labels.ts';
import { loginName, RETIRED_TIER_STANDING, takesTypedLogin } from '@shared/logins.ts';
import { executorAuthState } from '@shared/node-protocol.ts';
import { isTierId, tierDecl, TIERS, type TierId } from '@shared/tiers.ts';
import { effectiveRouteOfLogin, executionPermissionSummary, type DispatchSlotsConfig, type TierDispatchSlots } from '@shared/dispatch-slots.ts';
import { formatTime } from '@shared/time.ts';
import { formatCompactTokens, formatProviderName, formatSpecialQuotaLabel } from '@/components/account-quota-popover';
import { buildLogicalAccountEntries, DispatchSlotsPanel, effectiveSlotsByTier } from '@/components/dispatch-slots-panel';
import { ConfigProposalsCard } from '@/components/config-proposals-card';
import { Callout, Dot, Empty, Field, HashLink, Mono, Note, Problem, type Tone } from '@/components/bits';
import { QuotaWindow } from '@/components/quota';
import { CheckLine } from '@/components/check-line';
import type { ProviderDraft } from '@shared/provider-form.ts';
import { AddAccountWindow } from '@/components/add-account';
import { LineFields, sendableLine } from '@/components/provider-steps';
import { ReloginWindow, type LoginTarget } from '@/components/claude-login';
import { CodexReloginWindow } from '@/components/codex-login';
import { BLANK_LOGIN, LoginEditor, LoginTierRows, TierRowEditor, type LoginDraft } from '@/components/login-form';
import { MachineSignInSteps } from '@/components/machine-sign-in';
import { Page, PageLead } from '@/components/page';
import { Badge, type BadgeTone } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox, Choice } from '@/components/ui/checkbox';
import { Confirm, Dialog, DialogActions, DialogContent, Sheet, SheetContent } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Menu, MenuContent, MenuItem, MenuTrigger } from '@/components/ui/menu';
import { EARLIER_CHANGE, useChange } from '@/hooks/use-change';
import { ApiError, del, messageOf, post, put } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { accountsQuery, LOGINS_CHANGE, settingsQuery } from '@/lib/queries';
import { resolveLogicalAccounts, unsignedPoolsForExecutor, type ResolvedLogicalAccount } from '@/lib/logical-accounts';
import { isActiveMachine, machineLoginPath, machineLoginStanding } from '@/lib/machines';
import {
  accountBody, formOf, loginSettingsBody, loginTierPatch, loginTierReset, modelsLine, tierEditorOf, tierRefusal, withAccount, withField, type AccountForm,
} from '@/lib/accounts';
import type { Account, AccountModels, AccountsAndMachines, LoginTelemetry, Machine, MachineCheck, MachineLogin, PoolLoginView } from '@/lib/types';
import { cn } from '@/lib/utils';

interface CredentialDraft { value: string; saving: boolean; error: string | null }
const CREDENTIAL_BLANK: CredentialDraft = { value: '', saving: false, error: null };

function CredentialForm({ account, draft, busy, onEdit, onSave, onCancel }: {
  account: Account; draft: CredentialDraft; busy: boolean;
  onEdit: (value: string) => void; onSave: () => void; onCancel: () => void;
}) {
  const { t } = useI18n();
  const id = useId();
  return (
    <form className="grid gap-4" onSubmit={(event) => { event.preventDefault(); onSave(); }}>
      <Field htmlFor={id} label={credentialText.typed.label} hint={credentialText.typed.help}>
        <p className={cn('text-sm', account.credential !== 'set' ? 'text-destructive' : 'text-muted-foreground')}>{t('acct.credential.currentState', { state: credentialText.typed.states[account.credential] })}</p>
        <Input id={id} type="password" autoComplete="new-password" value={draft.value} disabled={draft.saving}
          onChange={(event) => onEdit(event.target.value)} />
      </Field>
      {draft.error ? <Problem role="alert">{draft.error}</Problem> : null}
      <DialogActions>
        <Button variant="ghost" disabled={draft.saving} onClick={onCancel}>{t('common.cancel')}</Button>
        <Button type="submit" variant="primary" disabled={busy}>{draft.saving ? credentialText.typed.saving : credentialText.typed.save}</Button>
      </DialogActions>
    </form>
  );
}

function standingOf(account: Account): { text: string; tone: BadgeTone } {
  const { status } = account;
  if (account.retired_tiers?.length) return { text: RETIRED_TIER_STANDING, tone: 'failed' };
  if (account.credential === 'missing') return { text: translate('acct.status.credMissing'), tone: 'failed' };
  if (account.credential === 'rejected' || status?.rejected === true) return { text: translate('acct.status.authExpired'), tone: 'failed' };
  if (status?.rest) return { text: translate('acct.status.resting'), tone: 'waiting' };
  if (status && loginFull(status)) return { text: translate('acct.status.atLimit'), tone: 'waiting' };
  return { text: translate('acct.status.available'), tone: 'success' };
}

function poolLoginStanding(poolLogin: PoolLoginView): { text: string; tone: BadgeTone } {
  const { status } = poolLogin;
  if (status?.rejected === true) return { text: translate('acct.status.authExpired'), tone: 'failed' };
  if (poolLogin.online_members === 0) return { text: translate('acct.pool.noOnlineNodes'), tone: 'waiting' };
  if (poolLogin.signed_in_members === 0) return { text: translate('acct.pool.noneSignedIn'), tone: 'waiting' };
  if (status?.rest) return { text: translate('acct.status.resting'), tone: 'waiting' };
  if (status && loginFull(status)) return { text: translate('acct.status.atLimit'), tone: 'waiting' };
  return { text: translate('acct.status.available'), tone: 'success' };
}

function dotToneOf(tone: BadgeTone): Tone {
  if (tone === 'success' || tone === 'waiting' || tone === 'failed' || tone === 'running') return tone;
  return 'ended';
}

function railQuotaHint(usage: NonNullable<Account['status']>['usage']): string | null {
  if (usage.length === 0) return null;
  for (const item of usage) {
    const special = formatSpecialQuotaLabel(item.window);
    if (special) return `${special.label} ${special.value}`;
  }
  let peak = usage[0]!;
  for (const item of usage) {
    if (item.used > peak.used) peak = item;
  }
  const remainText = translate('acct.quota.remainingPct', { pct: remainingPercent(peak.used) });
  if (peak.window === 'five_hour') return `5h ${remainText}`;
  if (peak.window === 'seven_day') return `7d ${remainText}`;
  return remainText;
}

const ownKey = (machine: Machine, login: MachineLogin): string => `/own/${machine.id}/${login.executor}`;

interface OwnMember {
  key: string;
  machine: Machine;
  login: MachineLogin;
}

const PROVIDER_ORDER = ['codex', 'claude', 'gemini', 'dsh'];

const PROVIDER_ACCENT: Record<string, string> = {
  codex: 'bg-emerald-500',
  claude: 'bg-amber-500',
  gemini: 'bg-blue-500',
  dsh: 'bg-sky-500',
};

function providerRank(executor: string): number {
  const idx = PROVIDER_ORDER.indexOf(executor);
  return idx === -1 ? 99 : idx;
}

function accountIdentityLine(account: Account): string {
  const parts = [account.account_label, account.plan_label].filter((v): v is string => Boolean(v));
  if (parts.length > 0) return parts.join(' · ');
  if (account.provider?.line === 'official') return translate('acct.identity.officialApiKey');
  if (account.provider?.line === 'custom') {
    const rawUrl = typeof account.provider.baseURL === 'string' ? account.provider.baseURL : '';
    try {
      return rawUrl ? translate('acct.identity.customGatewayHost', { host: new URL(rawUrl).host }) : translate('acct.identity.customGateway');
    } catch {
      return translate('acct.identity.customGateway');
    }
  }
  return account.signed_in ? translate('acct.identity.officialOAuth') : translate('acct.identity.managedKey');
}

function InlineAliasTitle({
  title,
  placeholder,
  disabled,
  allowClear,
  onSave,
}: {
  title: string;
  placeholder?: string;
  disabled?: boolean;
  allowClear?: boolean;
  onSave: (nextName: string | null) => Promise<void>;
}) {
  const { t } = useI18n();
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(title);
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const start = () => {
    setValue(title);
    setErr(null);
    setEditing(true);
  };

  const commit = async () => {
    const trimmed = value.trim();
    if (!allowClear && trimmed === '') {
      setErr(t('acct.alias.emptyError'));
      return;
    }
    if (trimmed === title) {
      setEditing(false);
      return;
    }
    setSaving(true);
    setErr(null);
    try {
      await onSave(trimmed === '' ? null : trimmed);
      setEditing(false);
    } catch (e) {
      setErr(messageOf(e));
    } finally {
      setSaving(false);
    }
  };

  if (editing) {
    return (
      <div className="inline-flex flex-wrap items-center gap-1.5">
        <Input
          autoFocus
          aria-label={t('acct.alias.inputAria')}
          placeholder={placeholder ?? t('acct.alias.placeholder')}
          className="h-7 w-48 text-sm font-semibold"
          value={value}
          disabled={saving}
          onChange={(e) => setValue(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              e.preventDefault();
              void commit();
            } else if (e.key === 'Escape') {
              e.preventDefault();
              setEditing(false);
              setErr(null);
            }
          }}
        />
        <Button type="button" size="icon-sm" variant="primary" aria-label={t('acct.alias.saveAria')} disabled={saving} onClick={() => void commit()}>
          <Check className="size-3.5" />
        </Button>
        <Button type="button" size="icon-sm" variant="ghost" aria-label={t('acct.alias.cancelAria')} disabled={saving} onClick={() => { setEditing(false); setErr(null); }}>
          <X className="size-3.5" />
        </Button>
        {err ? <span role="alert" className="text-xs text-failed-foreground">{err}</span> : null}
      </div>
    );
  }

  return (
    <div className="group inline-flex min-w-0 items-center gap-1.5">
      <h2 className="min-w-0 text-lg font-semibold tracking-[-0.01em] wrap-anywhere">{title}</h2>
      <button
        type="button"
        disabled={disabled}
        title={t('acct.alias.editTitle')}
        aria-label={t('acct.alias.renameAria', { title })}
        onClick={start}
        className="inline-flex size-6 flex-none cursor-pointer items-center justify-center rounded-md text-faint opacity-60 transition-all hover:bg-hover hover:text-foreground group-hover:opacity-100 disabled:opacity-30"
      >
        <Pencil className="size-3.5" aria-hidden="true" />
      </button>
    </div>
  );
}

type LoginRow =
  | { kind: 'account'; key: string; account: Account; logical: ResolvedLogicalAccount }
  | { kind: 'pool'; key: string; poolLogin: PoolLoginView; logical: ResolvedLogicalAccount }
  | { kind: 'group'; key: string; executor: string; identityLabel: string | null; planLabel: string | null; members: OwnMember[]; logical: ResolvedLogicalAccount }
  | { kind: 'machine'; key: string; machine: Machine; login: MachineLogin; logical: ResolvedLogicalAccount };

function TelemetrySummaryCard({ telemetry, note }: { telemetry: LoginTelemetry | null; note?: string }) {
  const { t } = useI18n();
  const weekTokens = telemetry ? (telemetry.week_tokens ?? telemetry.day_tokens) : 0;
  const weekRuns = telemetry ? (telemetry.week_runs ?? telemetry.day_runs) : 0;
  const totalTokens = telemetry ? (telemetry.total_tokens ?? weekTokens) : 0;
  const totalRuns = telemetry ? (telemetry.total_runs ?? weekRuns) : 0;
  return (
    <div className="grid gap-2 rounded-lg border border-border/70 bg-muted/35 px-3.5 py-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="text-xs font-semibold text-muted-foreground">{t('acct.telemetry.title')}</h3>
          {note ? <span className="text-2xs text-faint">· {note}</span> : null}
        </div>
        <HashLink href="#/usage" className="text-xs text-link hover:underline">{t('acct.telemetry.viewFullUsage')}</HashLink>
      </div>
      <div className="grid grid-cols-2 gap-2.5 text-xs sm:grid-cols-4">
        <div className="rounded-md border border-border/60 bg-background/70 px-3 py-2">
          <div className="text-faint">{t('acct.telemetry.last5h')}</div>
          <div className="mt-0.5 font-mono text-sm font-semibold text-foreground tabular-nums">
            {telemetry ? `${formatCompactTokens(telemetry.five_hour_tokens)} tok` : '0 tok'}
          </div>
          <div className="text-2xs text-muted-foreground tabular-nums">
            {telemetry ? t('acct.telemetry.runsCount', { count: telemetry.five_hour_runs }) : t('acct.telemetry.noRuns')}
          </div>
        </div>
        <div className="rounded-md border border-border/60 bg-background/70 px-3 py-2">
          <div className="text-faint">{t('acct.telemetry.last24h')}</div>
          <div className="mt-0.5 font-mono text-sm font-semibold text-foreground tabular-nums">
            {telemetry ? `${formatCompactTokens(telemetry.day_tokens)} tok` : '0 tok'}
          </div>
          <div className="text-2xs text-muted-foreground tabular-nums">
            {telemetry ? t('acct.telemetry.runsCount', { count: telemetry.day_runs }) : t('acct.telemetry.noRuns')}
          </div>
        </div>
        <div className="rounded-md border border-border/60 bg-background/70 px-3 py-2">
          <div className="text-faint">{t('acct.telemetry.last7d')}</div>
          <div className="mt-0.5 font-mono text-sm font-semibold text-foreground tabular-nums">
            {`${formatCompactTokens(weekTokens)} tok`}
          </div>
          <div className="text-2xs text-muted-foreground tabular-nums">
            {t('acct.telemetry.runsCount', { count: weekRuns })}
          </div>
        </div>
        <div className="rounded-md border border-border/60 bg-background/70 px-3 py-2">
          <div className="text-faint">{t('acct.telemetry.total')}</div>
          <div className="mt-0.5 font-mono text-sm font-semibold text-foreground tabular-nums">
            {`${formatCompactTokens(totalTokens)} tok`}
          </div>
          <div className="text-2xs text-muted-foreground tabular-nums">
            {telemetry?.last_at ? t('acct.telemetry.lastAt', { time: formatTime(telemetry.last_at) }) : t('acct.telemetry.runsCount', { count: totalRuns })}
          </div>
        </div>
      </div>
    </div>
  );
}

function SlotMiniPills({ logicalKey, matchKeys, slotsByTier, onOpenPolicy }: {
  logicalKey: string;
  matchKeys?: readonly string[];
  slotsByTier: Record<TierId, TierDispatchSlots>;
  onOpenPolicy: () => void;
}) {
  const { t } = useI18n();
  const keys = matchKeys && matchKeys.length > 0 ? matchKeys : [logicalKey];
  return (
    <button
      type="button"
      onClick={onOpenPolicy}
      title={t('acct.slots.miniPillsTitle')}
      className="mt-1 flex cursor-pointer flex-wrap gap-1 text-left"
    >
      {TIERS.map((tier) => {
        const slot = slotsByTier[tier.id];
        const tag = keys.some((k) => slot.p1.includes(k))
          ? 'P1'
          : keys.some((k) => slot.p2.includes(k))
            ? 'P2'
            : t('slots.offLabel');
        const tone = tag === 'P1'
          ? 'border-brand-border bg-brand-soft text-brand-foreground'
          : tag === 'P2'
            ? 'border-waiting-border bg-waiting-soft text-waiting-foreground'
            : 'border-border bg-muted text-muted-foreground';
        return (
          <span key={tier.id} className={cn('rounded border px-1.5 py-0.5 font-mono text-2xs tabular-nums', tone)}>
            {`${t(`acct.tier.short.${tier.id}`)}·${tag}`}
          </span>
        );
      })}
    </button>
  );
}

function PoolCoverageSection({
  executor,
  pools,
  unsignedPools,
  page,
  busy,
  onSignInMember,
  onRetryPool,
}: {
  executor: string;
  pools: readonly PoolLoginView[];
  unsignedPools: readonly PoolLoginView[];
  page: AccountsAndMachines;
  busy: boolean;
  onSignInMember: (machine: Machine, executor: string) => void;
  onRetryPool?: (poolLoginId: string) => void;
}) {
  const { t } = useI18n();
  if (pools.length === 0 && unsignedPools.length === 0) return null;
  const provider = formatProviderName(executor);

  const renderPoolNodes = (poolLogin: PoolLoginView) => {
    const members = (page.machines ?? []).filter((m) => isActiveMachine(m) && m.pool_id === poolLogin.pool_id);
    if (members.length === 0) {
      return <p className="px-3 py-2 text-xs text-muted-foreground">{t('mach.pool.noMembers')}</p>;
    }
    return (
      <div className="divide-y divide-border/60">
        {members.map((member) => {
          const reported = member.node.executors?.executors.find((e) => e.executor === executor);
          const connected = Boolean(member.node?.connected);
          const authState = executorAuthState(reported);
          const canSignIn = connected && Boolean(reported?.installed) && reported?.unusable === undefined;
          const badge = !connected
            ? { text: t('acct.coverage.nodeOffline'), tone: 'plain' as BadgeTone, dot: 'ended' as Tone }
            : authState === 'signed_in'
              ? { text: t('acct.check.signedIn'), tone: 'success' as BadgeTone, dot: 'success' as Tone }
              : authState === 'signed_out'
                ? { text: t('acct.coverage.nodeNotSignedIn'), tone: 'waiting' as BadgeTone, dot: 'waiting' as Tone }
                : authState === 'unusable'
                  ? { text: t('mach.pool.memberUnusable'), tone: 'failed' as BadgeTone, dot: 'failed' as Tone }
                  : authState === 'not_installed'
                    ? { text: t('mach.pool.memberNotInstalled'), tone: 'waiting' as BadgeTone, dot: 'ended' as Tone }
                    : { text: t('mach.pool.memberAuthUnknown'), tone: 'plain' as BadgeTone, dot: 'ended' as Tone };
          return (
            <div key={member.uid} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs">
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <Dot tone={badge.dot} />
                <Mono className="font-semibold text-foreground">{member.id}</Mono>
                <Badge tone={badge.tone}>{badge.text}</Badge>
                {reported?.version ? <Mono className="text-2xs text-muted-foreground">{reported.version}</Mono> : null}
              </div>
              {canSignIn ? (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className={cn('h-7 px-2 text-xs', authState === 'signed_in' ? 'text-muted-foreground' : '')}
                  disabled={busy}
                  onClick={() => onSignInMember(member, executor)}
                >
                  <LogIn className="size-3.5" aria-hidden="true" />
                  {authState === 'signed_in' ? t('mach.exec.reSignIn') : t('mach.pool.signInBtn')}
                </Button>
              ) : null}
            </div>
          );
        })}
      </div>
    );
  };

  return (
    <div className="grid gap-3">
      {pools.length > 0 ? (
        <div className="grid gap-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-xs font-semibold text-muted-foreground">{t('acct.coverage.poolsHeading', { count: pools.length })}</h3>
              <p className="mt-0.5 text-2xs text-faint">{t('acct.coverage.poolsHint')}</p>
            </div>
            <Link to="/machines#pools" className="text-xs text-link hover:underline">{t('acct.pool.manageInMachines')}</Link>
          </div>
          <div className="grid gap-2">
            {pools.map((poolLogin) => {
              const standing = poolLoginStanding(poolLogin);
              return (
                <div key={poolLogin.id} className="overflow-hidden rounded-lg border border-border bg-background/70">
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/60 bg-muted/35 px-3 py-2 text-xs">
                    <div className="flex min-w-0 flex-wrap items-center gap-2">
                      <Dot tone={dotToneOf(standing.tone)} />
                      <span className="font-semibold text-foreground">{poolLogin.pool_name}</span>
                      <Mono className="text-2xs text-muted-foreground">{poolLogin.pool_id}</Mono>
                      <Badge tone={standing.tone}>
                        {t('acct.pool.readySummary', { signedIn: poolLogin.signed_in_members, online: poolLogin.online_members })}
                      </Badge>
                    </div>
                    {poolLogin.status?.rest && onRetryPool ? (
                      <Button type="button" size="sm" variant="ghost" className="h-7 px-2 text-xs" disabled={busy} onClick={() => onRetryPool(poolLogin.id)}>
                        {t('acct.action.tryNow')}
                      </Button>
                    ) : null}
                  </div>
                  {renderPoolNodes(poolLogin)}
                </div>
              );
            })}
          </div>
        </div>
      ) : null}

      {unsignedPools.length > 0 ? (
        <div className="grid gap-2 rounded-lg border border-dashed border-border bg-muted/25 px-3.5 py-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-xs font-semibold text-muted-foreground">
                {t('acct.coverage.unsignedPoolsHeading', { executor: provider, count: unsignedPools.length })}
              </h3>
              <p className="mt-0.5 text-2xs text-faint">
                {t('acct.coverage.unsignedPoolsHint', { executor: provider })}
              </p>
            </div>
            <Link to="/machines#pools" className="text-xs text-link hover:underline">{t('acct.pool.manageInMachines')}</Link>
          </div>
          <div className="grid gap-2">
            {unsignedPools.map((poolLogin) => (
              <div key={poolLogin.id} className="overflow-hidden rounded-md border border-border/70 bg-background/70">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/50 bg-muted/25 px-3 py-1.5 text-xs">
                  <div className="flex items-center gap-2">
                    <span className="font-medium text-foreground">{poolLogin.pool_name}</span>
                    <Mono className="text-2xs text-muted-foreground">{poolLogin.pool_id}</Mono>
                    <Badge tone="waiting">
                      {t('acct.pool.readySummary', { signedIn: poolLogin.signed_in_members, online: poolLogin.online_members })}
                    </Badge>
                  </div>
                </div>
                {renderPoolNodes(poolLogin)}
              </div>
            ))}
          </div>
        </div>
      ) : null}
    </div>
  );
}

function UnifiedGroupDetail({
  logical,
  groupKeyId,
  executor,
  identityLabel,
  planLabel,
  members,
  unsignedPools,
  page,
  slotsByTier,
  busy,
  failure,
  refreshingQuota,
  quotaError,
  onRename,
  onRefreshQuota,
  onOpenPolicy,
  onBatchEdit,
  onEditMember,
  onRetryMember,
  onDeleteMember,
  onSignInPoolMember,
  onRetryPool,
}: {
  logical: ResolvedLogicalAccount;
  groupKeyId: string;
  executor: string;
  identityLabel: string | null;
  planLabel: string | null;
  members: readonly OwnMember[];
  unsignedPools: readonly PoolLoginView[];
  page: AccountsAndMachines;
  slotsByTier: Record<TierId, TierDispatchSlots>;
  busy: boolean;
  failure: string | null;
  refreshingQuota: boolean;
  quotaError: string | null;
  onRename: (nextName: string | null) => Promise<void>;
  onRefreshQuota: () => void;
  onOpenPolicy: () => void;
  onBatchEdit: () => void;
  onEditMember: (member: OwnMember) => void;
  onRetryMember: (member: OwnMember) => void;
  onDeleteMember: (member: OwnMember) => void;
  onSignInPoolMember: (machine: Machine, executor: string) => void;
  onRetryPool: (poolLoginId: string) => void;
}) {
  const { t, locale } = useI18n();
  const provider = formatProviderName(executor);
  const sampleRoute = logical.route ?? effectiveRouteOfLogin({ routeLabel: members[0]!.login.route_label, tiers: members[0]!.login.tiers });
  const displayTitle = logical.name;
  const verifiedIdentity = [identityLabel, planLabel, sampleRoute ? t('acct.routeLabel', { route: sampleRoute }) : null].filter(Boolean).join(' · ') || t('acct.group.localOAuthFallback');
  const onlineCount = members.filter((m) => m.machine.node.connected).length;
  const readyCount = members.filter((m) => machineLoginStanding(m.login).tone === 'success').length;
  const telemetry = logical.telemetry;
  const latestUsage = logical.usage;
  const sample = members[0]!.login;
  const editor = tierEditorOf(page.tier_forms, executor);
  const perm = executionPermissionSummary(executor, sample.permission_mode);
  const logicalKey = logical.slotKey;
  const maxRuns = logical.maxRuns;
  const latestUsageRead = usageReadLine(latestUsage);

  return (
    <section
      id={groupKeyId}
      aria-label={t('acct.group.regionAria', { provider })}
      className="grid gap-5 rounded-xl bg-raised p-5 shadow-card"
    >
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <Dot tone={readyCount > 0 || logical.pools.some((p) => p.signed_in_members > 0) ? 'success' : 'waiting'} />
            <InlineAliasTitle title={displayTitle} placeholder={provider} disabled={busy} allowClear onSave={onRename} />
            <Mono title={t('acct.executorTitle')} className="rounded bg-hover px-1.5 py-0.5 text-xs text-muted-foreground">{executor}</Mono>
            <Badge tone="running">{logical.coverageBadge}</Badge>
          </div>
          <div className="mt-1.5 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <span className="inline-flex items-center gap-1 rounded-md border border-border/70 bg-muted/50 px-2 py-0.5 font-mono text-[11px] text-foreground">
              <UserCheck className="size-3 text-primary" aria-hidden="true" />
              {verifiedIdentity}
            </span>
            <span>{t('acct.group.localCredHint', { count: members.length })}</span>
          </div>
        </div>
        {members.length >= 2 ? (
          <Button size="sm" variant="primary" disabled={busy} onClick={onBatchEdit}>
            <Layers className="size-3.5" aria-hidden="true" />
            {t('acct.group.batchEditBtn', { count: members.length })}
          </Button>
        ) : null}
      </header>

      <div className="grid grid-cols-1 gap-3 rounded-lg border border-border/70 bg-muted/40 px-3.5 py-3 text-xs sm:grid-cols-3">
        <div>
          <div className="text-faint">{t('acct.detail.execPermTitle')}</div>
          <div className="mt-0.5 flex items-center gap-1.5 font-medium text-foreground">
            <ShieldCheck className={cn('size-3.5 flex-none', perm.autoFullAccess ? 'text-success' : 'text-waiting')} />
            <span>{perm.label}</span>
          </div>
          <div className="mt-0.5 font-mono text-2xs text-faint">{perm.mode}</div>
        </div>
        <div>
          <div className="text-faint">{t('acct.group.machinesConcurrencyTitle')}</div>
          <div className="mt-0.5 font-mono font-semibold text-foreground tabular-nums">{t('acct.group.onlineReadyLine', { online: onlineCount, total: members.length, ready: readyCount })}</div>
          <div className="mt-0.5 text-2xs text-muted-foreground">{maxRuns ? t('acct.group.maxRunsPerMachine', { max: maxRuns }) : t('acct.group.unlimitedConcurrency')}</div>
        </div>
        <div>
          <div className="text-faint">{t('acct.detail.currentSlotTitle')}</div>
          <SlotMiniPills logicalKey={logicalKey} slotsByTier={slotsByTier} onOpenPolicy={onOpenPolicy} />
        </div>
      </div>

      {latestUsage.length > 0 ? (
        <div className="grid gap-2.5 rounded-lg border border-border/70 bg-muted/35 px-3.5 py-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-xs font-semibold text-muted-foreground">
              {latestUsageRead ? t('acct.group.quotaHeadingWithRead', { read: latestUsageRead }) : t('acct.group.quotaHeading')}
            </h3>
            <div className="flex items-center gap-2">
              <HashLink href="#/usage" className="text-xs text-link hover:underline">{t('acct.telemetry.viewFullUsage')}</HashLink>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="h-7 px-2 text-xs"
                disabled={refreshingQuota}
                onClick={onRefreshQuota}
              >
                <RefreshCw aria-hidden="true" className={cn('size-3.5', refreshingQuota && 'animate-spin motion-reduce:animate-none')} />
                {refreshingQuota ? t('acct.quota.refreshingEllipsis') : t('acct.quota.refreshBtn')}
              </Button>
            </div>
          </div>
          <div className="grid grid-cols-1 gap-x-6 gap-y-2 sm:grid-cols-2">
            {latestUsage.map((figure) => {
              const special = formatSpecialQuotaLabel(figure.window);
              if (special) {
                return (
                  <div key={figure.window} className="rounded-md border border-border/60 bg-background/70 px-3 py-2 text-xs">
                    <div className="text-faint">{special.label}</div>
                    <div className="mt-0.5 font-mono text-sm font-semibold text-foreground tabular-nums">{special.value}</div>
                  </div>
                );
              }
              return <QuotaWindow key={figure.window} figure={figure} />;
            })}
          </div>
          {quotaError ? <Problem role="alert" className="text-xs">{quotaError}</Problem> : null}
        </div>
      ) : null}

      <TelemetrySummaryCard telemetry={telemetry} note={t('acct.group.telemetryNote')} />

      <div className="grid gap-2.5">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-xs font-semibold text-muted-foreground">{t('acct.group.tiersHeading')}</h3>
          <span className="text-xs text-faint">{t('acct.group.tiersSyncHint')}</span>
        </div>
        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
          {TIERS.map((decl) => {
            const tier = sample.tiers?.[decl.id];
            const tierName = tierDisplayLabel(decl.id, locale);
            if (!tier) {
              return (
                <div key={decl.id} className="grid gap-1 rounded-lg border border-dashed border-border/80 bg-muted/25 px-3 py-2.5">
                  <span className="text-xs font-medium text-muted-foreground">{tierName}</span>
                  <span className="text-xs text-faint">{t('acct.tier.unconfigured')}</span>
                </div>
              );
            }
            const parsed = editor?.parse(tier.text);
            return (
              <div key={decl.id} className="grid content-start gap-1 rounded-lg border border-border bg-background/70 px-3 py-2.5">
                <span className="text-xs font-semibold text-foreground">{tierName}</span>
                {parsed?.model ? (
                  <>
                    <Mono className="text-xs font-medium text-foreground">{parsed.model}</Mono>
                    {parsed.effort ? <span className="text-[11px] text-muted-foreground">{t('acct.tier.effortValue', { effort: parsed.effort })}</span> : null}
                  </>
                ) : tier.text.trim() === '' ? (
                  <span className="text-xs text-muted-foreground">{t('acct.group.defaultMachineConfig')}</span>
                ) : (
                  <Mono className="line-clamp-2 text-[11px] text-muted-foreground">{tier.text.trim()}</Mono>
                )}
              </div>
            );
          })}
        </div>
      </div>

      <div className="grid gap-2">
        <h3 className="text-xs font-semibold text-muted-foreground">{t('acct.group.machineMatrixHeading')}</h3>
        <div className="divide-y divide-border/70 rounded-lg border border-border bg-background/70">
          {members.map((member) => {
            const { key, machine, login } = member;
            const standing = machineLoginStanding(login);
            const tierCount = Object.keys(login.tiers ?? {}).length;
            const mt = login.id ? page.login_telemetry?.[login.id] : undefined;
            return (
              <div key={key} className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 text-xs">
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  <Dot tone={machine.node.connected ? dotToneOf(standing.tone) : 'ended'} />
                  <span className="font-mono font-semibold text-foreground">{machine.id}</span>
                  <Badge tone={standing.tone}>{standing.text}</Badge>
                  <span className="text-muted-foreground">{t('acct.group.tierCount', { count: tierCount })}</span>
                  {(() => {
                    const route = effectiveRouteText(login, editor);
                    return route ? <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-2xs text-muted-foreground">{route}</span> : null;
                  })()}
                  {(() => {
                    const q = railQuotaHint(login.status?.usage ?? []);
                    return q ? <span className="font-mono text-2xs text-muted-foreground tabular-nums">{q}</span> : null;
                  })()}
                  {mt && mt.day_tokens > 0 ? (
                    <span className="font-mono text-2xs text-faint tabular-nums">24h {formatCompactTokens(mt.day_tokens)}</span>
                  ) : null}
                </div>
                <div className="flex items-center gap-1">
                  {login.status?.rest ? (
                    <Button size="sm" variant="ghost" className="h-7 px-2 text-xs" disabled={busy} onClick={() => onRetryMember(member)}>
                      {t('acct.action.tryNow')}
                    </Button>
                  ) : null}
                  <Button size="sm" variant="ghost" className="h-7 px-2 text-xs" disabled={busy} onClick={() => onEditMember(member)}>
                    {t('acct.action.tweak')}
                  </Button>
                  {login.configured ? (
                    <Button size="sm" variant="danger" className="h-7 px-2 text-xs" disabled={busy} onClick={() => onDeleteMember(member)}>
                      {t('common.delete')}
                    </Button>
                  ) : null}
                </div>
              </div>
            );
          })}
        </div>
      </div>

      <PoolCoverageSection
        executor={executor}
        pools={logical.pools}
        unsignedPools={unsignedPools}
        page={page}
        busy={busy}
        onSignInMember={onSignInPoolMember}
        onRetryPool={onRetryPool}
      />

      {failure ? <Problem role="alert">{failure}</Problem> : null}
    </section>
  );
}

function PoolLoginDetail({
  poolLogin,
  logical,
  page,
  slotsByTier,
  usageOverride,
  busy,
  failure,
  refreshingQuota,
  quotaError,
  onRename,
  onRefreshQuota,
  onRetry,
  onOpenPolicy,
  onSignInMember,
  onSaveTier,
}: {
  poolLogin: PoolLoginView;
  logical?: ResolvedLogicalAccount;
  page: AccountsAndMachines;
  slotsByTier: Record<TierId, TierDispatchSlots>;
  usageOverride?: NonNullable<Account['status']>['usage'];
  busy: boolean;
  failure: string | null;
  refreshingQuota: boolean;
  quotaError: string | null;
  onRename: (nextName: string | null) => Promise<void>;
  onRefreshQuota: () => void;
  onRetry: () => void;
  onOpenPolicy: () => void;
  onSignInMember: (machine: Machine) => void;
  onSaveTier: (login: PoolLoginView, tier: TierId, text: string | null) => Promise<boolean>;
}) {
  const { t } = useI18n();
  const pools = logical && logical.pools.length > 0 ? logical.pools : [poolLogin];
  const poolIdSet = new Set(pools.map((p) => p.pool_id));
  const [editing, setEditing] = useState<{ id: string; tier: TierId; text: string } | null>(null);
  const editor = tierEditorOf(page.tier_forms, poolLogin.executor);
  const totalMembers = pools.reduce((sum, p) => sum + p.member_count, 0);
  const onlineMembers = pools.reduce((sum, p) => sum + p.online_members, 0);
  const signedInMembers = pools.reduce((sum, p) => sum + p.signed_in_members, 0);
  const queuedTasks = pools.reduce((sum, p) => sum + p.queued_tasks, 0);
  const provider = formatProviderName(poolLogin.executor);
  const standing = poolLoginStanding(poolLogin);
  const displayTitle = page.login_aliases?.[poolLogin.id]
    || (pools.length > 1 && logical?.name ? logical.name : `${poolLogin.pool_name} · ${provider}`);
  const verifiedIdentity = poolLogin.identity_mixed
    ? t('acct.pool.identityMixed')
    : [
        logical?.accountLabel ?? poolLogin.account_label,
        logical?.planLabel ?? poolLogin.plan_label,
        (logical?.route ?? poolLogin.route_label) ? t('acct.routeLabel', { route: logical?.route ?? poolLogin.route_label ?? '' }) : null,
      ].filter(Boolean).join(' · ') || t('acct.pool.localIdentityFallback');
  const usage = usageOverride ?? logical?.usage ?? poolLogin.status?.usage ?? [];
  const read = usageReadLine(usage);
  const telemetry = logical?.telemetry ?? page.login_telemetry?.[poolLogin.id] ?? null;
  const activeMembers = page.machines.filter((m) => m.pool_id != null && poolIdSet.has(m.pool_id) && isActiveMachine(m));
  const slotMatchKeys = logical
    ? [logical.slotKey, ...logical.fallbackSlotKeys, ...logical.memberLoginIds]
    : [poolLogin.id];
  const statusLine = poolLogin.status?.rejected
    ? NEEDS_LOGIN_TEXT
    : poolLogin.status?.rest
      ? loginStatusLine(poolLogin.status)
      : null;

  return (
    <section
      id={poolLogin.id}
      aria-label={displayTitle}
      className="grid gap-5 rounded-xl bg-raised p-5 shadow-card"
    >
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <Dot tone={dotToneOf(standing.tone)} />
            <InlineAliasTitle
              title={displayTitle}
              placeholder={`${poolLogin.pool_name} · ${provider}`}
              disabled={busy}
              allowClear
              onSave={onRename}
            />
            <Mono title={t('acct.executorTitle')} className="rounded bg-hover px-1.5 py-0.5 text-xs text-muted-foreground">
              {poolLogin.executor}
            </Mono>
            <Badge tone={standing.tone}>{standing.text}</Badge>
            <Badge tone="running">{t('acct.pool.scopeShort', { pool: poolLogin.pool_name })}</Badge>
          </div>
          <div className="mt-1.5 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <span className="inline-flex items-center gap-1 rounded-md border border-border/70 bg-muted/50 px-2 py-0.5 font-mono text-[11px] text-foreground">
              <UserCheck className="size-3 text-primary" aria-hidden="true" />
              {verifiedIdentity}
            </span>
            <span>{t('acct.pool.localCredHint')}</span>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-1">
          {poolLogin.status?.rest ? (
            <Button size="sm" variant="ghost" disabled={busy} onClick={onRetry}>
              {t('acct.action.tryNow')}
            </Button>
          ) : null}
          <Button asChild size="sm" variant="ghost">
            <Link to="/machines">{t('acct.pool.manageInMachines')}</Link>
          </Button>
        </div>
      </header>

      {statusLine || poolLogin.status?.rest?.reason ? (
        <div
          className={cn(
            'grid gap-1 rounded-lg border px-3.5 py-2.5',
            poolLogin.status?.rejected
              ? 'border-failed-border bg-failed-soft'
              : 'border-waiting-border bg-waiting-soft',
          )}
        >
          {statusLine ? (
            <p role="status" className={cn('text-sm', poolLogin.status?.rejected ? 'text-destructive' : 'text-waiting-foreground')}>
              {statusLine}
            </p>
          ) : null}
          {poolLogin.status?.rest?.reason ? (
            <Note className="text-xs">{t('acct.detail.executorSaid', { reason: poolLogin.status.rest.reason })}</Note>
          ) : null}
        </div>
      ) : null}

      <div className="grid grid-cols-1 gap-3 rounded-lg border border-border/70 bg-muted/40 px-3.5 py-3 text-xs sm:grid-cols-3">
        <div>
          <div className="text-faint">{t('acct.pool.readinessHeading')}</div>
          <div className="mt-0.5 font-mono font-semibold text-foreground tabular-nums">
            {t('acct.pool.readyDetail', { signedIn: signedInMembers, online: onlineMembers, total: totalMembers })}
          </div>
          {queuedTasks > 0 ? (
            <div className="mt-0.5 text-2xs text-waiting-foreground tabular-nums">
              {t('acct.detail.badgeQueued', { count: queuedTasks })}
            </div>
          ) : null}
        </div>
        <div>
          <div className="text-faint">{t('mach.pool.factScope')}</div>
          <div className="mt-0.5 font-medium text-foreground">
            {pools.length > 1
              ? pools.map((p) => p.pool_name).join(' · ')
              : poolLogin.project_ids === null
                ? t('mach.pool.scopeAll')
                : t('mach.pool.scopeSelected', { count: poolLogin.project_ids.length })}
          </div>
          <div className="mt-0.5 font-mono text-2xs text-faint">{logical?.slotKey ?? poolLogin.id}</div>
        </div>
        <div>
          <div className="text-faint">{t('acct.detail.currentSlotTitle')}</div>
          <SlotMiniPills logicalKey={logical?.slotKey ?? poolLogin.id} matchKeys={slotMatchKeys} slotsByTier={slotsByTier} onOpenPolicy={onOpenPolicy} />
        </div>
      </div>

      <div className="grid gap-2.5 rounded-lg border border-border/70 bg-muted/35 px-3.5 py-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-xs font-semibold text-muted-foreground">
            {read ? t('acct.group.quotaHeadingWithRead', { read }) : t('acct.detail.quotaWindowsHeading')}
          </h3>
          <div className="flex items-center gap-2">
            <HashLink href="#/usage" className="text-xs text-link hover:underline">{t('acct.telemetry.viewFullUsage')}</HashLink>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="h-7 px-2 text-xs"
              disabled={refreshingQuota || poolLogin.online_members === 0}
              onClick={onRefreshQuota}
            >
              <RefreshCw aria-hidden="true" className={cn('size-3.5', refreshingQuota && 'animate-spin motion-reduce:animate-none')} />
              {refreshingQuota ? t('acct.quota.refreshingEllipsis') : t('acct.quota.refreshBtn')}
            </Button>
          </div>
        </div>
        {usage.length > 0 ? (
          <div className="grid grid-cols-1 gap-x-6 gap-y-2 sm:grid-cols-2">
            {usage.map((figure) => {
              const special = formatSpecialQuotaLabel(figure.window);
              if (special) {
                return (
                  <div key={figure.window} className="rounded-md border border-border/60 bg-background/70 px-3 py-2 text-xs">
                    <div className="text-faint">{special.label}</div>
                    <div className="mt-0.5 font-mono text-sm font-semibold text-foreground tabular-nums">{special.value}</div>
                  </div>
                );
              }
              return <QuotaWindow key={figure.window} figure={figure} />;
            })}
          </div>
        ) : (
          <Note className="text-xs">{t('acct.pool.noQuotaYet')}</Note>
        )}
        {quotaError ? <Problem role="alert" className="text-xs">{quotaError}</Problem> : null}
      </div>

      <div className="grid gap-3">
        <h3 className="text-xs font-semibold text-muted-foreground">{t('acct.detail.tiersHeading')}</h3>
        {pools.map((login) => (
          <div key={login.id} className="grid gap-2">
            {pools.length > 1 ? <p className="text-sm font-medium">{login.pool_name}</p> : null}
            <LoginTierRows
              login={login} editor={editor} busy={busy}
              onReset={(tier) => { setEditing(null); void onSaveTier(login, tier, null); }}
              onEdit={(tier) => setEditing({ id: login.id, tier, text: login.tiers[login.tier_origins?.[tier] ?? tier]?.text ?? '' })}
            />
            {editing?.id === login.id ? (
              <form className="grid gap-2 rounded-lg border border-border p-3" onSubmit={(event) => {
                event.preventDefault();
                void onSaveTier(login, editing.tier, editing.text).then((saved) => { if (saved) setEditing(null); });
              }}>
                <TierRowEditor
                  owner={login.id} place={TIERS.findIndex(({ id }) => id === editing.tier) + 1}
                  decl={tierDecl(editing.tier)!} editor={editor} models={undefined}
                  row={{ name: editing.tier, value: editing.text, held: true }}
                  problem={null} disabled={busy}
                  onChange={({ value }) => { if (value !== undefined) setEditing({ ...editing, text: value }); }}
                />
                <div className="flex gap-2">
                  <Button type="submit" size="sm" disabled={busy}>{t('common.save')}</Button>
                  <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => setEditing(null)}>{t('common.cancel')}</Button>
                </div>
              </form>
            ) : null}
          </div>
        ))}
      </div>

      <TelemetrySummaryCard telemetry={telemetry} note={t('acct.pool.telemetryNote')} />

      <div className="grid gap-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-xs font-semibold text-muted-foreground">{t('acct.pool.membersHeading', { count: activeMembers.length })}</h3>
          <span className="text-xs text-faint">{t('acct.pool.membersSignInHint')}</span>
        </div>
        {activeMembers.length === 0 ? (
          <Note className="text-xs">{t('mach.pool.activeMembersEmpty')}</Note>
        ) : (
          <div className="divide-y divide-border/70 rounded-lg border border-border bg-background/70">
            {activeMembers.map((member) => {
              const execReport = member.node.executors?.executors.find((e) => e.executor === poolLogin.executor);
              const authState = executorAuthState(execReport);
              const canSignIn = member.node.connected && Boolean(execReport?.installed) && execReport?.unusable === undefined;
              const statusBadge = !member.node.connected
                ? { text: t('common.offline'), tone: 'ended' as BadgeTone }
                : authState === 'not_installed'
                  ? { text: t('mach.pool.memberNotInstalled'), tone: 'waiting' as BadgeTone }
                  : authState === 'unusable'
                    ? { text: t('mach.pool.memberUnusable'), tone: 'failed' as BadgeTone }
                    : authState === 'signed_in'
                      ? { text: t('mach.pool.memberSignedIn'), tone: 'success' as BadgeTone }
                      : authState === 'signed_out'
                        ? { text: t('mach.pool.memberSignedOut'), tone: 'waiting' as BadgeTone }
                        : { text: t('mach.pool.memberAuthUnknown'), tone: 'plain' as BadgeTone };
              return (
                <div key={member.uid} className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 text-xs">
                  <div className="flex min-w-0 flex-wrap items-center gap-2">
                    <Dot tone={member.node.connected ? dotToneOf(statusBadge.tone) : 'ended'} />
                    <span className="font-mono font-semibold text-foreground">{member.id}</span>
                    <Badge tone={statusBadge.tone}>{statusBadge.text}</Badge>
                    {execReport?.version ? <Mono className="text-[11px] text-faint">{execReport.version}</Mono> : null}
                  </div>
                  {canSignIn ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className={cn('h-7 px-2 text-xs', authState === 'signed_in' ? 'text-muted-foreground' : '')}
                      disabled={busy}
                      onClick={() => onSignInMember(member)}
                    >
                      <LogIn className="size-3.5" aria-hidden="true" />
                      {authState === 'signed_in' ? t('mach.exec.reSignIn') : t('mach.pool.signInBtn')}
                    </Button>
                  ) : null}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {failure ? <Problem role="alert">{failure}</Problem> : null}
    </section>
  );
}

function lineLine(page: AccountsAndMachines, account: Account): string {
  const line = account.provider!;
  const label = page.provider_forms?.[account.executor]?.lines.find(({ id }) => id === line.line)?.label ?? line.line;
  return typeof line.baseURL === 'string' ? `${label} · ${line.baseURL}` : label;
}

function effectiveRouteText(login: MachineLogin, editor: ReturnType<typeof tierEditorOf>): string | null {
  const providers: string[] = [];
  if (editor?.fields.includes('provider')) {
    for (const tier of Object.values(login.tiers ?? {})) {
      const p = editor.parse(tier.text)?.provider.trim();
      if (p && !providers.includes(p)) providers.push(p);
    }
  }
  if (providers.length === 1) {
    const p = providers[0]!;
    return login.route_label && login.route_label !== p
      ? translate('acct.route.overrideLocal', { provider: p, route: login.route_label })
      : p;
  }
  if (providers.length > 1) return translate('acct.route.perTier', { providers: providers.join(' / ') });
  return login.route_label ? translate('acct.route.defaultRoute', { route: login.route_label }) : null;
}

function ownRailLabel(machine: Machine, login: MachineLogin): string {
  const parts = [machine.id, login.executor];
  if (login.account_label) parts.push(login.account_label);
  return translate('acct.rail.selectOwnAria', { label: parts.join(' · ') });
}

function LoginDetail({ row, page, slotsByTier, unsignedPools, draft, busy, failure, refreshingQuota, quotaError, onRename, onOpenPolicy, onRefreshQuota, onCheck, onRetry, onRelogin, onEdit, onToken, onDelete, onResetTier, onEditLinkedOwn, onDeleteLinkedOwn, onSignInPoolMember, onRetryPool }: {
  row: Extract<LoginRow, { kind: 'account' | 'machine' }>; page: AccountsAndMachines;
  slotsByTier: Record<TierId, TierDispatchSlots>;
  unsignedPools: readonly PoolLoginView[];
  draft: LoginDraft; busy: boolean; failure: string | null;
  refreshingQuota: boolean; quotaError: string | null; onRename: (nextName: string | null) => Promise<void>; onOpenPolicy: () => void; onRefreshQuota: () => void;
  onCheck: () => void; onRetry: () => void; onRelogin: (way: 'page' | 'device') => void;
  onEdit: () => void; onToken: () => void; onDelete: () => void;
  onResetTier: (tier: TierId) => void;
  onEditLinkedOwn?: (member: OwnMember) => void;
  onDeleteLinkedOwn?: (member: OwnMember) => void;
  onSignInPoolMember: (machine: Machine, executor: string) => void;
  onRetryPool: (poolLoginId: string) => void;
}) {
  const { t, locale } = useI18n();
  const { logical } = row;
  const account = row.kind === 'account' ? row.account : null;
  const own = row.kind === 'machine' ? row.login : null;
  const linkedOwns = account ? logical.machines : undefined;
  const login = account ?? own!;
  const status = login.status;
  const name = account ? account.name : own!.account_label ?? loginName(own!.name);
  const standing = account ? standingOf(account) : machineLoginStanding(own!);
  const rejected = account ? account.credential !== 'set' || status?.rejected === true : false;
  const ways = account ? (page.account_logins?.[account.executor] ?? []) : [];
  const isSignedInAccount = account
    ? account.signed_in === true || (account.signed_in === undefined && ways.length > 0 && !takesTypedLogin(ways.map(({ way }) => way)))
    : false;
  const signIn = account && isSignedInAccount
    ? ways.find(({ way }) => way === 'page' || way === 'device') ?? null
    : null;
  const kept = account && !isSignedInAccount ? credentialText.typed : credentialText.signedIn;
  const usage = logical.usage;
  const read = usageReadLine(usage);
  const statusLine = account && account.credential !== 'set'
    ? `${kept.label}${kept.states[account.credential]}`
    : status
      ? status.rejected
        ? NEEDS_LOGIN_TEXT
        : loginStatusLine(status) !== standing.text
          ? loginStatusLine(status)
          : null
      : null;
  const editor = tierEditorOf(page.tier_forms, login.executor);
  const tierEntries = Object.entries(login.tiers ?? {});
  const staleTiers = tierEntries.filter(([tierName]) => !isTierId(tierName));
  const configuredCount = tierEntries.length;

  const perm = executionPermissionSummary(login.executor, login.permission_mode);
  const logicalKey = logical.slotKey;

  const facts: { label: string; value: string }[] = [
    ...(row.kind === 'machine'
      ? [{ label: t('acct.detail.factScope'), value: t('acct.detail.scopeMachine', { id: row.machine.id }) }]
      : [{ label: t('acct.detail.factScope'), value: t('acct.detail.scopeAll') }]),
    ...(account
      ? [{ label: t('acct.detail.factCredential'), value: isSignedInAccount ? t('acct.detail.credOfficialAuth') : t('acct.identity.managedKey') }]
      : []),
    ...(account?.provider ? [{ label: t('acct.detail.factRoute'), value: lineLine(page, account) }] : []),
    ...(own ? (() => {
      const route = effectiveRouteText(own, editor);
      return route ? [{ label: t('acct.detail.factRoute'), value: route }] : [];
    })() : []),
  ];
  const limitBadges: string[] = [
    ...(login.permission_mode ? [t('acct.detail.badgePerm', { mode: login.permission_mode })] : []),
    ...(login.timeout_ms ? [t('acct.detail.badgeTimeout', { minutes: login.timeout_ms / 60_000 })] : []),
    ...(login.max_runs ? [t('acct.detail.badgeMaxRuns', { max: login.max_runs })] : []),
    ...(login.queued_tasks > 0 ? [t('acct.detail.badgeQueued', { count: login.queued_tasks })] : []),
  ];

  const displayTitle = account
    ? account.name
    : own!.display_name || (own!.id ? page.login_aliases?.[own!.id] : undefined) || own!.account_label || formatProviderName(login.executor);
  const verifiedIdentity = row.kind === 'account'
    ? accountIdentityLine(row.account)
    : [row.login.account_label, row.login.plan_label, row.login.route_label ? t('acct.routeLabel', { route: row.login.route_label }) : null, t('acct.detail.scopeMachine', { id: row.machine.id })]
      .filter(Boolean)
      .join(' · ');

  return (
    <section
      id={account?.id ?? (own?.configured ? own.id ?? undefined : undefined)}
      aria-label={name}
      className="grid gap-5 rounded-xl bg-raised p-5 shadow-card"
    >
      <header className="flex flex-wrap items-start gap-x-3 gap-y-3">
        <div className="min-w-[min(100%,14rem)] flex-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <Dot tone={dotToneOf(standing.tone)} />
            <InlineAliasTitle
              title={displayTitle}
              placeholder={account ? account.name : formatProviderName(login.executor)}
              disabled={busy}
              allowClear={!account}
              onSave={onRename}
            />
            <Mono title={t('acct.executorTitle')} className="rounded bg-hover px-1.5 py-0.5 text-xs text-muted-foreground">
              {login.executor}
            </Mono>
            <Badge tone={standing.tone}>{standing.text}</Badge>
            {row.kind === 'machine'
              ? <Badge tone="plain">{t('acct.detail.singleMachineBadge', { id: row.machine.id })}</Badge>
              : <Badge tone="running">{logical.coverageBadge}</Badge>}
          </div>
          <div className="mt-1.5 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <span className="inline-flex items-center gap-1 rounded-md border border-border/70 bg-muted/50 px-2 py-0.5 font-mono text-[11px] text-foreground">
              <UserCheck className="size-3 text-primary" aria-hidden="true" />
              {verifiedIdentity}
            </span>
            {row.kind === 'machine' ? (
              <span>{t('acct.detail.localOnlyHint')}</span>
            ) : null}
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-1">
          {account && account.credential !== 'missing' ? (
            <Button size="sm" variant="ghost" title={t('acct.check.hint')} disabled={draft.checking} onClick={onCheck}>
              {draft.checking ? t('acct.action.checking') : t('acct.action.testConn')}
            </Button>
          ) : null}
          {status?.rest && !rejected ? (
            <Button size="sm" variant="ghost" disabled={busy} onClick={onRetry}>
              {draft.retrying ? t('acct.action.retrying') : t('acct.action.tryNow')}
            </Button>
          ) : null}
          {account?.credential === 'missing' && kept === credentialText.typed ? (
            <Button size="sm" variant="ghost" disabled={busy} onClick={onToken}>{t('acct.action.fillKey')}</Button>
          ) : null}
          {signIn ? (
            <Button size="sm" variant="ghost" disabled={busy || !signIn.available} title={signIn.available ? undefined : signIn.why} onClick={() => onRelogin(signIn.way as 'page' | 'device')}>
              {t('acct.action.relogin')}
            </Button>
          ) : null}
          <Button size="sm" disabled={busy} onClick={onEdit}>{own && !own.configured ? t('acct.action.configureTiers') : t('common.edit')}</Button>
          {account ? (
            <Menu>
              <MenuTrigger asChild>
                <Button size="icon-sm" variant="ghost" aria-label={t('common.more')} disabled={busy}><Ellipsis /></Button>
              </MenuTrigger>
              <MenuContent>
                {kept === credentialText.typed ? <MenuItem onSelect={onToken}><KeyRound />{credentialText.typed.change}</MenuItem> : null}
                <MenuItem danger onSelect={onDelete}>{t('common.delete')}</MenuItem>
              </MenuContent>
            </Menu>
          ) : own?.configured ? (
            <Button size="sm" variant="danger" disabled={busy} onClick={onDelete}>{t('common.delete')}</Button>
          ) : null}
        </div>
      </header>

      {(login.retired_tiers ?? []).map(({ tier, text }) => <Problem key={tier}>{text}</Problem>)}

      {statusLine || status?.rest?.reason || (rejected && signIn && !signIn.available) ? (
        <div
          className={cn(
            'grid gap-1 rounded-lg border px-3.5 py-2.5',
            rejected
              ? 'border-failed-border bg-failed-soft'
              : account && (status?.rest || (status && loginFull(status)))
                ? 'border-waiting-border bg-waiting-soft'
                : 'border-border bg-muted/60',
          )}
        >
          {statusLine ? (
            <p
              role="status"
              className={cn(
                'text-sm',
                rejected
                  ? 'text-destructive'
                  : account && (status?.rest || (status && loginFull(status)))
                    ? 'text-waiting-foreground'
                    : 'text-muted-foreground',
              )}
            >
              {statusLine}
            </p>
          ) : null}
          {rejected && signIn && !signIn.available ? <Note className="text-xs">{signIn.why}</Note> : null}
          {status?.rest?.reason ? <Note className="text-xs">{t('acct.detail.executorSaid', { reason: status.rest.reason })}</Note> : null}
        </div>
      ) : null}

      <div className="grid gap-3 rounded-lg border border-border/70 bg-muted/40 px-3.5 py-3 text-xs">
        <dl className="grid grid-cols-1 gap-x-4 gap-y-2.5 sm:grid-cols-3">
          <div className="min-w-0">
            <dt className="text-faint">{t('acct.detail.execPermTitle')}</dt>
            <dd className="mt-0.5 flex items-center gap-1.5 font-medium text-foreground">
              <ShieldCheck className={cn('size-3.5 flex-none', perm.autoFullAccess ? 'text-success' : 'text-waiting')} />
              <span className="wrap-anywhere">{perm.label}</span>
            </dd>
            <dd className="mt-0.5 font-mono text-2xs text-faint">{perm.mode}</dd>
          </div>
          {facts.map((item) => (
            <div key={item.label} className="min-w-0">
              <dt className="text-faint">{item.label}</dt>
              <dd className="mt-0.5 font-medium text-foreground wrap-anywhere">{item.value}</dd>
            </div>
          ))}
          <div className="min-w-0">
            <dt className="text-faint">{t('acct.detail.currentSlotTitle')}</dt>
            <dd>
              <SlotMiniPills logicalKey={logicalKey} slotsByTier={slotsByTier} onOpenPolicy={onOpenPolicy} />
            </dd>
          </div>
        </dl>
        {limitBadges.length > 0 ? (
          <div className="flex flex-wrap items-center gap-1.5 border-t border-border/60 pt-2">
            {limitBadges.map((item) => (
              <Badge key={item} tone="plain" className="wrap-anywhere">{item}</Badge>
            ))}
          </div>
        ) : null}
      </div>

      {usage.length > 0 ? (
        <div className="grid gap-2 rounded-lg border border-border/70 bg-muted/35 px-3.5 py-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-xs font-semibold text-muted-foreground">{t('acct.detail.quotaWindowsHeading')}</h3>
            <div className="flex flex-wrap items-center gap-2">
              {read ? (
                <p className="text-xs text-faint wrap-anywhere">
                  {read}
                  <span aria-hidden="true"> · </span>
                  <HashLink href="#/usage" className="text-link hover:underline">{t('acct.detail.refreshOnUsagePage')}</HashLink>
                </p>
              ) : null}
              {(account?.id ?? own?.id) ? (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="h-7 px-2 text-xs"
                  disabled={refreshingQuota}
                  onClick={onRefreshQuota}
                >
                  <RefreshCw aria-hidden="true" className={cn('size-3.5', refreshingQuota && 'animate-spin motion-reduce:animate-none')} />
                  {refreshingQuota ? t('acct.quota.refreshingEllipsis') : t('acct.quota.refreshBtn')}
                </Button>
              ) : null}
            </div>
          </div>
          <div className="grid max-w-[600px] gap-x-6 gap-y-2 sm:grid-cols-2">
            {usage.map((figure) => {
              const special = formatSpecialQuotaLabel(figure.window);
              if (special) {
                return (
                  <div key={figure.window} className="rounded-md border border-border/60 bg-background/70 px-3 py-2 text-xs">
                    <div className="text-faint">{special.label}</div>
                    <div className="mt-0.5 font-mono text-sm font-semibold text-foreground tabular-nums">{special.value}</div>
                  </div>
                );
              }
              return <QuotaWindow key={figure.window} figure={figure} />;
            })}
          </div>
          {quotaError ? <Problem role="alert" className="text-xs">{quotaError}</Problem> : null}
        </div>
      ) : (
        <TelemetrySummaryCard
          telemetry={logical.telemetry}
          note={login.executor === 'dsh' ? t('acct.detail.dshBalanceNote') : t('acct.detail.liveTokensNote')}
        />
      )}

      <div className="grid gap-2.5">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-xs font-semibold text-muted-foreground">{t('acct.detail.tiersHeading')}</h3>
          <span className="text-xs text-faint">{configuredCount > 0 ? t('acct.detail.tiersConfiguredCount', { count: configuredCount }) : t('acct.detail.tiersEmpty')}</span>
        </div>
        <LoginTierRows login={login} editor={editor} busy={busy} onReset={onResetTier} />
        {staleTiers.length > 0 ? (
          <div className="grid gap-2">
            {staleTiers.map(([tierName, tier]) => (
              <div key={tierName} title={tier.text} className="flex flex-wrap items-center gap-2 rounded-lg border border-waiting-border bg-waiting-soft px-3 py-2 text-xs">
                <Mono className="font-semibold text-foreground">{tierName}</Mono>
                <Badge tone="waiting">{tierText.stale}</Badge>
              </div>
            ))}
          </div>
        ) : null}
      </div>

      {own?.models?.reason ? <Note className="text-xs">{own.models.reason}</Note> : null}
      {own?.configured && own.refused ? <Problem>{machineLoginRefusedText(own.name)}</Problem> : null}

      {account && draft.check ? (
        <div className="grid gap-1 rounded-lg border border-border/70 bg-muted px-3.5 py-2.5">
          {draft.check.machine ? <div><CheckLine answer={draft.check.machine} /></div> : null}
          {draft.check.unchecked ? <Note>{draft.check.unchecked}</Note> : null}
          {account.models?.at ? <Note className="text-xs">{t('acct.pairColon', { label: modelText.label, value: modelsLine(account.models) })}</Note> : null}
          {draft.check.modelsFailure ? <Problem>{modelText.queryFailed(draft.check.modelsFailure)}</Problem> : null}
          {draft.check.failure ? <Problem>{draft.check.failure}</Problem> : null}
          <p className="text-xs text-faint">{t('acct.detail.checkResultAt', { time: formatTime(draft.check.at) })}</p>
        </div>
      ) : null}

      {linkedOwns && linkedOwns.length > 0 ? (
        <div className="grid gap-2 rounded-lg border border-border/75 bg-muted/35 px-3.5 py-3 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="font-semibold text-muted-foreground">{t('acct.detail.linkedOwnsTitle', { count: linkedOwns.length })}</h3>
            <span className="text-faint">{t('acct.detail.linkedOwnsHint')}</span>
          </div>
          <ul className="divide-y divide-border/60 rounded-md border border-border/70 bg-background/70">
            {linkedOwns.map((member) => (
              <li key={member.key} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
                <div className="flex min-w-0 items-center gap-2">
                  <Dot tone={member.machine.node.connected ? 'success' : 'waiting'} />
                  <Mono className="font-medium text-foreground">{`${member.machine.id}/${member.login.executor}`}</Mono>
                  <span className="text-muted-foreground">{member.machine.node.connected ? t('common.online') : t('common.offline')}</span>
                </div>
                <div className="flex items-center gap-1.5">
                  {onEditLinkedOwn ? (
                    <Button size="sm" variant="ghost" className="h-7 px-2 text-xs" disabled={busy} onClick={() => onEditLinkedOwn(member)}>
                      {t('acct.detail.editLocalTiers')}
                    </Button>
                  ) : null}
                  {onDeleteLinkedOwn ? (
                    <Button size="sm" variant="ghost" className="h-7 px-2 text-xs text-destructive hover:text-destructive" disabled={busy} onClick={() => onDeleteLinkedOwn(member)}>
                      {t('acct.detail.deleteRedundantLogin')}
                    </Button>
                  ) : null}
                </div>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      <PoolCoverageSection
        executor={login.executor}
        pools={logical.pools}
        unsignedPools={unsignedPools}
        page={page}
        busy={busy}
        onSignInMember={onSignInPoolMember}
        onRetryPool={onRetryPool}
      />

      {failure ? <Problem role="alert">{failure}</Problem> : null}
    </section>
  );
}

type Taken = (accounts: Account[], answer: unknown) => Account[];

export function AccountsPage() {
  const { t, locale } = useI18n();
  const { data, isPending, error } = useQuery(accountsQuery);
  const { data: settingsData } = useQuery({ ...settingsQuery, retry: false });
  const [policySavingKey, setPolicySavingKey] = useState<string | null>(null);
  const [policySavedKey, setPolicySavedKey] = useState<string | null>(null);
  const [query] = useSearchParams();
  const focus = query.get('login');
  const [activeTab, setActiveTab] = useState<'pool' | 'policy'>(() => {
    const hash = typeof window !== 'undefined' ? window.location.hash : '';
    return query.get('tab') === 'policy' || hash.endsWith('#policy') || hash.endsWith('#dispatch-order') ? 'policy' : 'pool';
  });
  const [search, setSearch] = useState('');
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const rowRefs = useRef(new Map<string, HTMLButtonElement>());
  const [drafts, setDrafts] = useState<Record<string, LoginDraft>>({});
  const [lines, setLines] = useState<Record<string, ProviderDraft>>({});
  const [credentialDrafts, setCredentialDrafts] = useState<Record<string, CredentialDraft>>({});
  const credentialDraft = (id: string): CredentialDraft => credentialDrafts[id] ?? CREDENTIAL_BLANK;
  const patchCredential = (id: string, part: Partial<CredentialDraft>): void => setCredentialDrafts((all) => ({ ...all, [id]: { ...(all[id] ?? CREDENTIAL_BLANK), ...part } }));
  const dropCredential = (id: string): void => setCredentialDrafts(({ [id]: _dropped, ...rest }) => rest);
  const change = useChange<AccountsAndMachines>({ mutationKey: LOGINS_CHANGE, queryKey: accountsQuery.queryKey, reread: true });
  const { busy } = change;
  const [adding, setAdding] = useState(false);
  const [loginTarget, setLoginTarget] = useState<(Extract<LoginTarget, { mode: 'relogin' }> & { way: 'page' | 'device' }) | null>(null);
  const [tokenFor, setTokenFor] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);
  const [ownRemoving, setOwnRemoving] = useState<string | null>(null);
  const [movingOrder, setMovingOrder] = useState<string | null>(null);
  const [orderError, setOrderError] = useState<string | null>(null);
  const [preserveGroupRoutes, setPreserveGroupRoutes] = useState(true);
  const [refreshingQuota, setRefreshingQuota] = useState<Record<string, boolean>>({});
  const [quotaErrors, setQuotaErrors] = useState<Record<string, string>>({});
  const refreshingQuotaRef = useRef(new Set<string>());
  const [poolSignInTarget, setPoolSignInTarget] = useState<{ machine: Machine; executor: string } | null>(null);

  const draftOf = (key: string): LoginDraft => drafts[key] ?? BLANK_LOGIN;
  const patch = (key: string, part: Partial<LoginDraft>): void => setDrafts((all) => ({ ...all, [key]: { ...(all[key] ?? BLANK_LOGIN), ...part } }));

  async function changeAccount(key: string, request: () => Promise<unknown>, taken: Taken): Promise<boolean> {
    if (!change.free()) return false;
    patch(key, { saving: true, error: null });
    try {
      await change.send(request, (page, answer) => ({ ...page, accounts: taken(page.accounts, answer) }));
      setDrafts(({ [key]: _changed, ...rest }) => rest);
      return true;
    } catch (refused) {
      patch(key, { saving: false, confirm: refused instanceof ApiError && refused.body.needs_confirm === true, error: messageOf(refused) });
      return false;
    }
  }

  async function changeCredential(account: Account): Promise<void> {
    if (!change.free()) return;
    const value = credentialDraft(account.id).value;
    patchCredential(account.id, { value: '', saving: true, error: null });
    try {
      const path = `/api/accounts/${encodeURIComponent(account.id)}/credential`;
      await change.send(() => put(path, { value }),
        (page, answer) => ({ ...page, accounts: withAccount(page.accounts, (answer as { account: Account }).account) }));
      dropCredential(account.id);
      setTokenFor((open) => (open === account.id ? null : open));
    } catch (refused) {
      patchCredential(account.id, { saving: false, error: messageOf(refused) });
    }
  }

  async function retryAccount(id: string): Promise<void> {
    if (!change.free()) return;
    patch(id, { retrying: true, error: null });
    try {
      await change.send(
        () => post(`/api/accounts/${encodeURIComponent(id)}/retry`),
        (page, answer) => ({ ...page, accounts: withAccount(page.accounts, (answer as { account: Account }).account) }),
      );
      patch(id, { retrying: false });
    } catch (refused) {
      patch(id, { retrying: false, error: messageOf(refused) });
    }
  }

  const checking = useRef(new Set<string>());
  const client = useQueryClient();
  async function checkAccount(id: string): Promise<void> {
    if (checking.current.has(id)) return;
    checking.current.add(id);
    patch(id, { checking: true });
    let check: LoginDraft['check'];
    try {
      const answer = await post<{ machine: MachineCheck | null; unchecked?: string; models?: AccountModels; models_failure?: string }>(`/api/accounts/${encodeURIComponent(id)}/check`);
      check = {
        at: Date.now(), machine: answer.machine,
        ...(answer.unchecked === undefined ? {} : { unchecked: answer.unchecked }),
        ...(answer.models_failure === undefined ? {} : { modelsFailure: answer.models_failure }),
      };
      if (answer.models) {
        client.setQueryData<AccountsAndMachines>(accountsQuery.queryKey, (page) => page && {
          ...page, accounts: page.accounts.map((each) => (each.id === id ? { ...each, models: answer.models } : each)),
        });
      }
    } catch (failure) {
      check = { at: Date.now(), failure: messageOf(failure) };
    }
    checking.current.delete(id);
    patch(id, { checking: false, check });
  }

  async function refreshQuota(loginId: string): Promise<void> {
    if (refreshingQuotaRef.current.has(loginId)) return;
    refreshingQuotaRef.current.add(loginId);
    setRefreshingQuota((all) => ({ ...all, [loginId]: true }));
    setQuotaErrors(({ [loginId]: _gone, ...rest }) => rest);
    try {
      await post('/api/quota/refresh', { login_id: loginId });
      await client.invalidateQueries({ queryKey: accountsQuery.queryKey });
    } catch (failure) {
      setQuotaErrors((all) => ({ ...all, [loginId]: messageOf(failure) }));
    } finally {
      refreshingQuotaRef.current.delete(loginId);
      setRefreshingQuota(({ [loginId]: _done, ...rest }) => rest);
    }
  }

  async function createAccount(form: AccountForm, page: AccountsAndMachines, provider?: ProviderDraft): Promise<void> {
    if (!change.free()) throw new Error(EARLIER_CHANGE);
    const { name: _named, ...body } = accountBody(form, page.permission_modes[form.executor] ?? [], provider);
    let createdId: string | null = null;
    await change.send(
      () => post<{ account: Account }>('/api/accounts', body),
      (held, answer) => {
        createdId = answer.account.id;
        return { ...held, accounts: withAccount(held.accounts, answer.account) };
      },
    );
    if (createdId) setSelectedKey(createdId);
  }

  async function saveTierSlots(tier: TierId, next: TierDispatchSlots): Promise<void> {
    setMovingOrder(tier);
    setOrderError(null);
    try {
      const answer = await put<{ dispatch_slots?: DispatchSlotsConfig; dispatch_order?: Record<string, string[]>; dispatch_config_version?: string }>(
        '/api/dispatch/slots',
        { tier, p1: next.p1, p2: next.p2, off: next.off, config_version: data?.dispatch_config_version },
      );
      client.setQueryData<AccountsAndMachines>(accountsQuery.queryKey, (page) => page && {
        ...page,
        dispatch_config_version: answer.dispatch_config_version ?? page.dispatch_config_version,
        dispatch_slots: answer.dispatch_slots ?? { ...(page.dispatch_slots ?? {}), [tier]: next },
        ...(answer.dispatch_order ? { dispatch_order: answer.dispatch_order } : {}),
      });
    } catch (failure) {
      setOrderError(messageOf(failure));
    } finally {
      setMovingOrder(null);
    }
  }

  async function savePolicySetting(key: 'quota.warnPercent' | 'dispatch.maxRunsPerMachine', value: number): Promise<void> {
    setPolicySavingKey(key);
    setOrderError(null);
    try {
      const answer = await put<{ settings: unknown }>(`/api/settings/${encodeURIComponent(key)}`, { value });
      client.setQueryData(settingsQuery.queryKey, (prev: Record<string, unknown> | undefined) => (
        prev ? { ...prev, settings: answer.settings } : prev
      ));
      setPolicySavedKey(key);
      window.setTimeout(() => setPolicySavedKey((cur) => (cur === key ? null : cur)), 2000);
    } catch (failure) {
      setOrderError(messageOf(failure));
    } finally {
      setPolicySavingKey(null);
    }
  }

  async function saveLoginConcurrency(loginIds: readonly string[], maxRuns: number | null): Promise<void> {
    setMovingOrder('max_runs');
    setOrderError(null);
    try {
      for (const id of loginIds) {
        await put(`/api/logins/${encodeURIComponent(id)}/max-runs`, { max_runs: maxRuns });
      }
      client.setQueryData<AccountsAndMachines>(accountsQuery.queryKey, (page) => {
        if (!page) return page;
        const idSet = new Set(loginIds);
        return {
          ...page,
          accounts: page.accounts.map((acc) => (idSet.has(acc.id) ? { ...acc, max_runs: maxRuns } : acc)),
          machines: page.machines.map((m) => ({
            ...m,
            logins: (m.logins ?? []).map((ml) => (ml.id && idSet.has(ml.id) ? { ...ml, max_runs: maxRuns } : ml)),
          })),
        };
      });
    } catch (failure) {
      setOrderError(messageOf(failure));
    } finally {
      setMovingOrder(null);
    }
  }

  function saveAccount(account: Account, page: AccountsAndMachines): void {
    const key = account.id;
    const { form } = draftOf(key);
    if (!form || !change.free()) return;
    const name = form.name.trim();
    const refused = name === '' ? t('acct.error.nameRequired')
      : page.accounts.some((each) => each.name === name && each.id !== account.id) ? t('acct.error.duplicateName', { name })
      : null;
    const tierProblem = refused ? null : tierRefusal(form.tiers, tierEditorOf(page.tier_forms, form.executor));
    if (refused || tierProblem) {
      const beside = tierProblem !== null && tierProblem.at !== null;
      patch(key, { error: refused ?? (beside ? null : tierProblem!.message), tierProblem: beside ? tierProblem : null });
      return;
    }
    const line = lines[key];
    const route = line === undefined ? undefined : page.provider_forms?.[form.executor]?.lines.find(({ id }) => id === line.line)?.route;
    const tiers = route === undefined ? form.tiers : withField(form.tiers, tierEditorOf(page.tier_forms, form.executor), 'provider', route);
    const body = accountBody({ ...form, tiers }, page.permission_modes[form.executor] ?? [], line === undefined ? undefined : sendableLine(line, page.provider_forms?.[form.executor]));
    void changeAccount(key, () => put(`/api/accounts/${encodeURIComponent(account.id)}`, { ...body, ...loginTierPatch(body, account) }), (accounts, answer) => withAccount(accounts, (answer as { account: Account }).account))
      .then((taken) => { if (taken) setLines(({ [key]: _saved, ...rest }) => rest); });
  }

  async function deleteAccount(account: Account): Promise<void> {
    const path = `/api/accounts/${encodeURIComponent(account.id)}`;
    const taken = await changeAccount(account.id, () => del(`${path}${draftOf(account.id).confirm ? '?confirm=1' : ''}`), (accounts) => accounts.filter((each) => each.id !== account.id));
    if (taken) setDeleting(null);
  }

  async function retryPoolLogin(poolLoginId: string): Promise<void> {
    if (!change.free()) return;
    patch(poolLoginId, { retrying: true, error: null });
    try {
      await change.send(
        () => post(`/api/logins/${encodeURIComponent(poolLoginId)}/retry`),
        (page, answer) => {
          const updated = (answer as { pool_login?: PoolLoginView }).pool_login;
          if (!updated || !page.pool_logins) return page;
          return { ...page, pool_logins: page.pool_logins.map((each) => (each.id === updated.id ? updated : each)) };
        },
      );
      patch(poolLoginId, { retrying: false });
    } catch (refused) {
      patch(poolLoginId, { retrying: false, error: messageOf(refused) });
    }
  }

  async function changeOwn(key: string, request: () => Promise<unknown>, doing: 'saving' | 'retrying' = 'saving'): Promise<boolean> {
    if (!change.free()) return false;
    patch(key, { [doing]: true, error: null });
    try {
      await change.send(request, (page, answer) => {
        const updated = (answer as { machine?: Machine }).machine;
        return updated ? { ...page, machines: page.machines.map((each) => (each.id === updated.id ? updated : each)) } : page;
      });
      setDrafts(({ [key]: _changed, ...rest }) => rest);
      return true;
    } catch (refused) {
      patch(key, { [doing]: false, error: messageOf(refused) });
      return false;
    }
  }

  function saveOwn(machine: Machine, login: MachineLogin): void {
    const key = ownKey(machine, login);
    const { form } = draftOf(key);
    if (!form || !change.free() || !data) return;
    const tierProblem = tierRefusal(form.tiers, tierEditorOf(data.tier_forms, form.executor));
    if (tierProblem) {
      const beside = tierProblem.at !== null;
      patch(key, { error: beside ? null : tierProblem.message, tierProblem: beside ? tierProblem : null });
      return;
    }
    void changeOwn(key, () => put(machineLoginPath(machine, login), loginTierPatch(loginSettingsBody(form, data.permission_modes[form.executor] ?? []), login)));
  }

  async function deleteOwn(machine: Machine, login: MachineLogin): Promise<void> {
    if (await changeOwn(ownKey(machine, login), () => del(machineLoginPath(machine, login)))) setOwnRemoving(null);
  }

  function saveGroup(key: string, executor: string, members: readonly OwnMember[]): void {
    const { form } = draftOf(key);
    if (!form || !change.free() || !data) return;
    const tierProblem = tierRefusal(form.tiers, tierEditorOf(data.tier_forms, executor));
    if (tierProblem) {
      const beside = tierProblem.at !== null;
      patch(key, { error: beside ? null : tierProblem.message, tierProblem: beside ? tierProblem : null });
      return;
    }
    const loginIds = members.map((m) => m.login.id).filter((id): id is string => Boolean(id));
    if (loginIds.length === 0) return;
    const editor = tierEditorOf(data.tier_forms, executor);
    const keepPerMachineProvider = preserveGroupRoutes && Boolean(editor?.fields.includes('provider'));
    patch(key, { saving: true, error: null });
    if (keepPerMachineProvider && editor) {
      // Preserve each machine's own route/provider (e.g. office LAN gateway vs home official API)
      // while synchronizing model, effort, permission_mode, timeout, and max_runs.
      void change.send(
        async () => {
          const updated: Machine[] = [];
          for (const member of members) {
            const memberTiers = form.tiers.map((row) => {
              if (!isTierId(row.name) || (row.value.trim() === '' && !row.held)) return row;
              const nextParsed = editor.parse(row.value);
              const existingText = member.login.tiers?.[row.name]?.text ?? '';
              const existingProvider = editor.parse(existingText)?.provider ?? '';
              if (!nextParsed) return row;
              const mergedText = editor.render({ ...nextParsed, provider: existingProvider }, row.value);
              return { ...row, value: mergedText };
            });
            const res = await put<{ machine?: Machine }>(
              machineLoginPath(member.machine, member.login),
              loginSettingsBody({ ...form, tiers: memberTiers }, data.permission_modes[executor] ?? []),
            );
            if (res.machine) updated.push(res.machine);
          }
          return { machines: updated };
        },
        (page, answer) => {
          const updated = (answer as { machines?: Machine[] }).machines ?? [];
          if (updated.length === 0) return page;
          const byId = new Map(updated.map((m) => [m.id, m]));
          return { ...page, machines: page.machines.map((each) => byId.get(each.id) ?? each) };
        },
      ).then(() => {
        setDrafts(({ [key]: _changed, ...rest }) => rest);
      }).catch((refused) => {
        patch(key, { saving: false, error: messageOf(refused) });
      });
      return;
    }
    void change.send(
      () => put('/api/logins/batch', {
        login_ids: loginIds,
        ...loginSettingsBody(form, data.permission_modes[executor] ?? []),
      }),
      (page, answer) => {
        const updated = (answer as { machines?: Machine[] }).machines ?? [];
        if (updated.length === 0) return page;
        const byId = new Map(updated.map((m) => [m.id, m]));
        return { ...page, machines: page.machines.map((each) => byId.get(each.id) ?? each) };
      },
    ).then(() => {
      setDrafts(({ [key]: _changed, ...rest }) => rest);
    }).catch((refused) => {
      patch(key, { saving: false, error: messageOf(refused) });
    });
  }

  const earlier = busy && !Object.values(credentialDrafts).some((draft) => draft.saving) && !Object.values(drafts).some((draft) => draft.saving || draft.retrying);

  const accountOf = (id: string | null): Account | undefined => (id === null ? undefined : data?.accounts.find((each) => each.id === id));
  const edited = data?.accounts.find((each) => drafts[each.id]?.form != null);
  const editing = edited === undefined ? null : { key: edited.id, account: edited, draft: draftOf(edited.id) };
  const closeEditor = (key: string): void => patch(key, { form: null, error: null, tierProblem: null });
  const tokenAccount = accountOf(tokenFor);
  const closeToken = (id: string): void => { dropCredential(id); setTokenFor(null); };
  const doomed = accountOf(deleting);

  const owns = useMemo<OwnMember[]>(
    () => (data?.machines ?? []).filter((m) => isActiveMachine(m) && !m.pool_id).flatMap((machine) =>
      (machine.logins ?? []).filter((login) => login.configured).map((login) => ({ machine, login, key: ownKey(machine, login) })),
    ),
    [data?.machines],
  );
  const resolvedAccounts = useMemo(
    () => resolveLogicalAccounts(data),
    [data, locale],
  );
  const allRows = useMemo<LoginRow[]>(() => resolvedAccounts.map((logical): LoginRow => {
    if (logical.uiKind === 'central') {
      return { kind: 'account', key: logical.key, account: logical.centralAccount!, logical };
    }
    if (logical.uiKind === 'pool') {
      return { kind: 'pool', key: logical.key, poolLogin: logical.pools[0]!, logical };
    }
    if (logical.uiKind === 'machine') {
      const m = logical.machines[0]!;
      return { kind: 'machine', key: logical.key, machine: m.machine, login: m.login, logical };
    }
    return {
      kind: 'group',
      key: logical.key,
      executor: logical.executor,
      identityLabel: logical.accountLabel,
      planLabel: logical.planLabel,
      members: logical.machines,
      logical,
    };
  }), [resolvedAccounts]);
  const groupRows = useMemo<Extract<LoginRow, { kind: 'group' }>[]>(
    () => allRows.filter((row): row is Extract<LoginRow, { kind: 'group' }> => row.kind === 'group'),
    [allRows],
  );

  const needle = search.trim().toLowerCase();
  const filteredRows = useMemo(() => {
    if (!needle) return allRows;
    const aliases = data?.login_aliases ?? {};
    return allRows.filter(({ logical }) => (
      logical.name.toLowerCase().includes(needle)
      || logical.executor.toLowerCase().includes(needle)
      || (logical.accountLabel?.toLowerCase().includes(needle) ?? false)
      || (logical.planLabel?.toLowerCase().includes(needle) ?? false)
      || (logical.route?.toLowerCase().includes(needle) ?? false)
      || (aliases[logical.aliasTarget]?.toLowerCase().includes(needle) ?? false)
      || logical.machines.some((m) =>
        m.machine.id.toLowerCase().includes(needle)
        || (m.login.display_name?.toLowerCase().includes(needle) ?? false)
        || loginName(m.login.name).toLowerCase().includes(needle),
      )
      || logical.pools.some((p) =>
        p.pool_name.toLowerCase().includes(needle)
        || p.pool_id.toLowerCase().includes(needle),
      )
    ));
  }, [allRows, needle, data?.login_aliases]);

  // Group all canonical logical accounts by Provider / Harness in canonical order:
  // Provider -> Logical Account (with orthogonal Machine / Pool coverage badges).
  const providerSections = useMemo(() => {
    const map = new Map<string, LoginRow[]>();
    for (const row of filteredRows) {
      const exec = row.logical.executor;
      const list = map.get(exec);
      if (list) list.push(row);
      else map.set(exec, [row]);
    }
    return [...map.entries()]
      .sort(([a], [b]) => {
        const diff = providerRank(a) - providerRank(b);
        return diff !== 0 ? diff : a.localeCompare(b);
      })
      .map(([executor, rows]) => ({ executor, label: formatProviderName(executor), rows }));
  }, [filteredRows]);

  const visibleRows = useMemo<LoginRow[]>(
    () => providerSections.flatMap((section) => section.rows),
    [providerSections],
  );

  const logicalEntries = useMemo(
    () => (data ? buildLogicalAccountEntries(data) : []),
    [data, locale],
  );
  const slotsByTier = useMemo(
    () => (data ? effectiveSlotsByTier(data, logicalEntries) : {
      light: { p1: [], p2: [], off: [] },
      standard: { p1: [], p2: [], off: [] },
    }),
    [data, logicalEntries],
  );

  // Sync deep-linked `?login=<id>` into the active selection (resolving central, machine, OR pool IDs).
  useEffect(() => {
    if (!data || !focus) return;
    const matched = allRows.find((row) =>
      row.key === focus
      || row.logical.slotKey === focus
      || row.logical.memberLoginIds.includes(focus),
    );
    if (matched) setSelectedKey(matched.key);
  }, [data, focus, allRows]);

  const selectedRow = visibleRows.find((row) => row.key === selectedKey) ?? visibleRows[0] ?? null;

  const focusReady = data !== undefined;
  useEffect(() => {
    if (focusReady && focus) document.getElementById(focus)?.scrollIntoView({ block: 'center' });
  }, [focusReady, focus, selectedRow?.key]);

  const handleRailKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (visibleRows.length <= 1) return;
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    const target = event.target;
    if (target instanceof Element && target.closest('input, textarea, select') !== null) return;
    event.preventDefault();
    const index = visibleRows.findIndex((row) => row.key === selectedRow?.key);
    const delta = event.key === 'ArrowDown' ? 1 : -1;
    const next = visibleRows[index < 0 ? 0 : (index + delta + visibleRows.length) % visibleRows.length];
    if (next) {
      setSelectedKey(next.key);
      rowRefs.current.get(next.key)?.focus();
    }
  };

  const editedOwn = owns.find(({ key }) => drafts[key]?.form != null);
  const editingOwn = editedOwn === undefined ? null : { ...editedOwn, draft: draftOf(editedOwn.key) };
  const editedGroup = groupRows.find(({ key }) => drafts[key]?.form != null);
  const editingGroup = editedGroup === undefined ? null : { ...editedGroup, draft: draftOf(editedGroup.key) };
  const ownDoomed = owns.find(({ key }) => key === ownRemoving) ?? null;

  async function renameLoginAlias(target: string, nextName: string | null): Promise<void> {
    const answer = await put<{ target: string; name: string | null; login_aliases: Record<string, string> }>(
      '/api/logins/alias',
      { target, name: nextName },
    );
    client.setQueryData<AccountsAndMachines>(accountsQuery.queryKey, (page) => {
      if (!page) return page;
      const accounts = page.accounts.map((acc) => (acc.id === target && answer.name ? { ...acc, name: answer.name } : acc));
      const machines = page.machines.map((m) => ({
        ...m,
        logins: (m.logins ?? []).map((l) => (l.id === target ? { ...l, display_name: answer.name } : l)),
      }));
      return { ...page, accounts, machines, login_aliases: answer.login_aliases };
    });
  }

  const renderDetail = (row: LoginRow) => {
    const unsignedPools = unsignedPoolsForExecutor(data, row.logical.executor);
    if (row.kind === 'pool') {
      const { poolLogin, logical } = row;
      const draft = draftOf(poolLogin.id);
      return (
        <PoolLoginDetail
          key={row.key}
          poolLogin={poolLogin}
          logical={logical}
          page={data!}
          slotsByTier={slotsByTier}
          usageOverride={logical.usage}
          busy={busy}
          failure={draft.error}
          refreshingQuota={Boolean(refreshingQuota[logical.refreshLoginId])}
          quotaError={quotaErrors[logical.refreshLoginId] ?? null}
          onRename={(nextName) => renameLoginAlias(logical.aliasTarget, nextName)}
          onRefreshQuota={() => void refreshQuota(logical.refreshLoginId)}
          onRetry={() => void retryPoolLogin(poolLogin.id)}
          onOpenPolicy={() => setActiveTab('policy')}
          onSignInMember={(machine) => setPoolSignInTarget({ machine, executor: poolLogin.executor })}
          onSaveTier={(login, tier, text) => changeOwn(poolLogin.id, () => put(`/api/pools/${encodeURIComponent(login.pool_id)}`, {
            tier_defaults: { [login.executor]: { [tier]: text === null ? null : { kind: 'content', text } } },
          }))}
        />
      );
    }
    if (row.kind === 'group') {
      const { logical } = row;
      const draft = draftOf(row.key);
      const refreshTarget = logical.refreshLoginId;
      return (
        <UnifiedGroupDetail
          key={row.key}
          logical={logical}
          groupKeyId={row.key}
          executor={row.executor}
          identityLabel={row.identityLabel}
          planLabel={row.planLabel}
          members={row.members}
          unsignedPools={unsignedPools}
          page={data!}
          slotsByTier={slotsByTier}
          busy={busy}
          failure={draft.form === null ? draft.error : null}
          refreshingQuota={Boolean(refreshingQuota[refreshTarget])}
          quotaError={quotaErrors[refreshTarget] ?? null}
          onRename={(nextName) => renameLoginAlias(logical.aliasTarget, nextName)}
          onRefreshQuota={() => void refreshQuota(refreshTarget)}
          onOpenPolicy={() => setActiveTab('policy')}
          onBatchEdit={() => patch(row.key, { form: formOf(row.members[0]!.login), confirm: false, error: null, tierProblem: null })}
          onEditMember={(member) => patch(member.key, { form: formOf(member.login), confirm: false, error: null, tierProblem: null })}
          onRetryMember={(member) => void changeOwn(member.key, () => post(machineLoginPath(member.machine, member.login) + '/retry'), 'retrying')}
          onDeleteMember={(member) => { patch(member.key, { confirm: false, error: null }); setOwnRemoving(member.key); }}
          onSignInPoolMember={(machine, executor) => setPoolSignInTarget({ machine, executor })}
          onRetryPool={(poolLoginId) => void retryPoolLogin(poolLoginId)}
        />
      );
    }
    const { logical } = row;
    const draft = draftOf(row.key);
    const account = row.kind === 'account' ? row.account : null;
    const own = row.kind === 'machine' ? row : null;
    const loginId = account?.id ?? own?.login.id ?? null;
    const refreshTarget = account ? account.id : logical.refreshLoginId;
    return (
      <LoginDetail
        key={row.key}
        row={row}
        page={data!}
        slotsByTier={slotsByTier}
        unsignedPools={unsignedPools}
        draft={draft}
        busy={busy}
        failure={draft.form === null && (account ? deleting !== row.key : ownRemoving !== row.key) ? draft.error : null}
        refreshingQuota={Boolean(refreshingQuota[refreshTarget])}
        quotaError={quotaErrors[refreshTarget] ?? null}
        onRename={(nextName) => renameLoginAlias(logical.aliasTarget, nextName)}
        onOpenPolicy={() => setActiveTab('policy')}
        onRefreshQuota={() => { if (loginId || refreshTarget) void refreshQuota(refreshTarget); }}
        onCheck={() => { if (account) void checkAccount(account.id); }}
        onRetry={() => { if (account) void retryAccount(account.id); else if (own) void changeOwn(row.key, () => post(machineLoginPath(own.machine, own.login) + '/retry'), 'retrying'); }}
        onRelogin={(way) => { if (account) setLoginTarget({ mode: 'relogin', account: account.id, name: account.name, way }); }}
        onResetTier={(tier) => {
          if (account) {
            void changeAccount(row.key, () => put(`/api/accounts/${encodeURIComponent(account.id)}`, {
              executor: account.executor, ...loginTierReset(account, tier),
            }), (accounts, answer) => withAccount(accounts, (answer as { account: Account }).account));
          } else if (own) {
            void changeOwn(row.key, () => put(machineLoginPath(own.machine, own.login), loginTierReset(own.login, tier)));
          }
        }}
        onEdit={() => patch(row.key, { form: formOf(account ?? own!.login), confirm: false, error: null, tierProblem: null })}
        onToken={() => { if (account) { dropCredential(account.id); setTokenFor(account.id); } }}
        onDelete={() => { patch(row.key, { confirm: false, error: null }); if (account) setDeleting(account.id); else setOwnRemoving(row.key); }}
        onEditLinkedOwn={(member) => patch(member.key, { form: formOf(member.login), confirm: false, error: null, tierProblem: null })}
        onDeleteLinkedOwn={(member) => { patch(member.key, { confirm: false, error: null }); setOwnRemoving(member.key); }}
        onSignInPoolMember={(machine, executor) => setPoolSignInTarget({ machine, executor })}
        onRetryPool={(poolLoginId) => void retryPoolLogin(poolLoginId)}
      />
    );
  };

  const standardP1Names = slotsByTier.standard.p1
    .map((k) => logicalEntries.find((e) => e.key === k)?.name)
    .filter((name): name is string => Boolean(name));

  return (
    <Page
      title={t('accounts.title')}
      width="wide"
      loading={isPending}
      failure={error?.message}
      actions={data ? <Button variant="primary" disabled={busy} onClick={() => setAdding(true)}><Plus />{t('accounts.addAccount')}</Button> : undefined}
    >
      {data ? (
        <>
          {earlier ? <Callout tone="plain" role="status" className="mb-3">{EARLIER_CHANGE}</Callout> : null}

          {allRows.length > 0 ? (
            <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
              <div role="tablist" aria-label={t('acct.viewSwitchAria')} className="inline-flex items-center rounded-lg border border-border bg-muted/70 p-0.5 text-xs">
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === 'pool'}
                  onClick={() => setActiveTab('pool')}
                  className={cn(
                    'cursor-pointer rounded-md px-3 py-1.5 font-medium tabular-nums transition-colors',
                    activeTab === 'pool'
                      ? 'bg-raised text-foreground shadow-xs'
                      : 'text-muted-foreground hover:text-foreground',
                  )}
                >
                  {`${t('accounts.tabPool')} · ${logicalEntries.length}`}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === 'policy'}
                  onClick={() => setActiveTab('policy')}
                  className={cn(
                    'inline-flex cursor-pointer items-center gap-1.5 rounded-md px-3 py-1.5 font-medium transition-colors',
                    activeTab === 'policy'
                      ? 'bg-raised text-foreground shadow-xs'
                      : 'text-muted-foreground hover:text-foreground',
                  )}
                >
                  <SlidersHorizontal className="size-3.5" aria-hidden="true" />
                  {t('accounts.tabPolicy')}
                </button>
              </div>

              {activeTab === 'pool' && standardP1Names.length > 0 ? (
                <button
                  type="button"
                  onClick={() => setActiveTab('policy')}
                  className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-border bg-raised px-2.5 py-1 text-xs text-muted-foreground transition-colors hover:border-primary hover:text-foreground"
                >
                  <span>{t('acct.standardP1Prefix')}</span>
                  <strong className="font-medium text-foreground">{standardP1Names.join(' + ')}</strong>
                  <span className="text-primary">{t('acct.decideP1Edit')}</span>
                </button>
              ) : null}
            </div>
          ) : (
            <PageLead className="mb-3">{t('acct.lead')}</PageLead>
          )}

          {allRows.length === 0 ? (
            <Empty icon={<KeyRound />} title={t('acct.emptyTitle')}>
              {t('acct.emptyBody')}
            </Empty>
          ) : activeTab === 'policy' ? (
            <div className="max-w-[960px]">
              <ConfigProposalsCard />
              <DispatchSlotsPanel
                page={data}
                entries={logicalEntries}
                slotsByTier={slotsByTier}
                busy={movingOrder !== null}
                error={orderError}
                onSaveTier={(tier, next) => void saveTierSlots(tier, next)}
                onSetConcurrency={(ids, maxRuns) => void saveLoginConcurrency(ids, maxRuns)}
                livePolicy={{
                  warnPercent: Number(settingsData?.settings.find((s) => s.key === 'quota.warnPercent')?.value ?? 85),
                  maxRunsPerMachine: Number(settingsData?.settings.find((s) => s.key === 'dispatch.maxRunsPerMachine')?.value ?? 0),
                  savingKey: policySavingKey,
                  savedKey: policySavedKey,
                  onChangeWarnPercent: (next) => void savePolicySetting('quota.warnPercent', next),
                  onChangeMaxRunsPerMachine: (next) => void savePolicySetting('dispatch.maxRunsPerMachine', next),
                }}
              />
            </div>
          ) : (
            <div className="grid grid-cols-1 items-start gap-5 shell:grid-cols-[268px_minmax(0,1fr)] wide:grid-cols-[296px_minmax(0,1fr)]">
              <aside
                aria-label={t('acct.rail.listAria')}
                className="overflow-hidden rounded-xl bg-raised shadow-card shell:sticky shell:top-4"
                onKeyDown={handleRailKeyDown}
              >
                {allRows.length > 5 ? (
                  <div className="border-b border-border/70 p-2.5">
                    <div className="relative">
                      <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-faint" aria-hidden="true" />
                      <Input
                        aria-label={t('acct.rail.searchAria')}
                        placeholder={t('acct.rail.searchPlaceholder')}
                        value={search}
                        onChange={(event) => setSearch(event.target.value)}
                        className="h-8 pl-8 text-xs"
                      />
                    </div>
                  </div>
                ) : null}

                {providerSections.length > 0 ? (
                  <div className="divide-y divide-border/70">
                    {providerSections.map((section) => (
                      <div key={section.executor}>
                        <div className="flex items-center justify-between border-b border-border/50 bg-muted/45 px-3.5 py-1.5 text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
                          <span className="inline-flex items-center gap-1.5">
                            <span aria-hidden="true" className={cn('size-1.5 rounded-full', PROVIDER_ACCENT[section.executor] ?? 'bg-muted-foreground')} />
                            {section.label}
                          </span>
                          <span className="rounded-full bg-hover px-1.5 text-[10px] leading-[16px] tabular-nums">
                            {section.rows.length}
                          </span>
                        </div>
                        <ul role="group" aria-label={t('acct.rail.providerGroupAria', { provider: section.label })} className="divide-y divide-border/50">
                          {section.rows.map((row) => {
                            const active = selectedRow?.key === row.key;
                            if (row.kind === 'account') {
                              const { account, logical } = row;
                              const standing = standingOf(account);
                              const quota = railQuotaHint(logical.usage);
                              const idLine = accountIdentityLine(account);
                              const subLeft = standing.tone !== 'success' ? `${idLine} · ${standing.text}` : idLine;
                              return (
                                <li key={row.key}>
                                  <button
                                    ref={(node) => {
                                      if (node) rowRefs.current.set(row.key, node);
                                      else rowRefs.current.delete(row.key);
                                    }}
                                    type="button"
                                    aria-label={t('acct.rail.selectAccountAria', { name: account.name })}
                                    aria-current={active ? 'true' : undefined}
                                    onClick={() => setSelectedKey(row.key)}
                                    className={cn(
                                      'relative flex w-full flex-col gap-1 px-3.5 py-2.5 text-left transition-colors hover:bg-hover/60',
                                      active && 'bg-brand-soft/45 hover:bg-brand-soft/55',
                                    )}
                                  >
                                    {active ? <span aria-hidden="true" className="absolute inset-y-2 left-0 w-[3px] rounded-r-full bg-primary" /> : null}
                                    <div className="flex items-center gap-2">
                                      <Dot tone={dotToneOf(standing.tone)} />
                                      <span className={cn('min-w-0 flex-1 truncate text-sm text-foreground', active ? 'font-semibold' : 'font-medium')}>
                                        {account.name}
                                      </span>
                                      <span className="flex-none rounded-md bg-brand-soft/80 px-1.5 py-0.5 text-[10px] font-medium text-brand-foreground tabular-nums">
                                        {logical.coverageBadge}
                                      </span>
                                    </div>
                                    <div className="flex items-center justify-between gap-2 pl-4 text-xs text-muted-foreground">
                                      <span className={cn('min-w-0 truncate font-mono text-[11px]', standing.tone === 'failed' ? 'font-medium text-failed-foreground' : standing.tone === 'waiting' ? 'text-waiting-foreground' : undefined)}>
                                        {subLeft}
                                      </span>
                                      {quota ? (
                                        <span className="flex-none text-[11px] text-muted-foreground tabular-nums">{quota}</span>
                                      ) : account.queued_tasks > 0 ? (
                                        <span className="flex-none rounded-full bg-hover px-1.5 text-[10px] leading-[16px] text-muted-foreground tabular-nums">
                                          {t('acct.detail.badgeQueued', { count: account.queued_tasks })}
                                        </span>
                                      ) : null}
                                    </div>
                                  </button>
                                </li>
                              );
                            }

                            if (row.kind === 'pool') {
                              const { poolLogin, logical } = row;
                              const standing = poolLoginStanding(poolLogin);
                              const provider = formatProviderName(poolLogin.executor);
                              const title = logical.pools.length === 1
                                ? (data.login_aliases?.[poolLogin.id] || `${poolLogin.pool_name} · ${provider}`)
                                : logical.name;
                              const quota = railQuotaHint(logical.usage);
                              const pt = logical.telemetry;
                              const subLeft = [
                                poolLogin.identity_mixed ? t('acct.pool.identityMixed') : logical.accountLabel,
                                logical.pools.length === 1
                                  ? t('acct.pool.readySummary', { signedIn: poolLogin.signed_in_members, online: poolLogin.online_members })
                                  : null,
                                ...(standing.tone !== 'success' ? [standing.text] : []),
                              ].filter(Boolean).join(' · ');
                              return (
                                <li key={row.key}>
                                  <button
                                    ref={(node) => {
                                      if (node) rowRefs.current.set(row.key, node);
                                      else rowRefs.current.delete(row.key);
                                    }}
                                    type="button"
                                    aria-label={t('acct.pool.selectAria', { name: title })}
                                    aria-current={active ? 'true' : undefined}
                                    onClick={() => setSelectedKey(row.key)}
                                    className={cn(
                                      'relative flex w-full flex-col gap-1 px-3.5 py-2.5 text-left transition-colors hover:bg-hover/60',
                                      active && 'bg-brand-soft/45 hover:bg-brand-soft/55',
                                    )}
                                  >
                                    {active ? <span aria-hidden="true" className="absolute inset-y-2 left-0 w-[3px] rounded-r-full bg-primary" /> : null}
                                    <div className="flex items-center gap-2">
                                      <Dot tone={dotToneOf(standing.tone)} />
                                      <span className={cn('min-w-0 flex-1 truncate text-sm text-foreground', active ? 'font-semibold' : 'font-medium')}>
                                        {title}
                                      </span>
                                      <span className="flex-none rounded-md bg-brand-soft/75 px-1.5 py-0.5 text-[10px] font-medium text-brand-foreground">
                                        {logical.coverageBadge}
                                      </span>
                                    </div>
                                    <div className="flex items-center justify-between gap-2 pl-4 text-xs text-muted-foreground">
                                      <span className={cn('min-w-0 truncate font-mono text-[11px] tabular-nums', standing.tone === 'failed' ? 'font-medium text-failed-foreground' : standing.tone === 'waiting' ? 'text-waiting-foreground' : undefined)}>
                                        {subLeft}
                                      </span>
                                      {quota ? (
                                        <span className="flex-none text-[11px] text-muted-foreground tabular-nums">{quota}</span>
                                      ) : pt && pt.day_tokens > 0 ? (
                                        <span className="flex-none text-[11px] text-muted-foreground tabular-nums">{`24h ${formatCompactTokens(pt.day_tokens)}`}</span>
                                      ) : null}
                                    </div>
                                  </button>
                                </li>
                              );
                            }

                            if (row.kind === 'group') {
                              const { logical } = row;
                              const provider = formatProviderName(row.executor);
                              const title = logical.name;
                              const readyCount = row.members.filter((m) => machineLoginStanding(m.login).tone === 'success').length;
                              const gt = logical.telemetry;
                              const groupQuota = railQuotaHint(logical.usage);
                              const subLeft = [
                                ...(row.identityLabel && row.identityLabel !== title ? [row.identityLabel] : []),
                                ...(row.planLabel ? [row.planLabel] : []),
                                ...(logical.route && !title.includes(logical.route) ? [logical.route] : []),
                                t('acct.rail.onlineCount', { ready: readyCount, total: row.members.length }),
                              ].join(' · ');
                              return (
                                <li key={row.key}>
                                  <button
                                    ref={(node) => {
                                      if (node) rowRefs.current.set(row.key, node);
                                      else rowRefs.current.delete(row.key);
                                    }}
                                    type="button"
                                    aria-label={t('acct.rail.selectGroupAria', { provider })}
                                    aria-current={active ? 'true' : undefined}
                                    onClick={() => setSelectedKey(row.key)}
                                    className={cn(
                                      'relative flex w-full flex-col gap-1 px-3.5 py-2.5 text-left transition-colors hover:bg-hover/60',
                                      active && 'bg-brand-soft/45 hover:bg-brand-soft/55',
                                    )}
                                  >
                                    {active ? <span aria-hidden="true" className="absolute inset-y-2 left-0 w-[3px] rounded-r-full bg-primary" /> : null}
                                    <div className="flex items-center gap-2">
                                      <Dot tone={readyCount > 0 || logical.pools.some((p) => p.signed_in_members > 0) ? 'success' : 'waiting'} />
                                      <span className={cn('min-w-0 flex-1 truncate text-sm text-foreground', active ? 'font-semibold' : 'font-medium')}>
                                        {title}
                                      </span>
                                      <span className="flex-none rounded-md bg-hover px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground tabular-nums">
                                        {logical.coverageBadge}
                                      </span>
                                    </div>
                                    <div className="flex items-center justify-between gap-2 pl-4 text-xs text-muted-foreground">
                                      <span className="min-w-0 truncate font-mono text-[11px] tabular-nums">{subLeft}</span>
                                      {groupQuota ? (
                                        <span className="flex-none text-[11px] text-muted-foreground tabular-nums">{groupQuota}</span>
                                      ) : gt && gt.day_tokens > 0 ? (
                                        <span className="flex-none text-[11px] text-muted-foreground tabular-nums">{`24h ${formatCompactTokens(gt.day_tokens)}`}</span>
                                      ) : null}
                                    </div>
                                  </button>
                                </li>
                              );
                            }

                            const { machine, login } = row;
                            const standing = machineLoginStanding(login);
                            const quota = railQuotaHint(login.status?.usage ?? []);
                            const mt = login.id ? data.login_telemetry?.[login.id] : undefined;
                            const title = login.display_name || (login.id ? data.login_aliases?.[login.id] : undefined) || login.account_label || formatProviderName(login.executor);
                            const subLeft = [
                              ...(login.account_label && login.account_label !== title ? [login.account_label] : []),
                              ...(login.plan_label ? [login.plan_label] : []),
                              ...(login.route_label ? [login.route_label] : []),
                              machine.id,
                              ...(standing.tone !== 'success' ? [standing.text] : []),
                            ].join(' · ');
                            return (
                              <li key={row.key}>
                                <button
                                  ref={(node) => {
                                    if (node) rowRefs.current.set(row.key, node);
                                    else rowRefs.current.delete(row.key);
                                  }}
                                  type="button"
                                  aria-label={ownRailLabel(machine, login)}
                                  aria-current={active ? 'true' : undefined}
                                  onClick={() => setSelectedKey(row.key)}
                                  className={cn(
                                    'relative flex w-full flex-col gap-1 px-3.5 py-2.5 text-left transition-colors hover:bg-hover/60',
                                    active && 'bg-brand-soft/45 hover:bg-brand-soft/55',
                                  )}
                                >
                                  {active ? <span aria-hidden="true" className="absolute inset-y-2 left-0 w-[3px] rounded-r-full bg-primary" /> : null}
                                  <div className="flex items-center gap-2">
                                    <Dot tone={dotToneOf(standing.tone)} />
                                    <span className={cn('min-w-0 flex-1 truncate text-sm text-foreground', active ? 'font-semibold' : 'font-medium')}>
                                      {title}
                                    </span>
                                    <span className="flex-none rounded-md bg-hover px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                                      {t('acct.rail.singleAuthorizedBadge')}
                                    </span>
                                  </div>
                                  <div className="flex items-center justify-between gap-2 pl-4 text-xs text-muted-foreground">
                                    <span className={cn('min-w-0 truncate font-mono text-[11px]', standing.tone === 'failed' ? 'font-medium text-failed-foreground' : standing.tone === 'waiting' ? 'text-waiting-foreground' : undefined)}>
                                      {subLeft}
                                    </span>
                                    {quota ? (
                                      <span className="flex-none text-[11px] text-muted-foreground tabular-nums">{quota}</span>
                                    ) : mt && mt.day_tokens > 0 ? (
                                      <span className="flex-none text-[11px] text-muted-foreground tabular-nums">{`24h ${formatCompactTokens(mt.day_tokens)}`}</span>
                                    ) : null}
                                  </div>
                                </button>
                              </li>
                            );
                          })}
                        </ul>
                      </div>
                    ))}
                  </div>
                ) : (
                  <p className="px-3.5 py-6 text-center text-xs text-faint">{t('acct.rail.noMatches')}</p>
                )}
              </aside>

              <div className="min-w-0">
                {selectedRow ? renderDetail(selectedRow) : (
                  <div className="rounded-xl bg-raised px-6 py-10 text-center shadow-card">
                    <Note className="text-xs">{t('acct.rail.noMatchesFilter')}</Note>
                  </div>
                )}
              </div>
            </div>
          )}

          <Sheet open={editing !== null} onOpenChange={(open) => { if (!open && editing && !editing.draft.saving) closeEditor(editing.key); }}>
            {editing?.draft.form ? (
              <SheetContent title={t('acct.sheet.editTitle', { name: editing.account.name })}>
                <LoginEditor
                  account={editing.account}
                  form={editing.draft.form}
                  saving={editing.draft.saving}
                  busy={busy}
                  page={data}
                  problem={editing.draft.tierProblem}
                  {...(editing.account.provider && data.provider_forms?.[editing.account.executor] ? {
                    hidden: ['provider'] as const,
                    before: (
                      <LineFields
                        form={data.provider_forms[editing.account.executor]!}
                        draft={lines[editing.key] ?? editing.account.provider}
                        disabled={editing.draft.saving}
                        onChange={(next) => setLines((all) => ({ ...all, [editing.key]: next }))}
                      />
                    ),
                  } : {})}
                  onEdit={(name, value) => setDrafts((all) => {
                    const current = all[editing.key] ?? BLANK_LOGIN;
                    if (!current.form) return all;
                    return { ...all, [editing.key]: { ...current, form: { ...current.form, [name]: value }, ...(name === 'tiers' ? { tierProblem: null } : {}) } };
                  })}
                  onSave={() => saveAccount(editing.account, data)}
                  onCancel={() => closeEditor(editing.key)}
                />
                {editing.draft.error ? <Problem role="alert" className="mt-3">{editing.draft.error}</Problem> : null}
              </SheetContent>
            ) : null}
          </Sheet>

          <Sheet open={editingOwn !== null} onOpenChange={(open) => { if (!open && editingOwn && !editingOwn.draft.saving) closeEditor(editingOwn.key); }}>
            {editingOwn && editingOwn.draft.form ? (
              <SheetContent title={t('acct.sheet.editTitle', { name: loginName(editingOwn.login.name) })} description={t('acct.sheet.editOwnDesc')}>
                <LoginEditor
                  own={editingOwn.login}
                  form={editingOwn.draft.form}
                  saving={editingOwn.draft.saving}
                  busy={busy}
                  page={data}
                  problem={editingOwn.draft.tierProblem}
                  onEdit={(name, value) => setDrafts((all) => {
                    const current = all[editingOwn.key] ?? BLANK_LOGIN;
                    if (!current.form) return all;
                    return { ...all, [editingOwn.key]: { ...current, form: { ...current.form, [name]: value }, ...(name === 'tiers' ? { tierProblem: null } : {}) } };
                  })}
                  onSave={() => saveOwn(editingOwn.machine, editingOwn.login)}
                  onCancel={() => closeEditor(editingOwn.key)}
                />
                {editingOwn.draft.error ? <Problem role="alert" className="mt-3">{editingOwn.draft.error}</Problem> : null}
              </SheetContent>
            ) : null}
          </Sheet>

          <Sheet open={editingGroup !== null} onOpenChange={(open) => { if (!open && editingGroup && !editingGroup.draft.saving) closeEditor(editingGroup.key); }}>
            {editingGroup && editingGroup.draft.form ? (
              <SheetContent
                title={t('acct.sheet.editGroupTitle', { provider: formatProviderName(editingGroup.executor), count: editingGroup.members.length })}
                description={t('acct.sheet.editGroupDesc', { machines: editingGroup.members.map((m) => m.machine.id).join(t('acct.listSep')) })}
              >
                {tierEditorOf(data.tier_forms, editingGroup.executor)?.fields.includes('provider') ? (
                  <div className="mb-4 rounded-lg border border-border bg-muted/45 px-3 py-2.5 text-xs">
                    <Choice className="items-start">
                      <Checkbox
                        aria-label={t('acct.sheet.preserveRoutesTitle')}
                        checked={preserveGroupRoutes}
                        disabled={editingGroup.draft.saving}
                        onChange={() => setPreserveGroupRoutes((prev) => !prev)}
                      />
                      <span>
                        <strong className="font-medium text-foreground">{t('acct.sheet.preserveRoutesTitle')}</strong>
                        <span className="mt-0.5 block text-muted-foreground">
                          {t('acct.sheet.preserveRoutesHint')}
                        </span>
                      </span>
                    </Choice>
                  </div>
                ) : null}
                <LoginEditor
                  own={editingGroup.members[0]!.login}
                  form={editingGroup.draft.form}
                  saving={editingGroup.draft.saving}
                  busy={busy}
                  page={data}
                  problem={editingGroup.draft.tierProblem}
                  onEdit={(name, value) => setDrafts((all) => {
                    const current = all[editingGroup.key] ?? BLANK_LOGIN;
                    if (!current.form) return all;
                    return { ...all, [editingGroup.key]: { ...current, form: { ...current.form, [name]: value }, ...(name === 'tiers' ? { tierProblem: null } : {}) } };
                  })}
                  onSave={() => saveGroup(editingGroup.key, editingGroup.executor, editingGroup.members)}
                  onCancel={() => closeEditor(editingGroup.key)}
                />
                {editingGroup.draft.error ? <Problem role="alert" className="mt-3">{editingGroup.draft.error}</Problem> : null}
              </SheetContent>
            ) : null}
          </Sheet>

          <Dialog open={tokenAccount !== undefined} onOpenChange={(open) => { if (!open && tokenAccount && !credentialDraft(tokenAccount.id).saving) closeToken(tokenAccount.id); }}>
            {tokenAccount ? (
              <DialogContent title={t('acct.dialog.replaceCredTitle', { name: tokenAccount.name, label: credentialText.typed.label })} description={t('acct.dialog.replaceCredDesc')}>
                <CredentialForm
                  account={tokenAccount}
                  draft={credentialDraft(tokenAccount.id)}
                  busy={busy}
                  onEdit={(value) => patchCredential(tokenAccount.id, { value })}
                  onSave={() => void changeCredential(tokenAccount)}
                  onCancel={() => closeToken(tokenAccount.id)}
                />
              </DialogContent>
            ) : null}
          </Dialog>

          <Confirm
            open={doomed !== undefined}
            title={t('acct.dialog.deleteAccountTitle', { name: doomed?.name ?? '' })}
            description={t('acct.dialog.deleteAccountDesc')}
            confirm={doomed && draftOf(doomed.id).saving ? t('acct.action.deleting') : t('acct.dialog.confirmDeleteAccount', { name: doomed?.name ?? '' })}
            cancel={t('acct.dialog.keepIt')}
            busy={doomed ? draftOf(doomed.id).saving : false}
            error={doomed ? draftOf(doomed.id).error : null}
            onConfirm={() => { if (doomed) void deleteAccount(doomed); }}
            onCancel={() => { if (doomed) patch(doomed.id, { confirm: false, error: null }); setDeleting(null); }}
          />

          <Confirm
            open={ownDoomed !== null}
            title={ownDoomed ? t('acct.dialog.deleteOwnTitle', { name: loginName(ownDoomed.login.name) }) : ''}
            description={t('acct.dialog.deleteOwnDesc')}
            confirm={ownDoomed && draftOf(ownDoomed.key).saving ? t('acct.action.deleting') : t('acct.dialog.confirmDelete')}
            cancel={t('acct.dialog.keepIt')}
            busy={ownDoomed ? draftOf(ownDoomed.key).saving : false}
            error={ownDoomed ? draftOf(ownDoomed.key).error : null}
            onConfirm={() => { if (ownDoomed) void deleteOwn(ownDoomed.machine, ownDoomed.login); }}
            onCancel={() => { if (ownDoomed) patch(ownDoomed.key, { error: null }); setOwnRemoving(null); }}
          />

          <Dialog open={poolSignInTarget !== null} onOpenChange={(open) => { if (!open) setPoolSignInTarget(null); }}>
            {poolSignInTarget ? (
              <DialogContent
                title={t('mach.pool.signInDialogTitle', { machine: poolSignInTarget.machine.id, executor: poolSignInTarget.executor })}
                description={t('mach.pool.signInDialogDesc')}
              >
                <MachineSignInSteps
                  executor={poolSignInTarget.executor}
                  page={data}
                  busy={busy}
                  fixedMachine={poolSignInTarget.machine}
                  poolMember
                  onBack={() => setPoolSignInTarget(null)}
                  onDone={() => {
                    setPoolSignInTarget(null);
                    void client.invalidateQueries({ queryKey: accountsQuery.queryKey });
                  }}
                />
              </DialogContent>
            ) : null}
          </Dialog>

          <AddAccountWindow open={adding} page={data} busy={busy} onCreate={(form, provider) => createAccount(form, data, provider)} onClose={() => setAdding(false)} />
          <ReloginWindow target={loginTarget?.way === 'page' ? loginTarget : null} page={data} onClose={() => setLoginTarget(null)} />
          <CodexReloginWindow target={loginTarget?.way === 'device' ? loginTarget : null} page={data} onClose={() => setLoginTarget(null)} />
        </>
      ) : null}
    </Page>
  );
}
