// Real CLI acceptance for a disposable Host and node. The production adapter stays disabled.
import './guard.ts';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { connect, createServer as createRelay, type Socket } from 'node:net';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dshAdapter } from '../adapters/dsh.ts';
import { enableCandidate } from './dsh-candidate.ts';
import { DSH_LEAD_COMMAND } from '../adapters/dsh-lead.ts';
import { previewWindowsShim } from '../scripts/dsh-lead-preview.ts';
import { signIn, stage, until } from './stage.ts';

const cli = process.env.TYCHO_TEST_DSH_LEAD_CLI;
const entry = process.env.TYCHO_TEST_DSH_LEAD_ENTRY;
const windows = process.platform === 'win32';
const actor = { actor: 'test' };
const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082', 'hex');

test('patched native dsh uses normal settings and chat for all four placement/scope combinations', {
  skip: entry === undefined && cli === undefined,
}, async t => {
  const dsh = entry ?? cli!;
  assert(existsSync(dsh));
  const argv = entry ? [process.execPath, entry] : [dsh];
  let closePeer: (() => Promise<void>) | undefined;
  t.after(async () => { await closePeer?.(); });
  const { start, project, dataDir } = stage(t, {});
  const bin = join(dataDir, 'bin');
  mkdirSync(bin);
  if (windows) {
    assert(entry, 'Windows requires the native JS entry');
    writeFileSync(join(bin, 'dsh-fixture.mjs'), `import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
if (process.env.DSH_HOME && process.argv[3] === 'acp') {
  writeFileSync(join(process.env.DSH_HOME, '..', 'fixture-pid'), String(process.pid));
}
const { runCli } = await import(${JSON.stringify(pathToFileURL(dsh).href)}); await runCli();\n`);
    for (const command of ['dsh', DSH_LEAD_COMMAND]) {
      writeFileSync(join(bin, command + '.cmd'), previewWindowsShim('dsh-fixture.mjs'));
    }
  } else {
    const executable = argv.map(each => "'" + each.replaceAll("'", "'\"'\"'") + "'").join(' ');
    for (const command of ['dsh', DSH_LEAD_COMMAND]) {
      writeFileSync(join(bin, command), `#!/bin/sh\nif [ -n "$DSH_HOME" ] && [ "$2" = acp ]; then\n  echo $$ > "\${DSH_HOME%/*}/fixture-pid"\nfi\nexec ${executable} "$@"\n`, { mode: 0o700 });
    }
  }
  process.env.PATH = bin + delimiter + process.env.PATH;
  assert.equal(dshAdapter.canRoute, false);


  const requests: { text: string; tools: string[]; model: string }[] = [];
  let failOnce = false;
  let hold = false;
  let incoming = Promise.withResolvers<void>();
  let heldClosed = false;
  let releaseHold: (() => void) | undefined;
  let mode: 'normal' | 'read' | 'repeat' | 'replay' | 'denied' | 'quota' | 'rate' | 'drop-before' | 'drop-after' = 'normal';
  const model = 'lead-fixture-route';
  const homeGateway = createServer(async (req, res) => {
    if (req.method !== 'POST') {
      res.writeHead(404).end();
      return;
    }
    const parts = [];
    for await (const chunk of req) parts.push(chunk);
    const body = JSON.parse(Buffer.concat(parts).toString()) as {
      messages: { role: string; content: unknown }[]; tools: { name: string }[]; model: string;
    };
    const text = JSON.stringify(body.messages);
    const tools = (body.tools ?? []).map(({ name }) => name);
    requests.push({ text, tools, model: body.model });
    if (hold) {
      const held = Promise.withResolvers<boolean>();
      releaseHold = () => held.resolve(true);
      res.once('close', () => { heldClosed = true; held.resolve(false); });
      incoming.resolve();
      if (!await held.promise) return;
    } else {
      incoming.resolve();
    }
    if (failOnce && text.includes('temporary outage')) {
      failOnce = false;
      res.writeHead(503, { 'content-type': 'application/json' })
        .end(JSON.stringify({ type: 'error', error: { type: 'overloaded_error', message: 'service unavailable' } }));
      return;
    }
    if (mode === 'quota' || mode === 'rate') {
      res.writeHead(mode === 'quota' ? 402 : 429, { 'content-type': 'application/json', 'retry-after': '1' })
        .end(JSON.stringify({ type: 'error', error: { type: mode === 'quota' ? 'insufficient_quota' : 'rate_limit_error',
          message: mode === 'quota' ? 'insufficient_quota' : 'rate limit exceeded' } }));
      return;
    }
    const toolResults = body.messages.filter(({ role, content }) => role === 'user' && JSON.stringify(content).includes('tool_result'));
    const last = body.messages.at(-1);
    const existing = toolResults.flatMap(({ content }) => Array.isArray(content)
      ? content.filter(block => typeof block === 'object' && block?.type === 'tool_result') : []);
    const prefix = mode + '_';
    const count = existing.filter(block => String(block.tool_use_id).startsWith(prefix)).length;
    const tool = fixtureTool(mode, text, count, join(dataDir, 'outside.txt'));
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const event = (type: string, value: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...value })}\n\n`);
    event('message_start', { message: { id: 'probe', type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null,
      usage: { input_tokens: 100, output_tokens: 0 } } });
    const answer = JSON.stringify(last).includes('first-seed') ? 'saved-seed-answer' : 'native-dsh-response';
    event('content_block_start', { index: 0, content_block: tool
      ? { type: 'tool_use', id: prefix + count, name: tool.name, input: {} } : { type: 'text', text: '' } });
    event('content_block_delta', { index: 0, delta: tool
      ? { type: 'input_json_delta', partial_json: JSON.stringify(tool.args) } : { type: 'text_delta', text: answer } });
    event('content_block_stop', { index: 0 });
    event('message_delta', { delta: { stop_reason: tool ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 6 } });
    event('message_stop', {});
    res.end();
  });
  homeGateway.listen(0, '127.0.0.1');
  await once(homeGateway, 'listening');
  t.after(() => { homeGateway.closeAllConnections(); homeGateway.close(); });
  const address = homeGateway.address();
  assert(address && typeof address !== 'string');
  const port = address.port;
  const provider = (id: string) => ({ line: 'custom', api: 'anthropic-messages', baseURL: `http://127.0.0.1:${port}/${id}`,
    models: [{ id, image: true, efforts: ['high', 'max'] }, { id: id + '-alternate', image: true, efforts: ['high', 'max'] }] });
  const lines = [provider(model), provider(model + '-second')];
  const restore = enableCandidate(lines);
  t.after(() => { restore(); });
  const tierText = (id: string) => `- id: agent-default-model\n  config:\n    provider: tycho\n    model: ${id}\n    reasoningEffort: high\n`;

  await t.test('refuses a prompt before any model request if MCP cannot start', { timeout: 60_000 }, async () => {
    // A failed child MCP connection may not result in a prompt with an empty tool list.
    const readinessHome = join(dataDir, 'readiness');
    mkdirSync(readinessHome);
    const mcpConfigPath = join(readinessHome, 'bridge.json');
    const plan = dshAdapter.lead!.buildLaunch({
      argv, cwd: readinessHome, managedHome: readinessHome, token: 'synthetic', model, baseUrl: provider(model).baseURL,
      access: 'readonly', marker: 'test', prompt: 'Disposable test', tools: ['get_project'], env: process.env,
      settingsPath: '', mcpConfigPath, proxy: { command: join(readinessHome, 'missing-mcp'), args: [], env: {} },
    });
    writeFileSync(mcpConfigPath, JSON.stringify(plan.config));
    const blocked = spawn(plan.command, plan.args, { env: plan.env, stdio: ['pipe', 'pipe', 'ignore'] });
    t.after(() => { if (blocked.exitCode === null) blocked.kill('SIGKILL'); });
    const blockedResult = once(blocked, 'close');
    let blockedOutput = '';
    blocked.stdout.on('data', chunk => { blockedOutput += chunk.toString(); });
    blocked.stdin.on('error', () => {});
    blocked.stdin.write(JSON.stringify({ type: 'user', message: { content: [{ type: 'text', text: 'must stay unsent' }] } }) + '\n');
    assert.deepEqual(await blockedResult, [1, null]);
    assert.equal(requests.length, 0);
    assert.equal(blockedOutput, '');
  });

  let cut: { before: boolean; fired: PromiseWithResolvers<void> } | undefined;
  function disconnect(actions: string[], before: boolean) {
    if (!cut || cut.before !== before || !actions.includes('task.create')) return;
    const fault = cut;
    cut = undefined;
    const marker = service.ledger.currentContext(pid)!.marker;
    const nativePid = Number(readFileSync(join(dataDir, 'router', `router-home-${marker}`, 'fixture-pid'), 'utf8'));
    assert(nativePid > 1);
    // Both synchronous transaction hooks precede the HTTP response, even on Windows.
    process.kill(nativePid, 'SIGKILL');
    fault.fired.resolve();
    if (before) throw new Error('fixture stopped before task commit');
  }
  const service = await start({ reportedExecutors: undefined, ledgerHooks: {
    beforeCommit: actions => disconnect(actions, true),
    afterCommit: actions => disconnect(actions, false),
  } }, { settings: { 'node.commandTimeoutMs': 10_000, 'quota.readStaleMs': 0 } });
  const ui = await signIn(service);
  async function createAccount(name: string, selectedModel: string) {
    const create = await ui.post('/api/accounts', {
      name, executor: 'dsh', credential: 'fixture-' + selectedModel,
      provider: provider(selectedModel), tiers: { standard: { kind: 'content', text: tierText(selectedModel) } },
    });
    assert.equal(create.status, 201);
    return (await create.json() as { account: { id: string } }).account.id;
  }
  const account = await createAccount('Isolated dsh native lead', model);
  const pid = project(service);
  const bind = (path: string, body: object) => fetch(ui.base + path, {
    method: 'PUT', headers: { Cookie: ui.cookie, Origin: ui.base, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const projectEndpoint = '/api/projects/' + pid;
  async function say(text: string, lead?: string, attachment?: string) {
    const response = await ui.post('/api/messages', { text, project_id: pid, ...(lead ? { lead_id: lead } : {}),
      ...(attachment ? { attachment_ids: [attachment] } : {}) });
    assert.equal(response.ok, true);
    return (await response.json() as { id: string }).id;
  }
  const state = (id: string) => until(() => {
    const row = service.ledger.getMessage(id);
    return row.state === 'processed' || row.state === 'unverified' ? row.state : false;
  }, 'dsh settles ' + service.ledger.getMessage(id).text);
  let leadId = '';
  let nextAccount = '';
  let link: Awaited<ReturnType<typeof interruptibleLink>>;
  const sideEndpoint = projectEndpoint + '/side-ask';
  const messages = () => service.ledger.listMessages({ projectId: pid, limit: 100 }).map(row => row.id);
  let priorId = '';
  await t.test('Host root preserves history, images, side asks and queued input', { timeout: 60_000 }, async () => {
    const claudeMessage = await say('Prior Claude answer');
    assert.equal(await state(claudeMessage), 'processed');
    const priorTask = service.ledger.createTask({
      projectId: pid, title: 'Unfinished Claude handover', goal: 'Record the pending acceptance',
    }, { actor: 'router', messageId: claudeMessage });
    const previous = service.ledger.currentContext(pid)!;
    assert(previous.session_ref);

    const selected = { account, tier: 'standard' };
    const result = await bind(projectEndpoint, { router: selected });
    assert.equal(result.status, 200, await result.text());

    const seed = await say('first-seed');
    assert.equal(await state(seed), 'processed');
    const first = service.ledger.currentContext(pid)!;
    assert(first.session_ref);
    assert.equal(first.segment_id, previous.segment_id);
    assert.notEqual(first.session_ref, previous.session_ref);
    assert(requests[0]?.text.includes('回复：Prior Claude answer'));
    assert(requests[0]?.text.includes(priorTask.id));
    assert.equal(await state(await say('remember earlier input')), 'processed');
    assert.equal(service.ledger.currentContext(pid)?.session_ref, first.session_ref);
    assert(requests.at(-1)?.text.includes('saved-seed-answer'));
    assert(requests.every(req => req.model === model && req.tools.length > 0 && req.tools.every(name => name.startsWith('mcp__tycho__'))));

    const upload = await fetch(ui.base + projectEndpoint + '/files', {
      method: 'POST', headers: { Cookie: ui.cookie, Origin: ui.base, 'Content-Type': 'image/png', 'X-File-Name': 'fixture.png' },
      body: png,
    });
    assert.equal(upload.status, 201);
    const { file } = await upload.json() as { file: { id: string } };
    const withImage = await say('read the attached image', undefined, file.id);
    assert.equal(await state(withImage), 'processed');
    assert(requests.at(-1)?.text.includes(png.toString('base64')));
    assert(!JSON.stringify(service.ledger.routerTurnTrace(pid, withImage, null)).includes(png.toString('base64')));

    const beforeSideAsk = requests.length;
    assert.equal((await ui.post(sideEndpoint, { question: 'wrong scope', lead_id: 'missing' })).status, 404);
    assert.equal(requests.length, beforeSideAsk);
    const beforeMessages = messages();
    const sideAsk = await ui.post(sideEndpoint, { question: 'root-side-only', quote: { excerpt: 'root quote' },
      history: [{ role: 'user', text: 'prior side question' }] });
    assert.equal(sideAsk.status, 200);
    const resultSide = await sideAsk.json() as { executor: string; answer: string };
    assert.equal(resultSide.executor, 'dsh');
    assert.equal(resultSide.answer, 'native-dsh-response');
    assert.deepEqual(messages(), beforeMessages);
    assert.equal(service.ledger.currentContext(pid)?.session_ref, first.session_ref);
    assert.equal(requests.length, beforeSideAsk + 1);
    const sideRequest = requests.at(-1)!;
    assert.deepEqual(sideRequest.tools, []);
    assert.equal(sideRequest.model, model);
    for (const part of ['root-side-only', 'root quote', 'prior side question', 'read the attached image', priorTask.id]) {
      assert(sideRequest.text.includes(part), part);
    }
    const busyStart = requests.length;

    hold = true;
    incoming = Promise.withResolvers();
    const original = await say('keep the original native turn');
    await incoming.promise;
    const queued = await say('queue this message while dsh is busy');
    assert.equal(service.ledger.getMessage(queued).state, 'received');
    hold = false;
    releaseHold?.();
    assert.equal(await state(original), 'processed');
    assert.equal(await state(queued), 'processed');
    const busyRequests = requests.slice(busyStart);
    assert.equal(busyRequests.length, 2);
    assert(!busyRequests[0]!.text.includes('queue this message'));
    assert.equal(busyRequests[1]!.text.split('queue this message').length, 2);
    assert(!busyRequests.some(r => r.text.includes('root-side-only')));

    priorId = priorTask.id;
    const receipt = service.ledger.routerReceipts([seed]).get(seed);
    assert.equal(receipt?.confirmed.model, model);
    assert.equal(receipt?.requested.effort, 'high');
    assert.equal(receipt?.confirmed.effort, 'high');
  });

  await t.test('Host scopes preserve grants and receipts across account changes', { timeout: 60_000 }, async () => {
    assert(priorId);
    const leadResponse = await ui.post(projectEndpoint + '/leads', { name: 'Fixture domain', charter: 'Observe test data',
      router_account: account, router_tier: 'standard' });
    assert.equal(leadResponse.status, 201);
    const { lead } = await leadResponse.json() as { lead: { id: string } };
    leadId = lead.id;
    assert.equal(await state(await say('first host lead', lead.id)), 'processed');
    assert(service.ledger.currentContext(pid, lead.id)?.session_ref);

    mode = 'denied';
    assert.equal(await state(await say('ask-denied')), 'processed');
    assert(!existsSync(join(dataDir, 'outside.txt')));
    assert(requests.at(-1)?.text.includes('denied_0'));
    mode = 'repeat';
    const repeated = await say('ask-repeat');
    assert.equal(await state(repeated), 'processed');
    assert.equal(service.ledger.listTasks({ projectId: pid }).filter(task => task.title === 'Probe task').length, 1);
    const calls = service.ledger.routerTurnTrace(pid, repeated, null).calls.filter(call => call.name === 'create_task');
    assert.equal(calls.length, 2);
    assert(calls.every(call => call.receipt_confirmed && call.result_state === 'returned'));
    assert(!requests.at(-1)?.text.includes('tycho.dev/call-id'));
    mode = 'normal';

    hold = true;
    incoming = Promise.withResolvers();
    const cancelled = await say('cancel-in-flight');
    await incoming.promise;
    assert.equal((await ui.post('/api/interrupt', { project_id: pid })).status, 200);
    assert.equal(await state(cancelled), 'unverified');
    hold = false;
    assert.equal(await state(await say('after-cancel')), 'processed');

    const beforeSwitch = service.ledger.currentContext(pid)!;
    const nextModel = model + '-second';
    nextAccount = await createAccount('Second dsh lead', nextModel);
    assert.equal((await bind(projectEndpoint, { router: { account: nextAccount, tier: 'standard' } })).status, 200);
    const switchStart = requests.length;
    assert.equal(await state(await say('first after replacing account and model')), 'processed');
    const switched = service.ledger.currentContext(pid)!;
    assert.equal(switched.segment_id, beforeSwitch.segment_id);
    assert.notEqual(switched.session_ref, beforeSwitch.session_ref);
    assert.equal(requests[switchStart]?.model, nextModel);
    for (const remembered of ['ask-repeat', 'native-dsh-response', 'Probe task']) {
      assert(requests[switchStart]?.text.includes(remembered), 'first native input should include ' + remembered);
    }

    const scopedTask = service.ledger.createTask({ projectId: pid, leadId, title: 'domain material', goal: 'scope check' }, actor);
    const beforeLeadSide = messages();
    const leadSession = service.ledger.currentContext(pid, leadId)?.session_ref;
    mode = 'denied';
    const sideStart = requests.length;
    const scoped = await ui.post(sideEndpoint, { question: 'ask-denied side only', lead_id: leadId });
    assert.equal(scoped.status, 200);
    assert.deepEqual(messages(), beforeLeadSide);
    assert.equal(service.ledger.currentContext(pid, leadId)?.session_ref, leadSession);
    const leadRequests = requests.slice(sideStart);
    assert(leadRequests.length >= 2);
    assert(leadRequests.at(-1)?.text.includes('denied_0'));
    assert(!existsSync(join(dataDir, 'outside.txt')));
    for (const req of leadRequests) {
      assert.equal(req.model, model);
      assert.deepEqual(req.tools, []);
      assert(req.text.includes(scopedTask.id) && req.text.includes('first host lead'));
      assert(!req.text.includes(priorId) && !req.text.includes('first after replacing'));
    }
    mode = 'normal';
  });

  await t.test('restart resumes the native session and a transient failure retries only through the ledger', async () => {
    const previous = service.ledger.currentContext(pid)!;
    await service.session.restart();
    assert.equal(await state(await say('continue after restart')), 'processed');
    assert.equal(service.ledger.currentContext(pid)?.session_ref, previous.session_ref);
    assert(requests.at(-1)?.text.includes('first after replacing'));
    failOnce = true;
    const id = await say('temporary outage');
    assert.equal(await state(id), 'processed');
    assert.equal(failOnce, false);
    assert.equal(service.ledger.getMessage(id).attempt_seq, 2);
    assert.equal(service.ledger.listMessages({ projectId: pid, limit: 100 })
      .filter(row => row.direction === 'out' && row.external_id === 'reply:' + id && row.final).length, 1);
    assert.equal(service.ledger.routerReceipts([id]).get(id)?.confirmed.model, model + '-second');
  });

  await t.test('native process loss before commit and after commit before receipt', { timeout: 60_000 }, async () => {
    const tasks = () => service.ledger.listTasks({ projectId: pid });
    for (const failure of ['drop-before', 'drop-after'] as const) {
      const afterCommit = failure === 'drop-after';
      mode = failure;
      const fired = Promise.withResolvers<void>();
      cut = { before: !afterCommit, fired };
      const input = await say(failure + '-commit');
      await fired.promise;
      mode = 'normal';
      assert.equal(await state(input), 'unverified');
      assert.equal(tasks().filter(task => task.title === 'After commit').length, Number(afterCommit));
      const call = service.ledger.routerTurnTrace(pid, input, null).calls.find(row => row.name === 'create_task');
      assert(call);
      assert.equal(call.committed.filter(change => change.action === 'task.create').length, Number(afterCommit));
      assert.equal(call.receipt_confirmed, false);
      assert.equal(service.ledger.quotaRetryUsed(input), false);
    }
    mode = 'replay';
    const replay = await say('retry the committed operation');
    assert.equal(await state(replay), 'processed');
    assert.equal(tasks().filter(task => task.title === 'After commit').length, 1);
    const replayed = service.ledger.routerTurnTrace(pid, replay, null).calls.find(call => call.name === 'create_task');
    assert(replayed?.receipt_confirmed);
    assert.deepEqual(replayed.committed, []);
    mode = 'normal';
  });

  assert(leadId && nextAccount);
  await t.test('managed scopes resume and cancel through the registered node', { timeout: 60_000 }, async () => {
    const machineToken = 'b'.repeat(64);
    const nodeId = 'fixture-dsh-node';
    const machine = service.ledger.joinMachine({
      id: 'isolated-node', host: 'isolated-node', nodeId,
      tokenHash: createHash('sha256').update(machineToken).digest('hex'), platform: process.platform, source: null, ephemeral: false,
    }, actor);
    link = await interruptibleLink(service.port);
    const node = spawn(process.execPath, [fileURLToPath(new URL('./dsh-lead-node-fixture.mjs', import.meta.url))], {
      stdio: ['pipe', 'ignore', 'pipe'],
    });
    node.stderr.on('data', chunk => t.diagnostic(chunk.toString().trim()));
    const exited = once(node, 'close');
    closePeer = async () => {
      link.open();
      node.stdin.end();
      try { await exited; } finally { link.close(); }
    };
    node.stdin.write(JSON.stringify({
      lines, dataDir: join(dataDir, 'node-test'), origin: link.origin, token: machineToken,
      facts: { node_id: nodeId, name: machine.id, platform: process.platform, hostname: machine.id },
    }) + '\n');
    await until(() => service.nodes.connected(machine.id) && service.nodes.supportsLeadTurns(machine.id), 'isolated node connected');
    const placement = { placement_mode: 'machine', placement_machines: [machine.uid] };
    assert.equal((await bind(projectEndpoint, placement)).status, 200);
    assert.equal((await bind(projectEndpoint + '/leads/' + leadId, placement)).status, 200);
    const remoteTurn = await say('remote root', undefined);
    assert.equal(await state(remoteTurn), 'processed');
    mode = 'read';
    const remoteLead = await say('remote lead', leadId);
    assert.equal(await state(remoteLead), 'processed');
    assert(service.ledger.routerTurnTrace(pid, remoteLead, null).calls.some(call => call.name === 'get_project' && call.receipt_confirmed));
    mode = 'normal';
    assert.equal(service.ledger.currentContext(pid)?.host_machine_uid, machine.uid);
    assert.equal(service.ledger.currentContext(pid, leadId)?.host_machine_uid, machine.uid);
    const remote = service.ledger.currentContext(pid)!;
    assert.equal(await state(await say('remote root continue')), 'processed');
    assert.equal(service.ledger.currentContext(pid)?.session_ref, remote.session_ref);
  });

  await t.test('the chat picker changes only the next managed turn and retains the original topic', async () => {
    const current = service.ledger.currentContext(pid)!;
    const choose = (selected: string | null) => bind(projectEndpoint + '/chat-model', {
      topic: current.segment_id, selection: selected ? { executor: 'dsh', model: selected, effort: 'max' } : null,
    });
    assert.equal((await choose('undeclared')).status, 400);
    const inherited = model + '-second';
    for (const selected of [inherited + '-alternate', null]) {
      const result = await choose(selected);
      assert.equal(result.status, 200, await result.text());
      const id = await say(selected ? 'switch in this chat' : 'follow this login again');
      assert.equal(await state(id), 'processed');
      const receipt = service.ledger.routerReceipts([id]).get(id);
      assert.equal(receipt?.requested.model, selected ?? inherited);
      assert.equal(receipt?.confirmed.model, selected ?? inherited);
      assert.equal(receipt?.requested.effort, selected ? 'max' : 'high');
      assert.equal(receipt?.confirmed.effort, selected ? 'max' : 'high');
      assert.equal(requests.at(-1)?.model, selected ?? inherited);
      assert.equal(service.ledger.currentContext(pid)?.segment_id, current.segment_id);
      assert(requests.at(-1)?.text.includes('remote root continue'));
    }
  });

  await t.test('cancelling one managed scope closes its native request', { timeout: 60_000 }, async () => {
    for (const scope of [null, leadId]) {
      hold = true;
      heldClosed = false;
      incoming = Promise.withResolvers();
      const active = await say('cancel a managed dsh turn', scope ?? undefined);
      await incoming.promise;
      const stopped = await ui.post('/api/interrupt', { project_id: pid, lead_id: scope });
      assert.equal(stopped.ok, true);
      assert.deepEqual(await stopped.json(), { interrupted: true });
      assert.equal(await state(active), 'unverified');
      assert.equal(service.ledger.routerTurnTrace(pid, active, null).exchanges.at(-1)?.outcome, 'interrupted');
      await until(() => heldClosed, 'managed dsh closes the cancelled provider request');
      hold = false;
      assert.equal(await state(await say('after managed dsh cancel', scope ?? undefined)), 'processed');
    }

  });

  await t.test('a cut node link checks the same turn on reconnect and cannot certify a stop at timeout', { timeout: 60_000 }, async () => {
    assert(link);
    const holdTurn = async (label: string) => {
      hold = true;
      heldClosed = false;
      incoming = Promise.withResolvers();
      const id = await say(label);
      await incoming.promise;
      return id;
    };
    const stop = () => ui.post('/api/interrupt', { project_id: pid, lead_id: null });
    const reconnect = await holdTurn('link cut and resume original native reply');
    const beforeCut = requests.length;
    link.cut();
    await until(() => service.session.status().projects.some(row => row.project_id === pid
      && row.lead_id == null && row.remote_status_unknown), 'Host needs to verify the cut link');
    assert.equal(heldClosed, false);
    link.open();
    releaseHold?.();
    assert.equal(await state(reconnect), 'processed');
    assert.equal(requests.length, beforeCut, 'the original input was not replayed');

    const cancelled = await holdTurn('cancel and reconnect before the stop deadline');
    link.cut();
    assert.equal((await stop()).status, 200);
    link.open();
    assert.equal(await state(cancelled), 'unverified');
    assert(heldClosed);
    assert.equal(service.ledger.routerTurnTrace(pid, cancelled, null).exchanges.at(-1)?.outcome, 'interrupted');

    const expired = await holdTurn('cancel and stay disconnected until timeout');
    link.cut();
    assert.equal((await stop()).status, 200);
    assert.equal(await state(expired), 'unverified');
    const exchange = service.ledger.routerTurnTrace(pid, expired, null).exchanges.at(-1);
    assert.equal(exchange?.outcome, 'failed');
    assert.match(exchange?.output ?? '', /待核实/);
    assert.equal(heldClosed, false, 'the provider request is still open');
    link.open();
    await until(() => heldClosed, 'reconnect stops only the expired native turn before closing the node');
    hold = false;
    assert.equal(await state(await say('continue after a lost stop')), 'processed');
    assert.equal(service.ledger.getMessage(expired).state, 'unverified');
    assert.equal(service.ledger.routerTurnTrace(pid, expired, null).exchanges.length, 1);
  });

  await t.test('managed hard quota and transient rate limits settle differently', { timeout: 60_000 }, async () => {
    for (const failure of ['rate', 'quota'] as const) {
      mode = failure;
      const rejected = await say('native provider ' + failure);
      assert.equal(await state(rejected), 'unverified');
      assert.equal(Boolean(service.ledger.loginStates().get(nextAccount)?.rest_until), failure === 'quota');
    }
  });
});

async function interruptibleLink(port: number) {
  const sockets = new Set<Socket>();
  let online = true;
  const relay = createRelay(socket => {
    if (!online) { socket.destroy(); return; }
    const target = connect(port, '127.0.0.1');
    sockets.add(socket);
    socket.on('error', () => target.destroy());
    target.on('error', () => socket.destroy());
    socket.once('close', () => { sockets.delete(socket); target.destroy(); });
    target.once('close', () => socket.destroy());
    socket.pipe(target).pipe(socket);
  });
  relay.listen(0, '127.0.0.1');
  await once(relay, 'listening');
  const address = relay.address();
  assert(address && typeof address !== 'string');
  const cut = () => {
    online = false;
    for (const socket of sockets) socket.destroy();
  };
  return {
    origin: `http://127.0.0.1:${address.port}`,
    cut,
    open() { online = true; },
    close() { cut(); relay.close(); },
  };
}

function fixtureTool(mode: string, text: string, count: number, outside: string): { name: string; args: object } | undefined {
  if (mode === 'repeat' && count < 2 && text.includes('ask-repeat')) {
    return { name: 'mcp__tycho__create_task', args: { title: 'Probe task', goal: 'Probe task goal', operation_key: 'probe-create-v1' } };
  }
  if (count !== 0) return undefined;
  if (((mode === 'drop-before' || mode === 'drop-after') && text.includes(mode + '-commit'))
    || (mode === 'replay' && text.includes('retry the committed operation'))) {
    return { name: 'mcp__tycho__create_task', args: { title: 'After commit', goal: 'Probe commit', operation_key: 'probe-commit-v1' } };
  }
  if (mode === 'read' && text.includes('remote lead')) return { name: 'mcp__tycho__get_project', args: {} };
  if (mode === 'denied' && text.includes('ask-denied')) return { name: 'write', args: { file_path: outside, content: 'bad' } };
}
