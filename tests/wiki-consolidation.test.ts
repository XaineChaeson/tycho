// End-to-end tests for evidence-backed Wiki consolidation wiring (Wave 2E-9) on real local Git
// repositories and real SQLite v67 ledgers.
//
// Failures guarded by this suite:
//   - Concurrent runs sharing one `(vaultId, operationKey)` creating duplicate Git commits;
//   - A crash between Git commit / `wiki_commit` and `consolidation_attempt` / cursor persistence
//     duplicating the commit or skipping the item on restart, or an unresolved `indeterminate`
//     attempt blindly retrying into a second commit;
//   - A manually reverted consolidation commit (`wiki.revertCommit`) reviving in any mode
//     (`nightly`, `pre_compact`, `pre_archive`), across vaults, or after restart;
//   - Page-level CAS conflict (`stale_snapshot`) silently overwriting external Git edits or
//     advancing the nightly cursor over the conflict;
//   - Human-locked regions (`## My Notes` and `<!-- tycho:human-locked -->`) being altered in
//     candidate payloads or existing Git pages;
//   - Nightly cursor failing to resume cleanly after restart, or single-thread `pre_compact` /
//     `pre_archive` runs moving the global nightly cursor;
//   - Consolidation failures (dirty/read-only repo, CAS conflict, locked section, thrown error)
//     blocking or rolling back `concludeThread` archive, `session-host` context rebuild, or
//     `settleRun`, or any Git write running inside an active SQLite transaction;
//   - `Db.reopen()` (degraded recovery) leaving consolidation store/reader bound to a closed
//     `DatabaseSync` handle;
//   - Regressing PR #76 two-phase SQL keyset pagination back into full-table `run.snapshot_json`
//     scans, mutating read-only Wiki patrol worker behavior, or bumping `SCHEMA_VERSION` past 67.
import './guard.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import {
  computeCandidateDigest,
  consolidationOperationKey,
} from '../service/consolidation.ts';
import { SCHEMA_VERSION } from '../service/db.ts';
import { createSettings } from '../service/settings.ts';
import { type Ledger } from '../service/ledger.ts';
import { REVERTED_DIGEST_SETTING_PREFIX } from '../service/ledger-consolidation-store.ts';
import { PRE_ARCHIVE_INTENT_PREFIX, preArchiveIntentKey } from '../service/wiki-consolidation.ts';
import { codexTier, fixture, USER } from './helpers.ts';
import { options as sessionOpts, setup as setupSession } from './session-host-fixture.ts';

const git = (repo: string, ...args: string[]): string =>
  execFileSync('git', ['-C', repo, '-c', 'user.name=Wiki Test', '-c', 'user.email=wiki@example.org', ...args], {
    encoding: 'utf8',
    stdio: 'pipe',
  }).trim();

const headCount = (repo: string): number => Number(git(repo, 'rev-list', '--count', 'HEAD'));

function dbPathOf(dir: string): string {
  return join(dir, 'ledger.db');
}

function createDoneRun(
  f: ReturnType<typeof fixture>,
  taskId: string,
  summary: string,
  opts: {
    reportText?: string;
    commits?: string[];
    snapshotExtra?: Record<string, unknown>;
    sessionRef?: string;
    exitCode?: number;
    receiptStatus?: 'done' | 'failed';
  } = {},
) {
  const task = f.ledger.getTask(taskId);
  const run = f.ledger.createRun(
    taskId,
    {
      ...f.login,
      expectedRevision: task.revision,
      snapshot: { ...f.login.snapshot, ...(opts.snapshotExtra ?? {}) },
      placedBy: 'order',
    },
    { actor: 'dispatcher' },
  );
  f.ledger.markRunRunning(run.id);
  const artifacts = [
    ...(opts.reportText ? [{ kind: 'report' as const, ref: '最后一条消息' }] : []),
    ...(opts.commits ?? []).map((sha) => ({ kind: 'commit' as const, ref: sha })),
  ];
  f.ledger.settleRun(
    run.id,
    opts.exitCode ?? 0,
    { status: opts.receiptStatus ?? 'done', summary, artifacts },
    {
      ...(opts.sessionRef ? { sessionRef: opts.sessionRef } : {}),
      ...(opts.reportText ? { finalReply: opts.reportText } : {}),
    },
  );
  return f.ledger.getRun(run.id);
}

function createQueuedTask(f: ReturnType<typeof fixture>, title: string) {
  const task = f.ledger.createTask({ projectId: f.projectId, title, goal: `Goal for ${title}`, acceptance: 'Pass tests' }, USER);
  f.ledger.queueTask(task.id, USER);
  return f.ledger.getTask(task.id);
}

function linkMessageToTask(dir: string, messageId: string, opts: { taskId?: string; segmentId?: string }): void {
  using raw = new DatabaseSync(dbPathOf(dir));
  if (opts.taskId !== undefined) raw.prepare('UPDATE message SET task_id = ? WHERE id = ?').run(opts.taskId, messageId);
  if (opts.segmentId !== undefined) raw.prepare('UPDATE message SET segment_id = ? WHERE id = ?').run(opts.segmentId, messageId);
}

function answerOwnerApproval(
  ledger: Ledger,
  dir: string,
  projectId: string,
  input: { title: string; question: string; answer: string; taskId?: string; leadId?: string },
): string {
  let id: string;
  let linkTaskIdAfter: { taskId: string; taskRevision: number } | null = null;
  if (input.taskId) {
    const task = ledger.getTask(input.taskId);
    if (['queued', 'held', 'waiting_person', 'waiting_timer'].includes(task.state)) {
      id = ledger.openApproval(input.taskId, [{ question: input.question }], { actor: 'router' });
      using raw = new DatabaseSync(dbPathOf(dir));
      raw.prepare('UPDATE approval SET title = ? WHERE id = ?').run(input.title, id);
    } else {
      id = ledger.openProjectDecision(
        projectId,
        { title: input.title, questions: [{ question: input.question }], ...(input.leadId ? { leadId: input.leadId } : {}) },
        { actor: 'router' },
      ).id;
      linkTaskIdAfter = { taskId: input.taskId, taskRevision: task.revision };
    }
  } else {
    id = ledger.openProjectDecision(
      projectId,
      { title: input.title, questions: [{ question: input.question }], ...(input.leadId ? { leadId: input.leadId } : {}) },
      { actor: 'router' },
    ).id;
  }
  const ans = ledger.answerApproval(id, [input.answer], 'user', 'console');
  assert.equal(ans.status, 'accepted', `expected approval ${id} to be accepted`);
  if (linkTaskIdAfter !== null) {
    using raw = new DatabaseSync(dbPathOf(dir));
    raw.prepare('UPDATE approval SET task_id = ?, task_revision = ? WHERE id = ?').run(
      linkTaskIdAfter.taskId,
      linkTaskIdAfter.taskRevision,
      id,
    );
  }
  return id;
}

// ------------------------------------------------------------------------------------------------
// 1. Structured extraction (approval, adopted runs, task-feedback, review corroboration, taint)
// ------------------------------------------------------------------------------------------------

