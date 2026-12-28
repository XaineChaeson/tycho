import { useQuery, useQueryClient } from '@tanstack/react-query'
import { RefreshCw } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { api } from '../../lib/api.ts'
import { useLocale } from '../../lib/i18n-react.ts'
import { navigateSettings } from '../../lib/router.ts'
import { useStateSnapshot } from '../../lib/store.ts'
import { Button, Dialog, ErrorState, IdChip, LoadingState, Lozenge, PageHeader, SettingRow, SettingsGroup, Switch, Tabs, toast, type StatusTone } from '../ui/index.ts'
import { Field, INPUT_CLS, SELECT_CLS, SimpleTable, looksOpaqueId, useConfirm } from './shared.tsx'

type Toggles = { chat: boolean; notify: boolean; approveLogin: boolean }
type Binding = { id: string; bot: string; group: boolean; actor: string; chat: string; topic: string; project: string; channel?: string }
type ImStatus = { bot?: string; connection: string; personal: { id?: string; status: string }; toggles?: { wecom?: Toggles; weixin?: Toggles }; bindings: Binding[] }
type DndCfg = { enabled: boolean; start: string; end: string; utcOffsetMinutes?: number; tz?: string; digestWindowMs?: number; allowUrgent?: boolean }
type DndReply = { config: DndCfg; quiet: boolean; pending: { key: string; items: { id: string }[] }[] }

const fmtZone = (c: DndCfg) => c.tz || (!(c.utcOffsetMinutes ?? 0) ? 'UTC' : `UTC${c.utcOffsetMinutes! > 0 ? '+' : '-'}${Math.floor(Math.abs(c.utcOffsetMinutes!) / 60)}${Math.abs(c.utcOffsetMinutes!) % 60 ? `:${String(Math.abs(c.utcOffsetMinutes!) % 60).padStart(2, '0')}` : ''}`)
const imTone = (s: string): StatusTone => ['ready', 'sent', 'completed', 'delivered'].includes(s) ? 'success' : ['connecting', 'pending', 'retry'].includes(s) ? 'info' : ['displaced', 'awaiting', 'expired'].includes(s) ? 'warning' : ['failed', 'rejected', 'storage'].includes(s) ? 'danger' : 'neutral'

