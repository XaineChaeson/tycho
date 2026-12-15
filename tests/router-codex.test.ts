// Guards first-message delivery, turn identity, and access to the scoped Tycho MCP.
import './guard.ts';
import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { claudeAdapter } from '../adapters/claude.ts';
import { codexAdapter } from '../adapters/codex.ts';

const env = { ...process.env, CODEX_HOME: '' };

const fake = `
const rl = require('node:readline').createInterface({input:process.stdin});
const send = x => process.stdout.write(JSON.stringify(x)+'\\n');
rl.on('line', line => { const m=JSON.parse(line); if(!m.id)return;
let result={};
if(m.method==='initialize' && (process.argv[2]!=='app-server' || m.params.capabilities?.experimentalApi!==true)) process.exit(4);
if(m.method==='account/login/start') { if (m.params.type!=='apiKey' || m.params.apiKey!=='managed-test-key' || process.env.CODEX_API_KEY || process.env.UNRELATED_SECRET || !process.env.CODEX_HOME || !process.argv.includes('cli_auth_credentials_store=\"ephemeral\"') || !process.argv.includes('model_provider=\"openai\"')) process.exit(6); }
if(m.method==='config/read') result={config:{mcp_servers:JSON.parse('{"other":{"command":"x","tool_timeout_sec":null},"__proto__":{"url":"https://example.invalid"}}')}};
if(m.method==='thread/start'||m.method==='thread/resume') { if(m.params.config.shell_environment_policy.inherit!=='core' || JSON.stringify(m.params.config.shell_environment_policy.exclude)!==JSON.stringify(['CODEX_API_KEY','OPENAI_API_KEY','ANTHROPIC_API_KEY','CLAUDE_CODE_OAUTH_TOKEN']) || (process.env.CODEX_HOME && m.params.config.model_provider!=='openai') || m.params.config.mcp_servers.tycho.required!==true || m.params.config.mcp_servers.tycho.default_tools_approval_mode!=='approve' || m.params.sandbox!=='danger-full-access') process.exit(3); result={thread:{id:'t'},approvalPolicy:'never',sandbox:{type:'dangerFullAccess'},model:'test'}; }
if(m.method==='mcpServerStatus/list') result={data:[{name:'tycho',runtimeStatus:'connected',tools:{hello:{}},toolsError:null},{name:'other',runtimeStatus:'disabled',tools:{}},{name:'__proto__',runtimeStatus:'disabled',tools:{}}],nextCursor:null};
if(m.method==='turn/start') { if(m.params.input[0].text!=='question') process.exit(5); result={turn:{id:'a'}}; send({method:'turn/started',params:{threadId:'t',turn:{id:'old'}}}); send({method:'item/agentMessage/delta',params:{threadId:'t',turnId:'old',delta:'wrong'}}); send({id:m.id,result}); send({method:'item/started',params:{threadId:'t',turnId:'a',item:{type:'agentMessage',id:'a',text:'',phase:'final_answer'}}}); send({method:'item/agentMessage/delta',params:{threadId:'t',turnId:'a',itemId:'a',delta:'hi'}}); send({method:'item/started',params:{threadId:'t',turnId:'a',item:{type:'mcpToolCall',id:'i',server:'tycho',tool:'hello',arguments:{}}}}); return; }
if(m.method==='turn/interrupt') { send({id:m.id,result:{}}); send({method:'item/completed',params:{threadId:'t',turnId:'a',item:{type:'mcpToolCall',id:'i',result:{}}}}); send({method:'item/completed',params:{threadId:'t',turnId:'a',item:{type:'agentMessage',id:'a',phase:'final_answer',text:'hi done'}}}); send({method:'turn/completed',params:{threadId:'t',turn:{id:'a',status:'completed'}}}); return; }
send({id:m.id,result}); });`;

