// Landing an accepted Task's code on the main line, when its round opened a pull request: the
// merge is the executor's own act with the platform's own command, on a machine that holds the
// git sign-in. What the service adds is what no executor knows: which commit was reviewed, and
// that only that commit may go in. The platform's branch protection (required checks, required
// reviews) stays the platform's; a merge it refuses is reported as it is.
import type { Ctx } from './db.ts';
import { InputError } from './errors.ts';
import type { Ledger, RunRow, TaskRow } from './ledger.ts';
import { deliveryOf, roundSourceOf, sourceHeadOf } from './review.ts';
import { strictGitHubRepo } from '../shared/github-remote.ts';
import { notGrantedText } from '../shared/grants.ts';
import { canonicalPullRequestKey, comparePullRequestToRepo, isFullCommitSha, isMergedCommitRef, parsePullRequestUrl, type ParsedPullRequest } from '../shared/pull-request.ts';
import { bindingKey, taskSourceState, type SnapshotSource, type Source, type TaskSource } from '../shared/sources.ts';

// Basic PR/MR URL hygiene validated at merge time: http(s) URL with no whitespace or control
// characters (so it cannot inject CLI flags or newlines into the merge brief).
const PR_URL_HYGIENE = /^https?:\/\/[^\s\u0000-\u001f\u007f]+$/;
const COMMIT_ARG_HYGIENE = /^[^\s\u0000-\u001f\u007f]+$/;

function checkPrUrl(url: string): string {
  const trimmed = url.trim();
  if (!PR_URL_HYGIENE.test(trimmed)) {
    throw new InputError('PR 地址格式无效：只接受不含空白和控制字符的 http:// 或 https:// 网址');
  }
  return trimmed;
}

// What the ledger keeps of a merge round (task.landing_json), written when the Task is made and
// by nothing else: the Task it lands, the pull request, and the commit that was reviewed.
export interface Landing {
  of: string;
  pr: string;
  commit: string;
}

export function landingJson(landing: Landing): string {
  return JSON.stringify({ of: landing.of, pr: landing.pr, commit: landing.commit });
}

// The landing a Task was made for, or null when it was made for none (or the column cannot be
// read, which no write of this program produces).
export function parseLanding(json: string | null): Landing | null {
  if (json === null) return null;
  try {
    const value = JSON.parse(json) as Partial<Landing> | null;
    if (value === null || typeof value !== 'object') return null;
    const { of, pr, commit } = value;
    return typeof of === 'string' && typeof pr === 'string' && typeof commit === 'string' && of !== '' && pr !== '' && commit !== ''
      ? { of, pr, commit }
      : null;
  } catch {
    return null;
  }
}

// The merge round already made for this Task and commit, while it is still running or waiting to
// be accepted: asking again answers with it rather than a second round merging the same pull
// request; once it ended, merged or refused, a new one may be asked for. Recognised by what the
// ledger wrote into landing_json when it was made, which no edit can change.
export function landingOf<T extends { landing_json: string | null; state: string }>(tasks: readonly T[], parentId: string, commit: string): T | undefined {
  return tasks.find((task) => {
    if (task.state === 'abandoned' || task.state === 'done') return false;
    const landing = parseLanding(task.landing_json);
    return landing !== null && landing.of === parentId && landing.commit === commit;
  });
}


// The child Task that merges it: a writable report-delivering round.
export function landingTask(task: { id: string; title: string }, pr: string, commit: string) {
  const parsed = parsePullRequestUrl(pr);
  const gitlabEmptyDirHint = parsed?.platform === 'gitlab'
    ? `\n- 若当前为空任务目录且 glab 提示不在 Git 仓库内，改用：glab mr merge ${parsed.number} -R ${parsed.repoUrl} --sha ${commit}`
    : '';
  return {
    parentId: task.id,
    landing: { of: task.id, pr, commit } satisfies Landing,
    title: `合入：${task.title}`,
    goal: [
      `把任务 ${task.id} 审过的提交合进它的 PR 的基准分支。PR：${pr}`,
      `只合这个提交：${commit}。用机器上已登录的 gh 或 glab，并让平台核对提交号：`,
      `- GitHub：gh pr merge ${pr} --match-head-commit ${commit}`,
      `- GitLab：glab mr merge ${pr} --sha ${commit}${gitlabEmptyDirHint}`,
      '合并方式用仓库的默认设置。不要加 --admin 之类绕过分支保护的参数，不要强推，不要改 PR 上的提交。',
      '平台拒绝（要求的检查没过、要求的审阅没有、PR 的提交已经不是上面那个、有冲突）就停下，照原话报告，不要设法让它合进去。',
    ].join('\n'),
    acceptance: '合进去了：回执的 artifacts 里写 {"kind":"commit","ref":"<合入后基准分支上的提交号>"}，报告里写合并方式和基准分支。没合进去：报告里写平台的原话。',
  };
}

