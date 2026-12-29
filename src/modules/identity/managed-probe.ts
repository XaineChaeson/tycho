import { lookup as dnsLookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import type {
  ManagedAccount,
  ManagedAccountTestRequest,
  ManagedAccountTestResult,
  ManagedApiProtocol,
  ManagedAuthMode,
} from '../../contracts/browser.ts'
import { Fault, ensure, required } from '../../contracts/errors.ts'
import type { Store } from '../../store/store.ts'
import { scrubSecrets } from '../../drivers/stdio.ts'
import { readAccountSecret } from './secrets.ts'

const MAX_PROBE_BODY_BYTES = 512 * 1024
const MAX_DETECTED_MODELS = 100
const PROBE_TIMEOUT_MS = 8_000
export const SAFE_MANAGED_MODEL_RE = /^[A-Za-z0-9._:/@+-]{1,128}$/

const ALLOWED_APIS_BY_ADAPTER: Record<string, readonly ManagedApiProtocol[]> = {
  codex: ['openai-responses', 'openai-completions'],
  claude: ['anthropic-messages'],
  dsh: ['deepseek-official', 'openai-completions', 'openai-responses', 'anthropic-messages'],
  agy: ['gemini', 'agy-gateway'],
}

const ALL_MANAGED_APIS = new Set<ManagedApiProtocol>([
  'openai-responses',
  'openai-completions',
  'anthropic-messages',
  'gemini',
  'agy-gateway',
  'deepseek-official',
])

export function defaultManagedApi(adapter: string, providerUrl?: string): ManagedApiProtocol {
  const key = adapter.trim().toLowerCase()
  if (key === 'codex') return 'openai-responses'
  if (key === 'claude') return 'anthropic-messages'
  if (key === 'dsh') return providerUrl ? 'openai-completions' : 'deepseek-official'
  if (key === 'agy') return providerUrl ? 'agy-gateway' : 'gemini'
  return 'openai-completions'
}

export function normalizeManagedApi(adapter: string, rawApi: unknown, providerUrl?: string): ManagedApiProtocol {
  if (rawApi === undefined || rawApi === null || rawApi === '') {
    return defaultManagedApi(adapter, providerUrl)
  }
  const value = required(rawApi, '接口协议', 64).trim() as ManagedApiProtocol
  ensure(ALL_MANAGED_APIS.has(value), '不支持的托管接口协议', 400, 'INVALID_MANAGED_API')
  const allowed = ALLOWED_APIS_BY_ADAPTER[adapter.trim().toLowerCase()]
  if (allowed) {
    ensure(allowed.includes(value), `适配器 ${adapter} 不支持协议 ${value}`, 400, 'INVALID_MANAGED_API')
  }
  return value
}

export function normalizeManagedAuthMode(raw: unknown): ManagedAuthMode | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined
  ensure(raw === 'api-key' || raw === 'bearer', '认证头模式无效', 400, 'INVALID_AUTH_MODE')
  return raw
}

export function effectiveManagedAuthMode(adapter: string, authMode?: ManagedAuthMode): ManagedAuthMode {
  return authMode ?? (adapter.trim().toLowerCase() === 'claude' ? 'api-key' : 'bearer')
}

type IpClass = 'blocked' | 'loopback' | 'private' | 'public'

