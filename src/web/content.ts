import { Check, ChevronLeft, ChevronRight, Code2, Copy, Download, FileText, Maximize2, Minimize2 } from 'lucide'
import { marked } from 'marked'
import DOMPurify from 'dompurify'
import type { FileRef } from '../contracts/api.ts'
import { tr } from './i18n.ts'
import { button, el, icon, modal, notice, tool } from './ui.ts'

export type MarkdownOptions = {
  /** Handle relative links (e.g. `./setup.md`) and `[[wikilinks]]` inside Wiki surfaces. */
  onWikiLink?: (target: string, kind: 'link' | 'wikilink') => void
}

export const fileUrl = (f: FileRef) => '/api/file?id=' + encodeURIComponent(f.path)
export const fileInlineUrl = (f: FileRef) => '/api/file?id=' + encodeURIComponent(f.path) + '&inline=1'

export function documentLink(f: FileRef, gallery?: FileRef[], index?: number) {
  const b = button(f.name, () => preview(f, gallery, index), FileText, 'attachment')
  b.replaceChildren(icon(FileText), el('span', 'clip', f.name))
  b.title = tr('预览 ') + f.name
  return b
}

export function copyButton(text: () => string) {
  return tool(tr('复制'), Copy, async e => {
    const btn = e.currentTarget as HTMLElement
    try {
      await navigator.clipboard.writeText(text())
      btn.replaceChildren(icon(Check, 15))
      setTimeout(() => btn.replaceChildren(icon(Copy, 15)), 1500)
    } catch { notice(tr('未能复制，请选中文字后复制。')) }
  })
}

type MathToken = { block: boolean; tex: string }
const MATH_SYMS: Record<string, string> = {
  alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', epsilon: 'ε', varepsilon: 'ε', zeta: 'ζ', eta: 'η', theta: 'θ', lambda: 'λ',
  mu: 'μ', nu: 'ν', xi: 'ξ', pi: 'π', rho: 'ρ', sigma: 'σ', tau: 'τ', phi: 'φ', varphi: 'φ', chi: 'χ', psi: 'ψ', omega: 'ω',
  Gamma: 'Γ', Delta: 'Δ', Theta: 'Θ', Lambda: 'Λ', Pi: 'Π', Sigma: 'Σ', Phi: 'Φ', Psi: 'Ψ', Omega: 'Ω',
  sum: '∑', prod: '∏', int: '∫', infty: '∞', pm: '±', mp: '∓', times: '×', cdot: '·', div: '÷',
  le: '≤', leq: '≤', ge: '≥', geq: '≥', ne: '≠', neq: '≠', approx: '≈', equiv: '≡', sim: '∼',
  to: '→', rightarrow: '→', leftarrow: '←', leftrightarrow: '↔', Rightarrow: '⇒', Leftarrow: '⇐', Leftrightarrow: '⇔',
  in: '∈', notin: '∉', subset: '⊂', subseteq: '⊆', cup: '∪', cap: '∩', forall: '∀', exists: '∃', partial: '∂', nabla: '∇',
  ldots: '…', cdots: '⋯', quad: ' ', qquad: '  ', ',': ' ', ';': ' ',
}

function extractMath(src: string) {
  const nonce = Math.random().toString(36).slice(2, 10)
  const tokens: MathToken[] = []
  const rx = /(^|\n)(`{3,}|~{3,})[^\n]*\n[\s\S]*?\n\2[ \t]*(?=\n|$)|(`+)(?:(?!\3)[\s\S])+?\3|\\\$|\$\$([\s\S]+?)\$\$|(?<![\\$])\$(?!\s)((?:\\.|[^$\\\n])+?)(?<!\s)\$(?![0-9$])/g
  const masked = src.replace(rx, (m, _l, _f, _ic, blk, inl) => {
    if (blk !== undefined) {
      const id = tokens.push({ block: true, tex: blk.trim() }) - 1
      return `\n\n@@TM${nonce}_${id}@@\n\n`
    }
    if (inl !== undefined) {
      const id = tokens.push({ block: false, tex: inl.trim() }) - 1
      return `@@TM${nonce}_${id}@@`
    }
    return m
  })
  return { masked, nonce, tokens }
}

