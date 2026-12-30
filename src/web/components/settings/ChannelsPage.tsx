import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
  BellRing, Eye, EyeOff, Loader2, MessageSquare, Plus, RefreshCw, Send, Smartphone,
} from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import type { ImTestResult } from '../../../contracts/api.ts'
import { api } from '../../lib/api.ts'
import { useLocale } from '../../lib/i18n-react.ts'
import { navigateProject, navigateSettings } from '../../lib/router.ts'
import { useStateSnapshot } from '../../lib/store.ts'
import { formatProjectNameById } from '../../lib/ui-helpers.ts'
import {
  Button, Collapsible, Dialog, ErrorState, IdChip, Lozenge, PageHeader, SegmentedControl, Select,
  SettingRow, SettingsGroup, SkeletonCard, StatusDot, Switch, Tabs, toast,
  type SelectOption, type StatusDotTone,
} from '../ui/index.ts'
import { NotificationsTab } from './NotificationsTab.tsx'
import { Field, INPUT_CLS, SimpleTable, looksOpaqueId, useConfirm } from './shared.tsx'

export { NotificationsTab }

type Toggles = { chat: boolean; notify: boolean; approveLogin: boolean }
type Binding = { id: string; bot: string; group: boolean; actor: string; chat: string; topic: string; project: string; channel?: string }
type ImStatus = { bot?: string; connection: string; personal: { id?: string; status: string }; toggles?: { wecom?: Toggles; weixin?: Toggles }; bindings: Binding[] }
type TestFeedback = { ok: boolean; at: number; detail?: string }

const emptyQrState = (alive = false) => ({
  timer: 0, inFlight: false, pendingPin: undefined as string | undefined,
  connected: false, alive, poll: (_v?: string) => {},
})

const imDotTone = (s: string): StatusDotTone =>
  ['ready', 'connected', 'sent', 'completed', 'delivered'].includes(s)
    ? 'ok'
    : ['connecting', 'reconnecting', 'pending', 'retry'].includes(s)
      ? 'info'
      : ['displaced', 'awaiting', 'qr', 'expired'].includes(s)
        ? 'warn'
        : ['error', 'failed', 'rejected', 'storage'].includes(s)
          ? 'danger'
          : 'muted'

function fmtTime(at: number, lang: string): string {
  return new Intl.DateTimeFormat(lang === 'en' ? 'en-US' : 'zh-CN', {
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  }).format(new Date(at))
}

