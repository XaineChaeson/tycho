import { autoUpdate, computePosition, flip, offset, shift, size } from '@floating-ui/dom'
import { Check, Copy, createElement, RefreshCw, Trash2, X, type IconNode } from 'lucide'
import type { Context, Project } from '../contracts/api.ts'
import { tr } from './i18n.ts'

export type Child = string | Node | undefined | null | false
export type StatusTone = 'neutral' | 'info' | 'success' | 'warning' | 'danger'
export type DataTableHeader = string | { label: string; align?: 'left' | 'right' | 'center'; className?: string }

let lastCompositionEnd = 0
if (typeof window !== 'undefined') {
  window.addEventListener('compositionend', () => { lastCompositionEnd = performance.now() }, true)
}

/** Guard keyboard handlers against CJK IME composition commit Enter / Escape glitches (F-07). */
export function isImeEvent(e: KeyboardEvent): boolean {
  return Boolean(
    e.isComposing ||
    e.keyCode === 229 ||
    (lastCompositionEnd > 0 && performance.now() - lastCompositionEnd < 50),
  )
}

export function get<T extends HTMLElement = HTMLElement>(id: string) {
  return document.getElementById(id)! as T
}

export function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', ...children: Child[]) {
  const n = document.createElement(tag)
  if (cls) n.className = cls
  for (const c of children) if (typeof c === 'string' || c instanceof Node) n.append(c)
  return n
}

export function icon(glyph: IconNode, sizePx = 16) {
  const svg = createElement(glyph)
  svg.setAttribute('aria-hidden', 'true')
  svg.setAttribute('width', String(sizePx))
  svg.setAttribute('height', String(sizePx))
  return svg
}

export function button(label: string, run: (e: MouseEvent) => unknown, glyph?: IconNode, cls = '', compact = false) {
  const b = el('button', cls, glyph && icon(glyph), !compact && label)
  b.type = 'button'
  if (compact) {
    b.classList.add('icon')
    b.title = label
    b.setAttribute('aria-label', label)
  }
  b.addEventListener('click', run)
  return b
}

export const tool = (label: string, glyph: IconNode, run: (e: MouseEvent) => unknown, cls = '') =>
  button(label, run, glyph, cls, true)

export function field(title: string, control: HTMLElement) {
  control.setAttribute('aria-label', title)
  return el('label', 'field', el('span', 'field-label', title), control)
}

export function input(value = '', hint = '', required = false) {
  const n = el('input')
  n.value = value
  n.placeholder = hint
  n.required = required
  return n
}

export function select(values: [string, string][], current?: string) {
  const n = el('select')
  for (const [value, label] of values) n.add(new Option(label, value, false, value === current))
  return n
}

/** Atlassian-inspired semantic status lozenge (single orthogonal borrow over Fluent 2). */
export function lozenge(text: string, tone: StatusTone = 'neutral'): HTMLSpanElement {
  const pill = el('span', `lozenge lozenge-${tone}`, text)
  pill.dataset.tone = tone
  return pill
}

/** Masked, copyable monospace ID chip preventing bare ULID/UUID/32-hex leakage in prose. */
export function idChip(rawId: string, opts?: { prefix?: string; label?: string }): HTMLSpanElement {
  const clean = String(rawId || '').trim()
  const compact = opts?.label || (clean.length > 16 ? `${clean.slice(0, 8)}…${clean.slice(-4)}` : clean)
  const code = el('code', 'id-chip-code', compact)
  code.title = clean
  code.setAttribute('translate', 'no')
  const copyBtn = tool(tr('复制编号'), Copy, async e => {
    e.stopPropagation()
    const btn = e.currentTarget as HTMLElement
    try {
      await navigator.clipboard.writeText(clean)
      btn.replaceChildren(icon(Check, 13))
      setTimeout(() => btn.replaceChildren(icon(Copy, 13)), 1500)
    } catch {
      notice(tr('未能复制，请选中文字后复制。'))
    }
  }, 'id-chip-copy')
  copyBtn.replaceChildren(icon(Copy, 13))
  const chip = el(
    'span',
    'id-chip',
    opts?.prefix ? el('span', 'id-chip-prefix', opts.prefix) : null,
    code,
    copyBtn,
  )
  chip.title = clean
  return chip
}

