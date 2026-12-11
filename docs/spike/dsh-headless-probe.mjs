// Run from the Tycho root on macOS or Linux. All model and MCP traffic uses loopback.
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';

const cli = process.argv[2];
assert(cli, 'Pass the absolute path of a dsh executable.');
const repo = process.cwd();
const { dshAdapter } = await import(pathToFileURL(join(repo, 'adapters/dsh.ts')).href);
const home = mkdtempSync(join(tmpdir(), 'tycho-headless-probe-'));
const cwd = join(home, 'workspace');
mkdirSync(cwd);
const env = {
  HOME: home, USERPROFILE: home, PATH: process.env.PATH,
  DSH_HOME: join(home, '.dsh'), DSH_AGENTS_HOME: join(home, '.agents'),
  DEEPSEEK_API_KEY: 'test-only-placeholder',
};
const log = join(home, 'commits.jsonl');
const protectedFile = join(cwd, 'blocked.txt');
const nativeFile = join(cwd, 'controller.txt');
const version = execFileSync(cli, ['--version'], { env, cwd, encoding: 'utf8', timeout: 12000 }).trim();
const dump = execFileSync(cli, ['--profile', 'headless', '--dump-default-config'], {
  env, cwd, encoding: 'utf8', timeout: 12000,
});
const model = /^- id: agent-default-model\n[\s\S]*?^    model: ([^\n]+)$/m.exec(dump)?.[1];
assert(model, 'The shipped default model is missing from the composition.');
const savedTurns = [];
const active = new Set();
const plans = new Map();
const prompts = new Map();

const count = () => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').length : 0;
function sse(res, type, payload) {
  res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...payload })}\n\n`);
}
function modelAnswer(res, model, caseName, tool, text = 'PROBE-OK') {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  sse(res, 'message_start', { message: {
    id: 'msg_probe', type: 'message', role: 'assistant', model, content: [], stop_reason: null,
    stop_sequence: null, usage: { input_tokens: 12, output_tokens: 0 },
  } });
  sse(res, 'content_block_start', { index: 0, content_block: tool
    ? { type: 'tool_use', id: 'call_' + caseName, name: tool.name, input: {} } : { type: 'text', text: '' } });
  sse(res, 'content_block_delta', { index: 0, delta: tool
    ? { type: 'input_json_delta', partial_json: JSON.stringify(tool.args) } : { type: 'text_delta', text } });
  sse(res, 'content_block_stop', { index: 0 });
  sse(res, 'message_delta', { delta: { stop_reason: tool ? 'tool_use' : 'end_turn' }, usage: { output_tokens: 4 } });
  sse(res, 'message_stop', {});
  res.end();
}
function json(res, status, payload) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(payload));
}

const server = createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = JSON.parse(Buffer.concat(chunks).toString() || '{}');
  if (req.url.startsWith('/tools/')) {
    const name = /^Bearer probe-turn-([a-z_]+)$/.exec(req.headers.authorization ?? '')?.[1];
    const scoped = plans.get(name);
    if (!scoped || scoped.revoked) {
      json(res, 403, { error: 'fixture turn token revoked' });
      return;
    }
    if (req.url === '/tools/list') {
      json(res, 200, { tools: [{
        name: 'mark', description: 'Record a disposable marker',
        inputSchema: { type: 'object', properties: { turn: { type: 'string' } }, required: ['turn'], additionalProperties: false },
      }] });
      return;
    }
    const plan = scoped;
    if (body.name !== 'mark' || body.arguments?.turn !== name) {
      json(res, 403, { error: 'fixture tool refused' });
      return;
    }
    appendFileSync(log, JSON.stringify({ turn: body.arguments.turn }) + '\n');
    plan.commit.resolve();
    if (plan.holdTool) return;
    json(res, 200, { content: [{ type: 'text', text: 'MARKER-COMMITTED' }] });
    return;
  }
  const history = JSON.stringify(body.messages);
  const labels = [...history.matchAll(/PROBE_CASE_([a-z_]+)/g)];
  const plan = prompts.get(labels.at(-1)?.[1]);
  if (!plan) {
    json(res, 400, { error: { message: 'missing test case in gateway' } });
    return;
  }
  const tools = body.tools?.map(({ name }) => name).sort() ?? [];
  plan.requests.push({
    tools,
    historyHasSeed: history.includes('PROBE-SESSION-SEED'),
    historyHasKilledInput: history.includes('PROBE_CASE_term') || history.includes('PROBE_CASE_kill'),
    historyHasToolCall: history.includes('mcp__tycho__mark'),
    historyHasToolResult: history.includes('MARKER-COMMITTED'),
    earlierRequests: labels.slice(0, -1).map(match => match[1]),
    steerMarkerSeen: history.includes('PROBE-LIVE-STEER'),
    toolResultBlocks: body.messages.flatMap(({ content }) => Array.isArray(content)
      ? content.filter(({ type }) => type === 'tool_result').map(({ is_error, content }) => ({
        error: is_error === true, content: JSON.stringify(content).slice(0, 400).replaceAll(home, '<probe>'),
      })) : []),
  });
  plan.arrived.resolve();
  if (plan.holdModel && plan.requests.length === 1) return;
  const status = plan.status ?? (plan.quotaAfterTool && plan.requests.length > 1 ? 402 : null);
  if (status) {
    json(res, status, { type: 'error', error: { message: 'Request denied by the provider' } });
    return;
  }
  modelAnswer(res, body.model, labels.at(-1)[1], plan.requests.length === 1 ? plan.tool : undefined, plan.reply);
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');

const url = `http://127.0.0.1:${server.address().port}`;
const tier = join(home, 'tier.yml');
const line = join(home, 'line.yml');
const mute = join(home, 'mute.yml');
writeFileSync(tier, `- id: agent-default-model\n  config:\n    provider: deepseek-official\n    model: ${model}\n    reasoningEffort: off\n- id: session-title-llm\n  disabled: true\n`);
const officialURL = 'https://api.deepseek.com/anthropic';
const officialLine = dshAdapter.provider.config({ line: 'official' }).text;
assert(officialLine.includes(officialURL), 'The probe cannot redirect the official gateway to loopback.');
writeFileSync(line, officialLine.replaceAll(officialURL, url)
  + '    retryPolicy:\n      mode: normal\n      maxRetries: 0\n');
