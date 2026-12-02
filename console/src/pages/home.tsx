// 总览: the page the console opens on. What waits for the owner comes first and can be
// dealt with where it stands — a question answered, a round accepted, a message given its
// project; beside it, what is moving and what just ended; and under that the few things
// about the service itself that are the owner's to look after.
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Activity, CircleCheck, CircleHelp, History, PackageCheck, Pause, Play } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { ACTION_TEXT, eventHeadline, exitKindLabels as EXIT_TEXT, missingLoginText, restoreHeadline, runStateLabels, runTime, taskLine } from '@shared/labels.ts';
import { isTaskDelegatedReady, isTaskInReview, isTaskReadyForOwner } from '@shared/task-semantics.ts';
import { loginName } from '@shared/logins.ts';
import { formatTime, fullTime } from '@shared/time.ts';
import type { UsageReport } from '@shared/usage.ts';
import { ApprovalCard, attributionMeta, decisionAttribution } from '@/components/approval-card';
import { Callout, Chevron, Details, Dot, Empty, StatusDot, HashLink, Note, Problem, Rows, SectionTitle, Time } from '@/components/bits';
import { FleetQuotaPanel, GovernanceAttentionRows, ProjectPulsePanel, RhythmSpendPanel } from '@/components/home-dashboard';
import { Page } from '@/components/page';
import { AcceptNow } from '@/components/task-actions';
import { taskPath, WorkRow, workPath } from '@/components/work-row';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Option, Select } from '@/components/ui/select';
import { useChange } from '@/hooks/use-change';
import { api, messageOf, post } from '@/lib/api';
import { EXAMPLE_ASKS, useAsk } from '@/lib/examples';
import { useI18n, type I18nContextValue } from '@/lib/i18n';
import { useLive, useLiveState } from '@/lib/live-context';
import { hiddenNotices, hideNotice } from '@/lib/notices';
import { activeProjects, archivedProjectIds } from '@/lib/projects';
import { accountsQuery, configProposalsQuery, doctorQuery, overviewQuery, PAGE, projectsQuery, tasksQuery, type Doctor } from '@/lib/queries';
import { invalidateDomains } from '@/lib/query-bus';
import { rangeOf, usagePath } from '@/lib/usage';
import type { AccountsAndMachines, Approval, Backup, Change, DoctorCheck, Message, OrphanReport, OutboxFailure, Overview, Project, Restore, Task } from '@/lib/types';
import { cn } from '@/lib/utils';

const WARN_OPEN = 'setup-warnings';

// Whether the advice was left open is this browser's preference, and a browser may refuse
// storage outright (a policy, a full disk): reading or writing it must never take the
// overview down, and what cannot be read starts folded.
function adviceOpen(): boolean {
  try {
    return sessionStorage.getItem(WARN_OPEN) === '1';
  } catch {
    return false;
  }
}

function rememberAdvice(open: boolean): void {
  try {
    sessionStorage.setItem(WARN_OPEN, open ? '1' : '0');
  } catch {
    // This page still knows: the state it was set to is the one being shown.
  }
}

function parse(text: string): Record<string, unknown> {
  try {
    return (JSON.parse(text) as Record<string, unknown>) ?? {};
  } catch {
    return {};
  }
}

const STAT_TONES = {
  waiting: 'bg-waiting-soft text-waiting-foreground',
  running: 'bg-running-soft text-running-foreground',
  success: 'bg-success-soft text-success-foreground',
};

// One number of the overview, readable from across the room: how many, of what. A count
// of nothing is drawn quietly, so the tiles that hold something are the ones seen.
function Stat({ label, count, tone, icon, to }: { label: string; count: number; tone: keyof typeof STAT_TONES; icon: ReactNode; to?: string }) {
  const inner = (
    <>
      <span aria-hidden="true" className={cn('flex size-9 flex-none items-center justify-center rounded-lg [&_svg]:size-[18px]', count ? STAT_TONES[tone] : 'bg-muted text-faint')}>{icon}</span>
      <span className="min-w-0">
        <strong className={cn('block text-2xl leading-7 font-semibold tabular-nums', count ? null : 'text-faint')}>{count}</strong>
        <span className="block truncate text-xs text-muted-foreground">{label}</span>
      </span>
    </>
  );
  if (to) {
    return (
      <li className="rounded-xl bg-raised shadow-card transition-colors hover:bg-hover/60">
        <Link to={to} className="flex items-center gap-3 px-3.5 py-3 text-inherit no-underline">
          {inner}
        </Link>
      </li>
    );
  }
  return (
    <li className="flex items-center gap-3 rounded-xl bg-raised px-3.5 py-3 shadow-card">
      {inner}
    </li>
  );
}

// A group in the side column or system strip of the page: a small heading and what is under it.
function Aside({ title, count, action, label, className, children }: { title: string; count?: number; action?: ReactNode; label?: string; className?: string; children: ReactNode }) {
  const id = `home-${title}`;
  return (
    <section aria-labelledby={label ? undefined : id} aria-label={label} className={cn('min-w-0', className)}>
      <SectionTitle id={id} count={count} action={action}>{title}</SectionTitle>
      {children}
    </section>
  );
}