/** Unified Fluent 2 right-aligned modal footer: [extraLeft?] <grow> [cancel?] [primary]. */
export function modalActions(primary: HTMLElement, cancel?: HTMLElement, extraLeft?: HTMLElement): HTMLDivElement {
  return el('div', 'row modal-actions', extraLeft || null, el('span', 'grow'), cancel || null, primary)
}

/** Unified Fluent 2 view header shared across all 12 views. */
export function pageHeader(
  title: string,
  opts?: { subtitle?: string; actions?: Node[]; badges?: Node[] },
): HTMLElement {
  const headingRow = el('div', 'row page-header-title', el('h1', '', title), ...(opts?.badges ?? []))
  const main = el(
    'div',
    'page-header-main stack',
    headingRow,
    opts?.subtitle ? el('p', 'muted page-header-sub', opts.subtitle) : null,
  )
  const actions = opts?.actions?.length ? el('div', 'row page-header-actions', ...opts.actions) : null
  return el('header', 'page-header', main, actions)
}

/** Token-styled loading placeholder (`role="status"`) preventing blank canvases during initial fetches. */
export function loadingState(text?: string): HTMLElement {
  const skeleton = el(
    'div',
    'stack loading-skeleton',
    el('span', 'skeleton-bar skeleton-w-40'),
    el('span', 'skeleton-bar skeleton-w-85'),
    el('span', 'skeleton-bar skeleton-w-65'),
  )
  skeleton.setAttribute('aria-hidden', 'true')
  const dot = el('span', 'loading-dot')
  dot.setAttribute('aria-hidden', 'true')
  const box = el(
    'div',
    'lifecycle-state loading-state surface-card stack',
    el('div', 'row loading-head', dot, el('span', 'muted', text || tr('正在加载…'))),
    skeleton,
  )
  box.setAttribute('role', 'status')
  box.setAttribute('aria-live', 'polite')
  return box
}

/** Token-styled in-page error callout (`role="alert"`) with actionable retry button. */
export function errorState(err: unknown, onRetry: () => void, label?: string): HTMLElement {
  const msg = err instanceof Error && err.message
    ? err.message
    : typeof err === 'string' && err.trim()
      ? err
      : tr('加载失败')
  const retryBtn = button(label || tr('重试'), () => onRetry(), RefreshCw, 'btn')
  const box = el('div', 'alert-banner alert-banner-danger lifecycle-error row', el('span', 'grow', msg), retryBtn)
  box.setAttribute('role', 'alert')
  return box
}

function noticeHost(): HTMLElement {
  const openDialogs = document.querySelectorAll<HTMLDialogElement>('dialog[open]')
  const topDialog = openDialogs.length ? openDialogs[openDialogs.length - 1] : null
  if (!topDialog) return get('notices')
  return topDialog.querySelector<HTMLElement>(':scope > .dialog-notices') || (() => {
    const box = el('div', 'dialog-notices')
    box.setAttribute('aria-live', 'polite')
    box.setAttribute('aria-atomic', 'true')
    topDialog.append(box)
    return box
  })()
}

export function notice(value: unknown) {
  const host = noticeHost()
  const n = el('div', 'toast', value instanceof Error ? value.message : String(value))
  host.append(n)
  while (host.children.length > 5) host.firstElementChild?.remove()
  setTimeout(() => n.remove(), 5000)
}

