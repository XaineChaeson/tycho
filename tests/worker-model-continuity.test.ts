// Prevent Worker model selection from misleading users across queued/running rounds,
// dropping frozen selections on unattached retries/approvals, or breaking continuity boundaries.
import './loopback-net-guard.ts';
import './guard.ts';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { ADAPTERS } from '../adapters/all.ts';
import { startService } from '../service/main.ts';
import { fakeRemote } from './fake-remote.ts';
import { claudeTier, codexTier, CONSOLE_DIST, OUTPUT_AVAILABLE, seed, testMachine } from './helpers.ts';
import { signIn, until } from './stage.ts';

const USER = { actor: 'test' };
const CLAUDE_MODELS = [
  { id: 'model-default', efforts: ['low', 'medium', 'high'] },
  { id: 'model-A', efforts: ['medium', 'high'] },
  { id: 'model-B', efforts: ['low', 'medium', 'high'] },
];
const CODEX_MODELS = [
  { id: 'codex-default', efforts: ['medium', 'high'] },
  { id: 'codex-C', efforts: ['medium', 'high'] },
];

const A_HIGH = { executor: 'claude', model: 'model-A', effort: 'high' } as const;
const B_HIGH = { executor: 'claude', model: 'model-B', effort: 'high' } as const;
const B_MED = { executor: 'claude', model: 'model-B', effort: 'medium' } as const;
const CODEX_C_MED = { executor: 'codex', model: 'codex-C', effort: 'medium' } as const;

async function setupWorld(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-worker-continuity-'));
  process.env.FAKE_CLAUDE_LOG = join(dir, 'fake.log');
  process.env.FAKE_CLAUDE_TOOLS = '[]';
  const remote = fakeRemote();
  remote.keepUploads = true;

  let includeB = true;
  let includeA = true;
  const reportAt = new Date().toISOString();
  const reportedExecutors = () => ({
    at: reportAt,
    executors: [
      {
        executor: 'claude',
        installed: true,
        logged_in: true,
        version: '2.1.309',
        credential: { adopted: true },
        models: {
          list: CLAUDE_MODELS.filter((m) => (m.id !== 'model-B' || includeB) && (m.id !== 'model-A' || includeA)),
        },
      },
      {
        executor: 'codex',
        installed: true,
        logged_in: true,
        version: '0.162.0',
        credential: { adopted: true },
        models: { list: CODEX_MODELS },
      },
    ],
  });

  const machine = testMachine('node-sim');
  seed(dir, {
    machines: { 'node-sim': machine },
    logins: {
      'acc-claude-1': { id: 'acc-claude-1', name: 'Claude One', executor: 'claude', tiers: { standard: claudeTier('model-default') } },
      'acc-claude-2': { id: 'acc-claude-2', name: 'Claude Two', executor: 'claude', tiers: { standard: claudeTier('model-default') } },
      'acc-codex-1': { id: 'acc-codex-1', name: 'Codex One', executor: 'codex', tiers: { standard: codexTier('codex-default') } },
    },
    credentials: {
      'acc-claude-1': 'fixture-claude-1',
      'acc-claude-2': 'fixture-claude-2',
      'acc-codex-1': 'fixture-codex-1',
    },
  });

  const service = await startService({
    dataDir: dir,
    port: 0,
    consoleDir: CONSOLE_DIST,
    connect: remote.connect,
    reportedOutput: () => OUTPUT_AVAILABLE,
    reportedExecutors,
    watchIntervalMs: 20,
    dispatchIntervalMs: 30,
    claude: [process.execPath, resolve('tests/fake-claude.mjs')],
  });

  const { ledger, nodes } = service;
  const storedMachine = ledger.getMachine('node-sim')!;
  const nodeAbort = new AbortController();
  const nodePollLoop = (async () => {
    let cursor: string | undefined;
    while (!nodeAbort.signal.aborted) {
      try {
        const cmd = await nodes.poll(
          'node-sim',
          {
            facts: { name: 'node-sim', hostname: 'node-sim', platform: 'linux', node_id: storedMachine.nodeId },
            runs: [],
            cursor,
            executors: reportedExecutors(),
          },
          nodeAbort.signal,
        );
        if (!cmd) {
          await new Promise((r) => setTimeout(r, 20));
          continue;
        }
        cursor = cmd.id;
        nodes.report('node-sim', cmd.id, false, 'simulated-node');
      } catch {
        if (nodeAbort.signal.aborted) break;
        await new Promise((r) => setTimeout(r, 80));
      }
    }
  })();

  t.after(async () => {
    nodeAbort.abort();
    await service.stop();
    await nodePollLoop.catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });

  await until(() => nodes.connected('node-sim'), 'node-sim connected');
  ledger.noteModels('acc-claude-1', CLAUDE_MODELS, reportAt);
  ledger.noteModels('acc-claude-2', CLAUDE_MODELS, reportAt);
  ledger.noteModels('acc-codex-1', CODEX_MODELS, reportAt);
  ledger.setTierDispatchSlots('standard', { p1: ['acc-claude-1', 'acc-claude-2', 'acc-codex-1'], p2: [], off: [] });
  ledger.setWhitelist({ console: ['console'] }, USER);

  const projectId = ledger.createProject({ name: 'Worker Continuity Project', loginMode: 'all' }, USER);
  const client = await signIn(service);

  async function httpJson(method: string, path: string, body?: unknown) {
    const res = await fetch(`${client.base}${path}`, {
      method,
      headers: { Cookie: client.cookie, Origin: client.base, 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  }

  function inspectNodeReceipt(runId: string) {
    const run = ledger.getRun(runId);
    const snap = JSON.parse(run.snapshot_json);
    const exec = snap.login.executor as string;
    const uploadDir = remote.uploads.get(runId);
    const readUploaded = (name: string) => {
      if (!uploadDir) return null;
      const p = join(uploadDir, name);
      return existsSync(p) ? readFileSync(p, 'utf8') : null;
    };
    const contextRaw = readUploaded('context.json');
    const context = contextRaw ? JSON.parse(contextRaw) : null;
    const tierRaw = readUploaded('tier.json');
    const startCall = remote.calls.find((c) => c.script === 'start.sh' && c.runId === runId);
    const argv = startCall?.args ? startCall.args.slice(startCall.args.indexOf('--') + 1) : [];
    const form = ADAPTERS[exec]?.tierForm;
    return {
      run_id: runId,
      executor: exec,
      login_id: run.login_id,
      worker_model: snap.worker_model ?? null,
      tier_parsed: form && snap.tier_value?.text ? form.parse(snap.tier_value.text) : null,
      tier_file_on_node: tierRaw ? JSON.parse(tierRaw) : null,
      has_resume_flag: argv.includes('--resume') || argv.includes('resume'),
      session_ref_in_snapshot: snap.session_ref ?? null,
      has_followup_md: readUploaded('followup.md') !== null,
      has_brief_md: readUploaded('brief.md') !== null,
      pending_inputs: (context?.pending_inputs ?? []).map((x: { text: string }) => x.text),
      history: context?.history ?? [],
    };
  }

  async function finishRun(
    runId: string,
    opts: {
      summary?: string;
      sessionId?: string;
      quota?: boolean;
      lost?: boolean;
      waiting?: boolean;
      toolEvent?: boolean;
      fail?: boolean;
    } = {},
  ) {
    const rr = remote.runOf(runId);
    if (opts.lost) {
      rr.pid_alive = false;
      rr.marked = false;
      rr.launcher_alive = false;
      rr.exit = null;
      await until(() => ledger.getRun(runId).state === 'ended', `run ${runId} lost`);
      return;
    }
    if (opts.quota) {
      rr.stdout = JSON.stringify({ type: 'result', is_error: true, result: 'You have hit your usage limit. Resets in 5 minutes.' }) + '\n';
      rr.exit = 1;
      rr.pid_alive = false;
      rr.marked = false;
      rr.launcher_alive = false;
      await until(() => ledger.getRun(runId).state === 'ended', `run ${runId} quota`);
      return;
    }
    if (opts.fail) {
      rr.stdout = JSON.stringify({ type: 'result', is_error: true, result: 'Simulated fatal error' }) + '\n';
      rr.exit = 1;
      rr.pid_alive = false;
      rr.marked = false;
      rr.launcher_alive = false;
      await until(() => ledger.getRun(runId).state === 'ended', `run ${runId} fail`);
      return;
    }
    const receipt = opts.waiting
      ? { status: 'waiting', summary: opts.summary ?? '需要确认', ask: [{ question: '继续吗？', options: ['是', '否'] }] }
      : { status: 'done', summary: opts.summary ?? '已完成本轮', artifacts: [{ kind: 'report', ref: 'ok' }] };
    const toolLines = opts.toolEvent
      ? JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tu1', name: 'Read', input: { file_path: 'README.md' } }] } }) + '\n'
        + JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'TOOL_RESULT_MARKER_42' }] } }) + '\n'
      : '';
    const finalText = `已处理\n\`\`\`receipt\n${JSON.stringify(receipt)}\n\`\`\``;
    const isCodex = ledger.getRun(runId).executor === 'codex';
    rr.stdout = isCodex
      ? JSON.stringify({ type: 'thread.started', thread_id: opts.sessionId ?? ('sess-' + runId.slice(-6)) }) + '\n'
        + JSON.stringify({ type: 'item.completed', item: { id: 'msg-1', type: 'agent_message', text: finalText } }) + '\n'
      : toolLines + JSON.stringify({
        type: 'result',
        is_error: false,
        result: finalText,
        session_id: opts.sessionId ?? ('sess-' + runId.slice(-6)),
      }) + '\n';
    rr.exit = 0;
    rr.pid_alive = false;
    rr.marked = false;
    rr.launcher_alive = false;
    await until(() => ledger.getRun(runId).state === 'ended', `run ${runId} ended`);
  }

  return {
    ledger,
    remote,
    projectId,
    httpJson,
    inspectNodeReceipt,
    finishRun,
    setIncludeB: (v: boolean) => {
      includeB = v;
      const list = CLAUDE_MODELS.filter((m) => (m.id !== 'model-B' || includeB) && (m.id !== 'model-A' || includeA));
      ledger.noteModels('acc-claude-1', list, reportAt);
      ledger.noteModels('acc-claude-2', list, reportAt);
    },
    setIncludeA: (v: boolean) => {
      includeA = v;
      const list = CLAUDE_MODELS.filter((m) => (m.id !== 'model-B' || includeB) && (m.id !== 'model-A' || includeA));
      ledger.noteModels('acc-claude-1', list, reportAt);
      ledger.noteModels('acc-claude-2', list, reportAt);
    },
  };
}