function readGroup(s: string, i: number): [string, number] {
  while (i < s.length && s[i] === ' ') i++
  if (s[i] === '{') {
    let depth = 1, j = i + 1
    while (j < s.length && depth > 0) { if (s[j] === '{') depth++; else if (s[j] === '}') depth--; j++ }
    return [s.slice(i + 1, Math.max(i + 1, j - 1)), j]
  }
  if (s[i] === '\\') {
    const m = s.slice(i + 1).match(/^[a-zA-Z]+|./)
    const end = i + 1 + (m ? m[0].length : 0)
    return [s.slice(i, end), end]
  }
  return [s[i] || '', i + 1]
}

function appendMath(out: HTMLElement, tex: string) {
  let i = 0
  const pushText = (t: string) => { if (t) out.append(document.createTextNode(t)) }
  while (i < tex.length) {
    const ch = tex[i]
    if (ch === '^' || ch === '_') {
      const [arg, next] = readGroup(tex, i + 1)
      const node = el(ch === '^' ? 'sup' : 'sub')
      appendMath(node, arg)
      out.append(node)
      i = next; continue
    }
    if (ch === '\\') {
      const m = tex.slice(i + 1).match(/^[a-zA-Z]+|./)
      const cmd = m ? m[0] : ''
      i += 1 + cmd.length
      if (cmd === 'frac' || cmd === 'dfrac' || cmd === 'tfrac') {
        const [num, i1] = readGroup(tex, i), [den, i2] = readGroup(tex, i1)
        const nEl = el('span', 'math-num'), dEl = el('span', 'math-den')
        appendMath(nEl, num); appendMath(dEl, den)
        out.append(el('span', 'math-frac', nEl, dEl))
        i = i2
      } else if (cmd === 'sqrt') {
        const [rad, next] = readGroup(tex, i)
        const inner = el('span', 'math-rad')
        appendMath(inner, rad)
        out.append(el('span', 'math-sqrt', '√', inner))
        i = next
      } else if (cmd === 'text' || cmd === 'mathrm' || cmd === 'mathbf') {
        const [txt, next] = readGroup(tex, i)
        out.append(el('span', cmd === 'mathbf' ? 'math-bf' : 'math-rm', txt))
        i = next
      } else if (cmd === 'left' || cmd === 'right') {
        continue
      } else if (Object.hasOwn(MATH_SYMS, cmd)) {
        pushText(MATH_SYMS[cmd])
      } else pushText(cmd)
      continue
    }
    if (ch === '{' || ch === '}') { i++; continue }
    pushText(ch); i++
  }
}

function renderMathNode(token: MathToken) {
  const node = el(token.block ? 'div' : 'span', token.block ? 'math-block' : 'math-inline')
  node.setAttribute('role', 'math')
  node.setAttribute('aria-label', token.tex)
  node.title = token.tex
  appendMath(node, token.tex)
  return node
}