// A failed turn whose `codexErrorInfo` names an outage, a quota or an auth problem, and a
// `turn/start` that is rejected outright: the result line must carry `error_kind` only for the
// outage, and quota/auth must stay ahead of it.
const transient = `
const rl = require('node:readline').createInterface({input:process.stdin});
const send = x => process.stdout.write(JSON.stringify(x)+'\\n');
const mode = process.env.MOCK_CODEX_MODE;
const info = mode === 'turn_transient_other' ? { other: 'stream error: ECONNRESET' }
  : mode === 'turn_transient_flat' ? { httpStatusCode: 503 }
  : mode === 'turn_quota' ? 'usageLimitExceeded'
  : mode === 'turn_auth' ? 'unauthorized'
  : { httpConnectionFailed: { httpStatusCode: 503 } };
rl.on('line', line => { const m=JSON.parse(line); if(!m.id)return;
if(m.method==='initialize') { send({id:m.id,result:{}}); return; }
if(m.method==='thread/start'||m.method==='thread/resume') { send({id:m.id,result:{thread:{id:'t'},model:'test'}}); return; }
if(m.method==='turn/start') {
  if(mode==='turn_start_reject_503'||mode==='turn_start_reject_429') { send({id:m.id,error:{code:mode==='turn_start_reject_503'?503:429,message:'server text must not leak'}}); return; }
  send({id:m.id,result:{turn:{id:'a'}}});
  send({method:'turn/completed',params:{threadId:'t',turn:{id:'a',status:'failed',error:{codexErrorInfo:info}}}});
  return;
}
send({id:m.id,result:{}}); });`;

async function codexTransientRun(mode: string): Promise<{ result: Record<string, any>; stderr: string }> {
  const dir = mkdtempSync(join(tmpdir(), 'router-codex-transient-'));
  const server = join(dir, 'server.cjs');
  const config = join(dir, 'config.json');
  writeFileSync(server, transient);
  writeFileSync(config, JSON.stringify({ localAccess: 'controller', argv: [process.execPath, server], prompt: '', resume: 't', tools: [], mcp: { command: 'proxy', args: [], env: {} } }));
  const child = spawn(process.execPath, ['service/router-codex.ts', '--marker', 'm', '--config', config], { env: { ...env, MOCK_CODEX_MODE: mode }, stdio: ['pipe', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
  try {
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    const read = async () => JSON.parse((await lines.next()).value!);
    child.stdin.write(JSON.stringify({ type: 'user', message: { content: [{ type: 'text', text: 'question' }] } }) + '\n');
    assert.equal((await read()).subtype, 'init');
    return { result: await read(), stderr };
  } finally {
    child.stdin.end();
    await once(child, 'close');
    rmSync(dir, { recursive: true, force: true });
  }
}

test('bridge verifies and translates a resumed turn and interrupt', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'router-codex-'));
  try {
    const server = join(dir, 'server.cjs'); const config = join(dir, 'config.json');
    writeFileSync(server, fake.replace("model:'test'", "model:'test',reasoningEffort:'high'")
      .replace("if(m.method==='thread/start'", "if(m.method==='thread/resume' && (m.params.model!=='test'||m.params.config.model_reasoning_effort!=='high'))process.exit(8);if(m.method==='turn/start' && (m.params.model!=='test'||m.params.effort!=='high'))process.exit(9);if(m.method==='thread/start'"));
    writeFileSync(config, JSON.stringify({ localAccess: 'controller', argv: [process.execPath, server], prompt: 'instructions', resume: 't', model:'test', effort:'high', tools: ['hello'], mcp: { command: 'proxy', args: [], env: {} } }));
    const child = spawn(process.execPath, ['service/router-codex.ts', '--marker', 'm', '--config', config], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    const read = async () => JSON.parse((await lines.next()).value!);
    child.stdin.write(JSON.stringify({ type: 'user', message: { content: [{ type: 'text', text: 'question' }] } }) + '\n');
    const init = await read();
    assert.equal(init.session_id, 't');
    assert.deepEqual([init.model,init.effort],['test','high']);
    assert.equal((await read()).event.delta.text, 'hi');
    assert.equal((await read()).message.content[0].name, 'mcp__tycho__hello');
    child.stdin.write(JSON.stringify({ type: 'control_request', request_id: 'r', request: { subtype: 'interrupt' } }) + '\n');
    const received = [await read(), await read(), await read()];
    assert(received.some(x => x.type === 'control_response' && x.response.subtype === 'success'));
    assert(received.some(x => x.type === 'user' && x.message.content[0].tool_use_id === 'i'));
    assert(received.some(x => x.type === 'result' && x.is_error === true && !x.result.includes('done')));
    child.stdin.end(); await once(child, 'close');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});


test('managed login uses ephemeral RPC credentials and strips child secrets', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'router-managed-'));
  try {
    const server = join(dir, 'server.cjs'); const config = join(dir, 'config.json');
    writeFileSync(server, fake);
    writeFileSync(config, JSON.stringify({ localAccess: 'controller', argv: [process.execPath, server], prompt: '', tools: ['hello'], mcp: { command: 'proxy', args: [], env: {} }, managedHome: join(dir, 'home') }));
    const child = spawn(process.execPath, ['service/router-codex.ts', '--marker', 'm', '--config', config], { env: { ...process.env, CODEX_API_KEY: 'managed-test-key', UNRELATED_SECRET: 'host-secret', CODEX_HOME: '' }, stdio: ['pipe', 'pipe', 'pipe'] });
    let stderr = ''; child.stderr.on('data', chunk => { stderr += chunk; });
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    const init = await lines.next();
    assert.equal(JSON.parse(init.value!).subtype, 'init');
    child.stdin.end(); await once(child, 'close');
    assert(!stderr.includes('managed-test-key'));
    assert(!stderr.includes('host-secret'));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});


