import type { Control, Emit, Option } from '../contracts/native.ts'
import type { Client } from './codex-rpc.ts'
import { menuOrder, prompts, type Row } from './stdio.ts'

export type CodexCapabilities = {
  readonly profiles?: readonly string[]
  readonly approvalPolicies?: readonly string[]
}

export function resolveReadOnlyProfile(profiles?: readonly string[]): string | undefined {
  if (!profiles?.length) return undefined
  return (
    profiles.find((id) => id === ':read-only') ??
    profiles.find((id) => id === 'read-only') ??
    profiles.find((id) => /(?:^|:|[-_])read[-_]?only$/i.test(id))
  )
}

export function turnOptions(settings: Record<string, string> = {}, caps?: CodexCapabilities) {
  const { model, effort, readOnly } = settings
  let permissions: string | undefined = settings.permissions
  let approvalPolicy: string | undefined = settings.approvalPolicy
  const profiles = caps?.profiles
  const policies = caps?.approvalPolicies
  const isReadOnly = readOnly === 'true' || readOnly === '1'
  if (isReadOnly) {
    permissions = resolveReadOnlyProfile(profiles)
    if (!permissions && profiles?.length) {
      throw Error('当前 Codex 会话未提供只读权限配置，拒绝降级为可写模式')
    }
    if (approvalPolicy === 'never') {
      approvalPolicy = policies?.includes('on-request') ? 'on-request' : undefined
    }
  } else if (permissions === 'read-only' && profiles?.length && !profiles.includes('read-only')) {
    permissions = resolveReadOnlyProfile(profiles)
    if (!permissions) {
      throw Error('当前 Codex 会话未提供只读权限配置，拒绝降级为可写模式')
    }
  }
  return { model, effort, permissions, approvalPolicy }
}

export type CatalogUpdater = ((active: Row) => void) & {
  readonly actual: Readonly<Record<string, string | undefined>>
  readonly profiles: readonly string[]
  readonly approvalPolicies: readonly string[]
}

function modelEfforts(m: Row | undefined): Option[] | undefined {
  if (!m || !Array.isArray(m.supportedReasoningEfforts)) return undefined
  return menuOrder(
    m.supportedReasoningEfforts
      .map((v: Row | string): Option | null => {
        if (typeof v === 'string' && v) return { id: v, label: v }
        if (v && typeof v === 'object' && typeof v.reasoningEffort === 'string' && v.reasoningEffort) {
          return {
            id: v.reasoningEffort,
            label: v.reasoningEffort,
            ...(v.description ? { description: v.description } : {}),
          }
        }
        return null
      })
      .filter((v: Option | null): v is Option => v !== null),
  )
}

function mapModelOption(m: Row): Option {
  const efforts = modelEfforts(m)
  const rawDefault = m.defaultReasoningEffort ?? m.defaultEffort
  const defaultEffort = typeof rawDefault === 'string' && rawDefault ? rawDefault : undefined
  const meta =
    efforts !== undefined || defaultEffort
      ? { ...(efforts !== undefined ? { efforts } : {}), ...(defaultEffort ? { defaultEffort } : {}) }
      : undefined
  return {
    id: m.model,
    label: m.displayName ?? m.model,
    ...(m.description ? { description: m.description } : {}),
    ...(meta ? { meta } : {}),
  }
}

function mapPermissionOption(p: Row): Option {
  const label = typeof p.id === 'string' ? p.id.replace(/^:+/, '') || p.id : p.id
  return {
    id: p.id,
    label,
    ...(p.description ? { description: p.description } : {}),
    ...(typeof p.id === 'string' && /danger|full-access|yolo/i.test(p.id) ? { risky: true } : {}),
  }
}

function mapApprovalOption(id: string): Option {
  return { id, label: id, ...(id === 'never' ? { risky: true } : {}) }
}

async function fetchCatalogData(client: Client, cwd: string, timeoutMs?: number) {
  const list = async (method: string, params: Row = {}) => {
    const all: Row[] = []
    let cursor: string | undefined
    do {
      const page = await client.call(method, { ...params, cursor }, timeoutMs)
      if (Array.isArray(page.data)) all.push(...page.data)
      cursor = page.nextCursor
    } while (cursor)
    return all
  }

  const [models, profiles, policy] = await Promise.all([
    list('model/list').catch(() => []),
    list('permissionProfile/list', { cwd }).catch(() => []),
    client
      .call('configRequirements/read', {}, timeoutMs)
      .then((r) => r.requirements?.allowedApprovalPolicies ?? ['on-request', 'never'])
      .catch(() => []),
  ])
  return { models, profiles, policy }
}