function classifyIpv4Parts(a: number, b: number, c: number, d: number): IpClass {
  if ([a, b, c, d].some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return 'blocked'
  if (a === 0) return 'blocked'
  if (a === 127) return 'loopback'
  if (a === 169 && b === 254) return 'blocked' // Link-local & cloud metadata 169.254.169.254
  if (a === 100 && b >= 64 && b <= 127) return 'blocked' // CGNAT 100.64.0.0/10
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return 'blocked' // 192.0.0.0/24 IETF & TEST-NET-1
  if (a === 198 && (b === 18 || b === 19)) return 'blocked' // 198.18.0.0/15 benchmarking
  if (a === 198 && b === 51 && c === 100) return 'blocked' // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return 'blocked' // TEST-NET-3
  if (a >= 224) return 'blocked' // Multicast & reserved
  if (a === 10) return 'private'
  if (a === 172 && b >= 16 && b <= 31) return 'private'
  if (a === 192 && b === 168) return 'private'
  return 'public'
}

function expandIpv6(raw: string): number[] | null {
  const cleaned = raw.replace(/^\[|\]$/g, '').split('%')[0]!.toLowerCase()
  let work = cleaned
  const lastColon = work.lastIndexOf(':')
  if (lastColon >= 0 && work.slice(lastColon + 1).includes('.')) {
    const v4Parts = work.slice(lastColon + 1).split('.').map(Number)
    if (v4Parts.length !== 4 || v4Parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null
    const hi = ((v4Parts[0]! << 8) | v4Parts[1]!).toString(16)
    const lo = ((v4Parts[2]! << 8) | v4Parts[3]!).toString(16)
    work = `${work.slice(0, lastColon + 1)}${hi}:${lo}`
  }
  const halves = work.split('::')
  if (halves.length > 2) return null
  const left = halves[0] ? halves[0].split(':') : []
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : []
  const missing = 8 - (left.length + right.length)
  if ((halves.length === 1 && missing !== 0) || (halves.length === 2 && missing < 0)) return null
  const groups = [...left, ...Array<string>(Math.max(0, missing)).fill('0'), ...right]
  if (groups.length !== 8) return null
  const nums = groups.map((g) => (/^[0-9a-f]{1,4}$/.test(g) ? Number.parseInt(g, 16) : -1))
  return nums.some((n) => n < 0) ? null : nums
}

export function classifyIpAddress(address: string): IpClass {
  const ip = address.trim().replace(/^\[|\]$/g, '').split('%')[0]!
  const kind = isIP(ip)
  if (kind === 4) {
    const [a, b, c, d] = ip.split('.').map(Number)
    return classifyIpv4Parts(a!, b!, c!, d!)
  }
  if (kind !== 6) return 'blocked'
  const groups = expandIpv6(ip)
  if (!groups) return 'blocked'
  if (groups.every((g) => g === 0)) return 'blocked' // ::
  if (groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1) return 'loopback' // ::1
  if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) {
    const g6 = groups[6]!
    const g7 = groups[7]!
    return classifyIpv4Parts(g6 >> 8, g6 & 0xff, g7 >> 8, g7 & 0xff)
  }
  if (groups.slice(0, 6).every((g) => g === 0)) return 'blocked' // Deprecated IPv4-compatible ::a9fe:a9fe etc.
  const first = groups[0]!
  if (first === 0x0064 && groups[1] === 0xff9b && (groups.slice(2, 6).every((g) => g === 0) || groups[2] === 0x0001)) {
    return 'blocked' // NAT64 64:ff9b::/96 & 64:ff9b:1::/48
  }
  if (first === 0x2002) return 'blocked' // 6to4 2002::/16
  if (first === 0x2001 && (groups[1] === 0x0000 || groups[1] === 0x0db8)) return 'blocked' // Teredo & doc
  if (first === 0x0100 && groups.slice(1, 4).every((g) => g === 0)) return 'blocked' // Discard 100::/64
  if ((first & 0xffc0) === 0xfe80) return 'blocked' // fe80::/10 link-local
  if ((first & 0xffc0) === 0xfec0) return 'blocked' // fec0::/10 deprecated site-local
  if ((first & 0xff00) === 0xff00) return 'blocked' // ff00::/8 multicast
  if ((first & 0xfe00) === 0xfc00) return 'private' // fc00::/7 ULA
  return 'public'
}

export function sanitizeManagedProviderUrl(raw: unknown, allowLan = false): string {
  const value = required(raw, '接口地址', 2048).trim()
  ensure(!/[\s?#\\@]/.test(value), '接口地址不能包含空格、查询参数或认证信息', 400, 'INVALID_URL')
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new Fault('接口地址格式无效', 400, 'INVALID_URL')
  }
  ensure(!url.username && !url.password && /^\/[a-z0-9./_-]*$/i.test(url.pathname), '接口地址格式不支持', 400, 'INVALID_URL')
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '')
  const isLoopbackHost = host === 'localhost' || host.endsWith('.localhost') || classifyIpAddress(host) === 'loopback'
  const isPrivateLiteral = isIP(host) !== 0 && classifyIpAddress(host) === 'private'
  const isBlockedLiteral = isIP(host) !== 0 && classifyIpAddress(host) === 'blocked'
  ensure(!isBlockedLiteral, '禁止访问链路本地或元数据地址', 400, 'SSRF_BLOCKED')
  if (url.protocol === 'http:') {
    ensure(isLoopbackHost || (allowLan && isPrivateLiteral), '远程网关地址必须使用 HTTPS', 400, 'HTTPS_REQUIRED')
  } else {
    ensure(url.protocol === 'https:', '接口地址仅支持 HTTPS（或受控局域网 HTTP）', 400, 'INVALID_URL')
  }
  return (url.origin + url.pathname).replace(/\/+$/, '')
}

export type ProbeLookupFn = (hostname: string, opts: { all: true }) => Promise<Array<{ address: string; family: number }>>

export async function assertSafeProbeUrl(
  rawUrl: string,
  opts: { allowLan?: boolean; lookupImpl?: ProbeLookupFn } = {},
): Promise<URL> {
  const allowLan = Boolean(opts.allowLan)
  const sanitized = sanitizeManagedProviderUrl(rawUrl, allowLan)
  const url = new URL(sanitized)
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '')

  if (host === 'localhost' || host.endsWith('.localhost')) {
    ensure(allowLan, '默认禁止探测本机回环地址（需显式开启 allowLan）', 400, 'SSRF_BLOCKED')
    return url
  }

  let addresses: string[]
  if (isIP(host) !== 0) {
    addresses = [host]
  } else {
    const lookupFn = opts.lookupImpl ?? (dnsLookup as ProbeLookupFn)
    try {
      const records = await lookupFn(host, { all: true })
      addresses = records.map((r) => r.address)
    } catch {
      throw new Fault(`无法解析目标主机名：${host}`, 400, 'DNS_RESOLUTION_FAILED')
    }
    ensure(addresses.length > 0, `无法解析目标主机名：${host}`, 400, 'DNS_RESOLUTION_FAILED')
  }

  for (const addr of addresses) {
    const cls = classifyIpAddress(addr)
    if (cls === 'blocked') {
      throw new Fault('目标地址命中 SSRF 防护拦截规则（链路本地 / 元数据 / 保留地址）', 400, 'SSRF_BLOCKED')
    }
    if (cls === 'loopback') {
      ensure(allowLan, '默认禁止探测回环地址（需显式开启 allowLan）', 400, 'SSRF_BLOCKED')
    }
    if (cls === 'private') {
      ensure(allowLan, '默认禁止探测内网地址（需显式开启 allowLan）', 400, 'SSRF_BLOCKED')
    }
  }
  return url
}

