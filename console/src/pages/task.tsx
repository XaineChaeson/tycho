import type { ReviewPolicy } from '@shared/review.ts';
import { ReviewPolicyFields } from '@/components/review-policy-fields';
// A Task's own page. What needs the owner comes first — a round to accept, a question, a
// stop to lift. Under it the site: each round's dispatch note and what the Worker did, its
// report, what the owner put in between. Beside it the facts: what the Task is, where it
// runs, how it was reviewed, the rounds one by one, what it produced.
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { TaskFeedbackPanel } from '@/components/task-feedback';
import { RunDiagnosticsButton } from '@/components/run-diagnostics';
import { RunFactsCard } from '@/components/run-facts-card';
import { ArrowDownToLine, Check, Code2, CornerDownLeft, Download, ExternalLink, Eye, FileText, GitMerge, Image as ImageIcon, Maximize2, MessageSquare, Minimize2, Minus, Pencil, Quote, RefreshCw, Rocket, Send, Square, Trash2, X, Zap } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type ClipboardEvent, type KeyboardEvent, type ReactNode, type RefObject } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import { t as translate } from '@shared/i18n.ts';
import { ANY_LOGIN_TEXT, artifactsDroppedText, RECEIPT_STATUS_LABELS, exitKindLabels as EXIT_TEXT, taskLine, taskStateLabels, placedByLabels, quotaEndLine, runStateLabels, loginLine, incompleteReleaseLine } from '@shared/labels.ts';
import { loginName } from '@shared/logins.ts';
import { type ReviewedCommit, type SnapshotSource, type SourceView, type TaskSource, type TaskSourceState } from '@shared/sources.ts';
import { pullRequestReading, type PullRequestReading } from '@shared/pull-request.ts';
import { accessText, codeCheckText, OLD_NO_ROLE_TEXT, TIER_SOURCE_TEXT, type TierSource } from '@shared/roles.ts';
import { machineInputsText } from '@shared/machine-inputs.ts';
import { ROUTER_CALL_RESULT_TEXT } from '@shared/trajectory.ts';
import { TIERS, tierLabel, tierSubstituteText } from '@shared/tiers.ts';
import { knowledgeTaskPlaceText } from '@shared/knowledge.ts';
import { isDirectorySkillId } from '@shared/skill-catalog.ts';
import { listText, SAME_EXECUTOR_LABEL, VERDICT_LABELS, type VerdictRecord } from '@shared/review.ts';
import { canContinueTaskState, isTaskDelegatedReady, isTaskInReview } from '@shared/task-semantics.ts';
import { ApprovalCard } from '@/components/approval-card';
import { ArtifactFrame } from '@/components/artifact-preview';
import { Callout, Copyable, Details, Mono, Note, PRE, Problem, StateBadge, StatusDot, Time } from '@/components/bits';
import { ProjectFilePreview } from '@/components/file-preview';
import { ComposerTargetChip } from '@/components/composer-target-chip';
import { LARGE_PASTE_THRESHOLD, PastedSnippetChips, createPastedSnippet, formatTextWithSnippets, type PastedSnippet } from '@/components/composer-triggers';
import { formatFileSize } from '@/components/project-files';
import { FileChanges, SiteRows, processTitle } from '@/components/run-site';
import { QuoteTray, QuotedMessageBody } from '@/components/quote-tray';
import { SelectionQuotePopover } from '@/components/selection-quote-popover';
import { TaskDiffPanel, type CheckpointCommit } from '@/components/task-diff-panel';
import { PageBar, PageTitle, type Crumb } from '@/components/page';
import { PageScroll } from '@/components/page-scroll';
import { TaskActions, TaskStatus, useTaskAct, type TaskAct } from '@/components/task-actions';
import { TaskIdentityStrip, synthesizeTaskAssignment } from '@/components/task-identity-strip';
import { Badge, type BadgeTone } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Sheet, SheetContent, SheetTrigger } from '@/components/ui/dialog';
import { Input, Textarea } from '@/components/ui/input';
import { Option, Select } from '@/components/ui/select';
import { Skeleton, SkeletonPage } from '@/components/ui/skeleton';
import { useMounted } from '@/hooks/use-mounted';
import { useRunStreams, type RunStreams } from '@/hooks/use-run-streams';
import { api, del, messageOf, post, projectFileRawUrl, put } from '@/lib/api';
import { canInlinePreview } from '@/lib/file-preview';
import { useI18n } from '@/lib/i18n';
import { composeWithQuotes, parseQuotedSegments, type QuoteSourceKey } from '@/lib/quotes';
import { useLive, useLiveState } from '@/lib/live-context';
import { Markdown } from '@/components/markdown';
import { ReportArtifact } from '@/components/report-artifact';
import { TrajectoryReplay } from '@/components/trajectory-replay';
import { PAGE, projectFilesQuery, projectsQuery, rolesQuery, taskQuery, tasksQuery } from '@/lib/queries';
import { dispatchSummary, goalPreview, hasVisibleNarrative, projectSite, trailingReceiptTextIndex } from '@/lib/timeline';
import type { Artifact, DroppedRelease, KnowledgeTaskView, LandableInfo, ProjectFileSummary, Receipt, ReleaseFetch, ReleaseResult, ReportDescriptor, Run, RunSnapshot, TaskAutomation, TaskInput, TaskPage as TaskPageData, TaskReleases, TaskReview, Trace } from '@/lib/types';
import { cn } from '@/lib/utils';

const STATUS_TEXT: Record<string, string> = RECEIPT_STATUS_LABELS;
const WIDE = '(min-width: 1180px)';
// The small gray word over a fact in the side column.
const LABEL = 'mt-4 mb-1 text-xs text-faint first:mt-0';
const H = 'text-sm font-semibold';
// Past this much 现场 (or whenever multiple rounds exist), the page offers to jump to the end or to show only the reports.
const LONG_EVENTS = 15;

// The side column stands open beside the site where there is room for it.
function useWide(): boolean {
  const [wide, setWide] = useState(() => window.matchMedia(WIDE).matches);
  useEffect(() => {
    const media = window.matchMedia(WIDE);
    const update = (): void => setWide(media.matches);
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, []);
  return wide;
}

// One artifact as it is shown: the artifact, and what shared/pull-request.ts reads of the
// receipt that named it. A receipt names at most one usable pull request; the reading is the
// only thing that decides whether an address is a link, so the page never judges one itself.
interface ShownArtifact {
  artifact: Artifact;
  reading: PullRequestReading;
  runId: string;
  report?: ReportDescriptor;
}

function Artifacts({ items, projectId }: { items: readonly ShownArtifact[]; projectId?: string }) {
  const { t } = useI18n();
  if (!items.length) return <Note>{t('tsk.artifacts.empty')}</Note>;
  // The same reading can cover both an address and artifacts that are not it; a problem is
  // its reason once, wherever it was named.
  const problems = [...new Set(items.map(({ reading }) => (reading !== null && 'problem' in reading ? reading.problem : null)).filter((each): each is string => each !== null))];
  return (
    <>
      <ul className="grid gap-1 text-sm wrap-anywhere">
        {items.map(({ artifact, reading, runId, report }, index) => {
          const link = artifact.kind === 'pr' && reading !== null && 'url' in reading ? reading.url : null;
          return (
            <li key={index} className="flex items-baseline gap-2">
              <Badge tone="plain">{artifact.kind}</Badge>
              {link ? <a className="min-w-0" href={link} target="_blank" rel="noopener noreferrer">{link}</a>
                : report ? <ReportArtifact key={`${runId}:${report.ref}`} runId={runId} report={report} projectId={projectId} />
                  : <Mono className="min-w-0">{String(artifact.ref ?? '')}</Mono>}
            </li>
          );
        })}
      </ul>
      {problems.map((problem) => <Note key={problem} className="mt-1.5 text-xs">{problem}</Note>)}
    </>
  );
}

// The final response is available independently of a receipt's file artifacts. Both use
// the existing report panel; the service alone knows where either body is kept.
const shownArtifacts = (run: Run): ShownArtifact[] => {
  const reading = pullRequestReading(run.receipt);
  const artifacts = [...(run.receipt?.artifacts ?? [])];
  for (const report of run.report_files ?? []) {
    if (!artifacts.some((artifact) => artifact.kind === 'report' && (typeof artifact.ref === 'string' ? artifact.ref : '') === report.ref)) {
      artifacts.push({ kind: 'report', ref: report.ref });
    }
  }
  return artifacts.map((artifact) => ({
    artifact, reading, runId: run.id,
    report: artifact.kind === 'report' ? run.report_files?.find(({ ref }) => ref === (typeof artifact.ref === 'string' ? artifact.ref : '')) : undefined,
  }));
};

const exitTone = (run: Run): BadgeTone => (run.exit_kind === 'completed' ? 'success' : run.exit_kind === 'failed' || run.exit_kind === 'lost' || run.exit_kind === 'auth' ? 'failed' : run.state !== 'ended' ? 'running' : 'ended');
const exitText = (run: Run): string => EXIT_TEXT[run.exit_kind ?? ''] ?? runStateLabels[run.state] ?? run.state;

// One round: a compact single-line dispatch disclosure (expandable on demand so long goals
// never push the live stream below the fold), then what it did — mid-run narrative visible
// with consecutive routine tool calls grouped into compact capsules — and the files it
// reports it changed. With `reportsOnly` the events are left out.
function RunSite({ data, run, streams, reportsOnly, sameAsFirst = false }: {
  data: TaskPageData;
  run: Run;
  streams: RunStreams;
  reportsOnly: boolean;
  sameAsFirst?: boolean;
}) {
  const { t } = useI18n();
  const snapshot = streams.snapshot(run.id);
  const summary = dispatchSummary(data.task, run, snapshot);
  const projectId = data.task.project_id ?? data.work.project_id ?? undefined;
  const ended = run.state === 'ended';
  const site = projectSite(streams.events(run.id), ended);
  const steps = site.rows.reduce((sum, row) => sum + (row.kind === 'group' ? row.tools.length : 1), 0) + site.diagnostics.length;
  const hasReceipt = Boolean(run.receipt);
  const trailingText = ended ? trailingReceiptTextIndex(site.rows, hasReceipt) : -1;
  const showLayered = !ended || hasVisibleNarrative(site.rows, hasReceipt);
  const process = (
    <div className="flex min-w-0 flex-col gap-0.5">
      <SiteRows site={site} id={run.id} foldTrailingTextAt={trailingText} />
    </div>
  );
  const history = streams.history(run.id);
  const roundIndex = data.runs.indexOf(run) + 1;
  const preview = sameAsFirst
    ? t('task.sameAsFirst')
    : snapshot
      ? goalPreview(summary.goal)
      : t('task.readingSnapshot');
  return (
    <section className="flex min-w-0 max-w-full flex-col gap-3">
      <Details
        id={`dispatch:${run.id}`}
        className="min-w-0 max-w-full overflow-hidden rounded-xl bg-muted px-3.5 py-1.5"
        summaryClassName="min-h-8 gap-2 text-foreground"
        title={(
          <div className="flex min-w-0 flex-1 items-center gap-x-2 overflow-hidden">
            <h2 className={cn(H, 'flex-none whitespace-nowrap')}>{t('task.dispatchRound', { n: roundIndex })}</h2>
            <Note className="flex-none whitespace-nowrap text-xs"><Time at={run.created_at} suffix={` · ${runStateLabels[run.state]}`} /></Note>
            {preview ? <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">{preview}</span> : null}
          </div>
        )}
      >
        <div className="mt-2 min-w-0 max-w-full overflow-x-auto border-t border-border/60 pt-2.5 pb-1.5 pl-5">
          {snapshot ? (
            sameAsFirst ? (
              <Details id={`brief:${run.id}`} title={t('task.viewFullBrief')} summaryClassName="text-xs"><pre className={cn(PRE, 'bg-background')}>{summary.brief}</pre></Details>
            ) : (
              <>
                <Markdown text={summary.goal} projectId={projectId} />
                <p className="mt-3 mb-1 text-xs text-faint">{t('task.acceptance')}</p>
                <Markdown text={summary.acceptance} projectId={projectId} />
                <Details id={`brief:${run.id}`} title={t('task.viewFullBrief')} className="mt-1" summaryClassName="text-xs"><pre className={cn(PRE, 'bg-background')}>{summary.brief}</pre></Details>
              </>
            )
          ) : (
            <>
              {/* About the height of what comes: the page does not move when it arrives. */}
              <div role="status" aria-label={t('tsk.runSite.loadingSnapshotAria')} className="flex flex-col gap-2 py-0.5">
                <Skeleton className="h-4 w-3/4" />
                <Skeleton className="h-4 w-1/2" />
                <Skeleton className="mt-3 h-3 w-16" />
                <Skeleton className="h-4 w-2/3" />
              </div>
              <Details id={`brief:${run.id}`} title={t('task.viewFullBrief')} className="mt-1" summaryClassName="text-xs"><p className="text-sm">{t('tsk.runSite.snapshotNotLoaded')}</p></Details>
            </>
          )}
        </div>
      </Details>
      {snapshot?.same_executor ? <Note className="text-xs text-waiting-foreground wrap-anywhere">{snapshot.same_executor.reason}</Note> : null}
      {history ? <Problem>{history}</Problem> : null}
      {reportsOnly
        ? (steps ? <Note>{t('task.processHidden', { steps })}</Note> : null)
        : ended && steps
          ? <Details id={`process:${run.id}`} defaultOpen={showLayered} title={processTitle(site)}><div className="pt-1 pl-[22px]">{process}</div></Details>
          : process}
      <FileChanges changes={site.changes} id={run.id} />
    </section>
  );
}

function Report({ run, fallback, projectId, onQuote }: { run: Run; fallback: string | null | undefined; projectId?: string; onQuote?: (quote: { source: string; sourceKey?: QuoteSourceKey; excerpt: string }) => void }) {
  const { t } = useI18n();
  const { receipt, error } = run;
  const artifacts = shownArtifacts(run);
  const quotableSummary = receipt?.summary?.trim() || error?.reason || error?.message || '';
  return (
    <section className="group min-w-0 max-w-full overflow-hidden rounded-xl bg-raised shadow-card">
      <div className="flex flex-wrap items-center gap-2 border-b border-border px-3.5 py-2">
        <h2 className={H}>{t('task.report')}</h2>
        <Badge tone={exitTone(run)}>{EXIT_TEXT[run.exit_kind ?? ''] ?? run.exit_kind ?? t('tsk.common.ended')}</Badge>
        <div className="ml-auto flex items-center gap-2">
          {onQuote && quotableSummary ? (
            <button
              type="button"
              aria-label={t('quote.quoteMessage')}
              title={t('quote.action')}
              onClick={() => onQuote({ source: t('task.report'), sourceKey: 'report', excerpt: quotableSummary })}
              className="inline-flex cursor-pointer items-center gap-1 rounded-xs border-0 bg-transparent px-1.5 py-0.5 text-2xs text-faint opacity-0 transition-opacity duration-100 group-hover:opacity-100 hover:bg-hover hover:text-foreground focus-visible:opacity-100"
            >
              <Quote className="size-3" aria-hidden="true" />
              {t('quote.action')}
            </button>
          ) : null}
          <Time at={run.ended_at} className="text-xs text-faint" />
        </div>
      </div>
      <div data-quotable data-quote-source={t('task.report')} data-quote-source-key="report" className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-2.5 px-3.5 py-3">
        {receipt ? (
          <>
            <p className="text-xs text-muted-foreground">{STATUS_TEXT[receipt.status] ?? receipt.status}</p>
            <Markdown text={receipt.summary} projectId={projectId} />
            {Array.isArray(receipt.ask) ? receipt.ask.map((question, index) => <p key={index} className="text-sm">{t('tsk.report.askPrefix', { question: question.question })}</p>) : null}
            {receipt.later ? <p className="text-sm"><Time at={receipt.later.at} prefix={t('tsk.report.laterPrefix')} suffix={` · ${receipt.later.about ?? ''}`} /></p> : null}
          </>
        ) : run.exit_kind === 'quota' ? (
          // Nothing failed and nothing is asked: the line says where the Task goes from here.
          <p className="wrap-anywhere">{quotaEndLine(error?.quota)}</p>
        ) : <p className="wrap-anywhere">{error?.reason ?? error?.message ?? fallback ?? t('tsk.report.noReceiptFallback')}</p>}
        {receipt || artifacts.length ? <Artifacts items={artifacts} projectId={projectId} /> : null}
      </div>
    </section>
  );
}

const LONG_INPUT_CHARS = 220;
const LONG_INPUT_LINES = 4;

function isLongInput(text: string): boolean {
  if (text.length > LONG_INPUT_CHARS) return true;
  let lines = 1;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) {
      lines += 1;
      if (lines > LONG_INPUT_LINES) return true;
    }
  }
  return false;
}