test('RPC errors report method and code without server text', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'router-error-'));
  try {
    const server = join(dir, 'server.cjs'); const config = join(dir, 'config.json');
    writeFileSync(server, `require('node:readline').createInterface({input:process.stdin}).on('line', line => { const m=JSON.parse(line); if(m.id) process.stdout.write(JSON.stringify({id:m.id,error:{code:-32602,message:'secret from server'}})+'\\n'); });`);
    writeFileSync(config, JSON.stringify({ localAccess: 'controller', argv: [process.execPath, server], prompt: '', tools: [], mcp: { command: 'proxy', args: [], env: {} } }));
    const child = spawn(process.execPath, ['service/router-codex.ts', '--marker', 'm', '--config', config], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stderr = ''; child.stderr.on('data', chunk => { stderr += chunk; });
    const [code] = await once(child, 'close');
    assert.equal(code, 1);
    assert.match(stderr, /app-server request rejected: initialize \(-32602\)/);
    assert(!stderr.includes('secret from server'));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('bridge refuses mismatched resumed threadId or missing thread id', async () => {
  for (const returnedId of ['wrong-thread', '']) {
    const dir = mkdtempSync(join(tmpdir(), 'router-thread-'));
    try {
      const server = join(dir, 'server.cjs'); const config = join(dir, 'config.json');
      writeFileSync(server, fake.replace("result={thread:{id:'t'},approvalPolicy:'never',sandbox:{type:'dangerFullAccess'},model:'test'}", `result={thread:{id:${JSON.stringify(returnedId)}},approvalPolicy:'never',sandbox:{type:'dangerFullAccess'},model:'test'}`));
      writeFileSync(config, JSON.stringify({ localAccess: 'controller', argv: [process.execPath, server], prompt: '', resume: 't', tools: ['hello'], mcp: { command: 'proxy', args: [], env: {} } }));
      const child = spawn(process.execPath, ['service/router-codex.ts', '--marker', 'm', '--config', config], { env, stdio: ['pipe', 'pipe', 'pipe'] });
      let stdout = '', stderr = ''; child.stdout.on('data', chunk => { stdout += chunk; }); child.stderr.on('data', chunk => { stderr += chunk; });
      const [code] = await once(child, 'close');
      assert.equal(code, 1); assert.equal(stdout, ''); assert.match(stderr, /thread policy verification failed/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
});

test('bridge marks a failed turn whose codexErrorInfo names a transient network condition', async () => {
  for (const mode of ['turn_transient_status', 'turn_transient_flat', 'turn_transient_other'] as const) {
    const { result } = await codexTransientRun(mode);
    assert.equal(result.type, 'result');
    assert.equal(result.is_error, true, mode);
    assert.equal(result.error_kind, 'transient_network', mode);
    assert.equal(result.result, 'Codex transient network error', mode);
  }
});

test('bridge keeps a failed turn quota or auth reading ahead of a transient one', async () => {
  for (const [mode, expected] of [['turn_quota', 'Codex usage limit reached'], ['turn_auth', 'Codex not logged in']] as const) {
    const { result } = await codexTransientRun(mode);
    assert.equal(result.is_error, true, mode);
    assert.equal(result.error_kind, mode === 'turn_quota' ? 'quota' : undefined, mode);
    assert.equal(result.result, expected, mode);
  }
});

test('bridge marks a transient turn/start rejection and keeps quota ahead of it', async () => {
  const transientRejection = await codexTransientRun('turn_start_reject_503');
  assert.equal(transientRejection.result.is_error, true);
  assert.equal(transientRejection.result.error_kind, 'transient_network');
  assert.equal(transientRejection.result.result, 'Codex turn could not start');
  assert.ok(!transientRejection.stderr.includes('server text must not leak'));

  const quotaRejection = await codexTransientRun('turn_start_reject_429');
  assert.equal(quotaRejection.result.is_error, true);
  assert.equal(quotaRejection.result.error_kind, 'rate_limited');
  assert.equal(quotaRejection.result.result, 'Codex temporarily rate limited');
});

test('bridge projects native commandExecution, fileChange, webSearch, and non-Tycho mcpToolCall matching Worker parity while hiding reasoning', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'router-codex-native-'));
  const readCmd = '"C:\\\\WINDOWS\\\\System32\\\\WindowsPowerShell\\\\v1.0\\\\powershell.exe" -Command "Get-Content -Raw -LiteralPath \'synthetic/brief.md\'"';
  const serverScript = `
const rl = require('node:readline').createInterface({ input: process.stdin });
const send = (x) => process.stdout.write(JSON.stringify(x) + '\\n');
const readCmd = ${JSON.stringify(readCmd)};
rl.on('line', (line) => {
  const m = JSON.parse(line);
  if (m.id === undefined) return;
  if (m.method === 'initialize') { send({ id: m.id, result: {} }); return; }
  if (m.method === 'thread/start' || m.method === 'thread/resume') {
    send({ id: m.id, result: { thread: { id: 't-native' }, model: 'test', approvalPolicy: 'never', sandbox: { type: 'dangerFullAccess' } } });
    return;
  }
  if (m.method === 'turn/start') {
    send({ id: m.id, result: { turn: { id: 'turn-1' } } });
    send({ method: 'item/completed', params: { threadId: 't-native', turnId: 'turn-1', item: { id: 'r_1', type: 'reasoning', text: 'HIDDEN_REASONING_MUST_NOT_LEAK' } } });
    send({ method: 'item/agentMessage/delta', params: { threadId: 't-native', turnId: 'turn-1', itemId: 'msg_1', delta: '单一' } });
    send({ method: 'item/started', params: { threadId: 't-native', turnId: 'turn-1', item: { id: 'cmd_read', type: 'commandExecution', command: readCmd, aggregatedOutput: '', exitCode: null, status: 'inProgress' } } });
    send({ method: 'item/completed', params: { threadId: 't-native', turnId: 'turn-1', item: { id: 'cmd_read', type: 'commandExecution', command: readCmd, aggregatedOutput: 'SYNTHETIC_CODEX_READ_BODY', exitCode: 0, status: 'completed' } } });
    send({ method: 'item/started', params: { threadId: 't-native', turnId: 'turn-1', item: { id: 'cmd_fail', type: 'commandExecution', command: 'git diff --stat', aggregatedOutput: '', exitCode: null, status: 'inProgress' } } });
    send({ method: 'item/completed', params: { threadId: 't-native', turnId: 'turn-1', item: { id: 'cmd_fail', type: 'commandExecution', command: 'git diff --stat', aggregatedOutput: 'fatal: err Bearer sk-secret-token-12345678', exitCode: 1, status: 'failed' } } });
    send({ method: 'item/started', params: { threadId: 't-native', turnId: 'turn-1', item: { id: 'cmd_declined', type: 'commandExecution', command: 'echo x > out.txt', aggregatedOutput: '', exitCode: null, status: 'inProgress' } } });
    send({ method: 'item/completed', params: { threadId: 't-native', turnId: 'turn-1', item: { id: 'cmd_declined', type: 'commandExecution', command: 'echo x > out.txt', aggregatedOutput: '', exitCode: null, status: 'declined' } } });
    send({ method: 'item/completed', params: { threadId: 't-native', turnId: 'turn-1', item: { id: 'fc_1', type: 'fileChange', status: 'completed', changes: [{ path: 'a.ts', kind: 'update' }, { path: 'b.ts', kind: 'add' }] } } });
    send({ method: 'item/started', params: { threadId: 't-native', turnId: 'turn-1', item: { id: 'ws_1', type: 'webSearch', query: 'tycho public process' } } });
    send({ method: 'item/completed', params: { threadId: 't-native', turnId: 'turn-1', item: { id: 'ws_1', type: 'webSearch', query: 'tycho public process' } } });
    send({ method: 'item/started', params: { threadId: 't-native', turnId: 'turn-1', item: { id: 'mcp_tycho', type: 'mcpToolCall', server: 'tycho', tool: 'hello', arguments: { ok: true } } } });
    send({ method: 'item/completed', params: { threadId: 't-native', turnId: 'turn-1', item: { id: 'mcp_tycho', type: 'mcpToolCall', server: 'tycho', tool: 'hello', result: { content: [{ type: 'text', text: 'ok' }], _meta: { tycho_receipt: '01M9QWTD8P91DRQMB8EPJBSN5P' } }, error: null, status: 'completed' } } });
    send({ method: 'item/started', params: { threadId: 't-native', turnId: 'turn-1', item: { id: 'mcp_docs', type: 'mcpToolCall', server: 'docs', tool: 'search', arguments: { q: 'x' } } } });
    send({ method: 'item/completed', params: { threadId: 't-native', turnId: 'turn-1', item: { id: 'mcp_docs', type: 'mcpToolCall', server: 'docs', tool: 'search', arguments: { q: 'x' }, result: { content: [{ type: 'text', text: 'EPERM: denied' }] }, error: null, status: 'failed' } } });
    send({ method: 'item/completed', params: { threadId: 't-native', turnId: 'turn-1', item: { id: 'msg_1', phase: 'final_answer', type: 'agentMessage', text: '单一终稿 F' } } });
    send({ method: 'turn/completed', params: { threadId: 't-native', turn: { id: 'turn-1', status: 'completed' } } });
    return;
  }
  send({ id: m.id, result: {} });
});`;
  try {
    const server = join(dir, 'server.cjs');
    const config = join(dir, 'config.json');
    writeFileSync(server, serverScript);
    writeFileSync(config, JSON.stringify({ localAccess: 'controller', argv: [process.execPath, server], prompt: '', tools: ['hello'], mcp: { command: 'proxy', args: [], env: {} } }));
    const child = spawn(process.execPath, ['service/router-codex.ts', '--marker', 'm', '--config', config], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    const rawLines: string[] = [];
    const done = new Promise<void>((resolve) => {
      createInterface({ input: child.stdout }).on('line', (line) => {
        rawLines.push(line);
        try {
          if (JSON.parse(line).type === 'result') resolve();
        } catch { /* ignore */ }
      });
    });
    child.stdin.write(JSON.stringify({ type: 'user', message: { content: [{ type: 'text', text: 'question' }] } }) + '\n');
    await done;
    child.stdin.end();
    await once(child, 'close');

    // Hidden reasoning must never leave the Codex bridge.
    assert.ok(!rawLines.join('\n').includes('HIDDEN_REASONING_MUST_NOT_LEAK'));

    const resultLine = rawLines.map((l) => JSON.parse(l)).find((x) => x.type === 'result');
    assert.equal(resultLine?.is_error, false);
    assert.equal(resultLine?.tool_activity, true);
    assert.equal(resultLine?.result, '单一终稿 F');

    // Tycho MCP receipt metadata must remain intact on the raw tool_result block.
    const tychoResultRaw = rawLines.map((l) => JSON.parse(l)).find((x) => x.type === 'user' && x.message?.content?.[0]?.tool_use_id === 'mcp_tycho');
    assert.equal(tychoResultRaw?.message?.content?.[0]?.content?._meta?.tycho_receipt, '01M9QWTD8P91DRQMB8EPJBSN5P');

    // Parse via claudeAdapter (what Local & Remote Leads ingest) and compare against Worker codexAdapter.parse.
    const leadEvents = rawLines.flatMap((line) => claudeAdapter.parse(line));
    const workerReadStart = codexAdapter.parse(JSON.stringify({
      type: 'item.started',
      item: { id: 'cmd_read', type: 'command_execution', command: readCmd, aggregated_output: '', exit_code: null, status: 'in_progress' },
    }))[0];
    const workerReadEnd = codexAdapter.parse(JSON.stringify({
      type: 'item.completed',
      item: { id: 'cmd_read', type: 'command_execution', command: readCmd, aggregated_output: 'SYNTHETIC_CODEX_READ_BODY', exit_code: 0, status: 'completed' },
    }))[0];
    const workerFailEnd = codexAdapter.parse(JSON.stringify({
      type: 'item.completed',
      item: { id: 'cmd_fail', type: 'command_execution', command: 'git diff --stat', aggregated_output: 'fatal: err Bearer sk-secret-token-12345678', exit_code: 1, status: 'failed' },
    }))[0];
    const workerDeclinedEnd = codexAdapter.parse(JSON.stringify({
      type: 'item.completed',
      item: { id: 'cmd_declined', type: 'command_execution', command: 'echo x > out.txt', aggregated_output: '', exit_code: null, status: 'declined' },
    }))[0];
    const workerFileChangeEnd = codexAdapter.parse(JSON.stringify({
      type: 'item.completed',
      item: { id: 'fc_1', type: 'file_change', status: 'completed', changes: [{ path: 'a.ts', kind: 'update' }, { path: 'b.ts', kind: 'add' }] },
    }))[0];
    const workerWebSearchStart = codexAdapter.parse(JSON.stringify({
      type: 'item.started',
      item: { id: 'ws_1', type: 'web_search', query: 'tycho public process' },
    }))[0];

    assert.deepEqual(leadEvents.find((e) => e.kind === 'tool.start' && e.id === 'cmd_read'), workerReadStart);
    assert.deepEqual(leadEvents.find((e) => e.kind === 'tool.end' && e.id === 'cmd_read'), workerReadEnd);
    assert.deepEqual(leadEvents.find((e) => e.kind === 'tool.end' && e.id === 'cmd_fail'), workerFailEnd);
    assert.deepEqual(leadEvents.find((e) => e.kind === 'tool.end' && e.id === 'cmd_declined'), workerDeclinedEnd);
    assert.deepEqual(leadEvents.find((e) => e.kind === 'tool.end' && e.id === 'fc_1'), workerFileChangeEnd);
    assert.deepEqual(leadEvents.find((e) => e.kind === 'tool.start' && e.id === 'ws_1'), workerWebSearchStart);

    // Non-Tycho MCP call with status='failed' and error=null must mark isError=true and preserve output text.
    const docsEnd = leadEvents.find((e) => e.kind === 'tool.end' && e.id === 'mcp_docs');
    assert.equal(docsEnd?.kind, 'tool.end');
    if (docsEnd?.kind === 'tool.end') {
      assert.equal(docsEnd.isError, true);
      assert.equal(docsEnd.output?.text, 'EPERM: denied');
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

