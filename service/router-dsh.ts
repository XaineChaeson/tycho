// The patched ACP process keeps the native session, model requests and tool execution.
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { createInterface } from 'node:readline';
import { dshLeadFailure, dshLeadHandshake, dshLeadReady, dshRecord, dshSideAskReady, dshTurnTools } from '../adapters/dsh-lead.ts';
import { dshCredential } from '../adapters/dsh-provider.ts';
import { hider } from '../runner/redact.ts';
import { parseStrictJson } from '../shared/lead-route.ts';
import { ROUTER_RECEIPT } from '../shared/trajectory.ts';

export interface DshLeadConfig {
  argv: string[];
  cwd?: string | null;
  prompt: string;
  resume?: string;
  tools: string[];
  mcp: { command: string; args: string[]; env: Record<string, string> };
  profile: { provider: string; model: string; effort?: string; image: boolean; patches: string[] };
}

type Result = ReturnType<typeof dshRecord>;

type SideAsk = Pick<DshLeadConfig, 'argv' | 'profile'> & {
  cwd: string;
  question: string;
  env: NodeJS.ProcessEnv;
  limit: number;
  timeoutMs: number;
};

export async function dshSideAsk(config: SideAsk): Promise<string> {
  try {
    return await run(config) ?? '';
  } catch {
    throw new Error('临时追问失败，请检查负责人候选版本与线路');
  }
}