test('W0 queued-then-select and S1 select-then-queue report exact effective round over real HTTP and node receipt', async (t) => {
  const w = await setupWorld(t);
  w.ledger.setPause(true, USER);

  // W0: queue first (default accepted), then PUT B/medium -> queued round stays default and HTTP explicitly says so.
  const w0 = w.ledger.createTask({ projectId: w.projectId, title: 'W0 排队后改选', goal: '验证 W0' }, USER);
  w.ledger.queueTask(w0.id, USER);
  const putW0 = await w.httpJson('PUT', `/api/tasks/${w0.id}/chat-model`, { selection: B_MED });
  assert.equal(putW0.status, 200);
  assert.deepEqual(putW0.body.selection, B_MED);
  assert.deepEqual(putW0.body.worker_effect, {
    scope: 'next_input',
    queued_round: { selection: null, input_count: 0, source: 'queue', locked: false },
  });
  const pageW0 = await w.httpJson('GET', `/api/tasks/${w0.id}`);
  assert.equal(pageW0.status, 200);
  assert.deepEqual(pageW0.body.worker_model, B_MED);
  assert.deepEqual(pageW0.body.queued_round, { selection: null, input_count: 0, source: 'queue', locked: false });

  // S1: select B/medium while draft, then queueTask, then clear picker -> queued round freezes B/medium.
  const s1 = w.ledger.createTask({ projectId: w.projectId, title: 'S1 选后排队', goal: '验证 S1' }, USER);
  const putS1 = await w.httpJson('PUT', `/api/tasks/${s1.id}/chat-model`, { selection: B_MED });
  assert.equal(putS1.status, 200);
  w.ledger.queueTask(s1.id, USER);
  const clearS1 = await w.httpJson('PUT', `/api/tasks/${s1.id}/chat-model`, { selection: null });
  assert.equal(clearS1.status, 200);
  assert.deepEqual(clearS1.body.worker_effect, {
    scope: 'next_input',
    queued_round: { selection: B_MED, input_count: 0, source: 'queue', locked: true },
  });

  w.ledger.setPause(false, USER);
  const rW0 = await until(() => w.ledger.listRuns(w0.id)[0], 'W0 run');
  const rS1 = await until(() => w.ledger.listRuns(s1.id)[0], 'S1 run');
  await until(() => w.ledger.getRun(rW0.id).state === 'running', 'W0 running');
  await until(() => w.ledger.getRun(rS1.id).state === 'running', 'S1 running');

  const nodeW0 = w.inspectNodeReceipt(rW0.id);
  const nodeS1 = w.inspectNodeReceipt(rS1.id);
  assert.equal(nodeW0.worker_model, null);
  assert.equal(nodeW0.tier_file_on_node?.model, 'model-default');
  assert.deepEqual(nodeS1.worker_model, B_MED);
  assert.equal(nodeS1.tier_file_on_node?.model, 'model-B');
  assert.equal(nodeS1.tier_file_on_node?.effortLevel, 'medium');

  await w.finishRun(rW0.id);
  await w.finishRun(rS1.id);
});