export function NotificationsTab() {
  const { tr } = useLocale()
  const qc = useQueryClient()
  const { data, isLoading, error, refetch } = useQuery({ queryKey: ['im-dnd'], queryFn: () => api<DndReply>('/api/im/dnd') })
  const [f, setF] = useState({ enabled: false, allowUrgent: true, start: '22:00', end: '08:00', tz: 'UTC', digestMin: '0' }), [busy, setBusy] = useState(false)
  useEffect(() => { if (!data?.config) return; const c = data.config; setF({ enabled: Boolean(c.enabled), allowUrgent: c.allowUrgent !== false, start: c.start || '22:00', end: c.end || '08:00', tz: fmtZone(c), digestMin: String(Math.round((c.digestWindowMs ?? 0) / 60000)) }) }, [data])
  if (isLoading) return <LoadingState />
  if (error) return <ErrorState message={(error as Error).message} onRetry={() => void refetch()} />
  if (!data) return null
  const run = async (payload: object, msg: (r: any) => string) => { setBusy(true); try { const r = await api('/api/im/dnd', payload); toast({ title: msg(r), tone: 'success' }); await qc.invalidateQueries({ queryKey: ['im-dnd'] }) } catch (e) { toast(e as Error) } finally { setBusy(false) } }
  return (
    <SettingsGroup title={tr('免打扰与摘要')} actions={<><Lozenge tone={data.quiet ? 'warning' : data.config.enabled ? 'success' : 'neutral'}>{data.quiet ? tr('当前免打扰中') : data.config.enabled ? tr('已启用') : tr('未启用')}</Lozenge>{data.pending.length > 0 && <Button size="sm" disabled={busy} onClick={() => void run({ action: 'flush', force: true }, (r) => tr('已发送 {0} 组摘要', r?.flushed ?? 0))}>{tr('立即发送摘要')} ({data.pending.length})</Button>}</>}>
      <SettingRow label={tr('启用免打扰时段')}><Switch ariaLabel={tr('启用免打扰时段')} checked={f.enabled} onCheckedChange={(enabled) => setF((p) => ({ ...p, enabled }))} /></SettingRow>
      <SettingRow label={tr('允许紧急报警突破免打扰')}><Switch ariaLabel={tr('允许紧急报警突破免打扰')} checked={f.allowUrgent} onCheckedChange={(allowUrgent) => setF((p) => ({ ...p, allowUrgent }))} /></SettingRow>
      <div className="grid grid-cols-1 gap-3 p-4 sm:grid-cols-2">
        <Field label={tr('开始时间')}><input type="time" value={f.start} onChange={(e) => setF((p) => ({ ...p, start: e.target.value }))} className={INPUT_CLS} /></Field>
        <Field label={tr('结束时间')}><input type="time" value={f.end} onChange={(e) => setF((p) => ({ ...p, end: e.target.value }))} className={INPUT_CLS} /></Field>
        <Field label={tr('时区或 UTC 偏移')}><input value={f.tz} onChange={(e) => setF((p) => ({ ...p, tz: e.target.value }))} placeholder="Asia/Shanghai / UTC+8" className={INPUT_CLS} /></Field>
        <Field label={tr('摘要聚合窗口（分钟）')}><input type="number" min={0} max={1440} value={f.digestMin} onChange={(e) => setF((p) => ({ ...p, digestMin: e.target.value }))} className={INPUT_CLS} /></Field>
      </div>
      <div className="flex justify-end px-4 py-3"><Button variant="primary" size="sm" disabled={busy} onClick={() => void run({ enabled: f.enabled, start: f.start, end: f.end, tz: f.tz.trim() || 'UTC', allowUrgent: f.allowUrgent, digestWindowMs: Math.max(0, Math.min(1440, Math.round(Number(f.digestMin || 0)))) * 60000 }, () => tr('已保存免打扰设置'))}>{tr('保存免打扰设置')}</Button></div>
    </SettingsGroup>
  )
}

