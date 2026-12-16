import { codexSideAsk } from './side-ask.ts';
import { codexWorkerMcp } from './worker-mcp.ts';
import { bridgeLead } from './lead-launch.ts';
import { parseLeadStreamJson } from './claude.ts';
import { codexRouterEnv } from './codex-env.ts';
import { join, win32 } from 'node:path';
import { createResultReader, batchResult, exitDiagnostic } from './result-stream.ts';
import type { ResultLimits, ResultReader } from './result-stream.ts';
import { checkTierText, codexLines, codexSettings } from './tier.ts';
import { codexEmailIdentity, codexSecretStrings, decodeCodexOAuthLease, isCodexOAuthLease, isCodexOAuthSecret, materializeCodexWorkerHome } from './codex-auth.ts';
import { readCommand } from './shell.ts';
import type { Adapter, AmbientPolicy, DiagnosticLevel, FileChange, InstallPlace, ModelInfo, NormalizedEvent, QuotaReading, QuotaStep, QuotaWindow, Reading, ReadingError, Tier, ToolCall, Turn, Usage } from './types.ts';
import { addUsage } from './usage.ts';
import { KEY_VALUE_LINES } from '../shared/tier-form.ts';
import { isTransientNetworkError } from '../shared/transient-error.ts';
import { isGatewayOwner } from '../shared/logins.ts';

// guess: the reasoning levels the CLI's own model catalog lists (read from `codex debug
// models` on 0.162.0: low, medium, high, xhigh, max); a level outside this list is the
// owner's own text and rides the tier as it stands.
const TIER_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
// Non-interactive execution: Workers run unattended with the machine as the isolation boundary.
// Defaulting sandbox_mode to `danger-full-access` aligns Codex with Claude (bypassPermissions),
// Gemini (--dangerously-skip-permissions), and DSH (danger-full-access) so Workers never fail
// silently on machines whose ~/.codex/config.toml left the default read-only sandbox. Accounts
// may tighten via permissionMode (`workspace-write` / `read-only`) or choose `inherit-machine`
// to defer completely to the machine's native `~/.codex/config.toml`.
const WORKER_MODE = 'danger-full-access';
const PERMISSION_MODES = ['danger-full-access', 'workspace-write', 'read-only', 'inherit-machine'] as const;
const NON_INTERACTIVE_ARGS = ['-c', 'approval_policy="never"'];

// What this executor takes from the host it runs on (Adapter.ambient). Codex reads its own
// configuration in layers — `~/.codex/config.toml` (the owner's interactive setup, where the
// desktop app writes `service_tier = "ultrafast"`), the repository's `.codex/config.toml`, and the
// command line's session flags — so a `-c` on the command line is what reaches an unattended round
// without touching the machine's files. Recorded (tests/fixtures/codex/0.172.0): the schema's
// `TurnStartParams.serviceTierForTurn` says "Use \"default\" for standard speed.", the `-c` layer
// is `ConfigLayerSource.sessionFlags`, and a value of the wrong type fails the whole command
// (`-c service_tier=0`: "invalid type: integer `0`, expected a string") — so the quoting below is
// what `-c` needs. A feature name the CLI does not know is taken as a plain config value and
// changes nothing (`-c features.no_such_feature_xyz=false` exits 0), while `--disable <name>` on
// an unknown feature is refused; these are `-c` values, so an older CLI without these features
// runs as before.
//
// The declaration is one value: the Router bridge (service/router-codex.ts) starts the same CLI
// and reads `codexAmbientArgs()` from here, so the neutral arguments cannot drift from what this
// says.
export const CODEX_AMBIENT: AmbientPolicy = {
  speedNeutralArgs: ['-c', 'service_tier="default"', '-c', 'features.fast_mode=false', '-c', 'features.ultrafast_mode=false'],
  pinned: [
    '服务速度与计费档：命令行会话层写死 service_tier="default" 与 features.fast_mode/ultrafast_mode=false，压过宿主 ~/.codex/config.toml 的 user 层与仓库 .codex/config.toml 的 project 层（实测 0.172.0：值从 "ultrafast" 变 "default"，来源从 user 层变 sessionFlags 层）；托管登录另在隔离 CODEX_HOME 的 config.toml 里剥掉这三个键（顶层与 [features] 小节）',
    '机器自有登录下模型、推理强度、MCP 服务器、沙箱与审批等仍按机器自己的 config.toml 生效：tycho 只钉速度与计费档，不替机器决定它自己选的东西；档位文本里显式写的 service_tier 仍然后写胜出',
  ],
};

// The neutral arguments every entry point gives the CLI before the tier's own `-c` arguments: a
// later `-c` for the same key wins, so an explicit `service_tier` in the tier text still takes
// effect while the host's interactive setting never does.
export function codexAmbientArgs(): readonly string[] {
  return CODEX_AMBIENT.speedNeutralArgs ?? [];
}