export function parseMermaidFlowchart(source: string) {
  const edges: { a: string; b: string; label: string; dashed?: boolean }[] = []
  const labels = new Map<string, string>()
  let direction: 'LR' | 'RL' | 'TD' | 'BT' = 'LR'
  const dirMatch = source.match(/^\s*(?:graph|flowchart)\s+(TB|TD|BT|RL|LR)\b/im)
  if (dirMatch) {
    const d = dirMatch[1].toUpperCase()
    direction = d === 'TB' ? 'TD' : (d as 'LR' | 'RL' | 'TD' | 'BT')
  }
  const parseNode = (raw: string) => {
    const m = raw.trim().match(/^([A-Za-z0-9_-]+)(?:\[\s*"?([^"\]]+)"?\s*]|\(\s*"?([^")]+)"?\s*\)|\{\s*"?([^"}]+)"?\s*\})?$/)
    if (!m) return null
    const id = m[1], lbl = (m[2] || m[3] || m[4] || labels.get(id) || id).trim()
    labels.set(id, lbl)
    return id
  }
  const statements: string[] = []
  for (const rawLine of source.split(/\r?\n/)) {
    const trimmed = rawLine.trim()
    if (!trimmed || trimmed.startsWith('%%')) continue
    let buf = '', inQuote = false
    for (const ch of trimmed) {
      if (ch === '"') inQuote = !inQuote
      if (ch === ';' && !inQuote) { statements.push(buf.trim()); buf = '' }
      else buf += ch
    }
    if (buf.trim()) statements.push(buf.trim())
  }
  const edgeToken = /\s*(-->|==>|-.->|---)\s*(?:\|([^|]+)\|\s*)?/g
  for (const raw of statements) {
    const line = raw.replace(/^(?:graph|flowchart)\s+(?:TB|TD|BT|RL|LR)\b\s*/i, '').trim()
    if (!line || /^(%%|graph\b|flowchart\b|subgraph\b|end\b|classDef\b|style\b|direction\b)/i.test(line)) continue
    const matches = [...line.matchAll(edgeToken)]
    if (!matches.length) continue
    let cursor = 0
    const parts: string[] = []
    const ops: { arrow: string; label: string }[] = []
    for (const m of matches) {
      parts.push(line.slice(cursor, m.index ?? 0).trim())
      ops.push({ arrow: m[1], label: (m[2] || '').trim() })
      cursor = (m.index ?? 0) + m[0].length
    }
    parts.push(line.slice(cursor).trim())
    for (let i = 0; i < ops.length; i++) {
      const a = parseNode(parts[i]), b = parseNode(parts[i + 1])
      if (a && b) edges.push({ a, b, label: ops[i].label, dashed: ops[i].arrow === '-.->' })
    }
  }
  return { edges, labels, direction }
}

