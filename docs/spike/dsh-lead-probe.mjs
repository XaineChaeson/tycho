// Real dsh CLI, disposable home and loopback-only model/MCP fixtures.
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { dshAdapter } from '../../adapters/dsh.ts';

const [cli] = process.argv.slice(2);
if (cli === '--echo-mcp') {
  for await (const line of createInterface({ input: process.stdin })) {
    const { id, method, params } = JSON.parse(line);
    if (id === undefined) continue;
    const result = {
      initialize: { protocolVersion: params?.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'probe', version: '1' } },
      'tools/list': { tools: [{ name: 'echo', description: 'Echo a probe word', inputSchema: { type: 'object', properties: { word: { type: 'string' } }, required: ['word'] } }] },
      'tools/call': { content: [{ type: 'text', text: params?.arguments?.word }] },
    }[method];
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result: result ?? {} }) + '\n');
  }
  process.exit(0);
}
assert(cli, 'Pass the path of the installed dsh CLI');
const home = mkdtempSync(join(tmpdir(), 'tycho-dsh-lead-'));
const cwd = join(home, 'work');
mkdirSync(cwd);
const env = {
  PATH: process.env.PATH,
  HOME: home,
  USERPROFILE: home,
  DSH_HOME: join(home, '.dsh'),
  DSH_AGENTS_HOME: join(home, '.agents'),
  DEEPSEEK_API_KEY: 'probe-placeholder',
};
const children = new Set();
const requests = [];
const marker = 'TYCHO-DISPOSABLE-184';
let responseMode = 'first';
let held;
const usage = { input_tokens: 10, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };

function sse(res, type, payload) {
  res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...payload })}\n\n`);
}
function startResponse(res, model) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  sse(res, 'message_start', {
    message: { id: 'msg_probe', type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage },
  });
}
function finishText(res, text) {
  sse(res, 'content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
  sse(res, 'content_block_delta', { index: 0, delta: { type: 'text_delta', text } });
  finishResponse(res, 'end_turn');
}
function finishResponse(res, reason) {
  sse(res, 'content_block_stop', { index: 0 });
  sse(res, 'message_delta', { delta: { stop_reason: reason, stop_sequence: null }, usage: { output_tokens: 5 } });
  sse(res, 'message_stop', {});
  res.end();
}

const gateway = createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = JSON.parse(Buffer.concat(chunks).toString());
  const tools = body.tools?.map(({ name }) => name) ?? [];
  const previous = JSON.stringify(body.messages.slice(0, -1));
  const input = JSON.stringify(body.messages);
  requests.push({
    mode: responseMode, model: body.model, effort: body.output_config?.effort ?? null, tools: tools.sort(),
    previousMarker: previous.includes(marker), mcpResult: input.includes('TYCHO-ECHO-241'),
  });
  if (typeof responseMode === 'number') {
    res.writeHead(responseMode, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ type: 'error', error: { message: 'Request denied by the provider' } }));
    return;
  }
  startResponse(res, body.model);
  if (responseMode === 'hold') {
    held.resolve({ closed: once(res, 'close') });
    return;
  }
  if (responseMode === 'tool' && !input.includes('TYCHO-ECHO-241')) {
    const name = tools.find((tool) => tool.endsWith('__echo'));
    if (name) {
      sse(res, 'content_block_start', { index: 0, content_block: { type: 'tool_use', id: 'tool_probe', name, input: {} } });
      sse(res, 'content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: '{"word":"TYCHO-ECHO-241"}' } });
      finishResponse(res, 'tool_use');
      return;
    }
  }
  finishText(res, responseMode === 'first' ? marker : previous.includes(marker) ? 'history observed' : 'history missing');
});
gateway.listen(0, '127.0.0.1');
await once(gateway, 'listening');

const line = join(home, 'line.yml');
const tier = join(home, 'tier.yml');
const reported = {};
const version = execFileSync(cli, ['--version'], { encoding: 'utf8', env, timeout: 12000 }).trim();
const provider = 'deepseek-official';
// Keep the existing provider patch and replace just the endpoint and retry policy for the probe.
const lineText = dshAdapter.provider.config({ line: 'official' }).text
  .replace('https://api.deepseek.com/anthropic', `http://127.0.0.1:${gateway.address().port}`)
  + '    retryPolicy:\n      mode: normal\n      maxRetries: 0\n';