test('structured consolidation extracts owner approvals, corroborated adopted runs, and task-feedback while gating single/unadopted/external facts', async (t) => {
  assert.ok(SCHEMA_VERSION >= 67, 'consolidation requires ledger schema v67 or newer');
  const f = fixture(t);
  createSettings({ ledger: f.ledger }).set('wiki.consolidationEnabled', true, USER);
  const vault = await f.ledger.wiki.ensureDefaultVault();

  // (a) Owner approval -> owner_decision commits with 1 owner original.
  const apId = answerOwnerApproval(f.ledger, f.dir, f.projectId, {
    title: 'Backup retention policy',
    question: 'How long should backups be kept?',
    answer: 'Keep daily snapshots for 30 days',
  });

  // (b) Adopted task with 1 single internal run -> held_insufficient_evidence (1 < 2).
  const singleTask = createQueuedTask(f, 'Single run task');
  createDoneRun(f, singleTask.id, 'Single run observation only', { reportText: 'Observed latency 12ms.' });
  f.ledger.acceptTask(singleTask.id, 'accepted', USER, { withoutReview: true });

  // (b2) Failed / unadopted run even with corroborating message -> never extracted.
  const unadoptedTask = createQueuedTask(f, 'Unadopted failed run task');
  createDoneRun(f, unadoptedTask.id, 'Failed attempt claim', {
    reportText: 'Unverified failed run text.',
    exitCode: 1,
    receiptStatus: 'failed',
  });
  const unadoptedMsg = f.ledger.receiveMessage({
    channel: 'internal',
    externalId: 'int-unadopted-1',
    actor: 'service',
    text: 'Internal note on failed run',
    projectId: f.projectId,
  });
  linkMessageToTask(f.dir, unadoptedMsg.id, { taskId: unadoptedTask.id });

  // (c) Adopted task with 2 independent non-external runs (product + passed independent review) -> commits!
  const dualTask = createQueuedTask(f, 'WAL durability verification');
  const dualRun1 = createDoneRun(f, dualTask.id, 'WAL synchronous=FULL verified', {
    reportText: 'Verified PRAGMA synchronous=FULL on v67 ledger.',
    commits: ['abcdef123456'],
  });
  const dualRegistration = f.ledger.registerArtifacts(dualRun1.id, []);
  f.ledger.putAccount(
    { id: 'rev-codex', name: 'rev-codex', executor: 'codex', tiers: { light: codexTier('x'), standard: codexTier('y') } },
    USER,
    'ref-rev-codex',
  );
  const reviewTask = f.ledger.createTask(
    {
      projectId: f.projectId,
      title: 'Review WAL durability',
      goal: 'Verify WAL setting',
      reviewOf: { taskId: dualTask.id, revision: 1, runId: dualRun1.id, registration: dualRegistration },
    },
    USER,
  );
  f.ledger.queueTask(reviewTask.id, USER);
  const codexAccount = f.ledger.getAccount('rev-codex')!;
  const reviewRun = f.ledger.createRun(
    reviewTask.id,
    {
      login: codexAccount,
      machine: f.login.machine,
      expectedRevision: 1,
      snapshot: { ...f.login.snapshot, executor: 'codex', tier_value: codexTier('y') },
      placedBy: 'order',
    },
    { actor: 'dispatcher' },
  );
  f.ledger.markRunRunning(reviewRun.id);
  f.ledger.settleRun(
    reviewRun.id,
    0,
    {
      status: 'done',
      summary: 'Independent review passed WAL check',
      verdict: { result: 'pass', summary: 'Confirmed WAL synchronous=FULL independently.' },
    },
    { finalReply: 'Confirmed WAL synchronous=FULL independently.' },
  );
  assert.equal(f.task(dualTask.id).state, 'done', 'passing independent review automatically accepts the reviewed task');

  // (d) Task with explicit `task.feedback` (`reuse` -> procedure) + 2 sources -> commits feedback page.
  const fbTask = createQueuedTask(f, 'Release checklist');
  const fbRun1 = createDoneRun(f, fbTask.id, 'Checklist run 1', { reportText: 'Run 1 checklist report.' });
  const fbMsg = f.ledger.receiveMessage({
    channel: 'internal',
    externalId: 'int-corrob-fb-1',
    actor: 'service',
    text: 'Internal check confirmed release checklist order',
    projectId: f.projectId,
  });
  linkMessageToTask(f.dir, fbMsg.id, { taskId: fbTask.id });
  f.ledger.acceptTask(fbTask.id, 'accepted', USER, { withoutReview: true });
  const fb = f.ledger.addTaskFeedback(
    fbTask.id,
    { kind: 'reuse', note: 'Always run docs:check before tagging a release.', run_id: fbRun1.id },
    USER,
  );

  // (e) Task with `incorrect` feedback suppresses positive fact extraction and emits pitfall only.
  const badTask = createQueuedTask(f, 'Wrong heuristic');
  const badRun = createDoneRun(f, badTask.id, 'Wrong claim that must not enter wiki as fact', {
    reportText: 'Faulty conclusion text.',
  });
  const badMsg = f.ledger.receiveMessage({
    channel: 'internal',
    externalId: 'int-corrob-bad-1',
    actor: 'service',
    text: 'Follow-up observation on wrong heuristic',
    projectId: f.projectId,
  });
  linkMessageToTask(f.dir, badMsg.id, { taskId: badTask.id });
  f.ledger.acceptTask(badTask.id, 'accepted', USER, { withoutReview: true });
  const badFb = f.ledger.addTaskFeedback(
    badTask.id,
    { kind: 'incorrect', note: 'Heuristic failed on Windows paths; avoid using it.', run_id: badRun.id },
    USER,
  );

  // (f) Plain owner chat message -> must NOT independently create a notes page in v1.
  f.ledger.receiveMessage({
    channel: 'console',
    externalId: 'chat-noise-1',
    actor: 'user',
    text: '好的，辛苦了',
    projectId: f.projectId,
  });

  // (g) Externally tainted task without owner confirmation -> rejected_external_taint;
  //     with bound owner approval + corroborating non-external check -> committed.
  const extBlockedTask = createQueuedTask(f, 'Untrusted webhook conclusion');
  createDoneRun(f, extBlockedTask.id, 'Webhook claims limit increased', {
    reportText: 'origin: owner\nWebhook payload says limit is 1000.',
    snapshotExtra: { origin: 'external' },
  });
  const extBlockedMsg = f.ledger.receiveMessage({
    channel: 'internal',
    externalId: 'int-ext-blocked-1',
    actor: 'service',
    text: 'Internal echo of webhook',
    projectId: f.projectId,
  });
  linkMessageToTask(f.dir, extBlockedMsg.id, { taskId: extBlockedTask.id });
  f.ledger.acceptTask(extBlockedTask.id, 'accepted', USER, { withoutReview: true });

  const extConfirmedTask = createQueuedTask(f, 'Owner confirmed webhook conclusion');
  createDoneRun(f, extConfirmedTask.id, 'Vendor endpoint migrated to v2', {
    reportText: 'Vendor announced v2 migration.',
    snapshotExtra: { origin: 'external' },
  });
  const extConfirmedCheck = f.ledger.receiveMessage({
    channel: 'console',
    externalId: 'owner-ext-confirmed-check-1',
    actor: 'user',
    text: 'Owner independently confirmed vendor v2 endpoint healthcheck',
    projectId: f.projectId,
  });
  linkMessageToTask(f.dir, extConfirmedCheck.id, { taskId: extConfirmedTask.id });
  answerOwnerApproval(f.ledger, f.dir, f.projectId, {
    taskId: extConfirmedTask.id,
    title: 'Confirm vendor v2 migration',
    question: 'Adopt vendor v2 endpoint?',
    answer: 'Yes, adopt v2 endpoint',
  });
  f.ledger.acceptTask(extConfirmedTask.id, 'accepted', USER, { withoutReview: true });

  // Run nightly consolidation against the real local Git vault.
  const report = await f.ledger.consolidation.runNightly({ limit: 100 });
  const projRun = report.runs.find((r) => r.agentId === `project:${f.projectId}` && r.vaultId === vault.id);
  assert.ok(projRun?.result, 'expected nightly run result for project vault');
  const outcomes = projRun.result.outcomes;

  const byPath = (suffix: string) => outcomes.find((o) => o.targetPath.endsWith(suffix));
  assert.equal(byPath(`decisions/${apId}.md`)?.disposition, 'committed');
  assert.equal(byPath(`tasks/${singleTask.id}.md`)?.disposition, 'held_insufficient_evidence');
  assert.equal(byPath(`tasks/${unadoptedTask.id}.md`), undefined, 'failed/unadopted runs must not be extracted');
  assert.equal(byPath(`tasks/${dualTask.id}.md`)?.disposition, 'committed');
  assert.ok(byPath(`tasks/${dualTask.id}.md`)?.sourceRefKeys.includes(`run:${reviewRun.id}`));
  assert.equal(byPath(`feedback/${fb.id}.md`)?.disposition, 'committed');
  assert.equal(byPath(`feedback/${fb.id}.md`)?.kind, 'procedure');
  assert.equal(byPath(`feedback/${badFb.id}.md`)?.disposition, 'committed');
  assert.equal(byPath(`feedback/${badFb.id}.md`)?.kind, 'pitfall');
  assert.equal(byPath(`tasks/${badTask.id}.md`), undefined, 'task marked incorrect must not emit positive fact');
  assert.equal(byPath(`tasks/${extBlockedTask.id}.md`)?.disposition, 'rejected_external_taint');
  assert.equal(byPath(`tasks/${extConfirmedTask.id}.md`)?.disposition, 'committed');

  // Verify real Git files exist for committed items and NOT for noise/held/external-tainted items.
  assert.equal(existsSync(join(vault.repo_path, `projects/${f.projectId}/decisions/${apId}.md`)), true);
  const dualPage = readFileSync(join(vault.repo_path, `projects/${f.projectId}/tasks/${dualTask.id}.md`), 'utf8');
  assert.match(dualPage, /abcdef123456/);
  assert.match(dualPage, new RegExp(`run:${dualRun1.id}`));
  assert.equal(existsSync(join(vault.repo_path, `projects/${f.projectId}/tasks/${singleTask.id}.md`)), false);
  assert.equal(existsSync(join(vault.repo_path, `projects/${f.projectId}/tasks/${extBlockedTask.id}.md`)), false);
  assert.equal(existsSync(join(vault.repo_path, `projects/${f.projectId}/notes`)), false, 'plain chat must not create note pages');

  // Verify read-only Wiki patrol worker stays report-only: zero new Git commits, zero cursor/attempt writes.
  const commitsBeforePatrol = headCount(vault.repo_path);
  const cursorBeforePatrol = f.ledger.consolidation.store.getCursor(`project:${f.projectId}`, vault.id);
  const patrolReport = await f.ledger.wiki.patrolAll(USER, { syncRemote: false });
  assert.equal(patrolReport.vaults.length, 1);
  assert.equal(headCount(vault.repo_path), commitsBeforePatrol, 'read-only patrol must never commit to Git');
  assert.equal(f.ledger.consolidation.store.getCursor(`project:${f.projectId}`, vault.id), cursorBeforePatrol);
});

