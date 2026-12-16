// Ephemeral, strictly read-only Side Ask runner for quick clarifying questions in the console.
// Never mutates the ledger, never writes project files, and never interrupts active Router or Worker turns.
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { requireSideAsk, registeredAdapter } from '../adapters/access.ts';
import { hider } from '../runner/redact.ts';
import { DEFAULT_LOCALE, getActiveLocale, getLocalePack, type Locale } from '../shared/i18n.ts';
import { LeadRouteError } from '../shared/lead-route.ts';
import { launchAllowed } from './router-context-launch.ts';
import { watchRoute } from './router-model.ts';
import type { Ledger } from './ledger.ts';
import { rootSpawnOptions } from './processes.ts';
import type { RouterLaunch } from './session-host.ts';

const DEFAULT_SIDE_ASK_TIMEOUT_MS = 90_000;
const MAX_OUTPUT_CHARS = 32_000;
const MAX_CONTEXT_MESSAGE_CHARS = 900;

export interface SideAskTurn {
  role: 'user' | 'assistant';
  text: string;
}

export interface SideAskContext {
  projectName: string;
  recentMessages: readonly { direction: 'in' | 'out'; text: string; created_at?: string }[];
  recentTasks: readonly { id: string; title: string; state: string; summary?: string | null }[];
}

export interface SideAskInput {
  leadId?: string | null;
  question: string;
  quote?: { source?: string; excerpt: string } | undefined;
  history?: readonly SideAskTurn[] | undefined;
  locale?: Locale | undefined;
}

export interface SideAskResult {
  answer: string;
  executor: string;
  duration_ms: number;
}

function clip(text: string, max: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= max) return trimmed;
  return `${trimmed.slice(0, max - 1).trimEnd()}…`;
}

export function buildSideAskPrompt(context: SideAskContext, input: SideAskInput): string {
  const locale = input.locale ?? getActiveLocale();
  const lines: string[] = [];
  if (locale !== DEFAULT_LOCALE) {
    const pack = getLocalePack(locale);
    const langName = pack?.name ?? locale;
    lines.push(
      'You are answering a quick, read-only Side Ask inside Tycho.',
      'Be direct, accurate, and concise. Answer based on the project context and quoted excerpt below.',
      'Do NOT run commands, do NOT edit files, and do NOT propose creating tasks unless asked.',
      `Respond in ${langName} unless the user writes in another language.`,
    );
  } else {
    lines.push(
      '你正在 Tycho 控制台的「临时追问」浮层中回答主人的旁路疑问。',
      '请基于下方项目只读摘要与引用片段直接、准确、简明地答疑解惑。',
      '严禁执行命令、严禁修改文件、不要展开冗长计划；如果上下文里没有足够证据，请坦诚说明缺少哪项信息。',
    );
  }
  lines.push('', `## Project: ${context.projectName}`);

  if (context.recentTasks.length > 0) {
    lines.push('', '### Recent tasks');
    for (const task of context.recentTasks.slice(0, 8)) {
      const summary = task.summary ? ` — ${clip(task.summary, 180)}` : '';
      lines.push(`- [${task.state}] ${task.title} (${task.id})${summary}`);
    }
  }

  if (context.recentMessages.length > 0) {
    lines.push('', '### Recent conversation');
    for (const msg of context.recentMessages.slice(-8)) {
      const speaker = msg.direction === 'in' ? 'Owner' : 'Router';
      lines.push(`- ${speaker}: ${clip(msg.text, MAX_CONTEXT_MESSAGE_CHARS)}`);
    }
  }

  if (input.quote?.excerpt?.trim()) {
    const label = input.quote.source?.trim() ? ` (${input.quote.source.trim()})` : '';
    lines.push('', `### Quoted excerpt${label}`, clip(input.quote.excerpt, 1600));
  }

  if (input.history && input.history.length > 0) {
    lines.push('', '### Prior side-ask turns');
    for (const turn of input.history.slice(-8)) {
      lines.push(`${turn.role === 'user' ? 'User' : 'Assistant'}: ${clip(turn.text, 1200)}`);
    }
  }

  lines.push('', '### Current question', input.question.trim());
  return lines.join('\n');
}

