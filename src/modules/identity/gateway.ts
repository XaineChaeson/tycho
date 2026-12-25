import type { Driver } from '../../contracts/api.ts'
import { ensure, required } from '../../contracts/errors.ts'
import type { Installed } from '../../node/node.ts'
import { provider } from './groups.ts'

type Gateway = NonNullable<Driver['gateway']>

const protocols: Record<string, string[]> = {
  agy: ['gemini'],
  claude: ['anthropic-messages'],
  dsh: ['anthropic-messages', 'openai-completions', 'openai-responses'],
  codex: ['openai-responses'],
}

// Only the named endpoint may be displayed. Strip arbitrary JSON extensions
// before the node sends its descriptor to the host.
export function endpoint(raw: unknown): string {
  const value = required(raw, '网关地址', 512)
  ensure(!/[\s?#\\@]/.test(value), '请仅填写网关服务地址')
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw Error('网关地址无效')
  }
  ensure(
    url.protocol === 'https:' ||
      (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)),
    '远程网关需要 HTTPS',
  )
  ensure(!url.username && !url.password && /^\/[a-z0-9./_-]*$/i.test(url.pathname), '网关地址不支持登录资料')
  return (url.origin + url.pathname).replace(/\/+$/, '')
}

export function normalizeGateway(adapter: string, source: Gateway): Gateway {
  const id = required(source.id, '网关编号', 128)
  const origin = endpoint(source.origin)
  const api = source.api ?? protocols[adapter]?.[0]
  ensure(/^[a-z0-9_][a-z0-9_.-]*$/i.test(id) && api && protocols[adapter]?.includes(api), '工具与网关协议不匹配')
  const model = source.model === undefined ? undefined : required(source.model, '模型', 160)
  if (model) ensure(/^[\w:/.-]+$/.test(model), '模型名称无效')
  return { id, origin, api, model }
}

// Only an operator-configured node profile defines a route. The browser and
// imported account records never set process variables or change endpoints.
export function configureGateway(driver: Installed): void {
  if (!driver.gateway) return
  const adapter = provider(driver)
  const gateway = normalizeGateway(adapter, driver.gateway)
  driver.gateway = gateway
  driver.account = gateway.id
  delete driver.identity
  delete driver.login
  const key = adapter === 'agy' ? 'GOOGLE_GEMINI_BASE_URL' : adapter === 'claude' ? 'ANTHROPIC_BASE_URL' : undefined
  if (key) {
    const env = driver.env ?? process.env
    ensure(!env[key] || endpoint(env[key]) === gateway.origin, '原生网关地址与本机登记不一致')
    driver.env = { ...env, [key]: gateway.origin }
    if (adapter === 'claude' && gateway.model) driver.env.ANTHROPIC_MODEL = gateway.model
  }
}