// How a managed login reaches the CLI: the store it must read instead of the machine's own. The
// Router bridge and a Side Ask both start it this way, so the arguments are written once.
export function codexCredentialStoreArgs(store: 'file' | 'api-key'): string[] {
  return store === 'file'
    ? ['-c', 'cli_auth_credentials_store="file"']
    : ['-c', 'model_provider="openai"', '-c', 'cli_auth_credentials_store="ephemeral"'];
}

function sandboxArgs(turn: Turn, tierEntries: readonly { key: string; value: string }[]): string[] {
  if (turn.permissionMode === 'inherit-machine') return [];
  if (!turn.permissionMode && tierEntries.some(({ key }) => key === 'sandbox_mode')) return [];
  const mode = turn.permissionMode ?? WORKER_MODE;
  return ['-c', `sandbox_mode="${mode}"`];
}

// Add this round's delivery and materials directories without replacing roots from the
// machine's config. --add-dir takes one raw argv path; the existing machine-side placeholder
// substitution handles spaces and quotes without TOML encoding or a shell. Always passed when
// present, including read-only rounds so brief.md/followup.md can be read and review/report
// artifacts can be written.
function writableRoots(turn: Turn): string[] {
  const dirs: string[] = [];
  if (turn.artifactsDir !== undefined) dirs.push('--add-dir', turn.artifactsDir);
  if (turn.materialsDir !== undefined && turn.materialsDir !== turn.artifactsDir) {
    dirs.push('--add-dir', turn.materialsDir);
  }
  return dirs;
}

// Where the CLI keeps its own configuration and reads its instructions, from the recording in
// tests/fixtures/executor-native-entry/: `$CODEX_HOME/AGENTS.md`, unless `AGENTS.override.md` is
// beside it. Tycho does not write that file; the directory is still where the login and the
// round's own configuration live.
const EXECUTOR_HOME = { env: 'CODEX_HOME', dir: '.codex' };
// Codex's native memories pass through; tycho does not disable memories or native MCPs.
const MEMORY = { scope: 'shared' as const };
// What a machine lists of the CLI's own configuration, spending nothing (the same recordings):
// the MCP servers it has on, read from the configuration without starting any.
const CONFIG = [
  { kind: 'mcp' as const, argv: ['codex', 'mcp', 'list', '--json'], parse: parseMcpList },
  { kind: 'connectors' as const, unasked: '随 ChatGPT 登录带来的应用（codex_apps），机器上问不出来' },
];

// The names `codex mcp list --json` lists of the servers that are on.
function parseMcpList(stdout: string): string[] | undefined {
  let answer: unknown;
  try { answer = JSON.parse(stdout); } catch { return undefined; }
  if (!Array.isArray(answer)) return undefined;
  return answer.flatMap((each) => {
    const server = object(each);
    return server && typeof server.name === 'string' && server.enabled !== false ? [server.name] : [];
  });
}

type Json = Record<string, unknown>;
function object(value: unknown): Json | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Json : undefined;
}
function lineOf(text: string): Json | undefined {
  try { return object(JSON.parse(text)); } catch { return undefined; }
}

// The strengths one model of the CLI's catalog takes, in its own order.
function effortsOf(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    const effort = object(entry)?.effort;
    return typeof effort === 'string' && effort !== '' ? [effort] : [];
  });
}

// Recorded (tests/fixtures/codex/0.162.0/models.json): one JSON object whose `models` list
// is the CLI's own catalog. `slug` is what a tier writes, `visibility` says whether the
// CLI's picker hides it, and each model carries the strengths it takes — which differ from
// model to model, so they are read per model and never from one table.
export function parseCodexModels(stdout: string): ModelInfo[] {
  let answer: Json | undefined;
  try {
    answer = object(JSON.parse(stdout));
  } catch {
    return [];
  }
  const models = answer?.models;
  if (!Array.isArray(models)) return [];
  return models.flatMap((entry) => {
    const model = object(entry);
    const id = model?.slug;
    if (!model || typeof id !== 'string' || id === '') return [];
    const name = typeof model.display_name === 'string' && model.display_name !== '' ? model.display_name : undefined;
    const hasEffortArray = Array.isArray(model.supported_reasoning_levels);
    const efforts = effortsOf(model.supported_reasoning_levels);
    const fallback = model.default_reasoning_level;
    return [{
      id,
      ...(name === undefined ? {} : { name }),
      ...(hasEffortArray ? { efforts } : {}),
      ...(typeof fallback === 'string' && fallback !== '' ? { defaultEffort: fallback } : {}),
      ...(model.visibility === 'hide' ? { hidden: true } : {}),
      ...(Array.isArray(model.input_modalities) && model.input_modalities.every(v => typeof v === 'string')
        ? { multimodal: model.input_modalities.includes('image') } : {}),
    }];
  });
}

