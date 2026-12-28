import { Pencil, Plus, RefreshCw, Trash2 } from 'lucide'
import type { Context } from '../../contracts/api.ts'
import { groups, keyOf, type Catalog, type ManagedAccount, type ProjectLoginScope } from '../../modules/identity/groups.ts'
import { fmtDate, language, tr } from '../i18n.ts'
import {
  button, confirmModal, dataTable, el, errorState, field, input, loadingState,
  lozenge, modal, modalActions, select, settingRow, settingsGroup, toggleSwitch, type StatusTone,
} from '../ui.ts'

type QuotaEntry = { node?: string; nodeName?: string; driver?: string; label?: string; account?: string; plan?: string; status?: string; note?: string; usage?: Record<string, unknown>; updatedAt?: number }
type QuotaRefreshReply = { refreshed?: string[]; failed?: { node: string; error: string }[]; items?: QuotaEntry[] }
type Rec = Record<string, unknown>

const isObj = (v: unknown): v is Rec => Boolean(v) && typeof v === 'object' && !Array.isArray(v)
const fmtReset = (v: unknown): string => {
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) return fmtDate(v > 1e12 ? v : v > 1e9 ? v * 1000 : v)
  if (typeof v === 'string' && v.trim()) return Number.isFinite(Date.parse(v)) ? fmtDate(v) : v.trim()
  return ''
}
const fmtDuration = (mins: unknown): string =>
  typeof mins !== 'number' || !Number.isFinite(mins) || mins <= 0 ? '' : mins % 1440 === 0 ? `${mins / 1440}d` : mins % 60 === 0 ? `${mins / 60}h` : `${Math.round(mins)}m`
