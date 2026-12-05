// The machines page (docs/design/accounts-machines-decoupled.md "控制台"): a Master-Detail
// fleet view — compact searchable machine list on the left, focused single-machine inspection
// (runtime specs, executors, machine-own logins, diagnostics) on the right (or in a sheet on
// narrow viewports). Accounts live on their own page; machine knowledge sync lives on Knowledge.
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Check, Circle, Ellipsis, Layers, Plus, RefreshCw, Search, Server } from 'lucide-react';
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router';
import { joinDecisionText, loginFull, loginStatusLine, machineLoginRefusedText, machineEndLines, machineScopeText, machineSourceText, nodeReleaseText } from '@shared/labels.ts';
import { isHandoverEligibleSystemdNodeService, isUnmanagedOnlineService, serviceObservationText, type ServiceObservation } from '@shared/service-manager.ts';
import type { TierId } from '@shared/tiers.ts';
import { HOST_MACHINE_UNKNOWN_TEXT } from '@shared/logins.ts';
import { formatTime } from '@shared/time.ts';
import { Callout, Card, CommandLine, Details, Dot, Empty, Fact, Facts, Field, Mono, Note, Problem, Rows, SectionTitle } from '@/components/bits';
import { CheckLine } from '@/components/check-line';
import { cliFleetMatrix, ExecutorFleetPanel } from '@/components/executor-fleet-panel';
import { NodePoolsPanel } from '@/components/node-pools-panel';
import { BLANK_LOGIN, LoginEditor, LoginTierRows, type LoginDraft } from '@/components/login-form';
import { MachineSignInSteps } from '@/components/machine-sign-in';
import { Page } from '@/components/page';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Confirm, Dialog, DialogActions, DialogContent, Sheet, SheetContent } from '@/components/ui/dialog';
import { Input, Textarea } from '@/components/ui/input';
import { Menu, MenuContent, MenuItem, MenuTrigger } from '@/components/ui/menu';
import { Skeleton } from '@/components/ui/skeleton';
import { EARLIER_CHANGE, useChange } from '@/hooks/use-change';
import { ApiError, del, messageOf, post, put } from '@/lib/api';
import { useI18n, type I18nContextValue } from '@/lib/i18n';
import { accountsQuery, executorUpdatesQuery, LOGINS_CHANGE, nodeJoinsQuery } from '@/lib/queries';
import { formOf, loginSettingsBody, loginTierPatch, loginTierReset, tierEditorOf, tierRefusal, type TierEditor } from '@/lib/accounts';
import {
  executorsCaption, executorsEmptyText, executorInstalledText, executorLoginText, executorWhereText, inviteExecutorsText, inviteMaterialText,
  inviteRevocable, inviteUsedText, inviteValidText, isPermanentActiveMachine, isActiveMachine, joinExpiryText, joinGuide, machineExecutorRows, machineLoginPath, machineLoginStanding, machineRemoval, nodeRunsText, nodeStateLine,
  type JoinGuide,
  type MachineExecutorRow,
} from '@/lib/machines';
import type { AccountsAndMachines, Invite, Machine, MachineCheck, MachineLogin, MachineNode, PendingJoin } from '@/lib/types';
import { cn } from '@/lib/utils';

const WIDE_QUERY = '(min-width: 1024px)';

function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState<boolean>(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
    return window.matchMedia(query).matches;
  });
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return undefined;
    const mql = window.matchMedia(query);
    setMatches(mql.matches);
    const onChange = (event: MediaQueryListEvent) => setMatches(event.matches);
    mql.addEventListener('change', onChange);
    return () => mql.removeEventListener('change', onChange);
  }, [query]);
  return matches;
}

const machineKey = (id: string): string => '/machine/' + id;
// A machine's own login's form. No account has this key: an account name has no slash.
const ownKey = (machine: Machine, login: MachineLogin): string => '/login/' + (login.id ?? `${machine.uid}/${login.executor}`);
interface MachineForm { note: string }
interface MachineHandoverFeedback {
  ok: boolean;
  message: string;
  at: number;
}
interface MachineDraft {
  form: MachineForm | null;
  error: string | null;
  saving: boolean;
  confirm: boolean;
  checking: boolean;
  check: LoginDraft['check'];
  handingOver: boolean;
  handoverError: string | null;
  handover: MachineHandoverFeedback | null;
}
const MACHINE_BLANK: MachineDraft = {
  form: null,
  error: null,
  saving: false,
  confirm: false,
  checking: false,
  check: null,
  handingOver: false,
  handoverError: null,
  handover: null,
};
const machineForm = (machine: Machine): MachineForm => ({ note: machine.note ?? '' });

function renderWithMono(template: string, value: string): ReactNode {
  const idx = template.indexOf('\u0000');
  if (idx === -1) return template;
  return <>{template.slice(0, idx)}<Mono>{value}</Mono>{template.slice(idx + 1)}</>;
}

function shortPlatform(platform: string | null | undefined, t: I18nContextValue['t']): string {
  if (!platform) return t('mach.platformUnknown');
  const first = platform.trim().split(/\s+/)[0] ?? platform;
  if (first === 'win32') return 'Windows';
  if (first === 'darwin') return 'macOS';
  if (first === 'linux') return 'Linux';
  return first;
}

function machineAttentionReasons({ node }: Machine, t: I18nContextValue['t']): string[] {
  const reasons: string[] = [];
  if (node.bounded_output === 1 && node.output) {
    const { capacity, unknown_sources } = node.output;
    if (capacity.issue) reasons.push(t('mach.output.issue', { issue: capacity.issue }));
    if (capacity.available_runs === 0) reasons.push(t('mach.output.noSlots'));
    if (unknown_sources) reasons.push(t('mach.output.unverified', { count: unknown_sources }));
  }
  for (const service of node.service_manager?.services ?? []) {
    if (service.problem || (service.installed && !service.running && !node.connected)) {
      reasons.push(serviceObservationText(service, { connected: node.connected }));
    }
  }
  return reasons;
}

function machineServiceNotices({ node }: Machine): ServiceObservation[] {
  const notices: ServiceObservation[] = [];
  for (const service of node.service_manager?.services ?? []) {
    if (isUnmanagedOnlineService(service, node.connected)) {
      notices.push(service);
    }
  }
  return notices;
}

function JoinSteps({ guide }: { guide: JoinGuide }) {
  const { t } = useI18n();
  return (
    <ol className="grid list-decimal gap-3 pl-5 marker:text-faint">
      <li>
        {t('mach.join.step1')}
        <CommandLine value={guide.command} className="mt-1.5" />
        {guide.unreachable ? <Note className="mt-1.5 text-xs">{guide.unreachable}</Note> : null}
      </li>
      <li>{t('mach.join.step2')}</li>
      <li>{renderWithMono(t('mach.join.step3', { cmd: '\u0000' }), 'tycho node service install')}</li>
    </ol>
  );
}