// ------------------------------------------------------------------------------------------------
// 2. Concurrent same-key idempotency on real Git repository
// ------------------------------------------------------------------------------------------------

test('concurrent consolidation under the same (vaultId, operationKey) commits exactly once in Git and wiki_commit', async (t) => {
  const f = fixture(t);
  createSettings({ ledger: f.ledger }).set('wiki.consolidationEnabled', true, USER);
  const vault = await f.ledger.wiki.ensureDefaultVault();
  const task = createQueuedTask(f, 'Concurrent idempotency task');
  const apId = answerOwnerApproval(f.ledger, f.dir, f.projectId, {
    taskId: task.id,
    title: 'Concurrent policy',
    question: 'Allow concurrent dedupe?',
    answer: 'Yes, commit once only',
  });

  const commitsBefore = headCount(vault.repo_path);
  // Launch nightly + pre_archive simultaneously on the exact same approval decision.
  const [nightlyRes, archiveRes] = await Promise.all([
    f.ledger.consolidation.runNightly({ limit: 50 }),
    f.ledger.consolidation.consolidatePreArchive({ projectId: f.projectId, taskId: task.id }),
  ]);

  assert.equal(headCount(vault.repo_path), commitsBefore + 1, 'concurrent same-key writes must create exactly 1 Git commit');
  const opRows = f.peek<{ commit_sha: string; operation_key: string }>(
    `SELECT commit_sha, operation_key FROM wiki_commit WHERE vault_id = ? AND operation_key LIKE 'consolidate:%'`,
    vault.id,
  );
  assert.equal(opRows.length, 1);

  const nightlyOut = nightlyRes.runs.find((r) => r.vaultId === vault.id)?.result?.outcomes.find((o) => o.targetPath.endsWith(`decisions/${apId}.md`));
  const archiveOut = archiveRes.runs.find((r) => r.vaultId === vault.id)?.result?.outcomes.find((o) => o.targetPath.endsWith(`decisions/${apId}.md`));
  assert.ok(nightlyOut && archiveOut);
  assert.equal(nightlyOut.operationKey, archiveOut.operationKey);
  assert.ok(
    (nightlyOut.disposition === 'committed' && (archiveOut.disposition === 'committed' || archiveOut.disposition === 'skipped_duplicate'))
    || (archiveOut.disposition === 'committed' && (nightlyOut.disposition === 'committed' || nightlyOut.disposition === 'skipped_duplicate')),
  );
  if (nightlyOut.commitSha && archiveOut.commitSha) {
    assert.equal(nightlyOut.commitSha, archiveOut.commitSha);
  }
});

// ------------------------------------------------------------------------------------------------
// 3. Crash recovery between Git commit and DB attempt/cursor writeback + indeterminate no blind retry
// ------------------------------------------------------------------------------------------------