export async function probeCodexControls(client: Client, cwd: string, timeoutMs = 3500): Promise<Control[]> {
  const { models, profiles, policy } = await fetchCatalogData(client, cwd, timeoutMs)
  const visibleModels = models.filter((m) => !m.hidden && typeof m.model === 'string')
  const defaultModel = visibleModels.find((m) => m.isDefault) ?? visibleModels[0]
  const effortOptions = modelEfforts(defaultModel) ?? []
  const controls: Control[] = [
    {
      id: 'model',
      label: '模型',
      category: 'model',
      scope: 'turn',
      source: 'catalog',
      options: visibleModels.map(mapModelOption),
    },
    {
      id: 'effort',
      label: '推理强度',
      category: 'effort',
      scope: 'turn',
      source: 'catalog',
      options: effortOptions,
    },
    {
      id: 'permissions',
      label: '权限',
      category: 'permission',
      scope: 'turn',
      source: 'catalog',
      options: profiles.filter((p) => p.allowed === true).map(mapPermissionOption),
    },
    {
      id: 'approvalPolicy',
      label: '命令审批',
      category: 'permission',
      scope: 'turn',
      source: 'catalog',
      options: policy.filter((p: unknown): p is string => typeof p === 'string').map(mapApprovalOption),
    },
  ]
  return controls.filter((c) => c.options.length)
}

export async function catalog(client: Client, cwd: string, emit: Emit): Promise<CatalogUpdater> {
  const { models, profiles, policy } = await fetchCatalogData(client, cwd)
  const actual: Record<string, string | undefined> = {}

  const update = ((active: Row) => {
    const modelId = typeof active.model === 'string' ? active.model : actual.model
    const effortId =
      typeof active.effort === 'string'
        ? active.effort
        : typeof active.reasoningEffort === 'string'
          ? active.reasoningEffort
          : actual.effort
    const permId =
      typeof active.activePermissionProfile?.id === 'string'
        ? active.activePermissionProfile.id
        : typeof active.permissions === 'string'
          ? active.permissions
          : actual.permissions
    const approvalId =
      typeof active.approvalPolicy === 'string' ? active.approvalPolicy : actual.approvalPolicy

    if (modelId !== undefined) actual.model = modelId
    if (effortId !== undefined) actual.effort = effortId
    if (permId !== undefined) actual.permissions = permId
    if (approvalId !== undefined) actual.approvalPolicy = approvalId

    const model = models.find((m) => m.model === modelId)
    const controls: Control[] = [
      {
        id: 'model',
        label: '模型',
        category: 'model',
        current: modelId,
        actual: modelId,
        scope: 'turn',
        source: 'session',
        options: models.filter((m) => !m.hidden).map(mapModelOption),
      },
      {
        id: 'effort',
        label: '推理强度',
        category: 'effort',
        current: effortId,
        actual: effortId,
        scope: 'turn',
        source: 'session',
        options: modelEfforts(model) ?? [],
      },
      {
        id: 'permissions',
        label: '权限',
        category: 'permission',
        current: permId,
        actual: permId,
        scope: 'turn',
        source: 'session',
        options: profiles.filter((p) => p.allowed === true).map(mapPermissionOption),
      },
      {
        id: 'approvalPolicy',
        label: '命令审批',
        category: 'permission',
        current: approvalId,
        actual: approvalId,
        scope: 'turn',
        source: 'session',
        options: policy.filter((p: unknown): p is string => typeof p === 'string').map(mapApprovalOption),
      },
    ]

    emit({ type: 'controls', controls: controls.filter((c) => c.options.length) })
  }) as CatalogUpdater

  const allowedProfiles = profiles.filter((p) => p.allowed === true && typeof p.id === 'string').map((p) => String(p.id))
  const allowedApprovals = policy.filter((p: unknown): p is string => typeof p === 'string')
  Object.defineProperties(update, {
    actual: { value: actual, enumerable: true },
    profiles: { value: Object.freeze(allowedProfiles), enumerable: true },
    approvalPolicies: { value: Object.freeze(allowedApprovals), enumerable: true },
  })
  return update
}