function InputEntry({ input, runs, projectId }: { input: TaskInput; runs: readonly Run[]; projectId?: string }) {
  const { t } = useI18n();
  const run = runs.find((item) => item.id === input.run_id);
  // A round that was lost, or that the quota ended halfway, may or may not have acted on it.
  const unknown = run?.state === 'unknown' || run?.exit_kind === 'lost' || run?.exit_kind === 'quota';
  const roundNum = runs.findIndex((item) => item.id === input.run_id) + 1;
  const label = input.state === 'void'
    ? t('tsk.input.void')
    : input.state === 'queued'
      ? t('tsk.input.queued')
      : unknown
        ? t('tsk.input.unconfirmed')
        : t('tsk.input.boundToRound', { round: roundNum });
  const long = isLongInput(input.text);
  if (long) {
    const preview = goalPreview(input.text, 100);
    return (
      <div className="flex min-w-0 max-w-full flex-col items-stretch gap-1 self-stretch">
        <Details
          id={`input:${input.id}`}
          className="min-w-0 max-w-full overflow-hidden rounded-xl border border-border/70 bg-bubble/70 px-3.5 py-1.5"
          summaryClassName="min-h-8 gap-2 text-foreground"
          title={(
            <div className="flex min-w-0 flex-1 items-center gap-x-2 overflow-hidden">
              <span className="flex-none whitespace-nowrap rounded bg-background/80 px-1.5 py-0.5 text-2xs font-medium text-muted-foreground tabular-nums">
                {t('task.longInputSummary', { chars: input.text.length })}
              </span>
              {preview ? <span className="min-w-0 flex-1 truncate text-xs text-foreground/90">{preview}</span> : null}
            </div>
          )}
        >
          <div
            data-quotable
            data-quote-source={t('quote.source.followup')}
            data-quote-source-key="followup"
            className="mt-2 min-w-0 max-w-full overflow-x-auto border-t border-border/60 pt-2.5 pb-1 pl-5 text-sm"
          >
            <Markdown text={input.text} projectId={projectId} />
          </div>
        </Details>
        <Note className="text-right text-2xs"><Time at={input.created_at} suffix={` · ${label}`} /></Note>
      </div>
    );
  }
  const hasQuote = parseQuotedSegments(input.text).some((seg) => seg.kind === 'quote');
  return (
    <div className="flex flex-col items-end gap-1 self-stretch">
      <div
        data-quotable
        data-quote-source={t('quote.source.followup')}
        data-quote-source-key="followup"
        className="max-w-[82%] rounded-2xl rounded-br-md bg-bubble px-3.5 py-2 wrap-anywhere whitespace-pre-wrap"
      >
        {hasQuote ? <QuotedMessageBody text={input.text} /> : input.text}
      </div>
      <Note className="max-w-[90%] text-right text-2xs"><Time at={input.created_at} suffix={` · ${label}`} /></Note>
    </div>
  );
}