export function modal(title: string, ...content: Child[]) {
  const n = el('dialog', 'modal')
  const close = tool(tr('关闭'), X, () => n.close())
  n.setAttribute('aria-label', title)
  n.setAttribute('closedby', 'any')
  n.append(el('div', 'row heading', el('h2', 'grow', title), close), el('div', 'modal-body stack', ...content))
  n.addEventListener('close', () => {
    const toasts = [...n.querySelectorAll<HTMLElement>(':scope > .dialog-notices > .toast')]
    n.remove()
    if (toasts.length) {
      const host = noticeHost()
      for (const t of toasts) host.append(t)
      while (host.children.length > 5) host.firstElementChild?.remove()
    }
  })
  if (!('closedBy' in HTMLDialogElement.prototype)) {
    const outside = (e: PointerEvent) => {
      const r = n.getBoundingClientRect()
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom
    }
    let pressedOutside = false
    n.addEventListener('pointerdown', e => { pressedOutside = outside(e) })
    n.addEventListener('pointerup', e => { if (pressedOutside && outside(e)) n.close() })
  }
  document.body.append(n)
  n.showModal()
  return n
}

export function confirmModal(
  title: string,
  detail: string,
  label: string,
  action: () => unknown | Promise<unknown>,
  opts?: { danger?: boolean },
) {
  const error = el('p', 'error')
  const ok = button(label, async () => {
    ok.disabled = true
    try { await action(); d.close() }
    catch (e) { error.textContent = e instanceof Error ? e.message : String(e); ok.disabled = false }
  }, undefined, opts?.danger ? 'btn danger' : 'btn primary')
  const cancel = button(tr('取消'), () => d.close(), undefined, 'btn')
  const d = modal(title, el('p', '', detail), error, modalActions(ok, cancel))
  return d
}

export function popover(anchor: HTMLElement, title: string, ...content: Child[]) {
  for (const existing of document.querySelectorAll<HTMLElement>('.popup')) {
    if (existing.matches(':popover-open')) {
      try { existing.hidePopover() } catch {}
    }
    existing.remove()
  }
  const pop = el('div', 'popup stack', ...content)
  pop.popover = 'manual'
  pop.setAttribute('role', 'region')
  pop.setAttribute('aria-label', title)
  anchor.setAttribute('aria-expanded', 'true')
  document.body.append(pop)

  let cleanup: (() => void) | undefined
  let closed = false
  const dismiss = () => {
    if (closed) return
    closed = true
    cleanup?.()
    cleanup = undefined
    document.removeEventListener('pointerdown', onOutsidePointer, true)
    document.removeEventListener('keydown', onDocKeydown, true)
    anchor.removeAttribute('aria-expanded')
    if (pop.isConnected && pop.matches(':popover-open')) {
      try { pop.hidePopover() } catch {}
    }
    pop.remove()
    pop.dispatchEvent(new Event('tycho-popover-close'))
  }
  const onOutsidePointer = (e: PointerEvent) => {
    const target = e.target as Node | null
    if (!target || pop.contains(target)) return
    if (target instanceof Element && target.closest('dialog[open]')) return
    dismiss()
  }
  const onDocKeydown = (e: KeyboardEvent) => {
    if (e.key !== 'Escape' || closed) return
    if (document.querySelector('dialog[open]')) return
    e.preventDefault()
    dismiss()
    if (anchor.isConnected) anchor.focus()
  }
  const updatePos = () => {
    if (closed || !anchor.isConnected) {
      dismiss()
      return
    }
    const rect = anchor.getBoundingClientRect()
    if (rect.width === 0 && rect.height === 0) {
      dismiss()
      return
    }
    void computePosition(anchor, pop, {
      strategy: 'fixed',
      placement: 'bottom-start',
      middleware: [
        offset(6),
        flip({ padding: 8, fallbackPlacements: ['top-start', 'bottom-end', 'top-end', 'right-start', 'left-start'] }),
        shift({ padding: 8 }),
        size({
          padding: 8,
          apply({ availableHeight, availableWidth, elements }) {
            elements.floating.style.maxHeight = Math.min(580, Math.max(160, Math.floor(availableHeight))) + 'px'
            elements.floating.style.maxWidth = Math.min(440, Math.max(180, Math.floor(availableWidth))) + 'px'
          },
        }),
      ],
    }).then(({ x, y }) => {
      if (closed || !pop.isConnected) return
      pop.style.left = Math.round(x) + 'px'
      pop.style.top = Math.round(y) + 'px'
    })
  }

  pop.addEventListener('toggle', () => {
    if (!pop.matches(':popover-open')) dismiss()
  })

  pop.showPopover()
  cleanup = autoUpdate(anchor, pop, updatePos, {
    ancestorScroll: true,
    ancestorResize: true,
    elementResize: true,
  })
  document.addEventListener('pointerdown', onOutsidePointer, true)
  document.addEventListener('keydown', onDocKeydown, true)
  pop.querySelector<HTMLElement>('[autofocus], input:not([disabled]), button:not([disabled]), select')?.focus()
  return pop
}