function fmtWindow(w: Rec, fallbackLabel?: string): string {
  const used = w.usedPercent ?? w.used_percent, rem = w.remainingPercent ?? w.remaining_percent
  const pct = typeof used === 'number' ? used : typeof rem === 'number' ? 100 - rem : undefined
  const dur = fmtDuration(w.windowDurationMins ?? w.window_duration_mins), reset = fmtReset(w.resetsAt ?? w.resets_at)
  return [dur || fallbackLabel || '', pct !== undefined ? tr('已用 {0}%', Math.round(pct)) : '', reset ? tr('重置于 {0}', reset) : ''].filter(Boolean).join(' · ')
}
function fmtCredits(c: Rec): string {
  if (c.unlimited === true) return tr('无限额度')
  const bal = c.balance ?? c.remaining ?? c.credits
  if (bal !== undefined && bal !== null && bal !== '') return tr('余额 {0}', String(bal))
  return c.hasCredits === false || c.has_credits === false ? '' : fmtFlat(c, 1).join(' · ')
}
function fmtLimitObj(obj: Rec, prefix?: string): string[] {
  const name = typeof obj.limitName === 'string' ? obj.limitName : typeof obj.limit_name === 'string' ? obj.limit_name : prefix
  const head = name ? `${name}: ` : '', out: string[] = []
  const plan = obj.planType ?? obj.plan_type ?? obj.plan
  if (typeof plan === 'string' && plan) out.push(head + tr('方案 {0}', plan))
  if (isObj(obj.primary)) { const s = fmtWindow(obj.primary, 'primary'); if (s) out.push(head + s) }
  if (isObj(obj.secondary)) { const s = fmtWindow(obj.secondary, 'secondary'); if (s) out.push(head + s) }
  if (isObj(obj.credits)) { const s = fmtCredits(obj.credits); if (s) out.push(head + s) }
  if (!out.length && (obj.usedPercent !== undefined || obj.used_percent !== undefined || obj.remainingPercent !== undefined || obj.remaining_percent !== undefined)) {
    const s = fmtWindow(obj, name); if (s) out.push(s)
  }
  return out
}
function fmtFlat(val: unknown, depth = 0): string[] {
  if (val === null || val === undefined || depth > 4) return []
  if (typeof val === 'string') return val.trim() ? [val.trim()] : []
  if (typeof val === 'number' || typeof val === 'boolean') return [String(val)]
  if (Array.isArray(val)) return val.flatMap((item) => fmtFlat(item, depth + 1))
  if (!isObj(val)) return []
  const structured = fmtLimitObj(val)
  if (structured.length) return structured
  const out: string[] = []
  for (const [k, v] of Object.entries(val)) {
    if (v === null || v === undefined || v === '') continue
    if (typeof v === 'number' && /(?:percent|_pct)$/i.test(k)) { out.push(`${k}: ${Math.round(v)}%`); continue }
    if (/(?:resets?At|resets?_at|updatedAt|updated_at)$/i.test(k)) { const d = fmtReset(v); if (d) out.push(tr('重置于 {0}', d)); continue }
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') { out.push(`${k}: ${v}`); continue }
    const nested = fmtFlat(v, depth + 1)
    if (nested.length) out.push(...nested.map((l) => (l.includes(':') ? l : `${k}: ${l}`)))
  }
  return out
}
export function formatQuotaDetails(usage: unknown): string[] {
  if (!isObj(usage)) return fmtFlat(usage)
  const lines: string[] = [], byId = isObj(usage.rateLimitsByLimitId) ? usage.rateLimitsByLimitId : undefined
  const primaryLimits = isObj(usage.rateLimits) ? usage.rateLimits : undefined
  const primaryId = primaryLimits && typeof primaryLimits.limitId === 'string' ? primaryLimits.limitId : undefined
  if (primaryLimits) lines.push(...fmtLimitObj(primaryLimits))
  if (byId && Object.keys(byId).length) {
    for (const [id, val] of Object.entries(byId)) {
      if (id === primaryId && primaryLimits && isObj(val)) {
        for (const item of fmtLimitObj(val, id)) if (!lines.some((existing) => existing.startsWith(item))) lines.push(item)
        continue
      }
      if (isObj(val)) lines.push(...fmtLimitObj(val, id))
      else lines.push(...fmtFlat(val, 1))
    }
  }
  if (isObj(usage.rateLimitResetCredits)) { const c = fmtCredits(usage.rateLimitResetCredits); if (c) lines.push(c) }
  for (const [k, v] of Object.entries(usage)) {
    if (['rateLimits', 'rateLimitsByLimitId', 'rateLimitResetCredits'].includes(k) || v === null || v === undefined) continue
    if (k === 'credits' && isObj(v)) { const c = fmtCredits(v); if (c) lines.push(c); continue }
    lines.push(...fmtFlat({ [k]: v }, 1))
  }
  return [...new Set(lines.filter(Boolean))]
}
const parsePercent = (line: string) => { const m = line.match(/(\d{1,3})%/); return m ? Math.max(0, Math.min(100, Number(m[1]))) : null }
function quotaStatusLabel(status?: string) {
  if (!status) return ''
  const map: Record<string, string> = { confirmed: tr('已登录'), quota_only: tr('仅额度'), signed_out: tr('尚未登录'), unknown: tr('状态未知') }
  return map[status] ?? status
}
const quotaStatusTone = (status?: string): StatusTone => status === 'confirmed' ? 'success' : status === 'quota_only' ? 'info' : status === 'signed_out' ? 'warning' : 'neutral'