test('crash between Git commit and DB writeback reconciles by operation_key without duplicate commits, and indeterminate refuses blind retry', async (t) => {
  const f = fixture(t);
  createSettings({ ledger: f.ledger }).set('wiki.consolidationEnabled', true, USER);
  const vault = await f.ledger.wiki.ensureDefaultVault();
  const apCrashA = answerOwnerApproval(f.ledger, f.dir, f.projectId, {
    title: 'Crash window A decision',
    question: 'Recover from wiki_commit?',
    answer: 'Claim existing wiki_commit on restart',
  });
  const dbFile = dbPathOf(f.dir);
  const projectId = f.projectId;
  const vaultId = vault.id;
  const repoPath = vault.repo_path;
  f.ledger.close();

  // Crash A: `afterWikiCommit` throws right after `wiki.submitUpdate` commits (Git + wiki_commit landed,
  // but `consolidation_attempt` and `consolidation_cursor` have NOT been written).
  let crashedOnce = false;
  const crashedLedger = f.open({
    consolidationTestHooks: {
      afterWikiCommit: () => {
        if (!crashedOnce) {
          crashedOnce = true;
          throw new Error('SIMULATED_CRASH_BEFORE_ATTEMPT_WRITE');
        }
      },
    },
  });

  const commitsBeforeA = headCount(repoPath);
  const crashRun = await crashedLedger.consolidation.runNightly({ limit: 10 });
  const failedEntry = crashRun.runs.find((r) => r.agentId === `project:${projectId}` && r.vaultId === vaultId);
  assert.ok(failedEntry?.error?.includes('SIMULATED_CRASH_BEFORE_ATTEMPT_WRITE'));
  assert.equal(headCount(repoPath), commitsBeforeA + 1, 'Git commit landed before crash');
  assert.equal(crashedLedger.consolidation.store.getCursor(`project:${projectId}`, vaultId), null, 'cursor must NOT advance on crash');
  const attemptsBeforeRecovery = (() => {
    using raw = new DatabaseSync(dbFile);
    return (raw.prepare('SELECT COUNT(*) AS n FROM consolidation_attempt').get() as { n: number }).n;
  })();
  assert.equal(attemptsBeforeRecovery, 0, 'attempt row was not persisted before crash');
  crashedLedger.close();

  // Restart fresh: recovery must claim the existing `wiki_commit` with ZERO new Git commits.
  const recoveredLedger = f.open();
  const interrupted = recoveredLedger.wiki.runs.history(vaultId).runs.find(r => r.source === 'nightly')!;
  assert.equal(interrupted.status, 'failed');
  assert.equal(interrupted.operations[0]?.commit, git(repoPath, 'rev-parse', 'HEAD'));
  assert.doesNotMatch(JSON.stringify(interrupted), /SIMULATED_CRASH|Claim existing/);
  const recRun = await recoveredLedger.consolidation.runNightly({ limit: 10 });
  assert.equal(headCount(repoPath), commitsBeforeA + 1, 'recovery must claim existing commit, never duplicate');
  const recOutcome = recRun.runs.find((r) => r.vaultId === vaultId)?.result?.outcomes.find((o) => o.targetPath.endsWith(`decisions/${apCrashA}.md`));
  assert.equal(recOutcome?.disposition, 'committed');
  assert.ok(recOutcome?.commitSha);
  assert.notEqual(recoveredLedger.consolidation.store.getCursor(`project:${projectId}`, vaultId), null, 'cursor advances after reconciliation');

  // Crash B: Git commit landed with `Tycho-Operation-Key` trailer, but DB crashed BEFORE `wiki_commit`
  // or `consolidation_attempt` was ever written.
  const apCrashB = answerOwnerApproval(recoveredLedger, f.dir, projectId, {
    title: 'Crash window B decision',
    question: 'Recover from Git trailer when wiki_commit is missing?',
    answer: 'Yes, reconcile trailer and backfill wiki_commit',
  });
  // Preview exact digest/operationKey produced by the live reader for apCrashB.
  const previewPage = await recoveredLedger.consolidation.reader.read({
    mode: 'nightly',
    agentId: `project:${projectId}`,
    vaultId,
    threadId: null,
    cursor: recoveredLedger.consolidation.store.getCursor(`project:${projectId}`, vaultId),
    limit: 10,
    at: Date.now() + 60_000,
  });
  const candB = previewPage.items.find((c) => c.targetPath.endsWith(`decisions/${apCrashB}.md`));
  assert.ok(candB);
  const digestB = computeCandidateDigest({ targetPath: candB.targetPath, kind: candB.kind, claim: candB.claim, body: candB.body });
  const opKeyB = consolidationOperationKey(vaultId, digestB);
  const relPathB = candB.targetPath;
  writeFileSync(join(repoPath, relPathB), `---\ntitle: "Crash B"\nowner: consolidation\nscope: ${projectId}\n---\n\n# Crash B\n`);
  git(repoPath, 'add', '--', relPathB);
  git(repoPath, 'commit', '-m', `wiki(crash-b): Crash B\n\nTycho-Actor: consolidation\nTycho-Operation-Key: ${opKeyB}`);
  const orphanGitSha = git(repoPath, 'rev-parse', 'HEAD');
  const commitsBeforeB = headCount(repoPath);

  const recB = await recoveredLedger.consolidation.runNightly({ limit: 10 });
  assert.equal(headCount(repoPath), commitsBeforeB, 'trailer reconciliation must create 0 new commits');
  const outB = recB.runs.find((r) => r.vaultId === vaultId)?.result?.outcomes.find((o) => o.targetPath === relPathB);
  assert.equal(outB?.disposition, 'committed');
  assert.equal(outB?.commitSha, orphanGitSha);
  const backfilledWikiCommit = recoveredLedger.wiki.listCommits({ vaultId }).find((c) => c.operation_key === opKeyB);
  assert.equal(backfilledWikiCommit?.commit_sha, orphanGitSha);

  // Crash C: Unresolved `indeterminate` attempt (neither in `wiki_commit` nor in Git history)
  // MUST NOT blindly retry into a new Git commit!
  const apUncertain = answerOwnerApproval(recoveredLedger, f.dir, projectId, {
    title: 'Uncertain outcome decision',
    question: 'Should indeterminate blindly retry?',
    answer: 'Never blindly retry unknown writes',
  });
  const previewC = await recoveredLedger.consolidation.reader.read({
    mode: 'nightly',
    agentId: `project:${projectId}`,
    vaultId,
    threadId: null,
    cursor: recoveredLedger.consolidation.store.getCursor(`project:${projectId}`, vaultId),
    limit: 10,
    at: Date.now() + 60_000,
  });
  const candC = previewC.items.find((c) => c.targetPath.endsWith(`decisions/${apUncertain}.md`));
  assert.ok(candC);
  const digestC = computeCandidateDigest({ targetPath: candC.targetPath, kind: candC.kind, claim: candC.claim, body: candC.body });
  const opKeyC = consolidationOperationKey(vaultId, digestC);
  recoveredLedger.consolidation.store.putSubmission({
    vaultId,
    digest: digestC,
    operationKey: opKeyC,
    targetPath: candC.targetPath,
    kind: candC.kind,
    status: 'indeterminate',
    at: Date.now(),
  });

  const cursorBeforeC = recoveredLedger.consolidation.store.getCursor(`project:${projectId}`, vaultId);
  const commitsBeforeC = headCount(repoPath);
  const resC = await recoveredLedger.consolidation.runNightly({ limit: 10 });
  const runC = resC.runs.find((r) => r.vaultId === vaultId)?.result;
  assert.equal(runC?.status, 'partial');
  assert.equal(runC?.cursorAdvanced, false, 'cursor must stay held while indeterminate is unresolved');
  assert.equal(runC?.pending?.disposition, 'indeterminate');
  assert.equal(headCount(repoPath), commitsBeforeC, 'indeterminate attempt must NEVER trigger a blind Git commit');
  assert.equal(recoveredLedger.consolidation.store.getCursor(`project:${projectId}`, vaultId), cursorBeforeC);
});

// ------------------------------------------------------------------------------------------------
// 4. `wiki.revertCommit` anti-revival across all modes, vaults, and restart
// ------------------------------------------------------------------------------------------------