async function run(config: DshLeadConfig | SideAsk): Promise<string | undefined> {
  const side = 'question' in config;
  const env = side ? config.env : process.env;
  const key = env[dshCredential({ provider: { line: 'custom' } }).variable];
  const secrets = [key, side ? undefined : config.mcp.env.TYCHO_TOOLS_TOKEN];
  const hide = hider(secrets);
  const emit = (event: Result) => process.stdout.write(hide(JSON.stringify(event)) + '\n');
  const [command, ...prefix] = config.argv;
  if (!command || !isAbsolute(command) || !config.profile.model || !config.profile.provider || (!side && !config.tools.length)) {
    throw new Error('配置缺少执行器、线路或工具');
  }

  const scratch = mkdtempSync(join(side ? config.cwd : tmpdir(), 'tycho-dsh-lead-'));
  const patch = join(scratch, 'lead.patch.yml');
  // JSON is a YAML subset. Prompt text must be data even if it contains YAML punctuation.
  writeFileSync(patch, JSON.stringify([
    { id: 'hmr', disabled: true },
    { id: 'mcp-resources', disabled: true },
    { id: 'acp', config: { provider: config.profile.provider, model: config.profile.model } },
    { id: 'system-prompt', config: { personaPrefix: side ? 'Read-only side question. No tools.' : config.prompt } },
  ]), { mode: 0o600 });
  const inputs = side ? undefined : createInterface({ input: process.stdin });
  inputs?.pause();
  const patches = config.profile.patches.map((text, index) => {
    const path = join(scratch, `profile-${index}.yml`);
    writeFileSync(path, text, { mode: 0o600 });
    return path;
  });
  const child = spawn(command, [
    ...prefix, '--profile', 'acp',
    ...patches.flatMap(path => ['--patch', path]),
    '--patch', patch,
  ], { cwd: config.cwd ?? process.cwd(), env, stdio: ['pipe', 'pipe', 'pipe'] });
  const stdout = createInterface({ input: child.stdout });
  child.stderr.resume();

  let done = false;
  let id = 0;
  const calls = new Map<number, PromiseWithResolvers<Result>>();
  const send = (frame: Result) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n');
  const rpc = async (method: string, params: Result) => {
    const requestId = ++id;
    const answer = Promise.withResolvers<Result>();
    calls.set(requestId, answer);
    try {
      send({ id: requestId, method, params });
      return await answer.promise;
    } finally {
      calls.delete(requestId);
    }
  };
  function fail(reason: string) {
    done = true;
    for (const call of calls.values()) call.reject(new Error(reason));
    inputs?.close();
  }
  child.stdin.on('error', () => fail('进程输入已关闭'));
  child.once('error', () => fail('进程启动失败'));
  const closed = new Promise<void>(resolve => child.once('close', () => {
    fail('进程退出');
    resolve();
  }));
  let sessionId = '';
  type ActiveTurn = { text: string; tools: ReturnType<typeof dshTurnTools>; pending?: string; interrupted?: string };
  let turn: ActiveTurn | undefined;
  // A credential may straddle two ACP chunks. Keep an unfinished prefix out of the stream.
  function append(active: ActiveTurn, chunk: string, flush = false) {
    const text = hide((active.pending ?? '') + chunk);
    let end = text.length;
    if (!flush) for (const secret of secrets) {
      if (!secret) continue;
      const from = Math.max(0, text.length - secret.length + 1);
      for (let i = text.indexOf(secret[0]!, from); i >= 0 && i < end; i = text.indexOf(secret[0]!, i + 1)) {
        if (secret.startsWith(text.slice(i))) { end = i; break; }
      }
    }
    active.pending = text.slice(end);
    if (end === 0) return;
    const safe = text.slice(0, end);
    active.text += safe;
    emit({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: safe } } });
  }
  stdout.on('line', line => {
    const parsed = parseStrictJson(line);
    if (!parsed.ok) return fail('执行器协议帧无效');
    const frame = dshRecord(parsed.value);
    if (typeof frame.method === 'string') {
      if (frame.id !== undefined) {
        if (frame.method === 'session/request_permission') turn?.tools.deny();
        send(frame.method === 'session/request_permission'
          ? { id: frame.id, result: { outcome: { outcome: 'cancelled' } } }
          : { id: frame.id, error: { code: -32601, message: 'Unsupported client request' } });
        return;
      }
      const params = dshRecord(frame.params);
      if (!turn || frame.method !== 'session/update' || params.sessionId !== sessionId) return;
      const update = dshRecord(params.update);
      const receipt = turn.tools.observe(update);
      if (turn.tools.rejected) return;
      const content = dshRecord(update.content);
      if (update.sessionUpdate === 'agent_message_chunk' && content.type === 'text' && typeof content.text === 'string') {
        if (side) {
          turn.text += content.text.slice(0, config.limit - turn.text.length);
          return;
        }
        append(turn, content.text);
      } else if (side) {
        return;
      } else if (update.sessionUpdate === 'tool_call') {
        emit({ type: 'assistant', message: {
          content: [{ type: 'tool_use', id: update.toolCallId, name: update.title }],
        } });
      } else if (update.sessionUpdate === 'tool_call_update' && (update.status === 'completed' || update.status === 'failed')) {
        emit({ type: 'user', message: { content: [{
          type: 'tool_result', tool_use_id: update.toolCallId, is_error: update.status === 'failed',
          ...(typeof receipt === 'string' ? { content: { _meta: { [ROUTER_RECEIPT]: receipt } } } : {}),
        }] } });
      }
      return;
    }
    const waiter = typeof frame.id === 'number' ? calls.get(frame.id) : undefined;
    if (Object.hasOwn(frame, 'result') === Object.hasOwn(frame, 'error')) waiter?.reject(new Error('执行器没有唯一的结果'));
    else if (frame.error !== undefined) waiter?.reject(dshRecord(frame.error));
    else waiter?.resolve(dshRecord(frame.result));
  });

  const stop = () => {
    inputs?.close();
    child.stdin.end();
  };
  if (!side) {
    process.once('SIGTERM', stop);
    process.once('SIGINT', stop);
  }
  const deadline = side ? setTimeout(() => fail('临时追问超时'), config.timeoutMs) : undefined;
  const startupDeadline = setTimeout(() => fail('启动确认超时'), 15_000);
  try {
    const init = await rpc('initialize', { protocolVersion: 1, clientCapabilities: {} });
    if (!dshLeadHandshake(init)) throw new Error('dsh 缺少已核验的负责人协议');
    const imageInput = config.profile.image === true && dshRecord(dshRecord(init.agentCapabilities).promptCapabilities).image === true;
    const workspace = side ? {
      cwd: config.cwd, mcpServers: [], _meta: { tychoLead: { version: 1, sideAsk: true, tools: [] } },
    } : {
      cwd: config.cwd ?? process.cwd(),
      mcpServers: [{
        name: 'tycho', command: config.mcp.command, args: config.mcp.args,
        env: Object.entries(config.mcp.env).map(([name, value]) => ({ name, value })),
      }],
      _meta: { tychoLead: { version: 1, tools: config.tools.map(name => 'mcp__tycho__' + name) } },
    };
    const session = !side && config.resume
      ? await rpc('session/resume', { ...workspace, sessionId: config.resume })
      : await rpc('session/new', workspace);
    sessionId = (side ? undefined : config.resume) ?? (typeof session.sessionId === 'string' ? session.sessionId : '');
    const ready = side ? dshSideAskReady(init, session) : dshLeadReady(init, session, config.tools);
    if (!sessionId || !ready || (session.sessionId !== undefined && session.sessionId !== sessionId)) throw new Error('生效工具清单未通过核对');
    const model = JSON.stringify([config.profile.provider, config.profile.model]);
    async function select(configId: string, value: string) {
      const ack = await rpc('session/set_config_option', { sessionId, configId, value });
      const matches = Array.isArray(ack.configOptions)
        ? ack.configOptions.map(dshRecord).filter(item => item.id === configId) : [];
      if (matches.length !== 1 || matches[0]!.currentValue !== value) throw new Error('执行器没有确认所选档位');
    }
    await select('model', model);
    if (config.profile.effort !== undefined) await select('reasoning_effort', config.profile.effort);
    clearTimeout(startupDeadline);
    if (side) {
      turn = { text: '', tools: dshTurnTools([]) };
      const end = await rpc('session/prompt', { sessionId, prompt: [{ type: 'text', text: config.question }] });
      if (turn.tools.observed || end.stopReason !== 'end_turn') throw new Error('临时追问未确认完成');
      return hide(turn.text);
    }
    if (!inputs) throw new Error('缺少负责人输入');
    emit({
      type: 'system', subtype: 'init', session_id: sessionId, tools_verified: true,
      // Both values have passed ACP's exact currentValue check above.
      model: config.profile.model, effort: config.profile.effort,
      tools: config.tools.map(name => 'mcp__tycho__' + name),
    });

    const control = (requestId: unknown, ok: boolean) =>
      emit({ type: 'control_response', response: { request_id: requestId, subtype: ok ? 'success' : 'error', ...(ok ? {} : { error: 'unsupported' }) } });
    const prompt = async (parts: unknown[]) => {
      if (turn) {
        fail('同一会话不能并行处理请求');
        return;
      }
      const blocks = parts.map((value) => {
        const block = dshRecord(value);
        if (block.type === 'text' && typeof block.text === 'string') return { type: 'text', text: block.text };
        const source = dshRecord(block.source);
        if (imageInput && block.type === 'image' && source.type === 'base64'
          && typeof source.data === 'string' && typeof source.media_type === 'string') {
          return { type: 'image', data: source.data, mimeType: source.media_type };
        }
        return undefined;
      });
      if (!blocks.length || blocks.includes(undefined)) {
        emit({ type: 'result', is_error: true, result: 'dsh 当前线路无法接收这个对话附件' });
        return;
      }
      const current: ActiveTurn = { text: '', tools: dshTurnTools(config.tools) };
      turn = current;
      try {
        const end = await rpc('session/prompt', { sessionId, prompt: blocks });
        if (current.tools.rejected) throw new Error('实际工具超出授权范围');
        append(current, '', true);
        const cancelled = end.stopReason === 'cancelled';
        if (current.interrupted !== undefined) control(current.interrupted, cancelled);
        if (end.stopReason === 'end_turn' && current.interrupted === undefined) {
          emit({ type: 'result', result: current.text, is_error: false });
        } else {
          emit({ type: 'result', tool_activity: current.tools.observed, result: cancelled ? 'dsh 回合已取消' : 'dsh 回合未确认完成', is_error: true });
        }
      } catch (error) {
        if (current.interrupted !== undefined) control(current.interrupted, false);
        if (!done) emit({ type: 'result', ...dshLeadFailure(current.tools.rejected ? undefined : error, current.tools.observed) });
      } finally {
        turn = undefined;
      }
    };
    inputs.resume();
    for await (const line of inputs) {
      let message: Result;
      try { message = dshRecord(JSON.parse(line)); } catch { continue; }
      const request = dshRecord(message.request);
      if (message.type === 'control_request') {
        if (request.subtype === 'interrupt' && turn && turn.interrupted === undefined && typeof message.request_id === 'string') {
          turn.interrupted = message.request_id;
          send({ method: 'session/cancel', params: { sessionId } });
        } else {
          control(message.request_id, false);
        }
      } else if (message.type === 'user') {
        const content = dshRecord(message.message).content;
        void prompt(Array.isArray(content) ? content : []);
      }
    }
    if (done || turn) throw new Error('未核实的进程终止');
  } finally {
    clearTimeout(startupDeadline);
    clearTimeout(deadline);
    process.removeListener('SIGTERM', stop);
    process.removeListener('SIGINT', stop);
    stop();
    const watchdog = setTimeout(() => child.kill('SIGKILL'), 3000);
    await closed;
    clearTimeout(watchdog);
    rmSync(scratch, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const file = process.argv[process.argv.indexOf('--config') + 1];
  try {
    if (process.argv.includes('--side-ask')) {
      const { question, profile, argv } = JSON.parse(readFileSync(0, 'utf8'));
      const answer = await dshSideAsk({ question, profile, argv,
        cwd: process.cwd(), env: process.env, limit: 32_000, timeoutMs: 80_000 });
      process.stdout.write(JSON.stringify(answer));
    } else {
      if (!process.argv.includes('--config') || !file) throw new Error('缺少启动配置');
      await run(JSON.parse(readFileSync(file, 'utf8')) as DshLeadConfig);
    }
  } catch {
    process.stderr.write('dsh 负责人启动或运行失败\n');
    process.exitCode = 1;
  }
}