// The id of the request a JSON-RPC line answers, when it answers one. Nothing else of a line
// is read here: the conversation is the adapter's, declared step by step below.
function replyId(line: string): number | undefined {
  const answer = lineOf(line);
  return typeof answer?.id === 'number' ? answer.id : undefined;
}

// The two steps of an app-server account read: initialize, wait for its
// answer, then say it is initialized and ask for the rate limits in the same breath. The
// handshake names this client, which is the only place its version is written. A `JSON-RPC`
// notification carries no id, and only the two requests are waited for.
export function accountSteps(version: string, method: string, params?: object): readonly QuotaStep[] {
  return [
    {
      say: [JSON.stringify({ id: 1, method: 'initialize', params: { clientInfo: { name: 'tycho', title: 'tycho', version } } })],
      answers: (line) => replyId(line) === 1,
    },
    {
      say: [JSON.stringify({ method: 'initialized', params: {} }), JSON.stringify({ id: 2, method, ...(params ? { params } : {}) })],
      answers: (line) => replyId(line) === 2,
    },
  ];
}

// One window of a rate-limit bucket. `primary` and `secondary` are the two windows a bucket
// may carry, either absent; standard lengths share the round events' window identifiers,
// and other lengths keep their minutes. A window whose share is not readable is left out.
function quotaWindowOf(bucket: string, key: string, value: unknown): QuotaWindow[] {
  const window = object(value);
  if (!window) return [];
  const percent = window.usedPercent;
  if (typeof percent !== 'number' || !(percent >= 0 && percent <= 100)) return [];
  const minutes = window.windowDurationMins;
  const duration = minutes === 300 ? 'five_hour' : minutes === 10080 ? 'seven_day'
    : typeof minutes === 'number' && Number.isFinite(minutes) && minutes > 0 ? `${minutes}m` : key;
  const name = bucket === 'codex' ? duration : `${bucket}_${duration}`;
  const resets = window.resetsAt;
  return [{ window: name, used: percent / 100, resets_at: typeof resets === 'number' && Number.isFinite(resets) ? new Date(resets * 1000).toISOString() : null }];
}

// What `account/rateLimits/read` answers (recorded on 0.167.1:
// tests/fixtures/codex/0.167.1/rate-limits). `rateLimitsByLimitId` is read when it is there
// and `rateLimits` only when it is not, so one bucket is never counted twice. The account's
// own id and everything else in the answer stay where they are.
export function parseRateLimits(answer: string): QuotaReading {
  const line = lineOf(answer);
  if (!line) return { problem: 'codex 的回答读不出来' };
  const payload = object(line.result) ?? line;
  const byId = object(payload.rateLimitsByLimitId);
  const buckets: [string, Json][] = byId
    ? Object.entries(byId).flatMap(([id, each]) => {
      const snapshot = object(each);
      return snapshot ? [[id, snapshot] as [string, Json]] : [];
    })
    : (() => {
      const one = object(payload.rateLimits);
      return one ? [[typeof one.limitId === 'string' && one.limitId !== '' ? one.limitId : 'codex', one] as [string, Json]] : [];
    })();
  const windows = buckets.flatMap(([id, snapshot]) => {
    const named = typeof snapshot.limitId === 'string' && snapshot.limitId !== '' ? snapshot.limitId : id;
    return [...quotaWindowOf(named, 'primary', snapshot.primary), ...quotaWindowOf(named, 'secondary', snapshot.secondary)];
  });
  return windows.length === 0 ? { problem: 'codex 没有报额度窗口' } : { windows };
}

