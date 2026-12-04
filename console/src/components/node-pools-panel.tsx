// Compute Node Pools panel (docs/design/node-pools.md): Master-Detail view separating elastic
// pools (cattle) from permanent machines (pets). Zero hardcoded host auto-reclaim; exposes
// objective member facts (labels, transport, external_id, idle_since, unfinished_tasks) with
// safety-gated explicit retirement and collapsed retired history.
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Ellipsis, KeyRound, Layers, LogIn, Plus, RefreshCw, Search, ShieldAlert } from 'lucide-react';
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { pendingUnfinishedTasks, poolStatusTone, poolVersionNeedsAction } from '@shared/node-pools.ts';
import { remainingPercent } from '@shared/labels.ts';
import { executorAuthState } from '@shared/node-protocol.ts';
import { formatTime } from '@shared/time.ts';
import { formatProviderName, formatSpecialQuotaLabel } from '@/components/account-quota-popover';
import { Callout, Card, CommandLine, CopyButton, Dot, Empty, Field, Mono, Note, Problem, StateBadge } from '@/components/bits';
import { MachineSignInSteps } from '@/components/machine-sign-in';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox, Choice, Radio } from '@/components/ui/checkbox';
import { Confirm, Dialog, DialogActions, DialogContent, Sheet, SheetContent } from '@/components/ui/dialog';
import { Input, Textarea } from '@/components/ui/input';
import { Menu, MenuContent, MenuItem, MenuTrigger, Popover, PopoverContent, PopoverTrigger } from '@/components/ui/menu';
import { ApiError, del, messageOf, post, put } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { accountsQuery, projectsQuery } from '@/lib/queries';
import type { Machine, NodePool, PoolLoginView } from '@/lib/types';
import { cn } from '@/lib/utils';

interface PoolDraft {
  isNew: boolean;
  id: string;
  name: string;
  description: string;
  maxNodes: string;
  trustLocalExecutors: string[];
  allProjects: boolean;
  projectIds: string[];
}

interface IssuedToken {
  poolId: string;
  token: string;
  mode: 'created' | 'rotated';
}

interface ForceRetireState {
  machine: Machine;
  reason: string;
  busy: boolean;
  error: string | null;
}

function emptyPoolDraft(): PoolDraft {
  return {
    isNew: true,
    id: '',
    name: '',
    description: '',
    maxNodes: '',
    trustLocalExecutors: [],
    allProjects: true,
    projectIds: [],
  };
}

function draftFromPool(pool: NodePool): PoolDraft {
  return {
    isNew: false,
    id: pool.id,
    name: pool.name,
    description: pool.description ?? '',
    maxNodes: pool.max_nodes === null ? '' : String(pool.max_nodes),
    trustLocalExecutors: [...pool.trust_local_executors],
    allProjects: pool.project_ids === null,
    projectIds: pool.project_ids ? [...pool.project_ids] : [],
  };
}

function PoolJoinCommands({ origin, poolId, token }: { origin: string; poolId: string; token?: string }) {
  const { t } = useI18n();
  const [ephemeral, setEphemeral] = useState(false);
  const quotedToken = (token ?? '<POOL_TOKEN>').replaceAll("'", "'\\''");
  const pipe = `printf '%s\\n' '${quotedToken}' | tycho node`;
  const args = `--to ${origin} --pool ${poolId} --token-fd 0`;
  const mode = ephemeral ? ' --ephemeral' : '';
  return (
    <div className="grid gap-2">
      <Choice>
        <Checkbox checked={ephemeral} onChange={(event) => setEphemeral(event.target.checked)} />
        {t('mach.pool.joinEphemeral')}
      </Choice>
      <div>
        <p className="mb-1 text-xs text-muted-foreground">{t('mach.pool.cmdDirectLabel')}</p>
        <CommandLine value={`${pipe} join ${args} --home-projection none${mode}`} />
      </div>
      <div>
        <p className="mb-1 text-xs text-muted-foreground">{t('mach.pool.cmdBridgeLabel')}</p>
        <CommandLine value={`${pipe} bridge ${args} --ssh user@host${mode}`} />
      </div>
    </div>
  );
}

type VersionFilter = 'all' | 'action' | NonNullable<Machine['pool_version']>;

function PoolVersionWarnings({ pool, onFilter }: { pool: NodePool; onFilter?: (filter: VersionFilter) => void }) {
  const { t } = useI18n();
  function count(label: string, filter: VersionFilter, tone: 'waiting' | 'plain') {
    const badge = <Badge tone={tone}>{label}</Badge>;
    return onFilter ? <button type="button" onClick={() => onFilter(filter)}>{badge}</button> : badge;
  }
  return <>
    {pool.outdated_nodes > 0 && count(t('mach.pool.versionWarnings', { count: pool.outdated_nodes }), 'action', 'waiting')}
    {pool.unreported_nodes > 0 && count(t('mach.pool.unreportedCount', { count: pool.unreported_nodes }), 'unreported', 'plain')}
  </>;
}

function PoolMemberRelease({ member, hostVersion }: { member: Machine; hostVersion: string | null | undefined }) {
  const { t } = useI18n();
  const { node, pool_version: state } = member;
  const capabilities = node.capabilities;
  const supported = [
    capabilities?.github_https_fetch && t('mach.pool.githubFetch'),
    capabilities?.lead_turns && t('mach.pool.leadTurns'),
    capabilities?.independent_review && t('mach.pool.independentReview'),
  ].filter(Boolean);
  const mode = node.auto_update === true ? 'mach.pool.autoUpdate'
    : node.ephemeral ? 'mach.pool.ephemeralMode'
    : node.auto_update === false ? 'mach.pool.manualUpdate' : 'mach.pool.updateUnknown';
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 pl-4 text-xs text-muted-foreground">
      {state && <Badge tone={poolVersionNeedsAction(state) ? 'waiting' : 'plain'} className="whitespace-normal wrap-anywhere">{t(`mach.pool.state.${state}`)}</Badge>}
      {node.release && <Mono>{node.release.version}{hostVersion && hostVersion !== node.release.version ? ` / Host ${hostVersion}` : ''}</Mono>}
      {state === 'failed' && node.release?.upgrade?.detail && <span>{node.release.upgrade.detail}</span>}
      {state === 'protocol_mismatch' && <span>{t('mach.pool.updateLauncher')}</span>}
      <span>{t(mode)}</span>
      <span>{t('mach.pool.capabilities', { list: supported.join(' · ') || t('mach.pool.noKnownCapabilities') })}</span>
    </div>
  );
}

