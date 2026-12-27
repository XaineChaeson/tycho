import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { rmSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import type { Emit, Input, McpServerConfig, NativeConfig } from '../contracts/native.ts'
import { normalizeAcpUsage } from './acp.ts'
import { resolveSpawn, turns, type Row } from './stdio.ts'

export type HeadlessOptions = { approvalPolicy?: 'ask' | 'never' }
const APPROVAL_EVENT_TYPES = new Set(['approval_request', 'permission_request', 'request_permission', 'user_approval', 'question'])

function restrictWindowsDir(folder: string): Promise<void> {
  if (process.platform !== 'win32') return Promise.resolve()
  let user: string
  try { user = userInfo().username } catch { return Promise.resolve() }
  return new Promise((resolve) => {
    execFile('icacls', [folder, '/inheritance:r', '/grant:r', `${user}:(OI)(CI)F`], { windowsHide: true, timeout: 3000 }, () => resolve())
  })
}

// Serialize DSH MCP patch using `!!js process.env[...]` references so plaintext secrets
// (e.g. TYCHO_MCP_GRANT) are NEVER written to `%TEMP%` on disk, even on SIGKILL.
export function buildDshMcpPatch(mcp: McpServerConfig[]): { yaml: string; secretEnv: Record<string, string> } {
  const secretEnv: Record<string, string> = {}
  const lines = ['- insert:']
  mcp.forEach(({ name, command, args, env }, si) => {
    lines.push(
      `  - id: ${JSON.stringify(`tycho-${si}`)}`,
      '    name: "@deepseek-ai/dsh-mcp-client"',
      '    config:',
      `      serverName: ${JSON.stringify(name)}`,
      '      transport: "stdio"',
      `      command: ${JSON.stringify(command)}`,
      `      args: ${JSON.stringify(args)}`,
    )
    const entries = Object.entries(env)
    if (entries.length) {
      lines.push('      env:')
      entries.forEach(([k, v], vi) => {
        const ref = `TYCHO_DSH_MCP_${si}_${vi}`
        secretEnv[ref] = v
        lines.push(`        ${JSON.stringify(k)}: !!js process.env[${JSON.stringify(ref)}]`)
      })
    }
    lines.push('      failOnStartupError: true')
  })
  return { yaml: `${lines.join('\n')}\n`, secretEnv }
}

// DSH's ACP protocol does not expose permission presets. Its headless client
// accepts them for one invocation and resumes the same persisted native thread.
export async function headless(
  cfg: NativeConfig,
  emit: Emit,
  session: string,
  input: Input,
  mode: string,
  cancel: AbortSignal,
  opts?: HeadlessOptions,
): Promise<void> {
  const actor = turns(emit), args = [...(cfg.args ?? [])]
  const slot = args.indexOf('acp')
  if (slot >= 0) args[slot] = 'headless'
  else args.push('headless')

  let folder: string | undefined, cleaned = false
  const syncCleanup = () => { if (folder && !cleaned) { cleaned = true; try { rmSync(folder, { recursive: true, force: true }) } catch {} } }
  const asyncCleanup = async () => { process.off('exit', syncCleanup); if (folder && !cleaned) { cleaned = true; await rm(folder, { recursive: true, force: true }).catch(() => {}) } }

  let childEnv: NodeJS.ProcessEnv | undefined = cfg.env
  try {
    if (cfg.mcp?.length) {
      folder = await mkdtemp(join(tmpdir(), 'dsh-mcp-'))
      process.once('exit', syncCleanup)
      await restrictWindowsDir(folder)
      const { yaml, secretEnv } = buildDshMcpPatch(cfg.mcp)
      const patch = join(folder, 'mcp.yml')
      await writeFile(patch, yaml, { mode: 0o600, flag: 'wx' })
      args.push('--patch', patch)
      childEnv = { ...(cfg.env ?? process.env), ...secretEnv }
    }
    args.push('--json', '--session-id', session, '--permission-mode', mode)
    if (opts?.approvalPolicy) args.push('--approval-policy', opts.approvalPolicy)
    args.push('-')

    const signal = AbortSignal.any([cfg.signal, cancel])
    signal.throwIfAborted()
    const target = resolveSpawn(cfg.command, args)
    const startedAt = Date.now()
    const child = spawn(target.file, target.args, {
      signal, cwd: cfg.cwd, env: childEnv, stdio: 'pipe', windowsHide: true, windowsVerbatimArguments: target.windowsVerbatimArguments,
    })

    let receipt: Row | undefined, problem: string | undefined, approvalBlocked: Row | undefined, bound = false, stderrTail = ''
    child.stderr.on('data', (chunk: Buffer | string) => { stderrTail = (stderrTail + chunk.toString()).slice(-2048) })
    child.stdin.on('error', () => { problem = '原生输入未确认' })
    actor.begin(input.id)

    createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', (line) => {
      let e: Row
      try { e = JSON.parse(line) } catch { return }
      if (e.type === 'session') bound = e.sessionId === session
      if (e.type === 'error') problem = e.message ?? e.error?.message ?? 'DSH 返回错误'
      if (APPROVAL_EVENT_TYPES.has(String(e.type ?? ''))) {
        approvalBlocked = e
        problem = 'DSH headless 权限切换模式无法进行交互式审批；请显式指定权限模式或切回 ACP 会话后重试。'
        actor.post({ type: 'status', state: 'approval_blocked', text: problem, detail: { code: 'DSH_HEADLESS_APPROVAL_REQUIRED', mode, request: e } })
        return
      }
      if (!bound) return
      if (e.type === 'status' && e.phase === 'turn_start') actor.start()
      if (e.type === 'text') actor.post({ type: 'delta', text: e.text })
      if (e.type === 'tool_call' || e.type === 'tool_result') actor.post({ type: 'progress', text: e.tool, detail: e })
      if (e.type === 'final' && e.sessionId === session) receipt = e
    })

    const closed = once(child, 'close')
    child.stdin.end([input.text, ...(input.files?.map((f) => f.path) ?? [])].join('\n'))
    const [code] = await closed.catch((e) => { if (!signal.aborted) throw e; return [-1] })
    const durationMs = Math.max(0, Date.now() - startedAt)
    if (signal.aborted) return actor.finish('cancelled', { durationMs })
    if (!receipt) {
      const detail = stderrTail.trim()
      throw Error(problem ?? (detail ? `DSH 尚未返回执行回执: ${detail.slice(-300)}` : 'DSH 尚未返回执行回执'))
    }
    const reasonKind = receipt.reason?.kind
    const usage = normalizeAcpUsage(receipt.usage, durationMs)
    if (approvalBlocked || ['approval_required', 'permission_denied', 'approval_denied'].includes(String(reasonKind ?? ''))) {
      const text = problem ?? `DSH headless 模式遇到权限审批拦截（${reasonKind ?? 'approval_required'}）；请切回 ACP 会话或显式指定权限模式。`
      actor.post({ type: 'error', text, detail: { code: 'DSH_HEADLESS_APPROVAL_REQUIRED', mode, reason: receipt.reason } })
      actor.finish('failed', { durationMs, ...(usage ? { usage } : {}), code: 'DSH_HEADLESS_APPROVAL_REQUIRED' })
      return
    }
    const ok = code === 0 && reasonKind === 'completed'
    actor.post({ type: ok ? 'answer' : 'error', text: ok ? receipt.text : receipt.reason?.error?.message ?? problem ?? 'DSH 执行失败' })
    actor.finish(ok ? 'completed' : 'failed', { durationMs, ...(usage ? { usage } : {}) })
  } finally { actor.reset(); await asyncCleanup() }
}
