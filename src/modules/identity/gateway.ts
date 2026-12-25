import { ensure, required } from '../../contracts/errors.ts'
import type { GatewaySpec, InstalledDriver } from '../../contracts/native.ts'
import { getAdapter } from '../../drivers/registry.ts'
import { provider } from './groups.ts'

// Only the named endpoint may be displayed. Strip arbitrary JSON extensions
// before the node sends its descriptor to the host.
export function sanitizeGatewayUrl(raw: unknown): string {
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

export const endpoint = sanitizeGatewayUrl

export function normalizeGateway(
  _adapterId: string,
  source: Partial<GatewaySpec> & { origin: string },
): GatewaySpec {
  const id = source.id === undefined ? undefined : required(source.id, '网关编号', 128)
  if (id) ensure(/^[a-z0-9_][a-z0-9_.-]*$/i.test(id), '网关编号无效')
  const origin = sanitizeGatewayUrl(source.origin)
  const api = source.api === undefined ? '' : required(source.api, '网关协议', 64)
  if (api) ensure(/^[a-z0-9][a-z0-9._-]*$/i.test(api), '网关协议无效')
  const model = source.model === undefined ? undefined : required(source.model, '模型', 160)
  if (model) ensure(/^[\w:/.-]+$/.test(model), '模型名称无效')
  const key = source.key === undefined ? undefined : required(source.key, '网关密钥变量', 128)
  return { id, origin, api, model, key }
}

// Only an operator-configured node profile defines a route. Never snapshot `process.env`
// onto driver configs; delegate provider-specific env mapping to the HarnessAdapter.
export function configureGateway<T extends InstalledDriver>(driver: T): T {
  if (!driver.gateway) return driver
  const adapterId = provider(driver)
  const gateway = normalizeGateway(adapterId, driver.gateway)
  const adapter = getAdapter(adapterId)

  const publicGateway = {
    id: gateway.id ?? gateway.origin,
    origin: gateway.origin,
    api: gateway.api || undefined,
    model: gateway.model,
  }
  driver.gateway = publicGateway
  driver.account = publicGateway.id
  delete driver.identity
  delete driver.login

  if (adapter?.configureGateway) {
    const updated = adapter.configureGateway(driver, gateway)
    Object.assign(driver, updated, { gateway: publicGateway })
  }
  return driver
}