// What cannot work yet is said at the top and stays there: a check that has turned into a
// fault is a fault whatever was said about it while it was merely advice.
function SetupFaults({ checks }: { checks: readonly DoctorCheck[] }) {
  const { t } = useI18n();
  if (!checks.length) return null;
  const title = t('core.home.setupFaultsTitle');
  return (
    <Callout tone="failed" title={title} className="mb-5" aria-label={title} role="region">
      <div className="mt-1 grid gap-x-6 wide:grid-cols-2">
        {checks.map((check) => (
          <div key={check.id} className="border-failed-border py-2 not-first:border-t wide:nth-2:border-t-0">
            <p className="font-medium">{check.title}</p>
            <Note className="mt-0.5">{check.text}</Note>
            {check.fix ? <HashLink href={check.fix.href} className="mt-1 inline-block">{check.fix.label}</HashLink> : null}
          </div>
        ))}
      </div>
    </Callout>
  );
}

// Advice is folded into one line, opens on request, and can be told to stop repeating on
// this browser — which is about advice only.
function SetupAdvice({ checks }: { checks: readonly DoctorCheck[] }) {
  const { t } = useI18n();
  const [hidden, setHidden] = useState(hiddenNotices);
  const [open, setOpen] = useState(adviceOpen);
  const warns = checks.filter((check) => !hidden.has(check.id));
  if (!warns.length) return null;
  return (
    <section aria-label={t('core.home.setupAdviceLabel')} className="overflow-hidden rounded-xl bg-raised shadow-card">
      <button
        type="button"
        aria-expanded={open}
        className="flex min-h-hit w-full items-center gap-2 rounded-lg px-3 text-left text-sm hover:bg-muted"
        onClick={() => {
          const next = !open;
          setOpen(next);
          rememberAdvice(next);
        }}
      >
        <Dot tone="waiting" />
        <span className="flex-1">{t('core.home.setupAdviceCount', { count: warns.length })}</span>
        <Chevron className={cn('transition-transform duration-100', open && 'rotate-90')} />
      </button>
      {open ? (
        <div className="divide-y divide-border border-t border-border">
          {warns.map((check) => (
            <div key={check.id} className="px-3 py-2.5">
              <p className="text-sm font-medium">{check.title}</p>
              <Note className="mt-0.5 text-xs">{check.text}</Note>
              <div className="mt-1 flex flex-wrap items-center gap-3 text-xs">
                {check.fix ? <HashLink href={check.fix.href}>{check.fix.label}</HashLink> : null}
                <button
                  type="button"
                  className="text-faint underline decoration-border-strong underline-offset-3 hover:text-foreground"
                  onClick={() => {
                    // This page first, then the browser: a storage that refuses the write
                    // must not leave the advice the owner just dismissed here.
                    setHidden((held) => new Set([...held, check.id]));
                    hideNotice(check.id);
                  }}
                >
                  {t('core.home.dismissAdvice')}
                </button>
              </div>
            </div>
          ))}
        </div>
      ) : null}
    </section>
  );
}

// §2: "not counted" says nothing about what is out there, so it never reads as "none".
// The machine id stands for the connection, which two machines of one host can share.
function OrphanLines({ report: { machine_id: machine, host, runs, error } }: { report: OrphanReport }) {
  const { t } = useI18n();
  if (runs === null) return <Note>{t('core.home.orphanUncounted', { machine, host, error: error ?? '' }).trim()}</Note>;
  if (!runs.length) return <Note>{t('core.home.orphanNone', { machine, host })}</Note>;
  return runs.map((run) => (
    <p key={run.run_id}>
      {t('core.home.orphanRunLine', {
        machine,
        host,
        runId: run.run_id,
        taskId: run.task_id,
        processState: run.alive ? t('core.home.orphanAlive') : t('core.home.orphanExited'),
      })}
    </p>
  ));
}

const operations = (changes: readonly Change[], t: I18nContextValue['t']): string =>
  changes.length
    ? changes.map((change) => t('core.home.restoreChangeItem', { action: ACTION_TEXT[change.action] ?? change.action, at: formatTime(change.at) })).join(t('core.health.listSep'))
    : t('core.home.restoreNoChanges');

function RestorePanel({ restore }: { restore: Restore }) {
  const { t } = useI18n();
  const { held_tasks: held, unverified_messages: messages, runs, orphan_runs: orphans, missing_logins: missing = [], missing_credentials: credentials = [] } = restore;
  const heading = 'mt-3 mb-1 text-xs font-semibold text-waiting-foreground';
  return (
    <Callout tone="waiting" role="region" aria-labelledby="restore-title" className="mb-5">
      <h2 id="restore-title" className="font-semibold">{restoreHeadline(fullTime(restore.backup_at))}</h2>
      <Note className="mt-0.5">{t('core.home.restoreMeta', { from: restore.from, restoredAt: fullTime(restore.restored_at) })}</Note>
      <div className="grid gap-1">
        <h3 className={heading}>{t('core.home.restoreHeldTasks', { count: held.length })}</h3>
        {held.map((task) => <Link key={task.id} to={taskPath(task.id)} className="block wrap-anywhere">{task.title}</Link>)}
        {held.length ? null : <Note>{t('core.home.restoreAllConfirmed')}</Note>}
        <h3 className={heading}>{t('core.home.restoreUnverifiedMessages', { count: messages.length })}</h3>
        {messages.map((message) => (
          <div key={message.id}>
            <p>{eventHeadline(message.text)}</p>
            <Note>{operations(message.changes, t)}</Note>
          </div>
        ))}
        <h3 className={heading}>{t('core.home.restoreOpenRuns', { count: runs.length })}</h3>
        {runs.map((run) => (
          <Link key={run.id} to={taskPath(run.task_id)} className="block wrap-anywhere">
            {`${run.task_title} · ${run.exit_kind ? EXIT_TEXT[run.exit_kind] ?? run.exit_kind : runStateLabels[run.state] ?? run.state} · ${run.host}`}
          </Link>
        ))}
        {/* Their Runs above stay unknown: no machine was asked, and none is judged gone. */}
        {missing.map((target) => <Problem key={target}>{missingLoginText(target)}</Problem>)}
        {credentials.length ? (
          <div>
            <h3 className={heading}>{t('core.home.restoreMissingCredentialsTitle')}</h3>
            <Note>{t('core.home.restoreMissingCredentialsNote')}</Note>
            {credentials.map(({ id, name }) => <HashLink key={id} href={`#/accounts?login=${encodeURIComponent(id)}`} className="block wrap-anywhere">{name}</HashLink>)}
          </div>
        ) : null}
        <h3 className={heading}>{t('core.home.restoreOrphanRunsTitle')}</h3>
        {orphans.map((report) => <OrphanLines key={`${report.machine_id}:${report.host}`} report={report} />)}
        {orphans.length ? null : <Note>{t('core.home.restoreOrphanNoResult')}</Note>}
      </div>
    </Callout>
  );
}

