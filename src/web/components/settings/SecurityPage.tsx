import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
  Check, Copy, Eye, EyeOff, Globe, KeyRound, Laptop, Lock, Monitor, RefreshCw, ShieldCheck,
} from 'lucide-react'
import { useState } from 'react'
import { desktopBridge } from '../../desktop.ts'
import { api } from '../../lib/api.ts'
import { useLocale } from '../../lib/i18n-react.ts'
import { copyText } from '../../lib/ui-helpers.ts'
import {
  Button, Dialog, ErrorState, IdChip, Lozenge, PageHeader, SettingRow, SettingsGroup,
  SkeletonCard, StatusDot, cn, toast,
} from '../ui/index.ts'
import { Field, INPUT_CLS, SimpleTable, useConfirm } from './shared.tsx'

type Admission = {
  id: string
  code: string
  kind: 'browser' | 'node'
  device?: string
  nodeName?: string
  state: string
  expiresAt: number
}
type PassStatus = { configured: boolean; updatedAt?: number }
type DesktopClient = {
  installId: string
  name: string
  platform: string
  nodeId?: string
  boundAt: number
  revokedAt?: number
}
type SessionItem = { id: string; device: string; expires: number; current: boolean }

export function SecurityPage() {
  const { tr, trLabel, fmtDate } = useLocale()
  const qc = useQueryClient()
  const { ask, dialog: confirmDialog } = useConfirm()

  const [nodeIds, setNodeIds] = useState<Record<string, string>>({})
  const [showCustomNodeId, setShowCustomNodeId] = useState<Record<string, boolean>>({})
  const [copiedId, setCopiedId] = useState<string | null>(null)
  const [pwdOpen, setPwdOpen] = useState(false)
  const [pwd, setPwd] = useState('')
  const [showPwd, setShowPwd] = useState(false)
  const [pwdBusy, setPwdBusy] = useState(false)
  const [pwdErr, setPwdErr] = useState<string | null>(null)

  const q = useQuery({
    queryKey: ['security'],
    queryFn: async () => {
      const [admin, admit, pass, clients, localNode] = await Promise.all([
        api<{ sessions: SessionItem[] }>('/api/admin'),
        api<Admission[] | { items?: Admission[]; admissions?: Admission[] }>('/api/admissions').catch(() => null),
        api<PassStatus>('/api/auth/passphrase').catch(() => null),
        api<DesktopClient[] | { clients?: DesktopClient[] }>('/api/desktop/clients').catch(() => null),
        desktopBridge.nodeStatus(),
      ])
      return {
        sessions: admin.sessions ?? [],
        admissions: admit
          ? (Array.isArray(admit) ? admit : admit.items || admit.admissions || []).filter(
              (x) => x.state === 'pending',
            )
          : [],
        pass,
        desktopClients: clients
          ? Array.isArray(clients)
            ? clients
            : clients.clients || []
          : [],
        localNode,
      }
    },
  })

  const refresh = () => qc.invalidateQueries({ queryKey: ['security'] })

  const decide = async (item: Admission, decision: 'approve' | 'deny') => {
    try {
      const nid = nodeIds[item.id]?.trim()
      await api('/api/admissions/decide', {
        id: item.id,
        code: item.code,
        decision,
        ...(decision === 'approve' && nid ? { nodeId: nid } : {}),
      })
      await refresh()
    } catch (e) {
      toast(e as Error)
    }
  }

  const savePwd = async () => {
    if (pwd.length < 8) {
      setPwdErr(tr('输入新口令（至少 8 位）'))
      return
    }
    setPwdBusy(true)
    setPwdErr(null)
    try {
      await api('/api/auth/passphrase', { passphrase: pwd })
      setPwd('')
      setShowPwd(false)
      setPwdOpen(false)
      toast({ title: tr('已更新登录口令'), tone: 'success' })
      await refresh()
    } catch (e) {
      setPwdErr((e as Error).message)
    } finally {
      setPwdBusy(false)
    }
  }

  return (
    <div className="flex flex-col gap-5">
      <PageHeader
        title={tr('安全')}
        actions={
          <Button size="sm" onClick={() => void q.refetch()}>
            <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{tr('刷新')}</span>
          </Button>
        }
      />

      {q.isLoading ? (
        <div className="flex flex-col gap-4">
          <SkeletonCard rows={2} />
          <SkeletonCard rows={3} />
        </div>
      ) : q.error ? (
        <ErrorState message={(q.error as Error).message} onRetry={() => void q.refetch()} />
      ) : q.data ? (
        <>
          <SettingsGroup
            icon={<KeyRound className="h-4 w-4" />}
            title={tr('新设备准入（6位码）')}
            badge={
              q.data.admissions.length > 0 ? (
                <Lozenge tone="warning" className="tabular">{q.data.admissions.length}</Lozenge>
              ) : undefined
            }
            className={cn(q.data.admissions.length > 0 && 'border-status-warning-stroke')}
          >
            {q.data.admissions.length === 0 ? (
              <div className="flex items-center gap-2.5 px-4 py-4 text-caption text-content-secondary">
                <ShieldCheck className="h-4 w-4 shrink-0 text-status-success-fg" aria-hidden="true" />
                <span>{tr('暂无待批准的设备请求。')}</span>
              </div>
            ) : (
              q.data.admissions.map((it) => {
                const kind = it.kind === 'node' ? tr('执行节点') : tr('浏览器')
                const KindIcon = it.kind === 'node' ? Monitor : Globe
                const isCopied = copiedId === it.id
                return (
                  <div key={it.id} className="flex flex-col gap-2.5 px-4 py-3.5">
                    <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-3">
                        <div className="inline-flex items-center gap-1.5 rounded-control border border-border bg-subtle px-3 py-1.5">
                          <code
                            translate="no"
                            className="font-code text-dialog font-semibold tracking-[var(--tracking-pin)] text-content tabular"
                          >
                            {it.code}
                          </code>
                          <Button
                            size="icon"
                            variant="ghost"
                            aria-label={tr('复制')}
                            onClick={async () => {
                              if (await copyText(it.code, '')) {
                                setCopiedId(it.id)
                                window.setTimeout(() => setCopiedId((cur) => (cur === it.id ? null : cur)), 1500)
                              }
                            }}
                          >
                            {isCopied ? (
                              <Check className="h-3.5 w-3.5 text-status-success-fg" aria-hidden="true" />
                            ) : (
                              <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                            )}
                          </Button>
                        </div>
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-1.5 text-ui font-medium text-content">
                            <KindIcon className="h-4 w-4 shrink-0 text-content-secondary" aria-hidden="true" />
                            <span>{it.nodeName || it.device || kind}</span>
                            <Lozenge tone="neutral">{kind}</Lozenge>
                          </div>
                          <div className="mt-0.5 text-caption text-content-secondary tabular">
                            {`${tr('准入码 {0}', it.code)} · ${tr('到期时间 ')}${fmtDate(it.expiresAt)}`}
                          </div>
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center gap-2">
                        {it.kind === 'node' && !showCustomNodeId[it.id] && (
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() => setShowCustomNodeId((p) => ({ ...p, [it.id]: true }))}
                          >
                            {trLabel('Custom node ID', '自定义节点 ID')}
                          </Button>
                        )}
                        <Button size="sm" variant="danger" onClick={() => void decide(it, 'deny')}>
                          {tr('拒绝')}
                        </Button>
                        <Button size="sm" variant="primary" onClick={() => void decide(it, 'approve')}>
                          {tr('批准')}
                        </Button>
                      </div>
                    </div>

                    {it.kind === 'node' && showCustomNodeId[it.id] && (
                      <div className="flex flex-wrap items-center gap-2 rounded-control border border-border-subtle bg-subtle/40 px-3 py-2">
                        <label htmlFor={`admit-node-${it.id}`} className="text-caption font-medium text-content-secondary">
                          {tr('节点 ID（可选，留空自动分配）')}
                        </label>
                        <input
                          id={`admit-node-${it.id}`}
                          value={nodeIds[it.id] ?? ''}
                          onChange={(e) => setNodeIds((p) => ({ ...p, [it.id]: e.target.value }))}
                          placeholder={trLabel('Leave blank to auto-assign', '留空自动分配')}
                          className={cn(INPUT_CLS, 'w-52 font-code text-caption')}
                        />
                      </div>
                    )}
                  </div>
                )
              })
            )}
          </SettingsGroup>

          {q.data.pass !== null && (
            <SettingsGroup icon={<Lock className="h-4 w-4" />} title={tr('登录口令')}>
              <SettingRow
                label={tr('登录口令')}
                badge={
                  <StatusDot
                    tone={q.data.pass.configured ? 'ok' : 'muted'}
                    label={q.data.pass.configured ? tr('已设置登录口令') : tr('未设置登录口令')}
                  />
                }
                description={
                  q.data.pass.configured && q.data.pass.updatedAt
                    ? <span className="tabular">{tr('更新于 {0}', fmtDate(q.data.pass.updatedAt))}</span>
                    : trLabel(
                        'Can be used alongside the connection secret; stored securely as a one-way hash',
                        '可与连接密钥并行使用，口令以单向安全哈希保存，不会保存明文。',
                      )
                }
              >
                <Button
                  size="sm"
                  onClick={() => {
                    setPwd('')
                    setShowPwd(false)
                    setPwdErr(null)
                    setPwdOpen(true)
                  }}
                >
                  {q.data.pass.configured ? tr('修改口令') : tr('设置口令')}
                </Button>
                {q.data.pass.configured && (
                  <Button
                    size="sm"
                    variant="danger"
                    onClick={() =>
                      ask({
                        title: tr('确认清除登录口令'),
                        desc: tr('清除后仅可使用连接密钥或 6 位设备码登录。'),
                        label: tr('清除口令'),
                        danger: true,
                        run: async () => {
                          await api('/api/auth/passphrase', { clear: true })
                          toast({ title: tr('已清除登录口令'), tone: 'success' })
                          await refresh()
                        },
                      })
                    }
                  >
                    {tr('清除口令')}
                  </Button>
                )}
              </SettingRow>
            </SettingsGroup>
          )}

          <SettingsGroup
            icon={<Laptop className="h-4 w-4" />}
            title={tr('已绑定桌面端')}
            badge={
              q.data.localNode?.running ? (
                <StatusDot tone="online" label={tr('本机执行节点运行中')} />
              ) : undefined
            }
          >
            <SimpleTable
              flush
              label={tr('已绑定桌面端')}
              empty={tr('暂无已绑定的桌面端。')}
              headers={[
                { label: tr('设备名称') },
                { label: tr('标识') },
                { label: tr('绑定时间') },
                { label: tr('状态') },
                { label: tr('操作'), align: 'right' },
              ]}
              rows={q.data.desktopClients.map((c) => {
                const rev = Boolean(c.revokedAt)
                return {
                  key: c.installId,
                  cells: [
                    <div>
                      <div className="font-medium text-content">{c.name || c.platform}</div>
                      <div className="text-caption text-content-secondary">{c.platform}</div>
                    </div>,
                    <div className="flex flex-wrap items-center gap-1.5">
                      <IdChip id={c.installId} prefix={tr('桌面端标识')} />
                      {c.nodeId && <IdChip id={c.nodeId} prefix={tr('节点编号')} />}
                    </div>,
                    <span className="text-content-secondary tabular">{fmtDate(c.boundAt)}</span>,
                    <Lozenge tone={rev ? 'danger' : 'success'}>
                      {rev ? tr('已永久吊销') : tr('已绑定')}
                    </Lozenge>,
                    !rev ? (
                      <Button
                        size="sm"
                        variant="danger"
                        onClick={() =>
                          ask({
                            title: tr('确认永久吊销桌面端'),
                            desc: tr('吊销后该桌面端标识将永久失效，无法重新绑定。确认继续？'),
                            label: tr('永久吊销'),
                            danger: true,
                            run: async () => {
                              await api('/api/desktop/revoke', { installId: c.installId })
                              toast({ title: tr('已永久吊销桌面端'), tone: 'success' })
                              await refresh()
                            },
                          })
                        }
                      >
                        {tr('永久吊销')}
                      </Button>
                    ) : null,
                  ],
                }
              })}
            />
          </SettingsGroup>

          <SettingsGroup icon={<Globe className="h-4 w-4" />} title={tr('已登录的控制台')}>
            <SimpleTable
              flush
              label={tr('已登录的控制台')}
              headers={[
                { label: tr('设备') },
                { label: tr('标识') },
                { label: tr('到期时间') },
                { label: tr('状态') },
                { label: tr('操作'), align: 'right' },
              ]}
              rows={q.data.sessions.map((s) => ({
                key: s.id,
                cells: [
                  <span className="inline-flex flex-wrap items-center gap-1.5 font-medium text-content">
                    <span>{s.device}</span>
                    {s.current && <Lozenge tone="info">{tr('当前设备')}</Lozenge>}
                  </span>,
                  <IdChip id={s.id} />,
                  <span className="text-content-secondary tabular">{fmtDate(s.expires)}</span>,
                  <StatusDot
                    tone={s.current ? 'info' : 'ok'}
                    label={s.current ? tr('当前设备') : tr('已登录')}
                  />,
                  !s.current ? (
                    <Button
                      size="sm"
                      variant="danger"
                      onClick={() =>
                        ask({
                          title: tr('结束登录'),
                          desc: s.device,
                          label: tr('确认结束'),
                          danger: true,
                          run: async () => {
                            await api('/api/revoke', { id: s.id })
                            await refresh()
                          },
                        })
                      }
                    >
                      {tr('结束登录')}
                    </Button>
                  ) : null,
                ],
              }))}
            />
          </SettingsGroup>
        </>
      ) : null}

      <Dialog
        open={pwdOpen}
        onOpenChange={(o) => {
          setPwdOpen(o)
          if (!o) setShowPwd(false)
        }}
        title={q.data?.pass?.configured ? tr('修改口令') : tr('设置口令')}
        error={pwdErr}
        footer={
          <>
            <Button disabled={pwdBusy} onClick={() => setPwdOpen(false)}>{tr('取消')}</Button>
            <Button variant="primary" disabled={pwdBusy} onClick={() => void savePwd()}>
              {tr('保存')}
            </Button>
          </>
        }
      >
        <form
          onSubmit={(e) => {
            e.preventDefault()
            void savePwd()
          }}
        >
          <Field label={tr('登录口令')}>
            <div className="flex items-center gap-2">
              <input
                type={showPwd ? 'text' : 'password'}
                minLength={8}
                autoComplete="new-password"
                value={pwd}
                onChange={(e) => setPwd(e.target.value)}
                placeholder={tr('输入新口令（至少 8 位）')}
                className={cn(INPUT_CLS, 'flex-1')}
              />
              <Button
                size="icon"
                aria-label={tr('显示或隐藏')}
                aria-pressed={showPwd}
                onClick={() => setShowPwd((v) => !v)}
              >
                {showPwd ? (
                  <EyeOff className="h-4 w-4" aria-hidden="true" />
                ) : (
                  <Eye className="h-4 w-4" aria-hidden="true" />
                )}
              </Button>
            </div>
          </Field>
        </form>
      </Dialog>

      {confirmDialog}
    </div>
  )
}
