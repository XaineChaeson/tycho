// Real-service E2E stage for WP4: unified executor diagnostics, repair card, local bootstrap,
// 4-layer separation (source_error / owner_paused / executor_env_error), inbox attention filter,
// and 33-machine dense fleet probe status labels.
// Strictly isolated: preloads tests/guard.ts and blocks ALL non-loopback fetch requests.
import '../../tests/guard.ts';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const rawFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
  if (url.hostname !== '127.0.0.1' && url.hostname !== 'localhost' && url.hostname !== '[::1]') {
    throw new Error(`blocked non-loopback outbound fetch in isolated WP4 E2E stage: ${url.origin}${url.pathname}`);
  }
  return rawFetch(input, init);
};

import { openLedger } from '../../service/ledger.ts';
import { startService } from '../../service/main.ts';

const owner = { actor: 'console' };
const dispatcher = { actor: 'dispatcher' };
const dataDir = mkdtempSync(join(tmpdir(), 'tycho-wp4-e2e-'));
const nodeToken = randomUUID();
const planKey = 'a'.repeat(64);
const repairMachine = 'win-workstation';
const runtimeMachine = 'win-runtime-miss';
const desktopMachine = 'win-desktop-only';
const offlineMachine = 'linux-offline-lab';

const db = openLedger(join(dataDir, 'ledger.db'));
let projectId, taskEnvId, taskEnvNoOptInId, taskSourceId, taskPausedId, taskNeedsOwnerId;
try {
  db.transaction(() => {
    projectId = db.createProject({ name: 'WP4 诊断与修复验收', loginMode: 'all' }, owner);
    const uids = [];
    const register = (id, platform, local = false) => {
      const row = db.joinMachine({
        id,
        host: id,
        nodeId: `node-${id}`,
        local,
        tokenHash: id === repairMachine ? createHash('sha256').update(nodeToken).digest('hex') : `hash-${id}`,
        platform,
        ephemeral: false,
        source: null,
      }, owner);
      uids.push(row.uid);
      return row;
    };
    const repairRow = register(repairMachine, 'win32', false);
    const runtimeRow = register(runtimeMachine, 'win32', false);
    const desktopRow = register(desktopMachine, 'win32', false);
    register(offlineMachine, 'linux', false);
    // Add 29 extra permanent machines so the Compute fleet renders a realistic 33-machine dense table.
    for (let i = 1; i <= 29; i += 1) {
      register(`fleet-node-${String(i).padStart(2, '0')}`, i % 2 === 0 ? 'linux' : 'darwin', i === 1);
    }
    db.setProjectMachines(projectId, [repairRow.uid, runtimeRow.uid, desktopRow.uid, uids[3]], owner);
    db.putMachineLogin({ machine: repairMachine, executor: 'codex', tiers: { standard: { kind: 'content', text: '' } } }, owner);
    db.putMachineLogin({ machine: runtimeMachine, executor: 'codex', tiers: { standard: { kind: 'content', text: '' } } }, owner);
    db.setWhitelist({ console: ['console'] }, owner);

    // 1. Task held on executor_env_error (corrupted version on win-workstation + offline machine)
    const tEnv = db.createTask({ projectId, title: 'Windows 节点 Codex 损坏修复任务', goal: '修复并恢复执行', acceptance: '显式勾选后任务重检自动入队', tier: 'standard' }, owner);
    taskEnvId = tEnv.id;
    db.queueTask(taskEnvId, owner);
    db.holdTask(taskEnvId, '机器 win-workstation 上的 codex 不可用（版本核对失败）', dispatcher);

    // 1b. Sibling held task on same machine/executor WITHOUT auto-recover opt-in (must stay held after repair!)
    const tEnvNoOpt = db.createTask({ projectId, title: '同机未勾选自动恢复的等待任务', goal: '验证默认不顺带恢复', acceptance: '修复后仍保持 held', tier: 'standard' }, owner);
    taskEnvNoOptInId = tEnvNoOpt.id;
    db.queueTask(taskEnvNoOptInId, owner);
    db.holdTask(taskEnvNoOptInId, '机器 win-workstation 上的 codex 不可用（版本核对失败）', dispatcher);

    // 2. Task held on source_error (git launch ENOENT — must NEVER show ExecutorRepairCard)
    const tSrc = db.createTask({ projectId, title: '仓库克隆失败（取源层）', goal: '验证取源与执行器分层隔离', acceptance: '不误报执行器修复', tier: 'standard' }, owner);
    taskSourceId = tSrc.id;
    db.queueTask(taskSourceId, owner);
    db.holdTask(taskSourceId, '没能把仓库 https://example.invalid/org/repo.git 克隆到任务目录里（https，阶段 clone，分类 launch，错误码 ENOENT）（无法启动 git 进程，请检查本机 git 安装与执行权限）：这一轮没有开工', dispatcher);

    // 3. Task explicitly paused by owner (must NOT enter "待主人处理" Inbox)
    const tPaused = db.createTask({ projectId, title: '主人主动暂停的排期任务', goal: '等待主人手动恢复', acceptance: '不进入待主人处理', tier: 'standard' }, owner);
    taskPausedId = tPaused.id;
    db.queueTask(taskPausedId, owner);
    db.holdTask(taskPausedId, '主人暂停', owner);

    // 4. Task held needing explicit owner approval (MUST appear in "待主人处理" Inbox)
    const tNeed = db.createTask({ projectId, title: '需主人拍板确认恢复的任务', goal: '确认后继续', acceptance: '出现在待主人处理', tier: 'standard' }, owner);
    taskNeedsOwnerId = tNeed.id;
    db.queueTask(taskNeedsOwnerId, owner);
    db.holdTask(taskNeedsOwnerId, '备份恢复待确认，请确认后继续', dispatcher);
  });
} finally {
  db.close();
}