function WeixinQrDialog({ open, onClose, onConnected }: { open: boolean; onClose: () => void; onConnected: () => void }) {
  const { tr } = useLocale()
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const [text, setText] = useState(''), [needPin, setNeedPin] = useState(false), [pin, setPin] = useState(''), [hideCanvas, setHideCanvas] = useState(false)
  const stRef = useRef({ timer: 0, inFlight: false, pendingPin: undefined as string | undefined, connected: false, alive: false, poll: (_v?: string) => {} })
  useEffect(() => {
    if (!open) return
    const st = { timer: 0, inFlight: false, pendingPin: undefined as string | undefined, connected: false, alive: true, poll: (_v?: string) => {} }
    stRef.current = st; setText(tr('请使用手机微信扫码并确认登录。')); setNeedPin(false); setPin(''); setHideCanvas(false)
    const poll = async (val?: string) => {
      if (!st.alive || st.inFlight) return
      clearTimeout(st.timer); st.timer = 0; st.inFlight = true; if (val) setNeedPin(false)
      try {
        const { state } = await api<{ state: string }>('/api/im/weixin/poll', val ? { pin: val } : {})
        st.inFlight = false; if (!st.alive) return
        if (state === 'connected') { st.connected = true; onConnected(); onClose(); return }
        if (state === 'expired') { setText(tr('登录已过期，请重新扫码')); setHideCanvas(true); return }
        if (state === 'pin') { setText(tr('请输入手机显示的验证码。')); setNeedPin(true); if (st.pendingPin) { const n = st.pendingPin; st.pendingPin = undefined; void poll(n) } return }
        if (state === 'scanned') setText(tr('已扫码，请在手机端确认。'))
        if (st.pendingPin) { const n = st.pendingPin; st.pendingPin = undefined; void poll(n); return }
        st.timer = window.setTimeout(() => void poll(), 1000)
      } catch (err) {
        st.inFlight = false; if (!st.alive) return
        const msg = (err as Error).message
        if (msg.includes('等待扫码') || msg.includes('409')) { st.timer = window.setTimeout(() => void poll(), 1000); return }
        setText(msg); setHideCanvas(true)
      }
    }
    st.poll = (v?: string) => void poll(v)
    api<{ qr: string }>('/api/im/weixin/start', {}).then(async ({ qr }) => { if (!st.alive) return; const qrcode = (await import('qrcode')).default; if (canvasRef.current && st.alive) await qrcode.toCanvas(canvasRef.current, qr, { width: 220 }); void poll() }, (e) => { if (st.alive) { setText((e as Error).message); setHideCanvas(true) } })
    return () => { st.alive = false; clearTimeout(st.timer); if (!st.connected) void api('/api/im/weixin/cancel', {}).catch(() => {}) }
  }, [open])
  const submitPin = () => { const code = pin.trim(); if (!code) return; setPin(''); const st = stRef.current; clearTimeout(st.timer); st.timer = 0; if (st.inFlight) { st.pendingPin = code; return } st.poll(code) }
  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o) onClose() }} title={tr('连接个人微信')} size="sm" footer={<Button onClick={onClose}>{tr('关闭')}</Button>}>
      <div className="flex flex-col items-center gap-3">
        {!hideCanvas && <canvas ref={canvasRef} className="rounded-card border border-border-subtle bg-canvas p-2" />}
        <p className="m-0 text-center text-ui text-content-secondary">{text}</p>
        {needPin && <form onSubmit={(e) => { e.preventDefault(); submitPin() }} className="flex w-full items-center gap-2"><input value={pin} onChange={(e) => setPin(e.target.value)} inputMode="numeric" autoComplete="one-time-code" aria-label={tr('手机显示的数字')} placeholder={tr('手机显示的数字')} className={INPUT_CLS} /><Button type="submit" variant="primary" size="sm">{tr('验证')}</Button></form>}
      </div>
    </Dialog>
  )
}