let uiSeq = 0

/** Accessible Fluent 2 pill switch wrapping a real `<input type="checkbox" role="switch">`. */
export function toggleSwitch(
  label: string,
  checked: boolean,
  onChange: (checked: boolean) => void | Promise<void>,
  opts?: { desc?: string; disabled?: boolean },
): HTMLLabelElement {
  const box = el('input', 'toggle-switch-input')
  box.type = 'checkbox'
  box.setAttribute('role', 'switch')
  box.checked = checked
  if (opts?.disabled) box.disabled = true
  if (label) box.setAttribute('aria-label', label)
  let descEl: HTMLElement | null = null
  if (opts?.desc) {
    const id = `tycho-sw-desc-${++uiSeq}`
    descEl = el('small', 'toggle-switch-desc muted', opts.desc)
    descEl.id = id
    box.setAttribute('aria-describedby', id)
  }
  const textWrap = (label || descEl) ? el('span', 'toggle-switch-text', label ? el('span', 'toggle-switch-label', label) : null, descEl) : null
  const wrap = el('label', 'toggle-switch', textWrap, box)
  box.addEventListener('change', async () => {
    const next = box.checked, res = onChange(next)
    if (res && typeof (res as Promise<void>).then === 'function') {
      box.disabled = true
      try { await res } catch (err) { box.checked = !next; notice(err) } finally { box.disabled = Boolean(opts?.disabled) }
    }
  })
  return wrap
}

/** Apple Settings / Linear horizontal setting row: label + muted description left, compact control right. */
export function settingRow(label: string, control: Node, opts?: { desc?: string; badge?: Node }): HTMLDivElement {
  if (control instanceof HTMLElement) {
    const target = control.matches('input,select,textarea') ? control
      : control.matches('.toggle-switch') ? control.querySelector<HTMLInputElement>('input[type="checkbox"]') : null
    if (target && !target.getAttribute('aria-label')) target.setAttribute('aria-label', label)
  }
  const title = el('div', 'setting-row-title', el('span', '', label), opts?.badge || null)
  const main = el('div', 'setting-row-main', title, opts?.desc ? el('small', 'setting-row-desc muted', opts.desc) : null)
  return el('div', 'setting-row', main, el('div', 'setting-row-control', control))
}

/** Fluent 2 settings card grouping divider-separated `.setting-row` items. */
export function settingsGroup(...rows: Node[]): HTMLDivElement {
  return el('div', 'settings-group', ...rows)
}

