import { createInterface } from 'node:readline'
import { pathToFileURL } from 'node:url'

export type StdioBridgeOptions = {
  url: URL
  secret: string
  input?: NodeJS.ReadableStream
  output?: NodeJS.WritableStream
  fetchImpl?: typeof fetch
  timeoutMs?: number
}

function assertSafeEndpoint(url: URL, secret: string): void {
  if (!secret || (url.protocol !== 'https:' && !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))) {
    throw new Error('请使用安全的项目连接')
  }
}

function mapHttpError(status: number, message?: string): { code: number; message: string } {
  if (status === 401 || status === 403) {
    return { code: -32001, message: message || '项目连接未授权或已撤销。' }
  }
  if (status === 404 || status === 405) {
    return { code: -32601, message: message || '请求的 MCP 端点或方法不存在。' }
  }
  if (status === 400 || status === 422) {
    return { code: -32602, message: message || '请求参数无效。' }
  }
  if (status === 503) {
    return { code: -32002, message: message || '服务正在维护，请稍后重试。' }
  }
  return { code: -32000, message: message || '无法确认项目工具结果，请核对原操作。' }
}

/**
 * Concurrent stdio <-> Streamable HTTP JSON-RPC bridge.
 * Dispatches incoming lines in parallel so long-running calls (e.g. `exec_node`)
 * never block concurrent fast calls (`list_wiki`, `read_resource`).
 */
export async function runStdioBridge(opts: StdioBridgeOptions): Promise<void> {
  const { url, secret } = opts
  assertSafeEndpoint(url, secret)

  const input = opts.input ?? process.stdin
  const output = opts.output ?? process.stdout
  const fetchImpl = opts.fetchImpl ?? fetch
  const timeoutMs = opts.timeoutMs ?? 90_000

  const writeLine = (payload: unknown) => {
    output.write(`${JSON.stringify(payload)}\n`)
  }

  const inFlight = new Set<Promise<void>>()

  const handleLine = async (rawLine: string): Promise<void> => {
    const trimmed = rawLine.trim()
    if (!trimmed) return

    let parsed: any
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      writeLine({ id: null, jsonrpc: '2.0', error: { code: -32700, message: 'Parse error' } })
      return
    }

    const id = parsed && typeof parsed === 'object' ? parsed.id : null
    try {
      const res = await fetchImpl(url, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${secret}`,
          'content-type': 'application/json',
        },
        body: trimmed,
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      })

      if (res.status === 202) return

      const text = await res.text()
      let body: any
      try {
        body = text ? JSON.parse(text) : undefined
      } catch {
        body = undefined
      }

      if (!res.ok) {
        if (id !== undefined) {
          const err =
            body?.error && typeof body.error === 'object' && typeof body.error.code === 'number'
              ? body.error
              : mapHttpError(res.status, typeof body?.error === 'string' ? body.error : undefined)
          writeLine({ id, jsonrpc: '2.0', error: err })
        }
        return
      }

      if (id !== undefined) {
        if (body !== undefined) {
          writeLine(body)
        } else {
          writeLine({
            id,
            jsonrpc: '2.0',
            error: { code: -32000, message: '服务返回了空的 MCP 响应。' },
          })
        }
      }
    } catch {
      if (id !== undefined) {
        writeLine({
          id,
          jsonrpc: '2.0',
          error: { code: -32000, message: '无法确认项目工具结果，请核对原操作。' },
        })
      }
    }
  }

  const rl = createInterface({ input, crlfDelay: Infinity })
  await new Promise<void>((resolve) => {
    rl.on('line', (line) => {
      const task = handleLine(line).finally(() => {
        inFlight.delete(task)
      })
      inFlight.add(task)
    })
    rl.on('close', () => resolve())
  })
  await Promise.allSettled(inFlight)
}

export function resolveStdioBridgeSecret(env: NodeJS.ProcessEnv = process.env, endpoint?: string): string {
  const ep = endpoint ?? (env.TYCHO_MCP_ENDPOINT === '/wiki-mcp' ? '/wiki-mcp' : '/mcp')
  const tokenEnv = typeof env.TYCHO_MCP_TOKEN_ENV === 'string' ? env.TYCHO_MCP_TOKEN_ENV.trim() : ''
  if (tokenEnv && /^[A-Za-z_][A-Za-z0-9_]*$/.test(tokenEnv)) {
    const indirect = env[tokenEnv]
    if (indirect) return indirect
  }
  return ep === '/wiki-mcp'
    ? (env.TYCHO_KNOWLEDGE_TOKEN ?? env.TYCHO_MCP_GRANT ?? '')
    : (env.TYCHO_MCP_GRANT ?? '')
}

if (pathToFileURL(process.argv[1] ?? '').href === import.meta.url) {
  const endpoint = process.env.TYCHO_MCP_ENDPOINT === '/wiki-mcp' ? '/wiki-mcp' : '/mcp'
  const url = new URL(endpoint, process.env.TYCHO_MCP_URL)
  const secret = resolveStdioBridgeSecret(process.env, endpoint)
  await runStdioBridge({ url, secret })
}