// A turn's use. Codex counts the cached input inside its input (0.163.0 recorded: 15104 in, of
// them 12160 cached), so input here is what is left. It names no model and prices nothing.
function usageOf(value: unknown): Usage[] {
  const usage = object(value);
  const number = (key: string) => typeof usage?.[key] === 'number' ? usage[key] as number : 0;
  const cached = number('cached_input_tokens');
  return [{ inputTokens: Math.max(0, number('input_tokens') - cached), outputTokens: number('output_tokens'), cacheReadTokens: cached, cacheWriteTokens: number('cache_write_input_tokens') }];
}
// guess: authentication and quota wording has not been recorded yet. A network wording is
// read last, after quota and auth: a 429 or a 401 beside it stays that quota or credential.
function classify(message: string): ReadingError['kind'] {
  if (/\b(429|402)\b|quota|rate.limit|usage limit|credit balance/i.test(message)) return 'quota';
  if (/\b(401|403)\b|unauthorized|forbidden|not logged in|not authenticated|invalid api key/i.test(message)) return 'auth';
  if (isTransientNetworkError(message)) return 'network';
  return 'other';
}
// The top-level `error` and an `error` item go on past (a fallback notice, a configuration
// warning, "Reconnecting..."): the turn carries on, and only `turn.failed` stops it.
function diagnostic(message: unknown, level: DiagnosticLevel): NormalizedEvent[] {
  if (typeof message !== 'string') return [];
  return [level === 'fatal' ? { kind: 'diagnostic', level, message, cause: classify(message) } : { kind: 'diagnostic', level, message }];
}
const text = (value: unknown): string | undefined => typeof value === 'string' && value !== '' ? value : undefined;
const OPS: Record<string, FileChange['op']> = { add: 'add', update: 'update', delete: 'delete' };
const ITEM_TYPES: Record<string, string> = {
  command_execution: 'command_execution',
  commandExecution: 'command_execution',
  file_change: 'file_change',
  fileChange: 'file_change',
  web_search: 'web_search',
  webSearch: 'web_search',
  mcp_tool_call: 'mcp_tool_call',
  mcpToolCall: 'mcp_tool_call',
};

// The changes a `file_change` / `fileChange` item lists: a path and add, update or delete.
// No patch: Codex's JSON does not carry one.
function changesOf(item: Json): FileChange[] {
  if (!Array.isArray(item.changes)) return [];
  return item.changes.flatMap((entry) => {
    const change = object(entry);
    const path = text(change?.path);
    if (!path) return [];
    const rawKind = typeof change!.kind === 'string' ? change!.kind : text(object(change!.kind)?.type);
    const op = rawKind ? OPS[rawKind] : undefined;
    return [{ path, ...(op ? { op } : {}) }];
  });
}

// What one tool item is, from whichever of its lines arrives (`codex exec --json` snake_case or
// `codex app-server` camelCase): an item carries all of it on start and again on completion.
function callOf(item: Json, kind: string): ToolCall | undefined {
  switch (kind) {
    case 'command_execution': {
      const command = text(item.command);
      if (!command) return undefined;
      const { title, category, paths } = readCommand(command);
      return { category, name: kind, title, input: command, ...(paths ? { paths } : {}) };
    }
    // Recorded only from Codex's own protocol source: a change may come only completed.
    case 'file_change': {
      const paths = changesOf(item).map((change) => change.path);
      const title = paths.length > 1 ? `${paths[0]} 等 ${paths.length} 个文件` : paths[0] ?? kind;
      return { category: 'edit', name: kind, title, ...(paths.length ? { paths } : {}) };
    }
    case 'web_search': {
      const query = text(item.query);
      return { category: 'search', name: kind, title: query ?? kind, ...(query ? { input: query } : {}) };
    }
    case 'mcp_tool_call': {
      const tool = text(item.tool) ?? kind;
      const server = text(item.server);
      const input = item.arguments === undefined ? undefined : JSON.stringify(item.arguments, null, 2);
      return { category: 'other', name: tool, title: server ? `${server} · ${tool}` : tool, ...(input ? { input } : {}) };
    }
    default:
      return undefined;
  }
}

// What an MCP call's result says: the text blocks of its content (recorded,
// fixtures/readonly/codex/codex-readonly-mcp.ndjson). A refusal comes this way too, with
// `error: null`; other kinds of block (an image) are not text to show.
function mcpText(result: unknown): string | undefined {
  const content = object(result)?.content;
  if (!Array.isArray(content)) return undefined;
  return text(content.flatMap((block) => {
    const each = object(block);
    return each?.type === 'text' && typeof each.text === 'string' ? [each.text] : [];
  }).join('\n'));
}

function endOf(id: string, item: Json, kind: string, call: ToolCall): NormalizedEvent {
  const isError = item.status === 'failed' || item.status === 'declined' || (kind === 'mcp_tool_call' && Boolean(item.error));
  const output = text(item.aggregated_output) ?? text(item.aggregatedOutput) ?? mcpText(item.result);
  const exitCode = typeof item.exit_code === 'number' ? item.exit_code : typeof item.exitCode === 'number' ? item.exitCode : undefined;
  const reason = text(object(item.error)?.message)
    ?? (typeof item.error === 'string' ? text(item.error) : undefined)
    ?? (item.status === 'declined' ? 'Codex 没有批准，命令没有执行' : undefined);
  const changes = kind === 'file_change' && !isError ? changesOf(item) : [];
  return {
    kind: 'tool.end',
    id,
    isError,
    call,
    ...(output ? { output: { text: output } } : {}),
    ...(exitCode !== undefined ? { exitCode } : {}),
    ...(reason ? { reason } : {}),
    ...(changes.length ? { changes } : {}),
  };
}