test('unattached retries (quota, lost) preserve frozen explicit and default selections and wait on unavailability', async (t) => {
  const w = await setupWorld(t);
  w.ledger.setPause(true, USER);

  // S2a: R1 runs A/high, picker changes to B/medium while running, R1 hits quota -> R2 keeps A/high on second login.
  const tQuota = w.ledger.createTask({ projectId: w.projectId, title: 'S2a 额度重试保选', goal: '验证 quota 重试' }, USER);
  w.ledger.queueTask(tQuota.id, USER);
  await w.httpJson('PUT', `/api/tasks/${tQuota.id}/chat-model`, { selection: A_HIGH });
  w.ledger.addInput(tQuota.id, '用 A/high 跑第一轮', USER);
  w.ledger.setPause(false, USER);
  const qR1 = await until(() => w.ledger.listRuns(tQuota.id)[0], 'quota r1');
  await until(() => w.ledger.getRun(qR1.id).state === 'running', 'quota r1 running');

  // Change picker mid-run AND restrict claude-2 temporarily? First test normal failover to acc-claude-2 with A/high.
  await w.httpJson('PUT', `/api/tasks/${tQuota.id}/chat-model`, { selection: B_MED });
  w.ledger.setPause(true, USER);
  await w.finishRun(qR1.id, { quota: true });
  assert.equal(w.ledger.getTask(tQuota.id).state, 'queued');

  // Verify HTTP explicitly reports the queued retry round is still locked to A/high while next input is B/medium.
  const qView = await w.httpJson('GET', `/api/tasks/${tQuota.id}/chat-model`);
  assert.deepEqual(qView.body.selection, B_MED);
  assert.deepEqual(qView.body.worker_effect, {
    scope: 'next_input',
    queued_round: { selection: A_HIGH, input_count: 0, source: 'retry', locked: true },
  });

  // Revoke model-A -> task MUST WAIT instead of degrading to default or codex!
  w.setIncludeA(false);
  w.ledger.setPause(false, USER);
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(w.ledger.listRuns(tQuota.id).length, 1, 'must wait when retry model A/high is unavailable');

  // Restore model-A -> R2 launches with A/high on the other claude login!
  w.setIncludeA(true);
  const qR2 = await until(() => w.ledger.listRuns(tQuota.id)[1], 'quota r2');
  await until(() => w.ledger.getRun(qR2.id).state === 'running', 'quota r2 running');
  const nodeQR2 = w.inspectNodeReceipt(qR2.id);
  assert.deepEqual(nodeQR2.worker_model, A_HIGH);
  assert.equal(nodeQR2.tier_file_on_node?.model, 'model-A');
  assert.equal(nodeQR2.tier_file_on_node?.effortLevel, 'high');
  assert.notEqual(nodeQR2.login_id, qR1.login_id);

  // S2b: Lost after start keeps A/high on R3 too!
  await w.finishRun(qR2.id, { lost: true });
  const qR3 = await until(() => w.ledger.listRuns(tQuota.id)[2], 'lost r3');
  await until(() => w.ledger.getRun(qR3.id).state === 'running', 'lost r3 running');
  const nodeQR3 = w.inspectNodeReceipt(qR3.id);
  assert.deepEqual(nodeQR3.worker_model, A_HIGH);
  assert.equal(nodeQR3.tier_file_on_node?.model, 'model-A');
  assert.equal(nodeQR3.tier_file_on_node?.effortLevel, 'high');
  await w.finishRun(qR3.id);

  // S2c: Default R1 hits quota while picker is B/medium AND a new B/medium input is added -> R2 retries default FIRST, R3 runs B/medium!
  w.ledger.setPause(true, USER);
  const tDef = w.ledger.createTask({ projectId: w.projectId, title: 'S2c 默认重试不被覆盖', goal: '验证默认重试' }, USER);
  w.ledger.queueTask(tDef.id, USER);
  w.ledger.setPause(false, USER);
  const dR1 = await until(() => w.ledger.listRuns(tDef.id)[0], 'def r1');
  await until(() => w.ledger.getRun(dR1.id).state === 'running', 'def r1 running');
  await w.httpJson('PUT', `/api/tasks/${tDef.id}/chat-model`, { selection: B_MED });
  w.ledger.addInput(tDef.id, '下一轮再切 B/medium', USER);
  await w.finishRun(dR1.id, { lost: true });
  const dR2 = await until(() => w.ledger.listRuns(tDef.id)[1], 'def r2');
  await until(() => w.ledger.getRun(dR2.id).state === 'running', 'def r2 running');
  const nodeDR2 = w.inspectNodeReceipt(dR2.id);
  assert.equal(nodeDR2.worker_model, null, 'lost retry of default round must stay default');
  assert.equal(nodeDR2.tier_file_on_node?.model, 'model-default');
  assert.deepEqual(nodeDR2.pending_inputs, [], 'mismatched B/medium input stays queued for R3');
  await w.finishRun(dR2.id);
  const dR3 = await until(() => w.ledger.listRuns(tDef.id)[2], 'def r3');
  await until(() => w.ledger.getRun(dR3.id).state === 'running', 'def r3 running');
  const nodeDR3 = w.inspectNodeReceipt(dR3.id);
  assert.deepEqual(nodeDR3.worker_model, B_MED);
  assert.deepEqual(nodeDR3.pending_inputs, ['下一轮再切 B/medium']);
  await w.finishRun(dR3.id);
});