function defaultBaseUrlFor(adapter: string, api: ManagedApiProtocol): string {
  if (api === 'anthropic-messages' || adapter === 'claude') return 'https://api.anthropic.com'
  if (api === 'gemini') return 'https://generativelanguage.googleapis.com'
  if (api === 'deepseek-official') return 'https://api.deepseek.com/v1'
  return 'https://api.openai.com/v1'
}

function buildProbeUrls(baseUrl: string, api: ManagedApiProtocol): string[] {
  const base = baseUrl.replace(/\/+$/, '')
  if (api === 'anthropic-messages') return [base.endsWith('/v1') ? `${base}/models` : `${base}/v1/models`]
  if (api === 'gemini') return [base.endsWith('/v1beta') ? `${base}/models` : `${base}/v1beta/models`]
  if (api === 'agy-gateway') {
    const primary = base.endsWith('/v1beta') ? `${base}/models` : `${base}/v1beta/models`
    return [primary, `${base}/models`]
  }
  const pathname = new URL(base).pathname
  return !pathname || pathname === '/' ? [`${base}/v1/models`, `${base}/models`] : [`${base}/models`]
}

function buildProbeHeaders(
  api: ManagedApiProtocol,
  authMode: ManagedAuthMode | undefined,
  secret: string,
): Record<string, string> {
  if (api === 'anthropic-messages') {
    return {
      accept: 'application/json',
      'anthropic-version': '2023-06-01',
      ...(authMode === 'bearer' ? { authorization: `Bearer ${secret}` } : { 'x-api-key': secret }),
    }
  }
  if (api === 'gemini') return { accept: 'application/json', 'x-goog-api-key': secret }
  return { accept: 'application/json', authorization: `Bearer ${secret}` }
}