let mermaidMarkerSeq = 0
function renderMermaidSvg(source: string): SVGSVGElement | null {
  if (/^\s*(?:sequenceDiagram|stateDiagram|erDiagram|classDiagram|gantt|pie|gitGraph|mindmap|timeline)\b/im.test(source)) {
    return null
  }
  const { edges, labels, direction } = parseMermaidFlowchart(source)
  const ids = [...labels.keys()]
  if (!edges.length || ids.length > 14) return null

  // Compute topological layers (BFS from roots) for clean directional layout
  const indeg = new Map<string, number>(ids.map(id => [id, 0]))
  const adj = new Map<string, string[]>(ids.map(id => [id, []]))
  for (const e of edges) {
    adj.get(e.a)?.push(e.b)
    indeg.set(e.b, (indeg.get(e.b) ?? 0) + 1)
  }
  const depth = new Map<string, number>()
  const queue = ids.filter(id => (indeg.get(id) ?? 0) === 0)
  if (!queue.length) queue.push(ids[0])
  for (const r of queue) depth.set(r, 0)
  while (queue.length) {
    const u = queue.shift()!
    const d = depth.get(u) ?? 0
    for (const v of adj.get(u) || []) {
      if (!depth.has(v)) {
        depth.set(v, Math.min(d + 1, ids.length))
        queue.push(v)
      }
    }
  }
  for (const id of ids) if (!depth.has(id)) depth.set(id, 0)

  const buckets = new Map<number, string[]>()
  for (const id of ids) {
    const d = depth.get(id) ?? 0
    if (!buckets.has(d)) buckets.set(d, [])
    buckets.get(d)!.push(id)
  }
  const layerKeys = [...buckets.keys()].sort((a, b) => a - b)
  if (direction === 'RL' || direction === 'BT') layerKeys.reverse()

  const horizontal = direction === 'LR' || direction === 'RL'
  const labelPixelWidth = (s: string) => {
    let px = 0
    for (const ch of s) px += /[\u2e80-\uffff]/.test(ch) ? 12 : 7
    return px
  }
  const maxLabelPx = Math.max(0, ...edges.map(e => e.label ? labelPixelWidth(e.label.slice(0, 22)) : 0))
  const boxW = 148, boxH = 38, pad = 20
  const gapX = maxLabelPx > 0 ? Math.max(108, Math.min(200, maxLabelPx + 42)) : 64
  const gapY = maxLabelPx > 0 ? 52 : 38
  const maxPerLayer = Math.max(...layerKeys.map(k => buckets.get(k)!.length))
  const pos = new Map<string, { x: number; y: number }>()
  layerKeys.forEach((k, li) => {
    const list = buckets.get(k)!
    list.forEach((id, si) => {
      if (horizontal) {
        const totalH = list.length * boxH + (list.length - 1) * gapY
        const maxH = maxPerLayer * boxH + (maxPerLayer - 1) * gapY
        const offsetY = (maxH - totalH) / 2
        pos.set(id, { x: pad + li * (boxW + gapX), y: pad + offsetY + si * (boxH + gapY) })
      } else {
        const totalW = list.length * boxW + (list.length - 1) * gapX
        const maxW = maxPerLayer * boxW + (maxPerLayer - 1) * gapX
        const offsetX = (maxW - totalW) / 2
        pos.set(id, { x: pad + offsetX + si * (boxW + gapX), y: pad + li * (boxH + gapY) })
      }
    })
  })
  const w = horizontal
    ? pad * 2 + layerKeys.length * boxW + Math.max(0, layerKeys.length - 1) * gapX
    : pad * 2 + maxPerLayer * boxW + Math.max(0, maxPerLayer - 1) * gapX
  const h = horizontal
    ? pad * 2 + maxPerLayer * boxH + Math.max(0, maxPerLayer - 1) * gapY
    : pad * 2 + layerKeys.length * boxH + Math.max(0, layerKeys.length - 1) * gapY

  const ns = 'http://www.w3.org/2000/svg'
  const mk = (tag: string, attrs: Record<string, string | number>) => {
    const n = document.createElementNS(ns, tag)
    for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v))
    return n
  }
  const markerId = 'tycho-m-arrow-' + (++mermaidMarkerSeq)
  const svg = mk('svg', {
    class: 'mermaid-svg',
    viewBox: `0 0 ${w} ${h}`,
    width: w,
    height: h,
    role: 'img',
    'aria-label': tr('Mermaid 图表'),
  }) as SVGSVGElement
  const defs = mk('defs', {})
  const marker = mk('marker', {
    id: markerId,
    viewBox: '0 0 10 10',
    refX: 9,
    refY: 5,
    markerWidth: 6,
    markerHeight: 6,
    orient: 'auto-start-reverse',
  })
  marker.append(mk('path', { d: 'M 0 1 L 10 5 L 0 9 z', class: 'mermaid-arrow' }))
  defs.append(marker)
  svg.append(defs)

  // Clip straight segment to rectangle boundary so arrowheads meet node edges cleanly
  const edgePoint = (from: { x: number; y: number }, to: { x: number; y: number }) => {
    const cx1 = from.x + boxW / 2, cy1 = from.y + boxH / 2
    const cx2 = to.x + boxW / 2, cy2 = to.y + boxH / 2
    const dx = cx2 - cx1, dy = cy2 - cy1
    if (dx === 0 && dy === 0) return { x1: cx1, y1: cy1, x2: cx2, y2: cy2 }
    const s1 = Math.min(
      dx !== 0 ? (boxW / 2 + 2) / Math.abs(dx) : Infinity,
      dy !== 0 ? (boxH / 2 + 2) / Math.abs(dy) : Infinity,
    )
    const s2 = Math.min(
      dx !== 0 ? (boxW / 2 + 4) / Math.abs(dx) : Infinity,
      dy !== 0 ? (boxH / 2 + 4) / Math.abs(dy) : Infinity,
    )
    return {
      x1: cx1 + dx * Math.min(0.45, s1),
      y1: cy1 + dy * Math.min(0.45, s1),
      x2: cx2 - dx * Math.min(0.45, s2),
      y2: cy2 - dy * Math.min(0.45, s2),
    }
  }

  for (const e of edges) {
    const p1 = pos.get(e.a)!, p2 = pos.get(e.b)!
    const seg = edgePoint(p1, p2)
    const lineAttrs: Record<string, string | number> = {
      x1: seg.x1, y1: seg.y1, x2: seg.x2, y2: seg.y2,
      class: 'mermaid-edge',
      'marker-end': `url(#${markerId})`,
    }
    if (e.dashed) lineAttrs['stroke-dasharray'] = '4 3'
    svg.append(mk('line', lineAttrs))
    if (e.label) {
      const txt = e.label.slice(0, 22)
      const mx = (seg.x1 + seg.x2) / 2, my = (seg.y1 + seg.y2) / 2
      const pillW = labelPixelWidth(txt) + 12, pillH = 18
      svg.append(mk('rect', { x: mx - pillW / 2, y: my - pillH / 2 - 2, width: pillW, height: pillH, rx: 4, class: 'mermaid-edge-bg' }))
      const t = mk('text', { x: mx, y: my + 2, 'text-anchor': 'middle', class: 'mermaid-edge-label' })
      t.textContent = txt
      svg.append(t)
    }
  }
  for (const id of ids) {
    const p = pos.get(id)!
    svg.append(mk('rect', { x: p.x, y: p.y, width: boxW, height: boxH, rx: 6, class: 'mermaid-node' }))
    const t = mk('text', { x: p.x + boxW / 2, y: p.y + boxH / 2 + 4, 'text-anchor': 'middle', class: 'mermaid-node-label' })
    const lbl = labels.get(id)!
    t.textContent = lbl.length > 18 ? lbl.slice(0, 17) + '…' : lbl
    svg.append(t)
  }
  return svg
}