function BackupPanel({ backup }: { backup: Backup }) {
  const { t } = useI18n();
  const client = useQueryClient();
  const live = useLive();
  const [backingUp, setBackingUp] = useState(false);
  if (!backup.configured) {
    return (
      <Aside title={t('core.home.backupTitle')} className="rounded-xl border border-border bg-raised px-4 py-3 shadow-card">
        <Note>{t('core.home.backupUnconfigured')}<Link to="/settings/backup.dir" className="ml-1">{t('core.health.goSettings')}</Link></Note>
      </Aside>
    );
  }
  const running = Boolean(backup.running) || backingUp;
  return (
    <Aside
      title={t('core.home.backupTitle')}
      className="rounded-xl border border-border bg-raised px-4 py-3 shadow-card"
      action={(
        <Button
          size="sm"
          variant="ghost"
          disabled={running}
          onClick={async () => {
            setBackingUp(true);
            try {
              await post('/api/backup');
              await invalidateDomains(client, ['allPage', 'state']);
            } catch (error) {
              live.showError(messageOf(error));
            } finally {
              setBackingUp(false);
            }
          }}
        >
          {running ? t('core.home.backupRunning') : t('core.home.backupNow')}
        </Button>
      )}
    >
      <div className="grid gap-1 text-sm">
        <p>{t('core.home.backupLastOk', { at: backup.last_ok_at ? fullTime(backup.last_ok_at) : t('core.home.backupNeverOk') })}</p>
        {backup.last_ok_incomplete
          ? <Note>{t('core.home.backupIncompleteNote')}</Note> : null}
        {backup.last_error ? <Problem>{t('core.home.backupLastError', { at: fullTime(backup.last_error.at), text: backup.last_error.text })}</Problem> : null}
        <Note className="text-xs">{t('core.home.backupSchedule', { at: backup.at, dir: backup.dir })}</Note>
      </div>
    </Aside>
  );
}

function ConfirmAllFailures({ count }: { count: number }) {
  const { t } = useI18n();
  const live = useLive();
  const change = useChange<Overview>({ mutationKey: ['home-outbox-change'], queryKey: overviewQuery.queryKey, reread: true });
  async function confirmAll(): Promise<void> {
    if (!change.free()) return;
    try {
      await change.send(
        () => post('/api/outbox/confirm-all'),
        (overview) => {
          const outbox = overview.outbox ?? overview.state.outbox;
          if (!outbox) return overview;
          return { ...overview, outbox: { ...outbox, failures: [], given_up: 0 } };
        },
      );
    } catch (error) {
      live.showError(messageOf(error));
    }
  }
  if (count <= 1) return null;
  return (
    <Button size="sm" variant="ghost" disabled={change.busy} onClick={() => void confirmAll()}>
      {t('core.home.ignoreAllFailures', { count })}
    </Button>
  );
}

const UNCERTAIN_DELIVERY_RE = /未确认|结果未知/; // i18n-ignore

function FailedDelivery({ row }: { row: OutboxFailure }) {
  const { t } = useI18n();
  const live = useLive();
  const change = useChange<Overview>({ mutationKey: ['home-outbox-change'], queryKey: overviewQuery.queryKey, reread: true });
  const payload = parse(row.payload_json);
  const taskId = typeof payload.task_id === 'string' && payload.task_id ? payload.task_id : null;
  const taskTitle = row.task_title ?? (typeof payload.task_title === 'string' && payload.task_title ? payload.task_title : null);
  const object = taskTitle ?? taskId ?? payload.run_id ?? payload.approval_id ?? payload.external_id ?? row.id;
  const uncertain = typeof row.error === 'string' && UNCERTAIN_DELIVERY_RE.test(row.error);
  async function send(action: 'retry' | 'confirm' | 'force-resend'): Promise<void> {
    if (!change.free()) return;
    try {
      await change.send(
        () => post(`/api/outbox/${encodeURIComponent(row.id)}/${action}`),
        (overview) => {
          if (action !== 'confirm') return overview;
          const outbox = overview.outbox ?? overview.state.outbox;
          if (!outbox?.failures?.some(({ id }) => id === row.id)) return overview;
          return { ...overview, outbox: { ...outbox, failures: outbox.failures.filter(({ id }) => id !== row.id), given_up: Math.max(0, (outbox.given_up ?? 0) - 1) } };
        },
      );
    } catch (error) {
      live.showError(messageOf(error));
    }
  }
  return (
    <div className="flex items-start gap-2 px-3 py-2.5 text-sm wrap-anywhere">
      <div className="min-w-0 flex-1">
        <p>
          {t('core.home.outboxTargetPrefix')}
          {taskId ? <Link to={taskPath(taskId)}>{String(taskTitle ?? taskId)}</Link> : String(object)}
        </p>
        <p className="text-muted-foreground">{t('core.home.outboxReason', { reason: row.error ?? t('core.home.unknown') })}</p>
        <Time at={row.first_failed_at ?? row.created_at} className="text-xs text-faint" />
      </div>
      <div className="flex flex-wrap justify-end gap-2">
        <Button size="sm" disabled={change.busy} onClick={() => void send('confirm')}>{t('core.home.outboxIgnore')}</Button>
        {uncertain ? (
          <Button
            size="sm"
            variant="ghost"
            disabled={change.busy}
            title={t('core.home.outboxForceResendTitle')}
            aria-label={t('core.home.outboxForceResend')}
            onClick={() => void send('force-resend')}
          >
            {t('core.home.outboxForceResend')}
          </Button>
        ) : (
          <Button size="sm" variant="ghost" disabled={change.busy} onClick={() => void send('retry')}>{t('core.home.outboxRetry')}</Button>
        )}
      </div>
    </div>
  );
}

