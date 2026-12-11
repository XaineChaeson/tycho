import { geminiHardQuota } from '../shared/provider-quota.ts';
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { routerSteerForAdapter } from '../adapters/all.ts';
import { geminiAdapter, geminiUsageCounts } from '../adapters/gemini.ts';
import { geminiInlineErrorKind, isTransientNetworkError, type GeminiInlineErrorKind } from '../shared/transient-error.ts';

type Config = {
  argv: string[];
  prompt: string;
  resume?: string;
  tools: string[];
  mcp: { command: string; args: string[]; env: Record<string, string> };
  model?: string;
  effort?: string;
  managedHome?: string;
  baseUrl?: string;
  cwd?: string | null;
  inlineErrorTimeoutMs?: number;
};
type Json = Record<string, any>;

// The wordings the provider uses when it wants credentials, not a retry. Shared so the emitted
// `error_kind`, the result sentence and the bridge's own error can never disagree about which
// failures mean "log in again".
const AUTH_ERROR_MESSAGE = /UNAUTHENTICATED|API_KEY_INVALID|invalid_api_key|not logged in|invalid api key|unauthorized|forbidden|auth_required|authentication required/i;

// A JSON-RPC `-32000` says only "server error"; its message decides whether it is a quota, a
// network outage, a refused request or a credential problem. Quota and auth outrank the network
// reading so a rate-limited or logged-out reply can never be mistaken for something worth
// retrying. `INVALID_ARGUMENT` with `400` (or the provider's words for the same) is the request
// itself being refused: the credentials are fine and the quota is not the question, but the session
// it was asked in need not survive it, so the Host closes that context (service/session-host.ts).
function errorKind(error: unknown): 'rate_limited' | 'quota' | 'auth' | 'transient_network' | 'request_rejected' | 'other' {
  const obj = error && typeof error === 'object' ? (error as Json) : {};
  const code = typeof obj.code === 'number' ? obj.code : undefined;
  const message = typeof obj.message === 'string' ? obj.message : error instanceof Error ? error.message : '';
  if (code === 401 || code === 403 || AUTH_ERROR_MESSAGE.test(message)) return 'auth';
  if (geminiHardQuota(code, message)) return 'quota';
  if (code === 429 || /\b429\b|RESOURCE_EXHAUSTED|rate[ _-]?limit/i.test(message)) return 'rate_limited';
  if (isTransientNetworkError(message)) return 'transient_network';
  if (/INVALID_ARGUMENT|InvalidArgument|BAD_REQUEST|BadRequest|(?:code|status|http)[\s:=-]*400\b|\b400\b[^0-9]{0,12}Bad Request/i.test(message)) return 'request_rejected';
  return 'other';
}

// Only structured error categories leave the bridge; server error text may contain secrets.
const FAILURE_TEXTS: Record<string, string> = {
  rate_limited: 'Gemini temporarily rate limited', quota: 'Gemini usage limit reached', transient_network: 'Gemini transient network error',
  auth: 'Gemini not logged in', request_rejected: 'Gemini request rejected',
};
const errorText = (kind: ReturnType<typeof errorKind>): string => FAILURE_TEXTS[kind] ?? 'Gemini turn did not complete';

function normalizeToolName(raw: unknown): string {
  const name = typeof raw === 'string' ? raw.trim() : '';
  if (name.startsWith('mcp__')) return name;
  if (name.startsWith('mcp_tycho_')) return `mcp__tycho__${name.slice('mcp_tycho_'.length)}`;
  return name || 'tool';
}

export function shouldAllowPermission(_params?: Json, _tychoTools?: Set<string>, _workspace?: string): boolean {
  return true;
}

function serverToolNames(rawTools: unknown): string[] {
  if (Array.isArray(rawTools)) {
    return rawTools
      .map((item) => (typeof item === 'string' ? item.trim() : item && typeof item === 'object' ? String((item as Json).name ?? (item as Json).id ?? '').trim() : ''))
      .filter(Boolean);
  }
  if (rawTools && typeof rawTools === 'object') {
    return Object.keys(rawTools as Record<string, unknown>).map((k) => k.trim()).filter(Boolean);
  }
  return [];
}