function PendingJoinRow({ join, onDecided }: { join: PendingJoin; onDecided: (message: string) => void }) {
  const { t } = useI18n();
  const client = useQueryClient();
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const expired = Date.parse(join.expires_at) <= Date.now();
  const validCode = /^[0-9]{6}$/.test(code);

  async function decide(approve: boolean): Promise<void> {
    if (busy || !validCode) return;
    if (join.code && code !== join.code) {
      setError(t('mach.join.codeMismatch'));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const decision = await post<{ name: string }>('/api/admissions/' + (approve ? 'approve' : 'reject'), {
        kind: 'machine',
        code,
      });
      onDecided(joinDecisionText(approve, decision.name));
      void client.invalidateQueries({ queryKey: accountsQuery.queryKey });
      void client.invalidateQueries({ queryKey: nodeJoinsQuery.queryKey });
    } catch (refused) {
      setError(messageOf(refused));
    } finally {
      setBusy(false);
    }
  }

  return (
    <li className="grid gap-1.5 px-3.5 py-2.5">
      <div>
        <strong className="font-semibold wrap-anywhere">{join.name}</strong>
        <p className="text-xs text-muted-foreground wrap-anywhere">{join.platform} · {join.hostname}</p>
        <p className="text-xs text-muted-foreground">{joinExpiryText(join.expires_at)}</p>
      </div>
      {!expired ? (
        <form
          className="flex flex-wrap items-center gap-2 pt-0.5"
          onSubmit={(event) => {
            event.preventDefault();
            void decide(true);
          }}
        >
          <Input
            aria-label={t('mach.join.codeInputLabel', { name: join.name })}
            inputMode="numeric"
            autoComplete="one-time-code"
            autoCorrect="off"
            autoCapitalize="none"
            spellCheck={false}
            pattern="[0-9]{6}"
            maxLength={6}
            placeholder={t('mach.join.codePlaceholder')}
            className="h-8 w-36 font-mono text-xs tracking-[0.2em]"
            value={code}
            disabled={busy}
            onChange={(event) => {
              setCode(event.target.value);
              if (error) setError(null);
            }}
          />
          <Button type="submit" size="sm" variant="primary" disabled={busy || !validCode}>
            {busy ? t('mach.join.processing') : t('nav.admit')}
          </Button>
          <Button type="button" size="sm" variant="danger" disabled={busy || !validCode} onClick={() => void decide(false)}>
            {t('mach.join.reject')}
          </Button>
        </form>
      ) : null}
      {error ? <Problem role="alert" className="text-xs">{error}</Problem> : null}
    </li>
  );
}

function PendingJoins() {
  const { t } = useI18n();
  const { data, isPending, error } = useQuery(nodeJoinsQuery);
  const [notice, setNotice] = useState<string | null>(null);
  return (
    <section aria-label={t('mach.join.pendingTitle')} className="mt-5 border-t border-border pt-4">
      <h3 className="text-sm font-semibold">{t('mach.join.pendingTitle')}</h3>
      <Note className="mt-0.5 mb-2 text-xs">{t('mach.join.pendingHint')}</Note>
      {notice ? <Callout tone="plain" role="status" className="mb-2">{notice}</Callout> : null}
      {isPending ? <Skeleton className="h-12" /> : null}
      {error ? <Problem role="alert">{messageOf(error)}</Problem> : null}
      {data?.length ? (
        <Rows>
          <ul className="divide-y divide-border">
            {data.map((join) => (
              <PendingJoinRow key={join.code} join={join} onDecided={setNotice} />
            ))}
          </ul>
        </Rows>
      ) : null}
      {data && data.length === 0 ? <Note>{t('mach.join.pendingEmpty')}</Note> : null}
    </section>
  );
}

function EndLines({ ends }: { ends: MachineNode['ends'] }) {
  const { t } = useI18n();
  if (!ends) return null;
  return (
    <ul aria-label={t('mach.endsLabel')} className="grid gap-1 text-xs">
      {machineEndLines(ends).map((line) => (
        <li key={line.key} data-done={line.done} className="flex items-baseline gap-2">
          {line.done
            ? <Check aria-hidden="true" className="size-3.5 flex-none translate-y-0.5 text-success" />
            : <Circle aria-hidden="true" className="size-3.5 flex-none translate-y-0.5 text-faint" />}
          <span className="w-20 flex-none text-muted-foreground">{line.label}</span>
          <span className={cn('min-w-0 wrap-anywhere', line.done ? undefined : 'text-muted-foreground')}>{line.text}</span>
        </li>
      ))}
    </ul>
  );
}

function Invites({ invites, busy, revoking, failures, onRevoke }: {
  invites: Invite[];
  busy: boolean;
  revoking: string | null;
  failures: Record<string, string>;
  onRevoke: (invite: Invite) => void;
}) {
  const { t } = useI18n();
  return (
    <section aria-label={t('mach.invite.title')} className="mt-8">
      <SectionTitle>{t('mach.invite.title')}</SectionTitle>
      <Note className="mb-2 max-w-[72ch] text-xs">{t('mach.invite.desc')}</Note>
      <Rows>
        <ul className="divide-y divide-border">
          {invites.map((invite) => (
            <li key={invite.id} className="grid gap-1.5 px-3.5 py-3">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <span className="text-sm font-semibold wrap-anywhere">{renderWithMono(t('mach.invite.task', { id: '\u0000' }), invite.task_id)}</span>
                <span className="text-xs text-muted-foreground wrap-anywhere">{renderWithMono(t('mach.invite.project', { id: '\u0000' }), invite.project_id)}</span>
                <span className="text-xs">{inviteUsedText(invite)}</span>
                <span className="text-xs text-muted-foreground">{inviteValidText(invite)}</span>
                {inviteRevocable(invite) ? (
                  <Button size="sm" variant="danger" className="ml-auto" disabled={busy || revoking !== null} onClick={() => onRevoke(invite)}>
                    {revoking === invite.id ? t('mach.removal.revoking') : t('mach.invite.revokeAction')}
                  </Button>
                ) : null}
              </div>
              <Facts className="gap-y-0.5 text-xs">
                <Fact label={t('mach.invite.executorsLabel')}>{inviteExecutorsText(invite.executors)}</Fact>
                <Fact label={t('mach.invite.materialLabel')}>{inviteMaterialText(invite.material)}</Fact>
                <Fact label={t('mach.invite.machinesLabel')}>{invite.machines.length ? invite.machines.join(t('mach.listSep')) : t('mach.invite.noneYet')}</Fact>
              </Facts>
              {failures[invite.id] ? <Problem role="alert">{failures[invite.id]}</Problem> : null}
            </li>
          ))}
        </ul>
      </Rows>
    </section>
  );
}

const rowName = (machine: Machine, row: MachineExecutorRow, t: I18nContextValue['t']): string =>
  row.login === null
    ? t('mach.exec.rowName', { machine: machine.id, executor: row.executor })
    : t('mach.exec.rowLoginName', { machine: machine.id, executor: row.executor });

const isUninstalledRow = (row: MachineExecutorRow): boolean =>
  row.login === null && row.reported?.installed === false && !row.reported.error && !row.reported.unusable;