export function mountAccounts(root: HTMLElement, ctx: Context) {
  const section = el('div', 'stack', loadingState())
  root.append(section)
  let revision = 0, loaded = false, dirty = false, selectedScopeProject = ''
  const openKeys = new Set<string>()
  const nodeNameOf = (id?: string) => (id ? ctx.state.nodes.find((n) => n.id === id)?.name || '?' : '?')

  function openManagedModal(existing?: ManagedAccount) {
    const name = input(existing?.name ?? '', tr('账号名称'), true)
    const adapter = input(existing?.adapter ?? 'codex', 'codex / claude / opencode', true)
    const providerUrl = input(existing?.providerUrl ?? '', 'https://api.example.com')
    const models = input((existing?.models ?? []).join(', '), 'gpt-5, claude-sonnet')
    const apiKey = input('', existing ? tr('留空保留原 API Key') : 'sk-…', !existing)
    apiKey.type = 'password'; apiKey.autocomplete = 'new-password'
    const err = el('p', 'error'), submit = el('button', 'btn primary', tr('保存')); submit.type = 'submit'
    const form = el('form', 'form', field(tr('账号名称'), name), field(tr('适配器'), adapter), field(tr('接口地址（可选）'), providerUrl),
      field(tr('模型列表（逗号分隔，可选）'), models), field(tr('API Key'), apiKey), err, modalActions(submit, button(tr('取消'), () => d.close(), undefined, 'btn')))
    const d = modal(existing ? tr('编辑') + ' · ' + existing.name : tr('添加托管账号'), form)
    form.onsubmit = async (e) => {
      e.preventDefault(); submit.disabled = true; err.textContent = ''
      try {
        await ctx.api('/api/accounts/managed', {
          ...(existing ? { id: existing.id } : {}), name: name.value.trim(), adapter: adapter.value.trim(),
          providerUrl: providerUrl.value.trim(), models: models.value.split(',').map((m) => m.trim()).filter(Boolean),
          ...(apiKey.value.trim() ? { apiKey: apiKey.value.trim() } : {}),
        })
        d.close(); ctx.notice(tr('已保存托管账号')); await render()
      } catch (ex) { err.textContent = ex instanceof Error ? ex.message : String(ex); submit.disabled = false }
    }
  }

  async function render(showLoading = false) {
    const ticket = ++revision
    if (showLoading && !loaded) section.replaceChildren(loadingState())
    try {
      const [data, quota] = await Promise.all([ctx.api<Catalog>('/api/accounts'), ctx.api<{ items?: QuotaEntry[] }>('/api/quota').catch(() => null)])
      if (ticket !== revision || !section.isConnected) return
      const blocks: HTMLElement[] = []

      // 1. 2-Column Quota Meter Cards
      const quotaItems: QuotaEntry[] = quota?.items ?? ctx.state.nodes.flatMap((n) => n.drivers.filter((d) => d.plan || d.usage).map((d) => ({
        node: n.id, nodeName: n.name, driver: d.id, label: d.label, account: d.account, plan: d.plan, note: d.note, usage: d.usage as Record<string, unknown> | undefined,
      })))
      const quotaCards: HTMLElement[] = []
      for (const q of quotaItems) {
        const nodeName = q.nodeName || ctx.state.nodes.find((n) => n.id === q.node)?.name || ''
        const usageLines = formatQuotaDetails(q.usage)
        const badges: HTMLElement[] = []
        if (q.plan) badges.push(lozenge(q.plan, 'info'))
        if (q.status) badges.push(lozenge(quotaStatusLabel(q.status), quotaStatusTone(q.status)))
        if (q.note) badges.push(lozenge(q.note, 'neutral'))
        if (!badges.length && !usageLines.length) continue
        const body = el('div', 'stack')
        for (const item of usageLines) {
          const pct = parsePercent(item)
          if (pct !== null) {
            const meter = el('progress', 'quota-meter' + (pct >= 90 ? ' danger' : pct >= 75 ? ' warn' : ''))
            meter.max = 100; meter.value = pct; meter.setAttribute('aria-label', item)
            body.append(el('div', 'quota-row', el('div', 'quota-head', el('span', 'tabular', item)), meter))
          } else body.append(el('small', 'muted tabular', item))
        }
        quotaCards.push(el('article', 'quota-card',
          el('div', 'quota-card-head',
            el('div', 'stack grow', el('span', 'quota-card-title', [nodeName, q.label || q.driver, q.account].filter(Boolean).join(' · ')),
              q.updatedAt ? el('small', 'muted tabular', tr('更新于 {0}', fmtDate(q.updatedAt))) : null),
            badges.length ? el('div', 'row wrap', ...badges) : null),
          body))
      }
      if (quotaCards.length) blocks.push(el('div', 'quota-grid', ...quotaCards))

      // 2. 2-Column Split: Managed API Accounts | Project Login Scope
      const managedItems = data.managed ?? []
      const managedCard = el('section', 'manage-block stack',
        el('div', 'manage-block-head row wrap', el('h2', 'grow', tr('托管 API 账号')), button(tr('添加托管账号'), () => openManagedModal(), Plus, 'btn')),
        el('small', 'muted', tr('保存自定义接口地址与 API Key（密钥仅存于主机受保护目录，不写入数据库）。')))
      if (!managedItems.length) {
        managedCard.append(el('small', 'muted', tr('尚无托管 API 账号。')))
      } else {
        const rows = managedItems.map((item) => settingRow(
          item.name,
          el('div', 'table-actions',
            button(tr('编辑'), () => openManagedModal(item), Pencil, 'btn'),
            button(tr('删除'), () => confirmModal(tr('删除托管账号'), tr('删除托管账号「{0}」及其密钥？', item.name), tr('删除'), async () => {
              await ctx.api('/api/accounts/managed', { id: item.id, remove: true }); ctx.notice(tr('已删除托管账号')); await render()
            }, { danger: true }), Trash2, 'btn danger')),
          {
            badge: lozenge(item.adapter, 'info'),
            desc: [item.preview, item.providerUrl, item.models?.length ? item.models.join(', ') : '', fmtDate(item.updatedAt)].filter(Boolean).join(' · '),
          },
        ))
        const grp = settingsGroup(...rows); grp.classList.add('flat')
        managedCard.append(grp)
      }

      const activeProjects = ctx.state.projects.filter((p) => !p.archived)
      let scopeCard: HTMLElement | null = null
      if (activeProjects.length) {
        if (!selectedScopeProject || !activeProjects.some((p) => p.id === selectedScopeProject)) {
          selectedScopeProject = ctx.project?.id && !ctx.project.archived ? ctx.project.id : activeProjects[0].id
        }
        const scopeProjSelect = select(activeProjects.map((p) => [p.id, p.name]), selectedScopeProject)
        const scopeBody = el('div', 'stack')
        const loadProjectScope = async (projectId: string) => {
          scopeBody.replaceChildren(el('small', 'muted', tr('正在读取…')))
          try {
            const current = await ctx.api<ProjectLoginScope>('/api/accounts/project-scope?project=' + encodeURIComponent(projectId))
            if (ticket !== revision || !scopeBody.isConnected) return
            const pinOptions: [string, string][] = [['', tr('不固定（按全局偏好）')]]
            for (const n of ctx.state.nodes) for (const d of n.drivers) pinOptions.push([`${n.id}::${d.id}`, `${n.name} · ${d.label}${d.account ? ' (' + d.account + ')' : ''}`])
            const pinSel = select(pinOptions, current.pinned ? `${current.pinned.node}::${current.pinned.driver}` : '')
            const allowChecks = groups(ctx.state.nodes).map((g) => {
              const box = input(); box.type = 'checkbox'; box.checked = Boolean(current.allowlist?.includes(g.key))
              return { key: g.key, box, el: el('label', 'check-row', box, `${g.members[0]?.driver.label ?? g.adapter}${g.account ? ' · ' + g.account : ''}`) }
            })
            const saveScopeBtn = button(tr('保存项目范围'), async () => {
              saveScopeBtn.disabled = true
              try {
                let pinned: { node: string; driver: string } | null = null
                if (pinSel.value) { const [node, driver] = pinSel.value.split('::'); pinned = { node, driver } }
                await ctx.api('/api/accounts/project-scope', { project: projectId, pinned, allowlist: allowChecks.filter((c) => c.box.checked).map((c) => c.key) })
                ctx.notice(tr('已更新项目登录范围'))
              } catch (ex) { ctx.notice(ex instanceof Error ? ex.message : String(ex)) } finally { saveScopeBtn.disabled = false }
            }, undefined, 'btn primary')
            const nodes: Node[] = [field(tr('固定执行机器与工具'), pinSel)]
            if (allowChecks.length) nodes.push(el('div', 'stack', el('small', 'muted', tr('允许使用的登录（留空表示不限）')), el('div', 'row wrap', ...allowChecks.map((c) => c.el))))
            nodes.push(el('div', 'row', el('span', 'grow'), saveScopeBtn))
            scopeBody.replaceChildren(...nodes)
          } catch (ex) { scopeBody.replaceChildren(errorState(ex, () => void loadProjectScope(projectId))) }
        }
        scopeProjSelect.onchange = () => { selectedScopeProject = scopeProjSelect.value; void loadProjectScope(selectedScopeProject) }
        scopeCard = el('section', 'manage-block stack',
          el('h2', '', tr('项目登录范围')),
          el('small', 'muted', tr('按项目限定允许使用的登录账号或固定执行机器与工具。')),
          field(tr('选择项目'), scopeProjSelect), scopeBody)
        void loadProjectScope(selectedScopeProject)
      }
      blocks.push(scopeCard ? el('div', 'form-grid-2 accounts-split', managedCard, scopeCard) : managedCard)

      // 3. Account Preferences (.settings-group)
      const available = groups(ctx.state.nodes).filter((group) => group.identity)
      const known = new Map(data.registrations.map((a) => [keyOf(a.adapter, a.identity), a]))
      async function savePref(payload: object, btn?: HTMLButtonElement) {
        if (btn) btn.disabled = true
        try { await ctx.api('/api/accounts', payload); dirty = false; ctx.notice(tr('已更新账号偏好')); await render() }
        catch (error) { ctx.notice((error as Error).message); if (btn) btn.disabled = false }
      }
      const prefRows: HTMLElement[] = []
      for (const { key, account, identity, adapter, members } of available) {
        const saved = known.get(key), title = account || adapter; known.delete(key)
        const name = input(saved?.name ?? title, tr('账号名称'), true); name.oninput = () => { dirty = true }
        const nodes = [...new Map(members.map((m) => [m.node.id, m.node])).values()]
        const targets = nodes.map((n) => {
          const check = input(); check.type = 'checkbox'; check.checked = saved ? saved.nodes.includes(n.id) : true; check.onchange = () => { dirty = true }
          return { id: n.id, check, label: el('label', 'check-row', check, n.name) }
        })
        let isPreferred = data.preferred === key
        const prefSwitch = toggleSwitch(tr('设为默认账号'), isPreferred, (v) => { isPreferred = v; dirty = true })
        const submit = button(tr('保存'), () => void savePref({ identity, adapter, name: name.value, nodes: targets.filter((n) => n.check.checked).map((n) => n.id), preferred: isPreferred }, submit), undefined, 'btn primary')
        const removeBtn: HTMLButtonElement | undefined = saved ? button(tr('移除偏好'), () => void savePref({ identity, adapter, remove: true }, removeBtn), undefined, 'btn danger') : undefined
        const det = el('details', 'pref-details',
          el('summary', '', el('span', 'grow', `${members[0].driver.label} · ${saved?.name || title}`), isPreferred ? lozenge(tr('默认账号'), 'info') : null, lozenge(tr('{0} 台机器', nodes.length), 'neutral')),
          el('div', 'pref-body stack',
            el('div', 'form-grid-2', field(tr('名称'), name), el('div', 'stack', el('span', 'field-label', tr('授权机器')), el('div', 'row wrap', ...targets.map((n) => n.label)))),
            el('div', 'row wrap', prefSwitch, el('span', 'grow'), removeBtn, submit)))
        det.open = openKeys.has(key); det.ontoggle = () => { if (det.open) openKeys.add(key); else openKeys.delete(key) }
        prefRows.push(det)
      }
      for (const { adapter, identity, name } of known.values()) {
        const rmBtn = button(tr('移除偏好'), () => void savePref({ adapter, identity, remove: true }, rmBtn), undefined, 'btn danger')
        prefRows.push(settingRow(name, rmBtn, { desc: tr('当前没有机器报告此登录'), badge: lozenge(adapter, 'neutral') }))
      }
      blocks.push(el('section', 'stack',
        el('div', 'section-head', el('h2', 'grow', tr('账号偏好')), el('small', 'muted', tr('为同一账号选择可用机器。只保存名称和选择，不复制登录凭据。'))),
        prefRows.length ? settingsGroup(...prefRows) : el('section', 'manage-block', el('small', 'muted', tr('原生工具报告账号身份后，可设置跨机器偏好。')))))

      // 4. Migrated Legacy Accounts (Compact Data Table)
      if (data.imported?.length) {
        const migRows = data.imported.map((item) => [
          el('b', '', item.name || item.id),
          lozenge(item.adapter, 'neutral'),
          el('span', '', item.node || '—'),
          el('span', 'muted', [item.origin, item.api, item.models?.length ? item.models.join(', ') : ''].filter(Boolean).join(' · ') || '—'),
          el('span', 'muted tabular', item.updated ? fmtDate(item.updated) : '—'),
        ])
        blocks.push(el('section', 'stack',
          el('div', 'section-head', el('h2', 'grow', tr('已迁移的旧版账号')), el('small', 'muted', tr('来自 2.9.44 的只读账号元数据，不含明文密钥。'))),
          dataTable([{ label: tr('名称'), className: 'col-text' }, { label: tr('适配器'), className: 'col-nowrap' }, { label: tr('机器'), className: 'col-nowrap' }, { label: tr('位置'), className: 'col-path' }, { label: tr('时间'), className: 'col-nowrap' }], migRows)))
      }

      // 5. Aligned Tabular Usage Data Table
      let refreshQuota: HTMLButtonElement | null = null
      if (quota) {
        const btn = button(tr('刷新额度'), async () => {
          btn.disabled = true
          try {
            const res = await ctx.api<QuotaRefreshReply>('/api/quota/refresh', {})
            if (res?.failed?.length) ctx.notice(`${tr('刷新失败')}: ${res.failed.map((f) => `${nodeNameOf(f.node)} (${f.error})`).join('; ')}`)
            else ctx.notice(tr('额度已刷新'))
            await render()
          } catch (e) { ctx.notice((e as Error).message) } finally { btn.disabled = false }
        }, RefreshCw, 'btn')
        refreshQuota = btn
      }
      const fmtNum = new Intl.NumberFormat(language)
      const usageRows = data.usage.map((row) => {
        const n = ctx.state.nodes.find((x) => x.id === row.node)
        const p = ctx.state.projects.find((x) => x.id === row.project)
        const d = n?.drivers.find((x) => x.id === row.driver)
        const turnCell = el('div', 'turns-cell', el('span', 'tabular', String(row.turns)), row.failed ? lozenge(tr('{0} 轮失败', row.failed), 'danger') : null)
        return [
          el('b', '', p?.name || tr('已归档项目')),
          el('span', '', n?.name || '?'),
          lozenge(d?.label || row.driver, 'neutral'),
          turnCell,
          el('span', 'tabular', row.billed ? `${fmtNum.format(row.input)} / ${fmtNum.format(row.output)}` : '—'),
          el('span', 'tabular muted', row.cached ? fmtNum.format(row.cached) : '—'),
          el('span', 'tabular', row.cost ? 'US$' + row.cost.toFixed(4) : '—'),
          el('span', 'tabular muted', row.durations ? tr('平均耗时 {0} 秒', (row.duration / row.durations / 1000).toFixed(1)) : '—'),
        ]
      })
      blocks.push(el('section', 'stack',
        el('div', 'section-head', el('h2', 'grow', tr('用量与性能')), refreshQuota),
        el('small', 'muted', tr('仅统计原生工具报告的数据。未报告用量的回合不计入令牌总数。')),
        dataTable([
          { label: tr('项目'), className: 'col-text' }, { label: tr('机器'), className: 'col-nowrap' }, { label: tr('工具'), className: 'col-nowrap' },
          { label: tr('回合'), align: 'right', className: 'col-nowrap' },
          { label: tr('输入 / 输出'), align: 'right', className: 'col-nowrap' },
          { label: tr('缓存'), align: 'right', className: 'col-nowrap' },
          { label: tr('费用'), align: 'right', className: 'col-nowrap' },
          { label: tr('耗时'), align: 'right', className: 'col-nowrap' },
        ], usageRows, { empty: tr('还没有原生回合记录。') })))

      loaded = true
      section.replaceChildren(...blocks)
    } catch (e) {
      if (ticket !== revision) return
      if (!loaded) section.replaceChildren(errorState(e, () => void render(true)))
      else ctx.notice(e instanceof Error ? e.message : String(e))
    }
  }
  void render()
  return {
    dispose: () => { revision++; section.remove() },
    update: () => {
      if (dirty || document.querySelector('dialog[open]')) return
      const activeEl = document.activeElement
      if (activeEl && section.contains(activeEl) && ['INPUT', 'TEXTAREA', 'SELECT'].includes(activeEl.tagName)) return
      void render()
    },
  }
}