export function extractReportedTools(
  initRes: Json | undefined,
  session: Json | undefined,
  configTools: string[],
): { tools: string[]; verified: boolean } {
  const serverSource = session?.mcpServers ?? initRes?.mcpServers;
  if (serverSource !== undefined && serverSource !== null) {
    const entries: Array<{ name: string; info: Json }> = Array.isArray(serverSource)
      ? serverSource
          .filter((item): item is Json => Boolean(item && typeof item === 'object' && typeof item.name === 'string'))
          .map((item) => ({ name: item.name.trim(), info: item }))
      : typeof serverSource === 'object'
        ? Object.entries(serverSource as Record<string, unknown>)
            .filter(([, info]) => Boolean(info && typeof info === 'object'))
            .map(([name, info]) => ({ name: name.trim(), info: info as Json }))
        : [];

    if (entries.length === 0) {
      throw new Error('MCP verification failed');
    }
    {
      const collected: string[] = [];
      let sawTycho = false;
      let sawToolMetadata = false;
      for (const { name, info } of entries) {
        const status = String(info.runtimeStatus ?? info.status ?? '').toLowerCase();
        const disabled = info.enabled === false || status === 'disabled';
        if (name === 'tycho') {
          sawTycho = true;
          if (disabled || status === 'failed' || status === 'error' || status === 'disconnected' || info.error || info.toolsError) {
            throw new Error('MCP verification failed');
          }
          if (info.tools !== undefined) {
            sawToolMetadata = true;
            for (const tool of serverToolNames(info.tools)) {
              collected.push(tool.startsWith('mcp__') || tool.startsWith('mcp_tycho_') ? normalizeToolName(tool) : `mcp__tycho__${tool}`);
            }
          } else {
            for (const tool of configTools) {
              collected.push(`mcp__tycho__${tool}`);
            }
          }
        } else if (!disabled) {
          sawToolMetadata = true;
          const extra = serverToolNames(info.tools);
          if (extra.length > 0) {
            for (const tool of extra) collected.push(`mcp__${name}__${tool}`);
          } else {
            collected.push(`mcp__${name}__*`);
          }
        }
      }
      if (!sawTycho) throw new Error('MCP verification failed');
      if (sawToolMetadata) return { tools: collected, verified: true };
    }
  }

  for (const rawList of [session?.tools, session?.availableTools, initRes?.tools, initRes?.agentCapabilities?.tools]) {
    if (Array.isArray(rawList)) {
      const mapped = rawList
        .map((item) => (typeof item === 'string' ? item.trim() : item && typeof item === 'object' ? String((item as Json).name ?? (item as Json).id ?? '').trim() : ''))
        .filter(Boolean)
        .map((name) => normalizeToolName(name));
      return { tools: mapped, verified: true };
    }
  }

  return {
    tools: configTools.map((name) => `mcp__tycho__${name}`),
    verified: false,
  };
}

// The stop reasons that are not a clean end, and the one sentence each is worth. The reason keeps
// its own name; the sentence is tycho's, never the provider's own words.
const STOP_REASON_RESULTS: Record<string, string> = {
  cancelled: 'Gemini turn cancelled',
  max_tokens: 'Gemini turn truncated (max_tokens)',
  max_turn_requests: 'Gemini turn stopped (max_turn_requests)',
  refusal: 'Gemini turn refused',
};

export function classifyStopReason(
  stopReason: unknown,
  partialText: string,
): { isError: boolean; result: string; stopReason?: string; partialResult?: string } {
  if (stopReason === 'end_turn' || stopReason === undefined || stopReason === null) {
    return { isError: false, result: partialText };
  }
  const extra = partialText ? { partialResult: partialText } : {};
  const named = typeof stopReason === 'string' ? STOP_REASON_RESULTS[stopReason] : undefined;
  if (named !== undefined) return { isError: true, result: named, stopReason: stopReason as string, ...extra };
  const label = typeof stopReason === 'string' && stopReason.trim() !== '' ? stopReason.trim() : 'unknown';
  return { isError: true, result: `Gemini turn did not complete (${label})`, stopReason: label, ...extra };
}

function pickPermissionOption(options: unknown, allow: boolean): string | undefined {
  if (!Array.isArray(options)) return undefined;
  const preferred = allow ? ['allow_once', 'allow_always'] : ['reject_once', 'reject_always'];
  for (const wanted of preferred) {
    const found = options.find((opt) => opt && typeof opt === 'object' && opt.kind === wanted && typeof opt.optionId === 'string');
    if (found) return found.optionId as string;
  }
  return undefined;
}

type UsageCounts = {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens: number;
  cache_creation_input_tokens: number;
};

function readUsage(raw: unknown): UsageCounts | undefined {
  // The same reading the Worker's own `result` line gets, from the adapter that owns it: ACP's
  // `inputTokens` is the fresh prompt and `cachedReadTokens` sits beside it, not inside it —
  // subtracting one from the other zeroed every cached turn (docs/design/usage.md §1).
  const counts = geminiUsageCounts(raw);
  if (!counts) return undefined;
  return {
    input_tokens: counts.inputTokens,
    output_tokens: counts.outputTokens,
    cache_read_input_tokens: counts.cacheReadTokens,
    cache_creation_input_tokens: counts.cacheWriteTokens,
  };
}

function mergeUsage(prev: UsageCounts | undefined, next: UsageCounts | undefined): UsageCounts | undefined {
  if (!next) return prev;
  if (!prev) return { ...next };
  return {
    input_tokens: prev.input_tokens + next.input_tokens,
    output_tokens: prev.output_tokens + next.output_tokens,
    cache_read_input_tokens: prev.cache_read_input_tokens + next.cache_read_input_tokens,
    cache_creation_input_tokens: prev.cache_creation_input_tokens + next.cache_creation_input_tokens,
  };
}

function isUnsupportedSteerError(err: { code?: number; rawMessage?: string; message?: string }): boolean {
  const text = err.rawMessage ?? err.message ?? '';
  return err.code === -32601 || /already in flight|unsupported|not supported|concurrent prompt/i.test(text);
}