/** Compact sticky-header Fluent 2 data table with `tabular-nums` alignment and narrow horizontal scroll. */
export function dataTable(headers: DataTableHeader[], rows: Node[][], opts?: { empty?: string; className?: string }): HTMLDivElement {
  const cols = headers.map(h => (typeof h === 'string' ? { label: h } : h))
  const colCls = (c: { align?: 'left' | 'right' | 'center'; className?: string }) =>
    [c.align === 'right' ? 'col-align-right' : c.align === 'center' ? 'col-align-center' : '', c.className || ''].filter(Boolean).join(' ')
  const thead = el('thead', '', el('tr', '', ...cols.map(c => { const th = el('th', colCls(c), c.label); th.setAttribute('scope', 'col'); return th })))
  const tbody = el('tbody')
  if (!rows.length) {
    const td = el('td', '', el('span', 'muted', opts?.empty || tr('暂无数据')))
    td.colSpan = Math.max(1, cols.length)
    tbody.append(el('tr', 'data-table-empty', td))
  } else {
    for (const cells of rows) {
      tbody.append(el('tr', '', ...cols.map((c, i) => el('td', colCls(c), cells[i] instanceof Node ? cells[i] : ''))))
    }
  }
  const wrap = el('div', ['table-wrap', opts?.className || ''].filter(Boolean).join(' '), el('table', 'data-table', thead, tbody))
  wrap.tabIndex = 0
  return wrap
}

type DeleteImpactScope = {
  topics?: number; files?: number; imBindings?: number; imSources?: number
  detachedWikis?: Array<{ id: string; name: string }> | number
  blockers?: { inflight?: number; runningOperations?: number; unconfirmedTransfers?: number }
}
type DeleteImpact = DeleteImpactScope & { subprojects?: Array<{ id: string; name: string }>; withSubprojects?: DeleteImpactScope }