const consoleDist = process.env.TYCHO_WP4_CONSOLE_DIST || join(process.cwd(), 'console', 'dist');
const host = await startService({
  dataDir,
  consoleDir: consoleDist,
  port: 0,
  claude: [process.execPath, '-e', 'process.exit(0)'],
});

const abort = new AbortController();
let repairSucceeded = false;
let appliedAttempt;

function repairReport() {
  return {
    at: new Date().toISOString(),
    executors: [
      repairSucceeded
        ? { executor: 'codex', installed: true, version: 'codex-cli 0.168.0', logged_in: true, update_supported: true, update_plan: { key: planKey, method: 'codex-win-repair', resources: null } }
        : { executor: 'codex', installed: false, version: null, logged_in: null, probe_failure: 'version', worker_issue: 'exit', update_supported: true, update_plan: { key: planKey, method: 'codex-win-repair', resources: null }, error: '命令没有返回可识别的版本' },
    ],
  };
}

async function pollRepairNode() {
  let cursor;
  // Like node/client.ts, polls carry the last probe. A new timestamp here can
  // supersede the repair receipt before its job has settled.
  let lastReport = repairReport();
  while (!abort.signal.aborted) {
    const cmd = await host.nodes.poll(repairMachine, {
      facts: { name: repairMachine, hostname: repairMachine, platform: 'win32', node_id: `node-${repairMachine}` },
      runs: [],
      cursor,
      capabilities: { lead_turns: true },
      executors: lastReport,
    }, abort.signal).catch(() => null);
    if (!cmd) continue;
    cursor = cmd.id;
    if (cmd.kind === 'apply_executor_update') {
      assert.equal(cmd.repair, true, 'expected repair: true on apply_executor_update');
      assert.equal(appliedAttempt, undefined, 'only one repair command');
      appliedAttempt = cmd.attempt_id;
      repairSucceeded = true;
      const fresh = repairReport();
      lastReport = fresh;
      assert.ok(host.nodes.report(repairMachine, cmd.id, true, {
        ok: true,
        updated: true,
        executor: 'codex',
        attempt_id: cmd.attempt_id,
        plan_key: planKey,
        method: 'codex-win-repair',
        before_version: null,
        after_version: 'codex-cli 0.168.0',
        report: fresh,
      }), 'repair receipt accepted');
    } else if (cmd.kind === 'probe') {
      lastReport = repairReport();
      host.nodes.report(repairMachine, cmd.id, true, lastReport);
    } else {
      host.nodes.report(repairMachine, cmd.id, false, 'fixture ignores post-recovery command');
    }
  }
}