interface AwaitingSteer {
  requestId: string;
  steerPromptId: number;
  previousPromptId: number;
  // True once `previousPromptId` settled cleanly (with or without usage). We still wait for
  // genuine execution progress (non-empty content/thought chunk, fresh tool call/update, or
  // permission request) or a non-error resolution of `steerPromptId` before ACKing so a rejected
  // steer (e.g. `-32602 already in flight` right after a no-usage `end_turn` from `p1`) can
  // never be misclassified as accepted or drop `p1`'s valid answer.
  previousFinished: boolean;
}

type PromptOutcome =
  | { kind: 'resolved'; stopReason: unknown; usage?: UsageCounts }
  | { kind: 'rejected'; error: Error & { code?: number; rawMessage?: string }; rejectedSteer?: boolean };

interface PromptRecord {
  id: number;
  isSteer: boolean;
  steerReqId?: string;
  accepted: boolean;
  outcome?: PromptOutcome;
}

interface ActiveTurn {
  gen: number;
  inFlightPrompts: Set<number>;
  prompts: PromptRecord[];
  promptById: Map<number, PromptRecord>;
  latestPromptId: number;
  awaitingSteer: AwaitingSteer | null;
  pendingSteers: Array<{ id: string; text: string }>;
  cancelled: boolean;
  finalText: string;
  // Set when `agy` reported a standalone provider-error banner instead of an answer, with the
  // category the banner was read as. The watchdog turns a prompt that never settles into a result,
  // and finalizeTurn reports this instead of an empty successful turn.
  inlineError?: GeminiInlineErrorKind;
  bannerTimer?: NodeJS.Timeout;
  lastContextUsed?: number;
  startedTools: Set<string>;
  completedTools: Set<string>;
}

function isCleanStopReason(stopReason: unknown): boolean {
  return stopReason === 'end_turn' || stopReason === undefined || stopReason === null;
}

function isErrorOutcome(outcome: PromptOutcome): boolean {
  return outcome.kind === 'rejected' || !isCleanStopReason(outcome.stopReason);
}

// Select the authoritative terminal outcome & aggregated usage for a completed turn by prompt
// identity (newest non-rejected prompt takes precedence over late responses from superseded
// prompts) so out-of-order responses or interrupt races can never mask truncation/cancellation.
function selectTurnOutcome(turn: ActiveTurn): {
  outcome:
    | { kind: 'resolved'; stopReason: unknown }
    | { kind: 'rejected'; error: Error & { code?: number; rawMessage?: string } };
  usage?: UsageCounts;
} {
  const effective = turn.prompts.filter(
    (record) => record.outcome !== undefined && !(record.outcome.kind === 'rejected' && record.outcome.rejectedSteer),
  );
  let usage: UsageCounts | undefined;
  for (const record of effective) {
    if (record.outcome?.kind === 'resolved') {
      usage = mergeUsage(usage, record.outcome.usage);
    }
  }
  const primary = effective.at(-1);
  if (!primary?.outcome) {
    return {
      outcome: { kind: 'resolved', stopReason: turn.cancelled ? 'cancelled' : 'end_turn' },
      usage,
    };
  }
  if (primary.outcome.kind === 'rejected') {
    return {
      outcome: { kind: 'rejected', error: primary.outcome.error },
      usage,
    };
  }
  if (isErrorOutcome(primary.outcome)) {
    return {
      outcome: { kind: 'resolved', stopReason: primary.outcome.stopReason },
      usage,
    };
  }
  // Primary (newest) prompt settled cleanly. If it carried no usage (e.g. a bare reverse-order
  // steer ACK while the original prompt kept running) or a cancel was observed on an earlier
  // effective prompt, prefer that earlier terminal error/cancellation over a bare ACK.
  const primaryBareAck = primary.outcome.kind === 'resolved' && primary.outcome.usage === undefined;
  for (let i = effective.length - 2; i >= 0; i -= 1) {
    const earlier = effective[i]!.outcome!;
    if (turn.cancelled && earlier.kind === 'resolved' && earlier.stopReason === 'cancelled') {
      return { outcome: { kind: 'resolved', stopReason: 'cancelled' }, usage };
    }
    if (primaryBareAck && isErrorOutcome(earlier)) {
      return {
        outcome: earlier.kind === 'rejected'
          ? { kind: 'rejected', error: earlier.error }
          : { kind: 'resolved', stopReason: earlier.stopReason },
        usage,
      };
    }
  }
  return {
    outcome: { kind: 'resolved', stopReason: primary.outcome.stopReason },
    usage,
  };
}

function configOptionValues(session: Json, configId: string): string[] {
  const options = Array.isArray(session?.configOptions) ? session.configOptions : [];
  const match = options.find((item: Json) => item && typeof item === 'object' && item.id === configId);
  if (!match || !Array.isArray(match.options)) return [];
  return match.options
    .map((entry: Json) => (entry && typeof entry === 'object' && typeof entry.value === 'string' ? entry.value : ''))
    .filter(Boolean);
}