function renderMermaidCard(source: string) {
  const card = el('div', 'mermaid-card')
  const svg = renderMermaidSvg(source)
  let expanded = false
  let showSrc = !svg
  const code = el('pre', 'mermaid-src', el('code', '', source))
  code.hidden = !showSrc
  const srcBtn = svg
    ? button(tr('显示源码'), () => {
        showSrc = !showSrc
        code.hidden = !showSrc
        srcBtn!.replaceChildren(icon(Code2, 14), showSrc ? tr('隐藏源码') : tr('显示源码'))
      }, Code2, 'btn mermaid-src-toggle')
    : null
  const toggle = button(tr('展开'), () => {
    expanded = !expanded
    card.classList.toggle('expanded', expanded)
    if (expanded && svg) { showSrc = true; code.hidden = false; srcBtn?.replaceChildren(icon(Code2, 14), tr('隐藏源码')) }
    toggle.replaceChildren(icon(expanded ? Minimize2 : Maximize2, 14), expanded ? tr('收起') : tr('展开'))
  }, Maximize2, 'btn mermaid-toggle')
  const head = el('div', 'row mermaid-head', el('span', 'mermaid-badge', 'Mermaid'), el('span', 'grow'), srcBtn, toggle, copyButton(() => source))
  const canvas = svg ? el('div', 'mermaid-stage', svg) : el('p', 'mermaid-fallback muted', tr('暂不支持该 Mermaid 图表类型的图形渲染，已显示源码。'))
  card.append(head, canvas, code)
  return card
}

