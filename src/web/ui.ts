import { autoUpdate, computePosition, flip, offset, shift, size } from '@floating-ui/dom'
import { Check, Copy, createElement, RefreshCw, X, type IconNode } from 'lucide'
import { tr } from './i18n.ts'

export type Child = string | Node | undefined | null | false
export type StatusTone = 'neutral' | 'info' | 'success' | 'warning' | 'danger'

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

export function notice(value: unknown) {
  const openDialogs = document.querySelectorAll<HTMLDialogElement>('dialog[open]')
  const topDialog = openDialogs.length ? openDialogs[openDialogs.length - 1] : null
  let host: HTMLElement = get('notices')
  if (topDialog) {
    host = topDialog.querySelector<HTMLElement>(':scope > .dialog-notices') || (() => {
      const box = el('div', 'dialog-notices')
      box.setAttribute('aria-live', 'polite')
      box.setAttribute('aria-atomic', 'true')
      topDialog.append(box)
      return box
    })()
  }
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
  n.addEventListener('close', () => n.remove())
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
