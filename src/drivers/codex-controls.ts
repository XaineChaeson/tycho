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
    if (approvalPolicy === 'never') {
      approvalPolicy = policies?.includes('on-request') ? 'on-request' : undefined
    }
  } else if (permissions === 'read-only' && profiles?.length && !profiles.includes('read-only')) {
    permissions = resolveReadOnlyProfile(profiles)
  }
  return { model, effort, permissions, approvalPolicy }
}

export type CatalogUpdater = ((active: Row) => void) & {
  readonly actual: Readonly<Record<string, string | undefined>>
  readonly profiles: readonly string[]
  readonly approvalPolicies: readonly string[]
}

export async function catalog(client: Client, cwd: string, emit: Emit): Promise<CatalogUpdater> {
  const list = async (method: string, params: Row = {}) => {
    const all: Row[] = []
    let cursor: string | undefined
    do {
      const page = await client.call(method, { ...params, cursor })
      if (Array.isArray(page.data)) all.push(...page.data)
      cursor = page.nextCursor
    } while (cursor)
    return all
  }

  const [models, profiles, policy] = await Promise.all([
    list('model/list').catch(() => []),
    list('permissionProfile/list', { cwd }).catch(() => []),
    client
      .call('configRequirements/read')
      .then((r) => r.requirements?.allowedApprovalPolicies ?? ['untrusted', 'on-request', 'never'])
      .catch(() => []),
  ])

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
        options: models
          .filter((m) => !m.hidden)
          .map((m) => ({ id: m.model, label: m.displayName ?? m.model, description: m.description })),
      },
      {
        id: 'effort',
        label: '推理强度',
        category: 'effort',
        current: effortId,
        actual: effortId,
        scope: 'turn',
        source: 'session',
        options: menuOrder(
          (model?.supportedReasoningEfforts ?? []).map((v: Row) => ({
            id: v.reasoningEffort,
            label: v.reasoningEffort,
            description: v.description,
          })),
        ),
      },
      {
        id: 'permissions',
        label: '权限',
        category: 'permission',
        current: permId,
        actual: permId,
        scope: 'turn',
        source: 'session',
        options: profiles
          .filter((p) => p.allowed === true)
          .map((p) => ({
            id: p.id,
            label: typeof p.id === 'string' ? p.id.replace(/^:+/, '') || p.id : p.id,
            description: p.description,
          })),
      },
      {
        id: 'approvalPolicy',
        label: '命令审批',
        category: 'permission',
        current: approvalId,
        actual: approvalId,
        scope: 'turn',
        source: 'session',
        options: policy.filter((p: unknown) => typeof p === 'string').map((id: string) => ({ id, label: id })),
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