// Shared public tool projection for both Worker (`codex exec --json`) and Lead (`service/router-codex.ts`).
// Never projects hidden `reasoning`, `plan`, or `userMessage` items.
export function codexItemEvents(phase: 'started' | 'completed', rawItem: unknown): NormalizedEvent[] {
  const item = object(rawItem);
  if (!item || typeof item.type !== 'string' || typeof item.id !== 'string' || item.id === '') return [];
  const kind = ITEM_TYPES[item.type];
  if (!kind) return [];
  const call = callOf(item, kind);
  if (!call) return [];
  return phase === 'started' ? [{ kind: 'tool.start', id: item.id, ...call }] : [endOf(item.id, item, kind, call)];
}

function events(line: Json): NormalizedEvent[] {
  if (line.type === 'error') return diagnostic(line.message, 'warning');
  if (line.type === 'turn.failed') return diagnostic(object(line.error)?.message, 'fatal');
  if (line.type === 'turn.completed') return [{ kind: 'usage', usage: usageOf(line.usage) }, { kind: 'turn.end' }];
  if (line.type !== 'item.started' && line.type !== 'item.completed') return [];
  const item = object(line.item);
  if (!item || typeof item.type !== 'string') return [];
  if (line.type === 'item.completed' && item.type === 'error') return diagnostic(item.message, 'warning');
  if (line.type === 'item.completed' && item.type === 'agent_message' && typeof item.text === 'string') return [{ kind: 'text', text: item.text }];
  if (line.type === 'item.completed' && item.type === 'reasoning' && typeof item.text === 'string') return [{ kind: 'thinking', text: item.text }];
  return codexItemEvents(line.type === 'item.started' ? 'started' : 'completed', item);
}

// Codex takes its tier on the command line, one argument per line. What an argument
// cannot carry is a NUL; what a value cannot carry is the newline that would have ended
// its line.
function checkTier(tier: Tier): string | undefined {
  const text = tier.text;
  if (text === '') return undefined;
  const why = checkTierText(text);
  if (why) return why;
  if (text.includes('\0')) return '内容里有 tycho 传不过去的字符';
  for (const { at, line } of codexLines(text)) {
    const equal = line.indexOf('=');
    if (equal < 0) return `第 ${at} 行没有 =，每行要写成 键=值`;
    if (line.slice(0, equal).trim() === '') return `第 ${at} 行的键是空的，每行要写成 键=值`;
  }
  return undefined;
}

// The device-code screen, colours taken off: the first https link and the first code shaped as
// the CLI prints one (four characters, a hyphen, five). Both or nothing — a link alone is a
// screen still being printed.
const CONTROL = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-_]/g;
const DEVICE_URL = /https:\/\/[^\s\x00-\x1f]+/;
const DEVICE_CODE = /(?<![A-Za-z0-9-])[A-Z0-9]{4}-[A-Z0-9]{5}(?![A-Za-z0-9-])/;
export function readDeviceAuth(output: string): { url: string; code: string } | undefined {
  const plain = String(output).replace(CONTROL, '');
  const url = DEVICE_URL.exec(plain)?.[0];
  const code = DEVICE_CODE.exec(plain)?.[0];
  return url === undefined || code === undefined ? undefined : { url, code };
}

const RECEIPT_BLOCK_RE = /```receipt[^\S\n]*\r?\n[\s\S]*?\r?\n?```/;

function createCodexResultReader(limits?: ResultLimits): ResultReader {
  const reading: Reading = { finished: false };
  let error: ReadingError | undefined;
  let turnFailed = false;
  return createResultReader({
    line(text) {
      const line = lineOf(text);
      if (!line) return false;
      let changed = false;
      if (line.type === 'thread.started' && typeof line.thread_id === 'string') {
        reading.sessionRef = line.thread_id;
        changed = true;
      }
      if (line.type === 'turn.completed') {
        if (!turnFailed) error = undefined;
        reading.finished = true;
        reading.usage = addUsage(reading.usage ?? [], usageOf(line.usage));
        changed = true;
      }
      if (line.type === 'turn.failed') {
        if (!turnFailed) error = undefined;
        turnFailed = true;
        changed = true;
      }
      for (const event of events(line)) {
        if (event.kind === 'text') {
          if (
            reading.text !== undefined &&
            RECEIPT_BLOCK_RE.test(reading.text) &&
            !RECEIPT_BLOCK_RE.test(event.text)
          ) {
            reading.text = `${reading.text}\n\n${event.text}`;
          } else {
            reading.text = event.text;
          }
          changed = true;
        }
        if (event.kind === 'diagnostic' && (!turnFailed || (event.level === 'fatal' && !error))) {
          error = { kind: event.cause ?? classify(event.message), message: event.message };
          changed = true;
        }
      }
      return changed;
    },
    state: () => ({ reading, error, turnFailed }),
    finish(exitCode, stderr) {
      // Error events alone do not fail a Run: the recordings show a metadata warning
      // as an item error and "Reconnecting..." as top-level errors, and a turn can
      // still complete after either. Only a failed turn or a non-zero exit does.
      if (turnFailed || (exitCode !== null && exitCode !== 0)) {
        const detail = error?.message || stderr.trim().slice(-2000);
        const message = exitDiagnostic(detail, exitCode);
        reading.error = { kind: classify(detail), message };
      }
      return reading;
    },
  }, limits);
}