// T3-style editable queued input card: lets the owner edit, withdraw, or immediately
// interrupt the running round so this queued instruction takes over on the next auto-continue.
function QueuedInputCard({
  taskId,
  input,
  active,
  control,
}: {
  taskId: string;
  input: TaskInput;
  active: boolean;
  control: TaskAct;
}) {
  const { t } = useI18n();
  const client = useQueryClient();
  const mounted = useMounted();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(input.text);
  const [busy, setBusy] = useState<'save' | 'delete' | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!editing) setDraft(input.text);
  }, [input.text, editing]);

  async function saveEdit(): Promise<void> {
    const trimmed = draft.trim();
    if (!trimmed || busy) return;
    setBusy('save');
    setError(null);
    try {
      await api(`/api/tasks/${encodeURIComponent(taskId)}/inputs/${encodeURIComponent(input.id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: trimmed }),
      });
      await client.invalidateQueries({ queryKey: taskQuery(taskId).queryKey });
      if (mounted()) setEditing(false);
    } catch (caught) {
      if (mounted()) setError(messageOf(caught));
    } finally {
      if (mounted()) setBusy(null);
    }
  }

  async function withdraw(): Promise<void> {
    if (busy) return;
    setBusy('delete');
    setError(null);
    try {
      await del(`/api/tasks/${encodeURIComponent(taskId)}/inputs/${encodeURIComponent(input.id)}`);
      await client.invalidateQueries({ queryKey: taskQuery(taskId).queryKey });
    } catch (caught) {
      if (mounted()) setError(messageOf(caught));
    } finally {
      if (mounted()) setBusy(null);
    }
  }

  return (
    <div className="grid gap-2 rounded-xl border border-dashed border-border-strong bg-background/85 px-3.5 py-2.5 text-sm">
      {editing ? (
        <div className="grid gap-2">
          <Textarea
            rows={2}
            aria-label={t('tsk.queued.editAria')}
            value={draft}
            disabled={busy !== null}
            onChange={(event) => setDraft(event.target.value)}
          />
          <div className="flex flex-wrap items-center justify-end gap-1.5">
            <Button
              size="sm"
              variant="ghost"
              disabled={busy !== null}
              onClick={() => {
                setEditing(false);
                setDraft(input.text);
                setError(null);
              }}
            >
              {t('common.cancel')}
            </Button>
            <Button
              size="sm"
              variant="primary"
              disabled={busy !== null || !draft.trim()}
              onClick={() => void saveEdit()}
            >
              {busy === 'save' ? t('common.saving') : t('common.save')}
            </Button>
          </div>
        </div>
      ) : (
        <p className="wrap-anywhere whitespace-pre-wrap text-foreground">{input.text}</p>
      )}
      {error ? <Problem role="alert" className="text-xs">{error}</Problem> : null}
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <Note className="text-2xs"><Time at={input.created_at} suffix={` · ${t('tsk.input.queued')}`} /></Note>
        {!editing ? (
          <div className="flex flex-wrap items-center gap-1">
            <Button size="sm" variant="ghost" className="h-7 px-2 text-xs" disabled={busy !== null} onClick={() => setEditing(true)}>
              <Pencil className="size-3" aria-hidden="true" />
              {t('tsk.queued.editBtn')}
            </Button>
            <Button size="sm" variant="ghost" className="h-7 px-2 text-xs" disabled={busy !== null} onClick={() => void withdraw()}>
              <Trash2 className="size-3" aria-hidden="true" />
              {busy === 'delete' ? t('tsk.queued.withdrawing') : t('tsk.queued.withdrawBtn')}
            </Button>
            {active ? (
              <Button
                size="sm"
                variant="secondary"
                className="h-7 px-2 text-xs"
                disabled={busy !== null || control.pending}
                onClick={() => void control.act('interrupt')}
              >
                <Zap className="size-3" aria-hidden="true" />
                {t('tsk.queued.interruptNowBtn')}
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}

// What the owner picks for a Task that is not over: its role, and whether its tier is the
// role's default or one named here. Only what was moved is sent, so a change of role keeps
// an override the owner did not touch, and the next round is the first to run on it.
// `followed` is a review's tier from the round it reviews (§11.5): with no override that,
// not the role's default, is what the next round would run on.
function RoleForm({ task, role, followed }: { task: TaskPageData['task']; role: TaskPageData['role']; followed: string | null }) {
  const { t } = useI18n();
  const client = useQueryClient();
  const mounted = useMounted();
  const { data: roles } = useQuery(rolesQuery);
  const [draft, setDraft] = useState<{ role: string; tier: string; reason: string; policy: ReviewPolicy | ""; owner: boolean } | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const defaultShown = { role: task.role_id ?? '', tier: task.tier_override ?? '', reason: task.tier_reason ?? '', policy: task.review_policy ?? '' as const, owner: task.owner_accept_required === 1 };
  const shown = draft ?? defaultShown;
  const policyMoved = shown.policy !== defaultShown.policy || shown.owner !== defaultShown.owner;
  const roleMoved = shown.role !== (task.role_id ?? '');
  const tierMoved = shown.tier !== (task.tier_override ?? '') || (shown.tier !== '' && shown.reason.trim() !== (task.tier_reason ?? ''));
  const picked = roles?.find((each) => each.id === shown.role) ?? (shown.role === task.role_id ? role ?? undefined : undefined);

  async function save(): Promise<void> {
    if (saving || shown.role === '' || (!roleMoved && !tierMoved && !policyMoved)) return;
    setSaving(true);
    setError(null);
    try {
      await put(`/api/tasks/${encodeURIComponent(task.id)}/role`, {
        ...(policyMoved ? { expected_revision: task.revision, ...(task.state === "ready" ? { requeue: true } : {}) } : {}),
        ...(shown.policy !== defaultShown.policy ? { review_policy: shown.policy || null } : {}),
        ...(shown.owner !== defaultShown.owner ? { owner_accept_required: shown.owner } : {}),
        ...(roleMoved ? { role_id: shown.role } : {}),
        ...(tierMoved ? { tier: shown.tier === '' ? null : shown.tier, ...(shown.tier !== '' && shown.reason.trim() ? { reason: shown.reason.trim() } : {}) } : {}),
      });
      await client.invalidateQueries({ queryKey: taskQuery(task.id).queryKey });
      if (mounted()) setDraft(null);
    } catch (refused) {
      if (mounted()) setError(messageOf(refused));
    } finally {
      if (mounted()) setSaving(false);
    }
  }

  const edit = (patch: Partial<typeof shown>): void => setDraft({ ...shown, ...patch });
  const moved = roleMoved || tierMoved || policyMoved;
  return (
    <section aria-label={t('tsk.roleForm.sectionAria')} className="grid gap-2 pt-1 pb-2">
      <Select aria-label={t('tsk.roleForm.roleAria')} wrapperClassName="flex" value={shown.role} disabled={saving} onChange={(event) => edit({ role: event.target.value })}>
        {shown.role === '' ? <Option value="">{t('tsk.roleForm.pickRole')}</Option> : null}
        {/* A role the list no longer has is still the one this Task names. */}
        {shown.role !== '' && !roles?.some((each) => each.id === shown.role) ? <Option value={shown.role}>{picked?.name ?? shown.role}</Option> : null}
        {(roles ?? []).map((each) => <Option key={each.id} value={each.id}>{each.name}</Option>)}
      </Select>
      <Select aria-label={t('tsk.roleForm.tierAria')} wrapperClassName="flex" value={shown.tier} disabled={saving} onChange={(event) => edit({ tier: event.target.value })}>
        <Option value="">
          {followed !== null
            ? t('tsk.roleForm.followReviewedTier', { tier: tierLabel(followed) })
            : picked ? t('tsk.roleForm.followRoleDefaultWithTier', { tier: tierLabel(picked.default_tier) }) : t('tsk.roleForm.followRoleDefault')}
        </Option>
        {shown.tier && !TIERS.some((tier) => tier.id === shown.tier) ? <Option value={shown.tier}>{tierLabel(shown.tier)}</Option> : null}
        {TIERS.map((tier) => <Option key={tier.id} value={tier.id}>{tier.label}</Option>)}
      </Select>
      {shown.tier === '' ? null : (
        <Input aria-label={t('tsk.roleForm.reasonAria')} placeholder={followed !== null ? t('tsk.roleForm.reasonPlaceholderReviewed') : t('tsk.roleForm.reasonPlaceholderDefault')} value={shown.reason} disabled={saving} onChange={(event) => edit({ reason: event.target.value })} />
      )}
      {task.legacy_tier_hint ? <Note className="text-xs">{t("tsk.reviewPolicy.legacyTier", { tier: tierLabel(task.legacy_tier_hint) })}</Note> : null}
      {task.effective_review_policy ? <Note className="text-xs">{t("tsk.reviewPolicy.effective", { policy: t(`tsk.reviewPolicy.${task.effective_review_policy}`) })}</Note> : null}
      {shown.role !== "review" && task.project_id !== null ? (
        <ReviewPolicyFields policy={shown.policy} owner={shown.owner} disabled={saving || task.state === "running" || task.state === "stopping"}
          onPolicy={(policy) => edit({ policy })} onOwner={(owner) => edit({ owner })} />
      ) : null}
      {(
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" variant={moved ? 'primary' : 'secondary'} disabled={saving || shown.role === '' || !moved} onClick={() => void save()}>{saving ? t('tsk.roleForm.saving') : policyMoved && task.state === 'ready' ? t('tsk.reviewPolicy.requeue') : t('common.save')}</Button>
          {draft ? <Button size="sm" variant="ghost" disabled={saving} onClick={() => { setDraft(null); setError(null); }}>{t('common.cancel')}</Button> : null}
        </div>
      )}
      <Note className="text-xs">{t('tsk.roleForm.futureRoundsNote')}</Note>
      {error ? <Problem role="alert">{error}</Problem> : null}
    </section>
  );
}

// A word to the Worker: for done/ready/held tasks it sends a follow-up instruction via
// /continue (resuming the original session when available); for active/queued/waiting tasks
// it queues an input via /inputs. While it is being sent the box cannot be changed;
// refused, it keeps what was typed.
function TaskComposer({
  taskId,
  projectId = null,
  active,
  state,
  hasSession = false,
  currentLogin = null,
  currentMachine = null,
  dimmed = false,
  control,
  className,
}: {
  taskId: string;
  projectId?: string | null;
  active: boolean;
  state: string;
  hasSession?: boolean;
  currentLogin?: string | null;
  currentMachine?: string | null;
  dimmed?: boolean;
  control: TaskAct;
  className?: string;
}) {
  const { t } = useI18n();
  const client = useQueryClient();
  const live = useLive();
  const { taskDraftVersion } = useLiveState();
  const mounted = useMounted();
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const [draft, setDraft] = useState(() => live.getTaskDraft(taskId));
  const [snippets, setSnippets] = useState<PastedSnippet[]>([]);
  const [sending, setSending] = useState(false);
  const lock = useRef(false);
  const quotes = live.getTaskQuotes(taskId);
  const prevQuoteCountRef = useRef(quotes.length);
  const isContinue = canContinueTaskState(state);

  useEffect(() => {
    setDraft(live.getTaskDraft(taskId));
    setSnippets([]);
    prevQuoteCountRef.current = live.getTaskQuotes(taskId).length;
  }, [live, taskId]);

  useEffect(() => {
    const stored = live.getTaskDraft(taskId);
    setDraft((prev) => (prev === stored ? prev : stored));
    if (quotes.length > prevQuoteCountRef.current) {
      inputRef.current?.focus();
    }
    prevQuoteCountRef.current = quotes.length;
  }, [live, taskId, taskDraftVersion, quotes.length]);

  function updateDraft(next: string): void {
    setDraft(next);
    live.setTaskDraft(taskId, next);
  }

  function onPaste(event: ClipboardEvent<HTMLTextAreaElement>): void {
    const text = event.clipboardData?.getData('text/plain');
    if (!text) return;
    if (new Blob([text]).size <= LARGE_PASTE_THRESHOLD) return;
    event.preventDefault();
    setSnippets((prev) => [...prev, createPastedSnippet(text)]);
  }

  async function submit(): Promise<void> {
    const withSnippets = formatTextWithSnippets(draft, snippets);
    const payload = composeWithQuotes(withSnippets, quotes, t);
    if (!payload.trim() || lock.current) return;
    const sentRevision = live.getTaskDraftRevision(taskId);
    lock.current = true;
    setSending(true);
    try {
      if (isContinue) {
        await post(`/api/tasks/${encodeURIComponent(taskId)}/continue`, { note: payload.trim() });
        await Promise.all([
          client.invalidateQueries({ queryKey: taskQuery(taskId).queryKey }),
          client.invalidateQueries({ queryKey: tasksQuery.queryKey }),
          client.invalidateQueries({ queryKey: [PAGE] }),
        ]);
      } else {
        await post(`/api/tasks/${encodeURIComponent(taskId)}/inputs`, { text: payload });
        await client.invalidateQueries({ queryKey: taskQuery(taskId).queryKey });
      }
      // Only clear if no newer draft edits were made while this request was in flight.
      const cleared = live.clearTaskDraft(taskId, sentRevision);
      if (mounted() && cleared) {
        setDraft('');
        setSnippets([]);
      }
    } catch (error) {
      if (mounted()) live.showError(messageOf(error));
    } finally {
      lock.current = false;
      if (mounted()) setSending(false);
    }
  }

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>): void {
    // Enter that confirms an IME candidate is not a send.
    if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    void submit();
  }

  const placeholder = isContinue
    ? (hasSession ? t('task.continuePlaceholderSession') : t('task.continuePlaceholderNew'))
    : state === 'running' || state === 'queued'
      ? t('task.interjectPlaceholderRunning')
      : t('task.interjectPlaceholderNext');

  const recipientLabel = isContinue ? t('task.recipientContinue') : t('task.recipientQueue');

  return (
    <form
      className={cn(
        className ?? 'sticky bottom-0 z-10 -mx-1 flex flex-col gap-1.5 bg-background px-1 pt-2 pb-[max(14px,env(safe-area-inset-bottom))]',
        dimmed && 'opacity-75 transition-opacity duration-150 hover:opacity-100 focus-within:opacity-100',
      )}
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      {active && control.error ? <Problem role="alert">{control.error}</Problem> : null}
      <div className="flex min-w-0 flex-col rounded-xl border border-input bg-background shadow-sm transition-[border-color] duration-100 focus-within:border-ring focus-within:outline-2 focus-within:-outline-offset-1 focus-within:outline-ring/35">
        <QuoteTray
          quotes={quotes}
          disabled={sending}
          submitDisabled={sending}
          onRemove={(qid) => live.removeTaskQuote(taskId, qid)}
          onClear={() => live.clearTaskQuotes(taskId)}
          onUpdateReply={(qid, reply) => live.updateTaskQuoteReply(taskId, qid, reply)}
          onSubmit={() => { void submit(); }}
        />
        <PastedSnippetChips
          snippets={snippets}
          disabled={sending}
          onRemove={(id) => setSnippets((prev) => prev.filter((item) => item.id !== id))}
        />
        <div className="flex items-end gap-2 py-1.5 pr-1.5 pl-3.5">
          <Textarea
            ref={inputRef}
            rows={1}
            className="max-h-[40vh] min-h-8 flex-1 overflow-y-auto border-0 bg-transparent px-0 py-1.5 shadow-none focus:outline-0 read-only:bg-transparent"
            placeholder={placeholder}
            aria-label={isContinue ? t('tsk.composer.continueAria') : t('task.btnInterject')}
            value={draft}
            readOnly={sending}
            onChange={(event) => { if (!lock.current) updateDraft(event.target.value); }}
            onPaste={onPaste}
            onKeyDown={onKeyDown}
          />
          <Button
            variant="primary"
            type="submit"
            disabled={sending}
            aria-label={isContinue ? (sending ? t('common.sending') : t('tsk.composer.continueAria')) : undefined}
            className="rounded-lg"
          >
            <CornerDownLeft />
            {sending ? t('common.sending') : isContinue ? t('task.btnContinue') : t('task.btnInterject')}
          </Button>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/50 px-3 py-1.5 text-2xs text-faint">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <span className="shrink-0">{recipientLabel}</span>
            <ComposerTargetChip
              mode="task"
              projectId={projectId}
              currentLogin={currentLogin}
              currentMachine={currentMachine}
              compact
            />
          </div>
          {active ? (
            <button
              type="button"
              disabled={control.pending}
              onClick={() => void control.act('interrupt')}
              className="inline-flex min-h-6 shrink-0 cursor-pointer items-center gap-1 rounded-md border border-danger/35 bg-danger/5 px-2 py-0.5 text-2xs font-medium text-danger transition-colors hover:border-danger/60 hover:bg-danger/10 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:cursor-not-allowed disabled:opacity-50"
            >
              <Square className="size-2.5 fill-current" aria-hidden="true" />
              {t('tsk.actions.interruptBtn')}
            </button>
          ) : null}
        </div>
      </div>
    </form>
  );
}

// What became of the last attempt, in the terms the record supports: an attempt that did
// not succeed can leave either version in place, and `in_use` is what says which one. A
// `current` that cannot be read is not the same as one that did not change, and a version
// that went in without a health check is not one that works — it is waiting for the next
// start, and says so.
function outcomeLine(last: ReleaseResult, running: string): string {
  const from = last.from ?? running;
  if (last.ok && !last.rolled_back) return translate('tsk.release.upgradedTo', { to: last.to });
  if (last.rolled_back) return translate('tsk.release.rolledBack', { to: last.to, from });
  if (last.in_use === null) return translate('tsk.release.currentUnreadable', { from, to: last.to });
  if (last.in_use === last.from) return translate('tsk.release.notSwitched', { to: last.to, from });
  if (last.in_use === last.to) {
    if (!last.verified && last.pending?.length) return incompleteReleaseLine(last.to, last.pending);
    return last.verified
      ? translate('tsk.release.installedFailedCheck', { to: last.to })
      : translate('tsk.release.installedUnverified', { to: last.to });
  }
  return translate('tsk.release.runningUnexpected', { inUse: last.in_use, to: last.to, from });
}

function hasRelease({ packages, last, intent }: TaskReleases): boolean {
  return packages.length > 0 || last?.task_release !== undefined || intent !== null;
}

// Rounds whose registered copies the retention rule cleared (service/retention.ts): said as
// cleaned, with nothing to press — their packages are gone from what the service offers, so
// the release card does not come up for them.
function DroppedCopies({ dropped }: { dropped: DroppedRelease[] }) {
  const { t } = useI18n();
  return (
    <section className="grid gap-1 rounded-xl bg-raised px-3.5 py-2.5 text-sm shadow-card" aria-label={t('tsk.release.droppedAria')}>
      {dropped.map((each) => <Note key={each.run_id}>{artifactsDroppedText(each)}</Note>)}
    </section>
  );
}

// Whether the latest ended Run's receipt names non-pr/non-report file artifacts
// (e.g. images, HTML, SVG, PDFs) that can be pulled from the execution machine.
function hasReceiptDeliverableHint(runs: readonly Run[]): boolean {
  const latest = runs.at(-1);
  if (latest?.state !== 'ended' || !latest.receipt?.artifacts?.length) return false;
  return latest.receipt.artifacts.some(
    (artifact) => artifact.kind !== 'pr' && artifact.kind !== 'report' && artifact.kind !== 'commit' && artifact.kind !== 'branch',
  );
}

// Visual & document deliverables pulled from Worker artifacts/ into project files,
// available immediately for inspection before the owner clicks Accept.
function DeliverablesSection({
  taskId,
  projectId,
  fetched,
  deliverables,
  autoSync = false,
}: {
  taskId: string;
  projectId: string | null;
  fetched: ReleaseFetch | null;
  deliverables: readonly ProjectFileSummary[];
  autoSync?: boolean;
}) {
  const { t } = useI18n();
  const client = useQueryClient();
  const live = useLive();
  const mounted = useMounted();
  const [syncing, setSyncing] = useState(false);
  const [refetching, setRefetching] = useState(false);
  const [autoSyncing, setAutoSyncing] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [lightboxFile, setLightboxFile] = useState<ProjectFileSummary | null>(null);
  const autoSyncedTaskRef = useRef<string | null>(null);
  const syncingRef = useRef(false);
  const refetchingRef = useRef(false);

  const images = deliverables.filter((file) => file.is_image && !file.previewable);
  const previews = deliverables.filter((file) => file.previewable);
  const others = deliverables.filter((file) => !file.is_image && !file.previewable);
  const downloads = fetched?.registered?.files ?? [];

  async function refetch(): Promise<void> {
    if (refetchingRef.current) return;
    refetchingRef.current = true;
    setRefetching(true);
    try {
      await post(`/api/tasks/${encodeURIComponent(taskId)}/artifacts`);
      await client.invalidateQueries({ queryKey: taskQuery(taskId).queryKey });
    } catch (error) {
      if (mounted()) live.showError(messageOf(error));
    } finally {
      refetchingRef.current = false;
      if (mounted()) setRefetching(false);
    }
  }

  async function sync(automatic = false): Promise<void> {
    if (projectId === null || syncingRef.current) return;
    syncingRef.current = true;
    setSyncing(true);
    if (automatic) setAutoSyncing(true);
    setProblem(null);
    try {
      const result = await post<{ files: ProjectFileSummary[]; problem: string | null }>(
        `/api/tasks/${encodeURIComponent(taskId)}/deliverables`,
      );
      await Promise.all([
        client.invalidateQueries({ queryKey: taskQuery(taskId).queryKey }),
        client.invalidateQueries({ queryKey: projectFilesQuery(projectId).queryKey }),
      ]);
      if (mounted()) setProblem(result.problem);
    } catch (error) {
      if (mounted()) {
        if (automatic) setProblem(messageOf(error));
        else live.showError(messageOf(error));
      }
    } finally {
      syncingRef.current = false;
      if (mounted()) {
        setSyncing(false);
        setAutoSyncing(false);
      }
    }
  }

  useEffect(() => {
    if (!autoSync || deliverables.length > 0) return;
    if (autoSyncedTaskRef.current === taskId) return;
    autoSyncedTaskRef.current = taskId;
    void sync(true);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoSync, deliverables.length, taskId]);

  return (
    <section
      aria-label={t('tsk.deliverables.title')}
      className="overflow-hidden rounded-xl bg-raised shadow-card"
    >
      <div className="flex flex-wrap items-center gap-2 border-b border-border px-3.5 py-2">
        <ImageIcon className="size-4 flex-none text-muted-foreground" aria-hidden="true" />
        <h2 className={H}>{t('tsk.deliverables.title')}</h2>
        <Badge tone="plain">{deliverables.length + downloads.length}</Badge>
        {projectId !== null ? <Button
          size="sm"
          variant="ghost"
          className="ml-auto"
          disabled={syncing}
          onClick={() => void sync(false)}
        >
          <RefreshCw className={cn('size-3.5', syncing && 'animate-spin')} aria-hidden="true" />
          {syncing ? t('tsk.deliverables.syncing') : t('tsk.deliverables.syncBtn')}
        </Button> : null}
      </div>
      <div className="grid gap-4 px-3.5 py-3">
        {problem ? <Problem>{problem}</Problem> : null}
        {fetched?.failed ? (
          <div className="flex flex-wrap items-center gap-2">
            <Problem role="alert" className="min-w-0 flex-1">{fetched.registered === null
              ? t('tsk.deliverables.fetchFailedNoPrev', { problem: fetched.failed.problem })
              : t('tsk.deliverables.fetchFailedHasPrev', { problem: fetched.failed.problem })}</Problem>
            <Button size="sm" disabled={refetching} onClick={() => void refetch()}>{t('tsk.deliverables.refetchBtn')}</Button>
          </div>
        ) : null}
        {refetching ? <Note role="status">{t('tsk.deliverables.refetching')}</Note> : null}
        {projectId !== null && deliverables.length === 0 && downloads.length === 0 && !fetched?.failed ? (
          <Note>
            {autoSyncing
              ? t('tsk.deliverables.autoSyncing')
              : t('tsk.deliverables.emptyHint')}
          </Note>
        ) : null}
        {images.length > 0 ? (
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 wide:grid-cols-3">
            {images.map((file) => {
              const rawUrl = projectFileRawUrl(file.project_id, file.id);
              const downloadUrl = projectFileRawUrl(file.project_id, file.id, true);
              return (
                <div
                  key={file.id}
                  className="flex flex-col overflow-hidden rounded-lg border border-border bg-background"
                >
                  <button
                    type="button"
                    aria-label={t('tsk.deliverables.zoomAria', { name: file.name })}
                    onClick={() => setLightboxFile(file)}
                    className="block aspect-4/3 w-full cursor-zoom-in overflow-hidden bg-muted/60 p-2 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
                  >
                    <img
                      src={rawUrl}
                      alt={file.name}
                      className="size-full object-contain"
                      loading="lazy"
                    />
                  </button>
                  <div className="flex items-center justify-between gap-2 border-t border-border/70 px-2.5 py-1.5 text-xs">
                    <div className="min-w-0 flex-1">
                      <p className="truncate font-medium text-foreground" title={file.name}>
                        {file.name}
                      </p>
                      <p className="text-faint">{formatFileSize(file.size)}</p>
                    </div>
                    <Button variant="ghost" size="sm" className="h-7 min-h-0 flex-none px-2 text-xs" asChild>
                      <a href={downloadUrl} download aria-label={t('tsk.deliverables.downloadAria', { name: file.name })}>
                        <Download className="size-3.5" aria-hidden="true" />
                        {t('tsk.deliverables.downloadBtn')}
                      </a>
                    </Button>
                  </div>
                </div>
              );
            })}
          </div>
        ) : null}
        {previews.length > 0 ? (
          <div className="grid gap-3">
            {previews.map((file) => (
              <ArtifactFrame
                key={file.id}
                projectId={file.project_id}
                fileId={file.id}
                title={file.name}
                mime={file.mime}
                mode="inline"
              />
            ))}
          </div>
        ) : null}
        {others.length > 0 ? (
          <ul className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-background">
            {others.map((file) => {
              const previewable = canInlinePreview(file);
              return (
                <li key={file.id} className="flex items-center justify-between gap-3 px-3 py-2 text-sm">
                  <div className="flex min-w-0 items-center gap-2">
                    <FileText className="size-4 flex-none text-muted-foreground" aria-hidden="true" />
                    {previewable ? (
                      <button
                        type="button"
                        onClick={() => setLightboxFile(file)}
                        className="min-w-0 cursor-pointer truncate border-0 bg-transparent p-0 text-left font-medium text-foreground hover:text-link focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring"
                        title={file.name}
                      >
                        {file.name}
                      </button>
                    ) : (
                      <span className="truncate font-medium" title={file.name}>{file.name}</span>
                    )}
                    <span className="flex-none text-xs text-faint">{formatFileSize(file.size)}</span>
                  </div>
                  <div className="flex flex-none items-center gap-1">
                    {previewable ? (
                      <Button variant="ghost" size="sm" onClick={() => setLightboxFile(file)}>
                        <Eye className="size-3.5" aria-hidden="true" />
                        {t('proj.files.preview')}
                      </Button>
                    ) : null}
                    <Button variant="ghost" size="sm" asChild>
                      <a href={projectFileRawUrl(file.project_id, file.id, true)} download>
                        <Download className="size-3.5" aria-hidden="true" />
                        {t('tsk.deliverables.downloadBtn')}
                      </a>
                    </Button>
                  </div>
                </li>
              );
            })}
          </ul>
        ) : null}
        {fetched && downloads.length > 0 ? (
          <ul className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-background">
            {downloads.map((name) => (
              <li key={name} className="flex items-center justify-between gap-3 px-3 py-2 text-sm">
                <span className="min-w-0 truncate font-medium" title={name}>{name}</span>
                <Button variant="ghost" size="sm" asChild>
                  <a href={`/api/runs/${encodeURIComponent(fetched.run_id)}/artifact?name=${encodeURIComponent(name)}`} download
                    aria-label={t('tsk.deliverables.downloadAria', { name })}>
                    <Download className="size-3.5" aria-hidden="true" />
                    {t('tsk.deliverables.downloadBtn')}
                  </a>
                </Button>
              </li>
            ))}
          </ul>
        ) : null}
      </div>
      {projectId !== null ? <ProjectFilePreview
        projectId={projectId}
        file={lightboxFile}
        onOpenChange={(open) => { if (!open) setLightboxFile(null); }}
      /> : null}
    </section>
  );
}

// A thing that can be done with what the Task produced: its name and where things stand on
// one line, then what there is to say and to press.
function ActionCard({ label, icon, title, aside, children }: { label: string; icon: ReactNode; title: string; aside: ReactNode; children: ReactNode }) {
  return (
    <section className="overflow-hidden rounded-xl bg-raised shadow-card" aria-label={label}>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 border-b border-border px-3.5 py-2">
        <span className="flex-none text-muted-foreground [&_svg]:size-4" aria-hidden="true">{icon}</span>
        <h2 className={H}>{title}</h2>
        <Note className="ml-auto text-xs">{aside}</Note>
      </div>
      <div className="grid gap-2.5 px-3.5 py-3 text-sm">{children}</div>
    </section>
  );
}

// Putting a release this Task produced in place: the one action here that ends this
// service, so it asks once more and says which version and which digest it is about to
// hand over. What came of it shows from the service's own record once the page has
// reconnected — told apart by the version that record says is running now.
function ReleaseCard({ releases }: { releases: TaskReleases }) {
  const { t } = useI18n();
  const client = useQueryClient();
  const live = useLive();
  const mounted = useMounted();
  // Capture exact package identity on first click so a newer package registered underneath
  // invalidates the confirmation instead of silently launching a different artifact.
  const [confirmingPkg, setConfirmingPkg] = useState<TaskReleases['packages'][number] | null>(null);
  const [pkgChanged, setPkgChanged] = useState(false);
  // A click is only a request; the service's record is what says a release is under way.
  // This covers the moment before the page has read that record again.
  const [asked, setAsked] = useState(false);
  const lock = useRef(false);
  const latest = releases.packages[0];
  const intent = releases.intent;
  const last = releases.last?.task_release ? releases.last : null;
  const busy = releases.attempting || asked;
  // Asked for with no command at work any more: the request never finished, and no result
  // answers it. The service is what says so, so the local click cannot hide it.
  const stalled = busy ? null : intent;
  const next = intent?.version ?? latest?.version ?? null;
  const answeredAt = intent?.at ?? last?.at ?? null;

  const samePackage = (
    a: TaskReleases['packages'][number] | null | undefined,
    b: TaskReleases['packages'][number] | null | undefined,
  ): boolean => Boolean(a && b && a.run_id === b.run_id && a.file === b.file && a.sha256 === b.sha256 && a.bytes === b.bytes);

  const confirmingMatchesLatest = confirmingPkg !== null && samePackage(confirmingPkg, latest);

  // The service went away and came back, or its own record changed: that record is the
  // answer to the click, and the card is its own to offer again.
  useEffect(() => {
    setAsked(false);
    setConfirmingPkg(null);
    setPkgChanged(false);
  }, [answeredAt]);

  useEffect(() => {
    if (confirmingPkg && !samePackage(confirmingPkg, latest)) {
      setConfirmingPkg(null);
      setPkgChanged(true);
    }
  }, [confirmingPkg, latest?.run_id, latest?.file, latest?.sha256, latest?.bytes]);

  async function launch(pkg: TaskReleases['packages'][number]): Promise<void> {
    if (!samePackage(pkg, latest) || lock.current) {
      setConfirmingPkg(null);
      setPkgChanged(true);
      return;
    }
    lock.current = true;
    try {
      // The name, digest and size the owner confirmed: the service checks them against
      // the package it received, so this click can put nothing else in place.
      const { started } = await post<{ started: boolean }>(`/api/releases/${encodeURIComponent(pkg.run_id)}/launch?confirm=1`, { name: pkg.file, sha256: pkg.sha256, bytes: pkg.bytes });
      if (mounted()) {
        setAsked(started);
        setConfirmingPkg(null);
        setPkgChanged(false);
      }
      await client.invalidateQueries({ queryKey: [PAGE] });
    } catch (error) {
      if (mounted()) live.showError(messageOf(error));
    } finally {
      lock.current = false;
    }
  }

  return (
    <ActionCard label={t('tsk.release.title')} icon={<Rocket />} title={t('tsk.release.title')} aside={t('tsk.release.runningAside', { version: releases.version })}>
      {busy ? (
        <Note>{next === null
          ? t('tsk.release.launchingUnknown')
          : t('tsk.release.launchingVersion', { version: next })}</Note>
      ) : null}
      {stalled !== null ? (
        <Note>{t('tsk.release.stalled', { version: stalled.version })}</Note>
      ) : null}
      {releases.host_busy ? <Note role="status">{t('tsk.release.hostBusy')}</Note> : null}
      {pkgChanged ? <Note role="status" className="text-waiting-foreground">{t('tsk.release.packageChanged')}</Note> : null}
      {latest ? (
        confirmingMatchesLatest && confirmingPkg && !busy && !releases.host_busy ? (
          <div className="flex flex-wrap items-center gap-2">
            <span className="min-w-0 flex-1 text-muted-foreground">{t('tsk.release.confirmPrompt', { version: confirmingPkg.version, sha: confirmingPkg.sha256.slice(0, 12) })}</span>
            <Button variant="primary" onClick={() => void launch(confirmingPkg)}>{t('tsk.release.confirmBtn')}</Button>
            <Button variant="ghost" onClick={() => setConfirmingPkg(null)}>{t('tsk.release.cancelBtn')}</Button>
          </div>
        ) : (
          <div className="flex flex-wrap items-center gap-2">
            <Note className="min-w-0 flex-1 text-foreground">{t('tsk.release.packageSummary', { version: latest.version, file: latest.file })}</Note>
            <Button variant="primary" disabled={busy || releases.host_busy} onClick={() => { setPkgChanged(false); setConfirmingPkg(latest); }}>{busy ? t('tsk.release.busyBtn') : stalled !== null ? t('tsk.release.retryLaunchBtn') : t('tsk.release.title')}</Button>
          </div>
        )
      ) : null}
      {last ? (
        <div>
          <Note><Time at={last.at} suffix={` · ${outcomeLine(last, releases.version)}`} /></Note>
          {last.lines.length ? <Details id={`release:${last.at}`} title={t('tsk.release.logTitle')} summaryClassName="text-xs"><pre className={PRE}>{last.lines.join('\n')}</pre></Details> : null}
        </div>
      ) : null}
    </ActionCard>
  );
}

// Merging a delivered PR/branch into main without hunting for a command.
function LandCard({ taskId, landable }: { taskId: string; landable: LandableInfo }) {
  const { t } = useI18n();
  const client = useQueryClient();
  const mounted = useMounted();
  const [integrating, setIntegrating] = useState(false);
  const [startedTaskId, setStartedTaskId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const seenAuthoritativeActive = useRef(Boolean(landable.active_landing_task_id));

  // Once the server confirms the active landing task (or integration completes), hand control
  // back to authoritative `landable` so an abandoned merge task never sticks the card on "merging".
  useEffect(() => {
    if (landable.active_landing_task_id) {
      seenAuthoritativeActive.current = true;
      setStartedTaskId(null);
    } else if (landable.already_integrated || seenAuthoritativeActive.current) {
      seenAuthoritativeActive.current = false;
      setStartedTaskId(null);
    }
  }, [landable.active_landing_task_id, landable.already_integrated]);

  const activeLandingId = landable.active_landing_task_id ?? startedTaskId;
  const shouldShow = landable.landable || Boolean(activeLandingId) || landable.already_integrated;
  if (!shouldShow) return null;

  async function integrate(): Promise<void> {
    if (integrating) return;
    setIntegrating(true);
    setError(null);
    try {
      const result = await post<Record<string, unknown> | undefined>(`/api/tasks/${encodeURIComponent(taskId)}/integrate`, {});
      const createdId = typeof result?.task_id === 'string'
        ? result.task_id
        : typeof result?.landing_task_id === 'string'
          ? result.landing_task_id
          : null;
      if (mounted() && createdId) setStartedTaskId(createdId);
      await Promise.all([
        client.invalidateQueries({ queryKey: taskQuery(taskId).queryKey }),
        client.invalidateQueries({ queryKey: tasksQuery.queryKey }),
        client.invalidateQueries({ queryKey: [PAGE] }),
      ]);
    } catch (caught) {
      if (mounted()) setError(messageOf(caught));
    } finally {
      if (mounted()) setIntegrating(false);
    }
  }

  const aside = landable.commit
    ? landable.commit.slice(0, 12)
    : landable.already_integrated
      ? t('tsk.land.asideIntegrated')
      : activeLandingId
        ? t('tsk.land.asideIntegrating')
        : t('tsk.land.asideReady');

  return (
    <ActionCard
      label={t('tsk.land.title')}
      icon={<GitMerge />}
      title={t('tsk.land.title')}
      aside={aside}
    >
      {landable.pr ? (
        <p className="wrap-anywhere">
          <a href={landable.pr} target="_blank" rel="noopener noreferrer">{landable.pr}</a>
        </p>
      ) : null}
      {landable.reason ? <Note className="text-xs">{landable.reason}</Note> : null}
      {landable.already_integrated ? (
        <div className="flex flex-wrap items-center gap-2">
          <StatusDot state="done" className="size-3.5" />
          <span className="font-medium text-success-foreground">{t('tsk.land.mergedOk')}</span>
          {landable.commit ? <Mono className="text-xs text-muted-foreground">{landable.commit.slice(0, 12)}</Mono> : null}
        </div>
      ) : activeLandingId ? (
        <div className="flex flex-wrap items-center gap-2">
          <StatusDot state={landable.active_landing_task_state ?? 'running'} className="size-3.5" />
          <span className="text-muted-foreground">{t('tsk.land.merging')}</span>
          {landable.active_landing_task_state ? (
            <StateBadge state={landable.active_landing_task_state} className="text-2xs" />
          ) : null}
          {landable.active_landing_task_title ? (
            <span className="truncate text-xs text-faint">{landable.active_landing_task_title}</span>
          ) : null}
          <Link to={`/task/${encodeURIComponent(activeLandingId)}`}>{t('tsk.land.viewLandingTask')}</Link>
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="primary" disabled={integrating} onClick={() => void integrate()}>
            {integrating ? t('tsk.common.startingEllipsis') : t('tsk.land.title')}
          </Button>
        </div>
      )}
      {error ? <Problem role="alert">{error}</Problem> : null}
    </ActionCard>
  );
}

// Live background automation status (Router quota rest or active acceptance handoff).
function AutomationNotice({ task, automation }: { task: TaskPageData['task']; automation?: TaskAutomation | null }) {
  const { t } = useI18n();
  const resting = automation?.resting_until && Date.parse(automation.resting_until) > Date.now()
    ? automation.resting_until
    : null;
  const inReview = isTaskInReview(task) || Boolean(automation?.active_review_id);
  const delegated = !inReview && (
    isTaskDelegatedReady(task)
    || (task.state === 'ready' && task.attention_owner === undefined && task.acceptance_handoff === undefined && Boolean(automation?.router_busy))
  );
  const processingNext = delegated
    && (task.acceptance_handoff === 'router_processing' || Boolean(automation?.router_busy));
  const queuedNext = delegated && !processingNext;
  if (!resting && !processingNext && !queuedNext) return null;
  const leadName = task.lead_name?.trim() || null;
  return (
    <div role="status" className="grid gap-1 rounded-lg border border-border bg-muted/60 px-3.5 py-2.5 text-xs text-muted-foreground">
      {resting ? (
        <p className="flex items-center gap-1.5">
          <StatusDot state="waiting_timer" className="size-3.5" />
          <span><Time at={resting} prefix={t('tsk.auto.restingPrefix')} suffix={t('tsk.auto.restingSuffix')} /></span>
        </p>
      ) : null}
      {processingNext ? (
        <p className="flex items-center gap-1.5">
          <StatusDot state="running" className="size-3.5" />
          <span>
            {leadName
              ? t('tsk.auto.leadProcessing', { lead: leadName })
              : t('tsk.auto.routerProcessing')}
          </span>
        </p>
      ) : null}
      {queuedNext ? (
        <p className="flex items-center gap-1.5">
          <StatusDot state="queued" className="size-3.5" />
          <span>
            {leadName
              ? t('tsk.auto.leadQueued', { lead: leadName })
              : t('tsk.auto.routerQueued')}
          </span>
        </p>
      ) : null}
    </div>
  );
}

// What a round ran as: its own snapshot when it has been read, the Task as it stands
// otherwise. A snapshot is taken whole, so one round's tier never sits beside the Task's
// current source; a snapshot without a role is a round from before roles. `from` is the tier
// whose content a substitute round ran on (roles-and-tiers.md §10.3): an operate round on a
// login with no operate content.
function ranAs(data: TaskPageData, snapshot: RunSnapshot | undefined): { role: string; tier: string | null; source: TierSource | null; reason: string | null; from: string | null } {
  const { task } = data;
  if (snapshot?.tier !== undefined) {
    const source = snapshot.tier_source ?? null;
    const reason = source === 'override' || source === 'escalated' ? snapshot.tier_reason ?? null : null;
    return { role: snapshot.role?.name ?? OLD_NO_ROLE_TEXT, tier: snapshot.tier, source, reason, from: snapshot.tier_from ?? null };
  }
  const source = task.tier_source ?? null;
  return {
    role: task.role_id ? data.role?.name ?? task.role_id : OLD_NO_ROLE_TEXT,
    tier: task.tier ?? null,
    source,
    reason: source === 'override' || source === 'escalated' ? task.tier_reason ?? null : null,
    from: null,
  };
}

const verdictLine = (verdict: VerdictRecord): string =>
  `${VERDICT_LABELS[verdict.result]}${verdict.same_executor ? translate('tsk.review.sameExecutorTag', { label: SAME_EXECUTOR_LABEL, executor: verdict.same_executor }) : ''} · ${verdict.summary}`;

function VerdictFacts({ verdict }: { verdict: VerdictRecord }) {
  const { t } = useI18n();
  return (
    <>
      <p className="mt-1.5 wrap-anywhere">{t('tsk.review.verdictLine', { line: verdictLine(verdict) })}</p>
      {(verdict.violations ?? []).map((each, index) => (
        <Note key={index} className="mt-1 text-xs">{t('tsk.review.violationLine', { requirement: each.requirement, evidence: each.evidence, scope: each.scope })}</Note>
      ))}
      {verdict.missing ? <Note className="mt-1 text-xs">{t('tsk.review.missingLine', { missing: verdict.missing })}</Note> : null}
      {verdict.current ? null : <Note className="mt-1 text-xs">{t('tsk.review.staleVerdictNote')}</Note>}
    </>
  );
}

// The commit a review is bound to when the reviewed round had a code source (shared/sources.ts
// ReviewedCommit): the commit itself, and where it lives — a repository and the branch it was
// pushed to, or the folder on the machine it was read from. A binding from before code sources
// has no reviewed commit, and the page shows the binding without one.
function reviewedText(reviewed: ReviewedCommit): string {
  if (reviewed.source_kind === 'folder') return translate('tsk.review.reviewedFolder');
  const where = reviewed.url ? translate('tsk.review.reviewedRepoWithUrl', { url: reviewed.url }) : translate('tsk.review.reviewedRepoGeneric');
  return reviewed.branch
    ? translate('tsk.review.reviewedRepoBranch', { where, branch: reviewed.branch })
    : translate('tsk.review.reviewedRepoCommit', { where });
}

// What a review is bound to and what it concluded; for a reviewed Task, its reviews and the
// times a rejection moved it up a tier (docs/design/roles-and-tiers.md §4, §6).
function ReviewFacts({ review }: { review: TaskReview }) {
  const { t } = useI18n();
  const { of, verdict, reviews, escalations } = review;
  if (of === null && reviews.length === 0 && escalations.length === 0) return null;
  return (
    <section aria-label={t('tsk.review.sectionLabel')}>
      {of ? (
        <>
          <p className={LABEL}>{t('tsk.review.targetLabel')}</p>
          <p className="wrap-anywhere">
            <Link to={`/task/${encodeURIComponent(of.task_id)}`}>{of.reviewed_title}</Link>
            {t('tsk.review.targetRevisionSuffix', { revision: of.revision })}
          </p>
          {of.reviewed ? (
            <div className="mt-1">
              <Note className="text-xs">{reviewedText(of.reviewed)}</Note>
              <p><Copyable value={of.reviewed.commit} /></p>
            </div>
          ) : null}
          {of.files.map((file) => <Note key={file.name} className="mt-1 text-xs">{t('tsk.review.fileMeta', { name: file.name, bytes: file.bytes, sha: file.sha256.slice(0, 12) })}</Note>)}
          <Note className="mt-1.5 text-xs">{t('tsk.review.writersNote', { writers: listText(of.writers) })}</Note>
          {verdict ? <VerdictFacts verdict={verdict} /> : <Note className="mt-1.5">{t('tsk.review.noVerdictYet')}</Note>}
        </>
      ) : null}
      {reviews.length ? (
        <>
          <p className={LABEL}>{t('tsk.review.sectionLabel')}</p>
          {reviews.map((each) => (
            <p key={each.id} className="mt-1 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 wrap-anywhere first-of-type:mt-0">
              <Link to={`/task/${encodeURIComponent(each.id)}`}>{each.title}</Link>
              {each.verdict ? (
                <span className="text-muted-foreground">
                  {each.verdict.current
                    ? t('tsk.review.itemVerdict', { line: verdictLine(each.verdict) })
                    : t('tsk.review.itemVerdictStale', { line: verdictLine(each.verdict) })}
                </span>
              ) : (
                <span className="inline-flex items-center gap-1 text-muted-foreground">
                  <StatusDot state={each.state} className="size-3.5" />
                  <span>
                    {each.reason
                      ? t('tsk.review.stateWithReason', { state: taskStateLabels[each.state] ?? each.state, reason: each.reason })
                      : (taskStateLabels[each.state] ?? each.state)}
                  </span>
                </span>
              )}
            </p>
          ))}
        </>
      ) : null}
      {escalations.map((each) => (
        <Note key={`${each.at}:${each.review_task_id}`} className="mt-1.5 text-xs">
          <Time at={each.at} suffix={t('tsk.review.escalationSuffix', { from: tierLabel(each.from), to: tierLabel(each.to) })} />
        </Note>
      ))}
    </section>
  );
}

// A gate or curation Task belongs to no project (knowledge §3): what it works on, where it came
// from, and the projects whose content its material carries, which decide where it may run.
function KnowledgeFacts({ knowledge }: { knowledge: KnowledgeTaskView }) {
  const { t } = useI18n();
  const { data: projects } = useQuery(projectsQuery);
  const name = (id: string): string => projects?.find((each) => each.id === id)?.name ?? id;
  return (
    <>
      <p className={LABEL}>{t('tsk.knowledge.label')}</p>
      <p className="wrap-anywhere">
        {knowledge.kind === 'gate' && knowledge.proposal_id
          ? <Link to={`/knowledge/proposals/${encodeURIComponent(knowledge.proposal_id)}`}>{t('tsk.knowledge.gateProposal')}</Link>
          : t('tsk.knowledge.curateEntries', { count: knowledge.entries?.length ?? 0 })}
      </p>
      <p className="mt-1 text-muted-foreground wrap-anywhere">{knowledgeTaskPlaceText(knowledge.source_project_id === null ? null : name(knowledge.source_project_id), knowledge.projects.map(name))}</p>
    </>
  );
}

// The skills the Task names (knowledge §4.1): its rounds are given them in full. One retired
// since stops its next round, so it is said here.
function NamedSkills({ skills }: { skills: NonNullable<TaskPageData['skills']> }) {
  const { t } = useI18n();
  return (
    <>
      <p className={LABEL}>{t('tsk.skills.label')}</p>
      <ul className="grid gap-1">
        {skills.map((skill) => (
          <li key={skill.id} className="wrap-anywhere">
            <Link to={isDirectorySkillId(skill.id) ? `/knowledge?view=entries&select=${encodeURIComponent(skill.id)}` : `/knowledge/entries/${encodeURIComponent(skill.id)}`}>{skill.title ?? skill.id}</Link>
            {skill.state === 'retired' ? <span className="text-waiting-foreground">{t('tsk.skills.retired')}</span> : null}
            {skill.state === null ? <span className="text-waiting-foreground">{t('tsk.skills.missing')}</span> : null}
          </li>
        ))}
      </ul>
    </>
  );
}

// How one round's own snapshot names where it got its code (shared/sources.ts SnapshotSource):
// a repository its machine cloned, on the branch it worked on when the host knew it, or the
// folder on that machine. The machine a folder round ran on is the round's own, shown beside
// its login.
function roundSourceText(source: SnapshotSource, run: Run | undefined): string {
  if (source.kind === 'repo') {
    return source.branch
      ? translate('tsk.source.repoWithBranch', { url: source.url, branch: source.branch })
      : translate('tsk.source.repoOnly', { url: source.url });
  }
  const machine = run?.machine_id ?? run?.host;
  return machine
    ? translate('tsk.source.folderOnMachine', { machine, path: source.path })
    : translate('tsk.source.folderGeneric', { path: source.path });
}

// Where this Task's code comes from (docs/design/code-sources.md §1, §4): the source it is
// pinned to, as the service reads it (shared/sources.ts TaskSourceView; `label` is its
// source_label), and — when the project's list has changed or lost the item since — what stands
// there now or why the pin stops the work. The label is the service's: the page does not work a
// source out again from the list it happens to have read.
function SourceFacts({ source, state, label, now }: { source: TaskSource; state: TaskSourceState; label: string | null; now: SourceView[] }) {
  const { t } = useI18n();
  const here = now.find((item) => item.id === source.source_id);
  return (
    <section aria-label={t('tsk.source.selectedLabel')}>
      <p className={LABEL}>{t('tsk.source.selectedLabel')}</p>
      <p className="wrap-anywhere">{label}</p>
      {state === 'current' ? null : state === 'changed' ? (
        <Note className="mt-1 text-xs">
          {here ? t('tsk.source.changedToKnown', { label: here.label }) : t('tsk.source.changedToOther')}
        </Note>
      ) : (
        <Note className="mt-1 text-xs text-waiting-foreground">{t('tsk.source.deleted')}</Note>
      )}
    </section>
  );
}

// Where the round shown got its code, as that round's own snapshot recorded it — never the
// source the Task is pinned to now, which a later update_task may have moved (code-sources §1).
// A snapshot without a source is a round whose project names none: it worked in an empty task
// directory. A round from before code sources kept `repo` instead and is said as such.
function RoundSourceFacts({ run, snapshot }: { run: Run | undefined; snapshot: RunSnapshot | undefined }) {
  const { t } = useI18n();
  if (!snapshot) return null;
  const { source } = snapshot;
  return (
    <section aria-label={t('tsk.source.roundLabel')}>
      <p className={LABEL}>{t('tsk.source.roundLabel')}</p>
      {source !== undefined ? (
        <p className="wrap-anywhere">{roundSourceText(source, run)}</p>
      ) : snapshot.repo !== undefined ? (
        <Note className="text-xs">{t('tsk.source.legacyRepoSnapshot')}</Note>
      ) : (
        <p className="wrap-anywhere">{t('tsk.source.emptyDir')}</p>
      )}
    </section>
  );
}

function TaskDetails({ data, run, wide, embedded = false, selected, snapshot, sources, editable, onSelect }: {
  data: TaskPageData;
  run: Run | undefined;
  wide: boolean;
  embedded?: boolean;
  selected: string | null;
  snapshot: RunSnapshot | undefined;
  sources: SourceView[];
  editable: boolean;
  onSelect: (runId: string | null) => void;
}) {
  const { t } = useI18n();
  const { task, work, runs } = data;
  const shown = ranAs(data, snapshot);
  const artifacts = runs.flatMap(shownArtifacts);
  const active = runs.some((item) => item.state !== 'ended');
  const sameSource = Boolean(
    task.source
    && (task.source_state ?? 'current') === 'current'
    && run
    && snapshot?.source !== undefined
    && task.source_label === roundSourceText(snapshot.source, run),
  );
  return (
    // Beside the site it has no heading to fold under; on a narrow page or embedded thread pane it opens on request.
    <Details
      id={embedded ? `task-pane-details:${task.id}` : `task-details:${task.id}`}
      title={embedded ? t('tsk.details.embeddedTitle') : t('task.details')}
      {...(!embedded && wide ? { open: true } : {})}
      className="text-sm"
      summaryClassName={embedded ? undefined : 'wide:hidden'}
    >
      <div className={embedded ? 'pt-2 pb-2' : 'pt-1 pb-3 wide:pt-0'}>
        {task.id === work.id ? null : (
          <>
            <p className={LABEL}>{t('tsk.details.parentWork')}</p>
            <Link to={`/work/${encodeURIComponent(work.id)}`} className="wrap-anywhere">{work.title}</Link>
          </>
        )}
        {data.knowledge ? <KnowledgeFacts knowledge={data.knowledge} /> : null}
        {data.skills?.length ? <NamedSkills skills={data.skills} /> : null}

        {/* (1) 审阅状态 */}
        {data.review ? <ReviewFacts review={data.review} /> : null}

        {/* (2) 产物 */}
        <section className="mt-5 border-t border-border pt-4 first:mt-0 first:border-t-0 first:pt-0">
          <h2 className={cn(H, 'mb-2')}>{t('tsk.details.artifactsHeading')}</h2>
          <Artifacts items={artifacts} projectId={task.project_id ?? work.project_id ?? undefined} />
        </section>

        {/* (3) 执行记录 */}
        <section className="mt-5 border-t border-border pt-4">
          <div className="mb-2 flex items-center justify-between gap-2">
            <h2 className={H}>{t('tsk.details.runsHeading')}</h2>
            <Button size="sm" variant="ghost" aria-pressed={selected === null} onClick={() => onSelect(null)}>{t('tsk.details.allRunsBtn')}</Button>
          </div>
          <div className="flex flex-col gap-1">
            {runs.map((item, index) => (
              <button
                key={item.id}
                type="button"
                aria-current={item.id === selected ? 'true' : 'false'}
                className="flex flex-col gap-0.5 rounded-md border border-transparent px-2.5 py-1.5 text-left text-xs transition-colors duration-100 hover:bg-muted aria-[current=true]:border-border-strong aria-[current=true]:bg-muted"
                onClick={() => onSelect(item.id)}
              >
                {/* Where each round ran: a Task that names no target may move between rounds. */}
                <span className="text-sm">{t('tsk.details.roundRow', { round: index + 1, status: EXIT_TEXT[item.exit_kind ?? ''] ?? runStateLabels[item.state], login: item.login_name ? loginName(item.login_name) : t('tsk.details.unknownLogin') })}</span>
                <small className="text-xs text-faint"><Time at={item.started_at ?? item.created_at} prefix={t('tsk.details.startedPrefix')} /></small>
                {item.placed_by ? <small className="text-xs text-faint">{t('tsk.details.placedBy', { method: placedByLabels[item.placed_by] ?? item.placed_by })}</small> : null}
                <small className="text-xs text-faint"><Time at={item.ended_at} prefix={t('tsk.details.endedPrefix')} /></small>
              </button>
            ))}
            {runs.length ? null : <Note className="text-xs">{t('tsk.details.noRuns')}</Note>}
          </div>
          {/* The drawer's trigger: when the drawer shuts, the focus comes back here. */}
          {run ? (
            <div className="flex flex-wrap items-center gap-2">
              <SheetTrigger asChild><Button size="sm" className="mt-2">{t('tsk.details.whyStartedBtn')}</Button></SheetTrigger>
              <RunDiagnosticsButton runId={run.id} round={runs.findIndex((item) => item.id === run.id) + 1} />
            </div>
          ) : null}
        </section>

        {/* (4) 紧凑配置摘要 */}
        <section className="mt-5 border-t border-border pt-4">
          <p className={LABEL}>{t('tsk.roleForm.roleAria')}</p>
          <p className="wrap-anywhere">{shown.role}</p>
          <p className={LABEL}>{t('tsk.details.loginAndTier')}</p>
          {/* The tier is named the way every page names it; a Run's own snapshot decides which
              one that round ran on (docs/design/roles-and-tiers.md §2). */}
          <p className="wrap-anywhere">{loginLine([
            (run?.login_name ?? task.login_name) ? loginName((run?.login_name ?? task.login_name)!) : ANY_LOGIN_TEXT,
            run?.machine_id ?? run?.host ?? task.machine_id,
            shown.tier
              ? (shown.from
                ? t('tsk.details.tierWithNote', { tier: tierLabel(shown.tier), note: tierSubstituteText(shown.from) })
                : shown.source
                  ? t('tsk.details.tierWithNote', { tier: tierLabel(shown.tier), note: TIER_SOURCE_TEXT[shown.source] })
                  : tierLabel(shown.tier))
              : null,
          ])}</p>
          {shown.reason ? <Note className="mt-1 text-xs">{t('tsk.details.reasonLine', { reason: shown.reason })}</Note> : null}
          {/* The Router's preference for this Task, if it wrote one (roles-and-tiers.md §11):
              names, in its order, and why. A fallback to the tier's order, never a pin. */}
          {task.prefer ? (
            <>
              <p className={LABEL}>{t('tsk.details.preferList')}</p>
              <p className="wrap-anywhere">{task.prefer.login_ids.join(t('tsk.details.preferListSep')) || t('tsk.details.preferListEmpty')}</p>
              <Note className="mt-1 text-xs">{t('tsk.details.reasonLine', { reason: task.prefer.reason })}</Note>
            </>
          ) : null}
          {/* How the round shown actually ran, as its snapshot recorded it: read-only and to which
              layer, or writable. Nothing is said for a Task that has not run yet. */}
          {/* A read-only round's code check, as its settlement judged it (roles-and-tiers.md §5). */}
          {snapshot ? (
            <p className="mt-1.5 wrap-anywhere">
              {run?.error?.code_check
                ? t('tsk.details.accessWithCheck', { access: accessText(snapshot.access), check: codeCheckText(run.error.code_check) })
                : t('tsk.details.accessOnly', { access: accessText(snapshot.access) })}
            </p>
          ) : null}
          {/* What the round may still read on its machine beyond its snapshot (knowledge §4.1, §1.3). */}
          {snapshot?.machine_inputs ? machineInputsText(snapshot.machine_inputs).map((line) => <p key={line} className="mt-1.5 text-xs text-muted-foreground wrap-anywhere">{line}</p>) : null}
          {task.source ? (
            <SourceFacts source={task.source} state={task.source_state ?? 'current'} label={task.source_label} now={sources} />
          ) : task.project_id ? (
            <section aria-label={t('tsk.source.selectedLabel')}>
              <p className={LABEL}>{t('tsk.source.selectedLabel')}</p>
              <p className="wrap-anywhere">{task.machine_id ? t('tsk.source.defaultMachineDir') : t('tsk.source.noneConfigured')}</p>
            </section>
          ) : null}
          {/* What the round shown was told, apart from what the work is pinned to now — merged when identical. */}
          {run && !sameSource ? <RoundSourceFacts run={run} snapshot={snapshot} /> : null}
        </section>

        {/* (5) 折叠的调整职能与档位 */}
        {editable ? (
          <Details
            id={`role-form:${task.id}`}
            title={t('tsk.details.adjustRoleTier')}
            {...(task.role_id === null ? { open: true } : {})}
            className="mt-4 border-t border-border pt-2"
          >
            <RoleForm key={`${task.role_id}:${task.tier_override}:${task.tier_reason}`} task={task} role={data.role} followed={data.review?.of?.tier ?? null} />
          </Details>
        ) : null}

        {runs.length ? (
          // Each round shows what it was sent out with; this is the Task as it stands now, which a
          // revision since the last round has changed.
          <Details id={`goal:${task.id}`} title={t('tsk.details.currentGoalAndAcceptance')} className="mt-4 border-t border-border pt-2">
            <div className="pb-2">
              <Markdown text={task.goal} projectId={task.project_id ?? work.project_id ?? undefined} />
              {task.acceptance ? <><p className={LABEL}>{t('task.acceptance')}</p><Markdown text={task.acceptance} projectId={task.project_id ?? work.project_id ?? undefined} /></> : null}
            </div>
          </Details>
        ) : null}

        {/* (6) 技术细节 */}
        <Details id={`tech:${task.id}`} title={t('tsk.details.techTitle')} className="mt-4 border-t border-border pt-2">
          <div className="pb-2">
            <p className={LABEL}>{t('tsk.details.taskId')}</p>
            <p><Copyable value={task.id} /></p>
            <p className={LABEL}>{t('tsk.details.currentRevision')}</p>
            <p><Copyable value={String(task.revision)} /></p>
            {run ? (
              <>
                <p className={LABEL}>{t('tsk.details.roundRevision')}</p>
                <p><Copyable value={String(run.task_revision)} /></p>
              </>
            ) : null}
            {runs.map((item, index) => (
              <div key={item.id}>
                <p className={LABEL}>{t('tsk.details.roundRunId', { round: index + 1 })}</p>
                <p><Copyable value={item.id} /></p>
                {item.session_ref ? (
                  <>
                    <p className={LABEL}>{t('tsk.details.roundSession', { round: index + 1 })}</p>
                    <p><Copyable value={item.session_ref} /></p>
                    <Note className="mt-1 text-xs">{task.state === 'held' && !active
                      ? (() => {
                          const cmd = item.executor === 'claude' ? `claude --resume ${item.session_ref}`
                            : item.executor === 'codex' ? `codex exec resume ${item.session_ref}`
                            : item.executor === 'gemini' ? `agy --conversation ${item.session_ref}`
                            : item.executor === 'dsh' ? `dsh --profile headless --session-id ${item.session_ref}`
                            : null;
                          return cmd
                            ? t('tsk.details.resumeCmdHint', { cmd })
                            : t('tsk.details.resumeUnavailableHint');
                        })()
                      : t('tsk.details.liveHereHint')}</Note>
                  </>
                ) : null}
              </div>
            ))}
            {runs.length ? (
              <Details id={`replay:${task.id}`} title={t('tsk.details.replayTitle')} lazy className="mt-3 border-t border-border pt-2">
                <TrajectoryReplay runs={runs} />
              </Details>
            ) : null}
          </div>
        </Details>
      </div>
    </Details>
  );
}

// The drawer is one Run's: the Run it was opened for, among the Runs the task had then.
interface TraceView {
  runId: string;
  round: number;
  runs: string;
  loading: boolean;
  failure: string | null;
  trace: Trace | null;
}

function TraceDrawer({ view, projectId }: { view: TraceView; projectId?: string }) {
  const { t } = useI18n();
  const { trace } = view;
  const heading = 'mt-5 mb-1.5 text-sm font-semibold first:mt-0';
  return (
    <SheetContent title={t('tsk.trace.sheetTitle', { round: view.round })}>
      {view.loading ? <Note>{t('tsk.common.readingEllipsis')}</Note> : view.failure ? <Problem>{view.failure}</Problem> : trace ? (
        <div>
          <h3 className={heading}>{t('tsk.trace.triggerHeading')}</h3>
          <p>{trace.trigger.label}</p>
          {trace.trigger.message ? <Markdown text={trace.trigger.message.text} className="mt-1.5" projectId={projectId} /> : null}
          {trace.trigger.change
            ? <Note className="mt-1.5"><Time at={trace.trigger.change.at} suffix={` · ${trace.trigger.change.actor} · ${trace.trigger.change.action}`} /></Note>
            : <Note className="mt-1.5">{t('tsk.trace.noTriggerChange')}</Note>}
          {trace.trigger.tool_call || trace.origin_call ? (
            [trace.trigger.tool_call, trace.origin_call].map((call, index) => call && (
              <section key={call.id}>
                <h3 className={heading}>{index === 0 ? t('tsk.trace.roundRouterCall') : t('tsk.trace.originRouterCall')}</h3>
                <p className="wrap-anywhere"><Mono>{call.name}</Mono></p>
                <Note><Time at={call.started_at} /></Note>
                {call.committed.length > 0 ? <p>{t('tsk.trace.ledgerCommitted')}</p> : <Note>{t('tsk.trace.noLedgerOp')}</Note>}
                <Note>{call.result_state ? ROUTER_CALL_RESULT_TEXT[call.result_state] : t('tsk.trace.callReturnUnconfirmed')}</Note>
                {call.receipt_confirmed ? null : <Note>{t('tsk.trace.receiptUnconfirmed')}</Note>}
                <Details id={`tool-io:${call.id}`} title={t('tsk.trace.viewToolIo')} className="mt-2">
                  <p className={LABEL}>{t('tsk.trace.requestParams')}</p>
                  {call.request === null ? <Note>{t('tsk.trace.paramsUnrecorded')}</Note> : <pre className={PRE}>{call.request}</pre>}
                  <p className={LABEL}>{t('tsk.trace.serviceResult')}</p>
                  {call.result === null ? <Note>{t('tsk.trace.resultUnrecorded')}</Note> : <pre className={PRE}>{call.result}</pre>}
                </Details>
              </section>
            ))
          ) : trace.trigger.message ? <Note className="mt-1.5">{t('tsk.trace.noRouterToolRecord')}</Note> : null}
          <h3 className={heading}>{t('tsk.trace.boundInputsHeading')}</h3>
          {trace.inputs.length
            ? <div className="grid gap-1.5">{trace.inputs.map((input, index) => <p key={index} className="wrap-anywhere">{input.text}</p>)}</div>
            : <Note>{t('tsk.trace.noBoundInputs')}</Note>}
          <h3 className={heading}>{t('tsk.trace.executorSessionHeading')}</h3>
          <p className="wrap-anywhere">{trace.session_ref ?? t('tsk.trace.newSessionThisRound')}</p>
          <p className="mt-1">{t('tsk.trace.snapshotRevision', { revision: trace.task_revision })}</p>
          <h3 className={heading}>{t('tsk.trace.dispatchConditionsHeading')}</h3>
          {trace.dispatchConditions
            ? <pre className={PRE}>{JSON.stringify(trace.dispatchConditions, null, 2)}</pre>
            : <Note>{t('tsk.trace.noDispatchConditions')}</Note>}
          {trace.settlement ? (
            <>
              <h3 className={heading}>{t('tsk.trace.settlementHeading')}</h3>
              <p>{trace.settlement.task_state ? taskStateLabels[trace.settlement.task_state as keyof typeof taskStateLabels] ?? trace.settlement.task_state : t('tsk.trace.noSettlementState')}</p>
              <Note><Time at={trace.settlement.at} /></Note>
              {trace.settlement.policy?.reason === 'owner_acceptance_requested' ? <Note>{t('tsk.trace.ownerAcceptancePolicy')}</Note> : null}
              <Note>{t({
                held: 'tsk.trace.delivery.held',
                pending: 'tsk.trace.delivery.pending',
                sent: 'tsk.trace.delivery.sent',
                given_up: 'tsk.trace.delivery.given_up',
                unknown: 'tsk.trace.delivery.unknown',
              }[trace.settlement.delivery])}</Note>
            </>
          ) : null}
          <Details id={`changes:${view.runId}`} title={t('tsk.trace.relatedChanges')} className="mt-3">
            {trace.changes.map((change, index) => <Note key={index} className="mb-1 pl-5"><Time at={change.at} suffix={` · ${change.action} · ${change.actor}`} /></Note>)}
          </Details>
        </div>
      ) : null}
    </SheetContent>
  );
}

// Shared data, real-time run streams, trace drawer state, and derived flags for both the
// standalone TaskPage and the embedded TaskThreadPane inside ProjectPage.
function useTaskWorkspace(
  id: string,
  requestedRun: string | null,
  setRequestedRun: (runId: string | null) => void,
) {
  const { data, isPending, error } = useQuery(taskQuery(id));
  const { data: projects } = useQuery(projectsQuery);
  const selected = data?.runs.some((run) => run.id === requestedRun) ? requestedRun : null;
  const [reportsOnly, setReportsOnly] = useState(false);
  const streams = useRunStreams(data?.runs, selected);
  const control = useTaskAct(id);
  const [traceView, setTraceView] = useState<TraceView | null>(null);
  const end = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setTraceView(null);
    setReportsOnly(false);
  }, [id]);

  const runIds = (data?.runs ?? []).map((run) => run.id).join(',');
  // A round that appears by itself shuts the drawer: left open, it would go on saying
  // "this round" of the one before.
  const trace = traceView?.runs === runIds ? traceView : null;
  const totalEvents = (data?.runs ?? []).reduce((total, run) => total + streams.events(run.id).length, 0);
  const long = (data?.runs.length ?? 0) > 1 || totalEvents > LONG_EVENTS;
  const failure = error?.message ?? streams.status;

  function select(runId: string | null): void {
    setTraceView(null);
    setRequestedRun(runId);
  }

  async function openTrace(): Promise<void> {
    const runId = selected ?? data?.runs.at(-1)?.id;
    if (!data || !runId) return;
    const asked: TraceView = { runId, round: data.runs.findIndex((run) => run.id === runId) + 1, runs: runIds, loading: true, failure: null, trace: null };
    setTraceView(asked);
    // The answer is for the drawer that asked. One shut since, or opened again for
    // another Run, is not that drawer: the answer is dropped.
    const answer = (result: Pick<TraceView, 'failure' | 'trace'>): void => setTraceView((view) => (view === asked ? { ...asked, loading: false, ...result } : view));
    try {
      answer({ failure: null, trace: await api<Trace>(`/api/runs/${encodeURIComponent(runId)}/trace`) });
    } catch (refused) {
      answer({ failure: messageOf(refused), trace: null });
    }
  }

  const projectId = data ? data.task.project_id ?? data.work.project_id ?? null : null;
  const project = projects?.find((each) => each.id === projectId);
  const runs = data?.runs ?? [];
  const shown = selected ? runs.filter((run) => run.id === selected) : runs;
  const current = shown.at(-1);
  const active = runs.some((run) => run.state !== 'ended');
  const over = data ? ['done', 'abandoned'].includes(data.task.state) : false;
  const isSystemTask = data ? Boolean(data.knowledge) || Boolean(data.review?.of) || data.task.project_id === null : false;
  const hideComposer = !data
    || data.task.state === 'abandoned'
    || data.task.state === 'waiting_person'
    || (over && isSystemTask);
  const hasSession = runs.some((run) => Boolean(run.session_ref));

  return {
    data,
    isPending,
    failure,
    projectId,
    project,
    selected,
    select,
    reportsOnly,
    setReportsOnly,
    streams,
    control,
    trace,
    setTraceView,
    openTrace,
    end,
    long,
    shown,
    current,
    active,
    over,
    hideComposer,
    hasSession,
  };
}

function TaskSiteBody({
  data,
  projectId,
  selected,
  shown,
  active,
  long,
  reportsOnly,
  setReportsOnly,
  streams,
  control,
  end,
  onSelect,
  onQuote,
  dockedProcessBar = false,
  className = 'flex flex-col gap-5 pt-4 pb-10 wide:pt-0',
}: {
  data: TaskPageData;
  projectId: string | null;
  selected: string | null;
  shown: readonly Run[];
  active: boolean;
  long: boolean;
  reportsOnly: boolean;
  setReportsOnly: (updater: (only: boolean) => boolean) => void;
  streams: RunStreams;
  control: TaskAct;
  end: RefObject<HTMLDivElement | null>;
  onSelect: (runId: string | null) => void;
  onQuote?: (quote: { source: string; sourceKey?: QuoteSourceKey; excerpt: string }) => void;
  dockedProcessBar?: boolean;
  className?: string;
}) {
  const { t } = useI18n();
  const { task, runs } = data;
  const inputs = data.inputs.filter((input) => !selected || !input.run_id || input.run_id === selected);
  const queuedInputs = inputs.filter((input) => input.state === 'queued');
  const historyInputs = inputs.filter((input) => input.state !== 'queued');
  const questions = data.approvals.filter((approval) => approval.state === 'open');

  const firstRun = runs[0];
  const firstSnapshot = firstRun ? streams.snapshot(firstRun.id) : undefined;
  const firstSummary = firstRun && firstSnapshot ? dispatchSummary(task, firstRun, firstSnapshot) : null;
  const isSameGoalAsFirst = (run: Run): boolean => {
    if (selected !== null || !firstRun || run.id === firstRun.id || !firstSummary) return false;
    const snap = streams.snapshot(run.id);
    if (!snap) return false;
    const summary = dispatchSummary(task, run, snap);
    return summary.goal === firstSummary.goal && summary.acceptance === firstSummary.acceptance;
  };

  const buildTimelineEntries = (targetRuns: readonly Run[], targetInputs: readonly TaskInput[]) => [
    ...targetRuns.map((run) => ({
      at: run.created_at,
      key: `run:${run.id}`,
      mark: <Send />,
      tone: 'text-running',
      node: <RunSite data={data} run={run} streams={streams} reportsOnly={reportsOnly} sameAsFirst={isSameGoalAsFirst(run)} />,
    })),
    ...targetRuns.filter((run) => run.state === 'ended').map((run) => ({
      at: run.ended_at ?? run.created_at,
      key: `report:${run.id}`,
      mark: run.exit_kind === 'completed' ? <Check /> : run.exit_kind === 'failed' || run.exit_kind === 'lost' || run.exit_kind === 'auth' ? <X /> : <Minus />,
      tone: run.exit_kind === 'completed' ? 'text-success' : run.exit_kind === 'failed' || run.exit_kind === 'lost' || run.exit_kind === 'auth' ? 'text-failed' : 'text-ended',
      node: <Report run={run} fallback={run.id === runs.at(-1)?.id ? task.reason : null} projectId={projectId ?? undefined} onQuote={onQuote} />,
    })),
    ...targetInputs.map((input) => ({
      at: input.created_at,
      key: `input:${input.id}`,
      mark: null,
      tone: '',
      node: <InputEntry input={input} runs={runs} projectId={projectId ?? undefined} />,
    })),
  ].sort((a, b) => a.at.localeCompare(b.at));

  const [viewTab, setViewTab] = useState<'process' | 'diff'>('process');
  const processTabRef = useRef<HTMLButtonElement>(null);
  const diffTabRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    setViewTab('process');
  }, [task.id]);

  // Fallback scroll-bottom observer for browsers lacking CSS `container-type: scroll-state`
  // (Firefox/Safari). Chrome/Edge 144+ handle visibility purely via `@container scroll-state`.
  useEffect(() => {
    if (!long || viewTab !== 'process') return undefined;
    if (typeof CSS !== 'undefined' && typeof CSS.supports === 'function' && CSS.supports('container-type', 'scroll-state')) {
      return undefined;
    }
    if (typeof IntersectionObserver !== 'function') return undefined;
    const sentinel = end.current;
    const scroller = sentinel?.closest<HTMLElement>('.task-scroller');
    if (!sentinel || !scroller) return undefined;
    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries[0];
        if (!entry) return;
        if (entry.isIntersecting) scroller.setAttribute('data-at-bottom', 'true');
        else scroller.removeAttribute('data-at-bottom');
      },
      { root: scroller, rootMargin: '0px 0px 120px 0px' },
    );
    observer.observe(sentinel);
    return () => {
      observer.disconnect();
      scroller.removeAttribute('data-at-bottom');
    };
  }, [long, viewTab, end, task.id]);

  // Every ended round renders inside a collapsible `<Details id="round:<run>">`.
  // Earlier ended rounds start collapsed and lazy-mounted; the latest (or explicitly
  // selected) ended round starts expanded (`defaultOpen={true}`) so it reads immediately
  // while remaining 1-click collapsible. Live active rounds stay directly on the timeline.
  const endedShownRuns = shown.filter((run) => run.state === 'ended');
  const activeShownRuns = shown.filter((run) => run.state !== 'ended');
  const endedRunIds = new Set(endedShownRuns.map((run) => run.id));
  const latestRunId = runs.at(-1)?.id ?? null;
  const looseHistoryInputs = historyInputs.filter((input) => !input.run_id || !endedRunIds.has(input.run_id));
  const entries = buildTimelineEntries(activeShownRuns, looseHistoryInputs);
  const shownEventsCount = shown.reduce((total, run) => total + streams.events(run.id).length, 0);

  const fallbackChanges = useMemo(
    () => shown.flatMap((run) => projectSite(streams.events(run.id), run.state === 'ended').changes),
    [shown, streams],
  );
  const checkpointCommits = useMemo<CheckpointCommit[]>(() => {
    const items: CheckpointCommit[] = [];
    const seen = new Set<string>();
    runs.forEach((run, index) => {
      for (const artifact of run.receipt?.artifacts ?? []) {
        if (artifact.kind === 'commit' && typeof artifact.ref === 'string' && artifact.ref.trim()) {
          const sha = artifact.ref.trim();
          if (!seen.has(sha)) {
            seen.add(sha);
            items.push({ commit: sha, label: t('tsk.common.roundN', { n: index + 1 }) });
          }
        }
      }
    });
    if (data.landable?.commit && !seen.has(data.landable.commit)) {
      items.push({ commit: data.landable.commit, label: t('tsk.siteBody.currentDeliverable') });
    }
    return items;
  }, [runs, data.landable?.commit, t]);

  const canShowDiffTab = runs.length > 0 || fallbackChanges.length > 0 || Boolean(task.source);

  return (
    <div className={className}>
      {data.dispatch_info?.failover_note ? (
        <Callout tone="plain" role="status" aria-label={t('tsk.siteBody.failoverAria')} className="py-2 text-xs text-muted-foreground">
          {data.dispatch_info.failover_note}
        </Callout>
      ) : null}
      {/* What waits for the owner stands before the record of how it got there.
          When acceptance is delegated to the Router/Lead, show the calm automation
          status ahead of manual override controls. */}
      {questions.map((approval) => <ApprovalCard key={approval.id} card={{ ...approval, task_title: task.title }} />)}
      {isTaskDelegatedReady(task) ? <AutomationNotice task={task} automation={data.automation} /> : null}
      {active && task.state !== 'needs_verification' ? null : (
        <TaskActions
          task={task}
          active={active}
          interrupt={false}
          question={questions.length > 0}
          blocked={data.review?.blocked ?? null}
          gate={data.review?.gate ?? task.review_gate ?? null}
          control={control}
        />
      )}
      {!isTaskDelegatedReady(task) ? <AutomationNotice task={task} automation={data.automation} /> : null}
      {data.landable ? <LandCard taskId={task.id} landable={data.landable} /> : null}
      {hasRelease(data.releases) ? <ReleaseCard releases={data.releases} /> : null}
      {data.releases.dropped?.length ? <DroppedCopies dropped={data.releases.dropped} /> : null}
      {(() => {
        const deliverables = data.deliverables ?? [];
        const deliverablesProjectId = task.project_id ?? deliverables[0]?.project_id ?? null;
        const autoHint = deliverablesProjectId !== null && hasReceiptDeliverableHint(runs);
        const fetched = data.releases.fetch;
        if (deliverables.length === 0 && !autoHint && !fetched?.failed && !fetched?.registered?.files.length) return null;
        return (
          <DeliverablesSection
            taskId={task.id}
            projectId={deliverablesProjectId}
            fetched={fetched}
            deliverables={deliverables}
            autoSync={autoHint}
          />
        );
      })()}
      {selected !== null ? (
        <div role="status" className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted px-3.5 py-2 text-sm">
          <span>{t('tsk.siteBody.viewingSingleRound', { round: runs.findIndex((run) => run.id === selected) + 1 })}</span>
          <Button size="sm" variant="ghost" onClick={() => onSelect(null)}>{t('tsk.siteBody.showAllRounds')}</Button>
        </div>
      ) : null}
      {canShowDiffTab || (!dockedProcessBar && long && viewTab === 'process') ? (
        <div className="flex flex-wrap items-center justify-between gap-2">
          {canShowDiffTab ? (
            <div
              role="tablist"
              aria-label={t('tsk.siteBody.viewSwitchAria')}
              className="inline-flex w-fit items-center gap-1 rounded-lg border border-border bg-muted/50 p-0.5 text-xs"
            >
              <button
                ref={processTabRef}
                id={`task-tab-process-${task.id}`}
                type="button"
                role="tab"
                aria-selected={viewTab === 'process'}
                aria-controls={`task-panel-process-${task.id}`}
                tabIndex={viewTab === 'process' ? 0 : -1}
                onClick={() => setViewTab('process')}
                onKeyDown={(event) => {
                  if (event.key === 'ArrowRight' || event.key === 'ArrowLeft' || event.key === 'End') {
                    event.preventDefault();
                    setViewTab('diff');
                    diffTabRef.current?.focus();
                  } else if (event.key === 'Home') {
                    event.preventDefault();
                    processTabRef.current?.focus();
                  }
                }}
                className={cn(
                  'rounded-md px-3 py-1 font-medium transition-colors',
                  viewTab === 'process'
                    ? 'bg-background text-foreground shadow-xs'
                    : 'text-muted-foreground hover:text-foreground',
                )}
              >
                {t('tsk.siteBody.tabProcess')}
              </button>
              <button
                ref={diffTabRef}
                id={`task-tab-diff-${task.id}`}
                type="button"
                role="tab"
                aria-selected={viewTab === 'diff'}
                aria-controls={`task-panel-diff-${task.id}`}
                tabIndex={viewTab === 'diff' ? 0 : -1}
                onClick={() => setViewTab('diff')}
                onKeyDown={(event) => {
                  if (event.key === 'ArrowLeft' || event.key === 'ArrowRight' || event.key === 'Home') {
                    event.preventDefault();
                    setViewTab('process');
                    processTabRef.current?.focus();
                  } else if (event.key === 'End') {
                    event.preventDefault();
                    diffTabRef.current?.focus();
                  }
                }}
                className={cn(
                  'inline-flex items-center gap-1 rounded-md px-3 py-1 font-medium transition-colors',
                  viewTab === 'diff'
                    ? 'bg-background text-foreground shadow-xs'
                    : 'text-muted-foreground hover:text-foreground',
                )}
              >
                <Code2 className="size-3.5" aria-hidden="true" />
                {t('tsk.siteBody.tabDiff')}
              </button>
            </div>
          ) : <span />}
          {!dockedProcessBar && long && viewTab === 'process' ? (
            <div className="flex flex-wrap items-center gap-2">
              <Note className="text-xs tabular-nums">{t('tsk.siteBody.processEventsCount', { count: shownEventsCount })}</Note>
              <Button
                size="sm"
                variant={reportsOnly ? 'primary' : 'ghost'}
                aria-pressed={reportsOnly}
                className={cn('h-7 px-2.5 text-xs', !reportsOnly && 'border border-border bg-raised/70')}
                onClick={() => setReportsOnly((only) => !only)}
              >
                {t('task.reportsOnly')}
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}
      {viewTab === 'diff' ? (
        <div id={`task-panel-diff-${task.id}`} role="tabpanel" aria-labelledby={`task-tab-diff-${task.id}`} className="min-w-0">
          <TaskDiffPanel
            taskId={task.id}
            taskState={task.state}
            selectedRunId={selected}
            fallbackChanges={fallbackChanges}
            checkpointCommits={checkpointCommits}
            onSubmitted={() => setViewTab('process')}
          />
        </div>
      ) : (
        <div id={`task-panel-process-${task.id}`} role={canShowDiffTab ? 'tabpanel' : undefined} aria-labelledby={canShowDiffTab ? `task-tab-process-${task.id}` : undefined} className="flex min-w-0 flex-col gap-5">
          {endedShownRuns.length > 0 ? (
            <div className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-2.5">
              {endedShownRuns.map((run) => {
                const roundNumber = runs.indexOf(run) + 1;
                const roundInputs = historyInputs.filter((input) => input.run_id === run.id);
                const roundEntries = buildTimelineEntries([run], roundInputs);
                const snippet = run.receipt?.summary ?? run.error?.reason ?? run.error?.message ?? '';
                const defaultExpanded = selected !== null || run.id === latestRunId;
                return (
                  <Details
                    key={run.id}
                    id={`round:${run.id}`}
                    defaultOpen={defaultExpanded}
                    className="min-w-0 max-w-full overflow-hidden rounded-xl border border-border bg-raised/60 px-3 py-1"
                    summaryClassName="min-h-9 gap-2 text-foreground"
                    title={(isOpen) => (
                      <span className="flex min-w-0 flex-1 items-center gap-x-2 overflow-hidden text-sm">
                        <span className="flex-none whitespace-nowrap font-medium">{t('tsk.common.roundN', { n: roundNumber })}</span>
                        <Badge tone={exitTone(run)} className="flex-none">{exitText(run)}</Badge>
                        {!isOpen && snippet ? <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">{snippet}</span> : null}
                        <Time at={run.ended_at ?? run.created_at} className="ml-auto flex-none whitespace-nowrap text-xs text-faint" />
                      </span>
                    )}
                  >
                    <div className="relative mt-2 mb-3 flex min-w-0 flex-col gap-5 before:absolute before:top-3 before:bottom-3 before:left-[11.5px] before:w-px before:bg-border">
                      {roundEntries.map((entry) => (
                        <div key={entry.key} className="relative min-w-0 pl-10">
                          {entry.mark ? <span aria-hidden="true" className={cn('absolute top-0 left-0 flex size-6 items-center justify-center rounded-full bg-raised shadow-card [&_svg]:size-3.5', entry.tone)}>{entry.mark}</span> : null}
                          {entry.node}
                        </div>
                      ))}
                    </div>
                  </Details>
                );
              })}
            </div>
          ) : null}
          {entries.length ? (
            // The site as a line of time: active live round & unassigned history entries.
            <div className="relative flex min-w-0 flex-col gap-6 before:absolute before:top-3 before:bottom-3 before:left-[11.5px] before:w-px before:bg-border">
              {entries.map((entry) => (
                <div key={entry.key} className="relative min-w-0 pl-10">
                  {entry.mark ? <span aria-hidden="true" className={cn('absolute top-0 left-0 flex size-6 items-center justify-center rounded-full bg-raised shadow-card [&_svg]:size-3.5', entry.tone)}>{entry.mark}</span> : null}
                  {entry.node}
                </div>
              ))}
            </div>
          ) : null}
          {queuedInputs.length > 0 ? (
            <section aria-label={t('tsk.siteBody.queuedForNextRound')} className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-2 rounded-xl border border-dashed border-border-strong bg-muted/40 p-3.5">
              <p className="text-xs font-medium text-muted-foreground">{t('tsk.siteBody.queuedForNextRound')}</p>
              <div className="flex min-w-0 flex-col gap-2">
                {queuedInputs.map((input) => (
                  <QueuedInputCard
                    key={input.id}
                    taskId={task.id}
                    input={input}
                    active={active}
                    control={control}
                  />
                ))}
              </div>
            </section>
          ) : null}
          <div ref={end} aria-hidden="true" />
          {runs.length ? null : (
            // Not run yet: no dispatch note says what it is for, so the Task says it itself.
            <section aria-label={t('tsk.siteBody.taskGoalAria')} className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-3">
              <div className="min-w-0 max-w-full overflow-hidden rounded-xl bg-muted px-4 py-3.5">
                <Markdown text={task.goal} projectId={projectId ?? undefined} />
                {task.acceptance ? <><p className="mt-3 mb-1 text-xs text-faint">{t('task.acceptance')}</p><Markdown text={task.acceptance} projectId={projectId ?? undefined} /></> : null}
              </div>
              <Note>{t('tsk.siteBody.noRunsYet')}</Note>
            </section>
          )}
          <RunFactsCard taskId={task.id} projectId={task.project_id ?? null} />
          <Details id={`feedback:${task.id}`} title={t('tsk.feedback.sectionLabel')} lazy>
            <TaskFeedbackPanel key={`${task.id}:${selected ?? ''}`} taskId={task.id} runs={runs} selectedRun={selected} />
          </Details>
          {long ? (
            <div className="pointer-events-none sticky bottom-3 z-10 -mt-2 flex justify-end">
              <Button
                size="sm"
                variant="ghost"
                className="task-jump-latest pointer-events-auto h-8 rounded-full border border-border-strong bg-raised/95 px-3 text-xs font-medium text-foreground shadow-card backdrop-blur-sm hover:bg-hover"
                onClick={() => end.current?.scrollIntoView({ block: 'end' })}
              >
                <ArrowDownToLine className="size-3.5" aria-hidden="true" />
                {t('task.jumpLatest')}
              </Button>
            </div>
          ) : null}
        </div>
      )}
    </div>
  );
}

export interface TaskThreadPaneProps {
  id: string;
  onClose: () => void;
  onBackToRail?: () => void;
  hideHeaderChrome?: boolean;
  focused?: boolean;
  onToggleFocus?: () => void;
  dimmed?: boolean;
}

// Embedded right-hand split-pane inside the Project Workspace: shares 100% of the live stream,
// approvals, actions, deliverables, timeline, follow-up composer, and trace drawer with TaskPage.
export function TaskThreadPane({
  id,
  onClose,
  onBackToRail,
  hideHeaderChrome = false,
  focused = false,
  onToggleFocus,
  dimmed = false,
}: TaskThreadPaneProps) {
  const live = useLive();
  const paneRef = useRef<HTMLElement>(null);
  const [requestedRun, setRequestedRun] = useState<string | null>(null);
  useEffect(() => {
    setRequestedRun(null);
  }, [id]);
  const pushLocalQuote = (quote: { source: string; sourceKey?: QuoteSourceKey; excerpt: string }) => {
    live.addTaskQuote(id, quote);
  };

  const {
    data,
    isPending,
    failure,
    projectId,
    project,
    selected,
    select,
    reportsOnly,
    setReportsOnly,
    streams,
    control,
    trace,
    setTraceView,
    openTrace,
    end,
    long,
    shown,
    current,
    active,
    over,
    hideComposer,
    hasSession,
  } = useTaskWorkspace(id, requestedRun, setRequestedRun);

  const { t } = useI18n();
  const currentLogin = data
    ? data.dispatch_info?.latest_login ?? (current?.login_name ? loginName(current.login_name) : (data.task.login_name ? loginName(data.task.login_name) : null))
    : null;
  const currentMachine = data
    ? data.dispatch_info?.latest_machine ?? current?.machine_id ?? current?.host ?? null
    : null;
  const assignment = data ? synthesizeTaskAssignment(data) : null;
  const shownEventsCount = shown.reduce((total, run) => total + streams.events(run.id).length, 0);

  return (
    <Sheet open={trace !== null} onOpenChange={(open) => { if (open) void openTrace(); else setTraceView(null); }}>
      <section ref={paneRef} data-pane="thread" aria-label={t('tsk.pane.title')} className="flex h-full min-h-0 flex-col bg-background">
        {hideHeaderChrome ? (
          <div className="flex flex-none flex-col gap-1 border-b border-border bg-muted/30 px-4 py-2">
            <div className="flex flex-wrap items-center gap-2">
              {data ? (
                <>
                  <StatusDot state={data.task.summary?.dot ?? data.task.state} />
                  <StateBadge state={data.task.state} className="flex-none" />
                  {projectId && data.task.lead_id && data.task.lead_name ? (
                    <Link
                      to={`/projects/${encodeURIComponent(projectId)}?lead=${encodeURIComponent(data.task.lead_id)}`}
                      className="max-w-28 flex-none truncate rounded-full border border-brand-border/80 bg-brand-soft/65 px-2 py-0.5 text-2xs font-medium text-brand-foreground no-underline hover:bg-brand-soft"
                      title={data.task.lead_name}
                    >
                      {data.task.lead_name}
                    </Link>
                  ) : null}
                  {hasSession && data.task.state !== 'abandoned' ? (
                    <Badge tone="plain" className="flex-none text-2xs">{t('project.resumable')}</Badge>
                  ) : null}
                </>
              ) : isPending ? (
                <Skeleton className="h-4 w-28" />
              ) : null}
              <div className="ml-auto flex flex-none items-center gap-1">
                {onToggleFocus ? (
                  <Button variant="ghost" size="sm" className="h-7 px-2 text-xs" onClick={onToggleFocus}>
                    {focused ? <Minimize2 className="size-3.5" aria-hidden="true" /> : <Maximize2 className="size-3.5" aria-hidden="true" />}
                    {focused ? t('task.restoreSplit') : t('task.focusThread')}
                  </Button>
                ) : null}
                <Button variant="ghost" size="sm" className="h-7 px-2 text-xs" asChild>
                  <Link to={`/task/${encodeURIComponent(id)}`} aria-label={t('tsk.pane.openFullPage')} title={t('tsk.pane.openFullPage')}>
                    <ExternalLink className="size-3.5" aria-hidden="true" />
                    {t('tsk.pane.fullPageShort')}
                  </Link>
                </Button>
              </div>
            </div>
            {assignment ? <TaskIdentityStrip assignment={assignment} showLiveLabel /> : null}
            {data ? (
              <p className="truncate text-xs text-muted-foreground" title={taskLine(data.task)}>
                {taskLine(data.task)}
                {data.task.lost?.waiting?.no_candidate ? (
                  <>
                    {' · '}
                    <Link to={data.task.project_id ? `/projects/${encodeURIComponent(data.task.project_id)}/settings` : '/accounts'}>{t('tsk.checkProjectLogins')}</Link>
                  </>
                ) : null}
              </p>
            ) : null}
          </div>
        ) : (
          <header className="flex-none border-b border-border px-4 py-2.5">
            <div className="flex items-center gap-2">
              {onBackToRail ? (
                <Button variant="ghost" size="sm" onClick={onBackToRail} className="-ml-1.5 flex-none">
                  {`← ${t('task.backToRail')}`}
                </Button>
              ) : null}
              {data ? (
                <>
                  <StatusDot state={data.task.summary?.dot ?? data.task.state} />
                  <h2 className="min-w-0 flex-1 truncate text-sm font-semibold" title={data.task.title}>
                    {data.task.title}
                  </h2>
                  <StateBadge state={data.task.state} className="flex-none" />
                  {projectId && data.task.lead_id && data.task.lead_name ? (
                    <Link
                      to={`/projects/${encodeURIComponent(projectId)}?lead=${encodeURIComponent(data.task.lead_id)}`}
                      className="max-w-28 flex-none truncate rounded-full border border-brand-border/80 bg-brand-soft/65 px-2 py-0.5 text-2xs font-medium text-brand-foreground no-underline hover:bg-brand-soft"
                      title={data.task.lead_name}
                    >
                      {data.task.lead_name}
                    </Link>
                  ) : null}
                  {hasSession && data.task.state !== 'abandoned' ? (
                    <Badge tone="plain" className="flex-none text-2xs">{t('project.resumable')}</Badge>
                  ) : null}
                </>
              ) : (
                <div className="min-w-0 flex-1">
                  {isPending ? <Skeleton className="h-4 w-36" /> : <span className="text-sm font-semibold text-muted-foreground">{t('tsk.pane.title')}</span>}
                </div>
              )}
              <div className="ml-auto flex flex-none items-center gap-1">
                {onToggleFocus ? (
                  <Button
                    variant="ghost"
                    size="sm"
                    className="h-7 px-2 text-xs"
                    aria-label={focused ? t('task.restoreSplit') : t('task.focusThread')}
                    title={focused ? t('task.restoreSplit') : t('task.focusThread')}
                    onClick={onToggleFocus}
                  >
                    {focused ? <Minimize2 className="size-3.5" aria-hidden="true" /> : <Maximize2 className="size-3.5" aria-hidden="true" />}
                    {focused ? t('task.restoreSplit') : t('task.focusThread')}
                  </Button>
                ) : null}
                <Button variant="ghost" size="icon-sm" asChild>
                  <Link to={`/task/${encodeURIComponent(id)}`} aria-label={t('tsk.pane.openFullPage')} title={t('tsk.pane.openFullPage')}>
                    <ExternalLink className="size-3.5" aria-hidden="true" />
                  </Link>
                </Button>
                <Button variant="ghost" size="icon-sm" aria-label={t('tsk.pane.closePane')} title={t('tsk.pane.closePane')} onClick={onClose}>
                  <X className="size-3.5" aria-hidden="true" />
                </Button>
              </div>
            </div>
            {assignment ? <TaskIdentityStrip assignment={assignment} showLiveLabel className="mt-1.5" /> : null}
            {data ? (
              <p className="mt-1 truncate text-xs text-muted-foreground" title={taskLine(data.task)}>
                {taskLine(data.task)}
                {data.task.lost?.waiting?.no_candidate ? (
                  <>
                    {' · '}
                    <Link to={data.task.project_id ? `/projects/${encodeURIComponent(data.task.project_id)}/settings` : '/accounts'}>{t('tsk.checkProjectLogins')}</Link>
                  </>
                ) : null}
              </p>
            ) : null}
            {data?.task.wake_at ? (
              <p className="mt-0.5 text-2xs text-muted-foreground">
                <Time at={data.task.wake_at} prefix={t('tsk.page.wakePrefix')} suffix={t('tsk.page.wakeSuffix')} />
              </p>
            ) : null}
          </header>
        )}
        {data && long ? (
          <div className="flex flex-none items-center justify-between gap-2 border-b border-border bg-muted/35 px-4 py-1.5 text-xs">
            <Button
              size="sm"
              variant={reportsOnly ? 'primary' : 'ghost'}
              aria-pressed={reportsOnly}
              className={cn('h-6 px-2.5 text-xs', !reportsOnly && 'border border-border bg-background/80')}
              onClick={() => setReportsOnly((only) => !only)}
            >
              {t('task.reportsOnly')}
            </Button>
            <Note className="text-xs tabular-nums">{t('tsk.siteBody.processEventsCount', { count: shownEventsCount })}</Note>
          </div>
        ) : null}
        <div className="task-scroller relative min-h-0 flex-1 overflow-y-auto px-4 pt-3 pb-6 wrap-anywhere">
          {failure ? <Problem role="alert" className="mb-3">{failure}</Problem> : null}
          {isPending ? <SkeletonPage /> : data ? (
            <>
              <div className="mb-4 border-b border-border pb-2">
                <TaskDetails
                  data={data}
                  run={current}
                  wide={false}
                  embedded
                  selected={selected}
                  snapshot={streams.snapshot(current?.id)}
                  sources={project?.sources ?? []}
                  editable={!over}
                  onSelect={select}
                />
              </div>
              <TaskSiteBody
                data={data}
                projectId={projectId}
                selected={selected}
                shown={shown}
                active={active}
                long={long}
                reportsOnly={reportsOnly}
                setReportsOnly={setReportsOnly}
                streams={streams}
                control={control}
                end={end}
                onSelect={select}
                onQuote={hideComposer ? undefined : pushLocalQuote}
                dockedProcessBar
                className="flex flex-col gap-5 pb-4"
              />
            </>
          ) : null}
        </div>
        {data && !hideComposer ? (
          <TaskComposer
            key={data.task.id}
            taskId={data.task.id}
            projectId={projectId}
            active={active}
            state={data.task.state}
            hasSession={hasSession}
            currentLogin={currentLogin}
            currentMachine={currentMachine}
            dimmed={dimmed}
            control={control}
            className="flex flex-none flex-col gap-1.5 border-t border-border bg-background px-4 py-2.5"
          />
        ) : null}
        {hideHeaderChrome && !hideComposer ? (
          <SelectionQuotePopover
            rootRef={paneRef}
            onQuote={(sel) => pushLocalQuote({ source: sel.source, ...(sel.sourceKey ? { sourceKey: sel.sourceKey } : {}), excerpt: sel.excerpt })}
          />
        ) : null}
        {trace ? <TraceDrawer view={trace} projectId={projectId ?? undefined} /> : null}
      </section>
    </Sheet>
  );
}

// A Task's site: each round's dispatch note and what the Worker did, its report, what
// the owner put in, and what can be done about it now.
export function TaskPage({ id }: { id: string }) {
  const { t } = useI18n();
  const [params, setParams] = useSearchParams();
  const wide = useWide();
  const navigate = useNavigate();
  const live = useLive();
  const pageRootRef = useRef<HTMLDivElement>(null);
  const pushPageQuote = (quote: { source: string; sourceKey?: QuoteSourceKey; excerpt: string }) => {
    live.addTaskQuote(id, quote);
  };

  const {
    data,
    isPending,
    failure,
    projectId,
    project,
    selected,
    select,
    reportsOnly,
    setReportsOnly,
    streams,
    control,
    trace,
    setTraceView,
    openTrace,
    end,
    long,
    shown,
    current,
    active,
    over,
    hideComposer,
    hasSession,
  } = useTaskWorkspace(id, params.get('run'), (runId) => {
    setParams((previous) => {
      const next = new URLSearchParams(previous);
      if (runId === null) next.delete('run');
      else next.set('run', runId);
      return next;
    }, { replace: true });
  });

  // A knowledge Task belongs to no project: it sits under the knowledge page.
  const home: Crumb = data?.knowledge ? { label: t('nav.knowledge'), to: '/knowledge' }
    : { label: project?.name ?? t('project.defaultTitle'), to: projectId ? `/projects/${encodeURIComponent(projectId)}/work` : '/projects' };
  const leadCrumb: Crumb[] = data && projectId && data.task.lead_id && data.task.lead_name
    ? [{ label: data.task.lead_name, to: `/projects/${encodeURIComponent(projectId)}?lead=${encodeURIComponent(data.task.lead_id)}` }]
    : [];
  const crumbs: Crumb[] = data
    ? [home, ...leadCrumb, ...(data.work.id === data.task.id ? [] : [{ label: data.work.title, to: `/work/${encodeURIComponent(data.work.id)}` }]), { label: data.task.title }]
    : [];

  function body() {
    if (!data) return null;
    const { task } = data;
    const currentLogin = data.dispatch_info?.latest_login
      ?? (current?.login_name ? loginName(current.login_name) : (task.login_name ? loginName(task.login_name) : null));
    const currentMachine = data.dispatch_info?.latest_machine ?? current?.machine_id ?? current?.host ?? null;
    const assignment = synthesizeTaskAssignment(data);
    return (
      <Sheet open={trace !== null} onOpenChange={(open) => { if (open) void openTrace(); else setTraceView(null); }}>
        <article className="grid grid-cols-[minmax(0,1fr)] gap-x-10 wide:grid-cols-[minmax(0,1fr)_288px] wide:grid-rows-[auto_minmax(0,1fr)]">
          <header className="col-start-1 pb-4">
            <PageTitle>{task.title}</PageTitle>
            <TaskStatus task={task} className="mt-2" />
            {assignment ? <TaskIdentityStrip assignment={assignment} showLiveLabel className="mt-2" /> : null}
            {task.wake_at ? <p className="mt-1 text-sm text-muted-foreground"><Time at={task.wake_at} prefix={t('tsk.page.wakePrefix')} suffix={t('tsk.page.wakeSuffix')} /></p> : null}
            <p className="mt-1 text-xs text-faint"><Time at={task.created_at} prefix={t('task.createdAt')} /></p>
          </header>
          <aside aria-label={t('task.details')} className="min-w-0 border-b border-border wide:col-start-2 wide:row-span-2 wide:row-start-1 wide:border-b-0 wide:pb-10">
            <TaskDetails
              data={data}
              run={current}
              wide={wide}
              selected={selected}
              snapshot={streams.snapshot(current?.id)}
              sources={project?.sources ?? []}
              editable={!over}
              onSelect={select}
            />
          </aside>
          <div className="min-w-0 wide:col-start-1">
            <TaskSiteBody
              data={data}
              projectId={projectId}
              selected={selected}
              shown={shown}
              active={active}
              long={long}
              reportsOnly={reportsOnly}
              setReportsOnly={setReportsOnly}
              streams={streams}
              control={control}
              end={end}
              onSelect={select}
              onQuote={hideComposer ? undefined : pushPageQuote}
            />
            {hideComposer ? null : (
              <TaskComposer
                key={task.id}
                taskId={task.id}
                projectId={projectId}
                active={active}
                state={task.state}
                hasSession={hasSession}
                currentLogin={currentLogin}
                currentMachine={currentMachine}
                control={control}
              />
            )}
          </div>
          {trace ? <TraceDrawer view={trace} projectId={projectId ?? undefined} /> : null}
        </article>
      </Sheet>
    );
  }

  return (
    <>
      <PageBar
        crumbs={crumbs}
        // A Task of no project (a knowledge gate) has no Router to talk to about it.
        actions={data && projectId !== null ? (
          <Button
            variant="ghost"
            onClick={() => {
              // In the conversation of the task's own project (or owning Domain Lead).
              const targetLeadId = data.task.lead_id ?? null;
              live.typeFor(projectId, t('tsk.chatPrefill', { title: data.task.title, id: data.task.id }), targetLeadId);
              const chatUrl = targetLeadId
                ? `/projects/${encodeURIComponent(projectId)}?lead=${encodeURIComponent(targetLeadId)}`
                : `/projects/${encodeURIComponent(projectId)}`;
              void navigate(chatUrl, { state: { compose: true } });
            }}
          >
            <MessageSquare />
            <span className="max-sm:sr-only">{t('task.talkInChat')}</span>
          </Button>
        ) : null}
      />
      <PageScroll follow className="task-scroller">
        <div ref={pageRootRef} className="mx-auto max-w-[1180px] px-4 pt-5 wrap-anywhere shell:px-6 shell:pt-6">
          {failure ? <Problem role="alert" className="mb-3">{failure}</Problem> : null}
          {isPending ? <SkeletonPage /> : body()}
        </div>
      </PageScroll>
      {hideComposer ? null : (
        <SelectionQuotePopover
          rootRef={pageRootRef}
          onQuote={(sel) => pushPageQuote({ source: sel.source, ...(sel.sourceKey ? { sourceKey: sel.sourceKey } : {}), excerpt: sel.excerpt })}
        />
      )}
    </>
  );
}
