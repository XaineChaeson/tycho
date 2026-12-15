import { INCOMPLETE_REPLY } from '../adapters/lead-stream.ts';
import { codexReply } from './codex-reply.ts';
import { hardQuotaError } from '../shared/provider-quota.ts';
import { spawn } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { createInterface } from 'node:readline';
import { decodeCodexOAuthLease, formatCodexAuthFile, isCodexOAuthLease, isCodexOAuthSecret, writeCodexAuthHome } from '../adapters/codex-auth.ts';
import { codexAmbientArgs, codexCredentialStoreArgs, codexItemEvents } from '../adapters/codex.ts';
import { isTransientNetworkError } from '../shared/transient-error.ts';

type Config = { localAccess?: 'readonly' | 'controller'; argv: string[]; prompt: string; resume?: string; tools: string[]; mcp: { command: string; args: string[]; env: Record<string, string> }; model?: string; effort?: string; managedHome?: string };
type Json = Record<string, any>;

function imageExtension(mediaType: string): string {
  switch (mediaType.toLowerCase()) {
    case 'image/png': return '.png';
    case 'image/jpeg':
    case 'image/jpg': return '.jpg';
    case 'image/gif': return '.gif';
    case 'image/webp': return '.webp';
    default: return '.png';
  }
}

function stringContent(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return Object.values(value as Record<string, unknown>).flatMap(stringContent);
  }
  return [];
}

// Codex reports a failure either as a `codexErrorInfo` variant (a bare name, or an object keyed by
// the variant) or, on the `turn/start` rejection path, as the bridge's own Error. Quota and auth
// outrank the network reading so a rate-limited or logged-out turn is never retried as an outage.
function codexErrorKind(info: unknown, message?: unknown): 'rate_limited' | 'quota' | 'auth' | 'transient_network' | undefined {
  const record = info && typeof info === 'object' && !Array.isArray(info) && !(info instanceof Error)
    ? (info as Record<string, any>)
    : undefined;
  const key = typeof info === 'string' ? info : record ? Object.keys(record)[0] : undefined;
  const nested = key && record ? record[key] : undefined;
  const status = typeof record?.httpStatusCode === 'number'
    ? record.httpStatusCode
    : typeof nested?.httpStatusCode === 'number'
      ? nested.httpStatusCode
      : undefined;
  const text = [
    ...(typeof info === 'string' ? [info] : []),
    ...(info instanceof Error ? [info.message] : []),
    ...(key ? [key] : []),
    ...(record ? Object.values(record).flatMap(stringContent) : []),
  ].join('\n');
  if (status === 401 || status === 403 || key === 'unauthorized' || key === 'authenticationFailed' || /\b401\b|\b403\b/.test(text)) return 'auth';
  if (hardQuotaError(key, text) || hardQuotaError(key, message)) return 'quota';
  if (status === 429 || key === 'rateLimitExceeded' || /\b429\b/.test(text)) return 'rate_limited';
  if (status === 500 || status === 502 || status === 503 || status === 504) return 'transient_network';
  return isTransientNetworkError(text) ? 'transient_network' : undefined;
}

// Only structured error categories leave the bridge; server error text may contain secrets.
function errorText(kind: ReturnType<typeof codexErrorKind>): string {
  switch (kind) {
    case 'rate_limited': return 'Codex temporarily rate limited';
    case 'quota': return 'Codex usage limit reached';
    case 'auth': return 'Codex not logged in';
    case 'transient_network': return 'Codex transient network error';
    default: return 'Codex turn did not complete';
  }
}