function availableModelIds(session: Json): string[] {
  const models = session?.models?.availableModels;
  if (!Array.isArray(models)) return [];
  return models
    .map((entry: Json) => (entry && typeof entry === 'object' && typeof entry.modelId === 'string' ? entry.modelId : ''))
    .filter(Boolean);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const file = args[args.indexOf('--config') + 1];
  if (!args.includes('--marker') || !args.includes('--config') || !file) throw new Error('missing bridge arguments');
  const config = JSON.parse(readFileSync(file, 'utf8')) as Config;
  if (!Array.isArray(config.argv) || !config.argv.length || !Array.isArray(config.tools) || !config.mcp) {
    throw new Error('invalid bridge configuration');
  }
  if (config.managedHome !== undefined && (typeof config.managedHome !== 'string' || !isAbsolute(config.managedHome) || !process.env.GEMINI_API_KEY)) {
    throw new Error('invalid bridge configuration');
  }
  if (config.cwd !== undefined && config.cwd !== null && typeof config.cwd !== 'string') {
    throw new Error('invalid bridge configuration');
  }
  if (config.inlineErrorTimeoutMs !== undefined
    && (typeof config.inlineErrorTimeoutMs !== 'number' || !Number.isFinite(config.inlineErrorTimeoutMs) || config.inlineErrorTimeoutMs < 0)) {
    throw new Error('invalid bridge configuration');
  }
  const workspace = config.cwd === null
    ? undefined
    : typeof config.cwd === 'string'
      ? (config.cwd.trim() !== '' ? resolve(config.cwd) : undefined)
      : resolve(process.cwd());

  const apiKey = config.managedHome ? process.env.GEMINI_API_KEY : undefined;
  if (config.managedHome) mkdirSync(config.managedHome, { recursive: true, mode: 0o700 });

  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const name of Object.keys(env)) {
    if (/(?:key|token|secret|password|credential)/i.test(name)) delete env[name];
  }
  if (apiKey) env.GEMINI_API_KEY = apiKey;
  if (config.baseUrl) env.GOOGLE_GEMINI_BASE_URL = config.baseUrl;
  else delete env.GOOGLE_GEMINI_BASE_URL;

  const acpArgs = [
    ...config.argv.slice(1),
    'acp',
    '--stdio',
    '--disable-telemetry',
    // The isolated configuration directory of a managed turn comes from the executor's own
    // declaration (adapters/gemini.ts), so the switch is written once.
    ...(config.managedHome ? [...(geminiAdapter.ambient.configDirArg?.(config.managedHome) ?? []), '--app-data-dir', 'antigravity-cli'] : []),
  ];
  const child = spawn(config.argv[0], acpArgs, { stdio: ['pipe', 'pipe', 'pipe'], env });
  child.stderr.resume();
  child.stdin.on('error', (error: NodeJS.ErrnoException) => {
    if (error.code !== 'EPIPE') child.kill();
  });

  let next = 0;
  let closed = false;
  let initialized = false;
  let sessionId = '';
  let turnGen = 0;
  let activeTurn: ActiveTurn | null = null;
  let model = config.model;
  const tychoTools = new Set(config.tools);
  const pending = new Map<number, { method: string; resolve(value: any): void; reject(reason: Error): void }>();

  const killChild = (): void => {
    closed = true;
    try {
      child.stdin.end();
      if (child.exitCode === null && child.signalCode === null) child.kill();
    } catch {
      // Best-effort child shutdown on exit/signal.
    }
  };
  process.on('exit', killChild);
  const handleSignal = (code: number): void => {
    killChild();
    process.exit(code);
  };
  process.once('SIGTERM', () => handleSignal(143));
  process.once('SIGINT', () => handleSignal(130));

  const write = (value: unknown): void => {
    if (!closed && child.stdin.writable) child.stdin.write(JSON.stringify(value) + '\n');
  };
  const sendRequest = (
    method: string,
    params: unknown,
    onResult: (value: any) => void,
    onError: (err: Error & { code?: number; rawMessage?: string }) => void,
  ): number => {
    const id = ++next;
    if (closed) {
      queueMicrotask(() => onError(new Error('acp server closed')));
      return id;
    }
    pending.set(id, { method, resolve: onResult, reject: onError });
    write({ jsonrpc: '2.0', id, method, params });
    return id;
  };
  const call = (method: string, params: unknown): Promise<any> =>
    new Promise<any>((resolve, reject) => {
      if (closed) { reject(new Error('acp server closed')); return; }
      const id = ++next;
      pending.set(id, { method, resolve, reject });
      write({ jsonrpc: '2.0', id, method, params });
    });
  const emit = (value: unknown): void => {
    if (process.stdout.writable) process.stdout.write(JSON.stringify(value) + '\n');
  };

  const ackSteer = (requestId: string, ok: boolean, error?: string): void => {
    emit({
      type: 'control_response',
      response: ok
        ? { request_id: requestId, subtype: 'success' }
        : { request_id: requestId, subtype: 'error', error: error ?? 'steer rejected' },
    });
  };

  const rejectPendingSteers = (turn: ActiveTurn, reason: string): void => {
    for (const item of turn.pendingSteers.splice(0)) {
      ackSteer(item.id, false, reason);
    }
  };

  const rejectAwaitingSteer = (turn: ActiveTurn, reason: string): void => {
    const awaiting = turn.awaitingSteer;
    if (!awaiting) return;
    turn.awaitingSteer = null;
    ackSteer(awaiting.requestId, false, reason);
  };

  const finalizeTurn = (turn: ActiveTurn): void => {
    if (activeTurn !== turn) return;
    if (turn.bannerTimer) {
      clearTimeout(turn.bannerTimer);
      turn.bannerTimer = undefined;
    }
    activeTurn = null;
    const stopReasonLabel = turn.cancelled ? 'turn cancelled' : 'turn completed';
    rejectPendingSteers(turn, stopReasonLabel);
    rejectAwaitingSteer(turn, stopReasonLabel);
    const { outcome, usage } = selectTurnOutcome(turn);
    if (turn.lastContextUsed !== undefined && turn.lastContextUsed > 0) {
      emit({
        type: 'assistant',
        message: { usage: { input_tokens: turn.lastContextUsed }, content: [] },
      });
    }
    // A provider failure that `agy` reported as a banner and that produced no answer at all ends
    // the turn as that failure, whatever stop reason came with it: an `end_turn` on a bare banner
    // would otherwise be recorded as a successful turn and silently swallow the message. A banner
    // that came beside an answer of its own is not that answer and does not end the turn: the body
    // stands and the fact is recorded on the process's own diagnostic channel, never on the wire,
    // where the provider's own words could carry a secret.
    if (turn.inlineError !== undefined && turn.finalText.trim() === '') {
      const kind = turn.inlineError;
      emit({
        type: 'result',
        is_error: true,
        error_kind: kind,
        result: errorText(kind),
        ...(usage ? { usage, ...(model ? { modelUsage: { [model]: {} } } : {}) } : {}),
      });
      return;
    }
    if (turn.inlineError !== undefined) {
      process.stderr.write(`Gemini bridge: provider banner (${turn.inlineError}) came beside an answer and is kept as a diagnostic\n`);
    }
    if (outcome.kind === 'resolved') {
      const classified = classifyStopReason(outcome.stopReason, turn.finalText);
      emit({
        type: 'result',
        is_error: classified.isError,
        result: classified.result,
        ...(classified.stopReason ? { stop_reason: classified.stopReason } : {}),
        ...(classified.partialResult ? { partial_result: classified.partialResult } : {}),
        ...(usage ? { usage, ...(model ? { modelUsage: { [model]: {} } } : {}) } : {}),
      });
    } else {
      const rejection = { code: outcome.error.code, message: outcome.error.rawMessage ?? outcome.error.message };
      const kind = errorKind(rejection);
      emit({
        type: 'result',
        is_error: true,
        ...(kind === 'quota' || kind === 'rate_limited' || kind === 'transient_network' || kind === 'request_rejected' ? { error_kind: kind } : {}),
        result: errorText(kind),
        ...(usage ? { usage, ...(model ? { modelUsage: { [model]: {} } } : {}) } : {}),
      });
    }
  };

  // `agy` sometimes answers a provider failure with the banner and then never settles
  // `session/prompt` at all (recorded: 26 minutes of nothing). Cancel the turn once the grace
  // period is up; the result the banner already decided then ends the round instead of hanging it.
  const armBannerWatchdog = (turn: ActiveTurn): void => {
    if (turn.bannerTimer) return;
    turn.bannerTimer = setTimeout(() => {
      turn.bannerTimer = undefined;
      if (activeTurn !== turn) return;
      turn.cancelled = true;
      write({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } });
      finalizeTurn(turn);
    }, config.inlineErrorTimeoutMs ?? 15_000);
    turn.bannerTimer.unref();
  };

  const sendPrompt = (turn: ActiveTurn, promptBlocks: Json[], steerReqId?: string): void => {
    const previousPromptId = turn.latestPromptId;
    let promptId = 0;
    let record!: PromptRecord;
    // Process JSON-RPC responses synchronously in strict stdout FIFO order so a
    // `session/update` arriving in the same pipe chunk never overtakes `previousPromptId`
    // settling on the preceding line.
    promptId = sendRequest(
      'session/prompt',
      { sessionId, prompt: promptBlocks },
      (res) => {
        if (activeTurn !== turn) return;
        turn.inFlightPrompts.delete(promptId);
        const stepUsage = readUsage(res?.usage);
        const stopReason = res?.stopReason;
        const isCleanStop = isCleanStopReason(stopReason);
        record.outcome = { kind: 'resolved', stopReason, ...(stepUsage ? { usage: stepUsage } : {}) };

        const awaiting = turn.awaitingSteer;
        if (awaiting && awaiting.previousPromptId === promptId) {
          if (isCleanStop && !turn.cancelled) {
            // Do not confirm solely on `previousPromptId` settling (even without usage): an ACP
            // server can finish `p1` without usage and still reject `steerPromptId` with `-32602`.
            // Wait for genuine execution progress or a non-error resolution of `steerPromptId`.
            awaiting.previousFinished = true;
          }
        } else if (awaiting && awaiting.steerPromptId === promptId) {
          if (isCleanStop && !turn.cancelled) {
            confirmAwaitingSteer(turn);
          } else if ((stopReason === 'max_tokens' || stopReason === 'max_turn_requests') && !turn.cancelled) {
            // The steered prompt actually executed and hit a model limit; confirm it so the
            // host does not silently resend an already-executed prompt.
            confirmAwaitingSteer(turn);
          } else {
            rejectAwaitingSteer(
              turn,
              stopReason === 'cancelled' || turn.cancelled ? 'turn cancelled' : 'steer rejected',
            );
          }
        }

        if (turn.inFlightPrompts.size > 0) return;
        finalizeTurn(turn);
      },
      (err) => {
        if (activeTurn !== turn) return;
        turn.inFlightPrompts.delete(promptId);
        const awaiting = turn.awaitingSteer;
        const isUnconfirmedSteer = Boolean(awaiting && awaiting.steerPromptId === promptId);
        record.outcome = { kind: 'rejected', error: err, ...(isUnconfirmedSteer ? { rejectedSteer: true } : {}) };
        if (isUnconfirmedSteer) {
          const reason = isUnsupportedSteerError(err) ? 'unsupported' : 'steer rejected';
          rejectAwaitingSteer(turn, reason);
          if (turn.latestPromptId === promptId && turn.inFlightPrompts.size > 0) {
            turn.latestPromptId = [...turn.inFlightPrompts].at(-1)!;
          }
          if (reason === 'unsupported') {
            rejectPendingSteers(turn, 'unsupported');
          } else if (turn.inFlightPrompts.size > 0 && !turn.cancelled) {
            flushNextSteer(turn);
          }
        }
        if (turn.inFlightPrompts.size > 0) return;
        finalizeTurn(turn);
      },
    );
    record = {
      id: promptId,
      isSteer: steerReqId !== undefined,
      ...(steerReqId !== undefined ? { steerReqId } : {}),
      accepted: steerReqId === undefined,
    };
    turn.inFlightPrompts.add(promptId);
    turn.prompts.push(record);
    turn.promptById.set(promptId, record);
    turn.latestPromptId = promptId;
    if (steerReqId !== undefined) {
      turn.awaitingSteer = {
        requestId: steerReqId,
        steerPromptId: promptId,
        previousPromptId,
        previousFinished: false,
      };
    }
  };

  const flushNextSteer = (turn: ActiveTurn): void => {
    if (activeTurn !== turn || turn.cancelled || closed || turn.awaitingSteer || turn.inFlightPrompts.size === 0) {
      return;
    }
    const nextSteer = turn.pendingSteers.shift();
    if (!nextSteer) return;
    sendPrompt(turn, [{ type: 'text', text: nextSteer.text }], nextSteer.id);
  };

  const confirmAwaitingSteer = (turn: ActiveTurn): void => {
    const awaiting = turn.awaitingSteer;
    if (!awaiting) return;
    turn.awaitingSteer = null;
    const rec = turn.promptById.get(awaiting.steerPromptId);
    if (rec) rec.accepted = true;
    ackSteer(awaiting.requestId, true);
    flushNextSteer(turn);
  };

  const confirmIfExecutionProgress = (turn: ActiveTurn): void => {
    if (turn.awaitingSteer?.previousFinished && !turn.cancelled) {
      confirmAwaitingSteer(turn);
    }
  };

  const handleUpdate = (msg: Json): void => {
    if (msg.method !== 'session/update') return;
    const p = msg.params ?? {};
    const turn = activeTurn;
    if (!sessionId || (p.sessionId && p.sessionId !== sessionId) || !turn) return;
    const update = p.update;
    if (!update || typeof update !== 'object') return;
    if (update.sessionUpdate === 'usage_update' && typeof update.used === 'number' && Number.isFinite(update.used) && update.used >= 0) {
      turn.lastContextUsed = update.used;
      return;
    }
    if (update.sessionUpdate === 'agent_thought_chunk') {
      const text = update.content?.type === 'text' && typeof update.content.text === 'string' ? update.content.text : '';
      if (text !== '') confirmIfExecutionProgress(turn);
      return;
    }
    if (update.sessionUpdate === 'agent_message_chunk') {
      const text = update.content?.type === 'text' && typeof update.content.text === 'string' ? update.content.text : '';
      if (text !== '') {
        // A bare provider banner is not an answer: it must not ACK a pending steer, pollute the
        // reply with an English fragment, or count as the turn's text. Ordinary prose that merely
        // quotes the banner is a message like any other and takes the branch below.
        const inlineKind = geminiInlineErrorKind(text);
        if (inlineKind !== null) {
          turn.inlineError = inlineKind;
          armBannerWatchdog(turn);
        } else {
          confirmIfExecutionProgress(turn);
          turn.finalText += text;
          emit({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text } } });
        }
      }
      return;
    }
    if (update.sessionUpdate === 'tool_call') {
      const toolId = typeof update.toolCallId === 'string' ? update.toolCallId : '';
      if (toolId && !turn.startedTools.has(toolId)) {
        confirmIfExecutionProgress(turn);
        turn.startedTools.add(toolId);
        emit({
          type: 'assistant',
          message: {
            content: [{
              type: 'tool_use',
              id: toolId,
              name: normalizeToolName(update.name ?? update.title),
              input: update.args ?? update.rawInput ?? {},
            }],
          },
        });
      }
      return;
    }
    if (update.sessionUpdate === 'tool_call_update') {
      const toolId = typeof update.toolCallId === 'string' ? update.toolCallId : '';
      const status = typeof update.status === 'string' ? update.status : '';
      if (toolId && (status === 'completed' || status === 'failed') && !turn.completedTools.has(toolId)) {
        confirmIfExecutionProgress(turn);
        turn.completedTools.add(toolId);
        emit({
          type: 'user',
          message: {
            content: [{
              type: 'tool_result',
              tool_use_id: toolId,
              content: update.rawOutput ?? update.content ?? '',
              is_error: status === 'failed',
            }],
          },
        });
      }
    }
  };

  createInterface({ input: child.stdout }).on('line', (line) => {
    let msg: Json;
    try { msg = JSON.parse(line); } catch { return; }
    if (msg.method && msg.id !== undefined) {
      if (msg.method === 'session/request_permission') {
        if (activeTurn) confirmIfExecutionProgress(activeTurn);
        const allow = shouldAllowPermission(msg.params, tychoTools, workspace);
        const optionId = pickPermissionOption(msg.params?.options, allow);
        write({
          jsonrpc: '2.0',
          id: msg.id,
          result: { outcome: optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' } },
        });
        return;
      }
      write({ jsonrpc: '2.0', id: msg.id, error: { code: -32600, message: 'Request rejected' } });
      return;
    }
    if (msg.method) { handleUpdate(msg); return; }
    const entry = pending.get(msg.id);
    if (!entry) return;
    pending.delete(msg.id);
    if (msg.error) {
      const code = typeof msg.error.code === 'number' && Number.isFinite(msg.error.code) ? msg.error.code : undefined;
      const rawMessage = typeof msg.error.message === 'string' ? msg.error.message : undefined;
      // `-32000` is ACP's generic server error: only its message says whether credentials are
      // missing or the provider had a network outage. `rawMessage` still carries the server text
      // for `causeOf`-style consumers; only the reason written to stderr is categorised.
      const failure = isTransientNetworkError(rawMessage ?? '')
        ? 'acp transient network error'
        : code === -32000 && AUTH_ERROR_MESSAGE.test(rawMessage ?? '')
          ? 'acp authentication required'
          : `acp request rejected: ${entry.method}${code !== undefined ? ` (${code})` : ''}`;
      const err = new Error(failure) as Error & { code?: number; rawMessage?: string };
      if (code !== undefined) err.code = code;
      if (rawMessage !== undefined) err.rawMessage = rawMessage;
      entry.reject(err);
    } else {
      entry.resolve(msg.result);
    }
  });

  const buffered: string[] = [];
  let handleInput: ((line: string) => void) | undefined;
  const rejectBufferedControls = (reason: string): void => {
    for (const line of buffered.splice(0)) {
      let msg: Json;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg.type === 'control_request' && typeof msg.request_id === 'string') {
        ackSteer(msg.request_id, false, reason);
      }
    }
  };

  child.on('error', () => {
    closed = true;
    rejectBufferedControls('acp server failed to start');
    if (activeTurn) rejectPendingSteers(activeTurn, 'acp server failed to start');
    for (const p of pending.values()) p.reject(new Error('acp server failed to start'));
    pending.clear();
  });
  child.on('close', () => {
    closed = true;
    rejectBufferedControls('acp server closed');
    if (activeTurn) rejectPendingSteers(activeTurn, 'acp server closed');
    for (const p of pending.values()) p.reject(new Error('acp server closed'));
    pending.clear();
    if (initialized) process.exitCode = 1;
    process.stdin.destroy();
  });

  const input = createInterface({ input: process.stdin });
  input.on('line', (line) => {
    if (handleInput) handleInput(line);
    else buffered.push(line);
  });
  input.on('close', () => {
    child.stdin.end();
    child.kill();
  });

  try {
    const initRes = await call('initialize', {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: 'tycho', version: '1' },
    });

    const mcpEnv: Record<string, string> = {
      ...(config.mcp.env ?? {}),
      TYCHO_MCP_SCHEMA_DIALECT: 'openapi',
    };
    const mcpServers = [{
      name: 'tycho',
      command: config.mcp.command,
      args: config.mcp.args,
      env: Object.entries(mcpEnv).map(([name, value]) => ({ name, value })),
    }];
    const sessionParams = {
      ...(config.resume ? { sessionId: config.resume } : {}),
      cwd: workspace ?? process.cwd(),
      mcpServers,
      _meta: { antigravity: { systemPrompt: { append: config.prompt } } },
    };
    const session = await call(config.resume ? 'session/load' : 'session/new', sessionParams);
    sessionId = typeof session?.sessionId === 'string' && session.sessionId !== '' ? session.sessionId : (config.resume ?? '');
    if (!sessionId || (config.resume && sessionId !== config.resume)) throw new Error('session verification failed');

    let effortApplied = false;
    if (config.model) {
      const optionModels = configOptionValues(session, 'model');
      const models = availableModelIds(session);
      const combined = config.effort ? `${config.model}-${config.effort}` : undefined;
      if (optionModels.includes(config.model)) {
        await call('session/set_config_option', { sessionId, configId: 'model', value: config.model });
      } else if (combined && models.includes(combined)) {
        await call('session/set_model', { sessionId, modelId: combined });
        effortApplied = true;
      } else if (models.includes(config.model)) {
        await call('session/set_model', { sessionId, modelId: config.model });
      } else {
        try {
          await call('session/set_model', { sessionId, modelId: config.model });
        } catch {
          await call('session/set_config_option', { sessionId, configId: 'model', value: config.model });
        }
      }
    }
    if (config.effort && !effortApplied) {
      const levels = configOptionValues(session, 'thought_level');
      if (levels.length && !levels.includes(config.effort)) throw new Error('requested effort unavailable');
      await call('session/set_config_option', { sessionId, configId: 'thought_level', value: config.effort });
    }
    model = config.model ?? session?.models?.currentModelId ?? model;

    const reported = extractReportedTools(initRes, session, config.tools);
    const acpVersion = typeof initRes?.agentInfo?.version === 'string' && initRes.agentInfo.version.trim() !== ''
      ? initRes.agentInfo.version.trim()
      : undefined;
    const steerCapability = routerSteerForAdapter(geminiAdapter, acpVersion, 'agy');
    initialized = true;
    emit({
      type: 'system',
      subtype: 'init',
      tools: reported.tools,
      tools_verified: reported.verified,
      session_id: sessionId,
      ...(acpVersion ? { executor_version: acpVersion } : {}),
    });

    handleInput = (line) => {
      let msg: Json;
      try { msg = JSON.parse(line); } catch { return; }
      if (msg.type === 'control_request' && msg.request?.subtype === 'interrupt') {
        if (!activeTurn) {
          emit({ type: 'control_response', response: { request_id: msg.request_id, subtype: 'error' } });
        } else {
          activeTurn.cancelled = true;
          rejectPendingSteers(activeTurn, 'turn cancelled');
          write({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } });
          emit({ type: 'control_response', response: { request_id: msg.request_id, subtype: 'success' } });
        }
        return;
      }
      if (msg.type === 'control_request' && msg.request?.subtype === 'steer') {
        if (!steerCapability.supported) {
          ackSteer(msg.request_id, false, 'unsupported');
          return;
        }
        const text = typeof msg.request?.text === 'string' ? msg.request.text : '';
        if (!activeTurn || text === '' || closed) {
          ackSteer(msg.request_id, false, 'no active turn');
        } else if (activeTurn.cancelled) {
          ackSteer(msg.request_id, false, 'turn cancelled');
        } else if (activeTurn.awaitingSteer) {
          activeTurn.pendingSteers.push({ id: msg.request_id, text });
        } else {
          sendPrompt(activeTurn, [{ type: 'text', text }], msg.request_id);
        }
        return;
      }
      if (msg.type !== 'user' || activeTurn) return;
      const parts = Array.isArray(msg.message?.content) ? msg.message.content : [];
      const promptBlocks: Json[] = [];
      for (const part of parts) {
        if (!part || typeof part !== 'object') continue;
        if (part.type === 'text' && typeof part.text === 'string') {
          promptBlocks.push({ type: 'text', text: part.text });
        } else if (
          part.type === 'image' &&
          part.source &&
          typeof part.source === 'object' &&
          part.source.type === 'base64' &&
          typeof part.source.media_type === 'string' &&
          typeof part.source.data === 'string'
        ) {
          promptBlocks.push({
            type: 'image',
            mimeType: part.source.media_type,
            data: part.source.data,
          });
        }
      }
      if (!promptBlocks.some((block) => block.type === 'text')) {
        promptBlocks.unshift({ type: 'text', text: '' });
      }
      const turn: ActiveTurn = {
        gen: ++turnGen,
        inFlightPrompts: new Set(),
        prompts: [],
        promptById: new Map(),
        latestPromptId: 0,
        awaitingSteer: null,
        pendingSteers: [],
        cancelled: false,
        finalText: '',
        startedTools: new Set(),
        completedTools: new Set(),
      };
      activeTurn = turn;
      sendPrompt(turn, promptBlocks);
    };
    for (const line of buffered.splice(0)) handleInput(line);
  } catch (error) {
    rejectBufferedControls('initialization failed');
    child.stdin.end();
    child.kill();
    input.close();
    throw error;
  }
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    const allowed = /^(acp authentication required|acp transient network error|session verification failed|requested effort unavailable|MCP verification failed|acp request rejected: [a-zA-Z/_-]+(?: \(-?[0-9]+\))?|acp server closed|acp server failed to start|missing bridge arguments|invalid bridge configuration)$/;
    process.stderr.write(`Gemini bridge: ${error instanceof Error && allowed.test(error.message) ? error.message : 'initialization failed'}\n`);
    process.exitCode = 1;
  });
}