/** Typed-name confirmation modal for permanently deleting a project (`POST /api/project/delete`). */
export async function deleteProjectModal(ctx: Context, project: Project, onDeleted?: () => void): Promise<void> {
  const body = el('div', 'stack', loadingState())
  const win = modal(tr('永久删除项目'), body)
  const localSubs: Project[] = [], q = [project.id], seen = new Set([project.id])
  while (q.length) {
    const cur = q.shift()!
    for (const p of ctx.state.projects) if (p.parent === cur && !seen.has(p.id)) { seen.add(p.id); localSubs.push(p); q.push(p.id) }
  }
  const localTopics = ctx.state.topics.filter(t => seen.has(t.project)).length
  let impact: DeleteImpact = { subprojects: localSubs.map(s => ({ id: s.id, name: s.name })), topics: localTopics }
  try {
    const res = await ctx.api<DeleteImpact>('/api/project/delete-impact?id=' + encodeURIComponent(project.id))
    if (res && typeof res === 'object') impact = { ...impact, ...res }
  } catch { /* fallback to local counts; server 409 enforces exact checks */ }
  if (!win.open) return

  let subList = Array.isArray(impact.subprojects) ? impact.subprojects : localSubs.map(s => ({ id: s.id, name: s.name }))
  const scope: DeleteImpactScope = subList.length > 0 && impact.withSubprojects ? impact.withSubprojects : impact
  let imBindings = scope.imBindings ?? 0, imSources = scope.imSources ?? 0
  const wikiCount = Array.isArray(scope.detachedWikis) ? scope.detachedWikis.length : (scope.detachedWikis ?? 0)
  const blk = scope.blockers ?? {}
  const hasBlockers = (blk.inflight ?? 0) > 0 || (blk.runningOperations ?? 0) > 0 || (blk.unconfirmedTransfers ?? 0) > 0
  const stat = (l: string, v: number) => el('div', 'delete-impact-stat', el('small', 'muted', l), el('b', '', String(v)))
  const statsGrid = el(
    'div', 'delete-impact-grid',
    stat(tr('子项目'), subList.length), stat(tr('对话'), scope.topics ?? localTopics),
    stat(tr('附件'), scope.files ?? 0), stat(tr('外部绑定'), imBindings + imSources),
    wikiCount > 0 ? stat(tr('关联知识库（仅解除）'), wikiCount) : null,
  )
  const safetyNote = el('div', 'alert-banner alert-banner-info stack', el('b', '', tr('不会删除本地代码目录和 Git 知识库')), el('small', '', tr('仅永久删除 Tycho 数据库记录、对话历史与已上传附件；不会删除本地代码目录、Git 知识库和原生工具本地记录。')))
  const blockerBanner = hasBlockers
    ? el('div', 'alert-banner alert-banner-danger stack', el('b', '', tr('该项目存在进行中的任务，请先停止后再删除')), el('small', 'tabular', tr('进行中回合 {0} · 跨机操作 {1} · 未确认移交 {2}', blk.inflight ?? 0, blk.runningOperations ?? 0, blk.unconfirmedTransfers ?? 0)))
    : null
  const checksWrap = el('div', 'stack')
  let subCheck: HTMLInputElement | null = null, imCheck: HTMLInputElement | null = null, submitting = false
  const confirmInput = input('', tr('输入项目名称以确认'), true)
  confirmInput.autocomplete = 'off'
  const errEl = el('p', 'error')
  const submitBtn = el('button', 'btn danger', icon(Trash2, 15), tr('确认永久删除'))
  submitBtn.type = 'submit'; submitBtn.disabled = true
  const syncSubmit = () => {
    submitBtn.disabled = submitting || hasBlockers || confirmInput.value.trim() !== project.name || Boolean(subCheck && !subCheck.checked) || Boolean(imCheck && !imCheck.checked)
  }
  const ensureSub = (n: number) => {
    if (subCheck || n <= 0) return
    subCheck = el('input'); subCheck.type = 'checkbox'; subCheck.onchange = syncSubmit
    checksWrap.append(el('label', 'check-row', subCheck, tr('同时永久删除 {0} 个子项目及其全部数据', n)))
  }
  const ensureIm = (b: number, s: number) => {
    if (imCheck || (b <= 0 && s <= 0)) return
    imCheck = el('input'); imCheck.type = 'checkbox'; imCheck.onchange = syncSubmit
    checksWrap.append(el('label', 'check-row', imCheck, tr('同时解除 {0} 条外部聊天绑定并撤销 {1} 个事件来源', b, s)))
  }
  ensureSub(subList.length); ensureIm(imBindings, imSources)
  confirmInput.oninput = syncSubmit
  const form = el('form', 'stack', statsGrid, safetyNote, blockerBanner, checksWrap, field(tr('请输入项目名称「{0}」以确认永久删除', project.name), confirmInput), errEl, modalActions(submitBtn, button(tr('取消'), () => win.close(), undefined, 'btn')))
  form.onsubmit = async e => {
    e.preventDefault()
    if (submitBtn.disabled) return
    submitting = true; errEl.textContent = ''; syncSubmit()
    try {
      await ctx.api('/api/project/delete', { id: project.id, confirmName: confirmInput.value.trim(), includeSubprojects: Boolean(subCheck?.checked), cascadeIm: Boolean(imCheck?.checked) })
      win.close()
      notice(tr('已永久删除项目「{0}」', project.name))
      const deletedSet = new Set([project.id, ...subList.map(s => s.id)])
      const wasActive = Boolean(ctx.project && deletedSet.has(ctx.project.id))
      await ctx.refresh()
      if (onDeleted) onDeleted()
      else if (wasActive) {
        const next = ctx.state.projects.find(p => !p.archived && !deletedSet.has(p.id))
        ctx.navigate(next?.id || '', undefined, next ? 'chat' : 'overview')
      }
    } catch (ex) {
      const err = ex as Error & { status?: number; code?: string; detail?: Record<string, unknown> }
      if (err.status === 409 && err.code === 'HAS_SUBPROJECTS') {
        const subs = Array.isArray(err.detail?.subprojects) ? err.detail.subprojects as Array<{ id: string; name: string }> : []
        if (subs.length) subList = subs
        ensureSub(Math.max(1, subList.length))
      } else if (err.status === 409 && err.code === 'IM_BINDING_ACTIVE') {
        imBindings = Number(err.detail?.bindings ?? imBindings) || 0
        imSources = Number(err.detail?.sources ?? imSources) || 0
        ensureIm(imBindings || 1, imSources)
      }
      errEl.textContent = err.message; submitting = false; syncSubmit()
    }
  }
  body.replaceChildren(form)
  confirmInput.focus()
}