export interface PureRemoteLanding {
  landing: Landing;
  parsed: ParsedPullRequest;
  repoUrl: string | null;
}

export function parseTaskSourceJson(json: string | null | undefined): TaskSource | null {
  if (!json) return null;
  try {
    const parsed = JSON.parse(json) as Partial<TaskSource> | null;
    if (
      parsed
      && typeof parsed.source_id === 'string'
      && parsed.source_id.trim() !== ''
      && parsed.pinned
      && typeof parsed.pinned === 'object'
      && (parsed.pinned.kind === 'repo' || parsed.pinned.kind === 'folder')
    ) {
      return parsed as TaskSource;
    }
    return null;
  } catch {
    return null;
  }
}

// Single authoritative structural predicate for whether a Task is provably a pure-remote PR/MR
// landing that needs no local checkout or git worktree. Never guesses from natural language:
// requires immutable `landing_json`, a full GitHub PR or GitLab MR URL, a full commit SHA, and
// either no pinned source or a pinned repo whose canonical identity matches the PR/MR URL.
// Folder sources always remain on their pinned machine and local directory.
export function pureRemoteLandingOf(
  task: Pick<TaskRow, 'landing_json' | 'review_of_json'>,
  pin: TaskSource | null,
): PureRemoteLanding | null {
  if (task.review_of_json !== null) return null;
  const landing = parseLanding(task.landing_json);
  if (landing === null) return null;
  if (!isFullCommitSha(landing.commit)) return null;
  const parsed = parsePullRequestUrl(landing.pr);
  if (parsed === null) return null;
  if (pin === null) return { landing, parsed, repoUrl: null };
  if (pin.pinned.kind !== 'repo') return null;
  if (comparePullRequestToRepo(landing.pr, pin.pinned.url) !== 'match') return null;
  return { landing, parsed, repoUrl: pin.pinned.url };
}

// Validates that a landing child task's pinned project source has not been removed or modified
// and that its target PR/MR URL matches the pinned repository.
export function landingSourceRefusal(
  task: Pick<TaskRow, 'source_json'> & Partial<Pick<TaskRow, 'landing_json'>>,
  projectSources: Source[],
): string | undefined {
  const landing = parseLanding(task.landing_json ?? null);
  if (landing === null) return undefined;
  const pin = parseTaskSourceJson(task.source_json);
  if (pin === null) return undefined;
  const state = taskSourceState(projectSources, pin);
  if (state === 'removed') return '合入任务钉住的代码来源已从项目中移除，已拒绝执行合入';
  if (state === 'changed') return '合入任务钉住的代码来源已在项目配置中变更，已拒绝执行合入';
  if (pin.pinned.kind === 'repo' && comparePullRequestToRepo(landing.pr, pin.pinned.url) === 'mismatch') {
    return '合入目标 PR 所属仓库与任务绑定的项目仓库不一致，已拒绝执行合入';
  }
  return undefined;
}

// Re-checks that a Router-created landing child still holds the strict project ∩ lead `integrate`
// grant at dispatch, diagnostics, run creation, rehost, and launch time. Owner-created landings
// are never gated by it.
export function landingGrantRefusal(
  task: Pick<TaskRow, 'project_id' | 'lead_id' | 'landing_json' | 'created_by'>,
  canIntegrate: (projectId: string, leadId: string | null) => boolean,
): string | undefined {
  if (task.landing_json === null || task.created_by !== 'router') return undefined;
  if (task.project_id === null || !canIntegrate(task.project_id, task.lead_id ?? null)) {
    return notGrantedText('integrate');
  }
  return undefined;
}