export function markdown(host: HTMLElement, text: string, opts?: MarkdownOptions) {
  const { masked, nonce, tokens } = extractMath(text)
  const fragment = DOMPurify.sanitize(marked.parse(masked, { async: false }), {
    RETURN_DOM_FRAGMENT: true,
    ALLOWED_TAGS: ['p', 'br', 'hr', 'strong', 'em', 'del', 'ul', 'ol', 'li', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'table', 'thead', 'tbody', 'tr', 'th', 'td', 'blockquote', 'code', 'pre', 'a', 'sub', 'sup', 'kbd'],
    ALLOWED_ATTR: ['href', 'title', 'start', 'align', 'class'],
    ALLOW_DATA_ATTR: false,
    ALLOW_ARIA_ATTR: false,
  })
  if (!fragment) { host.textContent = text; return }
  for (const node of fragment.querySelectorAll('[class]')) {
    if (node.tagName !== 'CODE' || !/^language-[\w-]+$/.test(node.className)) node.removeAttribute('class')
  }
  for (const a of fragment.querySelectorAll('a')) {
    const href = (a.getAttribute('href') || '').trim()
    if (/^(https?:\/\/|mailto:)/i.test(href)) {
      a.rel = 'noopener noreferrer'
      a.target = '_blank'
    } else if (opts?.onWikiLink && href && !/^(javascript|data|vbscript):/i.test(href)) {
      a.classList.add('wiki-link')
      a.addEventListener('click', ev => {
        ev.preventDefault()
        opts.onWikiLink!(href, 'link')
      })
    } else {
      a.removeAttribute('href')
    }
  }
  for (const pre of [...fragment.querySelectorAll('pre')]) {
    const code = pre.querySelector('code.language-mermaid')
    if (code) {
      pre.replaceWith(renderMermaidCard(code.textContent || ''))
      continue
    }
    const rawCode = pre.querySelector('code')?.textContent ?? pre.textContent ?? ''
    const copy = copyButton(() => rawCode)
    copy.classList.add('code-copy')
    pre.prepend(copy)
  }
  for (const table of fragment.querySelectorAll('table')) {
    const wrap = el('div', 'table-wrap')
    table.replaceWith(wrap)
    wrap.append(table)
  }
  if (tokens.length) {
    const tokenRx = new RegExp(`@@TM${nonce}_(\\d+)@@`, 'g')
    const walker = document.createTreeWalker(fragment, NodeFilter.SHOW_TEXT)
    const nodes: Text[] = []
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const parent = n.parentElement
      if (parent && parent.closest('pre,code,.mermaid-card')) continue
      if (n.textContent && n.textContent.includes(`@@TM${nonce}_`)) nodes.push(n as Text)
    }
    for (const tn of nodes) {
      const raw = tn.textContent || ''
      const out = document.createDocumentFragment()
      let last = 0
      for (const m of raw.matchAll(tokenRx)) {
        const pos = m.index ?? 0
        if (pos > last) out.append(document.createTextNode(raw.slice(last, pos)))
        const tok = tokens[Number(m[1])]
        if (tok) out.append(renderMathNode(tok))
        last = pos + m[0].length
      }
      if (last < raw.length) out.append(document.createTextNode(raw.slice(last)))
      tn.replaceWith(out)
    }
  }
  if (opts?.onWikiLink) {
    const wikiRx = /\[\[([^[\]|]+)(?:\|([^[\]]+))?\]\]/g
    const walker = document.createTreeWalker(fragment, NodeFilter.SHOW_TEXT)
    const textNodes: Text[] = []
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const parent = n.parentElement
      if (parent && parent.closest('pre,code,a,button,.mermaid-card,.math-inline,.math-block')) continue
      if (n.textContent && n.textContent.includes('[[')) textNodes.push(n as Text)
    }
    for (const tn of textNodes) {
      const raw = tn.textContent || ''
      const out = document.createDocumentFragment()
      let last = 0
      for (const m of raw.matchAll(wikiRx)) {
        const pos = m.index ?? 0
        if (pos > last) out.append(document.createTextNode(raw.slice(last, pos)))
        const target = m[1].trim()
        const label = (m[2] || m[1]).trim()
        const link = el('a', 'link wiki-link', label)
        link.href = '#'
        link.addEventListener('click', ev => {
          ev.preventDefault()
          opts.onWikiLink!(target, 'wikilink')
        })
        out.append(link)
        last = pos + m[0].length
      }
      if (last < raw.length) out.append(document.createTextNode(raw.slice(last)))
      tn.replaceWith(out)
    }
  }
  host.replaceChildren(fragment)
}

export function download(f: FileRef) {
  const a = el('a', 'btn row', icon(Download), tr('下载'))
  a.href = fileUrl(f)
  a.download = f.name
  return a
}