test('resumeTask from held and answerApproval from waiting_person preserve frozen selections and native resume', async (t) => {
  const w = await setupWorld(t);
  w.ledger.setPause(true, USER);

  // S2e: R1 runs A/high and fails -> held -> resumeTask freezes current selection (A/high); changing picker after resume does not overwrite.
  const tHeld = w.ledger.createTask({ projectId: w.projectId, title: 'S2e 人工恢复保选', goal: '验证 held 恢复' }, USER);
  w.ledger.queueTask(tHeld.id, USER);
  await w.httpJson('PUT', `/api/tasks/${tHeld.id}/chat-model`, { selection: A_HIGH });
  w.ledger.addInput(tHeld.id, '触发失败', USER);
  w.ledger.setPause(false, USER);
  const hR1 = await until(() => w.ledger.listRuns(tHeld.id)[0], 'held r1');
  await until(() => w.ledger.getRun(hR1.id).state === 'running', 'held r1 running');
  await w.finishRun(hR1.id, { fail: true });
  await until(() => w.ledger.getTask(tHeld.id).state === 'held', 'task held');

  w.ledger.setPause(true, USER);
  w.ledger.resumeTask(tHeld.id, USER);
  await w.httpJson('PUT', `/api/tasks/${tHeld.id}/chat-model`, { selection: null });
  w.ledger.setPause(false, USER);
  const hR2 = await until(() => w.ledger.listRuns(tHeld.id)[1], 'held r2');
  await until(() => w.ledger.getRun(hR2.id).state === 'running', 'held r2 running');
  assert.deepEqual(w.inspectNodeReceipt(hR2.id).worker_model, A_HIGH);
  await w.finishRun(hR2.id);

  // S2f: R1 runs A/high with session_ref and asks a question -> answerApproval freezes A/high -> R2 keeps A/high AND natively resumes!
  w.ledger.setPause(true, USER);
  const tAsk = w.ledger.createTask({ projectId: w.projectId, title: 'S2f 回答问题保选与原生续接', goal: '验证 approval answer' }, USER);
  w.ledger.queueTask(tAsk.id, USER);
  await w.httpJson('PUT', `/api/tasks/${tAsk.id}/chat-model`, { selection: A_HIGH });
  w.ledger.addInput(tAsk.id, '先提问', USER);
  w.ledger.setPause(false, USER);
  const aR1 = await until(() => w.ledger.listRuns(tAsk.id)[0], 'ask r1');
  await until(() => w.ledger.getRun(aR1.id).state === 'running', 'ask r1 running');
  await w.finishRun(aR1.id, { waiting: true, sessionId: 'sess-ask-r1' });
  await until(() => w.ledger.getTask(tAsk.id).state === 'waiting_person', 'waiting_person');

  w.ledger.setPause(true, USER);
  const [approval] = w.ledger.listApprovals(tAsk.id);
  w.ledger.answerApproval(approval!.id, ['是'], 'console', 'console');
  // Changing picker after answering must NOT overwrite the already-accepted answer input!
  await w.httpJson('PUT', `/api/tasks/${tAsk.id}/chat-model`, { selection: B_MED });
  const pageBefore = await w.httpJson('GET', `/api/tasks/${tAsk.id}`);
  const queuedInputs = (pageBefore.body.inputs as { state: string; worker_model?: unknown }[]).filter((i) => i.state === 'queued');
  assert.equal(queuedInputs.length, 1);
  assert.deepEqual(queuedInputs[0]?.worker_model, A_HIGH);

  w.ledger.setPause(false, USER);
  const aR2 = await until(() => w.ledger.listRuns(tAsk.id)[1], 'ask r2');
  await until(() => w.ledger.getRun(aR2.id).state === 'running', 'ask r2 running');
  const nodeAR2 = w.inspectNodeReceipt(aR2.id);
  assert.deepEqual(nodeAR2.worker_model, A_HIGH);
  assert.equal(nodeAR2.tier_file_on_node?.model, 'model-A');
  assert.equal(nodeAR2.tier_file_on_node?.effortLevel, 'high');
  assert.equal(nodeAR2.has_resume_flag, true, 'preserving A/high keeps native session resume');
  assert.equal(nodeAR2.session_ref_in_snapshot, 'sess-ask-r1');
  assert.equal(nodeAR2.has_followup_md, true);
  await w.finishRun(aR2.id);
});