function WeixinQrDialog({ open, onClose, onConnected }: { open: boolean; onClose: () => void; onConnected: () => void }) {
  const { tr } = useLocale()
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const [text, setText] = useState('')
  const [needPin, setNeedPin] = useState(false)
  const [pin, setPin] = useState('')
  const [hideCanvas, setHideCanvas] = useState(false)
  const stRef = useRef(emptyQrState(false))

  useEffect(() => {
    if (!open) return
    const st = emptyQrState(true)
    stRef.current = st
    setText(tr('请使用手机微信扫码并确认登录。'))
    setNeedPin(false); setPin(''); setHideCanvas(false)

    const poll = async (val?: string) => {
      if (!st.alive || st.inFlight) return
      clearTimeout(st.timer)
      st.timer = 0
      st.inFlight = true
      if (val) setNeedPin(false)
      try {
        const { state } = await api<{ state: string }>('/api/im/weixin/poll', val ? { pin: val } : {})
        st.inFlight = false
        if (!st.alive) return
        if (state === 'connected') {
          st.connected = true
          onConnected()
          onClose()
          return
        }
        if (state === 'expired') {
          setText(tr('登录已过期，请重新扫码'))
          setHideCanvas(true)
          return
        }
        if (state === 'pin') {
          setText(tr('请输入手机显示的验证码。'))
          setNeedPin(true)
          if (st.pendingPin) {
            const n = st.pendingPin
            st.pendingPin = undefined
            void poll(n)
          }
          return
        }
        if (state === 'scanned') setText(tr('已扫码，请在手机端确认。'))
        if (st.pendingPin) {
          const n = st.pendingPin
          st.pendingPin = undefined
          void poll(n)
          return
        }
        st.timer = window.setTimeout(() => void poll(), 1000)
      } catch (err) {
        st.inFlight = false
        if (!st.alive) return
        const msg = (err as Error).message
        if (msg.includes('等待扫码') || msg.includes('409')) {
          st.timer = window.setTimeout(() => void poll(), 1000)
          return
        }
        setText(msg)
        setHideCanvas(true)
      }
    }

    st.poll = (v?: string) => void poll(v)
    api<{ qr: string }>('/api/im/weixin/start', {}).then(
      async ({ qr }) => {
        if (!st.alive) return
        const qrcode = (await import('qrcode')).default
        if (canvasRef.current && st.alive) await qrcode.toCanvas(canvasRef.current, qr, { width: 220 })
        void poll()
      },
      (e) => {
        if (st.alive) {
          setText((e as Error).message)
          setHideCanvas(true)
        }
      },
    )

    return () => {
      st.alive = false
      clearTimeout(st.timer)
      if (!st.connected) void api('/api/im/weixin/cancel', {}).catch(() => {})
    }
  }, [open])

  const submitPin = () => {
    const code = pin.trim()
    if (!code) return
    setPin('')
    const st = stRef.current
    clearTimeout(st.timer)
    st.timer = 0
    if (st.inFlight) {
      st.pendingPin = code
      return
    }
    st.poll(code)
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(o) => { if (!o) onClose() }}
      title={tr('连接个人微信')}
      size="sm"
      footer={<Button onClick={onClose}>{tr('关闭')}</Button>}
    >
      <div className="flex flex-col items-center gap-3.5">
        {!hideCanvas && (
          <div className="[color-scheme:light] rounded-card border border-border bg-canvas p-3">
            <canvas ref={canvasRef} className="block rounded-lozenge" />
          </div>
        )}
        <p className="m-0 text-center text-ui text-content-secondary">{text}</p>
        {needPin && (
          <form
            onSubmit={(e) => {
              e.preventDefault()
              submitPin()
            }}
            className="flex w-full items-center gap-2"
          >
            <input
              value={pin}
              onChange={(e) => setPin(e.target.value)}
              inputMode="numeric"
              autoComplete="one-time-code"
              aria-label={tr('手机显示的数字')}
              placeholder={tr('手机显示的数字')}
              className={INPUT_CLS + ' flex-1'}
            />
            <Button type="submit" variant="primary" size="sm">
              {tr('验证')}
            </Button>
          </form>
        )}
      </div>
    </Dialog>
  )
}