writeFileSync(line, lineText);
const sdkLine = join(home, 'sdk-line.yml');
writeFileSync(sdkLine, lineText.slice(lineText.indexOf('- id: llm-deepseek')));

function rpc(profile) {
  const patches = profile === 'acp' ? ['--patch', tier, '--patch', line] : ['--patch', sdkLine];
  const profileEnv = profile === 'acp' ? env : { ...env, DSH_HOME: join(home, profile) };
  const child = spawn(cli, ['--profile', profile, ...patches], { cwd, env: profileEnv, stdio: ['pipe', 'pipe', 'pipe'] });
  children.add(child);
  child.once('exit', () => children.delete(child));
  const stderr = [];
  child.stderr.on('data', (chunk) => stderr.push(chunk));
  child.stdin.on('error', () => {});
  const pending = new Map();
  let seq = 0;
  const close = once(child, 'close');
  close.catch(() => {});
  const rejectPending = (err) => {
    for (const { reject } of pending.values()) reject(err);
    pending.clear();
  };
  child.once('error', rejectPending);
  child.once('close', () => rejectPending(new Error(`${profile} exited: ${Buffer.concat(stderr).toString().slice(-1500).replaceAll(home, '<probe>')}`)));
  createInterface({ input: child.stdout }).on('line', (line) => {
    const message = JSON.parse(line);
    if (!message.method) {
      pending.get(message.id)?.resolve(message.result ?? { error: message.error });
      pending.delete(message.id);
    }
  });
  const send = (message) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  return {
    notify: (method, params) => send({ method, params }),
    async call(method, params) {
      const id = ++seq;
      const result = Promise.withResolvers();
      pending.set(id, result);
      send({ id, method, params });
      const timeout = setTimeout(() => result.reject(new Error(`No answer to ${profile} ${method}`)), 12000);
      try {
        return await result.promise;
      } finally {
        clearTimeout(timeout);
        pending.delete(id);
      }
    },
    async close() {
      child.stdin.end();
      const timeout = setTimeout(() => child.kill('SIGKILL'), 5000);
      try {
        const [code, signal] = await close;
        return { code, signal };
      } finally {
        clearTimeout(timeout);
      }
    },
  };
}

const echo = {
  name: 'probe', command: process.execPath, args: [fileURLToPath(import.meta.url), '--echo-mcp'], env: [],
};
const initAcp = async (client) => {
  const result = await client.call('initialize', { protocolVersion: 1, clientCapabilities: {} });
  assert(result.agentCapabilities, JSON.stringify(result));
  return result;
};
const prompt = (client, sessionId, text = 'Run only the probe.') =>
  client.call('session/prompt', { sessionId, prompt: [{ type: 'text', text }] });
const choice = (session) => session.configOptions.find(({ id }) => id === 'model');
const statuses = [401, 402, 429];
let headlessSessionRef;
const worker = async (mode) => {
  responseMode = mode;
  const turn = { prompt: mode === 'first' ? `Remember ${marker}.` : 'Run only the probe.', workdir: cwd, tier: { kind: 'content', text: 'probe' }, tierPath: tier, linePath: line };
  const launch = headlessSessionRef && mode === 'resume'
    ? dshAdapter.resume({ ...turn, sessionRef: headlessSessionRef }) : dshAdapter.launch(turn);
  const child = spawn(cli, launch.argv.slice(1), { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], signal: AbortSignal.timeout(12000) });
  children.add(child);
  const closed = once(child, 'close');
  const stdout = [];
  child.stdout.on('data', (chunk) => stdout.push(chunk));
  child.stderr.resume();
  const [code] = await closed;
  children.delete(child);
  const output = Buffer.concat(stdout).toString();
  const result = dshAdapter.result(output, code, '');
  headlessSessionRef = result.sessionRef;
  const final = output.trim().split('\n').map(JSON.parse).find(({ type }) => type === 'final');
  assert(final, 'Expected a native final record');
  return { exit: code, final: { ...final, sessionId: '<probe-session>' }, error: result.error?.kind };
};

