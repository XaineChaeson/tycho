import { Copy, KeyRound, Plus, RefreshCw } from 'lucide'
import type { Context } from '../../contracts/api.ts'
import { fmtDate, tr } from '../i18n.ts'
import {
  button, confirmModal, dataTable, el, errorState, field, idChip, input, loadingState,
  lozenge, modal, modalActions, pageHeader, select, settingsGroup, toggleSwitch, type StatusTone,
} from '../ui.ts'

type Binding = { id: string; bot: string; group: boolean; actor: string; chat: string; topic: string; project: string; channel?: string }
type Source = { id: string; name: string; binding?: string; kind: string; topic: string; mode: string; retiresAt?: number; queue?: string }
type ChannelToggles = { chat: boolean; notify: boolean; approveLogin: boolean }
type Status = {
  bot?: string; connection: string; personal: { id?: string; status: string }
  toggles?: { wecom?: ChannelToggles; weixin?: ChannelToggles }
  bindings: Binding[]; sources: Source[]
  events: { id: string; source: string; at: number; topic: string; state: string }[]
  outgoing: { id: string; at: number; binding: string; state: string }[]
}
type DndConfig = { enabled: boolean; start: string; end: string; utcOffsetMinutes?: number; tz?: string; digestWindowMs?: number; allowUrgent?: boolean }
type DndReply = { config: DndConfig; quiet: boolean; pending: { key: string; items: { id: string }[] }[] }
type ExternalQueueItem = { id: string; source?: string; project?: string; topic?: string; queue?: string; event?: string; state: string; at: number; updatedAt?: number }

function formatDndZone(cfg: DndConfig): string {
  if (cfg.tz) return cfg.tz
  const mins = cfg.utcOffsetMinutes ?? 0
  if (mins === 0) return 'UTC'
  const sign = mins > 0 ? '+' : '-', abs = Math.abs(mins), h = Math.floor(abs / 60), m = abs % 60
  return `UTC${sign}${h}${m ? ':' + String(m).padStart(2, '0') : ''}`
}
function stateLabel(key: string) {
  const map: Record<string, string> = {
    ready: tr('等待发送'), sent: tr('已发送'), rejected: tr('未被接收'), withdrawn: tr('目标已撤销'), unconfirmed: tr('发送未确认'),
    offline: tr('未连接'), connecting: tr('连接中'), displaced: tr('机器人已在其他设备连接'),
    awaiting: tr('已连接，请先向机器人发送一条私聊消息'), expired: tr('登录已过期，请重新扫码'),
    storage: tr('状态文件无法读写，收发已暂停'), retry: tr('稍后自动重连'),
    recorded: tr('已记录'), pending: tr('等待接收'), completed: tr('已完成'), delivered: tr('已投递'),
    failed: tr('执行失败'), cancelled: tr('已取消'), start: tr('运行中'), ack: tr('已接收'), queued: tr('已入队'), claimed: tr('处理中'),
  }
  return map[key] ?? key
}
function statusTone(state: string): StatusTone {
  if (['ready', 'sent', 'completed', 'delivered', 'recorded', 'ack'].includes(state)) return 'success'
  if (['connecting', 'start', 'pending', 'retry', 'queued', 'claimed'].includes(state)) return 'info'
  if (['displaced', 'awaiting', 'unconfirmed', 'expired'].includes(state)) return 'warning'
  return ['failed', 'rejected', 'storage', 'withdrawn'].includes(state) ? 'danger' : 'neutral'
}
const looksOpaqueId = (v?: string) => Boolean(v && v.length >= 16 && /^[A-Za-z0-9_-]+$/.test(v))

