// A new executor must see the approved words and latest correction on its first command,
// even after losing all process state. The simulated transport never runs a provider CLI.
import './guard.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { stage, until } from './stage.ts';
import { USER, codexTier } from './helpers.ts';

test('Gemini to Codex after a restart: only 继续 is delivered, evidence is bounded and original turns stay put', async (t) => {
  const s = stage(t, {});
  const machine = 'remote';
  const facts = { name: machine, hostname: machine, platform: 'linux', node_id: 'fixture' };
  const model = 'fixture-base';
  const report = {
    at: new Date().toISOString(),
    executors: ['gemini', 'codex'].map((executor) => ({
      executor,
      installed: true,
      logged_in: true,
      version: '9.9.9',
      models: { list: [{ id: model }] },
    })),
  };
  const options = { reportedExecutors: () => report };
  let service = await s.start(options);
  const p = s.project(service);
  const db = service.ledger;
  db.joinMachine(
    {
      id: machine,
      host: machine,
      nodeId: facts.node_id,
      local: false,
      platform: 'linux',
      tokenHash: 'fixture',
      ephemeral: false,
      source: null,
    },
    USER,
  );
  db.putMachineLogin(
    { machine, executor: 'gemini', tiers: { standard: { kind: 'content', text: JSON.stringify({ model }) } } },
    USER,
  );
  db.putMachineLogin({ machine, executor: 'codex', tiers: { standard: codexTier(model) } }, USER);
  db.setProjectPlacement(p, { placement_mode: 'machine', placement_machines: [machine] }, USER);
  const seen: { executor: string; input: string; material: string; resume?: string }[] = [];
  async function deliver(text: string, reply: string) {
    const host = service;
    const abort = new AbortController();
    const poll = (async () => {
      let cursor;
      while (!abort.signal.aborted) {
        const cmd = await host.nodes.poll(
          machine,
          { facts, runs: [], cursor, capabilities: { lead_turns: true, phased_reply: 1 }, executors: report },
          abort.signal,
        );
        if (!cmd) continue;
        cursor = cmd.id;
        if (cmd.kind === 'lead_turn_start') {
          seen.push({
            executor: cmd.executor,
            input: cmd.input_text,
            material: cmd.material_text ?? '',
            resume: cmd.session_ref,
          });
          host.nodes.report(machine, cmd.id, true, { turn_id: cmd.turn_id, started: true, pid: null });
        } else if (cmd.kind === 'lead_turn_status') {
          host.nodes.report(machine, cmd.id, true, {
            turn_id: cmd.turn_id,
            state: 'completed',
            confirmed: { model },
            phased_reply: 1,
            final_text: reply,
            session_ref: 'fixture-session',
          });
        } else host.nodes.report(machine, cmd.id, false, '测试节点');
      }
    })();
    try {
      await until(() => host.nodes.connected(machine), '节点已接入');
      const id = s.say(host, text);
      await until(() => host.ledger.getMessage(id).state === 'processed', '远程回合已完成');
      return id;
    } finally {
      abort.abort();
      await poll;
    }
  }
  db.setRouterModel(p, null, { executor: 'gemini', model }, USER);
  await deliver('请给出蓝色方案', '方案原文，复核蓝色样本后等待批准');
  const old = db.currentSegment(p)!.id;
  db.newTopic(p, USER);
  db.linkTopic(p, null, db.ensureSegment(p).id, old, true, USER);
  db.setRouterModel(p, null, { executor: 'gemini', model }, USER);
  const messageId = await deliver('确认这个方案，更正为绿色样本，先别提交', '已确认，正在核对绿色样本');
  const contextId = db.currentContext(p)!.id;
  for (const id of ['received', 'lost']) {
    db.startRouterCall({
      id,
      projectId: p,
      messageId,
      messageIds: [messageId],
      contextId,
      name: 'create_task',
      request: 'private arguments',
    });
    db.createTask(
      { projectId: p, title: '核对样本 ' + id, goal: '待核实' },
      { actor: 'router', messageId, toolCallId: id },
    );
    if (id === 'received') {
      db.finishRouterCall(id, 'returned', 'private result');
      db.confirmRouterCall(p, messageId, contextId, id);
    }
  }
  const current = db.currentSegment(p)!.id;
  db.setRouterModel(p, null, { executor: 'codex', model }, USER);
  await s.wreck(service);
  service = await s.start(options);
  const id = await deliver('继续', '继续核实，不提交');
  assert.equal(service.ledger.currentSegment(p)?.id, current);
  assert.deepEqual(
    seen.map((x) => x.executor),
    ['gemini', 'gemini', 'codex'],
  );
  const last = seen.at(-1)!;
  assert.ok(!last.resume);
  assert.equal(last.input.split('继续').length, 2);
  assert.match(last.material, /方案原文，复核蓝色样本后等待批准/);
  assert.match(last.material, /更正为绿色样本，先别提交/);
  assert.match(last.material, /正在核对绿色样本/);
  assert.match(last.material, /"receipt":"confirmed"/);
  assert.match(last.material, /"receipt":"unknown"/);
  assert.doesNotMatch(last.material, /private arguments|private result/);
  assert.equal(service.ledger.listTasks({ projectId: p }).length, 2);
  assert.ok(Buffer.byteLength(last.material) <= 64 * 1024);
  const receipt = service.ledger.routerReceipts([id]).get(id);
  assert.equal(receipt?.confirmed.model, model);
  t.diagnostic(
    JSON.stringify({ transport: 'fixture', bytes: Buffer.byteLength(last.material), receipt, starts: seen.length }),
  );
});