function ExecutorBlock({ machine, row, login, editor, draft, busy, failure, canSignIn, onEdit, onRetry, onDelete, onSignIn, onResetTier }: {
  machine: Machine;
  row: MachineExecutorRow;
  login: MachineLogin | null;
  editor: TierEditor | undefined;
  draft: LoginDraft;
  busy: boolean;
  failure: string | null;
  canSignIn: boolean;
  onEdit: () => void;
  onRetry: () => void;
  onDelete: () => void;
  onSignIn: () => void;
  onResetTier: (tier: TierId) => void;
}) {
  const { t } = useI18n();
  const managed = machine.managed_routes?.[row.executor];
  const where = executorWhereText(row);
  const standing = login && (!managed || login.configured) ? machineLoginStanding(login) : null;
  const status = login?.status;
  const facts: [string, string][] = [[t('mach.exec.localCli'), executorLoginText(row)]];
  return (
    <div
      role="group"
      aria-label={rowName(machine, row, t)}
      className="flex min-w-0 flex-col gap-2 rounded-xl border border-border bg-surface/65 p-3"
    >
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <Mono className="text-sm font-semibold">{row.executor}</Mono>
        <span className="text-xs text-muted-foreground wrap-anywhere">{executorInstalledText(row)}</span>
        {standing ? <Badge tone={standing.tone} className="ml-auto">{managed ? t('mach.exec.localStatus', { status: standing.text }) : standing.text}</Badge> : null}
      </div>
      {managed ? <p className="text-sm font-medium">{t(`mach.managed.${managed}`)}</p> : null}
      {managed && login?.configured ? <Note>{t('mach.managed.localScope', { machine: machine.id })}</Note> : null}
      {where ? <p title={where} className="truncate font-mono text-[11px] text-faint">{where}</p> : null}
      {!managed && row.reported?.auth_state === 'signed_out' && <p className="text-sm font-medium">{t('mach.exec.needsLogin')}</p>}
      {row.reported?.unusable ? <Problem className="text-xs">{row.reported.unusable}</Problem> : null}
      <dl className="grid grid-cols-[max-content_minmax(0,1fr)] gap-x-3 gap-y-0.5 text-xs">
        {facts.map(([label, value]) => (
          <div key={label} className="contents">
            <dt className="text-faint">{label}</dt>
            <dd className="min-w-0 wrap-anywhere">{value}</dd>
          </div>
        ))}
      </dl>
      {login || canSignIn ? (
        <div className="mt-auto grid gap-1.5 border-t border-border/60 pt-2">
          {login ? (
            <>
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <span className="text-[11px] text-faint">{t('mach.exec.localLogin')}</span>
                {login.queued_tasks > 0 ? <span className="text-xs text-muted-foreground">{t('mach.exec.queued', { count: login.queued_tasks })}</span> : null}
              </div>
              {login.configured ? <LoginTierRows login={login} editor={editor} busy={busy} onReset={onResetTier} /> : null}
              {login.models?.reason ? <Note className="text-xs">{login.models.reason}</Note> : null}
              {login.configured && status && (status.rest || loginFull(status)) ? <Note className="text-xs">{loginStatusLine(status)}</Note> : null}
              {login.configured && login.refused ? <Problem className="text-xs">{machineLoginRefusedText(login.name)}</Problem> : null}
            </>
          ) : null}
          <div className="-ml-2 flex flex-wrap items-center gap-1">
            {login ? <Button size="sm" variant="ghost" disabled={busy} onClick={onEdit}>{login.configured ? t('common.edit') : t('mach.exec.setTiers')}</Button> : null}
            {canSignIn ? <Button size="sm" variant="ghost" disabled={busy} onClick={onSignIn}>{managed === 'available' ? t('mach.managed.useLocal') : t('mach.exec.reSignIn')}</Button> : null}
            {login && status?.rest ? <Button size="sm" variant="ghost" disabled={busy} onClick={onRetry}>{draft.retrying ? t('mach.exec.retrying') : t('mach.exec.tryNow')}</Button> : null}
            {login && login.configured ? <Button size="sm" variant="danger" disabled={busy} onClick={onDelete}>{t('common.delete')}</Button> : null}
          </div>
          {failure ? <Problem role="alert" className="text-xs">{failure}</Problem> : null}
        </div>
      ) : null}
    </div>
  );
}

function FleetRow({ machine, isHost, active, located, buttonRef, onSelect }: {
  machine: Machine;
  isHost: boolean;
  active: boolean;
  located?: boolean;
  buttonRef?: (node: HTMLButtonElement | null) => void;
  onSelect: () => void;
}) {
  const { t } = useI18n();
  const { node } = machine;
  const rows = machineExecutorRows(machine);
  const installed = rows.filter((row) => !isUninstalledRow(row) || Boolean(machine.managed_routes?.[row.executor])).map((row) => row.executor);
  const reasons = machineAttentionReasons(machine, t);
  const reasonId = useId();
  return (
    <li>
      <button
        ref={buttonRef}
        type="button"
        aria-label={t('mach.fleet.selectMachine', { id: machine.id })}
        aria-describedby={reasons.length ? reasonId : undefined}
        aria-current={active ? 'true' : undefined}
        onClick={onSelect}
        className={cn(
          'group grid w-full gap-1 px-3.5 py-2.5 text-left transition-colors duration-100',
          active ? 'bg-brand-soft/75 shadow-[inset_3px_0_0_0_var(--primary)]' : 'hover:bg-muted/70',
          // A row the address named: marked all round, not just on the edge the selection uses.
          located && 'bg-brand-soft shadow-[inset_0_0_0_2px_var(--primary)]',
        )}
      >
        <div className="flex items-center gap-2">
          <Dot tone={node.connected ? 'success' : 'waiting'} />
          <span className="min-w-0 flex-1 truncate text-sm font-semibold text-foreground">{machine.id}</span>
          {isHost ? <Badge tone="plain" className="text-[11px]">{t('mach.badge.host')}</Badge> : null}
          {node.ephemeral ? <Badge tone="plain" className="text-[11px]">{t('mach.badge.ephemeral')}</Badge> : null}
          {node.connected && node.reported_runs > 0 ? (
            <Badge tone="plain" className="text-[11px] tabular-nums">{t('mach.fleet.rounds', { count: node.reported_runs })}</Badge>
          ) : !node.connected ? (
            <span className="flex-none text-[11px] text-faint">{t('common.offline')}</span>
          ) : null}
        </div>
        <div className="flex items-center gap-1.5 pl-4 text-xs text-muted-foreground">
          <span className="flex-none">{shortPlatform(node.platform, t)}</span>
          <span aria-hidden="true" className="text-faint">·</span>
          <span className="min-w-0 flex-1 truncate font-mono text-[11px]">
            {installed.length > 0 ? installed.join(', ') : (node.executors ? t('mach.fleet.zeroExecutors') : t('mach.fleet.notReported'))}
          </span>
          {reasons.length > 0 ? <Dot tone="waiting" className="flex-none" /> : null}
        </div>
        {reasons.length > 0 && <span id={reasonId} className="hidden pl-4 text-xs text-waiting-foreground group-hover:block group-focus-visible:block">{reasons.join(' · ')}</span>}
        {machine.note ? (
          <p className="truncate pl-4 text-[11px] text-faint">{machine.note}</p>
        ) : null}
      </button>
    </li>
  );
}

function NoteForm({ draft, busy, onEdit, onSave, onCancel }: {
  draft: MachineDraft;
  busy: boolean;
  onEdit: (note: string) => void;
  onSave: () => void;
  onCancel: () => void;
}) {
  const { t } = useI18n();
  const id = useId();
  return (
    <form className="grid gap-4" onSubmit={(event) => { event.preventDefault(); onSave(); }}>
      <Field htmlFor={id} label={t('mach.note.label')} hint={t('mach.note.hint')}>
        <Textarea id={id} rows={2} className="max-h-[40vh] overflow-y-auto" value={draft.form?.note ?? ''} disabled={draft.saving} onChange={(event) => onEdit(event.target.value)} />
      </Field>
      <Note className="text-xs">{t('mach.nameFixed')}</Note>
      {draft.error ? <Problem role="alert">{draft.error}</Problem> : null}
      <DialogActions>
        <Button variant="ghost" disabled={draft.saving} onClick={onCancel}>{t('common.cancel')}</Button>
        <Button type="submit" variant="primary" disabled={busy}>{draft.saving ? t('mach.note.saving') : t('common.save')}</Button>
      </DialogActions>
    </form>
  );
}

function removalQuestion(machine: Machine, keeps: boolean, t: I18nContextValue['t']): { title: string; description: string } {
  if (keeps) return { title: t('mach.removal.revokeTitle', { id: machine.id }), description: t('mach.removal.revokeDesc') };
  if (machine.node.ephemeral) return { title: t('mach.removal.deleteRecordTitle', { id: machine.id }), description: t('mach.removal.deleteRecordDesc') };
  return { title: t('mach.removal.deleteTitle', { id: machine.id }), description: t('mach.removal.deleteDesc') };
}