export function mount(root: HTMLElement, _view: string, ctx: Context) {
  const page = el('section', 'stack module-page module-wide')
  const endpoint = (p: string) => '/api/im/' + p
  root.replaceChildren(page)
  let active = true, loaded = false, rev = 0, qrDialog: HTMLDialogElement | undefined, botOpen: boolean | undefined
  let opsTab: 'bindings' | 'sources' | 'queue' | undefined
  const header = () => pageHeader(tr('外部连接'), { actions: [button(tr('刷新'), () => void refresh(true), RefreshCw, 'btn')] })
  page.replaceChildren(header(), loadingState())

  const act = (name: string, fn: () => Promise<unknown> | unknown, cls = 'btn') => {
    const b = button(name, async () => {
      b.disabled = true
      try { await fn() } catch (e) { ctx.notice(e instanceof Error ? e.message : String(e)) } finally { b.disabled = false }
    }, undefined, cls)
    return b
  }
  const topicName = (id?: string) => {
    if (!id) return '—'
    const t = ctx.state.topics.find((v) => v.id === id)
    return (ctx.state.projects.find((p) => p.id === t?.project)?.name ?? tr('已归档项目')) + ' · ' + (t?.name ?? tr('已关闭话题'))
  }
  const row = (...children: (HTMLElement | false | null | undefined)[]) => el('div', 'row wrap', ...children)

  function showSecretDialog(title: string, path: string, secret: string, extraNote?: string) {
    const url = input(new URL(path, location.origin).href), token = input(secret)
    url.readOnly = token.readOnly = true
    const copyVal = (val: string, label: string) => button(label, async () => {
      try { await navigator.clipboard.writeText(val); ctx.notice(tr('已复制')) } catch { ctx.notice(tr('未能复制，请选中文字后复制。')) }
    }, Copy, 'btn')
    const d = modal(title, field(tr('回调地址'), url), field(tr('签名密钥'), token),
      extraNote ? el('p', 'module-callout info', extraNote) : null,
      el('p', 'muted', tr('密钥仅显示这一次。请妥善保存，部署于代理后请使用实际公网地址。')),
      modalActions(button(tr('关闭'), () => d.close(), undefined, 'btn primary'), undefined, row(copyVal(url.value, tr('复制')), copyVal(token.value, tr('复制密钥')))))
    d.addEventListener('close', () => { token.value = '' })
  }

  async function connect() {
    const { qr } = await ctx.api(endpoint('weixin/start'), {})
    if (!active) return
    const canvas = el('canvas')
    await (await import('qrcode')).default.toCanvas(canvas, qr, { width: 240 })
    const state = el('p', 'muted', tr('请使用手机微信扫码并确认登录。')), pin = input('', tr('手机显示的数字'))
    pin.setAttribute('aria-label', tr('手机显示的数字'))
    pin.autocomplete = 'one-time-code'; pin.inputMode = 'numeric'
    let connected = false, pollTimer = 0, pollInFlight = false, pendingPin: string | undefined
    const submitPin = () => {
      const code = pin.value.trim()
      if (!code) return
      clearTimeout(pollTimer); pollTimer = 0; pin.value = ''
      if (pollInFlight) { pendingPin = code; return }
      void poll(code)
    }
    const pinForm = el('form', 'row wrap', pin, button(tr('验证'), submitPin, undefined, 'btn primary'))
    pinForm.hidden = true
    pinForm.onsubmit = (e) => { e.preventDefault(); submitPin() }
    const dialog = (qrDialog = modal(tr('连接个人微信'), canvas, state, pinForm))
    dialog.addEventListener('close', () => {
      clearTimeout(pollTimer); pollTimer = 0; pendingPin = undefined
      if (!connected) void ctx.api(endpoint('weixin/cancel'), {}).catch(() => {})
    })
    async function poll(value?: string) {
      if (!dialog.open || !active || pollInFlight) return
      clearTimeout(pollTimer); pollTimer = 0; pollInFlight = true
      if (value) pinForm.hidden = true
      try {
        const { state: status } = await ctx.api(endpoint('weixin/poll'), value ? { pin: value } : {})
        pollInFlight = false
        if (!dialog.open || !active) return
        if (status === 'connected') { connected = true; dialog.close(); await refresh(); return }
        if (status === 'expired') { state.textContent = stateLabel('expired'); canvas.hidden = true; return }
        if (status === 'pin') {
          state.textContent = tr('请输入手机显示的验证码。'); pinForm.hidden = false; pin.focus()
          if (pendingPin) { const next = pendingPin; pendingPin = undefined; void poll(next) }
          return
        }
        if (status === 'scanned') state.textContent = tr('已扫码，请在手机端确认。')
        if (pendingPin) { const next = pendingPin; pendingPin = undefined; void poll(next); return }
        pollTimer = window.setTimeout(() => void poll(), 1000)
      } catch (e) {
        pollInFlight = false
        if (!dialog.open || !active) return
        const msg = e instanceof Error ? e.message : String(e)
        if (msg.includes('等待扫码') || msg.includes('409')) { pollTimer = window.setTimeout(() => void poll(), 1000); return }
        state.textContent = msg; canvas.hidden = true
      }
    }
    void poll()
  }

  async function refresh(showLoading = false) {
    const seq = ++rev
    if (showLoading && !loaded) page.replaceChildren(header(), loadingState())
    let data: Status, dnd: DndReply | null, extQueue: ExternalQueueItem[]
    try {
      const [statusRes, dndRes, queueRes] = await Promise.all([
        ctx.api<Status>(endpoint('status')),
        ctx.api<DndReply>(endpoint('dnd')).catch(() => null),
        ctx.api<{ items?: ExternalQueueItem[] }>(endpoint('external-queue?limit=30')).catch(() => ({ items: [] as ExternalQueueItem[] })),
      ])
      data = statusRes; dnd = dndRes; extQueue = Array.isArray(queueRes?.items) ? queueRes.items : []
    } catch (e) {
      if (!active || seq !== rev) return
      if (!loaded) page.replaceChildren(header(), errorState(e, () => void refresh(true)))
      else ctx.notice(e instanceof Error ? e.message : String(e))
      return
    }
    if (!active || seq !== rev) return
    loaded = true
    const post = async (action: string, b: object) => { await ctx.api(endpoint(action), b); await refresh() }

    const renderToggleGroup = (channel: 'wecom' | 'weixin', current?: ChannelToggles) => {
      const cfg: ChannelToggles = { chat: current?.chat !== false, notify: current?.notify !== false, approveLogin: current?.approveLogin !== false }
      const mk = (key: keyof ChannelToggles, label: string) =>
        toggleSwitch(label, cfg[key], async (checked) => {
          await ctx.api(endpoint('toggles'), { channel, [key]: checked })
          ctx.notice(tr('已更新渠道开关'))
        })
      const grp = settingsGroup(mk('chat', tr('允许对话')), mk('notify', tr('允许通知')), mk('approveLogin', tr('允许审批登录')))
      grp.classList.add('flat')
      return grp
    }

    // 1. Top 2-Column Channel Cards (WeCom | Personal WeChat)
    const id = input(data.bot, tr('机器人 ID')), secret = input('', data.bot ? tr('留空保留原密钥') : tr('机器人 Secret'))
    secret.type = 'password'; secret.autocomplete = 'new-password'
    const saveBot = el('button', 'btn primary', tr('保存并连接')); saveBot.type = 'submit'
    const botForm = el('form', 'stack',
      el('div', 'form-grid-2', field(tr('机器人 ID'), id), field(tr('连接密钥'), secret)),
      row(saveBot, data.bot ? button(tr('断开并清除密钥'), () => confirmModal(tr('断开并清除密钥'), tr('断开企微连接并清除本机密钥？已保存的目标和历史报警会保留。'), tr('断开并清除密钥'), () => post('config', { disabled: true }), { danger: true }), undefined, 'btn danger') : null))
    botForm.onsubmit = async (e) => { e.preventDefault(); try { await post('config', { id: id.value, secret: secret.value }) } catch (err) { ctx.notice(err instanceof Error ? err.message : String(err)) } }
    const botDetails = el('details', 'stack', el('summary', '', tr('凭据配置')), botForm)
    botDetails.open = botOpen ?? (!data.bot && !data.personal.id)
    botDetails.ontoggle = () => { botOpen = botDetails.open }
    const wecomCard = el('section', 'module-card',
      row(el('h2', 'grow', tr('企业微信机器人设置')), lozenge(data.connection === 'ready' ? tr('企微已连接') : stateLabel(data.connection), statusTone(data.connection)), data.bot ? act(tr('重新连接'), () => post('reconnect', {})) : null),
      data.bot ? renderToggleGroup('wecom', data.toggles?.wecom) : el('small', 'muted', tr('当前渠道尚未配置。')),
      botDetails)

    const wx = data.personal
    const wxCard = el('section', 'module-card',
      row(el('h2', 'grow', tr('个人微信')), lozenge(wx.status === 'ready' ? tr('已连接') : stateLabel(wx.status), statusTone(wx.status)),
        act(wx.id ? tr('重新扫码') : tr('连接微信'), connect, wx.id ? 'btn' : 'btn primary'),
        wx.id ? button(tr('断开'), () => confirmModal(tr('断开'), tr('断开个人微信并清除本机登录？'), tr('断开'), () => post('weixin/disconnect', {}), { danger: true }), undefined, 'btn danger') : null),
      wx.id ? renderToggleGroup('weixin', data.toggles?.weixin) : el('small', 'muted', tr('当前渠道尚未配置。')),
      el('small', 'muted', tr('在微信私聊发送“我想换个项目”，回复序号选择话题。需要固定时发送“固定当前项目”。')))

    const channelsGrid = el('div', 'channels-grid', wecomCard, wxCard)

    // 2. Middle Compact DND & Digest Card
    const dndCard = dnd ? (() => {
      const cfg = dnd.config
      let dndEnabled = Boolean(cfg.enabled), dndUrgent = cfg.allowUrgent !== false
      const start = input(cfg.start || '22:00'); start.type = 'time'
      const end = input(cfg.end || '08:00'); end.type = 'time'
      const tz = input(formatDndZone(cfg), 'Asia/Shanghai / UTC+8')
      const digestMin = input(String(Math.round((cfg.digestWindowMs ?? 0) / 60000))); digestMin.type = 'number'; digestMin.min = '0'; digestMin.max = '1440'
      const pill = lozenge(dnd.quiet ? tr('当前免打扰中') : cfg.enabled ? tr('已启用') : tr('未启用'), dnd.quiet ? 'warning' : cfg.enabled ? 'success' : 'neutral')
      const saveBtn = act(tr('保存免打扰设置'), async () => {
        const mins = Math.max(0, Math.min(1440, Math.round(Number(digestMin.value || 0))))
        await ctx.api(endpoint('dnd'), { enabled: dndEnabled, start: start.value, end: end.value, tz: tz.value.trim() || 'UTC', allowUrgent: dndUrgent, digestWindowMs: mins * 60000 })
        ctx.notice(tr('已保存免打扰设置')); await refresh()
      }, 'btn primary')
      const flushBtn = dnd.pending.length ? act(tr('立即发送摘要'), async () => {
        const res = await ctx.api<{ flushed: number }>(endpoint('dnd'), { action: 'flush', force: true })
        ctx.notice(tr('已发送 {0} 组摘要', res?.flushed ?? 0)); await refresh()
      }) : null
      const switches = settingsGroup(
        toggleSwitch(tr('启用免打扰时段'), dndEnabled, (v) => { dndEnabled = v }),
        toggleSwitch(tr('允许紧急报警突破免打扰'), dndUrgent, (v) => { dndUrgent = v }),
      )
      switches.classList.add('flat')
      return el('section', 'module-card',
        row(el('h3', 'grow', tr('免打扰与摘要')), pill, dnd.pending.length ? el('small', 'muted tabular', tr('待发摘要 {0} 组', dnd.pending.length)) : null, flushBtn),
        switches,
        el('div', 'dnd-grid', field(tr('开始时间'), start), field(tr('结束时间'), end), field(tr('时区或 UTC 偏移'), tz), field(tr('摘要聚合窗口（分钟）'), digestMin)),
        el('div', 'dnd-footer', saveBtn))
    })() : null

    // 3. Bottom Segmented Data Tables (Alerts & Bindings | Webhook Sources | External Queue & Logs)
    const choices = ctx.state.topics.filter((t) => !t.archived).map((t) => [t.id, topicName(t.id)] as [string, string])
    const createSource = (b?: Binding) => {
      const name = input('', tr('例如每日运行检查'), true), repo = input('', tr('组织名/仓库名')), repoField = field(tr('GitHub 仓库'), repo)
      const target = select(choices, b?.topic ?? ctx.topic?.id)
      const protocol = select([['tycho-v1', 'Tycho v1'], ['standard-webhooks', 'Standard Webhooks'], ['github', 'GitHub']])
      const mode = select(b ? [['notify', tr('发到选定聊天')]] : [['record', tr('只记录')], ['session', tr('发到原生会话')], ['external', tr('外部模式')]])
      const instruction = el('textarea'), queueName = input('', tr('可选')), queueField = field(tr('外部队列名称（可选）'), queueName)
      const readbackCheck = input(); readbackCheck.type = 'checkbox'
      const readback = el('label', 'check-row', readbackCheck, tr('允许来源回读带本次编号的公开答复'))
      const command = field(tr('固定处理要求'), instruction)
      const syncVis = () => {
        const isGh = protocol.value === 'github', isSess = mode.value === 'session', isExt = mode.value === 'external'
        repoField.hidden = !isGh; repo.required = isGh; command.hidden = !isSess && !isExt; instruction.required = isSess
        queueField.hidden = !isExt; readback.hidden = (!isSess && !isExt) || protocol.value !== 'tycho-v1'
      }
      protocol.onchange = mode.onchange = syncVis; syncVis()
      const err = el('p', 'error'), submit = el('button', 'btn primary', tr('创建并显示密钥')); submit.type = 'submit'
      const form = el('form', 'form', field(tr('来源名称'), name), field(tr('签名协议'), protocol), repoField,
        b ? el('p', 'muted', topicName(b.topic)) : field(tr('接收话题'), target), field(tr('处理方式'), mode),
        queueField, command, readback, err, modalActions(submit, button(tr('取消'), () => dialog.close(), undefined, 'btn')))
      const dialog = modal(tr('添加事件来源'), form)
      form.onsubmit = async (e) => {
        e.preventDefault()
        if (!name.value.trim()) { err.textContent = tr('名称不能为空'); name.focus(); return }
        submit.disabled = true; err.textContent = ''
        try {
          const resolvedTopic = b ? b.topic : target.value
          const resolvedProject = b ? b.project : ctx.state.topics.find((t) => t.id === target.value)?.project
          const result = await ctx.api<{ id: string; secret: string; path: string }>(endpoint('source'), {
            binding: b?.id, name: name.value.trim(), kind: protocol.value, repo: protocol.value === 'github' ? repo.value.trim() : undefined,
            mode: mode.value, topic: resolvedTopic, project: resolvedProject,
            queue: mode.value === 'external' && queueName.value.trim() ? queueName.value.trim() : undefined,
            instruction: instruction.value.trim() || undefined, reply: readbackCheck.checked,
          })
          dialog.close(); showSecretDialog(tr('保存接入信息'), result.path, result.secret); await refresh()
        } catch (ex) { err.textContent = ex instanceof Error ? ex.message : String(ex); submit.disabled = false }
      }
    }

    const visibleBindings = data.bindings.filter((v) => v.bot === (v.channel === 'weixin' ? wx.id : data.bot))
    const logCount = extQueue.length + data.events.length + data.outgoing.length
    if (!opsTab) opsTab = (data.bot || wx.id) ? 'bindings' : 'sources'

    const opsBody = el('div', 'stack')
    const segItems: Array<{ id: 'bindings' | 'sources' | 'queue'; label: string; count: number }> = [
      { id: 'bindings', label: tr('报警与绑定'), count: visibleBindings.length },
      { id: 'sources', label: tr('Webhook 事件来源'), count: data.sources.length },
      { id: 'queue', label: tr('外部队列与日志'), count: logCount },
    ]
    const segBtns = new Map<string, HTMLButtonElement>()

    function renderOpsTab() {
      for (const [k, btn] of segBtns) btn.setAttribute('aria-pressed', String(k === opsTab))
      if (opsTab === 'bindings') {
        const nodes: HTMLElement[] = []
        if (!choices.length) {
          nodes.push(el('small', 'muted', tr('请先在目标项目中创建话题。')))
        } else if (data.bot) {
          const topic = select(choices, ctx.topic?.id), kind = select([['single', tr('私聊')], ['group', tr('群聊')]])
          const user = input('', tr('允许反馈的成员 ID')), chat = input('', tr('群 ID'))
          const chatField = field(tr('群 ID'), chat)
          chatField.hidden = true; kind.onchange = () => { chatField.hidden = kind.value !== 'group' }
          nodes.push(el('div', 'stack',
            el('div', 'bind-bar',
              field(tr('接收企微反馈的话题'), topic),
              field(tr('类型'), kind),
              field(tr('允许反馈的成员 ID'), user),
              act(tr('绑定目标'), () => post('bind', {
                topic: topic.value, project: ctx.state.topics.find((t) => t.id === topic.value)?.project, group: kind.value === 'group', actor: user.value, chat: chat.value,
              }), 'btn primary')),
            chatField))
        }
        const bindRows = visibleBindings.map((b) => {
          const targetEl = el('div', 'meta-row')
          if (b.channel === 'weixin') targetEl.append(lozenge(tr('个人微信私聊'), 'info'))
          else if (b.group) {
            targetEl.append(lozenge(tr('群聊'), 'info'))
            if (b.chat) targetEl.append(looksOpaqueId(b.chat) ? idChip(b.chat) : el('code', '', b.chat))
            if (b.actor) targetEl.append(looksOpaqueId(b.actor) ? idChip(b.actor) : el('code', '', b.actor))
          } else {
            targetEl.append(lozenge(tr('私聊'), 'info'))
            if (b.actor) targetEl.append(looksOpaqueId(b.actor) ? idChip(b.actor) : el('code', '', b.actor))
          }
          const linkedCount = data.sources.filter((s) => s.binding === b.id).length
          return [
            lozenge(b.channel === 'weixin' ? tr('个人微信') : tr('企业微信'), 'neutral'),
            el('div', 'stack', el('b', '', topicName(b.topic)), linkedCount ? el('small', 'muted tabular', tr('{0} 项', linkedCount)) : null),
            targetEl,
            el('div', 'table-actions',
              button(tr('新建报警来源'), () => createSource(b), undefined, 'btn'),
              button(tr('解除绑定'), () => confirmModal(tr('解除绑定'), tr('解除绑定会撤销关联的来源及其签名密钥。原报警的反馈将无法再投递。确认解除？'), tr('解除绑定'), () => post('unbind', { id: b.id }), { danger: true }), undefined, 'btn danger')),
          ]
        })
        nodes.push(dataTable([{ label: tr('渠道'), className: 'col-nowrap' }, { label: tr('目标话题'), className: 'col-text' }, { label: tr('目标'), className: 'col-text' }, { label: tr('操作'), align: 'right', className: 'col-nowrap' }], bindRows, { empty: tr('暂无绑定目标。') }))
        opsBody.replaceChildren(...nodes)
        return
      }

      if (opsTab === 'sources') {
        const srcRows = data.sources.map((s) => [
          el('div', 'row wrap', el('b', '', s.name), s.mode === 'external' ? lozenge(tr('外部模式'), 'info') : null),
          lozenge(s.kind, 'neutral'),
          el('span', '', topicName(s.topic)),
          idChip('/inbound/' + s.id),
          s.retiresAt ? lozenge(tr('旧密钥将于 {0} 失效', fmtDate(s.retiresAt)), 'warning') : lozenge(tr('已启用'), 'success'),
          el('div', 'table-actions',
            button(tr('轮换密钥'), () => confirmModal(tr('确认轮换密钥'), tr('生成新的签名密钥？旧密钥将在宽限期（24 小时）内继续有效。'), tr('轮换密钥'), async () => {
              const res = await ctx.api<{ id: string; secret: string; path: string; retiresAt?: number }>(endpoint('rotate-source'), { id: s.id })
              showSecretDialog(tr('保存接入信息'), res.path, res.secret, res.retiresAt ? tr('旧密钥将于 {0} 失效', fmtDate(res.retiresAt)) : undefined)
              await refresh()
            }), KeyRound, 'btn'),
            button(tr('撤销来源'), () => confirmModal(tr('撤销来源'), tr('撤销后此签名密钥会失效。确认撤销？'), tr('撤销'), () => post('remove-source', { id: s.id }), { danger: true }), undefined, 'btn danger')),
        ])
        opsBody.replaceChildren(
          !choices.length ? el('small', 'muted', tr('先创建话题，再设置外部事件来源。')) : el('span'),
          dataTable([{ label: tr('来源'), className: 'col-text' }, { label: tr('协议'), className: 'col-nowrap' }, { label: tr('目标话题'), className: 'col-text' }, { label: tr('回调路径'), className: 'col-nowrap' }, { label: tr('状态'), className: 'col-nowrap' }, { label: tr('操作'), align: 'right', className: 'col-nowrap' }], srcRows, { empty: tr('暂无外部事件来源。') }),
        )
        return
      }

      // Queue & Logs tab
      const nodes: HTMLElement[] = []
      const qRows = extQueue.map((item) => [
        el('div', 'row wrap', el('span', '', item.queue || tr('外部队列')), idChip(item.id)),
        el('span', '', data.sources.find((s) => s.id === item.source)?.name || item.event || '—'),
        el('span', '', topicName(item.topic)),
        el('span', 'muted tabular', fmtDate(item.updatedAt || item.at)),
        lozenge(stateLabel(item.state), statusTone(item.state)),
      ])
      nodes.push(el('div', 'stack',
        el('h3', '', tr('外部队列')),
        dataTable([{ label: tr('队列'), className: 'col-nowrap' }, { label: tr('来源'), className: 'col-text' }, { label: tr('目标话题'), className: 'col-text' }, { label: tr('时间'), className: 'col-nowrap' }, { label: tr('状态'), className: 'col-nowrap' }], qRows, { empty: tr('暂无外部队列消息。') })))

      const combinedLogs: Array<{ kind: string; label: string; at: number; state: string }> = [
        ...data.events.map((e) => ({ kind: tr('外部事件'), label: (data.sources.find((s) => s.id === e.source)?.name ?? tr('已撤销来源')) + ' · ' + topicName(e.topic), at: e.at, state: e.state })),
        ...data.outgoing.map((o) => {
          const b = data.bindings.find((item) => item.id === o.binding)
          return { kind: tr('最近发送'), label: b ? topicName(b.topic) : o.binding ? tr('已解除绑定') : tr('微信菜单'), at: o.at, state: o.state }
        }),
      ].sort((a, b) => b.at - a.at)
      if (combinedLogs.length) {
        nodes.push(el('div', 'stack',
          el('h3', '', tr('最近事件')),
          dataTable([{ label: tr('类型'), className: 'col-nowrap' }, { label: tr('目标话题'), className: 'col-text' }, { label: tr('时间'), className: 'col-nowrap' }, { label: tr('状态'), className: 'col-nowrap' }], combinedLogs.slice(0, 30).map((item) => [
            lozenge(item.kind, 'neutral'),
            el('span', '', item.label),
            el('span', 'muted tabular', fmtDate(item.at)),
            lozenge(stateLabel(item.state), statusTone(item.state)),
          ]))))
      }
      opsBody.replaceChildren(...nodes)
    }

    const segBar = el('div', 'ops-seg-bar')
    for (const seg of segItems) {
      const b = button(`${seg.label} (${seg.count})`, () => { opsTab = seg.id; renderOpsTab() }, undefined, 'segmented-btn')
      b.setAttribute('aria-pressed', String(seg.id === opsTab))
      segBtns.set(seg.id, b)
      segBar.append(b)
    }
    const opsCard = el('section', 'module-card',
      row(segBar, el('span', 'grow'), choices.length ? button(tr('添加事件来源'), () => createSource(), Plus, 'btn primary') : null),
      opsBody)
    renderOpsTab()

    page.replaceChildren(header(), channelsGrid, ...(dndCard ? [dndCard] : []), opsCard)
  }
  void refresh()
  return {
    dispose: () => { active = false; qrDialog?.close() },
    update: () => {
      if (!active || qrDialog?.open || document.querySelector('dialog[open]')) return
      const activeEl = document.activeElement
      if (activeEl && page.contains(activeEl) && ['INPUT', 'TEXTAREA', 'SELECT'].includes(activeEl.tagName)) return
      void refresh()
    },
  }
}
