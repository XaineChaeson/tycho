import { createInterface } from 'node:readline'

const url = new URL('/mcp', process.env.TYCHO_MCP_URL)
const secret = process.env.TYCHO_MCP_GRANT

if (!secret || (url.protocol !== 'https:' && !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))) {
  throw Error('请使用安全的项目连接')
}

for await (const line of createInterface({ input: process.stdin })) {
  let id: unknown = null
  try {
    id = JSON.parse(line).id
    const res = await fetch(url, {
      method: 'POST',
      headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
      body: line,
      redirect: 'error',
      signal: AbortSignal.timeout(90_000),
    })
    if (!res.ok) throw Error()
    if (id !== undefined) console.log(JSON.stringify(await res.json()))
  } catch {
    if (id !== undefined) {
      console.log(
        JSON.stringify({
          id,
          jsonrpc: '2.0',
          error: { code: -32000, message: '无法确认项目工具结果，请核对原操作。' },
        }),
      )
    }
  }
}