// Determines whether a landing run may receive the host-managed GitHub token:
// - If the run fell back to a managed repo checkout (`snapshotSource?.kind === 'repo'`), require
//   strict github.com checkout without PR/repo mismatch so HTTPS fetch and credential pickup agree.
// - Otherwise (pure-remote empty-dir or folder landing), require strict https://github.com PR URL
//   matching either the pinned github.com repo or a github.com repo configured on the project,
//   preventing host token leaks to GitLab, plaintext http://, or unrelated repositories.
export function landingNeedsGitHubToken(
  task: Pick<TaskRow, 'landing_json' | 'source_json'>,
  projectSources: readonly Source[],
  snapshotSource?: SnapshotSource,
): boolean {
  const landing = parseLanding(task.landing_json);
  if (landing === null) return false;
  if (snapshotSource?.kind === 'repo') {
    return strictGitHubRepo(snapshotSource.url) !== null
      && comparePullRequestToRepo(landing.pr, snapshotSource.url) !== 'mismatch';
  }
  const parsed = parsePullRequestUrl(landing.pr);
  if (parsed?.platform !== 'github' || parsed.scheme !== 'https' || parsed.host !== 'github.com' || parsed.port !== '') {
    return false;
  }
  const pin = parseTaskSourceJson(task.source_json);
  if (pin?.pinned.kind === 'repo') {
    return strictGitHubRepo(pin.pinned.url) !== null
      && comparePullRequestToRepo(landing.pr, pin.pinned.url) === 'match';
  }
  return projectSources.some((source) =>
    source.kind === 'repo'
    && strictGitHubRepo(source.url) !== null
    && comparePullRequestToRepo(landing.pr, source.url) === 'match');
}

export type LandingSettlement =
  | { kind: 'integrate'; commit: string }
  | { kind: 'already_integrated' }
  | { kind: 'hold'; reason: string };

export function decideLandingSettlement(
  landing: Landing,
  deliveryCommit: string | undefined,
  receiptSummary: unknown,
  parentChanges: readonly { action: string; detail_json: string | null }[],
): LandingSettlement {
  const commit = typeof deliveryCommit === 'string' ? deliveryCommit.trim() : '';
  if (commit === '' || !isMergedCommitRef(commit)) {
    const summary = typeof receiptSummary === 'string' ? receiptSummary.trim() : '';
    return {
      kind: 'hold',
      reason: summary || (commit !== '' ? `回执提交号格式无效（${commit}），未能确认并入主线` : '未能并入主线'),
    };
  }
  if (alreadyIntegratedCommit(parentChanges, landing.commit, landing.pr)) {
    return { kind: 'already_integrated' };
  }
  return { kind: 'integrate', commit };
}

export interface LandableInfo {
  landable: boolean;
  pr: string | null;
  commit: string | null;
  already_integrated: boolean;
  active_landing_task_id: string | null;
  active_landing_task_state?: string | null;
  active_landing_task_title?: string | null;
  reason: string | null;
}

export interface CreateLandingResult {
  made: boolean;
  child: TaskRow;
  pr: string;
  commit: string;
}

type LandingReadLedger = Pick<
  Ledger,
  'getTask' | 'currentProduct' | 'getRun' | 'currentPass' | 'acceptedWithoutReview' | 'listTasks' | 'listChanges'
> & Partial<Pick<Ledger, 'listRuns' | 'projectSources'>>;

type LandingWriteLedger = LandingReadLedger & Pick<
  Ledger,
  'requireLandable' | 'transaction' | 'createTask' | 'queueTask'
>;