const labels: Record<string, string> = {
  accept: '允许本次',
  acceptForSession: '在本会话中允许',
  decline: '拒绝',
  cancel: '取消',
  submit: '提交回答',
  approved: '允许本次',
  approved_for_session: '在本会话中允许',
  denied: '拒绝',
  abort: '停止',
}

export function requests(emit: Emit, write: (value: Row) => void) {
  const prompt = prompts(emit)
  const pendingKeys = new Set<unknown>()

  function forget(key?: unknown) {
    if (key === undefined) pendingKeys.clear()
    else pendingKeys.delete(key)
    prompt.forget(key)
  }

  async function respond(requestId: string, choice: string, value?: unknown) {
    await prompt.respond(requestId, choice, value)
  }

  function request(method: string, params: Row, id: number | string) {
    const options: Option[] = []
    const choices = new Map<string, (value: any) => Row>()
    function offer(name: string, result: (value: any) => Row, label = labels[name] ?? name) {
      options.push({ id: name, label })
      choices.set(name, result)
    }

    const meta: Row = { method }
    let text = params.reason ?? params.message ?? 'Codex 请求确认'

    switch (method) {
      case 'item/commandExecution/requestApproval':
      case 'item/fileChange/requestApproval':
      case 'execCommandApproval':
      case 'applyPatchApproval': {
        const legacy = method.endsWith('Approval') && !method.startsWith('item/')
        const defaults = legacy
          ? ['approved', 'approved_for_session', 'denied', 'abort']
          : ['accept', 'acceptForSession', 'decline', 'cancel']
        for (const decision of params.availableDecisions ?? defaults) {
          if (typeof decision === 'string') offer(decision, () => ({ decision }))
          else offer(`option-${options.length}`, () => ({ decision }), JSON.stringify(decision))
        }
        const action = Array.isArray(params.command) ? params.command.join(' ') : params.command
        if (action) text += `\n${action}`
        for (const key of ['cwd', 'grantRoot', 'additionalPermissions', 'networkApprovalContext', 'changes']) {
          if (params[key] != null) meta[key] = params[key]
        }
        break
      }
      case 'item/permissions/requestApproval':
        text += `\n${JSON.stringify(params.permissions)}`
        offer('accept', () => ({ scope: 'turn', permissions: params.permissions }))
        offer('acceptForSession', () => ({ scope: 'session', permissions: params.permissions }))
        offer('decline', () => ({ scope: 'turn', permissions: {} }))
        break
      case 'item/tool/requestUserInput':
        meta.questions = params.questions
        text = 'Codex 需要你的回答'
        offer('submit', (value) => {
          const answers: Row = {}
          for (const q of params.questions) {
            const given = value?.[q.id]
            const items = Array.isArray(given) ? given : [given]
            if (!items.length || items.some((x) => typeof x !== 'string')) throw Error(`请回答 ${q.question}`)
            answers[q.id] = { answers: items }
          }
          return { answers }
        })
        break
      case 'mcpServer/elicitation/request':
        meta.requestedSchema = params.requestedSchema
        if (params.url) text += `\n${params.url}`
        for (const action of ['accept', 'decline', 'cancel']) {
          offer(action, (value) => ({ action, content: action === 'accept' ? (value ?? null) : null, _meta: null }))
        }
        break
      default:
        // Unsupported RPC is a transport failure, never a fabricated user response.
        write({ id, error: { code: -32601, message: `Unavailable client method ${method}` } })
        emit({ type: 'error', text: `Codex 请求需要原生客户端处理：${method}` })
        return
    }

    if (!options.length) {
      emit({ type: 'status', state: 'waiting', text: method })
      return
    }

    pendingKeys.add(id)
    prompt.ask(id, text, meta, options, (choice, value) => {
      const payload = choices.get(choice)!(value)
      pendingKeys.delete(id)
      write({ id, result: payload })
    })
  }

  return {
    ask: prompt.ask,
    forget,
    respond,
    request,
    hasPending: () => pendingKeys.size > 0,
  }
}