function parseDetectedModels(rawText: string): string[] {
  if (!rawText.trim()) return []
  try {
    const parsed = JSON.parse(rawText) as Record<string, unknown>
    const found: string[] = []
    const seen = new Set<string>()
    const push = (id: unknown) => {
      if (typeof id !== 'string') return
      const clean = id.replace(/^models\//, '').trim()
      if (!clean || !SAFE_MANAGED_MODEL_RE.test(clean) || seen.has(clean) || found.length >= MAX_DETECTED_MODELS) return
      seen.add(clean)
      found.push(clean)
    }
    for (const list of [parsed.data, parsed.models]) {
      if (!Array.isArray(list)) continue
      for (const item of list) {
        if (typeof item === 'string') push(item)
        else if (item && typeof item === 'object') {
          push((item as Record<string, unknown>).id ?? (item as Record<string, unknown>).name)
        }
      }
    }
    return found
  } catch {
    return []
  }
}

async function readBoundedText(res: Response, limitBytes: number): Promise<string> {
  if (!res.body) return ''
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      if (!value) continue
      const remain = limitBytes - total
      if (remain <= 0) {
        await reader.cancel().catch(() => {})
        break
      }
      chunks.push(value.byteLength <= remain ? value : value.subarray(0, remain))
      total += Math.min(value.byteLength, remain)
    }
  } finally {
    reader.releaseLock()
  }
  return Buffer.concat(chunks).toString('utf8')
}