const INSTALL_PLACES: readonly InstallPlace[] = [
  { kind: 'under', platforms: ['win32'], variable: 'LOCALAPPDATA', firstInstall: true, path: ['Programs', 'OpenAI', 'Codex', 'bin', 'codex.exe'] },
  { kind: 'under', platforms: ['win32'], variable: 'APPDATA', path: ['npm', 'codex.cmd'] },
  { kind: 'under', platforms: ['win32'], variable: 'APPDATA', path: ['npm', 'codex.exe'] },
  { kind: 'under', platforms: ['win32'], variable: 'LOCALAPPDATA', path: ['pnpm', 'codex.cmd'] },
  { kind: 'under', platforms: ['win32'], variable: 'USERPROFILE', path: ['.local', 'bin', 'codex.exe'] },
  { kind: 'under', platforms: ['win32'], variable: 'USERPROFILE', path: ['.local', 'bin', 'codex.cmd'] },
  { kind: 'under', platforms: ['win32'], variable: 'USERPROFILE', path: ['.volta', 'bin', 'codex.exe'] },
  { kind: 'under', platforms: ['win32'], variable: 'USERPROFILE', path: ['scoop', 'shims', 'codex.cmd'] },
  { kind: 'under', platforms: ['win32'], variable: 'USERPROFILE', path: ['.cargo', 'bin', 'codex.exe'] },
  { kind: 'under', platforms: ['darwin', 'linux'], variable: 'HOME', path: ['.local', 'bin', 'codex'] },
  { kind: 'under', platforms: ['darwin', 'linux'], variable: 'HOME', path: ['.npm-global', 'bin', 'codex'] },
  { kind: 'under', platforms: ['darwin', 'linux'], variable: 'HOME', path: ['.volta', 'bin', 'codex'] },
  { kind: 'under', platforms: ['darwin', 'linux'], variable: 'HOME', path: ['.cargo', 'bin', 'codex'] },
];