export async function preview(f: FileRef, gallery?: FileRef[], startIndex?: number) {
  const list = gallery?.length ? gallery : [f]
  let idx = startIndex != null && startIndex >= 0 && startIndex < list.length ? startIndex : Math.max(0, list.findIndex(x => x.path === f.path))
  let currentUri = '', currentText = '', abort: AbortController | undefined
  const area = el('div', 'preview', tr('正在读取…'))
  const counter = el('small', 'muted tabular')
  const prevBtn = tool(tr('上一个附件'), ChevronLeft, () => void show(idx - 1))
  const nextBtn = tool(tr('下一个附件'), ChevronRight, () => void show(idx + 1))
  const copyBtn = button(tr('复制内容'), async () => {
    try { await navigator.clipboard.writeText(currentText); notice(tr('已复制内容')) }
    catch { notice(tr('未能复制，请选中文字后复制。')) }
  }, Copy, 'btn')
  copyBtn.hidden = true
  const openPdf = el('a', 'btn row', tr('在浏览器中预览 PDF'))
  openPdf.target = '_blank'; openPdf.rel = 'noopener noreferrer'; openPdf.hidden = true
  const dlSlot = el('span')
  const footer = el('div', 'row lightbox-bar', prevBtn, counter, nextBtn, el('span', 'grow'), openPdf, copyBtn, dlSlot)
  const d = modal(list[idx].name, area, footer)
  d.classList.add('file-window')
  const titleEl = d.querySelector<HTMLElement>('.heading h2')!
  const revoke = () => { if (currentUri) { URL.revokeObjectURL(currentUri); currentUri = '' } }
  d.addEventListener('close', () => { abort?.abort(); revoke() })
  d.addEventListener('keydown', e => {
    if (list.length <= 1) return
    if (e.key === 'ArrowLeft') { e.preventDefault(); void show(idx - 1) }
    else if (e.key === 'ArrowRight') { e.preventDefault(); void show(idx + 1) }
  })
  async function show(target: number) {
    idx = (target + list.length) % list.length
    const item = list[idx]
    abort?.abort()
    revoke()
    currentText = ''
    copyBtn.hidden = true
    openPdf.hidden = true
    titleEl.textContent = item.name
    d.setAttribute('aria-label', item.name)
    prevBtn.hidden = nextBtn.hidden = counter.hidden = list.length <= 1
    if (list.length > 1) counter.textContent = `${idx + 1} / ${list.length}`
    dlSlot.replaceChildren(download(item))
    area.className = 'preview'
    area.replaceChildren(tr('正在读取…'))
    const ext = item.name.split('.').pop()?.toLowerCase() || ''
    if (ext === 'pdf') {
      // F-03: Use same-origin /api/file?id=...&inline=1 without empty sandbox="" so Chromium/WebView2 PDF viewer renders natively
      const inlineSrc = fileInlineUrl(item)
      const frame = el('iframe', 'preview-pdf')
      frame.title = item.name
      frame.src = inlineSrc
      openPdf.href = inlineSrc
      openPdf.hidden = false
      area.replaceChildren(frame)
      return
    }
    const ctrl = abort = new AbortController()
    try {
      const res = await fetch(fileUrl(item), { signal: ctrl.signal })
      if (!res.ok) throw new Error(tr('无法读取此文件'))
      const blob = await res.blob()
      if (ctrl.signal.aborted || !d.open) return
      const imageTypes: Record<string, string> = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif' }
      if (Object.hasOwn(imageTypes, ext)) {
        const uri = currentUri = URL.createObjectURL(blob.slice(0, blob.size, imageTypes[ext]))
        const img = el('img')
        img.alt = item.name
        img.src = uri
        area.replaceChildren(img)
        return
      }
      const text = await blob.slice(0, 512 * 1024).text()
      if (ctrl.signal.aborted || !d.open) return
      if (text.includes('\0')) { area.textContent = tr('请下载后使用本地应用查看。'); return }
      currentText = text
      copyBtn.hidden = false
      area.classList.add('markdown')
      if (['md', 'markdown'].includes(ext)) markdown(area, text)
      else {
        let source = text
        if (ext === 'json') { try { source = JSON.stringify(JSON.parse(text), null, 2) } catch {} }
        area.replaceChildren(el('pre', '', source))
      }
      if (blob.size > 512 * 1024) area.prepend(el('small', 'warning', tr('仅显示前 512 KB，可下载完整文件。')))
    } catch (e) { if (!ctrl.signal.aborted) area.textContent = (e as Error).message }
  }
  await show(idx)
}