export function ChannelsPage({ tab }: { tab: 'channels' | 'notifications' }) {
  const { tr, trLabel, lang } = useLocale()
  const state = useStateSnapshot()
  const qc = useQueryClient()
  const { ask, dialog: confirmDialog } = useConfirm()

  const { data, isLoading, error, refetch } = useQuery({
    queryKey: ['im-status'],
    queryFn: () => api<ImStatus>('/api/im/status'),
    enabled: tab === 'channels',
  })

  const [botId, setBotId] = useState('')
  const [botSecret, setBotSecret] = useState('')
  const [showSecret, setShowSecret] = useState(false)
  const [qrOpen, setQrOpen] = useState(false)
  const [bindOpen, setBindOpen] = useState(false)
  const [bindBusy, setBindBusy] = useState(false)
  const [bindErr, setBindErr] = useState<string | null>(null)
  const [testingBindingId, setTestingBindingId] = useState<string | null>(null)
  const [testingChannel, setTestingChannel] = useState<'wecom' | 'weixin' | null>(null)
  const [testFeedback, setTestFeedback] = useState<Record<string, TestFeedback>>({})
  const [channelFeedback, setChannelFeedback] = useState<Partial<Record<'wecom' | 'weixin', TestFeedback>>>({})
  const [bind, setBind] = useState({
    topic: '',
    kind: 'single' as 'single' | 'group',
    actor: '',
    chat: '',
  })

  useEffect(() => {
    if (data?.bot !== undefined) setBotId(data.bot || '')
  }, [data?.bot])

  const activeTopics = useMemo(() => state.topics.filter((t) => !t.archived), [state.topics])

  const topicOptions = useMemo<SelectOption[]>(
    () =>
      activeTopics.map((t) => ({
        value: t.id,
        label: t.name,
        group: formatProjectNameById(t.project, state.projects, tr('已归档项目')),
      })),
    [activeTopics, state.projects, tr],
  )

  const bindingLabel = (b: Binding) => {
    if (b.group && !b.topic) {
      return `${formatProjectNameById(b.project, state.projects, tr('已归档项目'))} · ${trLabel('Project group', '项目群聊')}`
    }
    const t = state.topics.find((x) => x.id === b.topic)
    return `${formatProjectNameById(t?.project ?? b.project, state.projects, tr('已归档项目'))} · ${t?.name ?? tr('已关闭话题')}`
  }

  const channelStatusLabel = (status: string, channel: 'wecom' | 'weixin', configured: boolean): string => {
    const key = status.trim().toLowerCase()
    if (key === 'ready' || key === 'connected') return channel === 'wecom' ? tr('企微已连接') : tr('已连接')
    if (key === 'connecting') return trLabel('Connecting…', '连接中…')
    if (key === 'reconnecting' || key === 'retry') return trLabel('Reconnecting…', '重连中…')
    if (key === 'offline') return configured ? tr('离线') : trLabel('Not connected', '未连接')
    if (key === 'disconnected') return trLabel('Disconnected', '已断开')
    if (key === 'stopped' || key === 'disabled') return trLabel('Stopped', '已停用')
    if (key === 'qr' || key === 'awaiting') return trLabel('Awaiting QR scan', '等待扫码')
    if (key === 'expired') return trLabel('Session expired', '登录已过期')
    if (key === 'displaced') return trLabel('Replaced by another session', '已被其他会话顶替')
    if (key === 'rejected') return trLabel('Auth rejected', '鉴权被拒')
    if (key === 'storage') return trLabel('Credential storage error', '凭据存储异常')
    if (key === 'error' || key === 'failed') return trLabel('Connection error', '连接异常')
    if (key === 'pending') return trLabel('Pending', '等待中')
    return trLabel(status, status)
  }

  const refresh = () => qc.invalidateQueries({ queryKey: ['im-status'] })

  const toggle = async (channel: 'wecom' | 'weixin', key: keyof Toggles, val: boolean) => {
    try {
      await api('/api/im/toggles', { channel, [key]: val })
      toast({ title: tr('已更新渠道开关'), tone: 'success' })
      await refresh()
    } catch (e) {
      toast(e as Error)
    }
  }

  const sendTestNotify = async (b: Binding) => {
    setTestingBindingId(b.id)
    try {
      const res = await api<ImTestResult>('/api/im/test', {
        binding: b.id,
        channel: b.channel === 'weixin' ? 'weixin' : 'wecom',
      })
      const at = res.deliveredAt ?? res.at ?? Date.now()
      setTestFeedback((prev) => ({ ...prev, [b.id]: { ok: true, at, detail: res.detail } }))
      toast({ title: tr('测试通知已发送'), tone: 'success' })
    } catch (err) {
      const msg = (err as Error).message
      setTestFeedback((prev) => ({ ...prev, [b.id]: { ok: false, at: Date.now(), detail: msg } }))
      toast({ title: msg, tone: 'danger' })
    } finally { setTestingBindingId(null) }
  }

  const sendChannelTest = async (channel: 'wecom' | 'weixin') => {
    setTestingChannel(channel)
    try {
      const res = await api<ImTestResult>('/api/im/test', { channel })
      const at = res.deliveredAt ?? res.at ?? Date.now()
      setChannelFeedback((prev) => ({ ...prev, [channel]: { ok: true, at, detail: res.detail } }))
      toast({ title: tr('测试通知已发送'), tone: 'success' })
    } catch (err) {
      const msg = (err as Error).message
      setChannelFeedback((prev) => ({ ...prev, [channel]: { ok: false, at: Date.now(), detail: msg } }))
      toast({ title: msg, tone: 'danger' })
    } finally { setTestingChannel(null) }
  }

  const renderToggleRows = (ch: 'wecom' | 'weixin', cur?: Toggles) =>
    (['chat', 'notify', 'approveLogin'] as const).map((k) => {
      const lbl = k === 'chat' ? tr('允许对话') : k === 'notify' ? tr('允许通知') : tr('允许审批登录')
      return (
        <SettingRow key={k} label={lbl}>
          <Switch ariaLabel={lbl} checked={cur?.[k] !== false} onCheckedChange={(v) => void toggle(ch, k, v)} />
        </SettingRow>
      )
    })

  const visibleBindings = (data?.bindings ?? []).filter(
    (b) => b.bot === (b.channel === 'weixin' ? data?.personal.id : data?.bot),
  )

  const openBindDialog = () => {
    setBindErr(null)
    setBind({ topic: activeTopics[0]?.id || '', kind: 'single', actor: '', chat: '' })
    setBindOpen(true)
  }

  const submitBind = async () => {
    const tId = bind.topic || activeTopics[0]?.id || ''
    if (!tId) return
    setBindBusy(true); setBindErr(null)
    try {
      await api('/api/im/bind', {
        topic: tId, project: state.topics.find((t) => t.id === tId)?.project,
        group: bind.kind === 'group', actor: bind.actor, chat: bind.chat,
      })
      setBindOpen(false); await refresh()
    } catch (err) { setBindErr((err as Error).message) } finally { setBindBusy(false) }
  }

  return (
    <div className="flex flex-col gap-5">
      <PageHeader
        title={tr('消息渠道')}
        actions={
          tab === 'channels' && (
            <Button size="sm" onClick={() => void refetch()}>
              <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{tr('刷新')}</span>
            </Button>
          )
        }
      />

      <Tabs
        value={tab}
        onValueChange={(v) => navigateSettings(v === 'notifications' ? 'channels/notifications' : 'channels')}
        items={[
          { value: 'channels', label: tr('消息渠道') },
          { value: 'notifications', label: tr('免打扰与通知') },
        ]}
      />

      {tab === 'notifications' ? (
        <NotificationsTab />
      ) : isLoading ? (
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
          <SkeletonCard rows={3} />
          <SkeletonCard rows={3} />
        </div>
      ) : error ? (
        <ErrorState message={(error as Error).message} onRetry={() => void refetch()} />
      ) : data ? (
        <>
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
            <SettingsGroup
              icon={<MessageSquare className="h-4 w-4" />}
              title={tr('企业微信机器人设置')}
              badge={
                <StatusDot
                  tone={imDotTone(data.connection)}
                  label={channelStatusLabel(data.connection, 'wecom', Boolean(data.bot))}
                />
              }
              actions={
                data.bot ? (
                  <Button size="sm" onClick={() => void api('/api/im/reconnect', {}).then(refresh, toast)}>
                    {tr('重新连接')}
                  </Button>
                ) : undefined
              }
            >
              {data.bot ? (
                renderToggleRows('wecom', data.toggles?.wecom)
              ) : (
                <div className="px-4 py-3.5 text-caption text-content-secondary">
                  {tr('当前渠道尚未配置。')}
                </div>
              )}
              <div className="px-4 py-3">
                <Collapsible variant="inline" defaultOpen={!data.bot} title={tr('凭据配置')}>
                  <form
                    onSubmit={async (e) => {
                      e.preventDefault()
                      try {
                        await api('/api/im/config', { id: botId, secret: botSecret })
                        setBotSecret('')
                        await refresh()
                      } catch (err) {
                        toast(err as Error)
                      }
                    }}
                    className="flex flex-col gap-3 pt-1"
                  >
                    <Field label={tr('机器人 ID')}>
                      <input value={botId} onChange={(e) => setBotId(e.target.value)} className={INPUT_CLS} />
                    </Field>
                    <Field label={tr('连接密钥')}>
                      <div className="flex items-center gap-2">
                        <input
                          type={showSecret ? 'text' : 'password'}
                          autoComplete="new-password"
                          value={botSecret}
                          onChange={(e) => setBotSecret(e.target.value)}
                          placeholder={data.bot ? tr('留空保留原密钥') : tr('机器人 Secret')}
                          className={INPUT_CLS + ' flex-1'}
                        />
                        <Button
                          size="icon"
                          aria-label={tr('显示或隐藏')}
                          aria-pressed={showSecret}
                          onClick={() => setShowSecret((s) => !s)}
                        >
                          {showSecret
                            ? <EyeOff className="h-4 w-4" aria-hidden="true" />
                            : <Eye className="h-4 w-4" aria-hidden="true" />}
                        </Button>
                      </div>
                    </Field>
                    <div className="flex flex-wrap items-center gap-2 pt-1">
                      <Button type="submit" size="sm" variant="primary">{tr('保存并连接')}</Button>
                      {data.bot && (
                        <Button
                          size="sm"
                          variant="danger"
                          onClick={() => ask({
                            title: tr('断开并清除密钥'),
                            desc: tr('断开企微连接并清除本机密钥？已保存的目标和历史报警会保留。'),
                            label: tr('断开并清除密钥'),
                            danger: true,
                            run: async () => { await api('/api/im/config', { disabled: true }); await refresh() },
                          })}
                        >
                          {tr('断开并清除密钥')}
                        </Button>
                      )}
                    </div>
                  </form>
                </Collapsible>
              </div>
            </SettingsGroup>

            <SettingsGroup
              icon={<Smartphone className="h-4 w-4" />}
              title={tr('个人微信')}
              badge={
                <StatusDot
                  tone={imDotTone(data.personal.status)}
                  label={channelStatusLabel(data.personal.status, 'weixin', Boolean(data.personal.id))}
                />
              }
              actions={
                <>
                  {data.personal.id && data.personal.status === 'ready' && (
                    <Button
                      size="sm"
                      disabled={testingChannel === 'weixin'}
                      title={tr('发送一条测试通知验证消息可达性')}
                      onClick={() => void sendChannelTest('weixin')}
                    >
                      {testingChannel === 'weixin' ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin motion-reduce:animate-none" aria-hidden="true" />
                      ) : (
                        <Send className="h-3.5 w-3.5" aria-hidden="true" />
                      )}
                      <span>{tr('发送测试通知')}</span>
                    </Button>
                  )}
                  <Button
                    size="sm"
                    variant={data.personal.id ? 'secondary' : 'primary'}
                    onClick={() => setQrOpen(true)}
                  >
                    {data.personal.id ? tr('重新扫码') : tr('连接微信')}
                  </Button>
                  {data.personal.id && (
                    <Button
                      size="sm"
                      variant="danger"
                      onClick={() =>
                        ask({
                          title: tr('断开'),
                          desc: tr('断开个人微信并清除本机登录？'),
                          label: tr('断开'),
                          danger: true,
                          run: async () => {
                            await api('/api/im/weixin/disconnect', {})
                            await refresh()
                          },
                        })
                      }
                    >
                      {tr('断开')}
                    </Button>
                  )}
                </>
              }
            >
              {data.personal.id ? (
                renderToggleRows('weixin', data.toggles?.weixin)
              ) : (
                <div className="px-4 py-3.5 text-caption text-content-secondary">
                  {tr('当前渠道尚未配置。')}
                </div>
              )}
              {channelFeedback.weixin && (
                <div className="px-4 py-2.5">
                  {channelFeedback.weixin.ok ? (
                    <StatusDot
                      tone="ok"
                      className="tabular"
                      label={tr('测试已送达 · {0}', fmtTime(channelFeedback.weixin.at, lang))}
                    />
                  ) : (
                    <span role="alert" className="block text-caption text-status-danger-fg">
                      {channelFeedback.weixin.detail}
                    </span>
                  )}
                </div>
              )}
              <div className="bg-rail/50 px-4 py-3 text-caption text-content-secondary">
                {tr('在微信私聊发送“我想换个项目”，回复序号选择话题。需要固定时发送“固定当前项目”。')}
              </div>
            </SettingsGroup>
          </div>

          <SettingsGroup
            icon={<BellRing className="h-4 w-4" />}
            title={tr('报警与绑定')}
            badge={visibleBindings.length > 0 ? <Lozenge tone="neutral" className="tabular">{visibleBindings.length}</Lozenge> : undefined}
            actions={
              data.bot && activeTopics.length > 0 ? (
                <Button size="sm" variant="primary" onClick={openBindDialog}>
                  <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>{tr('新增绑定')}</span>
                </Button>
              ) : undefined
            }
          >
            <SimpleTable
              flush
              label={tr('报警与绑定')}
              empty={tr('暂无绑定目标。')}
              headers={[
                { label: tr('渠道') },
                { label: tr('目标话题') },
                { label: tr('目标') },
                { label: tr('操作'), align: 'right' },
              ]}
              rows={visibleBindings.map((b) => {
                const topicObj = state.topics.find((t) => t.id === b.topic)
                const chReady = b.channel === 'weixin' ? data.personal.status === 'ready' : data.connection === 'ready'
                const fb = testFeedback[b.id]
                const testingRow = testingBindingId === b.id

                return {
                  key: b.id,
                  cells: [
                    <Lozenge tone="neutral">
                      {b.channel === 'weixin' ? tr('个人微信') : tr('企业微信')}
                    </Lozenge>,
                    topicObj ? (
                      <button
                        type="button"
                        onClick={() => navigateProject(topicObj.project, topicObj.id, 'chat')}
                        className="inline-flex items-center [@media(pointer:coarse)]:min-h-[var(--control-touch)] cursor-pointer border-0 bg-transparent p-0 text-left font-medium text-content hover:text-accent"
                      >
                        {bindingLabel(b)}
                      </button>
                    ) : (
                      <span className="font-medium text-content">{bindingLabel(b)}</span>
                    ),
                    <div className="flex flex-col gap-1">
                      <span className="inline-flex flex-wrap items-center gap-1.5">
                        <Lozenge tone="info">
                          {b.channel === 'weixin'
                            ? tr('个人微信私聊')
                            : b.group
                              ? tr('群聊')
                              : tr('私聊')}
                        </Lozenge>
                        {b.chat &&
                          (looksOpaqueId(b.chat) ? (
                            <IdChip id={b.chat} />
                          ) : (
                            <code translate="no" className="font-code text-caption">{b.chat}</code>
                          ))}
                        {b.actor && b.actor !== b.chat &&
                          (looksOpaqueId(b.actor) ? (
                            <IdChip id={b.actor} />
                          ) : (
                            <code translate="no" className="font-code text-caption">{b.actor}</code>
                          ))}
                      </span>
                      {fb && (
                        fb.ok ? (
                          <StatusDot tone="ok" className="tabular" label={tr('测试已送达 · {0}', fmtTime(fb.at, lang))} />
                        ) : (
                          <span role="alert" className="block text-caption text-status-danger-fg">
                            {fb.detail}
                          </span>
                        )
                      )}
                    </div>,
                    <div className="flex items-center justify-end gap-1.5">
                      <Button
                        size="sm"
                        disabled={!chReady || testingRow}
                        title={
                          !chReady
                            ? tr('渠道未连接，无法发送测试通知')
                            : tr('发送一条测试通知验证消息可达性')
                        }
                        onClick={() => void sendTestNotify(b)}
                      >
                        {testingRow ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin motion-reduce:animate-none" aria-hidden="true" />
                        ) : (
                          <Send className="h-3.5 w-3.5" aria-hidden="true" />
                        )}
                        <span>{tr('发送测试通知')}</span>
                      </Button>
                      <Button
                        size="sm"
                        variant="danger"
                        onClick={() =>
                          ask({
                            title: tr('解除绑定'),
                            desc: tr('解除绑定会撤销关联的来源及其签名密钥。原报警的反馈将无法再投递。确认解除？'),
                            label: tr('解除绑定'),
                            danger: true,
                            run: async () => {
                              await api('/api/im/unbind', { id: b.id })
                              await refresh()
                            },
                          })
                        }
                      >
                        {tr('解除绑定')}
                      </Button>
                    </div>,
                  ],
                }
              })}
            />
          </SettingsGroup>
        </>
      ) : null}

      <Dialog
        open={bindOpen}
        onOpenChange={setBindOpen}
        title={tr('新增绑定')}
        error={bindErr}
        footer={
          <>
            <Button disabled={bindBusy} onClick={() => setBindOpen(false)}>{tr('取消')}</Button>
            <Button
              variant="primary"
              disabled={bindBusy || !(bind.topic || activeTopics[0]?.id)}
              onClick={() => void submitBind()}
            >
              {tr('绑定目标')}
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-3.5">
          <div className="flex flex-col gap-1">
            <span className="text-caption font-medium text-content-secondary">
              {tr('接收企微反馈的话题')}
            </span>
            <Select
              ariaLabel={tr('接收企微反馈的话题')}
              value={bind.topic || activeTopics[0]?.id || ''}
              onValueChange={(topic) => setBind((p) => ({ ...p, topic }))}
              options={topicOptions}
              searchable
            />
          </div>

          <div className="flex flex-col gap-1">
            <span className="text-caption font-medium text-content-secondary">{tr('聊天类型')}</span>
            <SegmentedControl<'single' | 'group'>
              fullWidth
              ariaLabel={tr('聊天类型')}
              value={bind.kind}
              onValueChange={(kind) => setBind((p) => ({ ...p, kind }))}
              options={[
                { value: 'single', label: tr('私聊') },
                { value: 'group', label: tr('群聊') },
              ]}
            />
          </div>

          <Field
            label={tr('允许反馈的成员 ID')}
            hint={trLabel(
              'WeCom member UserID from Admin Contacts (leave blank for unrestricted)',
              '企业微信管理后台「通讯录 → 成员详情 → 账号」中的 UserID，留空则不限制成员',
            )}
          >
            <input
              value={bind.actor}
              placeholder={trLabel('Example: zhangsan (WeCom UserID)', '例如 zhangsan（企业微信成员 UserID）')}
              onChange={(e) => setBind((p) => ({ ...p, actor: e.target.value }))}
              className={INPUT_CLS}
            />
          </Field>

          {bind.kind === 'group' && (
            <Field
              label={tr('群 ID')}
              hint={trLabel(
                'Add the bot to the group and send a message to view the group chatid in delivery logs',
                '将机器人拉入群聊后在群内发一条消息，即可从投递记录查看该群的 chatid',
              )}
            >
              <input
                value={bind.chat}
                placeholder={trLabel('Example: wrOgQhMAA… (WeCom group chatid)', '例如 wrOgQhMAA…（企业微信群 chatid）')}
                onChange={(e) => setBind((p) => ({ ...p, chat: e.target.value }))}
                className={INPUT_CLS}
              />
            </Field>
          )}
        </div>
      </Dialog>

      <WeixinQrDialog open={qrOpen} onClose={() => setQrOpen(false)} onConnected={() => void refresh()} />
      {confirmDialog}
    </div>
  )
}