async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const file = args[args.indexOf('--config') + 1];
  if (!args.includes('--marker') || !args.includes('--config') || !file) throw new Error('missing bridge arguments');
  const config = JSON.parse(readFileSync(file, 'utf8')) as Config;
  if (!Array.isArray(config.argv) || !config.argv.length || !Array.isArray(config.tools) || !config.mcp) throw new Error('invalid bridge configuration');
  if (config.managedHome !== undefined && (typeof config.managedHome !== 'string' || !isAbsolute(config.managedHome) || !process.env.CODEX_API_KEY)) throw new Error('invalid bridge configuration');
  const credential = config.managedHome ? process.env.CODEX_API_KEY : undefined;
  const isOAuth = credential !== undefined && (isCodexOAuthLease(credential) || isCodexOAuthSecret(credential));
  const oauthLease = isOAuth ? decodeCodexOAuthLease(credential) : undefined;
  if (isOAuth && !oauthLease) throw new Error('invalid bridge configuration');
  const apiKey = oauthLease ? undefined : credential;
  if (config.managedHome) {
    mkdirSync(config.managedHome, { recursive: true, mode: 0o700 });
    if (oauthLease) writeCodexAuthHome(config.managedHome, formatCodexAuthFile(oauthLease, false));
  }
  const env = { ...process.env };
  for (const name of Object.keys(env)) if (/(?:key|token|secret|password|credential)/i.test(name)) delete env[name];
  if (config.managedHome) env.CODEX_HOME = config.managedHome;
  // The store a managed login must read, and the neutral speed arguments: both are the executor's
  // own declaration (adapters/codex.ts), and both sit in the CLI's session layer, above whatever
  // this machine's interactive config.toml holds. A machine's own login adds no credential argument.
  const credentialArgs = !config.managedHome ? [] : codexCredentialStoreArgs(oauthLease ? 'file' : 'api-key');
  const child = spawn(config.argv[0], [...config.argv.slice(1), 'app-server', ...codexAmbientArgs(), ...credentialArgs], { stdio: ['pipe', 'pipe', 'pipe'], env });
  child.stderr.resume();
  child.stdin.on('error', (error: NodeJS.ErrnoException) => {
    if (error.code !== 'EPIPE') child.kill();
  });
  let next = 0, closed = false, initialized = false;
  const pending = new Map<number, { method: string; resolve(value: any): void; reject(reason: Error): void }>();
  const write = (value: unknown): void => { if (!closed && child.stdin.writable) child.stdin.write(JSON.stringify(value) + '\n'); };
  const call = (method: string, params: unknown): Promise<any> => new Promise((resolve, reject) => {
    if (closed) { reject(new Error('app-server closed')); return; }
    const id = ++next; pending.set(id, { method, resolve, reject }); write({ id, method, params });
  });
  const emit = (value: unknown): void => { process.stdout.write(JSON.stringify(value) + '\n'); };
  let toolActivity = false;
  let threadId = '', turnId: string | undefined, starting = false, interrupting = false, model = config.model;
  const newReply = () => codexReply(
    text => emit({ type: 'stream_event', channel: 'final_draft', event: { type: 'content_block_delta', delta: { type: 'text_delta', text } } }),
    text => emit({ type: 'tool_progress', message: text }),
  );
  let reply = newReply();
  let total: Json | undefined, baseline: Json | undefined, last: Json | undefined;
  const queued: Json[] = [];
  const interrupts: string[] = [];
  const pendingSteers: { id: string; text: string }[] = [];
  const turnTempFiles: string[] = [];
  const cleanupTurnTempFiles = (): void => {
    for (const target of turnTempFiles.splice(0)) {
      try {
        rmSync(target, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup of turn temp images.
      }
    }
  };
  process.on('exit', cleanupTurnTempFiles);
  const handleSignal = (code: number): void => {
    cleanupTurnTempFiles();
    closed = true;
    try {
      child.stdin.end();
      if (child.exitCode === null && child.signalCode === null) child.kill();
    } catch {
      // Best-effort child shutdown on signal.
    }
    process.exit(code);
  };
  process.once('SIGTERM', () => handleSignal(143));
  process.once('SIGINT', () => handleSignal(130));
  const flushInterrupts = (): void => {
    if (!turnId) return;
    for (const id of interrupts.splice(0)) void call('turn/interrupt', { threadId, turnId }).then(() => emit({ type: 'control_response', response: { request_id: id, subtype: 'success' } }), () => emit({ type: 'control_response', response: { request_id: id, subtype: 'error' } }));
  };
  const sendSteer = (id: string, text: string): void => {
    if (!turnId || closed) {
      emit({ type: 'control_response', response: { request_id: id, subtype: 'error', error: 'no active turn' } });
      return;
    }
    if (interrupting) {
      emit({ type: 'control_response', response: { request_id: id, subtype: 'error', error: 'turn cancelled' } });
      return;
    }
    void call('turn/steer', {
      threadId,
      expectedTurnId: turnId,
      input: [{ type: 'text', text, text_elements: [] }],
    }).then(
      () => emit({ type: 'control_response', response: { request_id: id, subtype: 'success' } }),
      () => emit({ type: 'control_response', response: { request_id: id, subtype: 'error', error: 'steer rejected' } }),
    );
  };
  const flushSteers = (): void => {
    if (!turnId) return;
    if (interrupting) {
      for (const item of pendingSteers.splice(0)) emit({ type: 'control_response', response: { request_id: item.id, subtype: 'error', error: 'turn cancelled' } });
      return;
    }
    for (const item of pendingSteers.splice(0)) sendSteer(item.id, item.text);
  };
  const note = (msg: Json): void => {
    const p = msg.params ?? {};
    if (p.threadId !== threadId || !threadId) return;
    if (starting && !turnId) { queued.push(msg); return; }
    const eventTurn = msg.method === 'turn/completed' || msg.method === 'turn/started' ? p.turn?.id : p.turnId;
    if (!turnId || eventTurn !== turnId) return;
    if (!interrupting && msg.method === 'item/agentMessage/delta') reply.delta(p.itemId, p.delta);
    if (msg.method === 'thread/tokenUsage/updated') {
      total = p.tokenUsage?.total;
      if (p.tokenUsage?.last && typeof p.tokenUsage.last === 'object') last = p.tokenUsage.last;
    }
    const item = p.item;
    if (item?.type === 'agentMessage' && (msg.method === 'item/started' || msg.method === 'item/completed')) {
      if (!interrupting) reply.item(item, msg.method === 'item/completed');
      return;
    }
    if (item && ['item/started', 'item/completed'].includes(msg.method)
      && !['userMessage', 'agentMessage', 'reasoning', 'plan'].includes(item.type)) toolActivity = true;
    if (item && (msg.method === 'item/started' || msg.method === 'item/completed')) {
      const phase = msg.method === 'item/started' ? 'started' : 'completed';
      if (item.type === 'mcpToolCall') {
        const name = `mcp__${item.server}__${item.tool}`;
        const projected = codexItemEvents(phase, item)[0];
        if (phase === 'started') {
          const tychoCall = projected?.kind === 'tool.start' && item.server !== 'tycho'
            ? { category: projected.category, name, title: projected.title, ...(projected.input ? { input: projected.input } : {}) }
            : undefined;
          emit({ type: 'assistant', message: { content: [{ type: 'tool_use', id: item.id, name, input: item.arguments, ...(tychoCall ? { tycho_call: tychoCall } : {}) }] } });
        } else {
          const isError = Boolean(item.error) || item.status === 'failed' || item.status === 'declined';
          const tychoEnd = projected?.kind === 'tool.end' && item.server !== 'tycho'
            ? {
                ...(projected.call ? { call: { ...projected.call, name } } : {}),
                ...(projected.output ? { output: projected.output } : {}),
                ...(projected.reason ? { reason: projected.reason } : {}),
              }
            : undefined;
          emit({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: item.id, content: item.result, is_error: isError, ...(tychoEnd ? { tycho_end: tychoEnd } : {}) }] } });
        }
      } else {
        for (const ev of codexItemEvents(phase, item)) {
          if (ev.kind === 'tool.start') {
            const { kind: _k, id, ...call } = ev;
            emit({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name: call.name, input: call.input ? { command: call.input } : {}, tycho_call: call }] } });
          } else if (ev.kind === 'tool.end') {
            const { kind: _k, id, isError, ...rest } = ev;
            emit({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: rest.output?.text ?? rest.reason ?? '', is_error: isError, tycho_end: rest }] } });
          }
        }
      }
    }
    if (msg.method === 'turn/completed') {
      cleanupTurnTempFiles();
      if (last) {
        const lastInput = Number(last.inputTokens ?? 0);
        const lastCached = Number(last.cachedInputTokens ?? 0);
        const lastCacheWrite = Number(last.cacheWriteInputTokens ?? 0);
        const lastOutput = Number(last.outputTokens ?? 0);
        if (lastInput + lastCacheWrite > 0) {
          emit({
            type: 'assistant',
            message: {
              usage: {
                input_tokens: Math.max(0, lastInput - lastCached),
                output_tokens: Math.max(0, lastOutput),
                cache_read_input_tokens: Math.max(0, lastCached),
                cache_creation_input_tokens: Math.max(0, lastCacheWrite),
              },
              content: [],
            },
          });
        }
      }
      const counts = total && baseline ? Object.fromEntries(['inputTokens', 'cachedInputTokens', 'cacheWriteInputTokens', 'outputTokens'].map(k => [k, Math.max(0, (total![k] ?? 0) - (baseline![k] ?? 0))])) : (!config.resume ? total : undefined);
      const usage = counts ? { input_tokens: Math.max(0, counts.inputTokens - counts.cachedInputTokens), output_tokens: counts.outputTokens, cache_read_input_tokens: counts.cachedInputTokens, cache_creation_input_tokens: counts.cacheWriteInputTokens } : undefined;
      const finalText = interrupting ? undefined : reply.finish(p.turn);
      const failed = finalText === undefined;
      const cause = !interrupting && p.turn.status === 'failed' ? codexErrorKind(p.turn.error?.codexErrorInfo, p.turn.error?.message) : undefined;
      // Native tool activity may have changed external state without any Host MCP receipt.
      const kind = toolActivity && cause === 'transient_network' ? undefined : cause;
      const incomplete = failed && !interrupting && p.turn.status === 'completed';
      const errorKind = incomplete ? 'incomplete_reply' : kind === 'transient_network' || kind === 'quota' ? kind : undefined;
      emit({ type: 'result', is_error: failed, ...(toolActivity ? { tool_activity: true } : {}), error_kind: errorKind,
        result: finalText ?? (incomplete ? INCOMPLETE_REPLY : errorText(kind)), ...(usage ? { usage, ...(model ? { modelUsage: { [model]: {} } } : {}) } : {}) });
      baseline = total; last = undefined; turnId = undefined; starting = false; interrupting = false; reply = newReply();
      for (const id of interrupts.splice(0)) emit({ type: 'control_response', response: { request_id: id, subtype: 'error' } });
      for (const item of pendingSteers.splice(0)) emit({ type: 'control_response', response: { request_id: item.id, subtype: 'error', error: 'turn completed' } });
    }
  };
  createInterface({ input: child.stdout }).on('line', line => {
    let msg: Json; try { msg = JSON.parse(line); } catch { return; }
    if (msg.method && msg.id !== undefined) { write({ id: msg.id, error: { code: -32600, message: 'Request rejected' } }); return; }
    if (msg.method) { note(msg); return; }
    const entry = pending.get(msg.id); if (!entry) return; pending.delete(msg.id);
    if (msg.error && codexErrorKind(msg.error.data?.codexErrorInfo, msg.error.message) === 'quota') entry.reject(new Error('usage limit reached'));
    else if (msg.error) entry.reject(new Error(`app-server request rejected: ${entry.method}${typeof msg.error.code === 'number' && Number.isFinite(msg.error.code) ? ` (${msg.error.code})` : ''}`)); else entry.resolve(msg.result);
  });
  child.on('error', () => { cleanupTurnTempFiles(); closed = true; for (const item of pendingSteers.splice(0)) emit({ type: 'control_response', response: { request_id: item.id, subtype: 'error', error: 'app-server failed to start' } }); for (const p of pending.values()) p.reject(new Error('app-server failed to start')); pending.clear(); });
  child.on('close', () => { cleanupTurnTempFiles(); closed = true; for (const item of pendingSteers.splice(0)) emit({ type: 'control_response', response: { request_id: item.id, subtype: 'error', error: 'app-server closed' } }); for (const p of pending.values()) p.reject(new Error('app-server closed')); pending.clear(); if (initialized) process.exitCode = 1; process.stdin.destroy(); });
  const input = createInterface({ input: process.stdin });
  const buffered: string[] = [];
  let handleInput: ((line: string) => void) | undefined;
  input.on('line', line => {
    if (handleInput) handleInput(line);
    else buffered.push(line);
  });
  input.on('close', () => { cleanupTurnTempFiles(); child.stdin.end(); child.kill(); });
  try {
    await call('initialize', { clientInfo: { name: 'tycho', title: 'Tycho', version: '1' }, capabilities: { experimentalApi: true } });
    write({ method: 'initialized' });
    if (apiKey) await call('account/login/start', { type: 'apiKey', apiKey });
    const threadConfig = {
      shell_environment_policy: { inherit: 'core', exclude: ['CODEX_API_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN'] },
      ...(config.managedHome && !oauthLease ? { model_provider: 'openai' } : {}),
      mcp_servers: {
        tycho: { ...config.mcp, required: true, startup_timeout_sec: 8, default_tools_approval_mode: 'approve' },
      },
      ...(config.effort ? { model_reasoning_effort: config.effort } : {}),
    };
    const thread = await call(config.resume ? 'thread/resume' : 'thread/start', {
      ...(config.resume ? { threadId: config.resume } : {}),
      cwd: process.cwd(),
      developerInstructions: config.prompt,
      ...(config.model ? { model: config.model } : {}),
      approvalPolicy: 'never',
      sandbox: config.localAccess === 'controller' ? 'danger-full-access' : 'read-only',
      config: threadConfig,
    });
    if (config.localAccess !== 'controller' && (thread?.sandbox?.type !== 'readOnly' || thread.sandbox.networkAccess !== false)) {
      throw new Error('thread policy verification failed');
    }
    threadId = thread?.thread?.id;
    if (!threadId || (config.resume && threadId !== config.resume)) throw new Error('thread policy verification failed');
    if ((config.model && thread.model && thread.model !== config.model)
      || (config.effort && thread.reasoningEffort && thread.reasoningEffort !== config.effort)) throw new Error('requested model or effort unavailable');
    model = thread.model ?? model;
    initialized = true;
    emit({ type: 'system', subtype: 'init', model:thread.model, effort:thread.reasoningEffort, tools: config.tools.map(name => `mcp__tycho__${name}`), session_id: threadId });
    handleInput = line => {
      let msg: Json; try { msg = JSON.parse(line); } catch { return; }
      if (msg.type === 'control_request' && msg.request?.subtype === 'interrupt') {
        if (!starting && !turnId) {
          emit({ type: 'control_response', response: { request_id: msg.request_id, subtype: 'error' } });
        } else {
          interrupting = true;
          for (const item of pendingSteers.splice(0)) emit({ type: 'control_response', response: { request_id: item.id, subtype: 'error', error: 'turn cancelled' } });
          interrupts.push(msg.request_id);
          flushInterrupts();
        }
        return;
      }
      if (msg.type === 'control_request' && msg.request?.subtype === 'steer') {
        const text = typeof msg.request?.text === 'string' ? msg.request.text : '';
        if ((!starting && !turnId) || text === '') {
          emit({ type: 'control_response', response: { request_id: msg.request_id, subtype: 'error', error: 'no active turn' } });
        } else if (interrupting) {
          emit({ type: 'control_response', response: { request_id: msg.request_id, subtype: 'error', error: 'turn cancelled' } });
        } else if (turnId) {
          sendSteer(msg.request_id, text);
        } else {
          pendingSteers.push({ id: msg.request_id, text });
        }
        return;
      }
      if (msg.type !== 'user' || starting || turnId) return;
      cleanupTurnTempFiles();
      const parts = Array.isArray(msg.message?.content) ? msg.message.content : [];
      const turnInput: Json[] = [];
      try {
        let imgDir: string | undefined;
        let imgCount = 0;
        for (const part of parts) {
          if (!part || typeof part !== 'object') continue;
          if (part.type === 'text' && typeof part.text === 'string') {
            turnInput.push({ type: 'text', text: part.text, text_elements: [] });
          } else if (
            part.type === 'image' &&
            part.source &&
            typeof part.source === 'object' &&
            part.source.type === 'base64' &&
            typeof part.source.media_type === 'string' &&
            typeof part.source.data === 'string'
          ) {
            if (!imgDir) {
              imgDir = mkdtempSync(join(tmpdir(), 'tycho-codex-img-'));
              try { chmodSync(imgDir, 0o700); } catch { /* ignore on platforms without POSIX chmod */ }
              turnTempFiles.push(imgDir);
            }
            imgCount += 1;
            const imgPath = join(imgDir, `image-${imgCount}${imageExtension(part.source.media_type)}`);
            writeFileSync(imgPath, Buffer.from(part.source.data, 'base64'), { mode: 0o600 });
            turnInput.push({ type: 'localImage', path: imgPath });
          }
        }
      } catch {
        cleanupTurnTempFiles();
        emit({ type: 'result', is_error: true, result: 'Codex turn could not start' });
        return;
      }
      if (turnInput.length === 0) {
        turnInput.push({ type: 'text', text: '', text_elements: [] });
      }
      toolActivity = false;
      starting = true; interrupting = false; baseline = total; last = undefined; reply = newReply();
      void call('turn/start', { threadId, input: turnInput, model:config.model, effort:config.effort }).then(result => {
        if (!starting) return;
        turnId = result.turn?.id;
        if (!turnId) throw new Error('missing turn id');
        flushInterrupts();
        flushSteers();
        for (const event of queued.splice(0)) note(event);
      }).catch((error: unknown) => {
        cleanupTurnTempFiles();
        starting = false;
        interrupting = false;
        const uncertainActivity = queued.length > 0;
        queued.length = 0;
        const kind = codexErrorKind(error);
        emit({ type: 'result', is_error: true, ...(kind ? { error_kind: kind } : {}),
          ...(uncertainActivity ? { tool_activity: true } : {}),
          result: kind === 'quota' || kind === 'rate_limited' ? errorText(kind) : 'Codex turn could not start' });
        for (const id of interrupts.splice(0)) emit({ type: 'control_response', response: { request_id: id, subtype: 'error' } });
        for (const item of pendingSteers.splice(0)) emit({ type: 'control_response', response: { request_id: item.id, subtype: 'error', error: 'turn start failed' } });
      });
    };
    for (const line of buffered.splice(0)) handleInput(line);
  } catch (error) {
    cleanupTurnTempFiles();
    child.stdin.end(); child.kill(); input.close();
    throw error;
  }
}

main().catch((error: unknown) => { process.stderr.write(`Codex bridge: ${error instanceof Error && /^(requested model or effort unavailable|configuration read failed|thread policy verification failed|MCP status incomplete|MCP verification failed|app-server request rejected: [a-zA-Z/]+(?: \(-?[0-9]+\))?|app-server closed|app-server failed to start|missing bridge arguments|invalid bridge configuration)$/.test(error.message) ? error.message : 'initialization failed'}\n`); process.exitCode = 1; });
