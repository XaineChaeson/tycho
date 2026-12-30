import { useQuery, useQueryClient } from '@tanstack/react-query'
import { RefreshCw } from 'lucide-react'
import { useState } from 'react'
import type { Entry, Machine, Project } from '../../../contracts/api.ts'
import { api } from '../../lib/api.ts'
import { useLocale } from '../../lib/i18n-react.ts'
import { navigateGlobal, navigateProject, navigateSettings, type SettingsSection } from '../../lib/router.ts'
import { useStateSnapshot } from '../../lib/store.ts'
import { formatProjectLabel, formatProjectNameById } from '../../lib/ui-helpers.ts'
import { QuestionCard } from '../chat/QuestionCard.tsx'
import {
  Button, Collapsible, Dialog, ErrorState, IdChip, LoadingState, Lozenge, PageHeader,
  SettingsGroup, toast, type StatusTone,
} from '../ui/index.ts'
import {
  CODE_BLOCK_CLS, Callout, DiffView, Field, INPUT_CLS, TEXTAREA_CLS, useConfirm,
  type DiffEntry,
} from '../settings/shared.tsx'

type Proposal = {
  id: string
  project: string
  actor: string
  at: number
  state: string
  action: string
  title: string
  reason: string
  params: Record<string, unknown>
  page?: string
  diff?: DiffEntry[]
  reversible?: boolean
}
type ActionCard = {
  id: string
  kind: string
  title: string
  page: string
  project?: string
  actor: string
  reason: string
  params: Record<string, unknown>
  status: string
  createdAt: number
  expiresAt: number
}
type Handoff = {
  id: string
  project: string
  title: string
  summary: string
  from: string
  state: string
  createdAt: number
}
type Mail = {
  id?: string
  from: string
  to: string
  at: number
  text: string
  deliveryId?: string
  seal?: string
}
type DriverUpdate = {
  driver: string
  adapter: string
  method: string
  before: string
  target?: string
}
type OpResult = {
  update_state?: 'waiting_idle' | 'updating' | 'succeeded' | 'failed'
  after_version?: string
  error?: string
  exit_code?: number
  stdout?: string
  stderr?: string
}
type Op = {
  id: string
  project: string
  origin: { actor: string; topic?: string }
  action: {
    machine_id: string
    name?: string
    user?: string
    platform?: string
    cwd?: string
    update?: DriverUpdate
    automatic?: boolean
    command?: string
    argv?: string[]
    stdin?: string
  }
  state: string
  at: number
  decided?: number
  result?: OpResult
}

const opTone = (s: string, exp: boolean): StatusTone => {
  if (s === 'pending') return exp ? 'neutral' : 'warning'
  if (s === 'running') return 'info'
  if (s === 'completed') return 'success'
  if (s === 'failed' || s === 'rejected') return 'danger'
  if (s === 'unknown') return 'warning'
  return 'neutral'
}

function formatParamValue(
  key: string,
  val: unknown,
  projects: ReadonlyArray<Project>,
  nodes: ReadonlyArray<Machine>,
  yesLabel: string,
  noLabel: string,
): string {
  if (typeof val === 'boolean') return val ? yesLabel : noLabel
  if (typeof val === 'number') return String(val)
  if (typeof val === 'string') {
    const lk = key.toLowerCase()
    if (lk === 'project' || lk === 'projectid' || lk === 'project_id') {
      const hit = projects.find((p) => p.id === val)
      if (hit) return formatProjectLabel(hit, projects)
    }
    if (lk === 'node' || lk === 'nodeid' || lk === 'machine' || lk === 'machine_id') {
      const hit = nodes.find((n) => n.id === val)
      if (hit) return hit.name
    }
    return val
  }
  if (Array.isArray(val)) {
    return val
      .map((item) => formatParamValue(key, item, projects, nodes, yesLabel, noLabel))
      .filter(Boolean)
      .join(' · ')
  }
  if (val && typeof val === 'object') {
    return Object.entries(val as Record<string, unknown>)
      .filter(([, v]) => v !== undefined && v !== null && v !== '')
      .map(([k, v]) => `${k}: ${formatParamValue(k, v, projects, nodes, yesLabel, noLabel)}`)
      .join(', ')
  }
  return ''
}