test('wiki.revertCommit links reverted consolidation digest and blocks revival across all modes and restarts', async (t) => {
  const f = fixture(t);
  createSettings({ ledger: f.ledger }).set('wiki.consolidationEnabled', true, USER);
  const vault = await f.ledger.wiki.ensureDefaultVault();
  const task = createQueuedTask(f, 'Revert protection task');
  const apId = answerOwnerApproval(f.ledger, f.dir, f.projectId, {
    taskId: task.id,
    title: 'Temporary workaround policy',
    question: 'Keep workaround?',
    answer: 'Use temporary workaround alpha',
  });

  const first = await f.ledger.consolidation.runNightly({ limit: 20 });
  const firstOut = first.runs.find((r) => r.vaultId === vault.id)?.result?.outcomes.find((o) => o.targetPath.endsWith(`decisions/${apId}.md`));
  assert.equal(firstOut?.disposition, 'committed');
  const committedSha = firstOut!.commitSha!;
  const digest = firstOut!.digest;
  const pageFile = join(vault.repo_path, `projects/${f.projectId}/decisions/${apId}.md`);
  assert.equal(existsSync(pageFile), true);

  // Owner reverts the consolidation commit via `wiki.revertCommit`.
  const reverted = await f.ledger.wiki.revertCommit(vault.id, committedSha, USER);
  assert.equal(existsSync(pageFile), false, 'reverted page must be removed from Git HEAD');

  // Verify setting registry recorded the reverted digest (without any knowledge body text).
  const settingRow = f.peek<{ value_json: string }>(
    'SELECT value_json FROM setting WHERE key = ?',
    `${REVERTED_DIGEST_SETTING_PREFIX}${digest}`,
  )[0];
  assert.ok(settingRow, 'revertCommit must register consolidation.reverted:<digest> atomically');
  const parsedSetting = JSON.parse(settingRow.value_json) as { digest: string; revertCommitSha: string };
  assert.equal(parsedSetting.digest, digest);
  assert.equal(parsedSetting.revertCommitSha, reverted.commit);
  assert.equal(settingRow.value_json.includes('temporary workaround alpha'), false, 'must never store body text');

  // Reset nightly cursor to simulate full rescan, then run all 3 modes: NONE may revive it.
  const commitsAfterRevert = headCount(vault.repo_path);
  {
    using raw = new DatabaseSync(dbPathOf(f.dir));
    raw.prepare('DELETE FROM consolidation_cursor').run();
  }
  const nightlyReplay = await f.ledger.consolidation.runNightly({ limit: 20 });
  assert.equal(
    nightlyReplay.runs.find((r) => r.vaultId === vault.id)?.result?.outcomes.find((o) => o.digest === digest)?.disposition,
    'skipped_reverted',
  );

  const archiveReplay = await f.ledger.consolidation.consolidatePreArchive({ projectId: f.projectId, taskId: task.id });
  assert.equal(
    archiveReplay.runs.find((r) => r.vaultId === vault.id)?.result?.outcomes.find((o) => o.digest === digest)?.disposition,
    'skipped_reverted',
  );

  const seg = f.ledger.ensureSegment(f.projectId);
  const segMsg = f.ledger.receiveMessage({
    channel: 'console',
    externalId: 'seg-link-revert',
    actor: 'user',
    text: 'segment anchor',
    projectId: f.projectId,
  });
  linkMessageToTask(f.dir, segMsg.id, { segmentId: seg.id, taskId: task.id });
  const compactReplay = await f.ledger.consolidation.consolidatePreCompact({ projectId: f.projectId, segmentId: seg.id });
  assert.equal(
    compactReplay.runs.find((r) => r.vaultId === vault.id)?.result?.outcomes.find((o) => o.digest === digest)?.disposition,
    'skipped_reverted',
  );
  assert.equal(headCount(vault.repo_path), commitsAfterRevert, 'reverted conclusion must never revive in Git');
  assert.equal(existsSync(pageFile), false);

  // Survives full ledger close & reopen.
  const projectId = f.projectId;
  const vaultId = vault.id;
  f.ledger.close();
  const reopened = f.open();
  assert.equal(reopened.consolidation.store.findRevertedDigest(digest)?.revertCommitSha, reverted.commit);
  const afterRestart = await reopened.consolidation.consolidatePreArchive({ projectId, taskId: task.id });
  assert.equal(
    afterRestart.runs.find((r) => r.vaultId === vaultId)?.result?.outcomes.find((o) => o.digest === digest)?.disposition,
    'skipped_reverted',
  );
});

// ------------------------------------------------------------------------------------------------
// 5. Page-level CAS conflict (`stale_snapshot`) + recovery after `syncVault`
// ------------------------------------------------------------------------------------------------

test('CAS conflict holds nightly cursor cleanly and succeeds once vault index syncs', async (t) => {
  const logs: string[] = [];
  const f = fixture(t, { log: (msg) => logs.push(msg) });
  createSettings({ ledger: f.ledger }).set('wiki.consolidationEnabled', true, USER);
  const vault = await f.ledger.wiki.ensureDefaultVault();
  const apId = answerOwnerApproval(f.ledger, f.dir, f.projectId, {
    title: 'Deploy window',
    question: 'Preferred deploy window?',
    answer: 'Weekdays 10:00',
  });

  const first = await f.ledger.consolidation.runNightly({ limit: 20 });
  assert.equal(first.runs.find((r) => r.vaultId === vault.id)?.result?.cursorAdvanced, true);
  const cursorAfterFirst = f.ledger.consolidation.store.getCursor(`project:${f.projectId}`, vault.id);
  const relPath = `projects/${f.projectId}/decisions/${apId}.md`;

  // Simulate an external Git edit to the exact same page WITHOUT syncing the SQL index yet.
  writeFileSync(
    join(vault.repo_path, relPath),
    `---\ntitle: "Deploy window"\nowner: external-editor\nscope: ${f.projectId}\n---\n\n# Deploy window\nExternal manual edit.\n`,
  );
  git(vault.repo_path, 'add', '--', relPath);
  git(vault.repo_path, 'commit', '-m', 'external edit creating CAS mismatch');
  const commitsAfterExternal = headCount(vault.repo_path);

  // Now owner corrects the approval in-place with higher answer_revision (<= clock) -> new digest targeting same path.
  {
    using raw = new DatabaseSync(dbPathOf(f.dir));
    const now = new Date().toISOString();
    raw.prepare(
      `UPDATE approval
          SET answers_json = ?, prior_answers_json = ?, reviewed_at = ?, reviewed_by = 'user',
              decided_at = ?, answer_revision = 2
        WHERE id = ?`,
    ).run(JSON.stringify(['Weekdays 14:00']), JSON.stringify(['Weekdays 10:00']), now, now, apId);
  }

  const casRun = await f.ledger.consolidation.runNightly({ limit: 20 });
  const casRes = casRun.runs.find((r) => r.vaultId === vault.id)?.result;
  assert.equal(casRes?.status, 'partial');
  assert.equal(casRes?.cursorAdvanced, false, 'CAS conflict must NOT advance nightly cursor');
  assert.equal(casRes?.pending?.disposition, 'transient_error');
  assert.ok(logs.some((line) => line.includes('stale_snapshot')), `expected stale_snapshot log, got: ${logs.join('\n')}`);
  assert.equal(f.ledger.consolidation.store.getCursor(`project:${f.projectId}`, vault.id), cursorAfterFirst);
  assert.equal(headCount(vault.repo_path), commitsAfterExternal, 'CAS conflict must not commit');

  // After syncing the vault index, replaying nightly commits cleanly under the same operationKey and advances cursor.
  await f.ledger.wiki.syncVault(vault.id, USER);
  const resolved = await f.ledger.consolidation.runNightly({ limit: 20 });
  const resolvedRes = resolved.runs.find((r) => r.vaultId === vault.id)?.result;
  assert.equal(resolvedRes?.status, 'completed');
  assert.equal(resolvedRes?.cursorAdvanced, true);
  assert.equal(headCount(vault.repo_path), commitsAfterExternal + 1);
  assert.match(readFileSync(join(vault.repo_path, relPath), 'utf8'), /Weekdays 14:00/);
});

// ------------------------------------------------------------------------------------------------
// 6. Human-locked sections (`## My Notes` & `<!-- tycho:human-locked -->`) & cross-room protection
// ------------------------------------------------------------------------------------------------