export function ChannelsPage({ tab }: { tab: 'channels' | 'notifications' }) {
  const { tr } = useLocale()
  const state = useStateSnapshot()
  const qc = useQueryClient()
  const { ask, dialog: confirmDialog } = useConfirm()
  const { data, isLoading, error, refetch } = useQuery({ queryKey: ['im-status'], queryFn: () => api<ImStatus>('/api/im/status'), enabled: tab === 'channels' })
  const [botId, setBotId] = useState(''), [botSecret, setBotSecret] = useState(''), [qrOpen, setQrOpen] = useState(false)
  const [bind, setBind] = useState({ topic: '', kind: 'single' as 'single' | 'group', actor: '', chat: '' })
  useEffect(() => { if (data?.bot !== undefined) setBotId(data.bot || '') }, [data?.bot])

  const activeTopics = state.topics.filter((t) => !t.archived)
  const topicName = (id: string) => { const t = state.topics.find((x) => x.id === id); return `${state.projects.find((p) => p.id === t?.project)?.name ?? tr('已归档项目')} · ${t?.name ?? tr('已关闭话题')}` }
  const refresh = () => qc.invalidateQueries({ queryKey: ['im-status'] })
  const toggle = async (channel: 'wecom' | 'weixin', key: keyof Toggles, val: boolean) => { try { await api('/api/im/toggles', { channel, [key]: val }); toast({ title: tr('已更新渠道开关'), tone: 'success' }); await refresh() } catch (e) { toast(e as Error) } }
  const switches = (ch: 'wecom' | 'weixin', cur?: Toggles) => (
    <div className="flex flex-col divide-y divide-border-subtle">{(['chat', 'notify', 'approveLogin'] as const).map((k) => { const lbl = k === 'chat' ? tr('允许对话') : k === 'notify' ? tr('允许通知') : tr('允许审批登录'); return <div key={k} className="flex items-center justify-between py-2"><span className="text-ui text-content">{lbl}</span><Switch ariaLabel={lbl} checked={cur?.[k] !== false} onCheckedChange={(v) => void toggle(ch, k, v)} /></div> })}</div>
  )
  const visibleBindings = (data?.bindings ?? []).filter((b) => b.bot === (b.channel === 'weixin' ? data?.personal.id : data?.bot))

  return (
    <div className="flex flex-col gap-5">
      <PageHeader title={tr('消息渠道')} actions={tab === 'channels' && <Button size="sm" onClick={() => void refetch()}><RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />{tr('刷新')}</Button>} />
      <Tabs value={tab} onValueChange={(v) => navigateSettings(v === 'notifications' ? 'channels/notifications' : 'channels')} items={[{ value: 'channels', label: tr('消息渠道') }, { value: 'notifications', label: tr('免打扰与通知') }]} />
      {tab === 'notifications' ? <NotificationsTab /> : isLoading ? <LoadingState /> : error ? <ErrorState message={(error as Error).message} onRetry={() => void refetch()} /> : data && <>
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
          <section className="flex flex-col gap-3 rounded-card border border-border bg-card p-4">
            <div className="flex flex-wrap items-center justify-between gap-2"><h2 className="m-0 text-subtitle font-semibold text-content">{tr('企业微信机器人设置')}</h2><div className="flex items-center gap-1.5"><Lozenge tone={imTone(data.connection)}>{data.connection === 'ready' ? tr('企微已连接') : data.connection}</Lozenge>{data.bot && <Button size="sm" onClick={() => void api('/api/im/reconnect', {}).then(refresh, toast)}>{tr('重新连接')}</Button>}</div></div>
            {data.bot ? switches('wecom', data.toggles?.wecom) : <p className="m-0 text-caption text-content-secondary">{tr('当前渠道尚未配置。')}</p>}
            <details open={!data.bot} className="pt-1">
              <summary className="cursor-pointer text-caption font-medium text-content-secondary">{tr('凭据配置')}</summary>
              <form onSubmit={async (e) => { e.preventDefault(); try { await api('/api/im/config', { id: botId, secret: botSecret }); setBotSecret(''); await refresh() } catch (err) { toast(err as Error) } }} className="mt-3 flex flex-col gap-2.5">
                <Field label={tr('机器人 ID')}><input value={botId} onChange={(e) => setBotId(e.target.value)} className={INPUT_CLS} /></Field>
                <Field label={tr('连接密钥')}><input type="password" autoComplete="new-password" value={botSecret} onChange={(e) => setBotSecret(e.target.value)} placeholder={data.bot ? tr('留空保留原密钥') : tr('机器人 Secret')} className={INPUT_CLS} /></Field>
                <div className="flex flex-wrap items-center gap-2"><Button type="submit" size="sm" variant="primary">{tr('保存并连接')}</Button>{data.bot && <Button size="sm" variant="danger" onClick={() => ask({ title: tr('断开并清除密钥'), desc: tr('断开企微连接并清除本机密钥？已保存的目标和历史报警会保留。'), label: tr('断开并清除密钥'), danger: true, run: async () => { await api('/api/im/config', { disabled: true }); await refresh() } })}>{tr('断开并清除密钥')}</Button>}</div>
              </form>
            </details>
          </section>
          <section className="flex flex-col gap-3 rounded-card border border-border bg-card p-4">
            <div className="flex flex-wrap items-center justify-between gap-2"><h2 className="m-0 text-subtitle font-semibold text-content">{tr('个人微信')}</h2><div className="flex items-center gap-1.5"><Lozenge tone={imTone(data.personal.status)}>{data.personal.status === 'ready' ? tr('已连接') : data.personal.status}</Lozenge><Button size="sm" variant={data.personal.id ? 'secondary' : 'primary'} onClick={() => setQrOpen(true)}>{data.personal.id ? tr('重新扫码') : tr('连接微信')}</Button>{data.personal.id && <Button size="sm" variant="danger" onClick={() => ask({ title: tr('断开'), desc: tr('断开个人微信并清除本机登录？'), label: tr('断开'), danger: true, run: async () => { await api('/api/im/weixin/disconnect', {}); await refresh() } })}>{tr('断开')}</Button>}</div></div>
            {data.personal.id ? switches('weixin', data.toggles?.weixin) : <p className="m-0 text-caption text-content-secondary">{tr('当前渠道尚未配置。')}</p>}
            <p className="m-0 text-caption text-content-secondary">{tr('在微信私聊发送“我想换个项目”，回复序号选择话题。需要固定时发送“固定当前项目”。')}</p>
          </section>
        </div>
        <SettingsGroup title={tr('报警与绑定')}>
          {data.bot && activeTopics.length > 0 && (
            <form onSubmit={async (e) => { e.preventDefault(); const tId = bind.topic || activeTopics[0]!.id; try { await api('/api/im/bind', { topic: tId, project: state.topics.find((t) => t.id === tId)?.project, group: bind.kind === 'group', actor: bind.actor, chat: bind.chat }); setBind((p) => ({ ...p, actor: '', chat: '' })); await refresh() } catch (err) { toast(err as Error) } }} className="grid grid-cols-1 gap-2.5 p-4 sm:grid-cols-4">
              <Field label={tr('接收企微反馈的话题')} className="sm:col-span-2"><select value={bind.topic || activeTopics[0]?.id || ''} onChange={(e) => setBind((p) => ({ ...p, topic: e.target.value }))} className={SELECT_CLS}>{activeTopics.map((t) => <option key={t.id} value={t.id}>{topicName(t.id)}</option>)}</select></Field>
              <Field label={tr('类型')}><select value={bind.kind} onChange={(e) => setBind((p) => ({ ...p, kind: e.target.value as 'single' | 'group' }))} className={SELECT_CLS}><option value="single">{tr('私聊')}</option><option value="group">{tr('群聊')}</option></select></Field>
              <Field label={tr('允许反馈的成员 ID')}><input value={bind.actor} onChange={(e) => setBind((p) => ({ ...p, actor: e.target.value }))} className={INPUT_CLS} /></Field>
              {bind.kind === 'group' && <Field label={tr('群 ID')} className="sm:col-span-3"><input value={bind.chat} onChange={(e) => setBind((p) => ({ ...p, chat: e.target.value }))} className={INPUT_CLS} /></Field>}
              <div className="flex items-end"><Button type="submit" size="sm" variant="primary">{tr('绑定目标')}</Button></div>
            </form>
          )}
          <SimpleTable flush label={tr('报警与绑定')} empty={tr('暂无绑定目标。')} headers={[{ label: tr('渠道') }, { label: tr('目标话题') }, { label: tr('目标') }, { label: tr('操作'), align: 'right' }]} rows={visibleBindings.map((b) => ({
            key: b.id,
            cells: [
              <Lozenge tone="neutral">{b.channel === 'weixin' ? tr('个人微信') : tr('企业微信')}</Lozenge>,
              <span className="font-medium text-content">{topicName(b.topic)}</span>,
              <span className="inline-flex flex-wrap items-center gap-1.5"><Lozenge tone="info">{b.channel === 'weixin' ? tr('个人微信私聊') : b.group ? tr('群聊') : tr('私聊')}</Lozenge>{b.chat && (looksOpaqueId(b.chat) ? <IdChip id={b.chat} /> : <code className="font-code text-caption">{b.chat}</code>)}{b.actor && (looksOpaqueId(b.actor) ? <IdChip id={b.actor} /> : <code className="font-code text-caption">{b.actor}</code>)}</span>,
              <Button size="sm" variant="danger" onClick={() => ask({ title: tr('解除绑定'), desc: tr('解除绑定会撤销关联的来源及其签名密钥。原报警的反馈将无法再投递。确认解除？'), label: tr('解除绑定'), danger: true, run: async () => { await api('/api/im/unbind', { id: b.id }); await refresh() } })}>{tr('解除绑定')}</Button>,
            ],
          }))} />
        </SettingsGroup>
      </>}
      <WeixinQrDialog open={qrOpen} onClose={() => setQrOpen(false)} onConnected={() => void refresh()} />
      {confirmDialog}
    </div>
  )
}