function poolQuotaBrief(pl: PoolLoginView): string | null {
  const usage = pl.status?.usage ?? [];
  if (usage.length === 0) return null;
  for (const fig of usage) {
    const special = formatSpecialQuotaLabel(fig.window);
    if (special) return `${special.label} ${special.value}`;
  }
  const seven = usage.find((u) => u.window === 'seven_day' || u.window.startsWith('seven_day_'));
  const five = usage.find((u) => u.window === 'five_hour');
  const parts: string[] = [];
  if (five) parts.push(`5h ${remainingPercent(five.used)}%`);
  if (seven) parts.push(`7d ${remainingPercent(seven.used)}%`);
  if (parts.length > 0) return parts.join(' · ');
  return `${remainingPercent(usage[0]!.used)}%`;
}

export function NodePoolsPanel({
  pools,
  machines,
  executors,
  publicUrl,
  hostVersion,
  isWide,
  focusPoolId = null,
  focusMemberId = null,
  focusVersionAction = false,
}: {
  pools: NodePool[];
  machines: Machine[];
  executors: string[];
  publicUrl?: string | null;
  hostVersion: string | null | undefined;
  isWide: boolean;
  /** The pool a message's reference badge named, or the one holding the machine it named. */
  focusPoolId?: string | null;
  focusMemberId?: string | null;
  /** True when the owner followed the sidebar `?versions=action` deep link. */
  focusVersionAction?: boolean;
}) {
  const { t } = useI18n();
  const client = useQueryClient();
  const { data: projects = [] } = useQuery(projectsQuery);
  const { data: accountsData } = useQuery(accountsQuery);

  const [query, setQuery] = useState('');
  const [memberFilter, setMemberFilter] = useState<{ poolId: string; value: VersionFilter } | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [editing, setEditing] = useState<PoolDraft | null>(null);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [issuedToken, setIssuedToken] = useState<IssuedToken | null>(null);
  const [deletingPool, setDeletingPool] = useState<NodePool | null>(null);
  const [revokingTokenPool, setRevokingTokenPool] = useState<NodePool | null>(null);
  const [forceRetire, setForceRetire] = useState<ForceRetireState | null>(null);
  const [signInTarget, setSignInTarget] = useState<{ machine: Machine; executor: string } | null>(null);
  const [refreshingQuota, setRefreshingQuota] = useState<Record<string, boolean>>({});
  const rowRefs = useRef(new Map<string, HTMLButtonElement>());

  const idInputId = useId();
  const nameInputId = useId();
  const descInputId = useId();
  const maxNodesInputId = useId();

  const origin = (publicUrl || (typeof window !== 'undefined' ? window.location.origin : 'https://host.example.com')).replace(/\/+$/, '');

  const visiblePools = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return pools;
    return pools.filter((p) =>
      p.id.toLowerCase().includes(needle)
      || p.name.toLowerCase().includes(needle)
      || (p.description ?? '').toLowerCase().includes(needle),
    );
  }, [pools, query]);

  const explicitSelected = selectedId ? pools.find((p) => p.id === selectedId) ?? null : null;
  const activePool = isWide
    ? ((selectedId ? visiblePools.find((p) => p.id === selectedId) : undefined) ?? visiblePools[0] ?? explicitSelected)
    : explicitSelected;

  // The address named a pool: select it once, so a badge in a message lands on that pool rather
  // than on the first one, and bring its row into view in the rail.
  const appliedFocus = useRef<string | null>(null);
  useEffect(() => {
    if (focusPoolId === null || appliedFocus.current === focusPoolId) return;
    if (!pools.some((pool) => pool.id === focusPoolId)) return;
    appliedFocus.current = focusPoolId;
    setSelectedId(focusPoolId);
    rowRefs.current.get(focusPoolId)?.scrollIntoView({ block: 'nearest' });
  }, [focusPoolId, pools]);

  const appliedVersionAction = useRef(false);
  useEffect(() => {
    if (!focusVersionAction) {
      appliedVersionAction.current = false;
      return;
    }
    if (appliedVersionAction.current || focusPoolId !== null) return;
    const targetPool = pools.find((pool) => pool.outdated_nodes > 0);
    if (!targetPool) return;
    appliedVersionAction.current = true;
    setSelectedId(targetPool.id);
    setMemberFilter({ poolId: targetPool.id, value: 'action' });
    rowRefs.current.get(targetPool.id)?.scrollIntoView({ block: 'nearest' });
  }, [focusVersionAction, focusPoolId, pools]);

  useEffect(() => {
    if (!focusMemberId || activePool?.id !== focusPoolId) return;
    setMemberFilter(null);
    document.getElementById(`pool-member-${focusMemberId}`)?.scrollIntoView({ block: 'center' });
  }, [focusMemberId, focusPoolId, activePool?.id]);

  async function refresh(): Promise<void> {
    await client.invalidateQueries({ queryKey: accountsQuery.queryKey });
  }

  async function savePool(): Promise<void> {
    if (!editing || saving) return;
    if (!editing.allProjects && editing.projectIds.length === 0) {
      setFormError(t('mach.pool.fieldProjectsEmptyError'));
      return;
    }
    setSaving(true);
    setFormError(null);
    const trimmedMax = editing.maxNodes.trim();
    const maxNodes = trimmedMax === '' ? null : Number(trimmedMax);
    const body = {
      name: editing.name.trim(),
      description: editing.description.trim() || null,
      max_nodes: maxNodes,
      trust_local_executors: editing.trustLocalExecutors,
      project_ids: editing.allProjects ? null : editing.projectIds,
    };
    try {
      if (editing.isNew) {
        const res = await post<{ pool: NodePool; token: string }>('/api/pools', {
          id: editing.id.trim(),
          ...body,
        });
        setSelectedId(res.pool.id);
        setIssuedToken({ poolId: res.pool.id, token: res.token, mode: 'created' });
      } else {
        await put(`/api/pools/${encodeURIComponent(editing.id)}`, body);
      }
      setEditing(null);
      await refresh();
    } catch (error) {
      setFormError(messageOf(error));
    } finally {
      setSaving(false);
    }
  }

  async function rotateToken(pool: NodePool): Promise<void> {
    if (busyKey !== null) return;
    setBusyKey(`rotate:${pool.id}`);
    setActionError(null);
    try {
      const res = await post<{ token: string }>(`/api/pools/${encodeURIComponent(pool.id)}/token/rotate`, {});
      setIssuedToken({ poolId: pool.id, token: res.token, mode: 'rotated' });
      await refresh();
    } catch (error) {
      setActionError(messageOf(error));
    } finally {
      setBusyKey(null);
    }
  }

  async function confirmRevokeToken(): Promise<void> {
    if (!revokingTokenPool || busyKey !== null) return;
    const pool = revokingTokenPool;
    setBusyKey(`revoke:${pool.id}`);
    setActionError(null);
    try {
      await del(`/api/pools/${encodeURIComponent(pool.id)}/token`);
      if (issuedToken?.poolId === pool.id) setIssuedToken(null);
      setRevokingTokenPool(null);
      await refresh();
    } catch (error) {
      setActionError(messageOf(error));
      setRevokingTokenPool(null);
    } finally {
      setBusyKey(null);
    }
  }

  async function confirmDeletePool(): Promise<void> {
    if (!deletingPool || busyKey !== null) return;
    const pool = deletingPool;
    setBusyKey(`delete:${pool.id}`);
    setActionError(null);
    try {
      await del(`/api/pools/${encodeURIComponent(pool.id)}`);
      if (selectedId === pool.id) setSelectedId(null);
      if (issuedToken?.poolId === pool.id) setIssuedToken(null);
      setDeletingPool(null);
      await refresh();
    } catch (error) {
      setActionError(messageOf(error));
      setDeletingPool(null);
    } finally {
      setBusyKey(null);
    }
  }

  async function retireMember(machine: Machine): Promise<void> {
    if (busyKey !== null) return;
    setBusyKey(`retire:${machine.id}`);
    setActionError(null);
    try {
      await post(`/api/machines/${encodeURIComponent(machine.id)}/retire`, {});
      await refresh();
    } catch (error) {
      if (error instanceof ApiError && error.body.needs_force === true) {
        setForceRetire({ machine, reason: messageOf(error), busy: false, error: null });
      } else {
        setActionError(messageOf(error));
      }
    } finally {
      setBusyKey(null);
    }
  }

  async function confirmForceRetire(): Promise<void> {
    if (!forceRetire || forceRetire.busy) return;
    setForceRetire({ ...forceRetire, busy: true, error: null });
    try {
      await post(`/api/machines/${encodeURIComponent(forceRetire.machine.id)}/retire`, { force: true });
      setForceRetire(null);
      await refresh();
    } catch (error) {
      setForceRetire({ ...forceRetire, busy: false, error: messageOf(error) });
    }
  }

  async function confirmDestroyed(machine: Machine): Promise<void> {
    if (busyKey !== null) return;
    setBusyKey(`destroyed:${machine.id}`);
    setActionError(null);
    try {
      await post(`/api/machines/${encodeURIComponent(machine.id)}/destroyed`, {});
      await refresh();
    } catch (error) {
      setActionError(messageOf(error));
    } finally {
      setBusyKey(null);
    }
  }

  async function confirmRetained(machine: Machine): Promise<void> {
    if (busyKey !== null) return;
    setBusyKey(`retained:${machine.id}`);
    setActionError(null);
    try {
      await post(`/api/machines/${encodeURIComponent(machine.id)}/retained`, {});
      await refresh();
    } catch (error) {
      setActionError(messageOf(error));
    } finally {
      setBusyKey(null);
    }
  }

  async function refreshPoolQuota(loginId: string): Promise<void> {
    if (refreshingQuota[loginId]) return;
    setRefreshingQuota((prev) => ({ ...prev, [loginId]: true }));
    setActionError(null);
    try {
      await post('/api/quota/refresh', { login_id: loginId });
      await refresh();
    } catch (error) {
      setActionError(messageOf(error));
    } finally {
      setRefreshingQuota(({ [loginId]: _done, ...rest }) => rest);
    }
  }

  function renderPoolDetail(pool: NodePool, inSheet = false): ReactNode {
    const members = machines.filter((m) => m.pool_id === pool.id);
    const activeMembers = members.filter((m) => !m.node.ends?.left_at);
    const versionCounts = new Map<VersionFilter, number>();
    for (const { pool_version } of activeMembers) {
      if (pool_version) versionCounts.set(pool_version, (versionCounts.get(pool_version) ?? 0) + 1);
    }
    const filter = memberFilter?.poolId === pool.id ? memberFilter.value : 'all';
    const shownMembers = activeMembers.filter(m => filter === 'all' || (filter === 'action'
      ? poolVersionNeedsAction(m.pool_version ?? null) : m.pool_version === filter));
    const showMembers = (value: VersionFilter) => {
      setMemberFilter({ poolId: pool.id, value });
      document.getElementById(`pool-members-${pool.id}`)?.scrollIntoView({ block: 'nearest' });
    };
    const archivedMembers = members.filter((m) => Boolean(m.node.ends?.left_at));
    const unconfirmedDestroyed = archivedMembers.filter((m) => !m.node.ends?.destroyed_at && !m.node.ends?.retained_at).length;
    const maxText = pool.max_nodes === null ? t('mach.pool.unlimited') : String(pool.max_nodes);
    const activeIssued = issuedToken?.poolId === pool.id ? issuedToken : null;
    const commands = <PoolJoinCommands key={pool.id} origin={origin} poolId={pool.id} token={activeIssued?.token} />;
    const poolLogins = (accountsData?.pool_logins ?? []).filter((pl) => pl.pool_id === pool.id);

    const body = (
      <>
        <header className="flex flex-wrap items-start gap-x-3 gap-y-2">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <Dot tone={poolStatusTone(pool)} />
              <h2 className="min-w-0 text-base font-semibold wrap-anywhere">{pool.name}</h2>
              <Mono className="text-xs text-muted-foreground">{pool.id}</Mono>
              <Badge tone={pool.online_nodes > 0 ? 'success' : 'plain'} className="tabular-nums">
                {t('mach.pool.capacityRatio', { online: pool.online_nodes, max: maxText })}
              </Badge>
              <PoolVersionWarnings pool={pool} onFilter={showMembers} />
              {pool.queued_tasks > 0 ? (
                <Badge tone="waiting" className="tabular-nums">
                  {t('mach.exec.queued', { count: pool.queued_tasks })}
                </Badge>
              ) : null}
            </div>
            {pool.description ? (
              <p className="mt-1 text-xs text-muted-foreground wrap-anywhere">{pool.description}</p>
            ) : null}
          </div>
          <div className="flex flex-none items-center gap-1">
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={busyKey !== null}
              onClick={() => { setFormError(null); setEditing(draftFromPool(pool)); }}
            >
              {t('common.edit')}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={busyKey !== null}
              onClick={() => void rotateToken(pool)}
            >
              <KeyRound className="size-3.5" aria-hidden="true" />
              {t('mach.pool.rotateToken')}
            </Button>
            <Menu>
              <MenuTrigger asChild>
                <Button type="button" size="icon-sm" variant="ghost" aria-label={t('common.more')} disabled={busyKey !== null}>
                  <Ellipsis aria-hidden="true" />
                </Button>
              </MenuTrigger>
              <MenuContent>
                {pool.has_token ? (
                  <MenuItem danger onSelect={() => setRevokingTokenPool(pool)}>{t('mach.pool.revokeToken')}</MenuItem>
                ) : null}
                <MenuItem danger onSelect={() => setDeletingPool(pool)}>{t('mach.pool.deletePool')}</MenuItem>
              </MenuContent>
            </Menu>
          </div>
        </header>

        <dl className="grid grid-cols-2 gap-x-4 gap-y-2 rounded-lg border border-border/60 bg-surface/55 px-3 py-2.5 text-xs sm:grid-cols-4">
          <div className="min-w-0">
            <dt className="text-faint">{t('mach.pool.factCapacity')}</dt>
            <dd className="mt-0.5 tabular-nums wrap-anywhere">
              {t('mach.pool.capacitySummary', { online: pool.online_nodes, max: maxText, idle: pool.idle_nodes, busy: pool.busy_nodes })}
            </dd>
          </div>
          <div className="min-w-0">
            <dt className="text-faint">{t('mach.pool.factExecutors')}</dt>
            <dd className="mt-0.5 font-mono text-[11px] wrap-anywhere">
              {pool.trust_local_executors.length > 0 ? pool.trust_local_executors.join(', ') : t('mach.pool.none')}
            </dd>
          </div>
          <div className="min-w-0">
            <dt className="text-faint">{t('mach.pool.factScope')}</dt>
            <dd className="mt-0.5 wrap-anywhere">
              {pool.project_ids === null ? t('mach.pool.scopeAll') : t('mach.pool.scopeSelected', { count: pool.project_ids.length })}
            </dd>
          </div>
          <div className="min-w-0">
            <dt className="text-faint">{t('mach.pool.factToken')}</dt>
            <dd className="mt-0.5 wrap-anywhere">
              {pool.has_token
                ? t('mach.pool.tokenActive', { prefix: pool.token_prefix ?? 'typ_' })
                : t('mach.pool.tokenRevoked')}
            </dd>
          </div>
        </dl>

        {actionError ? <Problem role="alert">{actionError}</Problem> : null}

        {poolLogins.length > 0 ? (
          <section aria-label={t('mach.pool.loginsTitle')} className="grid gap-2 rounded-lg border border-border/70 bg-surface/50 px-3 py-2.5 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-xs font-semibold text-muted-foreground">{t('mach.pool.loginsTitle')}</h3>
              <Link to="/accounts" className="text-xs font-medium text-link no-underline hover:underline">
                {t('mach.pool.viewInAccounts')}
              </Link>
            </div>
            <ul className="divide-y divide-border/60">
              {poolLogins.map((pl) => {
                const quotaBrief = poolQuotaBrief(pl);
                const identityText = pl.identity_mixed
                  ? t('acct.pool.identityMixed')
                  : [pl.account_label, pl.plan_label].filter(Boolean).join(' · ') || t('acct.pool.localIdentityFallback');
                const readyTone = pl.status?.rejected
                  ? 'failed'
                  : pl.online_members === 0 || pl.signed_in_members === 0 || Boolean(pl.status?.rest)
                    ? 'waiting'
                    : 'success';
                const busyQuota = Boolean(refreshingQuota[pl.id]);
                return (
                  <li key={pl.id} className="flex flex-wrap items-center justify-between gap-2 py-2 first:pt-0 last:pb-0">
                    <div className="flex min-w-0 flex-wrap items-center gap-2">
                      <Dot tone={readyTone} />
                      <Link
                        to={`/accounts?login=${encodeURIComponent(pl.id)}`}
                        className="font-semibold text-foreground no-underline hover:underline"
                      >
                        {formatProviderName(pl.executor)}
                      </Link>
                      <Mono className="text-[11px] text-muted-foreground">{pl.executor}</Mono>
                      <Badge tone={pl.signed_in_members > 0 ? 'success' : 'waiting'} className="text-[10px] tabular-nums">
                        {t('acct.pool.readySummary', { signedIn: pl.signed_in_members, online: pl.online_members })}
                      </Badge>
                      <span className="truncate font-mono text-[11px] text-muted-foreground" title={identityText}>
                        {identityText}
                      </span>
                      {quotaBrief ? (
                        <span className="font-mono text-[11px] text-foreground tabular-nums">{quotaBrief}</span>
                      ) : null}
                      {pl.status?.rest ? (
                        <Badge tone="waiting" className="text-[10px]">{t('acct.status.resting')}</Badge>
                      ) : null}
                    </div>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="h-7 px-2 text-xs"
                      disabled={busyQuota || pl.online_members === 0}
                      aria-label={t('acct.quota.refreshAria', { name: `${pool.name} · ${pl.executor}` })}
                      onClick={() => void refreshPoolQuota(pl.id)}
                    >
                      <RefreshCw aria-hidden="true" className={cn('size-3', busyQuota && 'animate-spin motion-reduce:animate-none')} />
                      {t('acct.quota.refreshBtn')}
                    </Button>
                  </li>
                );
              })}
            </ul>
          </section>
        ) : null}

        {activeIssued ? (
          <Callout tone="plain" role="status" className="grid gap-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <strong className="text-xs font-semibold text-foreground">
                {activeIssued.mode === 'created' ? t('mach.pool.issuedTitleCreated') : t('mach.pool.issuedTitleRotated')}
              </strong>
              <Button type="button" size="sm" variant="ghost" onClick={() => setIssuedToken(null)}>
                {t('mach.pool.dismissToken')}
              </Button>
            </div>
            <Note className="text-xs">{t('mach.pool.issuedHint')}</Note>
            {commands}
          </Callout>
        ) : (
          <details className="rounded-lg border border-border/70 bg-surface/40 px-3 py-2 text-xs">
            <summary className="cursor-pointer select-none font-medium text-muted-foreground hover:text-foreground">
              {t('mach.pool.joinCommandsTitle')}
            </summary>
            {commands}
          </details>
        )}

        {(pool.outdated_nodes > 0) && (
          <details className="text-xs">
            <summary className="cursor-pointer font-medium text-muted-foreground hover:text-foreground">{t('mach.pool.upgradeTitle')}</summary>
            <div className="mt-1 flex items-start gap-2 text-muted-foreground">
              <p>{t('mach.pool.upgradeSteps')}</p>
              <CopyButton label={t('mach.pool.copyUpgradeSteps')} value={t('mach.pool.upgradeSteps')} />
            </div>
          </details>
        )}

        <section id={`pool-members-${pool.id}`} aria-label={t('mach.pool.activeMembersTitle', { count: activeMembers.length })} className="border-t border-border/80 pt-3">
          <h3 className="mb-2 text-xs font-semibold text-muted-foreground">
            {t('mach.pool.activeMembersTitle', { count: activeMembers.length })}
          </h3>
          {versionCounts.size > 0 && <select className="mb-2 rounded border border-border bg-surface px-2 py-1 text-xs"
            aria-label={t('mach.pool.versionFilter')} value={filter} onChange={e => showMembers(e.target.value as VersionFilter)}>
            <option value="all">{t('mach.pool.allVersions', { count: activeMembers.length })}</option>
            {pool.outdated_nodes > 0 && <option value="action">{t('mach.pool.versionWarnings', { count: pool.outdated_nodes })}</option>}
            {[...versionCounts].map(([state, count]) => <option key={state} value={state}>{t(`mach.pool.state.${state}`)} · {count}</option>)}
          </select>}
          {shownMembers.length === 0 ? (
            <Note className="text-xs">{t('mach.pool.activeMembersEmpty')}</Note>
          ) : (
            <ul className="divide-y divide-border/70 rounded-lg border border-border/70 bg-surface/40">
              {shownMembers.map((member) => {
                const draining = Boolean(member.node.ends?.drain_at);
                const activeRuns = member.active_runs ?? member.node.reported_runs;
                const pendingTasks = pendingUnfinishedTasks(member.unfinished_tasks);
                const isBridge = member.transport === 'ssh_bridge';
                const retiringThis = busyKey === `retire:${member.id}`;
                return (
                  <li key={member.uid} id={`pool-member-${member.id}`} className={cn("flex flex-wrap items-center gap-x-3 gap-y-2 px-3 py-2.5", focusMemberId === member.id && "bg-brand-soft")}>
                    <div className="min-w-0 flex-1 grid gap-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Dot tone={member.node.connected ? 'success' : 'waiting'} />
                        <span className="text-sm font-semibold text-foreground wrap-anywhere">{member.id}</span>
                        <Badge tone="plain" className="text-[11px]" title={isBridge && member.bridge_host ? t('mach.pool.transportBridgeVia', { host: member.bridge_host }) : undefined}>
                          {isBridge ? t('mach.pool.transportBridge') : t('mach.pool.transportDirect')}
                        </Badge>
                        {draining ? <Badge tone="waiting" className="text-[11px]">{t('mach.pool.drainingBadge')}</Badge> : null}
                        {(member.labels ?? []).map((label) => (
                          <Badge key={label} tone="plain" className="font-mono text-[10px]">{label}</Badge>
                        ))}
                      </div>
                      <PoolMemberRelease member={member} hostVersion={hostVersion} />
                      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 pl-4 text-xs text-muted-foreground tabular-nums">
                        <span>
                          {activeRuns > 0
                            ? t('mach.runs.running', { count: activeRuns })
                            : member.idle_since
                              ? t('mach.pool.idleSince', { at: formatTime(member.idle_since) })
                              : t('mach.runs.idle')}
                        </span>
                        {pendingTasks.length > 0 ? (
                          <Popover>
                            <PopoverTrigger asChild>
                              <button
                                type="button"
                                className="inline-flex cursor-pointer items-center rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                              >
                                <Badge tone="waiting" className="text-[10px]">
                                  <ShieldAlert className="size-3" aria-hidden="true" />
                                  {t('mach.pool.unfinishedTasks', { count: pendingTasks.length })}
                                </Badge>
                              </button>
                            </PopoverTrigger>
                            <PopoverContent className="w-80 border border-border p-2.5">
                              <p className="mb-1.5 px-1 text-xs font-semibold text-foreground">
                                {t('mach.pool.unfinishedTasksHeading', { count: pendingTasks.length })}
                              </p>
                              <ul className="grid max-h-60 gap-1 overflow-y-auto">
                                {pendingTasks.map((task) => (
                                  <li key={task.task_id}>
                                    <Link
                                      to={`/task/${encodeURIComponent(task.task_id)}`}
                                      className="flex items-start justify-between gap-2 rounded-md px-2 py-1.5 text-xs text-foreground no-underline hover:bg-hover"
                                    >
                                      <span className="grid min-w-0 flex-1 gap-0.5">
                                        <span className="font-medium wrap-anywhere">{task.title || task.task_id}</span>
                                        <Mono className="text-[10px] text-faint">{task.task_id}</Mono>
                                      </span>
                                      <StateBadge state={task.state} className="flex-none text-[10px]" />
                                    </Link>
                                  </li>
                                ))}
                              </ul>
                            </PopoverContent>
                          </Popover>
                        ) : null}
                        {member.external_id ? (
                          <Mono className="text-[11px] text-faint">{member.external_id}</Mono>
                        ) : null}
                      </div>
                      {(() => {
                        const reported = member.node.executors?.executors ?? [];
                        const relevant = pool.trust_local_executors.length > 0
                          ? reported.filter((e) => pool.trust_local_executors.includes(e.executor) && e.installed)
                          : reported.filter((e) => e.installed);
                        if (relevant.length === 0) return null;
                        return (
                          <div className="flex flex-wrap items-center gap-1.5 pl-4 pt-0.5">
                            {relevant.map((exec) => {
                              const authState = executorAuthState(exec);
                              return (
                                <span
                                  key={exec.executor}
                                  className="inline-flex items-center gap-1 rounded border border-border/70 bg-background/70 px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground"
                                  title={authState === 'signed_in' ? t('mach.pool.memberSignedIn') : authState === 'signed_out' ? t('mach.pool.memberSignedOut') : authState === 'unusable' ? t('mach.pool.memberUnusable') : t('mach.pool.memberAuthUnknown')}
                                >
                                  <Dot tone={authState === 'unusable' ? 'failed' : authState === 'signed_in' ? 'success' : authState === 'signed_out' ? 'waiting' : 'ended'} className="size-1.5" />
                                  <span>{exec.executor}</span>
                                </span>
                              );
                            })}
                          </div>
                        );
                      })()}
                    </div>
                    <div className="flex flex-none items-center gap-1">
                      {(() => {
                        if (!member.node.connected || !accountsData) return null;
                        const installedUsable = (member.node.executors?.executors ?? [])
                          .filter((e) => e.installed && e.unusable === undefined)
                          .map((e) => e.executor);
                        const preferred = pool.trust_local_executors.length > 0
                          ? pool.trust_local_executors.filter((e) => installedUsable.includes(e))
                          : installedUsable;
                        const signInChoices = preferred.length > 0 ? preferred : installedUsable;
                        if (signInChoices.length === 0) return null;
                        if (signInChoices.length === 1) {
                          const targetExec = signInChoices[0]!;
                          return (
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              disabled={draining || busyKey !== null}
                              onClick={() => setSignInTarget({ machine: member, executor: targetExec })}
                            >
                              <LogIn className="size-3.5" aria-hidden="true" />
                              {t('mach.pool.signInExecutorBtn', { executor: targetExec })}
                            </Button>
                          );
                        }
                        return (
                          <Menu>
                            <MenuTrigger asChild>
                              <Button
                                type="button"
                                size="sm"
                                variant="ghost"
                                disabled={draining || busyKey !== null}
                              >
                                <LogIn className="size-3.5" aria-hidden="true" />
                                {t('mach.pool.signInBtn')}
                              </Button>
                            </MenuTrigger>
                            <MenuContent>
                              {signInChoices.map((targetExec) => (
                                <MenuItem key={targetExec} onSelect={() => setSignInTarget({ machine: member, executor: targetExec })}>
                                  {t('mach.pool.signInExecutorItem', { executor: targetExec })}
                                </MenuItem>
                              ))}
                            </MenuContent>
                          </Menu>
                        );
                      })()}
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        disabled={draining || busyKey !== null}
                        onClick={() => void retireMember(member)}
                      >
                        {retiringThis ? t('mach.pool.retiring') : t('mach.pool.retireBtn')}
                      </Button>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </section>

        {archivedMembers.length > 0 ? (
          <details className="border-t border-border/60 pt-2.5 text-xs">
            <summary className="flex cursor-pointer select-none items-center gap-2 font-medium text-muted-foreground hover:text-foreground">
              <span>{t('mach.pool.archivedSummary', { count: archivedMembers.length })}</span>
              {unconfirmedDestroyed > 0 ? (
                <Badge tone="waiting" className="text-[10px] tabular-nums">
                  {t('mach.pool.unconfirmedCount', { count: unconfirmedDestroyed })}
                </Badge>
              ) : null}
            </summary>
            <ul className="mt-2 divide-y divide-border/60 rounded-lg border border-border/60 bg-surface/30">
              {archivedMembers.map((member) => {
                const destroyed = Boolean(member.node.ends?.destroyed_at);
                const retained = !destroyed && Boolean(member.node.ends?.retained_at);
                const busyDestroyed = busyKey === `destroyed:${member.id}`;
                const busyRetained = busyKey === `retained:${member.id}`;
                return (
                  <li key={member.uid} className="flex flex-wrap items-center gap-x-3 gap-y-1.5 px-3 py-2">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-medium text-foreground wrap-anywhere">{member.id}</span>
                        {member.external_id ? <Mono className="text-[11px] text-faint">{member.external_id}</Mono> : null}
                        <span className="text-faint">
                          {t('mach.pool.leftAt', { at: formatTime(member.node.ends?.left_at ?? null) })}
                        </span>
                      </div>
                    </div>
                    {destroyed ? (
                      <Badge tone="plain" className="text-[10px]">{t('mach.pool.destroyedConfirmed')}</Badge>
                    ) : retained ? (
                      <Badge tone="plain" className="text-[10px]">{t('mach.pool.externalRetained')}</Badge>
                    ) : (
                      <div className="flex flex-wrap items-center gap-2">
                        <Badge tone="waiting" className="text-[10px]">{t('mach.pool.destroyedPending')}</Badge>
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          disabled={busyKey !== null}
                          onClick={() => void confirmDestroyed(member)}
                        >
                          {busyDestroyed ? t('common.saving') : t('mach.pool.confirmDestroyedBtn')}
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          disabled={busyKey !== null}
                          onClick={() => void confirmRetained(member)}
                        >
                          {busyRetained ? t('common.saving') : t('mach.pool.confirmRetainedBtn')}
                        </Button>
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          </details>
        ) : null}
      </>
    );

    if (inSheet) {
      return <section aria-label={pool.name} className="grid gap-4">{body}</section>;
    }
    return <Card aria-label={pool.name} className="grid gap-4">{body}</Card>;
  }

  const rail = (
    <aside
      aria-label={t('mach.pool.railLabel')}
      className={cn(
        'flex flex-col overflow-hidden rounded-xl border border-border bg-raised shadow-card',
        isWide && 'sticky top-4 max-h-[calc(100dvh-9rem)]',
      )}
    >
      <div className="grid gap-2 border-b border-border p-2.5">
        <div className="flex items-center gap-1.5">
          <div className="relative flex-1">
            <Search aria-hidden="true" className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-faint" />
            <Input
              aria-label={t('mach.pool.filterLabel')}
              className="h-8 pl-8 text-xs"
              placeholder={t('mach.pool.filterPlaceholder')}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
          </div>
          <Button
            type="button"
            size="sm"
            variant="primary"
            className="h-8 flex-none px-2.5 text-xs"
            onClick={() => { setFormError(null); setEditing(emptyPoolDraft()); }}
          >
            <Plus className="size-3.5" aria-hidden="true" />
            {t('mach.pool.createBtn')}
          </Button>
        </div>
      </div>
      {visiblePools.length > 0 ? (
        <ul className="min-h-0 flex-1 divide-y divide-border/70 overflow-y-auto">
          {visiblePools.map((pool) => {
            const maxText = pool.max_nodes === null ? t('mach.pool.unlimited') : String(pool.max_nodes);
            const active = activePool?.id === pool.id;
            const located = focusPoolId !== null && pool.id === focusPoolId;
            return (
              <li key={pool.id}>
                <button
                  ref={(node) => {
                    if (node) rowRefs.current.set(pool.id, node);
                    else rowRefs.current.delete(pool.id);
                  }}
                  type="button"
                  aria-label={t('mach.pool.selectPool', { name: pool.name })}
                  aria-current={active ? 'true' : undefined}
                  onClick={() => setSelectedId(pool.id)}
                  className={cn(
                    'grid w-full gap-1 px-3.5 py-2.5 text-left transition-colors duration-100',
                    active ? 'bg-brand-soft/75 shadow-[inset_3px_0_0_0_var(--primary)]' : 'hover:bg-muted/70',
                    // The address named this pool: marked all round, not only on the edge the
                    // selection uses, so the badge's landing place is visible.
                    located && 'bg-brand-soft shadow-[inset_0_0_0_2px_var(--primary)]',
                  )}
                >
                  <div className="flex items-center gap-2">
                    <Dot tone={poolStatusTone(pool)} />
                    <span className="min-w-0 flex-1 truncate text-sm font-semibold text-foreground">{pool.name}</span>
                    <Badge tone="plain" className="text-[11px] tabular-nums">
                      {t('mach.pool.capacityRatio', { online: pool.online_nodes, max: maxText })}
                    </Badge>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5 pl-4 text-xs text-muted-foreground">
                    <span className="truncate font-mono text-[11px]">{pool.id}</span>
                    <PoolVersionWarnings pool={pool} />
                    {pool.queued_tasks > 0 ? (
                      <>
                        <span aria-hidden="true" className="text-faint">·</span>
                        <span className="flex-none text-waiting-foreground tabular-nums">
                          {t('mach.exec.queued', { count: pool.queued_tasks })}
                        </span>
                      </>
                    ) : null}
                  </div>
                </button>
              </li>
            );
          })}
        </ul>
      ) : (
        <Note className="px-3.5 py-6 text-center text-xs">{t('mach.pool.noMatch')}</Note>
      )}
    </aside>
  );

  return (
    <>
      {pools.length === 0 ? (
        <Empty icon={<Layers aria-hidden="true" />} title={t('mach.pool.emptyTitle')}>
          <p>{t('mach.pool.emptyBody')}</p>
          <div className="mt-3">
            <Button type="button" variant="primary" onClick={() => { setFormError(null); setEditing(emptyPoolDraft()); }}>
              <Plus aria-hidden="true" />
              {t('mach.pool.createBtn')}
            </Button>
          </div>
        </Empty>
      ) : isWide ? (
        <div className="grid grid-cols-[296px_minmax(0,1fr)] items-start gap-5">
          {rail}
          <div className="min-w-0">
            {activePool ? renderPoolDetail(activePool) : (
              <Card className="py-10 text-center">
                <Note>{t('mach.pool.selectPrompt')}</Note>
              </Card>
            )}
          </div>
        </div>
      ) : (
        rail
      )}

      {!isWide && explicitSelected ? (
        <Sheet open onOpenChange={(open) => { if (!open) setSelectedId(null); }}>
          <SheetContent title={explicitSelected.name} description={explicitSelected.id}>
            {renderPoolDetail(explicitSelected, true)}
          </SheetContent>
        </Sheet>
      ) : null}

      <Sheet open={editing !== null} onOpenChange={(open) => { if (!open && !saving) setEditing(null); }}>
        {editing ? (
          <SheetContent
            title={editing.isNew ? t('mach.pool.sheetCreateTitle') : t('mach.pool.sheetEditTitle', { id: editing.id })}
            description={t('mach.pool.sheetDesc')}
          >
            <form
              className="grid gap-4"
              onSubmit={(event) => {
                event.preventDefault();
                void savePool();
              }}
            >
              {editing.isNew ? (
                <Field htmlFor={idInputId} label={t('mach.pool.fieldId')} hint={t('mach.pool.fieldIdHint')}>
                  <Input
                    id={idInputId}
                    name="pool_id"
                    value={editing.id}
                    placeholder="gpu-pool"
                    disabled={saving}
                    autoComplete="off"
                    spellCheck={false}
                    onChange={(event) => setEditing({ ...editing, id: event.target.value })}
                  />
                </Field>
              ) : null}
              <Field htmlFor={nameInputId} label={t('mach.pool.fieldName')}>
                <Input
                  id={nameInputId}
                  name="pool_name"
                  autoComplete="off"
                  value={editing.name}
                  placeholder={t('mach.pool.fieldNamePlaceholder')}
                  disabled={saving}
                  onChange={(event) => setEditing({ ...editing, name: event.target.value })}
                />
              </Field>
              <Field htmlFor={descInputId} label={t('mach.pool.fieldDescription')}>
                <Textarea
                  id={descInputId}
                  name="pool_description"
                  rows={2}
                  value={editing.description}
                  placeholder={t('mach.pool.fieldDescriptionPlaceholder')}
                  disabled={saving}
                  onChange={(event) => setEditing({ ...editing, description: event.target.value })}
                />
              </Field>
              <Field htmlFor={maxNodesInputId} label={t('mach.pool.fieldMaxNodes')} hint={t('mach.pool.fieldMaxNodesHint')}>
                <Input
                  id={maxNodesInputId}
                  name="pool_max_nodes"
                  type="number"
                  inputMode="numeric"
                  autoComplete="off"
                  min={1}
                  step={1}
                  value={editing.maxNodes}
                  placeholder={t('mach.pool.fieldMaxNodesPlaceholder')}
                  disabled={saving}
                  onChange={(event) => setEditing({ ...editing, maxNodes: event.target.value })}
                />
              </Field>
              {executors.length > 0 ? (
                <Field label={t('mach.pool.fieldExecutors')} hint={t('mach.pool.fieldExecutorsHint')}>
                  <div className="flex flex-wrap gap-3 rounded-lg border border-border bg-surface/40 p-2.5">
                    {executors.map((exec) => {
                      const checked = editing.trustLocalExecutors.includes(exec);
                      return (
                        <Choice key={exec}>
                          <Checkbox
                            checked={checked}
                            disabled={saving}
                            onChange={(event) => {
                              const next = event.target.checked
                                ? [...editing.trustLocalExecutors, exec]
                                : editing.trustLocalExecutors.filter((each) => each !== exec);
                              setEditing({ ...editing, trustLocalExecutors: next });
                            }}
                          />
                          <Mono className="text-xs">{exec}</Mono>
                        </Choice>
                      );
                    })}
                  </div>
                </Field>
              ) : null}
              {projects.length > 0 ? (
                <Field label={t('mach.pool.fieldProjects')}>
                  <div className="grid gap-2">
                    <div className="flex flex-wrap gap-4">
                      <Choice>
                        <Radio
                          name="pool-project-scope"
                          checked={editing.allProjects}
                          disabled={saving}
                          onChange={() => setEditing({ ...editing, allProjects: true, projectIds: [] })}
                        />
                        <span className="text-xs">{t('mach.pool.fieldProjectsAll')}</span>
                      </Choice>
                      <Choice>
                        <Radio
                          name="pool-project-scope"
                          checked={!editing.allProjects}
                          disabled={saving}
                          onChange={() => setEditing({ ...editing, allProjects: false })}
                        />
                        <span className="text-xs">{t('mach.pool.fieldProjectsSelected')}</span>
                      </Choice>
                    </div>
                    {!editing.allProjects ? (
                      <div className="grid gap-1.5">
                        <div className="grid max-h-40 gap-1.5 overflow-y-auto rounded-lg border border-border p-2.5">
                          {projects.filter((p) => !p.archived_at).map((proj) => (
                            <Choice key={proj.id}>
                              <Checkbox
                                checked={editing.projectIds.includes(proj.id)}
                                disabled={saving}
                                onChange={(event) => {
                                  const next = event.target.checked
                                    ? [...editing.projectIds, proj.id]
                                    : editing.projectIds.filter((id) => id !== proj.id);
                                  setEditing({ ...editing, projectIds: next });
                                }}
                              />
                              <span className="text-xs">{proj.name}</span>
                            </Choice>
                          ))}
                        </div>
                        {editing.projectIds.length === 0 ? (
                          <Problem role="alert" className="text-xs">{t('mach.pool.fieldProjectsEmptyError')}</Problem>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                </Field>
              ) : null}
              {formError ? <Problem role="alert">{formError}</Problem> : null}
              <DialogActions>
                <Button type="button" variant="ghost" disabled={saving} onClick={() => setEditing(null)}>
                  {t('common.cancel')}
                </Button>
                <Button
                  type="submit"
                  variant="primary"
                  disabled={saving || !editing.name.trim() || (editing.isNew && !editing.id.trim()) || (!editing.allProjects && editing.projectIds.length === 0)}
                >
                  {saving ? t('common.saving') : t('common.save')}
                </Button>
              </DialogActions>
            </form>
          </SheetContent>
        ) : null}
      </Sheet>

      <Dialog open={signInTarget !== null} onOpenChange={(open) => { if (!open) setSignInTarget(null); }}>
        {signInTarget && accountsData ? (
          <DialogContent
            title={t('mach.pool.signInDialogTitle', { machine: signInTarget.machine.id, executor: signInTarget.executor })}
            description={t('mach.pool.signInDialogDesc')}
          >
            <MachineSignInSteps
              executor={signInTarget.executor}
              page={accountsData}
              busy={false}
              fixedMachine={signInTarget.machine}
              poolMember
              onBack={() => setSignInTarget(null)}
              onDone={() => {
                setSignInTarget(null);
                void refresh();
              }}
            />
          </DialogContent>
        ) : null}
      </Dialog>

      <Confirm
        open={deletingPool !== null}
        title={deletingPool ? t('mach.pool.deleteTitle', { name: deletingPool.name }) : ''}
        description={t('mach.pool.deleteDesc')}
        confirm={busyKey?.startsWith('delete:') ? t('mach.removal.deleting') : t('mach.removal.confirmDelete')}
        cancel={t('common.cancel')}
        busy={busyKey?.startsWith('delete:') ?? false}
        onConfirm={() => void confirmDeletePool()}
        onCancel={() => setDeletingPool(null)}
      />

      <Confirm
        open={revokingTokenPool !== null}
        title={revokingTokenPool ? t('mach.pool.revokeTitle', { name: revokingTokenPool.name }) : ''}
        description={t('mach.pool.revokeDesc')}
        confirm={busyKey?.startsWith('revoke:') ? t('mach.removal.revoking') : t('mach.removal.confirmRevoke')}
        cancel={t('common.cancel')}
        busy={busyKey?.startsWith('revoke:') ?? false}
        onConfirm={() => void confirmRevokeToken()}
        onCancel={() => setRevokingTokenPool(null)}
      />

      <Confirm
        open={forceRetire !== null}
        title={forceRetire ? t('mach.pool.forceRetireTitle', { id: forceRetire.machine.id }) : ''}
        description={forceRetire?.reason}
        confirm={forceRetire?.busy ? t('mach.pool.retiring') : t('mach.pool.forceRetireConfirm')}
        cancel={t('common.cancel')}
        busy={forceRetire?.busy ?? false}
        error={forceRetire?.error ?? null}
        onConfirm={() => void confirmForceRetire()}
        onCancel={() => setForceRetire(null)}
      />
    </>
  );
}