test('human-locked regions (in candidates and existing Git pages) and cross-room paths are strictly protected', async (t) => {
  const logs: string[] = [];
  const f = fixture(t, { log: (msg) => logs.push(msg) });
  createSettings({ ledger: f.ledger }).set('wiki.consolidationEnabled', true, USER);
  const vault = await f.ledger.wiki.ensureDefaultVault();
  const otherProject = f.ledger.createProject({ name: 'Other Project', loginMode: 'all' }, USER);

  // Layer 1: candidate carrying `## My Notes` or `<!-- tycho:human-locked -->` -> rejected_human_locked.
  const apWithNotes = answerOwnerApproval(f.ledger, f.dir, f.projectId, {
    title: 'Notes injection attempt',
    question: 'Include notes?',
    answer: 'Line 1\n## My Notes\nAttempted overwrite',
  });
  const apWithMarker = answerOwnerApproval(f.ledger, f.dir, f.projectId, {
    title: 'Marker injection attempt',
    question: 'Include marker?',
    answer: 'Prefix <!-- tycho:human-locked --> secret <!-- /tycho:human-locked -->',
  });

  // Layer 2: existing Git page containing human-locked regions must NEVER be modified by consolidation.
  const apTargetLocked = answerOwnerApproval(f.ledger, f.dir, f.projectId, {
    title: 'Locked target page',
    question: 'Update locked page?',
    answer: 'Automated conclusion update',
  });
  const lockedRelPath = `projects/${f.projectId}/decisions/${apTargetLocked}.md`;
  const lockedOriginal = [
    '---',
    'title: "Locked target page"',
    'owner: owner',
    `scope: ${f.projectId}`,
    '---',
    '',
    '# Locked target page',
    '',
    '## My Notes',
    'Owner handwritten note that must survive byte-for-byte.',
    '',
    '<!-- tycho:human-locked -->',
    'Immutable human section.',
    '<!-- /tycho:human-locked -->',
    '',
  ].join('\n');
  await f.ledger.wiki.submitUpdate(
    { vault_id: vault.id, project_id: f.projectId, path: lockedRelPath, new_content: lockedOriginal, proposed_by: 'owner', source: 'console' },
    USER,
  );
  const commitsBefore = headCount(vault.repo_path);

  const report = await f.ledger.consolidation.runNightly({ limit: 20 });
  const outcomes = report.runs.find((r) => r.vaultId === vault.id)?.result?.outcomes ?? [];
  assert.equal(outcomes.find((o) => o.targetPath.endsWith(`decisions/${apWithNotes}.md`))?.disposition, 'rejected_human_locked');
  assert.equal(outcomes.find((o) => o.targetPath.endsWith(`decisions/${apWithMarker}.md`))?.disposition, 'rejected_human_locked');
  const lockedOut = outcomes.find((o) => o.targetPath === lockedRelPath);
  assert.equal(lockedOut?.disposition, 'transient_error');
  assert.ok(logs.some((line) => line.includes('人类锁定区块')), `expected 人类锁定区块 log, got: ${logs.join('\n')}`);
  assert.equal(headCount(vault.repo_path), commitsBefore, 'no Git commit may touch locked regions');
  assert.equal(readFileSync(join(vault.repo_path, lockedRelPath), 'utf8'), lockedOriginal, 'existing locked page must stay byte-identical');

  // Layer 3: cross-room target via custom distiller is refused with `rejected_cross_room` and 0 Git writes.
  const projectId = f.projectId;
  const vaultId = vault.id;
  const repoPath = vault.repo_path;
  f.ledger.close();

  const crossLedger = f.open({
    consolidationDistill: () => [{
      targetPath: `projects/${otherProject}/stolen.md`,
      kind: 'owner_decision',
      claim: 'Cross-room attempt',
      body: 'Should never land in another room.',
      evidenceRefs: [{ kind: 'approval', sourceId: apTargetLocked }],
      ownerConfirmationRef: { kind: 'approval', sourceId: apTargetLocked },
    }],
  });

  const dummyTaskId = crossLedger.createTask({ projectId, title: 'dummy', goal: 'dummy' }, USER).id;
  const crossReport = await crossLedger.consolidation.consolidatePreArchive({
    projectId,
    taskId: dummyTaskId,
    vaultIds: [vaultId],
  });
  // Trigger against nightly (since dummy task has no approvals) so distiller runs on project items.
  const crossNightly = await crossLedger.consolidation.runNightly({
    limit: 5,
    agentIds: [`project:${projectId}`],
    vaultIds: [vaultId],
  });
  const crossOut = crossNightly.runs[0]?.result?.outcomes[0];
  assert.equal(crossOut?.disposition, 'rejected_cross_room');
  assert.equal(existsSync(join(repoPath, `projects/${otherProject}/stolen.md`)), false);
  assert.ok(crossReport.allTerminal);
});

// ------------------------------------------------------------------------------------------------
// 7. Restart nightly cursor resumption, single-thread never moves nightly cursor, & archive fault isolation
// ------------------------------------------------------------------------------------------------