// Pausing is a state with a consequence, so the state, what it means and the button that
// changes it stand together, and the button says which way it goes.
function DispatchPanel({ overview }: { overview: Overview }) {
  const { t } = useI18n();
  const client = useQueryClient();
  const live = useLive();
  const { state, launching = [] } = overview;
  const { dispatch } = state;
  const paused = dispatch.paused === true;
  // The ledger refuses these too; the button says so before it is pressed.
  const blocked = dispatch.recovering
    ? t('core.home.dispatchBlockedRecovering')
    : paused && overview.restore
      ? t('core.home.dispatchBlockedRestore')
      : null;
  const wording = dispatch.degraded
    ? t('core.home.dispatchDegraded')
    : dispatch.recovering
      ? t('core.health.dispatchRecovering')
      : paused
        ? t('core.health.dispatchPaused')
        : t('core.health.ok');
  const dispatchLabel = t('core.health.dispatchName');
  return (
    <Aside
      title={dispatchLabel}
      label={dispatchLabel}
      className="rounded-xl border border-border bg-raised px-4 py-3 shadow-card"
      action={(
        <>
          <Badge tone={dispatch.degraded ? 'failed' : dispatch.recovering || paused ? 'waiting' : 'success'}>{wording}</Badge>
          <Button
            size="sm"
            variant="ghost"
            disabled={Boolean(dispatch.degraded) || Boolean(blocked) || Boolean(dispatch.recovering)}
            title={blocked ?? undefined}
            onClick={async () => {
              try {
                await post('/api/pause', { paused: !paused });
                await invalidateDomains(client, ['allPage', 'state']);
              } catch (error) {
                live.showError(messageOf(error));
              }
            }}
          >
            {paused ? <Play /> : <Pause />}
            {paused ? t('core.home.dispatchResume') : t('core.home.dispatchPause')}
          </Button>
        </>
      )}
    >
      <Note>{paused ? t('core.home.dispatchPausedNote') : t('core.home.dispatchNormalNote')}</Note>
      {paused && launching.length ? (
        <div className="mt-1.5 text-sm">
          <Note>{t('core.home.dispatchLaunchingNote')}</Note>
          {launching.map((run) => {
            const where = [run.host, run.unconfirmed ? t('core.home.dispatchUnconfirmed') : null].filter(Boolean).join(t('core.health.commaSep'));
            return (
              <Link key={run.id} to={taskPath(run.task_id)} className="block wrap-anywhere">
                {`${run.task_title ?? run.id}${where ? t('core.health.parenWrap', { value: where }) : ''}`}
              </Link>
            );
          })}
        </div>
      ) : null}
      {blocked ? <Note className="mt-1 text-xs">{blocked}</Note> : null}
    </Aside>
  );
}

// The sentence at the top: what needs the owner if anything does, else what is moving.
function headline(counts: {
  decisions: number;
  ready: number;
  held: number;
  noMachine: number;
  unassigned: number;
  moving: number;
}, t: I18nContextValue['t']): string {
  const todo: string[] = [];
  if (counts.decisions) todo.push(t('core.home.headlineDecisions', { count: counts.decisions }));
  if (counts.ready) todo.push(t('core.home.headlineReady', { count: counts.ready }));
  if (counts.held) todo.push(t('core.home.headlineHeld', { count: counts.held }));
  if (counts.noMachine) todo.push(t('core.home.headlineNoMachine', { count: counts.noMachine }));
  if (counts.unassigned) todo.push(t('core.home.headlineUnassigned', { count: counts.unassigned }));
  if (todo.length) return todo.join(t('core.health.commaSep'));
  return counts.moving
    ? t('core.home.headlineMoving', { count: counts.moving })
    : t('core.home.headlineNothing');
}