const mcpText = `- insert:
  - id: probe-mcp
    name: '@deepseek-ai/dsh-mcp-client'
    config:
      serverName: tycho
      transport: stdio
      command: ${JSON.stringify(process.execPath)}
      args: [${JSON.stringify(join(repo, 'service/tools-proxy.ts'))}]
      env:
        TYCHO_TOOLS_URL: ${JSON.stringify(url)}
        TYCHO_TOOLS_TOKEN: "probe-turn-@TURN@"
      failOnStartupError: true
      startupTimeoutMs: 1500
      reconnect:
        enabled: false
`;
writeFileSync(mute, [...dump.matchAll(/^- id: (tool-[\w-]+|mcp-resources)$/gm)]
  .map(([, id]) => id)
  .filter((id) => !id.startsWith('tool-executor-'))
  .map(id => `- id: ${id}\n  disabled: true\n`)
  .join(''));

function signalGroup(child, signal) {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, signal);
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
  }
}
function deadline(promise, label, ms = 12000) {
  let timer;
  const expired = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`Timeout: ${label}`)), ms); });
  return Promise.race([promise, expired]).finally(() => clearTimeout(timer));
}
function launch(name, opts = {}) {
  const plan = { ...opts, revoked: opts.forbiddenCatalog === true, requests: [], arrived: Promise.withResolvers(), commit: Promise.withResolvers() };
  plans.set(name, plan);
  const promptName = opts.sameInputAs ?? name;
  prompts.set(promptName, plan);
  const turn = {
    prompt: `PROBE_CASE_${promptName}`, workdir: cwd, permissionMode: opts.permission ?? 'read-only',
    tier: { kind: 'content', text: 'probe' }, tierPath: tier, linePath: line, sessionRef: opts.sessionRef,
  };
  const { argv } = opts.sessionRef ? dshAdapter.resume(turn) : dshAdapter.launch(turn);
  const config = join(home, name + '-mcp.yml');
  const text = opts.absentMcp ? mcpText.replace(process.execPath, join(home, 'missing-program')) : mcpText;
  writeFileSync(config, text.replace('@TURN@', name));
  const overlay = [config, ...(opts.native ? [] : [mute])].flatMap(path => ['--patch', path]);
  const jsonIndex = argv.indexOf('--json');
  argv.splice(jsonIndex, 0, ...overlay);
  const child = spawn(cli, argv.slice(1), { cwd, env, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
  active.add(child);
  child.stdin.on('error', () => {});
  const closed = once(child, 'close');
  closed.catch(() => {});
  const rows = [];
  const stderr = [];
  createInterface({ input: child.stdout }).on('line', line => rows.push(JSON.parse(line)));
  child.stderr.on('data', chunk => stderr.push(chunk));
  return {
    child, plan,
    async finish() {
      const [code, signal] = await deadline(closed, name);
      signalGroup(child, 'SIGKILL');
      active.delete(child);
      const final = rows.find(({ type }) => type === 'final');
      const sessionRef = rows.find(({ type }) => type === 'session')?.sessionId;
      const out = rows.map(row => JSON.stringify(row)).join('\n') + '\n';
      const reason = final?.reason;
      const sanitize = (text) => text.replaceAll(home, '<probe>').replace(/session-[a-f0-9-]{36}/g, '<session>');
      const diagnostics = sanitize(Buffer.concat(stderr).toString());
      const err = diagnostics.slice(-1200);
      const startupRecord = rows.find(row => row.type === 'error');
      const result = dshAdapter.result(out, code, err);
      savedTurns.push({
        name, code, signal, requests: plan.requests, phaseSequence: rows.map(row => row.phase ?? row.type),
        terminal: reason?.kind ?? null, error: reason?.error?.code ?? null, resultKind: result.error?.kind ?? null,
        beforeWork: result.error?.beforeWork ?? null, toolResults: rows.filter(row => row.type === 'tool_result')
          .map(({ status, error }) => ({ status, error })),
        ...(!final && code !== null ? { refused: typeof startupRecord?.message === 'string' ? sanitize(startupRecord.message) : err } : {}),
        ...((opts.absentMcp || opts.forbiddenCatalog) ? {
          mcpDiagnostics: diagnostics.split('\n').filter(line => /probe-mcp|fixture turn token revoked/i.test(line)).slice(0, 4),
        } : {}),
      });
      return { sessionRef, result };
    },
  };
}
const run = (name, opts) => launch(name, opts).finish();
const mark = turn => ({ name: 'mcp__tycho__mark', args: { turn } });
const write = file_path => ({ name: 'write', args: { file_path, content: 'probe contents' } });

try {
  const seed = await run('seed', { reply: 'PROBE-SESSION-SEED' });
  assert(seed.sessionRef, 'Missing seed session');
  await run('allowed', { sessionRef: seed.sessionRef, tool: mark('allowed') });
  await run('missing', { absentMcp: true });
  await run('catalog_denied', { forbiddenCatalog: true });
  await run('denied_mcp', { tool: { name: 'mcp__tycho__forbidden', args: {} } });
  await run('denied_builtin', { tool: write(protectedFile) });
  await run('sandbox', { native: true, tool: write(protectedFile) });
  assert(!existsSync(protectedFile), 'The read-only fixture was modified');
  await run('controller', { native: true, permission: 'danger-full-access', tool: write(nativeFile) });

  const effects = { readOnlyFileWritten: existsSync(protectedFile), controllerFileWritten: existsSync(nativeFile) };
  for (const [name, signal] of [['term', 'SIGTERM'], ['kill', 'SIGKILL']]) {
    const started = launch(name, { sessionRef: seed.sessionRef, tool: mark(name), holdTool: true });
    await deadline(started.plan.commit.promise, name + ' MCP commit');
    const before = count();
    started.plan.revoked = true;
    const lateCall = () => fetch(url + '/tools/call', {
      method: 'POST', headers: { authorization: `Bearer probe-turn-${name}` },
      body: JSON.stringify({ name: 'mark', arguments: { turn: name } }),
    });
    const revocation = await lateCall();
    assert.equal(revocation.status, 403);
    signalGroup(started.child, signal);
    await started.finish();
    await run(name + '_resume', { sessionRef: seed.sessionRef });
    const afterResume = await lateCall();
    assert.equal(afterResume.status, 403);
    effects[name] = {
      committedBeforeStop: before, committedAfterResume: count(),
      lateCallStatus: revocation.status, lateCallAfterResume: afterResume.status,
    };
  }
  const held = launch('serial_first', { sessionRef: seed.sessionRef, holdModel: true });
  await deadline(held.plan.arrived.promise, 'first process owns session');
  held.child.stdin.write(JSON.stringify({
    type: 'control_request', request_id: 'probe-steer', request: { subtype: 'steer', text: 'PROBE-LIVE-STEER' },
  }) + '\n');
  held.child.stdin.write(JSON.stringify({
    type: 'control_request', request_id: 'probe-interrupt', request: { subtype: 'interrupt' },
  }) + '\n');
  const parallel = launch('serial_second', { sessionRef: seed.sessionRef });
  const parallelDone = parallel.finish();
  let overlap;
  try {
    const result = await deadline(Promise.race([
      parallelDone.then(() => 'exited'),
      parallel.plan.arrived.promise.then(() => 'provider overlap'),
    ]), 'concurrent resume', 3500);
    overlap = result;
  } catch {
    overlap = 'still waiting while first held';
  }
  const firstAliveAfterControls = held.child.exitCode === null && held.child.signalCode === null;
  signalGroup(held.child, 'SIGTERM');
  await held.finish();
  await parallelDone;
  await run('serial_resume', { sessionRef: seed.sessionRef });

  for (const [name, status] of [['auth', 401], ['quota', 402], ['rate', 429]]) {
    await run(name, { sessionRef: seed.sessionRef, status });
  }
  await run('quota_replay', { sessionRef: seed.sessionRef, sameInputAs: 'quota' });
  await run('quota_after_tool', { sessionRef: seed.sessionRef, tool: mark('quota_after_tool'), quotaAfterTool: true });
  await run('after_failures', { sessionRef: seed.sessionRef });
  console.log(JSON.stringify({
    version, effects: { ...effects, finalCommits: count() }, overlap, firstAliveAfterControls, turns: savedTurns,
  }, null, 2));
} finally {
  for (const child of active) signalGroup(child, 'SIGKILL');
  server.closeAllConnections();
  server.close();
  rmSync(home, { recursive: true, force: true });
}