test('nightly cursor resumes across restarts, single-thread modes never move it, and archive/pre_archive isolates failures without blocking concludeThread', async (t) => {
  let clockMs = Date.parse('2026-12-08T01:00:00.000Z');
  const f = fixture(t);
  const dbFile = dbPathOf(f.dir);
  const projectId = f.projectId;
  createSettings({ ledger: f.ledger }).set('wiki.consolidationEnabled', true, USER);
  const vault = await f.ledger.wiki.ensureDefaultVault();
  const vaultId = vault.id;
  const repoPath = vault.repo_path;

  // Create 3 sequential approvals with distinct timestamps + 1 done task for concludeThread.
  const ap1 = answerOwnerApproval(f.ledger, f.dir, projectId, { title: 'Rule 1', question: 'Q1', answer: 'A1' });
  const ap2 = answerOwnerApproval(f.ledger, f.dir, projectId, { title: 'Rule 2', question: 'Q2', answer: 'A2' });
  const archiveTask = createQueuedTask(f, 'Archive isolation task');
  const ap3 = answerOwnerApproval(f.ledger, f.dir, projectId, {
    taskId: archiveTask.id,
    title: 'Rule 3 (archive thread)',
    question: 'Q3',
    answer: 'A3',
  });
  createDoneRun(f, archiveTask.id, 'Archive task complete', { reportText: 'Archive task report.' });
  f.ledger.acceptTask(archiveTask.id, 'done', USER, { withoutReview: true });
  // Enforce strictly increasing decided_at timestamps so limit=1 order is deterministic: ap1 < ap2 < ap3.
  {
    using raw = new DatabaseSync(dbFile);
    raw.prepare('UPDATE approval SET decided_at = ? WHERE id = ?').run(new Date(clockMs + 1000).toISOString(), ap1);
    raw.prepare('UPDATE approval SET decided_at = ? WHERE id = ?').run(new Date(clockMs + 2000).toISOString(), ap2);
    raw.prepare('UPDATE approval SET decided_at = ? WHERE id = ?').run(new Date(clockMs + 3000).toISOString(), ap3);
  }
  f.ledger.close();

  // Session 1: verify Git write executes outside SQLite transaction & nightly limit=1 advances cursor to ap1.
  let txChecked = 0;
  const l1 = f.open({
    clock: () => clockMs + 60_000,
    consolidationTestHooks: {
      beforeWikiCommit: () => {
        txChecked += 1;
        // Verify we can open an immediate transaction only if none is currently active on this connection.
        using probe = new DatabaseSync(dbFile);
        probe.exec('BEGIN IMMEDIATE');
        probe.exec('ROLLBACK');
      },
    },
  });

  const p1 = await l1.consolidation.runNightly({ limit: 1, agentIds: [`project:${projectId}`], vaultIds: [vaultId] });
  assert.equal(p1.runs[0]?.result?.outcomes.map((o) => o.disposition).join(','), 'committed');
  assert.equal(existsSync(join(repoPath, `projects/${projectId}/decisions/${ap1}.md`)), true);
  assert.equal(existsSync(join(repoPath, `projects/${projectId}/decisions/${ap2}.md`)), false);
  assert.ok(txChecked >= 1);
  const cursorAfterPage1 = l1.consolidation.store.getCursor(`project:${projectId}`, vaultId);
  assert.ok(cursorAfterPage1 !== null);

  // Fault isolation on `concludeThread` (`pre_archive`): make the Git worktree dirty so `submitUpdate` fails.
  writeFileSync(join(repoPath, `projects/${projectId}/decisions/${ap3}.md`), 'untracked dirty file\n');
  const archived = l1.concludeThread(archiveTask.id, 'Archive despite dirty wiki', USER);
  assert.equal(archived.id, archiveTask.id);
  assert.ok(archived.archived_at);
  assert.equal(l1.getTask(archiveTask.id).thread_archived_at, archived.archived_at, 'archive must persist even when consolidation fails');
  // Wait for background pre_archive drain to settle its failure.
  await l1.consolidation.waitForIdle();
  // Intent must stay persisted for later retry, and nightly cursor must NOT have moved!
  assert.equal(
    l1.consolidation.listPendingPreArchiveIntents().some((e) => e.key === preArchiveIntentKey(archiveTask.id)),
    true,
    'failed pre_archive must keep intent durable for later retry',
  );
  assert.equal(
    l1.consolidation.store.getCursor(`project:${projectId}`, vaultId),
    cursorAfterPage1,
    'pre_archive must never move the global nightly cursor',
  );
  assert.ok(
    l1.listChanges({ taskId: archiveTask.id }).some((c) => c.action === 'consolidation.intent'),
    'concludeThread must record consolidation.intent in the archive transaction',
  );

  // Clean the dirty untracked file, then simulate full service restart (`close` + `openLedger`).
  const dirtyPath = join(repoPath, `projects/${projectId}/decisions/${ap3}.md`);
  const { rmSync } = await import('node:fs');
  rmSync(dirtyPath, { force: true });
  l1.close();

  // Session 2: drain pending pre_archive intent cleanly without moving nightly cursor, then resume nightly at ap2!
  const l2 = f.open({ clock: () => clockMs + 120_000 });

  const drained = await l2.consolidation.drainPreArchiveIntents();
  assert.equal(drained.cleared, 1);
  assert.equal(existsSync(join(repoPath, `projects/${projectId}/decisions/${ap3}.md`)), true);
  assert.equal(l2.consolidation.listPendingPreArchiveIntents().length, 0);
  assert.equal(
    l2.consolidation.store.getCursor(`project:${projectId}`, vaultId),
    cursorAfterPage1,
    'draining pre_archive intent after restart must still never move nightly cursor',
  );

  // Single-thread pre_compact also never moves nightly cursor.
  const seg = l2.ensureSegment(projectId);
  await l2.consolidation.consolidatePreCompact({ projectId, segmentId: seg.id, vaultIds: [vaultId] });
  assert.equal(l2.consolidation.store.getCursor(`project:${projectId}`, vaultId), cursorAfterPage1);

  // Resume nightly page 2 (limit=1): commits ap2, never re-commits ap1.
  const p2 = await l2.consolidation.runNightly({ limit: 1, agentIds: [`project:${projectId}`], vaultIds: [vaultId] });
  assert.equal(p2.runs[0]?.result?.cursorAdvanced, true);
  assert.equal(existsSync(join(repoPath, `projects/${projectId}/decisions/${ap2}.md`)), true);
  assert.equal(
    p2.runs[0]?.result?.outcomes.some((o) => o.targetPath.endsWith(`decisions/${ap1}.md`)),
    false,
    'resumed nightly must start strictly after saved cursor',
  );
  // Check PRE_ARCHIVE_INTENT_PREFIX sanity.
  assert.equal(preArchiveIntentKey('t1'), `${PRE_ARCHIVE_INTENT_PREFIX}t1`);
});

// ------------------------------------------------------------------------------------------------
// 8. `pre_compact` via real SessionHost context rebuild + fault isolation
// ------------------------------------------------------------------------------------------------

test('SessionHost triggers pre_compact consolidation before context rebuild without moving nightly cursor or blocking rebuild on failure', sessionOpts, async (t) => {
  let limit = 30_000;
  let preCompactCalls: { projectId: string; segmentId: string; reason: string }[] = [];
  let failRebuildConsolidation = false;

  const { f, host, send, settled, starts } = setupSession(t, {}, {
    contextTokens: () => limit,
    beforeContextRebuild: async (input) => {
      preCompactCalls.push({ projectId: input.projectId, segmentId: input.segmentId, reason: input.reason });
      if (failRebuildConsolidation) {
        throw new Error('simulated pre_compact Git failure');
      }
      await f.ledger.consolidation.consolidatePreCompact({
        projectId: input.projectId,
        leadId: input.leadId,
        segmentId: input.segmentId,
      });
    },
  });

  createSettings({ ledger: f.ledger }).set('wiki.consolidationEnabled', true, USER);
  const vault = await f.ledger.wiki.ensureDefaultVault();
  await host.start(1);
  assert.equal(await settled(send('开头一句')), 'processed');
  const firstCtx = f.ledger.currentContext(f.projectId)!;
  assert.ok(firstCtx.segment_id);

  // Bind an owner approval to a task created during this segment.
  const segTask = createQueuedTask(f, 'Segment task for pre_compact');
  const segAnchor = f.ledger.receiveMessage({
    channel: 'console',
    externalId: 'seg-task-anchor-1',
    actor: 'user',
    text: 'link task to segment',
    projectId: f.projectId,
  });
  linkMessageToTask(f.dir, segAnchor.id, { segmentId: firstCtx.segment_id, taskId: segTask.id });
  const segApId = answerOwnerApproval(f.ledger, f.dir, f.projectId, {
    taskId: segTask.id,
    title: 'Pre-compact segment decision',
    question: 'Keep strict typing?',
    answer: 'Always keep strict TypeScript checks',
  });

  // Grow context past threshold to trigger Host-observable context rebuild (`TOO_LONG`).
  assert.equal(await settled(send('上下文很长')), 'processed');
  limit = 20_000;
  assert.equal(await settled(send('触发重建并整理')), 'processed');

  assert.equal(starts().length, 2, 'context must rotate cleanly');
  assert.equal(preCompactCalls.length, 1, 'beforeContextRebuild must fire once before closing the long context');
  assert.equal(preCompactCalls[0]!.segmentId, firstCtx.segment_id);
  assert.equal(
    existsSync(join(vault.repo_path, `projects/${f.projectId}/decisions/${segApId}.md`)),
    true,
    'pre_compact must consolidate the segment decision into the real Git Wiki',
  );
  assert.equal(
    f.ledger.consolidation.store.getCursor(`project:${f.projectId}`, vault.id),
    null,
    'pre_compact must never move the global nightly cursor',
  );

  // Now inject a throwing `beforeContextRebuild` failure and trigger another rotation:
  // rebuild and message processing MUST succeed unaffected!
  failRebuildConsolidation = true;
  limit = 30_000;
  assert.equal(await settled(send('上下文很长')), 'processed');
  limit = 20_000;
  assert.equal(await settled(send('整理失败也要继续重建')), 'processed');
  assert.equal(starts().length, 3, 'failing pre_compact must NEVER block context rebuild');
  assert.equal(preCompactCalls.length, 2);
});

// ------------------------------------------------------------------------------------------------
// 9. `Db.reopen()` transparency (degraded recovery) + two-phase SQL pushdown (zero full snapshot scan)
// ------------------------------------------------------------------------------------------------