// What the owner sent from WeCom that no project's Router has been given yet
// (docs/design/project-sessions.md §2): choosing a project puts it in that conversation.
function Unassigned({ messages, projects }: { messages: readonly Message[]; projects: readonly Project[] }) {
  const { t } = useI18n();
  const client = useQueryClient();
  const [chosen, setChosen] = useState<Record<string, string>>({});
  const [bulkProject, setBulkProject] = useState<string>('');
  const [problem, setProblem] = useState<string | null>(null);
  const first = projects[0]?.id ?? '';
  const selectedBulk = bulkProject && projects.some((p) => p.id === bulkProject) ? bulkProject : first;

  async function assign(ids: string[], project: string): Promise<void> {
    setProblem(null);
    try {
      await post('/api/messages/assign', { ids, project_id: project });
      await invalidateDomains(client, ['overview', 'projects', 'tasks'], { projectId: project });
    } catch (error) {
      setProblem(messageOf(error));
    }
  }

  return (
    <section aria-label={t('core.home.unassignedTitle')} className="overflow-hidden rounded-xl border border-waiting-border bg-raised shadow-sm">
      <p className="border-b border-waiting-border bg-waiting-soft px-3.5 py-2 text-xs font-medium text-waiting-foreground">{t('core.home.unassignedTitle')}</p>
      <div className="grid gap-3 px-3.5 py-3">
        <Note className="text-xs">{t('core.home.unassignedNote')}</Note>
        {problem ? <Problem role="alert">{problem}</Problem> : null}
        <ul className="grid gap-3">
          {messages.map((row) => (
            <li key={row.id} className="grid gap-2">
              <p className="rounded-lg bg-bubble px-3 py-2 text-sm wrap-anywhere whitespace-pre-wrap">{row.text}</p>
              <div className="flex flex-wrap items-center gap-2">
                <Select aria-label={t('core.home.assignSelectLabel')} value={chosen[row.id] ?? first} onChange={(event) => setChosen({ ...chosen, [row.id]: event.target.value })}>
                  {projects.map((project) => <Option key={project.id} value={project.id}>{project.name}</Option>)}
                </Select>
                <Button size="sm" disabled={!(chosen[row.id] ?? first)} onClick={() => void assign([row.id], chosen[row.id] ?? first)}>{t('core.home.assignBtn')}</Button>
              </div>
            </li>
          ))}
        </ul>
        {messages.length > 1 && first ? (
          <div className="flex flex-wrap items-center gap-2 border-t border-border pt-2.5">
            <Select aria-label={t('core.home.assignAllSelectLabel')} value={selectedBulk} onChange={(event) => setBulkProject(event.target.value)}>
              {projects.map((project) => <Option key={project.id} value={project.id}>{project.name}</Option>)}
            </Select>
            <Button size="sm" variant="ghost" disabled={!selectedBulk} onClick={() => void assign(messages.map(({ id }) => id), selectedBulk)}>{t('core.home.assignAllBtn')}</Button>
          </div>
        ) : null}
      </div>
    </section>
  );
}

// Nothing is anywhere: the page says so, says how to start, and offers the sentences an
// owner most often begins with. Pressing one fills the conversation's box.
function NothingYet({ projects }: { projects: readonly Project[] }) {
  const { t } = useI18n();
  // A message goes to one project's Router: the examples begin in the first project's box.
  const first = projects[0];
  const ask = useAsk(first?.id ?? '');
  return (
    <Empty icon={<CircleCheck />} title={t('core.home.noActiveWork')} className="py-14">
      <p>{t('core.home.nothingYetIntro')}</p>
      {first ? (
        <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
          <span className="w-full text-xs text-faint">{t('core.home.examplePromptLead', { project: first.name })}</span>
          {EXAMPLE_ASKS.map((text) => <Button key={text} size="sm" onClick={() => ask(text)}>{text}</Button>)}
        </div>
      ) : <div className="mt-3 grid gap-1 text-sm">
        <p>{t('core.home.onboardStep1a')}<Link to="/accounts">{t('core.home.onboardAccountsLink')}</Link>{t('core.home.onboardStep1b')}<Link to="/machines">{t('core.home.onboardMachinesLink')}</Link>{t('core.home.onboardStep1c')}</p>
        <p>{t('core.home.onboardStep2a')}<Link to="/settings/router.account">{t('core.home.onboardSettingsLink')}</Link>{t('core.home.onboardStep2b')}<Link to="/projects">{t('core.home.onboardProjectsLink')}</Link>{t('core.home.onboardStep2c')}</p>
        <p>{t('core.home.onboardStep3')}</p>
      </div>}
    </Empty>
  );
}