async function pollStaticNode(id, executors) {
  let cursor;
  while (!abort.signal.aborted) {
    const cmd = await host.nodes.poll(id, {
      facts: { name: id, hostname: id, platform: 'win32', node_id: `node-${id}` },
      runs: [],
      cursor,
      executors: { at: new Date().toISOString(), executors },
    }, abort.signal).catch(() => null);
    if (!cmd) continue;
    cursor = cmd.id;
    if (cmd.kind === 'probe') {
      host.nodes.report(id, cmd.id, true, { at: new Date().toISOString(), executors });
    } else {
      host.nodes.report(id, cmd.id, false, 'fixture ignores static node command');
    }
  }
}

void pollRepairNode();
void pollStaticNode(runtimeMachine, [
  { executor: 'codex', installed: false, version: null, logged_in: null, probe_failure: 'launch', worker_issue: 'runtime', error: '缺少命令运行库，无法启动执行器' },
]);
void pollStaticNode(desktopMachine, [
  { executor: 'gemini', installed: false, version: null, logged_in: null, command_missing: true, probe_failure: 'missing',
    desktop_present: true, update_supported: true, update_plan: { key: 'b'.repeat(64), method: 'agy-install', resources: null } },
  { executor: 'codex', installed: false, version: null, logged_in: null, probe_failure: 'missing', command_missing: true, desktop_present: true, error: '只检测到桌面应用' },
]);

// Wait until all three online nodes have posted their initial executor reports.
for (let i = 0; i < 40; i += 1) {
  if (host.nodes.reportedExecutors(repairMachine) && host.nodes.reportedExecutors(runtimeMachine) && host.nodes.reportedExecutors(desktopMachine)) break;
  await new Promise((r) => setTimeout(r, 50));
}

const login = `/login#${host.auth.createLink().credential}`;
console.log(JSON.stringify({
  url: `http://127.0.0.1:${host.port}`,
  login,
  projectId,
  taskEnvId,
  taskEnvNoOptInId,
  taskSourceId,
  taskPausedId,
  taskNeedsOwnerId,
}));

function verifyRecovery() {
  const jobs = host.ledger.executorUpdateJobs();
  assert.equal(jobs.length, 1, 'neither intercepted 409 may start a job');
  const [job] = jobs;
  const machine = host.ledger.getMachine(repairMachine);
  assert.equal(job.machine_uid, machine.uid);
  assert.equal(job.node_id, machine.nodeId);
  assert.ok(appliedAttempt);
  assert.equal(job.attempt_id, appliedAttempt);
  assert.equal(job.state, 'succeeded');
  assert.equal(job.repair.task_id, taskEnvId);
  assert.equal(job.repair.auto_recover_on_recheck, true);
  const resumes = taskId => host.ledger.listChanges({ taskId }).filter(change => change.action === 'task.resume').length;
  const counts = [resumes(taskEnvId), resumes(taskEnvNoOptInId)];
  console.error('repair stage: verified machine and attempt, resumes', counts);
  assert.deepEqual(counts, [1, 0]);
  assert.equal(host.ledger.repairStore.pending(taskEnvId), undefined);
  assert.equal(host.ledger.getTask(taskEnvNoOptInId).state, 'held');
}

process.stdin.resume();
process.stdin.on('end', async () => {
  try { verifyRecovery(); } catch (err) { console.error(err); process.exitCode = 1; }
  try { host.ledger.setProjectPaused(projectId, true, owner); } catch { /* ignore */ }
  abort.abort();
  await host.stop().catch(() => {});
  rmSync(dataDir, { recursive: true, force: true });
  process.exit(process.exitCode ?? 0);
});