function ActionCardParams({
  params,
  projects,
  nodes,
}: {
  params?: Record<string, unknown>
  projects: ReadonlyArray<Project>
  nodes: ReadonlyArray<Machine>
}) {
  const { tr, trLabel } = useLocale()
  const entries = Object.entries(params ?? {}).filter(
    ([, v]) => v !== undefined && v !== null && v !== '' && (!Array.isArray(v) || v.length > 0),
  )
  if (entries.length === 0) return null

  const keyLabels: Record<string, string> = {
    project: tr('项目'),
    projectId: tr('项目'),
    project_id: tr('项目'),
    node: tr('机器'),
    nodeId: tr('机器'),
    machine: tr('机器'),
    machine_id: tr('机器'),
    driver: tr('工具'),
    adapter: tr('适配器'),
    channel: tr('渠道'),
    name: tr('名称'),
    path: tr('路径'),
    cwd: tr('工作目录'),
    model: tr('模型'),
    scope: trLabel('Scope', '范围'),
    target: tr('目标'),
    url: trLabel('URL', '地址'),
    providerUrl: tr('接口地址 (Base URL)'),
  }
  const yesLabel = trLabel('Yes', '是')
  const noLabel = trLabel('No', '否')

  return (
    <dl className="m-0 flex flex-wrap gap-1.5">
      {entries.map(([k, v]) => {
        const label = keyLabels[k] ?? trLabel(k, k)
        const formatted = formatParamValue(k, v, projects, nodes, yesLabel, noLabel)
        if (!formatted) return null
        return (
          <div
            key={k}
            className="inline-flex max-w-full items-baseline gap-1.5 rounded-control border border-border-subtle bg-subtle/60 px-2.5 py-1 text-caption"
          >
            <dt className="shrink-0 font-medium text-content-secondary">{label}</dt>
            <dd className="m-0 min-w-0 break-all text-content">{formatted}</dd>
          </div>
        )
      })}
    </dl>
  )
}

const ACTOR_PREFIX_RE = /^(mcp|wiki|readonly|topic|node):(.+)$/i
const RAW_ID_RE = /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9A-HJKMNP-TV-Z]{26}|[0-9a-f]{24,})$/i

function ActorMeta({ actor }: { actor: string }) {
  const { tr } = useLocale()
  const raw = (actor || '').trim()
  const m = ACTOR_PREFIX_RE.exec(raw)
  if (m) {
    const kind = m[1]!.toLowerCase()
    const label = kind === 'mcp' ? tr('MCP 客户端') : kind === 'wiki' ? tr('知识库连接')
      : kind === 'readonly' ? tr('只读连接') : kind === 'topic' ? tr('会话') : tr('节点')
    return <IdChip id={m[2]!.trim()} prefix={label} />
  }
  const colon = raw.indexOf(':')
  if (colon > 0 && RAW_ID_RE.test(raw.slice(colon + 1).trim())) {
    return <IdChip id={raw.slice(colon + 1).trim()} prefix={raw.slice(0, colon)} />
  }
  return RAW_ID_RE.test(raw) ? <IdChip id={raw} /> : <span>{raw}</span>
}