function HomeBody({ overview, doctor, tasks, children, endedCounts, projects, unassigned, accounts, pendingConfigProposals, usage7d }: {
  overview: Overview;
  doctor: Doctor | undefined;
  tasks: readonly Task[];
  children: readonly Task[];
  endedCounts?: Readonly<Record<string, number>>;
  projects: readonly Project[];
  unassigned: readonly Message[];
  accounts: AccountsAndMachines | undefined;
  pendingConfigProposals: number;
  usage7d: UsageReport | null;
}) {
  const { t } = useI18n();
  const { summary } = useLiveState();
  // A project picker lists only the ones in sight: archived is out of every list until restored.
  const open = activeProjects(projects);
  const archived = archivedProjectIds(projects);
  const { approvals, moving, scheduled: scheduledRaw = [], recent, held = [], parked_waiting: parkedWaitingRaw = [], no_machine: noMachine = [] } = overview;
  // Only a Task that requires the human owner's acceptance belongs in 需要你处理:
  // independent-review, review_held (already in `held`), and Router/Lead-delegated
  // ready tasks stay out of the owner's acceptance queue.
  const allReady = [...tasks, ...children].filter((task) => task.state === 'ready' && (task.project_id == null || !archived.has(task.project_id)));
  const ready = allReady.filter(isTaskReadyForOwner);
  const autoMovingReady = allReady.filter((task) => isTaskInReview(task) || isTaskDelegatedReady(task));
  const movingIds = new Set(moving.map((task) => task.id));
  const taskById = new Map<string, Task>();
  for (const task of tasks) taskById.set(task.id, task);
  for (const child of children) taskById.set(child.id, child);
  // A reviewing or delegated subtask whose parent work is already counted in `overview.moving`
  // must not be added again as an extra row or double-counted in the moving stat.
  const coveredByMoving = (task: Task): boolean => {
    let cursor: Task | undefined = task;
    const seen = new Set<string>();
    while (cursor && !seen.has(cursor.id)) {
      if (movingIds.has(cursor.id)) return true;
      seen.add(cursor.id);
      cursor = cursor.parent_id ? taskById.get(cursor.parent_id) : undefined;
    }
    return false;
  };
  const extraMoving = autoMovingReady.filter((task) => !coveredByMoving(task));
  const movingList = [...moving, ...extraMoving];
  const scheduledList = scheduledRaw.filter((task) => task.project_id == null || !archived.has(task.project_id));

  const approvalTaskIds = new Set(approvals.map((approval) => approval.task_id).filter((id): id is string => id != null));
  const projectLevelOpenCount = approvals.filter((approval) => approval.task_id == null).length;
  const parkedWaiting = parkedWaitingRaw.filter((task) => !approvalTaskIds.has(task.id) && (task.project_id == null || !archived.has(task.project_id)));

  const outbox = overview.outbox ?? overview.state.outbox ?? {};
  const decisionCount = approvalTaskIds.size + projectLevelOpenCount + parkedWaiting.length;
  const recentDecisions = (overview.recent_decisions ?? []).filter((card) => card.project_id == null || !archived.has(card.project_id));
  const aiDecisions7d = overview.counts.ai_decisions_7d ?? 0;
  const aiUnreviewed = overview.counts.ai_unreviewed ?? 0;
  const readyCount = allReady.length > 0 ? ready.length : overview.counts.ready;
  const movingCount = overview.counts.moving + extraMoving.length;
  const ended7dCount = overview.counts.ended_7d ?? recent.length;
  const endedTotal = overview.counts.ended_total;
  const knowledgeAwaiting = overview.counts.knowledge_awaiting ?? 0;
  const pendingJoins = overview.counts.pending_joins ?? 0;
  const governanceTodo = (knowledgeAwaiting > 0 ? 1 : 0) + (pendingJoins > 0 ? 1 : 0) + (pendingConfigProposals > 0 ? 1 : 0);
  const todo = approvals.length + parkedWaiting.length + ready.length + held.length + noMachine.length + unassigned.length;
  const attentionTotal = todo + governanceTodo;
  const idle = !attentionTotal && !movingList.length && !scheduledList.length && !recent.length && recentDecisions.length === 0;
  const projectName = (id: string | null | undefined): string | undefined => projects.find((each) => each.id === id)?.name;
  const parentOf = (task: Task): string | undefined => (task.parent_id ? [...tasks, ...children].find((each) => each.id === task.parent_id)?.title : undefined);
  const checks = doctor?.checks ?? [];
  return (
    <article>
      {doctor?.failure !== undefined ? <Note className="mb-3">{t('core.home.doctorFailure', { failure: doctor.failure })}</Note> : null}
      <SetupFaults checks={checks.filter((check) => check.level === 'fail')} />
      {overview.restore ? <RestorePanel restore={overview.restore} /> : null}
      <header className="mb-6">
        <h2 className="text-3xl font-semibold tracking-[-0.02em] wrap-anywhere">
          {headline({
            decisions: decisionCount,
            ready: readyCount,
            held: held.length,
            noMachine: noMachine.length,
            unassigned: unassigned.length,
            moving: movingCount,
          }, t)}
        </h2>
        {summary ? <p className="mt-1.5 text-sm text-muted-foreground">{summary}</p> : null}
        <ul aria-label={t('core.home.summaryAria')} className="mt-4 grid grid-cols-2 gap-3 wide:grid-cols-4">
          <Stat label={t('home.waitingYou')} count={decisionCount} tone="waiting" icon={<CircleHelp />} />
          <Stat label={t('home.readyReview')} count={readyCount} tone="waiting" icon={<PackageCheck />} />
          <Stat label={t('core.home.statMoving')} count={movingCount} tone="running" icon={<Activity />} />
          <Stat label={t('home.ended7d')} count={ended7dCount} tone="success" icon={<CircleCheck />} to="/work?show=ended" />
        </ul>
      </header>
      {idle ? <NothingYet projects={open} /> : (
        <div className="grid grid-cols-[minmax(0,1fr)] items-start gap-x-8 gap-y-7 wide:grid-cols-[minmax(0,1fr)_360px]">
          <div className="grid min-w-0 gap-6">
            <section aria-labelledby="home-todo" className="min-w-0">
              {attentionTotal > 0 ? (
                <>
                  <SectionTitle id="home-todo" count={attentionTotal}>{t('core.home.needsAttention')}</SectionTitle>
                  <div className="grid gap-3">
                    {approvals.map((card) => <ApprovalCard key={card.id} card={card} showProject />)}
                    {ready.map((task) => <AcceptNow key={task.id} task={task} context={parentOf(task) ?? projectName(task.project_id)} />)}
                    {unassigned.length ? <Unassigned messages={unassigned} projects={open} /> : null}
                    {parkedWaiting.length || held.length || noMachine.length || governanceTodo > 0 ? (
                      <Rows>
                        {parkedWaiting.map((task) => (
                          <Link key={task.id} to={taskPath(task.id)} className="flex items-start gap-2.5 px-3 py-2.5 text-sm no-underline hover:bg-muted">
                            <StatusDot state="waiting_person" className="mt-[3px]" />
                            <span className="min-w-0 flex-1">
                              <strong className="block font-medium wrap-anywhere">{t('core.home.pendingTaskPrefix', { title: task.title })}</strong>
                              <span className="block text-xs text-muted-foreground wrap-anywhere">{task.reason ?? t('core.home.pendingDefaultReason')}</span>
                            </span>
                            <Chevron className="mt-1" />
                          </Link>
                        ))}
                        {held.map((task) => (
                          <Link key={task.id} to={workPath(task.id)} className="flex items-start gap-2.5 px-3 py-2.5 text-sm no-underline hover:bg-muted">
                            <StatusDot state="held" className="mt-[3px]" />
                            <span className="min-w-0 flex-1">
                              <strong className="block font-medium wrap-anywhere">{t('core.home.heldTaskPrefix', { title: task.title })}</strong>
                              <span className="block text-xs text-muted-foreground wrap-anywhere">{task.summary?.leaf ? task.reason ?? t('core.home.noReason') : taskLine(task)}</span>
                            </span>
                            <Chevron className="mt-1" />
                          </Link>
                        ))}
                        {noMachine.map((target) => (
                          <div key={target.login_id} className="flex items-start gap-2.5 px-3 py-2.5 text-sm">
                            <Dot tone="waiting" className="mt-[7px]" />
                            <span className="min-w-0 flex-1">
                              <strong className="block font-medium">{t('core.home.noMachineTitle', { login: target.login_name ? loginName(target.login_name) : t('core.home.unknownLogin') })}</strong>
                              <span className="block text-xs text-muted-foreground"><Time at={target.since} prefix={t('core.home.noMachineSincePrefix')} suffix={t('core.home.noMachineSinceSuffix')} /></span>
                            </span>
                          </div>
                        ))}
                        <GovernanceAttentionRows
                          knowledgeAwaiting={knowledgeAwaiting}
                          pendingJoins={pendingJoins}
                          pendingConfigProposals={pendingConfigProposals}
                        />
                      </Rows>
                    ) : null}
                  </div>
                </>
              ) : (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-success-border/60 bg-success-soft/35 px-4 py-2.5 text-sm">
                  <div className="flex min-w-0 items-center gap-2.5">
                    <h3 id="home-todo" className="sr-only">{t('core.home.needsAttention')}</h3>
                    <CircleCheck className="size-4 flex-none text-success-foreground" aria-hidden="true" />
                    <strong className="font-medium text-foreground">{t('core.home.allCaughtUp')}</strong>
                    <span className="truncate text-xs text-muted-foreground">{t('core.home.allCaughtUpBody')}</span>
                  </div>
                  {open.length > 0 ? (
                    <Link to="/projects" className="flex-none text-xs font-medium text-link no-underline hover:underline">
                      {t('core.home.goProjects')}
                    </Link>
                  ) : null}
                </div>
              )}
            </section>
            <ProjectPulsePanel projects={open} tasks={tasks} recent={recent} endedCounts={endedCounts} />
            <RhythmSpendPanel
              dailyEnded7d={overview.daily_ended_7d}
              ended7dCount={ended7dCount}
              endedTotal={endedTotal}
              usage7d={usage7d}
            />
          </div>
          <div className="grid min-w-0 gap-6">
            <Aside title={t('home.moving')} count={movingList.length || undefined}>
              {movingList.length ? (
                <Rows>
                  {movingList.map((task) => (
                    <WorkRow
                      key={task.id}
                      task={task}
                      children={children.filter((child) => child.parent_id === task.id)}
                      project={projectName(task.project_id)}
                      meta={<span title={[task.latest_run?.login_name ? loginName(task.latest_run.login_name) : null, task.latest_run?.host].filter(Boolean).join(' · ') || undefined}>{runTime(task.latest_run ?? null)}</span>}
                    />
                  ))}
                </Rows>
              ) : <Note>{t('core.home.noActiveWork')}</Note>}
            </Aside>
            {scheduledList.length > 0 ? (
              <Aside title={t('core.home.scheduledSection')} count={scheduledList.length}>
                <Rows>
                  {scheduledList.map((task) => (
                    <WorkRow
                      key={task.id}
                      task={task}
                      project={projectName(task.project_id)}
                      meta={task.wake_at ? <Time at={task.wake_at} /> : undefined}
                    />
                  ))}
                </Rows>
              </Aside>
            ) : null}
            <FleetQuotaPanel accounts={accounts} />
            {recentDecisions.length > 0 ? (
              <Aside
                title={t('core.home.recentDecisionsTitle')}
                count={aiUnreviewed > 0 ? aiUnreviewed : aiDecisions7d > 0 ? aiDecisions7d : undefined}
                action={(
                  <Link to={aiUnreviewed > 0 ? '/decisions?filter=ai_unreviewed' : aiDecisions7d > 0 ? '/decisions?filter=ai' : '/decisions'} className="text-xs text-muted-foreground">
                    {t('core.home.recentDecisionsLink')}
                  </Link>
                )}
              >
                {aiUnreviewed > 0 ? (
                  <p className="mb-2 text-xs text-running-foreground">
                    {t('core.home.recentDecisionsUnreviewedBadge', { count: aiUnreviewed })}
                  </p>
                ) : aiDecisions7d > 0 ? (
                  <p className="mb-2 text-xs text-running-foreground">
                    {t('core.home.recentDecisionsAiBadge', { count: aiDecisions7d })}
                  </p>
                ) : null}
                <Rows>
                  {recentDecisions.slice(0, 5).map((card: Approval) => {
                    const attr = decisionAttribution(card);
                    const meta = attributionMeta(attr);
                    const answerSummary = (card.answers ?? []).map(String).join(' · ');
                    return (
                      <Link
                        key={card.id}
                        to={`/decisions?id=${encodeURIComponent(card.id)}`}
                        className="flex items-start gap-2.5 px-3 py-2 text-sm no-underline hover:bg-muted"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <Badge tone={meta.tone} className="font-sans">{t(meta.labelKey)}</Badge>
                            {card.project_name ? (
                              <span className="truncate text-2xs text-muted-foreground">{card.project_name}</span>
                            ) : null}
                          </div>
                          <strong className="mt-1 block truncate font-medium text-foreground">
                            {card.task_title || t('tsk.approval.projectFallback')}
                          </strong>
                          {answerSummary ? (
                            <span className="mt-0.5 block truncate text-xs text-muted-foreground">{answerSummary}</span>
                          ) : null}
                        </div>
                        {card.decided_at ? (
                          <span className="flex-none pt-0.5 text-2xs text-faint"><Time at={card.decided_at} /></span>
                        ) : null}
                      </Link>
                    );
                  })}
                </Rows>
              </Aside>
            ) : null}
            <Aside
              title={t('core.home.justFinished')}
              action={(
                <Link to="/work?show=ended" className="text-xs text-muted-foreground">
                  {endedTotal !== undefined && endedTotal > recent.length
                    ? t('core.home.allFinishedWorkCount', { count: endedTotal })
                    : t('core.home.allFinishedWork')}
                </Link>
              )}
            >
              {recent.length ? (
                <Rows>
                  {recent.map((task) => <WorkRow key={task.id} task={task} project={projectName(task.project_id)} meta={<Time at={task.finished_at} />} />)}
                </Rows>
              ) : <Note>{t('core.home.noRecentlyFinished')}</Note>}
            </Aside>
          </div>
        </div>
      )}
      <div className="mt-7 grid items-start gap-3 border-t border-border pt-5 sm:grid-cols-2 wide:grid-cols-3">
        <DispatchPanel overview={overview} />
        {overview.backup ? <BackupPanel backup={overview.backup} /> : null}
        <SetupAdvice checks={checks.filter((check) => check.level === 'warn')} />
        {(outbox.given_up ?? 0) > 0 ? (
          <section aria-label={t('core.home.outboxFailedAria')} className="min-w-0 sm:col-span-2 wide:col-span-3">
            <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
              <SectionTitle className="mb-0">{t('core.home.outboxFailedTitle', { count: outbox.given_up })}</SectionTitle>
              <ConfirmAllFailures count={outbox.given_up ?? 0} />
            </div>
            <Note className="mb-2">{t('core.home.outboxFailedNote', { pending: outbox.pending ?? t('core.home.unknown'), givenUp: outbox.given_up ?? t('core.home.unknown') })}</Note>
            <Rows>{(outbox.failures ?? []).map((row) => <FailedDelivery key={row.id} row={row} />)}</Rows>
          </section>
        ) : null}
      </div>
    </article>
  );
}