export async function runManagedAccountProbe(
  spec: ManagedAccountTestRequest,
  deps: {
    existing?: ManagedAccount
    store?: Store
    hostDataDir?: string
    saveStatus?: (updated: ManagedAccount) => void
    fetchImpl?: typeof fetch
    lookupImpl?: ProbeLookupFn
  } = {},
): Promise<ManagedAccountTestResult> {
  const { existing } = deps
  const adapter = required(spec.adapter ?? existing?.adapter, '适配器', 64).trim().toLowerCase()
  const providerUrlRaw = spec.providerUrl !== undefined ? spec.providerUrl : existing?.providerUrl
  const api = normalizeManagedApi(adapter, spec.api ?? existing?.api, providerUrlRaw || undefined)
  const authMode = normalizeManagedAuthMode(spec.authMode ?? existing?.authMode)
  const explicitKey =
    typeof spec.apiKey === 'string' && spec.apiKey.trim()
      ? spec.apiKey.trim()
      : typeof spec.secret === 'string' && spec.secret.trim()
        ? spec.secret.trim()
        : undefined
  if (existing && !explicitKey) {
    const existingAdapter = existing.adapter.trim().toLowerCase()
    const normalizedReqUrl =
      spec.providerUrl !== undefined
        ? spec.providerUrl.trim().replace(/\/+$/, '') || undefined
        : existing.providerUrl
    const existingApi = existing.api ?? defaultManagedApi(existingAdapter, existing.providerUrl)
    const existingAuthMode = effectiveManagedAuthMode(existingAdapter, existing.authMode)
    const requestedAuthMode = effectiveManagedAuthMode(adapter, authMode)
    const endpointChanged =
      adapter !== existingAdapter ||
      (normalizedReqUrl ?? '') !== (existing.providerUrl ?? '') ||
      api !== existingApi ||
      requestedAuthMode !== existingAuthMode
    ensure(!endpointChanged, '更改接口地址、协议或鉴权方式测试时必须重新提供 API Key', 400, 'API_KEY_REQUIRED')
  }
  const secret =
    explicitKey ??
    (existing && deps.hostDataDir ? (await readAccountSecret(deps.hostDataDir, existing.secretRef)) ?? undefined : undefined)
  ensure(secret, '请提供 API Key', 400, 'API_KEY_REQUIRED')

  const baseUrl = providerUrlRaw ? providerUrlRaw.trim() : defaultBaseUrlFor(adapter, api)
  const safeBase = await assertSafeProbeUrl(baseUrl, { allowLan: Boolean(spec.allowLan), lookupImpl: deps.lookupImpl })
  const probeUrls = buildProbeUrls(safeBase.toString(), api)
  const headers = buildProbeHeaders(api, authMode, secret)
  const fetchFn = deps.fetchImpl ?? fetch

  const startedAt = Date.now()
  let lastStatus = 0
  let lastMessage = ''
  let detectedModels: string[] = []
  let ok = false

  for (let i = 0; i < probeUrls.length; i++) {
    const targetUrl = probeUrls[i]!
    try {
      const res = await fetchFn(targetUrl, {
        method: 'GET',
        headers,
        redirect: 'error',
        signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      })
      lastStatus = res.status
      const bodyText = await readBoundedText(res, MAX_PROBE_BODY_BYTES)
      if (res.ok) {
        ok = true
        detectedModels = parseDetectedModels(bodyText)
        lastMessage = detectedModels.length ? `连通正常（检测到 ${detectedModels.length} 个模型）` : '连通正常'
        break
      }
      if (res.status === 404 && i + 1 < probeUrls.length) continue
      let errDetail = ''
      try {
        const parsed = JSON.parse(bodyText) as Record<string, any>
        errDetail = String(parsed?.error?.message ?? parsed?.message ?? parsed?.error ?? '')
      } catch {
        errDetail = bodyText.slice(0, 200)
      }
      lastMessage = scrubSecrets(
        errDetail ? `HTTP ${res.status}: ${errDetail}` : `HTTP ${res.status} ${res.statusText || ''}`.trim(),
        [secret],
      ).slice(0, 240)
      break
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : String(err)
      lastMessage = scrubSecrets(rawMsg || '连接探测失败', [secret]).slice(0, 240)
      break
    }
  }

  const latencyMs = Math.max(0, Date.now() - startedAt)
  const isPureSavedTest =
    Boolean(existing && deps.saveStatus) &&
    spec.providerUrl === undefined &&
    spec.api === undefined &&
    spec.authMode === undefined &&
    !explicitKey
  if (isPureSavedTest && existing && deps.saveStatus) {
    const updated: ManagedAccount = {
      ...existing,
      lastTestedAt: Date.now(),
      lastTestOk: ok,
      ...(ok ? {} : { lastTestError: lastMessage }),
    }
    if (ok) delete updated.lastTestError
    deps.saveStatus(updated)
  }

  return {
    ok,
    httpStatus: lastStatus,
    status: lastStatus,
    latencyMs,
    models: detectedModels,
    detectedModels,
    message: lastMessage,
    ...(ok ? {} : { error: lastMessage }),
  }
}