test('heterogeneous queued inputs expose per-input frozen models, split batches, and head revocation waits without skipping', async (t) => {
  const w = await setupWorld(t);
  w.ledger.setPause(true, USER);

  const task = w.ledger.createTask({ projectId: w.projectId, title: 'S5/S6 异选分批与队头等待', goal: '验证分批与撤销' }, USER);
  w.ledger.queueTask(task.id, USER);
  w.ledger.addInput(task.id, 'i1-默认', USER);
  await w.httpJson('PUT', `/api/tasks/${task.id}/chat-model`, { selection: B_MED });
  w.ledger.addInput(task.id, 'i2-B', USER);
  w.ledger.addInput(task.id, 'i3-B同批', USER);
  await w.httpJson('PUT', `/api/tasks/${task.id}/chat-model`, { selection: null });
  w.ledger.addInput(task.id, 'i4-恢复默认', USER);

  const page = await w.httpJson('GET', `/api/tasks/${task.id}`);
  const inputs = page.body.inputs as { text: string; worker_model?: unknown }[];
  assert.deepEqual(
    inputs.map((i) => [i.text, i.worker_model]),
    [
      ['i1-默认', null],
      ['i2-B', B_MED],
      ['i3-B同批', B_MED],
      ['i4-恢复默认', null],
    ],
  );

  // Revoke model-B before running: R1 (default) runs, then R2 (head B/medium) MUST WAIT and NOT skip to i4-default!
  w.setIncludeB(false);
  w.ledger.setPause(false, USER);
  const r1 = await until(() => w.ledger.listRuns(task.id)[0], 'batch r1');
  await until(() => w.ledger.getRun(r1.id).state === 'running', 'batch r1 running');
  assert.deepEqual(w.inspectNodeReceipt(r1.id).pending_inputs, ['i1-默认']);
  assert.equal(w.inspectNodeReceipt(r1.id).worker_model, null);
  await w.finishRun(r1.id);

  await new Promise((r) => setTimeout(r, 150));
  assert.equal(w.ledger.listRuns(task.id).length, 1, 'must wait for revoked head B/medium without skipping to i4');

  // Restore model-B -> R2 merges i2 + i3 in one B/medium round, then R3 runs i4 default.
  w.setIncludeB(true);
  const r2 = await until(() => w.ledger.listRuns(task.id)[1], 'batch r2');
  await until(() => w.ledger.getRun(r2.id).state === 'running', 'batch r2 running');
  const nodeR2 = w.inspectNodeReceipt(r2.id);
  assert.deepEqual(nodeR2.worker_model, B_MED);
  assert.deepEqual(nodeR2.pending_inputs, ['i2-B', 'i3-B同批']);
  await w.finishRun(r2.id);

  const r3 = await until(() => w.ledger.listRuns(task.id)[2], 'batch r3');
  await until(() => w.ledger.getRun(r3.id).state === 'running', 'batch r3 running');
  const nodeR3 = w.inspectNodeReceipt(r3.id);
  assert.equal(nodeR3.worker_model, null);
  assert.deepEqual(nodeR3.pending_inputs, ['i4-恢复默认']);
  await w.finishRun(r3.id);
});

test('continuity matrix C0-C5 distinguishes native resume vs authorized rebuild and isolates new tasks', async (t) => {
  const w = await setupWorld(t);
  w.ledger.setPause(true, USER);

  const task = w.ledger.createTask({ projectId: w.projectId, title: 'S7 换模续接矩阵', goal: '验证 C0-C5 连续性' }, USER);
  w.ledger.queueTask(task.id, USER);
  await w.httpJson('PUT', `/api/tasks/${task.id}/chat-model`, { selection: A_HIGH });
  w.ledger.addInput(task.id, '更正：改为绿色方案，先别提交', USER);

  w.ledger.setPause(false, USER);
  const r1 = await until(() => w.ledger.listRuns(task.id)[0], 'C R1');
  await until(() => w.ledger.getRun(r1.id).state === 'running', 'C R1 running');
  await w.finishRun(r1.id, { summary: 'R1 已按绿色方案读取 README.md（TOOL_RESULT_MARKER_42）', sessionId: 'sess-r1', toolEvent: true });
  await until(() => w.ledger.getTask(task.id).state === 'ready', 'C R1 ready');

  // Helper to advance one follow-up round
  async function nextRound(selection: unknown, note: string, idx: number, summary: string, sessionId: string) {
    const p = await w.httpJson('PUT', `/api/tasks/${task.id}/chat-model`, { selection });
    assert.equal(p.status, 200);
    w.ledger.continueTask(task.id, note, undefined, USER);
    const run = await until(() => w.ledger.listRuns(task.id)[idx], `C R${idx + 1}`);
    await until(() => w.ledger.getRun(run.id).state === 'running', `C R${idx + 1} running`);
    const receipt = w.inspectNodeReceipt(run.id);
    await w.finishRun(run.id, { summary, sessionId });
    await until(() => w.ledger.getTask(task.id).state === 'ready', `C R${idx + 1} ready`);
    return receipt;
  }

  // C0: Same model + effort -> native resume
  const c0 = await nextRound(A_HIGH, 'C0 同模同强度续接', 1, 'R2 同模续接完成', 'sess-r2');
  assert.equal(c0.has_resume_flag, true);
  assert.equal(c0.session_ref_in_snapshot, 'sess-r1');
  assert.equal(c0.has_followup_md, true);
  assert.deepEqual(c0.pending_inputs, ['C0 同模同强度续接']);

  // C1: Model-only change (A/high -> B/high) -> authorized rebuild (no resumeWithTierChange)
  const c1 = await nextRound(B_HIGH, 'C1 仅改模型到 B/high', 2, 'R3 仅改模型完成', 'sess-r3');
  assert.equal(c1.has_resume_flag, false);
  assert.equal(c1.session_ref_in_snapshot, null);
  assert.equal(c1.has_followup_md, false);
  assert.equal(c1.has_brief_md, true);
  assert.equal(c1.history.length, 2);
  assert.match(c1.history[0].receipt.summary, /绿色方案.*TOOL_RESULT_MARKER_42/);
  assert.deepEqual(c1.pending_inputs, ['C1 仅改模型到 B/high']);

  // C2: Effort-only change (B/high -> B/medium) -> authorized rebuild
  const c2 = await nextRound(B_MED, 'C2 仅改强度到 B/medium', 3, 'R4 仅改强度完成', 'sess-r4');
  assert.equal(c2.has_resume_flag, false);
  assert.equal(c2.tier_file_on_node?.effortLevel, 'medium');
  assert.equal(c2.history.length, 3);
  assert.deepEqual(c2.pending_inputs, ['C2 仅改强度到 B/medium']);

  // C3: Model + effort change (B/medium -> A/high) -> authorized rebuild
  const c3 = await nextRound(A_HIGH, 'C3 同时改回 A/high', 4, 'R5 同时改模型和强度完成', 'sess-r5');
  assert.equal(c3.has_resume_flag, false);
  assert.equal(c3.tier_file_on_node?.model, 'model-A');
  assert.equal(c3.tier_file_on_node?.effortLevel, 'high');
  assert.equal(c3.history.length, 4);
  assert.deepEqual(c3.pending_inputs, ['C3 同时改回 A/high']);

  // C4: Cross-executor change (claude -> codex C/medium) -> authorized rebuild
  const c4 = await nextRound(CODEX_C_MED, 'C4 跨执行器到 codex', 5, 'R6 跨执行器完成', 'sess-r6');
  assert.equal(c4.executor, 'codex');
  assert.equal(c4.has_resume_flag, false);
  assert.equal(c4.tier_parsed?.model, 'codex-C');
  assert.equal(c4.tier_parsed?.effort, 'medium');
  assert.equal(c4.history.length, 5);
  assert.deepEqual(c4.pending_inputs, ['C4 跨执行器到 codex']);

  // C5: New task isolation — zero leakage of selection or history
  const task2 = w.ledger.createTask({ projectId: w.projectId, title: 'C5 新任务隔离', goal: '独立验证' }, USER);
  const choice2 = await w.httpJson('GET', `/api/tasks/${task2.id}/chat-model`);
  assert.equal(choice2.body.selection, null);
  w.ledger.queueTask(task2.id, USER);
  const t2r1 = await until(() => w.ledger.listRuns(task2.id)[0], 'C5 R1');
  await until(() => w.ledger.getRun(t2r1.id).state === 'running', 'C5 R1 running');
  const c5 = w.inspectNodeReceipt(t2r1.id);
  assert.equal(c5.worker_model, null);
  assert.equal(c5.tier_file_on_node?.model, 'model-default');
  assert.equal(c5.history.length, 0);
  await w.finishRun(t2r1.id);

  // History viewable & each input delivered strictly once
  const page = await w.httpJson('GET', `/api/tasks/${task.id}`);
  const runs = page.body.runs as { id: string; worker_receipt?: unknown }[];
  const inputs = page.body.inputs as { id: string; state: string; run_id: string | null }[];
  assert.equal(runs.length, 6);
  assert.equal(inputs.length, 6);
  assert.equal(new Set(inputs.map((i) => i.run_id)).size, 6, 'each follow-up input bound to exactly one run');
  assert.ok(inputs.every((i) => i.state === 'attached' && i.run_id !== null));
  const ev = await w.httpJson('GET', `/api/runs/${r1.id}/events`);
  assert.equal(ev.status, 200);
  assert.ok(Array.isArray(ev.body.events) && (ev.body.events as unknown[]).length >= 2);
});