export function InboxView() {
  const { tr, trLabel, fmtDate } = useLocale()
  const state = useStateSnapshot()
  const qc = useQueryClient()
  const { ask, dialog: confirmDialog } = useConfirm()
  const [modal, setModal] = useState<
    { kind: 'card'; card: ActionCard } | { kind: 'mail'; mail: Mail } | { kind: 'op'; op: Op } | null
  >(null)
  const [textVal, setTextVal] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)

  const q = useQuery({
    queryKey: ['inbox'],
    refetchInterval: (query) =>
      query.state.data?.ops.some((op) => op.action.update && op.state === 'running') ? 3000 : false,
    queryFn: async () => {
      const [hits, propRes, cardRes, handoffs, mailList, ops] = await Promise.all([
        api<Entry[]>('/api/inbox'),
        api<{ items: Proposal[]; mail: Mail[] }>('/api/proposals?all=1').catch(() => ({
          items: [] as Proposal[],
          mail: [] as Mail[],
        })),
        api<{ items: ActionCard[] }>('/api/action-cards').catch(() => ({ items: [] as ActionCard[] })),
        api<Handoff[]>('/api/handoffs').catch(() => [] as Handoff[]),
        api<Mail[]>('/api/mail').catch(() => null),
        api<Op[]>('/api/operations?includeOutput=true').catch(() => [] as Op[]),
      ])
      return {
        hits,
        proposals: propRes.items,
        cards: cardRes.items,
        handoffs,
        mails: mailList ?? propRes.mail,
        ops,
      }
    },
  })

  const refresh = () => qc.invalidateQueries({ queryKey: ['inbox'] })
  const pName = (id: string) => formatProjectNameById(id, state.projects, tr('已归档'))
  const run = async (fn: () => Promise<unknown>) => {
    try {
      await fn()
      await refresh()
    } catch (e) {
      toast(e as Error)
    }
  }

  const openPage = (page: string, pid?: string) => {
    if (page === 'skills' || page === 'knowledge') {
      navigateGlobal('skills')
      return
    }
    if (page === 'wiki' && !pid) {
      navigateGlobal('wiki')
      return
    }
    const map: Record<string, SettingsSection> = {
      accounts: 'accounts',
      machines: 'nodes',
      connections: 'channels',
      webhooks: 'webhooks',
      security: 'security',
      maintenance: 'maintenance',
      system: 'maintenance',
    }
    if (map[page]) {
      navigateSettings(map[page]!)
      return
    }
    const fallbackPid = pid || state.projects.find((p) => !p.archived)?.id || ''
    navigateProject(fallbackPid, undefined, page === 'wiki' ? 'wiki' : 'settings')
  }

  const d = q.data
  const openCards = (d?.cards ?? []).filter((c) => c.status === 'open' || c.status === 'in_progress')
  const pendingProps = (d?.proposals ?? []).filter((p) => p.state === 'pending')
  const appliedProps = (d?.proposals ?? []).filter((p) => p.state === 'applied' && p.reversible).slice(0, 10)
  const pendingHandoffs = (d?.handoffs ?? []).filter((h) => h.state === 'pending')
  const opLabel = (s: string, exp: boolean) => {
    if (s === 'pending' && exp) return tr('已过期')
    return (
      {
        pending: tr('待确认'),
        rejected: tr('已拒绝'),
        running: tr('执行中'),
        completed: tr('进程已结束'),
        cancelled: tr('已取消'),
        failed: tr('未能启动'),
        unknown: tr('尚未收到回执'),
      }[s] ?? s
    )
  }

  const submitModal = async () => {
    if (!modal) return
    setBusy(true)
    setErr(null)
    try {
      if (modal.kind === 'card') {
        await api('/api/action-card/complete', { id: modal.card.id, summary: textVal.trim() || undefined })
      } else if (modal.kind === 'mail') {
        await api('/api/mail/reply', {
          deliveryId: modal.mail.deliveryId,
          seal: modal.mail.seal,
          project: modal.mail.to,
          text: textVal,
        })
      } else {
        await api('/api/operations', { id: modal.op.id, decision: 'approve' })
      }
      setModal(null)
      await refresh()
    } catch (e) {
      setErr((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="mx-auto flex w-full max-w-[1040px] flex-col gap-5 px-4 py-6 sm:px-6">
      <PageHeader
        title={tr('收件箱')}
        actions={
          <Button size="sm" onClick={() => void q.refetch()}>
            <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{tr('刷新')}</span>
          </Button>
        }
      />

      {q.isLoading ? (
        <LoadingState />
      ) : q.error ? (
        <ErrorState message={(q.error as Error).message} onRetry={() => void q.refetch()} />
      ) : d && (
        <>
          <SettingsGroup title={tr('原生会话请求')}>
            {d.hits.length === 0 ? (
              <div className="px-4 py-4 text-caption text-content-secondary">{tr('暂无待处理请求')}</div>
            ) : (
              d.hits.map((e) => {
                const t = state.topics.find((x) => x.id === e.topic)
                return (
                  <div key={`${e.topic}:${e.seq}`} className="flex flex-col gap-2 px-4 py-3">
                    <div className="flex flex-wrap items-center justify-between gap-2 text-caption text-content-secondary tabular">
                      <span>{`${t ? `${pName(t.project)} · ${t.name}` : ''} · ${fmtDate(e.time)}`}</span>
                      {t && (
                        <Button size="sm" onClick={() => navigateProject(t.project, t.id, 'chat')}>
                          {tr('打开对话')}
                        </Button>
                      )}
                    </div>
                    <QuestionCard entry={e} onResolved={() => void refresh()} />
                  </div>
                )
              })
            )}
          </SettingsGroup>

          {openCards.length > 0 && (
            <SettingsGroup title={tr('安全操作卡')}>
              {openCards.map((c) => (
                <div key={c.id} className="flex flex-col gap-2 px-4 py-3.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-medium text-content">
                      {`${c.project ? pName(c.project) : tr('全局')} · ${trLabel(c.kind, c.title)}`}
                    </span>
                    <Lozenge tone={c.status === 'in_progress' ? 'info' : 'warning'}>
                      {c.status === 'in_progress' ? tr('处理中') : tr('待开始')}
                    </Lozenge>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5 text-caption text-content-secondary tabular">
                    <ActorMeta actor={c.actor} />
                    <span>{`· ${fmtDate(c.createdAt)} · ${tr('到期时间 ')}${fmtDate(c.expiresAt)}`}</span>
                  </div>
                  <p className="m-0 text-ui text-content">{c.reason}</p>
                  <ActionCardParams params={c.params} projects={state.projects} nodes={state.nodes} />
                  <div className="flex flex-wrap items-center gap-2">
                    {c.status === 'open' ? (
                      <>
                        <Button size="sm" variant="primary" onClick={() => void run(() => api('/api/action-card/start', { id: c.id }))}>
                          {tr('开始处理')}
                        </Button>
                        <Button size="sm" variant="danger" onClick={() => void run(() => api('/api/action-card/cancel', { id: c.id }))}>
                          {tr('取消')}
                        </Button>
                      </>
                    ) : (
                      <>
                        <Button size="sm" onClick={() => openPage(c.page, c.project)}>
                          {tr('打开设置页')}
                        </Button>
                        <Button
                          size="sm"
                          variant="primary"
                          onClick={() => {
                            setTextVal('')
                            setErr(null)
                            setModal({ kind: 'card', card: c })
                          }}
                        >
                          {tr('标记完成')}
                        </Button>
                        <Button size="sm" variant="danger" onClick={() => void run(() => api('/api/action-card/cancel', { id: c.id }))}>
                          {tr('取消')}
                        </Button>
                      </>
                    )}
                  </div>
                </div>
              ))}
            </SettingsGroup>
          )}

          {pendingProps.length > 0 && (
            <SettingsGroup title={tr('配置提议')}>
              {pendingProps.map((p) => (
                <div key={p.id} className="flex flex-col gap-2 px-4 py-3.5">
                  <div className="font-medium text-content">
                    {`${pName(p.project)} · ${trLabel(p.action, p.title)}`}
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5 text-caption text-content-secondary tabular">
                    <ActorMeta actor={p.actor} />
                    <span>{`· ${fmtDate(p.at)}`}</span>
                  </div>
                  <p className="m-0 text-ui text-content">{p.reason}</p>
                  {!p.page && <DiffView diff={p.diff} fallback={p.params} />}
                  <div className="flex flex-wrap items-center gap-2">
                    <Button size="sm" variant="danger" onClick={() => void run(() => api('/api/proposals', { id: p.id, decision: 'reject' }))}>
                      {tr('拒绝')}
                    </Button>
                    {p.page ? (
                      <Button size="sm" variant="primary" onClick={() => openPage(p.page!, p.project)}>
                        {tr('前往设置')}
                      </Button>
                    ) : (
                      <Button size="sm" variant="primary" onClick={() => void run(() => api('/api/proposals', { id: p.id, decision: 'apply' }))}>
                        {tr('确认应用')}
                      </Button>
                    )}
                  </div>
                </div>
              ))}
            </SettingsGroup>
          )}

          {appliedProps.length > 0 && (
            <SettingsGroup title={tr('已应用提议')}>
              {appliedProps.map((p) => {
                const title = trLabel(p.action, p.title)
                return (
                  <div key={p.id} className="flex flex-col gap-2 px-4 py-3.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-medium text-content">{`${pName(p.project)} · ${title}`}</span>
                      <Lozenge tone="success">{tr('已完成')}</Lozenge>
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5 text-caption text-content-secondary tabular">
                      <ActorMeta actor={p.actor} />
                      <span>{`· ${fmtDate(p.at)}`}</span>
                    </div>
                    <DiffView diff={p.diff} fallback={p.params} />
                    <div>
                      <Button
                        size="sm"
                        onClick={() =>
                          ask({
                            title: tr('确认回滚配置'),
                            desc: tr('将把「{0}」恢复为应用前的状态。', title),
                            label: tr('回滚变更'),
                            danger: true,
                            run: async () => {
                              await api('/api/proposal/revert', { id: p.id })
                              toast({ title: tr('已回滚配置变更'), tone: 'success' })
                              await refresh()
                            },
                          })
                        }
                      >
                        {tr('回滚变更')}
                      </Button>
                    </div>
                  </div>
                )
              })}
            </SettingsGroup>
          )}

          {pendingHandoffs.length > 0 && (
            <SettingsGroup title={tr('外部交接')}>
              {pendingHandoffs.map((h) => (
                <div key={h.id} className="flex flex-col gap-2 px-4 py-3.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-medium text-content">{`${pName(h.project)} · ${h.title}`}</span>
                    <span className="inline-flex flex-wrap items-center gap-1.5 text-caption text-content-secondary tabular">
                      <ActorMeta actor={h.from} />
                      <span>{`· ${fmtDate(h.createdAt)}`}</span>
                    </span>
                  </div>
                  <p className="m-0 text-ui text-content">{h.summary}</p>
                  <div className="flex items-center gap-2">
                    <Button size="sm" variant="primary" onClick={() => void run(() => api('/api/handoff/attach', { id: h.id }))}>
                      {tr('纳入工作')}
                    </Button>
                    <Button size="sm" onClick={() => void run(() => api('/api/handoff/dismiss', { id: h.id }))}>
                      {tr('忽略')}
                    </Button>
                  </div>
                </div>
              ))}
            </SettingsGroup>
          )}

          {d.mails.length > 0 && (
            <SettingsGroup title={tr('协作来信')}>
              {d.mails.map((m, i) => (
                <div key={m.id || i} className="flex flex-col gap-2 px-4 py-3.5">
                  <div className="text-caption text-content-secondary tabular">
                    {`${pName(m.from)} → ${pName(m.to)} · ${fmtDate(m.at)}`}
                  </div>
                  <p className="m-0 text-ui text-content">{m.text}</p>
                  <div className="flex items-center gap-2">
                    <Button size="sm" onClick={() => navigateProject(m.to, undefined, 'chat')}>
                      {tr('查看项目')}
                    </Button>
                    {m.deliveryId && m.seal && (
                      <Button
                        size="sm"
                        variant="primary"
                        onClick={() => {
                          setTextVal('')
                          setErr(null)
                          setModal({ kind: 'mail', mail: m })
                        }}
                      >
                        {tr('回复来信')}
                      </Button>
                    )}
                  </div>
                </div>
              ))}
            </SettingsGroup>
          )}

          {d.ops.length > 0 && (
            <SettingsGroup title={tr('跨机操作')}>
              {d.ops.map((op) => {
                const exp = op.at < Date.now() - 900_000
                const target = [op.action.name, op.action.user, op.action.platform].filter(Boolean).join(' · ')
                const update = op.action.update
                const progress = op.result?.update_state
                const label = progress
                  ? {
                      waiting_idle: tr('等待空闲'),
                      updating: tr('升级中'),
                      succeeded: tr('已升级'),
                      failed: tr('升级失败'),
                    }[progress]
                  : opLabel(op.state, exp)
                const from = op.origin.topic
                  ? (state.topics.find((t) => t.id === op.origin.topic)?.name ?? tr('已关闭话题'))
                  : tr('项目 MCP 客户端')
                const title = [pName(op.project), target, update && tr('升级 {0}', update.driver)]
                  .filter(Boolean)
                  .join(' · ')

                return (
                  <div key={op.id} className="px-2 py-1.5 [overflow-wrap:anywhere]">
                    <Collapsible
                      variant="inline"
                      defaultOpen={op.state === 'pending'}
                      title={<span className="text-ui font-medium text-content">{title}</span>}
                      badge={<Lozenge tone={opTone(op.state, exp)}>{label}</Lozenge>}
                    >
                      <div className="flex flex-col gap-2.5 pr-2 pb-1.5">
                        <div className="flex flex-wrap items-center gap-2 text-caption text-content-secondary tabular">
                          <span>{`${pName(op.project)} · ${from}`}</span>
                          <IdChip id={op.action.machine_id} prefix={tr('机器标识')} />
                          {op.action.cwd && <code className="font-code text-content">{op.action.cwd}</code>}
                          <IdChip id={op.id} prefix={tr('操作编号')} />
                          <span>{fmtDate(op.at)}</span>
                        </div>
                        {update ? (
                          <div className="flex flex-col gap-1.5 rounded-control border border-border-subtle bg-panel p-3 text-ui">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="font-code">
                                {update.driver === update.adapter ? update.driver : `${update.driver} (${update.adapter})`}
                                {' · '}
                                {update.before}
                                {' → '}
                                {op.result?.after_version ?? tr('最新版本')}
                              </span>
                              <Lozenge tone="neutral">{update.method}</Lozenge>
                              {update.target && (
                                <span className="text-caption text-content-secondary">
                                  {tr('上游参考 {0}', update.target)}
                                </span>
                              )}
                              {op.action.automatic && <Lozenge tone="info">{tr('空闲窗口自动升级')}</Lozenge>}
                              {op.result?.after_version && progress === 'succeeded' && (
                                <Lozenge tone="success">{tr('当前版本 {0}', op.result.after_version)}</Lozenge>
                              )}
                            </div>
                            {op.state === 'pending' && (
                              <p className="m-0 text-caption text-content-secondary">
                                {update.method === 'npm'
                                  ? tr('本次授权包括安装和版本复检。权限不足时会尝试安装到用户目录。')
                                  : tr('本次授权仅包括该工具的升级和版本复检。')}
                              </p>
                            )}
                            {(progress === 'failed' || op.state === 'failed') && (
                              <Callout tone="danger" className="text-caption">
                                <span>{op.result?.error || tr('升级未完成，请前往机器设置查看详细日志。')}</span>
                                <Button size="sm" onClick={() => navigateSettings('nodes')}>
                                  {tr('前往设置')}
                                </Button>
                              </Callout>
                            )}
                          </div>
                        ) : (
                          <pre className={CODE_BLOCK_CLS}>
                            {op.action.argv ? JSON.stringify(op.action.argv, null, 2) : (op.action.command ?? '')}
                          </pre>
                        )}
                        {op.action.stdin !== undefined && (
                          <pre className={CODE_BLOCK_CLS}>{JSON.stringify(op.action.stdin)}</pre>
                        )}
                        <div className="flex flex-wrap items-center gap-2">
                          {op.state === 'pending' && (
                            <>
                              <Button
                                size="sm"
                                variant="danger"
                                onClick={() => void run(() => api('/api/operations', { id: op.id, decision: 'reject' }))}
                              >
                                {tr('拒绝')}
                              </Button>
                              {update ? (
                                <Button
                                  size="sm"
                                  variant="primary"
                                  disabled={exp}
                                  onClick={() => void run(() => api('/api/operations', { id: op.id, decision: 'approve' }))}
                                >
                                  {tr('允许本次升级')}
                                </Button>
                              ) : (
                                <Button
                                  size="sm"
                                  variant="primary"
                                  disabled={exp}
                                  onClick={() => {
                                    setErr(null)
                                    setModal({ kind: 'op', op })
                                  }}
                                >
                                  {tr('核对并执行')}
                                </Button>
                              )}
                            </>
                          )}
                          {!update && op.state === 'running' && (
                            <Button
                              size="sm"
                              variant="danger"
                              onClick={() => void run(() => api('/api/operation/control', { id: op.id, action: 'cancel' }))}
                            >
                              {tr('停止执行')}
                            </Button>
                          )}
                          {!update && (op.state === 'unknown' || (op.state === 'running' && Date.now() - (op.decided ?? 0) > 45_000)) && (
                            <Button
                              size="sm"
                              onClick={() => void run(() => api('/api/operations', { id: op.id, decision: 'refresh' }))}
                            >
                              {tr('查询原回执')}
                            </Button>
                          )}
                        </div>
                        {op.result?.exit_code != null && (
                          <div>
                            <Lozenge tone={op.result.exit_code === 0 ? 'success' : 'danger'}>
                              {tr('退出码 {0}', op.result.exit_code)}
                            </Lozenge>
                          </div>
                        )}
                        {op.result?.stdout && (
                          <Field label={tr('标准输出')}>
                            <pre className={CODE_BLOCK_CLS}>{op.result.stdout}</pre>
                          </Field>
                        )}
                        {op.result?.stderr && (
                          <Field label={tr('标准错误')}>
                            <pre className={CODE_BLOCK_CLS + ' border-status-danger-stroke text-status-danger-fg'}>
                              {op.result.stderr}
                            </pre>
                          </Field>
                        )}
                      </div>
                    </Collapsible>
                  </div>
                )
              })}
            </SettingsGroup>
          )}
        </>
      )}

      <Dialog
        open={Boolean(modal)}
        onOpenChange={(o) => { if (!o) setModal(null) }}
        title={
          modal?.kind === 'card'
            ? tr('标记完成')
            : modal?.kind === 'mail'
              ? tr('回复协作来信')
              : tr('仅允许此次跨机操作')
        }
        error={err}
        footer={
          <>
            <Button disabled={busy} onClick={() => setModal(null)}>{tr('取消')}</Button>
            <Button
              variant="primary"
              disabled={busy || (modal?.kind === 'mail' && !textVal.trim())}
              onClick={() => void submitModal()}
            >
              {modal?.kind === 'card'
                ? tr('标记完成')
                : modal?.kind === 'mail'
                  ? tr('发送回复')
                  : tr('允许执行一次')}
            </Button>
          </>
        }
      >
        {modal?.kind === 'card' && (
          <Field label={tr('完成回执说明（可选）')}>
            <input value={textVal} onChange={(e) => setTextVal(e.target.value)} className={INPUT_CLS} />
          </Field>
        )}
        {modal?.kind === 'mail' && (
          <Field label={tr('内容')}>
            <textarea rows={4} value={textVal} onChange={(e) => setTextVal(e.target.value)} className={TEXTAREA_CLS} />
          </Field>
        )}
        {modal?.kind === 'op' && (
          <div className="flex flex-col gap-3">
            <div className="flex flex-wrap items-center gap-2">
              <IdChip id={modal.op.action.machine_id} prefix={tr('机器标识')} />
              <code className="font-code text-caption">{modal.op.action.cwd}</code>
            </div>
            <pre className={CODE_BLOCK_CLS}>
              {modal.op.action.argv ? JSON.stringify(modal.op.action.argv, null, 2) : (modal.op.action.command ?? '')}
            </pre>
            <Callout tone="warning">
              <span>{tr('命令以目标机器的系统用户运行，可能更改工作目录之外的文件。执行结果会返回申请方。')}</span>
            </Callout>
          </div>
        )}
      </Dialog>

      {confirmDialog}
    </div>
  )
}