try {
  // Start with an empty tier and choose a different advertised model without a hardcoded name.
  writeFileSync(tier, '[]\n');
  let client = rpc('acp');
  const initialized = await initAcp(client);
  const workspace = { cwd, mcpServers: [echo] };
  const initial = await client.call('session/new', workspace);
  const defaultOption = choice(initial);
  const alternatives = defaultOption.options.find(({ group }) => group === provider).options;
  const preferred = alternatives.find(({ value }) => value !== defaultOption.currentValue);
  assert(preferred, 'Need two advertised models on the loopback provider');
  const model = JSON.parse(preferred.value)[1];
  assert(model.length);
  await client.close();
  writeFileSync(tier, `- id: agent-default-model\n  config:\n    provider: ${provider}\n    model: ${JSON.stringify(model)}\n    reasoningEffort: high\n`);

  client = rpc('acp');
  await initAcp(client);
  const session = await client.call('session/new', workspace);
  const { sessionId } = session;
  const select = (configId, value) => client.call('session/set_config_option', { sessionId, configId, value });
  const modelAck = await select('model', preferred.value);
  const effortAck = await select('reasoning_effort', 'high');
  reported.acp = {
    capabilities: initialized.agentCapabilities,
    reportsTools: ['tools', 'mcpServers', 'availableTools'].some((key) => key in session || key in initialized),
    tierAloneSelectsModel: choice(session).currentValue === preferred.value,
    modelAcknowledged: choice(modelAck).currentValue === preferred.value,
    effortAcknowledged: effortAck.configOptions.find(({ id }) => id === 'reasoning_effort')?.currentValue === 'high',
    first: await prompt(client, sessionId, `Remember ${marker}.`),
  };
  responseMode = 'tool';
  reported.acp.mcp = await prompt(client, sessionId);
  responseMode = 'hold';
  held = Promise.withResolvers();
  const pending = prompt(client, sessionId);
  const socket = await Promise.race([held.promise, pending]);
  assert(socket.closed, JSON.stringify(socket));
  reported.acp.concurrent = await prompt(client, sessionId, 'A second prompt while the first is in flight.');
  // Deadline in the client, after positive evidence the provider request is in flight.
  await delay(100);
  client.notify('session/cancel', { sessionId });
  reported.acp.cancel = await pending;
  reported.acp.upstreamClosed = await Promise.race([socket.closed.then(() => true), delay(1000, false)]);
  responseMode = 'after-cancel';
  reported.acp.afterCancel = await prompt(client, sessionId);
  reported.acp.exit = await client.close();

  client = rpc('acp');
  await initAcp(client);
  const resumed = await client.call('session/resume', { ...workspace, sessionId });
  reported.acp.resume = { modelPreserved: choice(resumed).currentValue === preferred.value };
  responseMode = 'resumed';
  reported.acp.resume.turn = await prompt(client, sessionId);
  reported.acp.errors = {};
  for (const status of statuses) {
    responseMode = status;
    reported.acp.errors[status] = await prompt(client, sessionId);
  }
  await client.close();

  reported.headless = { first: await worker('first'), resume: await worker('resume'), errors: {} };
  for (const status of statuses) reported.headless.errors[status] = await worker(status);

  for (const profile of ['sdk', 'sdk-minimal']) {
    client = rpc(profile);
    const initialized = await client.call('initialize', { cwd, provider, model, reasoningEffort: 'high' });
    assert(initialized.serverInfo, JSON.stringify(initialized));
    const sessionId = 'probe-sdk';
    const contentBlocks = [{ type: 'text', text: 'Run only the probe.' }];
    responseMode = 'hold';
    held = Promise.withResolvers();
    const admission = await client.call('session/prompt', { sessionId, contentBlocks });
    assert(admission.messageId, JSON.stringify(admission));
    const socket = await Promise.race([held.promise, delay(3000)]);
    assert(socket, 'SDK model request did not reach the loopback gateway');
    const cancel = await client.call('session/cancel', { sessionId });
    const stillOpen = await Promise.race([socket.closed.then(() => false), delay(100, true)]);
    const exit = await client.close();
    reported[profile] = { initialized, promptAcknowledged: true, cancel, stillOpen, exit };
  }

  // Report only model equality, public tool names and captured status fields, never headers or prompts.
  console.log(JSON.stringify({
    version, ...reported,
    requests: requests.map(({ model: observed, ...request }) => ({ ...request, selectedModel: observed === model })),
  }, null, 2));
} finally {
  gateway.closeAllConnections();
  gateway.close();
  for (const child of children) child.kill('SIGKILL');
  rmSync(home, { recursive: true, force: true });
}