test('pre-launch different-model follow-ups respect locked vs unlocked queue/resume rounds and pre-existing frozen inputs', async (t) => {
  const w = await setupWorld(t);
  w.ledger.setPause(true, USER);

  // 1. Default queue (no pre-existing input, locked=false) -> change to B -> append B before launch -> R1 adopts B (no extra empty round).
  const tDefQ = w.ledger.createTask({ projectId: w.projectId, title: '默认入队+启动前追加B', goal: '验证默认入队首条输入规则' }, USER);
  w.ledger.queueTask(tDefQ.id, USER);
  const putDefQ = await w.httpJson('PUT', `/api/tasks/${tDefQ.id}/chat-model`, { selection: B_MED });
  assert.deepEqual(putDefQ.body.worker_effect, {
    scope: 'next_input',
    queued_round: { selection: null, input_count: 0, source: 'queue', locked: false },
  });
  await w.httpJson('POST', `/api/tasks/${tDefQ.id}/inputs`, { text: '默认入队后首条B' });
  const afterDefQ = await w.httpJson('GET', `/api/tasks/${tDefQ.id}/chat-model`);
  assert.deepEqual(afterDefQ.body.worker_effect, {
    scope: 'next_input',
    queued_round: { selection: B_MED, input_count: 1, source: 'input', locked: true },
  });
  await w.httpJson('PUT', `/api/tasks/${tDefQ.id}/chat-model`, { selection: A_HIGH });
  await w.httpJson('POST', `/api/tasks/${tDefQ.id}/inputs`, { text: '第二条A' });
  const stillDefQ = await w.httpJson('GET', `/api/tasks/${tDefQ.id}`);
  assert.deepEqual(stillDefQ.body.queued_round, { selection: B_MED, input_count: 1, source: 'input', locked: true });

  // 2. Explicit queue (A/high, no pre-existing input, locked=true) -> change to B -> append B before launch -> R1 stays locked A/high, R2 runs B.
  const tExpQ = w.ledger.createTask({ projectId: w.projectId, title: '显式入队A+启动前追加B', goal: '验证显式入队锁定不被覆盖' }, USER);
  await w.httpJson('PUT', `/api/tasks/${tExpQ.id}/chat-model`, { selection: A_HIGH });
  w.ledger.queueTask(tExpQ.id, USER);
  await w.httpJson('PUT', `/api/tasks/${tExpQ.id}/chat-model`, { selection: B_MED });
  const beforeExpQ = await w.httpJson('GET', `/api/tasks/${tExpQ.id}/chat-model`);
  assert.deepEqual(beforeExpQ.body.worker_effect, {
    scope: 'next_input',
    queued_round: { selection: A_HIGH, input_count: 0, source: 'queue', locked: true },
  });
  await w.httpJson('POST', `/api/tasks/${tExpQ.id}/inputs`, { text: '显式入队后追加B' });
  const afterExpQ = await w.httpJson('GET', `/api/tasks/${tExpQ.id}/chat-model`);
  assert.deepEqual(afterExpQ.body.worker_effect, {
    scope: 'next_input',
    queued_round: { selection: A_HIGH, input_count: 0, source: 'queue', locked: true },
  });

  // 3. Draft task with pre-existing frozen input i0(A/high) -> change to B -> queueTask -> append B -> pre-existing i0 governs without extra empty B round.
  const tPreQ = w.ledger.createTask({ projectId: w.projectId, title: '草稿预存A+改B入队', goal: '验证原有冻结输入优先' }, USER);
  await w.httpJson('PUT', `/api/tasks/${tPreQ.id}/chat-model`, { selection: A_HIGH });
  w.ledger.addInput(tPreQ.id, '草稿期预存A', USER);
  await w.httpJson('PUT', `/api/tasks/${tPreQ.id}/chat-model`, { selection: B_MED });
  w.ledger.queueTask(tPreQ.id, USER);
  const afterPreQ = await w.httpJson('GET', `/api/tasks/${tPreQ.id}/chat-model`);
  assert.deepEqual(afterPreQ.body.worker_effect, {
    scope: 'next_input',
    queued_round: { selection: A_HIGH, input_count: 1, source: 'input', locked: true },
  });
  await w.httpJson('POST', `/api/tasks/${tPreQ.id}/inputs`, { text: '入队后追加B' });

  // Run all 3 queue tasks to completion and verify exact rounds and single input delivery.
  w.ledger.setPause(false, USER);
  for (const [task, expected] of [
    [tDefQ, [[B_MED, ['默认入队后首条B']], [A_HIGH, ['第二条A']]]],
    [tExpQ, [[A_HIGH, []], [B_MED, ['显式入队后追加B']]]],
    [tPreQ, [[A_HIGH, ['草稿期预存A']], [B_MED, ['入队后追加B']]]],
  ] as const) {
    for (let i = 0; i < expected.length; i++) {
      const run = await until(() => w.ledger.listRuns(task.id)[i], `${task.title} R${i + 1}`);
      await until(() => w.ledger.getRun(run.id).state === 'running', `${task.title} R${i + 1} running`);
      const node = w.inspectNodeReceipt(run.id);
      assert.deepEqual(node.worker_model, expected[i]![0]);
      assert.deepEqual(node.pending_inputs, expected[i]![1]);
      await w.finishRun(run.id);
    }
    await until(() => w.ledger.getTask(task.id).state === 'ready', `${task.title} ready`);
    const inputs = w.ledger.listInputs(task.id);
    assert.ok(inputs.every((inp) => inp.state === 'attached' && inp.run_id !== null));
    assert.equal(new Set(inputs.map((inp) => inp.run_id)).size, inputs.length, `${task.title} each input consumed once`);
  }

  // Helper to create a held task after 1 failed run.
  async function createHeldTask(title: string) {
    w.ledger.setPause(true, USER);
    const task = w.ledger.createTask({ projectId: w.projectId, title, goal: '验证人工恢复' }, USER);
    w.ledger.queueTask(task.id, USER);
    w.ledger.setPause(false, USER);
    const r1 = await until(() => w.ledger.listRuns(task.id)[0], `${title} R1`);
    await until(() => w.ledger.getRun(r1.id).state === 'running', `${title} R1 running`);
    await w.finishRun(r1.id, { fail: true });
    await until(() => w.ledger.getTask(task.id).state === 'held', `${title} held`);
    w.ledger.setPause(true, USER);
    return task;
  }

  // 4a. Explicit manual resume (A/high, no pre-existing input) -> change to B -> append B before launch -> R2 stays locked A/high, R3 runs B.
  const tExpRes = await createHeldTask('显式恢复A+启动前追加B');
  await w.httpJson('PUT', `/api/tasks/${tExpRes.id}/chat-model`, { selection: A_HIGH });
  w.ledger.resumeTask(tExpRes.id, USER);
  await w.httpJson('PUT', `/api/tasks/${tExpRes.id}/chat-model`, { selection: B_MED });
  const beforeExpRes = await w.httpJson('GET', `/api/tasks/${tExpRes.id}/chat-model`);
  assert.deepEqual(beforeExpRes.body.worker_effect, {
    scope: 'next_input',
    queued_round: { selection: A_HIGH, input_count: 0, source: 'resume', locked: true },
  });
  await w.httpJson('POST', `/api/tasks/${tExpRes.id}/inputs`, { text: '显式恢复后追加B' });
  const afterExpRes = await w.httpJson('GET', `/api/tasks/${tExpRes.id}/chat-model`);
  assert.deepEqual(afterExpRes.body.worker_effect, {
    scope: 'next_input',
    queued_round: { selection: A_HIGH, input_count: 0, source: 'resume', locked: true },
  });

  // 4b. Pre-existing frozen input i0(A/high) while held -> change to B -> resumeTask -> append B -> pre-existing i0 governs without extra empty B round.
  const tPreRes = await createHeldTask('挂起预存A+改B恢复');
  await w.httpJson('PUT', `/api/tasks/${tPreRes.id}/chat-model`, { selection: A_HIGH });
  w.ledger.addInput(tPreRes.id, '挂起前预存A', USER);
  await w.httpJson('PUT', `/api/tasks/${tPreRes.id}/chat-model`, { selection: B_MED });
  w.ledger.resumeTask(tPreRes.id, USER);
  const afterPreRes = await w.httpJson('GET', `/api/tasks/${tPreRes.id}/chat-model`);
  assert.deepEqual(afterPreRes.body.worker_effect, {
    scope: 'next_input',
    queued_round: { selection: A_HIGH, input_count: 1, source: 'input', locked: true },
  });
  await w.httpJson('POST', `/api/tasks/${tPreRes.id}/inputs`, { text: '恢复后追加B' });

  // 4c. Default manual resume (null, no pre-existing input, locked=false) -> change to B -> append B before launch -> R2 adopts B in 1 run.
  const tDefRes = await createHeldTask('默认恢复+启动前追加B');
  w.ledger.resumeTask(tDefRes.id, USER);
  await w.httpJson('PUT', `/api/tasks/${tDefRes.id}/chat-model`, { selection: B_MED });
  const beforeDefRes = await w.httpJson('GET', `/api/tasks/${tDefRes.id}/chat-model`);
  assert.deepEqual(beforeDefRes.body.worker_effect, {
    scope: 'next_input',
    queued_round: { selection: null, input_count: 0, source: 'resume', locked: false },
  });
  await w.httpJson('POST', `/api/tasks/${tDefRes.id}/inputs`, { text: '默认恢复后首条B' });
  const afterDefRes = await w.httpJson('GET', `/api/tasks/${tDefRes.id}/chat-model`);
  assert.deepEqual(afterDefRes.body.worker_effect, {
    scope: 'next_input',
    queued_round: { selection: B_MED, input_count: 1, source: 'input', locked: true },
  });

  w.ledger.setPause(false, USER);
  for (const [task, expected] of [
    [tExpRes, [[A_HIGH, []], [B_MED, ['显式恢复后追加B']]]],
    [tPreRes, [[A_HIGH, ['挂起前预存A']], [B_MED, ['恢复后追加B']]]],
    [tDefRes, [[B_MED, ['默认恢复后首条B']]]],
  ] as const) {
    for (let i = 0; i < expected.length; i++) {
      // Index i + 1 because R1 was the initial failed run that put the task in held.
      const run = await until(() => w.ledger.listRuns(task.id)[i + 1], `${task.title} R${i + 2}`);
      await until(() => w.ledger.getRun(run.id).state === 'running', `${task.title} R${i + 2} running`);
      const node = w.inspectNodeReceipt(run.id);
      assert.deepEqual(node.worker_model, expected[i]![0]);
      assert.deepEqual(node.pending_inputs, expected[i]![1]);
      await w.finishRun(run.id);
    }
    await until(() => w.ledger.getTask(task.id).state === 'ready', `${task.title} ready`);
    const inputs = w.ledger.listInputs(task.id);
    assert.ok(inputs.every((inp) => inp.state === 'attached' && inp.run_id !== null));
    assert.equal(new Set(inputs.map((inp) => inp.run_id)).size, inputs.length, `${task.title} each input consumed once`);
  }
});