export function HomePage() {
  const { t } = useI18n();
  const client = useQueryClient();
  const { data: overview, isPending, error } = useQuery(overviewQuery);
  const { data: doctor } = useQuery(doctorQuery);
  // The works waiting to be accepted are read from the list the side column already
  // keeps in step, together with the tasks under them: the one that is acceptable is
  // never the work, it is the task that is itself waiting.
  const { data: listing } = useQuery(tasksQuery);
  const { data: projects } = useQuery(projectsQuery);
  // Keep observer active so SSE `changed` invalidations refresh Overview FleetQuotaPanel live.
  const { data: accounts } = useQuery({
    ...accountsQuery,
    retry: false,
    refetchInterval: false,
  });
  const { data: configProposals } = useQuery(configProposalsQuery);
  const usage7d = useQuery({
    queryKey: [PAGE, 'home-usage-7d'],
    queryFn: () => api<UsageReport>(usagePath(rangeOf(7))).catch(() => null),
    staleTime: 60_000,
    retry: false,
  });
  const waiting = useQuery({ queryKey: [PAGE, 'unassigned'], queryFn: async () => (await api<{ messages: Message[] }>('/api/messages/unassigned')).messages });
  const pendingConfigProposals = (configProposals?.proposals ?? []).filter((p) => p.status === 'pending').length;
  return (
    <Page
      title={t('home.title')}
      width="wide"
      loading={isPending}
      failure={error?.message}
      actions={(
        <Button variant="ghost" size="sm" asChild>
          <Link to="/work?show=ended" className="no-underline">
            <History aria-hidden="true" />
            <span>{t('core.home.browseHistory')}</span>
          </Link>
        </Button>
      )}
    >
      {overview ? (
        <HomeBody
          overview={overview}
          doctor={doctor}
          tasks={listing?.tasks ?? []}
          children={listing?.children ?? []}
          endedCounts={listing?.ended_counts}
          projects={projects ?? []}
          unassigned={waiting.data ?? []}
          accounts={accounts}
          pendingConfigProposals={pendingConfigProposals}
          usage7d={usage7d.data ?? null}
        />
      ) : null}
    </Page>
  );
}