export const codexAdapter: Adapter = {
  lead: bridgeLead({
    managedHomeTag: 'codex', bridge: 'router-codex.ts',
    locateCommand: () => [codexAdapter.probe!.command],
    replyMode: 'phased',
    parseLine: parseLeadStreamJson,
  }, ({ env, token }) => codexRouterEnv(env, token)),
  upstreamNpmPackage: '@openai/codex',
  credentialLease: 'codex_oauth',
  roles: { worker: true, review: true, lead: true, sideAsk: true },
  leadAccess: { readonlyEnforcement: 'tool_sandbox', controllerSupported: true },
  get canRoute() { return this.roles.lead && this.lead != null; },
  workerInject: codexWorkerMcp,
  // The same email can be active in multiple workspaces.
  subscriptionIdentity: ({ quotaOwner, organizationId, planLabel }) =>
    !!quotaOwner && (isGatewayOwner(quotaOwner) || !!organizationId || /^(free|go|plus|pro)$/i.test(planLabel ?? '')),
  // Measured on codex app-server: `turn/steer` accepts mid-turn text pinned to `expectedTurnId`
  // and replies with an explicit JSON-RPC ack/error without issuing a second `turn/completed`.
  routerSteer: {
    supported: true,
    protocol: 'codex app-server turn/steer (expectedTurnId)',
  },
  ambient: CODEX_AMBIENT,
  // Honest declaration: Codex CLI's own sandbox flag is not a Host-verified external isolation
  // proof; no OS sandbox backend has been measured end-to-end with separate credential-free model
  // transport, empty HOME, filtered readonly mounts, and child-process inheritance.
  isolation: {
    supported: false,
    reason: 'codex 尚未在实测 OS 沙箱后端上完成空 HOME、只读过滤挂载、白名单环境、独立模型传输与零宿主凭据及子进程隔离继承验收',
    requirements: [
      'filteredReadonlyMounts',
      'emptyHome',
      'envAllowlist',
      'isolatedNetwork',
      'inheritToChildren',
      'separateModelTransport',
      'noSharedNativeSession',
      'noPlugins',
      'noHostCredentials',
    ],
  },
  // An API key is a login tycho can keep: `codex exec` takes it from this variable of its
  // launching environment, over whatever login the machine has of its own (recorded,
  // tests/fixtures/codex/0.162.0/api-key). A ChatGPT login is not one — the vendor rotates
  // it, so a copy on a second machine puts the first one out — and stays a machine's own.
  // No `credentialCheck`: `codex login status` does not look at this variable (measured on
  // 0.167.1: an empty CODEX_HOME with the variable set still answers Not logged in), so there
  // is no way to ask, without spending quota, whether a round would take the key. The
  // recording above is the whole of the claim.
  credential: () => ({ variable: 'CODEX_API_KEY' }),
  prepareCredential({ variable, credential, scratchDir, baseExecutorDir, taskDir }) {
    if (!isCodexOAuthSecret(credential) && !isCodexOAuthLease(credential)) {
      return { [variable]: credential };
    }
    const lease = decodeCodexOAuthLease(credential);
    if (!lease) throw new Error('Codex 授权凭据损坏，无法为这一轮准备隔离登录目录');
    const targetHome = taskDir ? join(taskDir, 'codex-home') : join(scratchDir, 'codex-home');
    return materializeCodexWorkerHome(lease, targetHome, baseExecutorDir);
  },
  secretStrings: codexSecretStrings,
  // Host-brokered ChatGPT device-auth comes first (one login on Host, leased with refresh_token
  // stripped to every machine), followed by OpenAI API key; 'machine' is used by machines.tsx only.
  accountLogin: ['device', 'key', 'machine'],
  // Recorded (tests/fixtures/login-status): `codex --version` prints its version on stdout.
  probe: { command: 'codex', version: ['--version'] },
  installs: INSTALL_PLACES,
  installDiagnostics: {
    unsafePaths: [
      { platforms: ['win32'], pattern: /\\(?:WindowsApps|resources\\app|Codex\\resources)(?:\\|$)/i },
      { platforms: ['win32'], pattern: /\\Programs\\Codex\\codex\.exe$/i },
    ],
    verifyStandaloneTarget({ resolvedPath, env, realpath }) {
      const home = env.USERPROFILE || env.userprofile;
      if (!home) return false;
      // The official Codex Windows installer publishes its bin through a junction into a versioned release.
      const release = win32.relative(win32.join(realpath(home), '.codex', 'packages', 'standalone', 'releases'), resolvedPath);
      return Boolean(release && /^[^\\.][^\\]*\\(?:bin\\)?codex\.exe$/i.test(release));
    },
    firstInstallBlockReason({ repair, env, existsSync, inside }) {
      const home = env.USERPROFILE || env.userprofile;
      if (!home) return 'unsupported';
      if (Object.keys(env).some((key) => /^CODEX_(HOME|RELEASE|INSTALL.*)$/i.test(key) && env[key])) return 'unsupported';
      const standalone = win32.join(home, '.codex', 'packages', 'standalone');
      if (!inside(home, standalone)) return 'unsupported';
      if (!repair && existsSync(win32.join(standalone, 'current'))) return 'unsupported';
      return null;
    },
    firstInstall: {
      platforms: ['win32'],
      method: 'codex-install',
      repairMethod: 'codex-repair',
      vendorLabel: 'OpenAI',
      installUrlPs1: 'https://chatgpt.com/codex/install.ps1',
      extraEnv: { CODEX_NON_INTERACTIVE: '1' },
      localBootstrapHint: {
        win32: 'irm https://chatgpt.com/codex/install.ps1 | iex; codex --version',
        darwin: 'npm install -g @openai/codex@latest && codex --version',
        linux: 'npm install -g @openai/codex@latest && codex --version',
      },
    },
    desktopEvidence: {
      platforms: ['win32'],
      desktopLabel: 'Codex Desktop',
      files: [{ variable: 'LOCALAPPDATA', path: ['Programs', 'Codex', 'Codex.exe'] }],
      appxPackages: [
        { name: 'OpenAI.Codex', countsAsDesktop: true },
        { name: 'OpenAI.ChatGPT-Desktop', hintKey: 'chatgpt_desktop_present', countsAsDesktop: false },
      ],
    },
  },
  // Recorded (tests/fixtures/login-status): `codex login status` answers on its exit code —
  // 0 signed in — and prints its wording on stderr, where nothing reads it. The expired-token
  // case is not recorded. A failed probe gives no login verdict; model/list can work offline.
  loginStatus: ['login', 'status'],
  identityTalk: {
    argv: ['codex', 'app-server', '--listen', 'stdio://'],
    steps: (version) => accountSteps(version, 'account/read', { refreshToken: false }),
    parse: (line) => {
      const result = object(lineOf(line)?.result);
      if (result?.account === null) return { accountLabel: null, quotaOwner: null };
      const account = object(result?.account);
      if (account?.type === 'apiKey') return { accountLabel: null, quotaOwner: null };
      if (account?.type !== 'chatgpt') return {};
      return codexEmailIdentity(account.email, account.planType);
    },
  },
  // A ChatGPT login rotates its own tokens, so it stays on the machine that made it: the
  // device-code sign-in runs there, prints a link and a one-time code, and ends 0 once the owner
  // has entered the code elsewhere (tests/fixtures/codex/0.162.0/login-device). Only those two
  // are read off the screen; the success screen is not recorded and not read.
  signIn: { argv: ['codex', 'login', '--device-auth'], read: readDeviceAuth },
  // Native Codex session resume via `codex exec ... resume --all <sessionRef> <prompt>`.
  resumable: true,
  manualResumePrefix: 'codex resume --all',
  permissionModes: PERMISSION_MODES,
  home: EXECUTOR_HOME,
  nativeSkills: { path: ['skills'], managed: true },
  memory: MEMORY,
  config: CONFIG,
  // A tier is one `键=值` per line; the form edits the model and the reasoning effort and
  // leaves every other line, and the exact way its value was written, as it was.
  sideAsk: codexSideAsk(codexAmbientArgs, codexCredentialStoreArgs),
  display: {
    displayName: 'Codex',
    loginHint: '在这台电脑上以运行服务的用户重新登录 Codex（运行 codex login），然后到“设置 › 负责人”点“重启负责人”',
    allowsAmbientRouterFallback: true, fallbackOrder: 1,
  },
  usage: { cumulativeOnResume: true },
  identity: { groupingPolicy: 'account' },
  checkRouterTier({ text }) {
    if (codexSettings(text).some(({ key }) => !['model', 'model_reasoning_effort'].includes(key.trim()))) {
      return 'Codex 负责人目前只支持档位中的 model 和 model_reasoning_effort';
    }
  },
  tierForm: { ...KEY_VALUE_LINES, fields: ['model', 'effort'], efforts: TIER_EFFORTS },
  // A login adopted from what a machine reports signed in runs on the machine's own model,
  // with the strength each tier is for.
  ownLoginTiers: { light: { effort: 'medium' }, standard: { effort: 'high' } },
  checkTier,
  // The CLI's own catalog, which it prints without a login and without the network.
  listModels: () => ({ kind: 'command', argv: ['codex', 'debug', 'models'], parse: parseCodexModels }),
  // A ChatGPT login lives on the machine that made it, so its quota is asked there and only
  // there (docs/design/usage.md §3): the app-server on stdio, two request lines, and the
  // rate-limit answer. Measured on 0.167.1 (tests/fixtures/codex/0.167.1/rate-limits): 2.2
  // seconds to initialize, 3.7 to answer, no turn run and no quota spent. The account id the
  // answer carries does not leave the machine.
  machineQuota: { kind: 'talk', argv: ['codex', 'app-server', '--listen', 'stdio://'], steps: (version) => accountSteps(version, 'account/rateLimits/read'), parse: parseRateLimits },
  launch(turn) {
    const tierEntries = codexSettings(turn.tier.text);
    const tier = tierEntries.flatMap(({ key, value }) => ['-c', `${key}=${value}`]);
    const access = [...NON_INTERACTIVE_ARGS, ...sandboxArgs(turn, tierEntries), ...writableRoots(turn)];
    return {
      argv: [
        'codex', 'exec', '--json', ...codexAmbientArgs(), ...tier, ...access,
        '--skip-git-repo-check', '-C', turn.workdir, turn.prompt,
      ],
      env: {},
    };
  },
  resume(turn) {
    if (!turn.sessionRef) throw new Error('续接需要 session_ref');
    const tierEntries = codexSettings(turn.tier.text);
    const tier = tierEntries.flatMap(({ key, value }) => ['-c', `${key}=${value}`]);
    const access = [...NON_INTERACTIVE_ARGS, ...sandboxArgs(turn, tierEntries), ...writableRoots(turn)];
    return {
      argv: [
        'codex', 'exec', '--json', ...codexAmbientArgs(), ...tier, ...access,
        '--skip-git-repo-check', '-C', turn.workdir,
        'resume', '--all', turn.sessionRef, turn.prompt,
      ],
      env: {},
    };
  },
  parse(text) { const line = lineOf(text); return line ? events(line) : []; },
  resultReader: createCodexResultReader,
  result(stdout, exitCode, stderr) {
    return batchResult(createCodexResultReader(), stdout, exitCode, stderr);
  },
};