test('HTTP resume survives a pre-start retry and delivers the approval before a different frozen follow-up exactly once', async (t) => {
  const w = await setupWorld(t);
  const { ledger, remote, httpJson } = w;
  ledger.setPause(true, USER);
  const { id } = ledger.createTask({ projectId: w.projectId, title: '恢复后撤回启动', goal: '核对答复与补充' }, USER);
  ledger.queueTask(id, USER);
  ledger.holdTask(id, '暂缓', USER);
  const path = `/api/tasks/${id}`;
  const picker = path + '/chat-model';
  assert.equal((await httpJson('POST', path + '/resume', { model_selection: A_HIGH, expected_model_version: 0 })).status, 200);
  assert.equal((await httpJson('PUT', picker, { selection: B_MED, expected_model_version: 1 })).status, 200);
  const later = await httpJson('POST', path + '/inputs', { text: '仅补充一次', expected_model_version: 2 });
  assert.equal(later.status, 201);
  assert.deepEqual((await httpJson('GET', path)).body.queued_round,
    { source: 'resume', selection: A_HIGH, locked: true, input_count: 0 });

  // Cross the pause epoch after createRun but before the remote can receive start.
  const release = remote.hold('upload');
  try {
    ledger.setPause(false, USER);
    await until(() => remote.called('upload'), '上传恢复轮');
    ledger.setPause(true, USER);
  } finally {
    release();
  }
  const [first] = ledger.listRuns(id);
  assert.ok(first);
  await until(() => ledger.getRun(first.id).state === 'ended', '启动前撤回');
  assert.equal(JSON.parse(ledger.getRun(first.id).error_json!).lost.basis, 'not_started');
  assert.equal(remote.called('start.sh'), 0);
  const withdrawn = w.inspectNodeReceipt(first.id);
  assert.deepEqual(withdrawn.worker_model, A_HIGH);
  assert.deepEqual(withdrawn.pending_inputs, []);
  const retry = await httpJson('GET', picker);
  assert.deepEqual(retry.body.selection, B_MED);
  assert.deepEqual(retry.body.worker_effect, {
    scope: 'next_input', queued_round: { source: 'retry', selection: A_HIGH, locked: true, input_count: 0 },
  });

  async function running(index: number, selection: typeof A_HIGH | typeof B_MED, texts: string[]) {
    const run = await until(() => ledger.listRuns(id)[index], `建轮 ${index + 1}`);
    await until(() => ledger.getRun(run.id).state === 'running', `启动 ${index + 1}`);
    const node = w.inspectNodeReceipt(run.id);
    assert.deepEqual(node.worker_model, selection);
    assert.equal(node.tier_parsed?.model, selection.model);
    assert.equal(node.tier_parsed?.effort, selection.effort);
    assert.equal(node.tier_file_on_node?.model, selection.model);
    assert.equal(node.tier_file_on_node?.effortLevel, selection.effort);
    assert.deepEqual(node.pending_inputs, texts);
    assert.equal(remote.called('start.sh', run.id), 1);
    return run.id;
  }
  ledger.setPause(false, USER);
  const retried = await running(1, A_HIGH, []);
  await w.finishRun(retried, { waiting: true });
  ledger.setPause(true, USER);
  const [approval] = ledger.listApprovals(id);
  assert.ok(approval);
  const answerPath = `/api/approvals/${approval.id}/answer`;
  assert.equal((await httpJson('PUT', picker, { selection: A_HIGH, expected_model_version: 2 })).status, 200);
  const answer = await httpJson('POST', answerPath, { answers: ['是'], expected_model_version: 3 });
  assert.equal(answer.status, 200);
  const accepted = ledger.listInputs(id).find(i => i.id === answer.body.input_id);
  assert.ok(accepted);
  assert.deepEqual(JSON.parse(accepted.text), [{ question: '继续吗？', answer: '是' }]);
  assert.equal((await httpJson('POST', answerPath, { answers: ['否'], expected_model_version: 3 })).status, 409);
  const cleared = await httpJson('PUT', picker, { selection: null, expected_model_version: 3 });
  assert.equal(cleared.status, 200);
  assert.equal(cleared.body.selection, null);
  assert.deepEqual(cleared.body.worker_effect, {
    scope: 'next_input', queued_round: { source: 'approval', selection: A_HIGH, locked: true, input_count: 1 },
  });
  ledger.setPause(false, USER);
  const answered = await running(2, A_HIGH, [accepted.text]);
  await w.finishRun(answered);
  const followed = await running(3, B_MED, ['仅补充一次']);
  await w.finishRun(followed);
  assert.equal(ledger.getTask(id).state, 'ready');
  assert.deepEqual(ledger.listInputs(id).map(i => [i.id, i.run_id]), [[later.body.id, followed], [answer.body.input_id, answered]]);
  assert.equal(remote.called('start.sh'), 3);
});