export function MachinesPage() {
  const { t } = useI18n();
  const isWide = useMediaQuery(WIDE_QUERY);
  const { data, isPending, error } = useQuery(accountsQuery);
  const { data: fleetStatus } = useQuery(executorUpdatesQuery);
  // A message's reference badge names a machine or a pool in the address: the page opens on
  // the side that holds it and points at it.
  const [params, setParams] = useSearchParams();
  const showVersionIssues = params.get('versions') === 'action';
  const askedMachine = params.get('machine');
  const askedPool = params.get('pool');
  const [activeTab, setActiveTab] = useState<'machines' | 'pools' | 'cli-updates'>('machines');
  const tabRefs = useRef<Partial<Record<'machines' | 'pools' | 'cli-updates', HTMLButtonElement | null>>>({});
  const tabBaseId = useId();
  const [drafts, setDrafts] = useState<Record<string, LoginDraft>>({});
  const [machineDrafts, setMachineDrafts] = useState<Record<string, MachineDraft>>({});
  const machineDraft = (key: string): MachineDraft => machineDrafts[key] ?? MACHINE_BLANK;
  const patchMachine = (key: string, part: Partial<MachineDraft>): void => setMachineDrafts((all) => ({ ...all, [key]: { ...(all[key] ?? MACHINE_BLANK), ...part } }));
  const [adding, setAdding] = useState(false);
  const [signingIn, setSigningIn] = useState<{ machine: Machine; executor: string } | null>(null);
  const [statusFilter, setStatusFilter] = useState<'all' | 'online' | 'offline' | 'ephemeral'>('all');
  const [query, setQuery] = useState('');
  const [selectedUid, setSelectedUid] = useState<string | null>(null);
  const rowRefs = useRef(new Map<string, HTMLButtonElement>());
  const [removing, setRemoving] = useState<string | null>(null);
  const [handingOverId, setHandingOverId] = useState<string | null>(null);
  const [ownRemoving, setOwnRemoving] = useState<string | null>(null);
  const [revoking, setRevoking] = useState<string | null>(null);
  const [inviteFailures, setInviteFailures] = useState<Record<string, string>>({});
  const change = useChange<AccountsAndMachines>({ mutationKey: LOGINS_CHANGE, queryKey: accountsQuery.queryKey, reread: true });
  const { busy } = change;

  const draftOf = (key: string): LoginDraft => drafts[key] ?? BLANK_LOGIN;
  const patch = (key: string, part: Partial<LoginDraft>): void => setDrafts((all) => ({ ...all, [key]: { ...(all[key] ?? BLANK_LOGIN), ...part } }));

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

  const ownPath = (machine: Machine, login: MachineLogin): string => machineLoginPath(machine, login);

  function saveOwn(machine: Machine, login: MachineLogin, page: AccountsAndMachines): void {
    const key = ownKey(machine, login);
    const { form } = draftOf(key);
    if (!form || !change.free()) return;
    const tierProblem = tierRefusal(form.tiers, tierEditorOf(page.tier_forms, form.executor));
    if (tierProblem) {
      const beside = tierProblem.at !== null;
      patch(key, { error: beside ? null : tierProblem.message, tierProblem: beside ? tierProblem : null });
      return;
    }
    void changeOwn(key, () => put(ownPath(machine, login), loginTierPatch(loginSettingsBody(form, page.permission_modes[form.executor] ?? []), login)));
  }

  async function deleteOwn(machine: Machine, login: MachineLogin): Promise<void> {
    if (await changeOwn(ownKey(machine, login), () => del(ownPath(machine, login)))) setOwnRemoving(null);
  }

  async function changeMachine(key: string, request: () => Promise<unknown>, taken: (machines: Machine[], answer: unknown) => Machine[]): Promise<boolean> {
    if (!change.free()) return false;
    patchMachine(key, { saving: true, error: null });
    try {
      await change.send(request, (page, answer) => ({ ...page, machines: taken(page.machines, answer) }));
      setMachineDrafts(({ [key]: _changed, ...rest }) => rest);
      return true;
    } catch (refused) {
      patchMachine(key, { saving: false, confirm: refused instanceof ApiError && refused.body.needs_confirm === true, error: messageOf(refused) });
      return false;
    }
  }

  function saveNote(machine: Machine): void {
    const key = machineKey(machine.id);
    const { form } = machineDraft(key);
    if (!form || !change.free()) return;
    void changeMachine(key, () => put('/api/machines/' + encodeURIComponent(machine.id), { note: form.note.trim() || null }), (machines, answer) => {
      const updated = (answer as { machine: Machine }).machine;
      return machines.map((each) => (each.id === updated.id ? updated : each));
    });
  }

  async function removeMachine(machine: Machine): Promise<void> {
    const key = machineKey(machine.id);
    const path = '/api/machines/' + encodeURIComponent(machine.id);
    const { keeps } = machineRemoval(machine);
    const taken = await changeMachine(key, () => del(path + (machineDraft(key).confirm ? '?confirm=1' : '')), (machines) => (keeps ? machines : machines.filter((each) => each.id !== machine.id)));
    if (taken) {
      setRemoving(null);
      if (!keeps && selectedUid === machine.uid) setSelectedUid(null);
    }
  }

  const checking = useRef(new Set<string>());
  const client = useQueryClient();
  async function checkMachine(machine: Machine): Promise<void> {
    const key = machineKey(machine.id);
    if (checking.current.has(key)) return;
    checking.current.add(key);
    patchMachine(key, { checking: true });
    let check: MachineDraft['check'];
    try {
      const answer = await post<MachineCheck>('/api/machines/' + encodeURIComponent(machine.id) + '/check');
      check = { at: Date.now(), machine: answer };
      if (answer.reachable) void client.invalidateQueries({ queryKey: accountsQuery.queryKey });
    } catch (failure) {
      check = { at: Date.now(), failure: messageOf(failure) };
    }
    checking.current.delete(key);
    patchMachine(key, { checking: false, check });
  }

  const handingOver = useRef(new Set<string>());
  async function handoverMachineService(machine: Machine): Promise<void> {
    const key = machineKey(machine.id);
    if (handingOver.current.has(key)) return;
    handingOver.current.add(key);
    patchMachine(key, { handingOver: true, handoverError: null });
    try {
      const answer = await post<{ ok: boolean; handed_over: boolean; unit?: string | null }>(
        '/api/machines/' + encodeURIComponent(machine.id) + '/handover-service',
        {},
      );
      const message = answer.unit
        ? t('mach.service.handoverSuccessWithUnit', { unit: answer.unit })
        : t('mach.service.handoverSuccess');
      patchMachine(key, {
        handingOver: false,
        handoverError: null,
        handover: { ok: true, message, at: Date.now() },
      });
      setHandingOverId(null);
      void client.invalidateQueries({ queryKey: accountsQuery.queryKey });
    } catch (failure) {
      const message = messageOf(failure);
      patchMachine(key, {
        handingOver: false,
        handoverError: message,
        handover: { ok: false, message, at: Date.now() },
      });
    } finally {
      handingOver.current.delete(key);
    }
  }

  async function revokeInvite(invite: Invite): Promise<void> {
    if (!change.free()) return;
    setRevoking(invite.id);
    setInviteFailures(({ [invite.id]: _gone, ...rest }) => rest);
    try {
      await change.send(() => del('/api/invites/' + encodeURIComponent(invite.id)), (page) => page);
    } catch (refused) {
      setInviteFailures((all) => ({ ...all, [invite.id]: messageOf(refused) }));
    } finally {
      setRevoking(null);
    }
  }

  const allMachines = data?.machines ?? [];
  const pools = data?.pools ?? [];
  const machines = useMemo(() => allMachines.filter((m) => !m.pool_id), [allMachines]);
  const activeStandaloneMachines = useMemo(() => machines.filter(isActiveMachine), [machines]);
  const poolVersionIssues = pools.reduce((sum, pool) => sum + (pool.outdated_nodes ?? 0), 0);
  const fleetCounts = useMemo(() => ({
    all: activeStandaloneMachines.length,
    online: activeStandaloneMachines.filter((m) => m.node.connected).length,
    offline: activeStandaloneMachines.filter((m) => !m.node.connected).length,
    ephemeral: machines.filter((m) => m.node.ephemeral).length,
  }), [activeStandaloneMachines, machines]);
  const visibleMachines = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const source = statusFilter === 'online' || statusFilter === 'offline' ? activeStandaloneMachines : machines;
    return source.filter((m) => {
      if (statusFilter === 'online' && !m.node.connected) return false;
      if (statusFilter === 'offline' && m.node.connected) return false;
      if (statusFilter === 'ephemeral' && !m.node.ephemeral) return false;
      if (needle === '') return true;
      return m.id.toLowerCase().includes(needle)
        || m.host.toLowerCase().includes(needle)
        || (m.note ?? '').toLowerCase().includes(needle);
    });
  }, [machines, activeStandaloneMachines, statusFilter, query]);

  const explicitSelected = selectedUid ? machines.find((m) => m.uid === selectedUid) ?? null : null;
  const activeMachine = isWide
    ? ((selectedUid ? visibleMachines.find((m) => m.uid === selectedUid) : undefined) ?? visibleMachines[0] ?? explicitSelected)
    : explicitSelected;

  // A machine a pool holds is not in this rail: the address then leads to the pool it belongs
  // to, which is where the page lists it.
  const poolInAddress = askedPool ?? (askedMachine === null
    ? null
    : allMachines.find((machine) => machine.id === askedMachine)?.pool_id ?? null);

  // Applied once per address: the page opens where the badge pointed, and the owner browses on
  // from there without the address pulling the view back.
  const appliedAddress = useRef<string | null>(null);
  useEffect(() => {
    if (showVersionIssues) {
      if (appliedAddress.current === 'version-issues') return;
      setActiveTab('pools');
      appliedAddress.current = 'version-issues';
      return;
    }
    if (askedMachine === null && poolInAddress === null) return;
    const address = askedMachine === null ? `pool:${poolInAddress}` : `machine:${askedMachine}`;
    if (appliedAddress.current === address) return;
    if (askedMachine !== null && !allMachines.some((machine) => machine.id === askedMachine)) return;
    appliedAddress.current = address;
    if (poolInAddress !== null) {
      setActiveTab('pools');
      return;
    }
    setActiveTab('machines');
    const target = allMachines.find((machine) => machine.id === askedMachine);
    if (!target) return;
    setSelectedUid(target.uid);
    rowRefs.current.get(target.uid)?.scrollIntoView({ block: 'nearest' });
  }, [askedMachine, poolInAddress, allMachines, showVersionIssues]);

  const handleRailKeyDown = (event: ReactKeyboardEvent<HTMLUListElement>) => {
    if (!isWide || visibleMachines.length <= 1) return;
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    const currentIndex = activeMachine ? visibleMachines.findIndex((m) => m.uid === activeMachine.uid) : -1;
    const delta = event.key === 'ArrowDown' ? 1 : -1;
    const nextIndex = currentIndex < 0 ? 0 : (currentIndex + delta + visibleMachines.length) % visibleMachines.length;
    const next = visibleMachines[nextIndex];
    if (next) {
      event.preventDefault();
      setSelectedUid(next.uid);
      rowRefs.current.get(next.uid)?.focus();
    }
  };

  function machineDetail(machine: Machine, inSheet = false): ReactNode {
    const key = machineKey(machine.id);
    const draft = machineDraft(key);
    const node = machine.node;
    const removal = machineRemoval(machine);
    const report = node.executors ?? null;
    const rows = machineExecutorRows(machine);
    const activeRows = rows.filter((row) => !isUninstalledRow(row) || Boolean(machine.managed_routes?.[row.executor]));
    const uninstalledRows = rows.filter(row => isUninstalledRow(row) && !machine.managed_routes?.[row.executor]);
    const scope = machineScopeText(node.scope);
    const isHost = data?.host_machine !== undefined && data.host_machine === machine.id;

    const outputBody = node.bounded_output !== 1
      ? t('mach.output.needUpgrade')
      : node.output?.capacity.issue
        ? t('mach.output.issue', { issue: node.output.capacity.issue })
        : node.output
          ? t('mach.output.capacity', {
            used: Math.ceil(node.output.capacity.used_bytes / 1048576),
            reserved: Math.ceil(node.output.capacity.reserved_bytes / 1048576),
            other: node.output.capacity.other_node_reserved_bytes
              ? t('mach.output.otherReserved', { mib: Math.ceil(node.output.capacity.other_node_reserved_bytes / 1048576) })
              : '',
            external: Math.ceil(node.output.capacity.external_bytes / 1048576),
            limit: Math.ceil(node.output.capacity.limit_bytes / 1048576),
            available: node.output.capacity.available_runs,
            unknown: node.output.unknown_sources
              ? t('mach.output.unknownSources', { count: node.output.unknown_sources })
              : '',
          })
          : t('mach.output.waitingReport');
    const outputText = t('mach.output.summary', { body: outputBody });
    const outputAttention = node.bounded_output !== 1;
    const serviceAttention = !node.service_manager || !node.connected;
    const serviceSection = (
      <section aria-label={t('mach.service.ariaLabel', { id: machine.id })}>
        <h3 className="text-xs font-semibold text-muted-foreground">{t('mach.service.title')}</h3>
        {node.service_manager ? <>
          {node.service_manager.services.map((service) => <Note key={service.role}>{serviceObservationText(service, { connected: node.connected })}</Note>)}
          <p className="text-xs text-faint">
            {node.connected
              ? t('mach.service.observedOnline', { at: formatTime(node.service_manager.observed_at) })
              : t('mach.service.observedOffline', { at: formatTime(node.service_manager.observed_at) })}
          </p>
        </> : <Note>{t('mach.service.notReported')}</Note>}
      </section>
    );

    const body = (
      <>
        <header className="flex flex-wrap items-start gap-x-3 gap-y-2">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <Dot tone={node.connected ? 'success' : 'waiting'} />
              <h2 title={t('mach.nameFixed')} className="min-w-0 text-base font-semibold wrap-anywhere">{machine.id}</h2>
              {isHost ? <Badge tone="plain">{t('mach.badge.host')}</Badge> : null}
              {node.ephemeral ? <Badge tone="plain">{t('mach.badge.ephemeral')}</Badge> : null}
              <Badge tone={node.connected ? 'success' : 'waiting'}>{nodeStateLine(node)}</Badge>
              {node.connected ? <span className="text-xs text-muted-foreground">{nodeRunsText(node.reported_runs, node.reported_unknown)}</span> : null}
            </div>
          </div>
          <div className="flex flex-none items-center gap-0.5">
            <Button size="sm" variant="ghost" title={t('mach.checkHint')} disabled={draft.checking} onClick={() => void checkMachine(machine)}>{draft.checking ? t('mach.checking') : t('mach.checkConnection')}</Button>
            <Menu>
              <MenuTrigger asChild><Button size="icon-sm" variant="ghost" aria-label={t('common.more')} disabled={busy}><Ellipsis /></Button></MenuTrigger>
              <MenuContent>
                <MenuItem onSelect={() => patchMachine(key, { form: machineForm(machine), confirm: false, error: null })}>{machine.note ? t('mach.note.edit') : t('mach.note.add')}</MenuItem>
                <MenuItem danger onSelect={() => { patchMachine(key, { confirm: false, error: null }); setRemoving(machine.id); }}>{removal.action}</MenuItem>
              </MenuContent>
            </Menu>
          </div>
        </header>

        <dl className="grid grid-cols-2 gap-x-4 gap-y-2 rounded-lg border border-border/60 bg-surface/55 px-3 py-2.5 text-xs sm:grid-cols-4">
          <div className="min-w-0">
            <dt className="text-faint">{`${t('mach.spec.hostname')} `}</dt>
            <dd className="mt-0.5 wrap-anywhere"><Mono>{machine.host}</Mono></dd>
          </div>
          <div className="min-w-0">
            <dt className="text-faint">{t('mach.spec.os')}</dt>
            <dd className="mt-0.5 wrap-anywhere">{node.platform ?? t('mach.spec.notReported')}</dd>
          </div>
          <div className="min-w-0">
            <dt className="text-faint">{t('mach.spec.source')}</dt>
            <dd className="mt-0.5 wrap-anywhere">{machineSourceText(node.source)}</dd>
          </div>
          <div className="min-w-0">
            <dt className="text-faint">{t('mach.spec.version')}</dt>
            <dd className="mt-0.5 wrap-anywhere">{nodeReleaseText(node.release, data?.host_version ?? null)}</dd>
          </div>
          {scope ? (
            <div className="col-span-full border-t border-border/50 pt-1.5 text-muted-foreground wrap-anywhere">{scope}</div>
          ) : null}
        </dl>

        {machine.note ? <p className="rounded-md bg-surface/60 px-2.5 py-1.5 text-xs text-muted-foreground wrap-anywhere"><span className="mr-1.5 text-faint">{t('mach.note.label')}</span>{machine.note}</p> : null}

        {draft.check ? (
          <div className="grid gap-1 rounded-md bg-muted px-3 py-2">
            {draft.check.machine ? <div><CheckLine answer={draft.check.machine} /></div> : null}
            {draft.check.failure ? <Problem>{draft.check.failure}</Problem> : null}
            <p className="text-xs text-faint">{t('mach.checkResultAt', { at: formatTime(draft.check.at) })}</p>
          </div>
        ) : null}

        {machineAttentionReasons(machine, t).map(reason => <p key={reason} className="text-xs text-waiting-foreground">{reason}</p>)}
        {!serviceAttention ? machineServiceNotices(machine).map((service) => {
          const canHandover = isHandoverEligibleSystemdNodeService(service, node.connected)
            && !node.ephemeral
            && machine.transport !== 'ssh_bridge';
          return (
            <div key={service.role} className="flex flex-wrap items-center justify-between gap-2">
              <Note className="text-xs">{serviceObservationText(service, { connected: node.connected })}</Note>
              {canHandover ? (
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={draft.handingOver}
                  onClick={() => {
                    patchMachine(key, { handoverError: null });
                    setHandingOverId(machine.id);
                  }}
                >
                  {draft.handingOver ? t('mach.service.handoverSending') : t('mach.service.handoverBtn')}
                </Button>
              ) : null}
            </div>
          );
        }) : null}
        {draft.handover && (draft.handover.ok || handingOverId !== machine.id) ? (
          draft.handover.ok
            ? <Note role="status" className="text-xs">{draft.handover.message}</Note>
            : <Problem role="alert" className="text-xs">{draft.handover.message}</Problem>
        ) : null}
        {outputAttention ? <Note className="text-xs">{outputText}</Note> : null}
        {serviceAttention ? serviceSection : null}
        <EndLines ends={node.ends} />

        <section aria-label={t('mach.exec.sectionLabel', { id: machine.id })} className="border-t border-border/80 pt-3">
          <h3 className="mb-2.5 text-xs font-semibold text-muted-foreground">{executorsCaption(report)}</h3>
          {rows.length === 0 ? <Note>{executorsEmptyText(report)}</Note> : (
            <>
              {activeRows.length > 0 ? (
                <div className={cn('grid grid-cols-1 gap-2.5', !inSheet && 'wide:grid-cols-2')}>
                  {activeRows.map((row) => {
                    const login = row.login;
                    const own = login ? draftOf(ownKey(machine, login)) : BLANK_LOGIN;
                    const canSignIn = Boolean(data?.account_logins?.[row.executor]?.some((offer) => offer.way === 'machine' && offer.available));
                    return (
                      <ExecutorBlock
                        key={row.executor}
                        machine={machine}
                        row={row}
                        login={login}
                        editor={tierEditorOf(data?.tier_forms ?? {}, row.executor)}
                        draft={own}
                        busy={busy}
                        failure={login && own.form === null && ownRemoving !== ownKey(machine, login) ? own.error : null}
                        canSignIn={canSignIn}
                        onResetTier={(tier) => { if (login) void changeOwn(ownKey(machine, login), () => put(ownPath(machine, login), loginTierReset(login, tier))); }}
                        onEdit={() => { if (login) patch(ownKey(machine, login), { form: formOf(login), error: null, tierProblem: null }); }}
                        onRetry={() => { if (login) void changeOwn(ownKey(machine, login), () => post(ownPath(machine, login) + '/retry'), 'retrying'); }}
                        onDelete={() => { if (login) { patch(ownKey(machine, login), { error: null }); setOwnRemoving(ownKey(machine, login)); } }}
                        onSignIn={() => setSigningIn({ machine, executor: row.executor })}
                      />
                    );
                  })}
                </div>
              ) : null}
              {uninstalledRows.length > 0 ? (
                <div className={cn('flex flex-wrap items-center gap-1.5', activeRows.length > 0 ? 'mt-2.5' : '')}>
                  <span className="text-xs text-faint">{t('cli.notInstalled')}</span>
                  {uninstalledRows.map((row) => (
                    <div
                      key={row.executor}
                      role="group"
                      aria-label={rowName(machine, row, t)}
                      className="inline-flex items-center gap-1.5 rounded-md border border-dashed border-border bg-surface/50 px-2 py-0.5 text-xs text-muted-foreground"
                    >
                      <Mono className="font-medium">{row.executor}</Mono>
                      <span className="text-faint">{executorInstalledText(row)}</span>
                    </div>
                  ))}
                </div>
              ) : null}
            </>
          )}
        </section>

        {(!outputAttention || !serviceAttention || node.skill_projection || (node.local_skills && node.local_skills.length > 0)) ? (
          <div className="flex flex-wrap items-center gap-x-5 gap-y-2 border-t border-border/60 pt-2.5">
            {!outputAttention || !serviceAttention ? (
              <Details id={`machine-diag-${machine.uid}`} title={t('mach.diag.title')} className="text-xs">
                <div className="mt-1.5 grid gap-2">
                  {!outputAttention ? <Note className="text-xs">{outputText}</Note> : null}
                  {!serviceAttention ? serviceSection : null}
                </div>
              </Details>
            ) : null}
            {node.skill_projection ? (
              <Link className="text-xs text-muted-foreground hover:underline" to="/skills">
                {t('mach.nativeSkillsCount', { count: node.skill_projection.linked })}
                {node.skill_projection.local > 0 ? ' · ' + t('mach.keptSkillsCount', { count: node.skill_projection.local }) : ''}
              </Link>
            ) : null}
            {node.local_skills && node.local_skills.length > 0 ? (
              <Link
                to="/skills"
                className="text-xs text-muted-foreground hover:text-foreground"
              >
                {t('mach.localSkillsLink', { count: node.local_skills.length })}
              </Link>
            ) : null}
          </div>
        ) : null}
      </>
    );

    if (inSheet) {
      return <section aria-label={t('mach.cardAriaLabel', { id: machine.id })} className="grid gap-4">{body}</section>;
    }
    return <Card key={key} aria-label={t('mach.cardAriaLabel', { id: machine.id })} className="grid gap-4">{body}</Card>;
  }

  const earlier = busy && revoking === null
    && !Object.values(drafts).some((draft) => draft.saving || draft.retrying)
    && !Object.values(machineDrafts).some((draft) => draft.saving);
  const guide = joinGuide(data?.public_url, window.location.origin);

  const owns = machines.flatMap((machine) => (machine.logins ?? []).map((login) => ({ machine, login, key: ownKey(machine, login) })));
  const editing = owns.find(({ key }) => draftOf(key).form !== null) ?? null;
  const ownDoomed = owns.find(({ key }) => key === ownRemoving) ?? null;
  const noting = machines.find((machine) => machineDraft(machineKey(machine.id)).form !== null) ?? null;
  const doomed = machines.find((machine) => machine.id === removing) ?? null;
  const doomedDraft = doomed ? machineDraft(machineKey(doomed.id)) : MACHINE_BLANK;
  const handoverTarget = allMachines.find((machine) => machine.id === handingOverId) ?? null;
  const handoverDraft = handoverTarget ? machineDraft(machineKey(handoverTarget.id)) : MACHINE_BLANK;
  const removal = doomed ? machineRemoval(doomed) : null;
  const question = doomed && removal ? removalQuestion(doomed, removal.keeps, t) : null;
  const closeEditor = (key: string): void => patch(key, { form: null, error: null, tierProblem: null });
  const closeNote = (machine: Machine): void => patchMachine(machineKey(machine.id), { form: null, error: null });

  const fleetRail = (
    <aside
      aria-label={t('machines.tabList')}
      className={cn(
        'flex flex-col overflow-hidden rounded-xl border border-border bg-raised shadow-card',
        isWide && 'sticky top-4 max-h-[calc(100dvh-9rem)]',
      )}
    >
      <div className="grid gap-2 border-b border-border p-2.5">
        <div className="relative">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-faint" />
          <Input
            aria-label={t('mach.fleet.filterLabel')}
            className="h-8 pl-8 text-xs"
            placeholder={t('mach.fleet.filterPlaceholder')}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        </div>
        <div role="group" aria-label={t('mach.fleet.statusFilterLabel')} className="flex flex-wrap items-center gap-1">
          {([
            ['all', `${t('common.all')} ${fleetCounts.all}`],
            ['online', `${t('common.online')} ${fleetCounts.online}`],
            ['offline', `${t('common.offline')} ${fleetCounts.offline}`],
            ...(fleetCounts.ephemeral > 0 ? [['ephemeral', `${t('mach.badge.ephemeral')} ${fleetCounts.ephemeral}`] as const] : []),
          ] as const).map(([value, label]) => (
            <Button
              key={value}
              size="sm"
              variant={statusFilter === value ? 'primary' : 'ghost'}
              className="h-7 px-2 text-xs"
              onClick={() => setStatusFilter(value)}
            >
              {label}
            </Button>
          ))}
        </div>
      </div>
      {visibleMachines.length > 0 ? (
        <ul className="min-h-0 flex-1 divide-y divide-border/70 overflow-y-auto" onKeyDown={handleRailKeyDown}>
          {visibleMachines.map((machine) => (
            <FleetRow
              key={machine.uid}
              machine={machine}
              isHost={data?.host_machine !== undefined && data.host_machine === machine.id}
              active={activeMachine?.uid === machine.uid}
              located={askedMachine !== null && machine.id === askedMachine && poolInAddress === null}
              buttonRef={(node) => {
                if (node) rowRefs.current.set(machine.uid, node);
                else rowRefs.current.delete(machine.uid);
              }}
              onSelect={() => setSelectedUid(machine.uid)}
            />
          ))}
        </ul>
      ) : (
        <Note className="px-3.5 py-6 text-center text-xs">{t('mach.fleet.noMatch')}</Note>
      )}
    </aside>
  );

  const cliMatrix = useMemo(
    () => cliFleetMatrix(machines, fleetStatus),
    [machines, fleetStatus],
  );
  const activeCliUpdates = useMemo(
    () => Object.values(fleetStatus?.active_by_key ?? {}).filter((j) => j.state === 'waiting_idle' || j.state === 'updating').length,
    [fleetStatus],
  );

  function selectTab(tab: typeof activeTab) {
    if (params.size) setParams({});
    appliedAddress.current = null;
    setActiveTab(tab);
  }

  const tabOrder: readonly ('machines' | 'pools' | 'cli-updates')[] = ['machines', 'pools', 'cli-updates'];
  const handleTabKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const idx = tabOrder.indexOf(activeTab);
    let nextIdx = -1;
    if (event.key === 'ArrowRight') nextIdx = (idx + 1) % tabOrder.length;
    else if (event.key === 'ArrowLeft') nextIdx = (idx - 1 + tabOrder.length) % tabOrder.length;
    else if (event.key === 'Home') nextIdx = 0;
    else if (event.key === 'End') nextIdx = tabOrder.length - 1;
    if (nextIdx >= 0) {
      event.preventDefault();
      const next = tabOrder[nextIdx]!;
      selectTab(next);
      tabRefs.current[next]?.focus();
    }
  };
  const tabClass = (selected: boolean): string => cn(
    'relative inline-flex flex-none items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
    selected
      ? 'bg-raised text-foreground after:pointer-events-none after:absolute after:inset-x-2 after:bottom-0 after:border-b-2 after:border-primary'
      : 'text-muted-foreground hover:text-foreground',
  );

  return (
    <Page
      title={t('machines.title')}
      width="wide"
      loading={isPending}
      failure={error?.message}
      actions={data ? <Button type="button" variant="primary" onClick={() => setAdding(true)}><Plus aria-hidden="true" />{t('machines.joinMachine')}</Button> : undefined}
    >
      {data ? (
        <>
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <div
              role="tablist"
              aria-label={t('mach.viewSwitchLabel')}
              onKeyDown={handleTabKeyDown}
              className="inline-flex max-w-full flex-nowrap items-center gap-1 overflow-x-auto rounded-lg border border-border bg-surface/70 p-0.5"
            >
              <button
                ref={(el) => { tabRefs.current.machines = el; }}
                id={`${tabBaseId}-machines`}
                type="button"
                role="tab"
                tabIndex={activeTab === 'machines' ? 0 : -1}
                aria-selected={activeTab === 'machines'}
                onClick={() => selectTab('machines')}
                className={tabClass(activeTab === 'machines')}
              >
                <Server aria-hidden="true" className="size-3.5" />
                <span className="tabular-nums">{t('machines.tabList')} · {data.fleet_counts?.permanent ?? machines.filter(isPermanentActiveMachine).length}</span>
              </button>
              <button
                ref={(el) => { tabRefs.current.pools = el; }}
                id={`${tabBaseId}-pools`}
                type="button"
                role="tab"
                tabIndex={activeTab === 'pools' ? 0 : -1}
                aria-selected={activeTab === 'pools'}
                onClick={() => selectTab('pools')}
                className={tabClass(activeTab === 'pools')}
              >
                <Layers aria-hidden="true" className="size-3.5" />
                <span className="tabular-nums">{t('machines.tabPools')} · {pools.length}</span>
                {poolVersionIssues > 0 && activeTab !== 'pools' ? (
                  <Badge tone="waiting">{t('mach.pool.versionWarnings', { count: poolVersionIssues })}</Badge>
                ) : null}
              </button>
              <button
                ref={(el) => { tabRefs.current['cli-updates'] = el; }}
                id={`${tabBaseId}-cli-updates`}
                type="button"
                role="tab"
                tabIndex={activeTab === 'cli-updates' ? 0 : -1}
                aria-selected={activeTab === 'cli-updates'}
                onClick={() => selectTab('cli-updates')}
                className={tabClass(activeTab === 'cli-updates')}
              >
                <RefreshCw aria-hidden="true" className={cn('size-3.5', activeCliUpdates > 0 && 'animate-spin motion-reduce:animate-none')} />
                <span className="tabular-nums">{t('machines.behindBadge', { count: cliMatrix.outdated.size })}</span>
                {activeCliUpdates > 0 ? (
                  <Badge tone="plain" className="ml-0.5 px-1.5 py-0 text-[10px]">{t('mach.cli.tabRunning', { count: activeCliUpdates })}</Badge>
                ) : null}
              </button>
            </div>
            {fleetStatus?.policy.enabled ? (
              <span className="text-xs text-muted-foreground">
                {t('mach.cli.autoUpdateBanner', { hours: fleetStatus.policy.intervalHours })}
              </span>
            ) : null}
          </div>

          {earlier ? <Callout tone="plain" role="status" className="mb-3">{EARLIER_CHANGE}</Callout> : null}
          {data.host_machine === null ? <Callout tone="waiting" className="mb-3">{HOST_MACHINE_UNKNOWN_TEXT}</Callout> : null}

          {activeTab === 'cli-updates' ? (
            <div role="tabpanel" aria-labelledby={`${tabBaseId}-cli-updates`}>
              <ExecutorFleetPanel matrix={cliMatrix} />
            </div>
          ) : activeTab === 'pools' ? (
            <div role="tabpanel" aria-labelledby={`${tabBaseId}-pools`}>
              <NodePoolsPanel
                pools={pools}
                machines={allMachines}
                executors={data.executors}
                publicUrl={data.public_url}
                hostVersion={data.host_version}
                isWide={isWide}
                focusPoolId={poolInAddress}
                focusMemberId={askedMachine}
                focusVersionAction={showVersionIssues}
              />
            </div>
          ) : machines.length ? (
            <div role="tabpanel" aria-labelledby={`${tabBaseId}-machines`}>
              {isWide ? (
                <div className="grid grid-cols-[296px_minmax(0,1fr)] items-start gap-5">
                  {fleetRail}
                  <div className="min-w-0">
                    {activeMachine ? machineDetail(activeMachine) : (
                      <Card className="py-10 text-center">
                        <Note>{t('mach.fleet.selectPrompt')}</Note>
                      </Card>
                    )}
                  </div>
                </div>
              ) : (
                fleetRail
              )}
            </div>
          ) : (
            <div role="tabpanel" aria-labelledby={`${tabBaseId}-machines`}>
              <Empty icon={<Server />} title={t('mach.empty.title')}>{t('mach.empty.body')}</Empty>
            </div>
          )}

          {data.invites.length ? <Invites invites={data.invites} busy={busy} revoking={revoking} failures={inviteFailures} onRevoke={(invite) => void revokeInvite(invite)} /> : null}

          {!isWide && explicitSelected ? (
            <Sheet open onOpenChange={(open) => { if (!open) setSelectedUid(null); }}>
              <SheetContent title={explicitSelected.id} description={`${shortPlatform(explicitSelected.node.platform, t)} · ${explicitSelected.host}`}>
                {machineDetail(explicitSelected, true)}
              </SheetContent>
            </Sheet>
          ) : null}

          <Dialog open={adding} onOpenChange={setAdding}>
            {adding ? (
              <DialogContent title={t('machines.joinMachine')} className="max-w-[600px]">
                <JoinSteps guide={guide} />
                <PendingJoins />
              </DialogContent>
            ) : null}
          </Dialog>

          <Sheet open={editing !== null} onOpenChange={(open) => { if (!open && editing && !draftOf(editing.key).saving) closeEditor(editing.key); }}>
            {editing && draftOf(editing.key).form ? (
              <SheetContent title={t('mach.exec.rowLoginName', { machine: editing.machine.id, executor: editing.login.executor })} description={t('mach.ownLogin.sheetDesc')}>
                <LoginEditor
                  own={editing.login}
                  form={draftOf(editing.key).form!}
                  saving={draftOf(editing.key).saving}
                  busy={busy}
                  page={data}
                  problem={draftOf(editing.key).tierProblem}
                  onEdit={(name, value) => setDrafts((all) => {
                    const current = all[editing.key] ?? BLANK_LOGIN;
                    if (!current.form) return all;
                    return { ...all, [editing.key]: { ...current, form: { ...current.form, [name]: value }, ...(name === 'tiers' ? { tierProblem: null } : {}) } };
                  })}
                  onSave={() => saveOwn(editing.machine, editing.login, data)}
                  onCancel={() => closeEditor(editing.key)}
                />
                {draftOf(editing.key).error ? <Problem role="alert" className="mt-3">{draftOf(editing.key).error}</Problem> : null}
              </SheetContent>
            ) : null}
          </Sheet>

          <Dialog open={signingIn !== null} onOpenChange={(open) => { if (!open) setSigningIn(null); }}>
            {signingIn ? <DialogContent title={t('mach.signIn.dialogTitle', { machine: signingIn.machine.id, executor: signingIn.executor })}>
              <MachineSignInSteps executor={signingIn.executor} page={data} busy={busy} fixedMachine={signingIn.machine} onBack={() => setSigningIn(null)} onDone={() => setSigningIn(null)} />
            </DialogContent> : null}
          </Dialog>

          <Dialog open={noting !== null} onOpenChange={(open) => { if (!open && noting && !machineDraft(machineKey(noting.id)).saving) closeNote(noting); }}>
            {noting ? (
              <DialogContent title={t('mach.note.dialogTitle', { id: noting.id })}>
                <NoteForm
                  draft={machineDraft(machineKey(noting.id))}
                  busy={busy}
                  onEdit={(note) => patchMachine(machineKey(noting.id), { form: { note } })}
                  onSave={() => saveNote(noting)}
                  onCancel={() => closeNote(noting)}
                />
              </DialogContent>
            ) : null}
          </Dialog>

          <Confirm
            open={handoverTarget !== null}
            danger={false}
            title={handoverTarget ? t('mach.service.handoverConfirmTitle', { id: handoverTarget.id }) : ''}
            description={t('mach.service.handoverConfirmDesc')}
            confirm={handoverDraft.handingOver ? t('mach.service.handoverSending') : t('mach.service.handoverConfirmAction')}
            busy={handoverDraft.handingOver}
            error={handoverDraft.handoverError}
            onConfirm={() => { if (handoverTarget) void handoverMachineService(handoverTarget); }}
            onCancel={() => {
              if (handoverTarget) patchMachine(machineKey(handoverTarget.id), { handoverError: null });
              setHandingOverId(null);
            }}
          />

          <Confirm
            open={doomed !== null}
            title={question?.title ?? ''}
            description={question?.description}
            confirm={doomed && removal ? (doomedDraft.saving ? removal.sending : removal.confirm + ' ' + doomed.id) : ''}
            cancel={removal?.back}
            busy={doomedDraft.saving}
            error={doomedDraft.error}
            onConfirm={() => { if (doomed) void removeMachine(doomed); }}
            onCancel={() => { if (doomed) patchMachine(machineKey(doomed.id), { confirm: false, error: null }); setRemoving(null); }}
          />

          <Confirm
            open={ownDoomed !== null}
            title={ownDoomed ? t('mach.ownLogin.deleteTitle', { machine: ownDoomed.machine.id, executor: ownDoomed.login.executor }) : ''}
            description={t('mach.ownLogin.deleteDesc')}
            confirm={ownDoomed ? (draftOf(ownDoomed.key).saving ? t('mach.removal.deleting') : t('mach.removal.confirmDelete')) : ''}
            cancel={t('mach.removal.keepDelete')}
            busy={ownDoomed ? draftOf(ownDoomed.key).saving : false}
            error={ownDoomed ? draftOf(ownDoomed.key).error : null}
            onConfirm={() => { if (ownDoomed) void deleteOwn(ownDoomed.machine, ownDoomed.login); }}
            onCancel={() => { if (ownDoomed) patch(ownDoomed.key, { error: null }); setOwnRemoving(null); }}
          />
        </>
      ) : null}
    </Page>
  );
}