function runSubprocess(
  command: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; stdin?: string; timeoutMs: number; signal?: AbortSignal },
): Promise<{ stdout: string; stderr: string; code: number | null; timedOut: boolean }> {
  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      ...rootSpawnOptions(process.platform),
    });
    const cancel = () => child.kill('SIGKILL');
    options.signal?.addEventListener('abort', cancel, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
    }, options.timeoutMs);
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      if (stdout.length < MAX_OUTPUT_CHARS) stdout += chunk.slice(0, MAX_OUTPUT_CHARS - stdout.length);
    });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      if (stderr.length < 4000) stderr += chunk.slice(0, 4000 - stderr.length);
    });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      options.signal?.removeEventListener('abort', cancel);
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      options.signal?.removeEventListener('abort', cancel);
      clearTimeout(timer);
      resolve({ stdout, stderr, code, timedOut });
    });
    child.stdin.on('error', () => { /* ignore broken pipe */ });
    if (options.stdin !== undefined) {
      child.stdin.write(options.stdin);
    }
    child.stdin.end();
  });
}

export async function runSideAsk(
  launch: RouterLaunch,
  context: SideAskContext,
  input: SideAskInput,
  options: { timeoutMs?: number; ledger?: Ledger; signal?: AbortSignal } = {},
): Promise<SideAskResult> {
  const started = Date.now();
  const timeoutMs = options.timeoutMs ?? DEFAULT_SIDE_ASK_TIMEOUT_MS;
  const executor = launch.executor ?? '';
  const check = () => {
    if (options.signal?.aborted || !launchAllowed(launch, input.leadId ?? null) || (launch.route && launch.target?.mode !== 'host'))
      throw new LeadRouteError('stamp_mismatch');
  };
  check();
  const driver = requireSideAsk(executor);
  const prompt = buildSideAskPrompt(context, input);
  const workDir = mkdtempSync(join(tmpdir(), 'tycho-side-ask-'));
  const secret = launch.token;
  const redact = hider([secret]);

  const abort = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, abort.signal]) : abort.signal;
  const release = options.ledger && launch.routeCurrent
    ? watchRoute(options.ledger, launch.routeCurrent, () => abort.abort()) : undefined;
  try {
    const [bin, ...lead] = launch.claude;
    if (!bin) throw new Error('未找到可用的负责人执行器命令');

    const { command, args, env: driverEnv, stdin } = driver.buildLaunch({
      workDir, prompt, secret, tier: launch.tier, ...(launch.route ? { route: launch.route, expectedStamp: launch.expectedStamp } : { baseUrl: launch.baseUrl }),
    });
    const env = { ...driverEnv };
    if (launch.route) {
      for (const key of Object.keys(env)) {
        if (/^(HOME|USERPROFILE|APPDATA|LOCALAPPDATA|TYCHO_TOOLS_.*|TYCHO_WIKI_.*)$/i.test(key)) delete env[key];
      }
      Object.assign(env, { HOME: workDir, USERPROFILE: workDir, APPDATA: workDir, LOCALAPPDATA: workDir });
      check();
    }
    const res = await runSubprocess(command ?? bin, command === undefined ? [...lead, ...args] : args, { cwd: workDir, env, stdin, timeoutMs, signal });
    check();
    if (res.timedOut) throw new Error('临时追问超时，请稍后重试或简化问题');
    const answer = driver.parseOutput(res.stdout, workDir);
    if (res.code !== 0 && (!answer || launch.route)) {
      const name = registeredAdapter(executor)?.display?.displayName ?? executor;
      throw new Error(`临时追问失败（${name} 退出码 ${res.code}）：${redact(res.stderr.trim()).slice(0, 240)}`);
    }
    if (!answer) throw new Error('执行器未返回回答内容');
    check();
    return { answer: redact(answer), executor, duration_ms: Date.now() - started };
  } catch (error) {
    if (launch.route) throw new LeadRouteError('stamp_mismatch');
    throw error;
  } finally {
    release?.();
    try { rmSync(workDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}