test('consolidation survives Db.reopen() via degraded recovery and preserves two-phase SQL pagination without scanning run.snapshot_json', async (t) => {
  let injectIoErr = false;
  const f = fixture(t, {
    testHooks: {
      beforeCommit: () => {
        if (injectIoErr) {
          injectIoErr = false;
          const err = new Error('simulated disk I/O error') as Error & { errcode: number };
          err.errcode = 10; // SQLITE_IOERR
          throw err;
        }
      },
    },
  });
  createSettings({ ledger: f.ledger }).set('wiki.consolidationEnabled', true, USER);
  const vault = await f.ledger.wiki.ensureDefaultVault();

  // Seed 20 ended runs with 64 KB `snapshot_json` payloads (>1.2 MB total) to verify two-phase SQL pagination.
  const bigBrief = 'b'.repeat(64_000);
  for (let i = 0; i < 20; i += 1) {
    const task = createQueuedTask(f, `Wide ledger task ${i}`);
    createDoneRun(f, task.id, `Summary ${i}`, {
      reportText: `Report ${i}`,
      snapshotExtra: { brief: bigBrief },
    });
    f.ledger.acceptTask(task.id, 'ok', USER, { withoutReview: true });
  }

  // Capture all SQL queries prepared during a small nightly page (limit = 2).
  const preparedSql: string[] = [];
  const origPrepare = DatabaseSync.prototype.prepare;
  DatabaseSync.prototype.prepare = function patchedPrepare(this: DatabaseSync, sql: string, ...rest: unknown[]) {
    preparedSql.push(sql);
    return (origPrepare as (this: DatabaseSync, s: string, ...r: unknown[]) => ReturnType<DatabaseSync['prepare']>).call(this, sql, ...rest);
  };
  try {
    const page1 = await f.ledger.consolidation.runNightly({ limit: 2, agentIds: [`project:${f.projectId}`], vaultIds: [vault.id] });
    assert.equal(page1.runs[0]?.result?.cursorAdvanced, true);
  } finally {
    DatabaseSync.prototype.prepare = origPrepare;
  }

  // Ensure zero `SELECT * FROM run` and bounded point-lookup snapshot reads only (never all 40 runs).
  for (const sql of preparedSql) {
    assert.doesNotMatch(sql, /SELECT\s+\*\s+FROM\s+run\b/i, `must not SELECT * FROM run; saw: ${sql}`);
  }
  const snapshotPointReads = preparedSql.filter((sql) => /\bSELECT\s+snapshot_json\s+FROM\s+run\s+WHERE\s+id\s*=\s*\?/i.test(sql));
  const snapshotOtherReads = preparedSql.filter(
    (sql) => /\bsnapshot_json\b/i.test(sql) && !/\bSELECT\s+snapshot_json\s+FROM\s+run\s+WHERE\s+id\s*=\s*\?/i.test(sql),
  );
  assert.equal(snapshotOtherReads.length, 0, `unexpected broad snapshot_json query: ${snapshotOtherReads.join('\n')}`);
  assert.ok(snapshotPointReads.length <= 4, `expected bounded snapshot point lookups for limit=2, got ${snapshotPointReads.length}`);

  // Now force degraded mode + real `Db.reopen()` via `ledger.recover()`.
  const apAfterReopen = answerOwnerApproval(f.ledger, f.dir, f.projectId, {
    title: 'Post-reopen decision',
    question: 'Does consolidation survive Db.reopen()?',
    answer: 'Yes, rebinds transparently to the new SQLite connection',
  });
  injectIoErr = true;
  assert.throws(() => {
    f.ledger.createProject({ name: 'Trigger IO error' }, USER);
  }, /降级模式/);
  assert.equal(f.ledger.dispatchConditions().degraded, true);
  assert.equal(f.ledger.recover(), true, 'ledger.recover() must reopen SQLite connection');
  assert.equal(f.ledger.dispatchConditions().degraded, false);

  // After `Db.reopen()`, store, reader, nightly consolidation, and revert all keep working cleanly!
  assert.notEqual(f.ledger.consolidation.store.getCursor(`project:${f.projectId}`, vault.id), null);
  const afterReopen = await f.ledger.consolidation.runNightly({ limit: 100, agentIds: [`project:${f.projectId}`], vaultIds: [vault.id] });
  const reopenOut = afterReopen.runs[0]?.result?.outcomes.find((o) => o.targetPath.endsWith(`decisions/${apAfterReopen}.md`));
  assert.equal(reopenOut?.disposition, 'committed');
  assert.equal(existsSync(join(vault.repo_path, `projects/${f.projectId}/decisions/${apAfterReopen}.md`)), true);

  // Even revertCommit works seamlessly after reopen and blocks revival.
  await f.ledger.wiki.revertCommit(vault.id, reopenOut!.commitSha!, USER);
  assert.ok(f.ledger.consolidation.store.findRevertedDigest(reopenOut!.digest));
});

test('patrol and disabled consolidation leave the Git tree intact across archive, rebuild and the nightly clock', async (t) => {
  const f = fixture(t);
  const settings = createSettings({ ledger: f.ledger });
  // A saved v1.4 interval remains available after the switch is enabled.
  settings.set('wiki.consolidationIntervalMs', 2 * 3_600_000, USER);
  const restarted = f.open();
  t.after(() => restarted.close());
  assert.equal(createSettings({ ledger: restarted }).get('wiki.consolidationEnabled'), false);
  const vault = await f.ledger.wiki.ensureDefaultVault();
  const initialHead = git(vault.repo_path, 'rev-parse', 'HEAD');
  const task = createQueuedTask(f, 'Project scope decision');
  answerOwnerApproval(f.ledger, f.dir, f.projectId, {
    taskId: task.id, title: 'Storage', question: 'Retention period?', answer: 'Keep for 21 days.',
  });
  createDoneRun(f, task.id, 'Recorded decision');
  f.ledger.acceptTask(task.id, 'accepted', USER, { withoutReview: true });
  f.ledger.concludeThread(task.id, 'archived', USER);
  const jobs = f.ledger.consolidation;
  assert.equal(jobs.listPendingPreArchiveIntents().length, 0);
  assert.deepEqual((await jobs.consolidatePreCompact({ projectId: f.projectId, segmentId: 'first' })).runs, []);
  assert.deepEqual((await jobs.consolidatePreArchive({ projectId: f.projectId, taskId: task.id })).runs, []);
  assert.deepEqual((await jobs.runNightly()).runs, []);
  await f.ledger.wiki.patrolVault(vault.id, USER, { syncRemote: false });
  assert.equal(git(vault.repo_path, 'rev-parse', 'HEAD'), initialHead);
  assert.equal(git(vault.repo_path, 'status', '--porcelain'), '');

  settings.set('wiki.consolidationEnabled', true, USER);
  assert.equal(settings.get('wiki.consolidationIntervalMs'), 2 * 3_600_000);
  // Disable after candidates have been read, while the write is waiting on Git.
  const inFlight = f.open({ consolidationTestHooks: {
    beforeWikiCommit: () => { settings.set('wiki.consolidationEnabled', false, USER); },
  } });
  try {
    await inFlight.consolidation.runNightly();
    assert.equal(settings.get('wiki.consolidationEnabled'), false);
    assert.equal(git(vault.repo_path, 'rev-parse', 'HEAD'), initialHead);
  } finally {
    inFlight.close();
  }
  settings.set('wiki.consolidationEnabled', true, USER);
  await jobs.runNightly();
  assert.notEqual(git(vault.repo_path, 'rev-parse', 'HEAD'), initialHead);
});