function parseReceiptJson(text: string | null): unknown {
  if (text === null) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

// Scan ended runs newest-first so multi-round fix commits never lose an earlier round's PR URL.
function latestPrOfRuns(ledger: LandingReadLedger, taskId: string, latestRun: RunRow): string | undefined {
  const latestPr = deliveryOf(parseReceiptJson(latestRun.receipt_json)).pr;
  if (latestPr !== undefined) return latestPr;
  const runs = ledger.listRuns?.(taskId) ?? [];
  for (let i = runs.length - 1; i >= 0; i -= 1) {
    const each = runs[i]!;
    if (each.id === latestRun.id || each.state !== 'ended') continue;
    const pr = deliveryOf(parseReceiptJson(each.receipt_json)).pr;
    if (pr !== undefined) return pr;
  }
  return undefined;
}

function commitOfRun(run: RunRow, bound?: string, reviewedCommit?: string): string | null {
  const delivery = deliveryOf(parseReceiptJson(run.receipt_json));
  const head = sourceHeadOf(run);
  const headCommit = head?.kind === 'repo'
    ? (head.remote_head ?? head.head ?? undefined)
    : head?.kind === 'folder'
      ? (head.head ?? undefined)
      : undefined;
  return bound ?? delivery.commit ?? reviewedCommit ?? headCommit ?? null;
}

function parentLandingSourceProblem(
  ledger: LandingReadLedger,
  task: Pick<TaskRow, 'project_id' | 'source_json'>,
  run: RunRow,
  pr: string,
): string | null {
  const parentPin = parseTaskSourceJson(task.source_json);
  const runSource = roundSourceOf(run);
  if (parentPin !== null) {
    if (task.project_id !== null && ledger.projectSources) {
      const state = taskSourceState(ledger.projectSources(task.project_id), parentPin);
      if (state === 'removed') return '父任务钉住的代码来源已从项目中移除，不能自动合入';
      if (state === 'changed') return '父任务钉住的代码来源已在项目配置中变更，请核实后再合入';
    }
    if (runSource !== null && runSource.binding_key !== bindingKey(parentPin.pinned)) {
      return '该轮次使用的代码来源与任务当前钉住的来源不一致，请核实后再合入';
    }
    if (parentPin.pinned.kind === 'repo' && comparePullRequestToRepo(pr, parentPin.pinned.url) === 'mismatch') {
      return 'PR 所属仓库与任务绑定的项目仓库不一致，已拒绝合入';
    }
    return null;
  }
  if (runSource?.kind === 'repo' && comparePullRequestToRepo(pr, runSource.url) === 'mismatch') {
    return 'PR 所属仓库与该轮次使用的仓库不一致，已拒绝合入';
  }
  return null;
}

export function alreadyIntegratedCommit(
  changes: readonly { action: string; detail_json: string | null }[],
  commit: string,
  pr: string,
): boolean {
  const normalizedCommit = commit.trim().toLowerCase();
  const normalizedPr = canonicalPullRequestKey(pr);
  return changes.some((change) => {
    if (change.action !== 'task.integrate') return false;
    if (!change.detail_json) return true;
    try {
      const detail = JSON.parse(change.detail_json) as { source_commit?: string | null; pr?: string | null };
      if (detail.source_commit) return detail.source_commit.trim().toLowerCase() === normalizedCommit;
      if (detail.pr) return canonicalPullRequestKey(detail.pr) === normalizedPr;
      return true;
    } catch {
      return true;
    }
  });
}

// Read-only assessment of whether an accepted Task can currently be integrated via a PR merge round.
export function landableOf(ledger: LandingReadLedger, taskOrId: string | TaskRow): LandableInfo {
  const task = typeof taskOrId === 'string' ? ledger.getTask(taskOrId) : taskOrId;
  if (task.state !== 'done') {
    return { landable: false, pr: null, commit: null, already_integrated: false, active_landing_task_id: null, reason: '任务尚未验收完成' };
  }
  const product = ledger.currentProduct(task.id);
  const run = product.runId === null ? undefined : ledger.getRun(product.runId);
  if (run === undefined) {
    return { landable: false, pr: null, commit: null, already_integrated: false, active_landing_task_id: null, reason: '任务没有跑过，没有可并的代码' };
  }
  const latestPr = latestPrOfRuns(ledger, task.id, run);
  if (latestPr === undefined) {
    return { landable: false, pr: null, commit: null, already_integrated: false, active_landing_task_id: null, reason: '这一轮没有 PR' };
  }
  if (!PR_URL_HYGIENE.test(latestPr)) {
    return { landable: false, pr: null, commit: null, already_integrated: false, active_landing_task_id: null, reason: 'PR 地址格式无效：只接受不含空白和控制字符的 http:// 或 https:// 网址' };
  }
  const pr = latestPr;
  const bound = ledger.currentPass(task.id)?.reviewed?.commit;
  const commit = commitOfRun(run, bound, product.reviewed?.commit);
  if (commit === null) {
    return { landable: false, pr, commit: null, already_integrated: false, active_landing_task_id: null, reason: '这一轮登记的产物里没有提交号' };
  }
  const sourceProblem = parentLandingSourceProblem(ledger, task, run, pr);
  if (sourceProblem !== null) {
    return { landable: false, pr, commit, already_integrated: false, active_landing_task_id: null, reason: sourceProblem };
  }
  const alreadyIntegrated = alreadyIntegratedCommit(ledger.listChanges({ taskId: task.id }), commit, pr);
  const activeLanding = task.project_id === null
    ? undefined
    : landingOf(ledger.listTasks({ projectId: task.project_id }), task.id, commit);
  const activeLandingTaskId = activeLanding?.id ?? null;
  const landable = !alreadyIntegrated && activeLandingTaskId === null;
  const reason = alreadyIntegrated ? '已经并入主线' : activeLandingTaskId !== null ? '已有进行中的合入任务' : null;
  return {
    landable,
    pr,
    commit,
    already_integrated: alreadyIntegrated,
    active_landing_task_id: activeLandingTaskId,
    ...(activeLanding
      ? {
          active_landing_task_state: activeLanding.state,
          active_landing_task_title: activeLanding.title,
        }
      : {}),
    reason,
  };
}

// Validate and resolve the PR URL and commit for creating a landing child Task.
export function resolveLandingTarget(
  ledger: LandingWriteLedger,
  taskId: string,
  options?: { pr?: string },
): { task: TaskRow; pr: string; commit: string } {
  ledger.requireLandable(taskId);
  const task = ledger.getTask(taskId);
  const product = ledger.currentProduct(taskId);
  const run = product.runId === null ? undefined : ledger.getRun(product.runId);
  if (run === undefined) throw new InputError('任务 ' + taskId + ' 没有跑过，没有可并的代码');
  const explicitPr = typeof options?.pr === 'string' && options.pr.trim() !== '' ? checkPrUrl(options.pr) : null;
  const foundPr = explicitPr ?? (() => {
    const raw = latestPrOfRuns(ledger, taskId, run);
    return raw === undefined ? null : checkPrUrl(raw);
  })();
  const pr = foundPr;
  if (pr === null) {
    throw new InputError('这一轮没有 PR：tycho 不把代码并进主机上的检出。让执行器把分支推上去、开一个 PR，再合那个 PR');
  }
  const bound = ledger.currentPass(taskId)?.reviewed?.commit;
  const commit = commitOfRun(run, bound, product.reviewed?.commit)?.trim() ?? null;
  if (commit === null || commit === '') throw new InputError('这一轮没有记录提交号：需要提交号以核对 --match-head-commit / --sha，不合 ' + pr);
  if (!COMMIT_ARG_HYGIENE.test(commit)) throw new InputError('这一轮记录的提交号格式无效（含空白或控制字符），已拒绝合入');
  const sourceProblem = parentLandingSourceProblem(ledger, task, run, pr);
  if (sourceProblem !== null) throw new InputError(sourceProblem);
  return { task, pr, commit };
}

// Shared creator for PR-landing child Tasks, used by both the Router's `integrate_task` tool and
// the Console's `POST /api/tasks/:id/integrate` endpoint.
export function createLandingTask(
  ledger: LandingWriteLedger,
  taskId: string,
  ctx: Ctx,
  options?: { beforeQueue?: (created: TaskRow) => void; pr?: string; expected?: { pr: string; commit: string } },
): CreateLandingResult {
  const { task, pr, commit } = resolveLandingTarget(ledger, taskId, options?.pr ? { pr: options.pr } : undefined);
  if (options?.expected && (pr !== options.expected.pr || commit !== options.expected.commit)) {
    throw new InputError('要合入的 PR 或提交已变化，请重新确认');
  }
  if (task.project_id === null) throw new InputError('无项目的任务不能并入主线');
  const projectId = task.project_id;
  if (alreadyIntegratedCommit(ledger.listChanges({ taskId }), commit, pr)) {
    throw new InputError(`任务 ${taskId} 的当前提交已经并入主线，不需要重复合入`);
  }
  return ledger.transaction(() => {
    const asked = landingOf(ledger.listTasks({ projectId }), taskId, commit);
    if (asked !== undefined) return { made: false, child: asked, pr, commit };
    const latest = ledger.getTask(taskId);
    const product = ledger.currentProduct(taskId);
    const latestRun = product.runId === null ? undefined : ledger.getRun(product.runId);
    if (latestRun !== undefined) {
      const problem = parentLandingSourceProblem(ledger, latest, latestRun, pr);
      if (problem !== null) throw new InputError(problem);
    }
    const parentPin = parseTaskSourceJson(latest.source_json);
    const created = ledger.createTask({
      projectId,
      sourceId: parentPin === null ? null : parentPin.source_id,
      ...landingTask(task, pr, commit),
    }, ctx);
    options?.beforeQueue?.(created);
    ledger.queueTask(created.id, ctx);
    return { made: true, child: ledger.getTask(created.id), pr, commit };
  });
}
