import { marked } from 'marked'
import DOMPurify from 'dompurify'
import type { FileRef } from '../contracts/api.ts'
import { isLocalFileHref } from './components/chat/remote-file-helpers.ts'
import { tr } from './i18n.ts'

export type MarkdownOptions = {
  onWikiLink?: (target: string, kind: 'link' | 'wikilink') => void
  onFileLink?: (href: string) => void
  resolveImageUrl?: (src: string) => string
}
export const fileUrl = (f: FileRef) => '/api/file?id=' + encodeURIComponent(f.path)
export const fileInlineUrl = (f: FileRef) => '/api/file?id=' + encodeURIComponent(f.path) + '&inline=1'

type Child = string | Node | null | false | undefined
function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', ...children: Child[]) {
  const n = document.createElement(tag)
  if (cls) n.className = cls
  for (const c of children) if (typeof c === 'string' || c instanceof Node) n.append(c)
  return n
}

const SVG_NS = 'http://www.w3.org/2000/svg'
function mkSvg(tag: string, attrs: Record<string, string | number>) {
  const n = document.createElementNS(SVG_NS, tag)
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v))
  return n
}

function glyph(pathD: string, size = 14) {
  const svg = mkSvg('svg', { viewBox: '0 0 24 24', width: size, height: size, fill: 'none', stroke: 'currentColor', 'stroke-width': 1.75, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' })
  for (const d of pathD.split('|')) svg.append(mkSvg('path', { d }))
  return svg
}
const ICO_COPY = 'M8 4h10a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2z|M4 8H3a1 1 0 0 0-1 1v11a2 2 0 0 0 2 2h11a1 1 0 0 0 1-1v-1'
const ICO_CHECK = 'M20 6 9 17l-5-5'
const ICO_CODE = 'm18 16 4-4-4-4|m6 8-4 4 4 4|m14.5 4-5 16'
const ICO_MAX = 'M15 3h6v6|M9 21H3v-6|M21 3l-7 7|M3 21l7-7'
const ICO_MIN = 'M4 14h6v6|M20 10h-6V4|M14 10l7-7|M3 21l7-7'
const ICO_FILE = 'M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z|M14 2v4a2 2 0 0 0 2 2h4'

function makeCopyBtn(getText: () => string, cls = '', withLabel = false) {
  const mkIdle = (): Node[] => (withLabel ? [glyph(ICO_COPY), el('span', '', tr('复制'))] : [glyph(ICO_COPY)])
  const mkDone = (): Node[] => (withLabel ? [glyph(ICO_CHECK), el('span', '', tr('已复制'))] : [glyph(ICO_CHECK)])
  const b = el('button', cls, ...mkIdle())
  b.type = 'button'
  b.title = tr('复制')
  b.setAttribute('aria-label', tr('复制'))
  b.onclick = async () => {
    try {
      await navigator.clipboard.writeText(getText())
      b.replaceChildren(...mkDone())
      setTimeout(() => b.replaceChildren(...mkIdle()), 1500)
    } catch { /* clipboard unavailable */ }
  }
  return b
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
  const nonce = Math.random().toString(36).slice(2, 10), tokens: MathToken[] = []
  const rx = /(^|\n)(`{3,}|~{3,})[^\n]*\n[\s\S]*?\n\2[ \t]*(?=\n|$)|(`+)(?:(?!\3)[\s\S])+?\3|\\\$|\$\$([\s\S]+?)\$\$|(?<![\\$])\$(?!\s)((?:\\.|[^$\\\n])+?)(?<!\s)\$(?![0-9$])/g
  const masked = src.replace(rx, (m, _l, _f, _ic, blk, inl) => {
    if (blk !== undefined) return `\n\n@@TM${nonce}_${tokens.push({ block: true, tex: blk.trim() }) - 1}@@\n\n`
    if (inl !== undefined) return `@@TM${nonce}_${tokens.push({ block: false, tex: inl.trim() }) - 1}@@`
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
  if (s[i] === '\\') { const m = s.slice(i + 1).match(/^[a-zA-Z]+|./); const end = i + 1 + (m ? m[0].length : 0); return [s.slice(i, end), end] }
  return [s[i] || '', i + 1]
}

function appendMath(out: HTMLElement, tex: string) {
  let i = 0
  const push = (t: string) => { if (t) out.append(document.createTextNode(t)) }
  while (i < tex.length) {
    const ch = tex[i]
    if (ch === '^' || ch === '_') { const [arg, next] = readGroup(tex, i + 1), node = el(ch === '^' ? 'sup' : 'sub'); appendMath(node, arg); out.append(node); i = next; continue }
    if (ch === '\\') {
      const cmd = tex.slice(i + 1).match(/^[a-zA-Z]+|./)?.[0] || ''; i += 1 + cmd.length
      if (cmd === 'frac' || cmd === 'dfrac' || cmd === 'tfrac') {
        const [num, i1] = readGroup(tex, i), [den, i2] = readGroup(tex, i1), nEl = el('span', 'math-num'), dEl = el('span', 'math-den')
        appendMath(nEl, num); appendMath(dEl, den); out.append(el('span', 'math-frac', nEl, dEl)); i = i2
      } else if (cmd === 'sqrt') { const [rad, next] = readGroup(tex, i), inner = el('span', 'math-rad'); appendMath(inner, rad); out.append(el('span', 'math-sqrt', '√', inner)); i = next }
      else if (cmd === 'text' || cmd === 'mathrm' || cmd === 'mathbf') { const [txt, next] = readGroup(tex, i); out.append(el('span', cmd === 'mathbf' ? 'math-bf' : 'math-rm', txt)); i = next }
      else if (cmd === 'left' || cmd === 'right') continue
      else push(Object.hasOwn(MATH_SYMS, cmd) ? MATH_SYMS[cmd]! : cmd)
      continue
    }
    if (ch === '{' || ch === '}') { i++; continue }
    push(ch!); i++
  }
}

function renderMathNode(token: MathToken) {
  const node = el(token.block ? 'div' : 'span', token.block ? 'math-block' : 'math-inline')
  node.setAttribute('role', 'math'); node.setAttribute('aria-label', token.tex); node.title = token.tex
  appendMath(node, token.tex)
  return node
}

function splitMermaidStatements(source: string): string[] {
  const out: string[] = []
  for (const rawLine of source.split(/\r?\n/)) {
    const trimmed = rawLine.trim()
    if (!trimmed || trimmed.startsWith('%%')) continue
    let buf = '', inQuote = false
    for (const ch of trimmed) {
      if (ch === '"') inQuote = !inQuote
      if (ch === ';' && !inQuote) { out.push(buf.trim()); buf = '' } else buf += ch
    }
    if (buf.trim()) out.push(buf.trim())
  }
  return out
}

export function parseMermaidFlowchart(source: string) {
  const edges: { a: string; b: string; label: string; dashed?: boolean }[] = [], labels = new Map<string, string>()
  let direction: 'LR' | 'RL' | 'TD' | 'BT' = 'LR'
  const dm = source.match(/^\s*(?:graph|flowchart)\s+(TB|TD|BT|RL|LR)\b/im)
  if (dm) direction = dm[1]!.toUpperCase() === 'TB' ? 'TD' : (dm[1]!.toUpperCase() as 'LR' | 'RL' | 'TD' | 'BT')
  const parseNode = (raw: string) => {
    const m = raw.trim().match(/^([A-Za-z0-9_-]+)(?:\[\s*"?([^"\]]+)"?\s*]|\(\s*"?([^")]+)"?\s*\)|\{\s*"?([^"}]+)"?\s*\})?$/)
    if (!m) return null
    const id = m[1]!; labels.set(id, (m[2] || m[3] || m[4] || labels.get(id) || id).trim()); return id
  }
  const edgeToken = /\s*(-->|==>|-.->|---)\s*(?:\|([^|]+)\|\s*)?/g
  for (const raw of splitMermaidStatements(source)) {
    const line = raw.replace(/^(?:graph|flowchart)\s+(?:TB|TD|BT|RL|LR)\b\s*/i, '').trim()
    if (!line || /^(%%|graph\b|flowchart\b|subgraph\b|end\b|classDef\b|style\b|direction\b)/i.test(line)) continue
    const matches = [...line.matchAll(edgeToken)]; if (!matches.length) continue
    let cursor = 0; const parts: string[] = [], ops: { arrow: string; label: string }[] = []
    for (const m of matches) { parts.push(line.slice(cursor, m.index ?? 0).trim()); ops.push({ arrow: m[1]!, label: (m[2] || '').trim() }); cursor = (m.index ?? 0) + m[0].length }
    parts.push(line.slice(cursor).trim())
    for (let i = 0; i < ops.length; i++) { const a = parseNode(parts[i]!), b = parseNode(parts[i + 1]!); if (a && b) edges.push({ a, b, label: ops[i]!.label, dashed: ops[i]!.arrow === '-.->' }) }
  }
  return { edges, labels, direction }
}

let mermaidMarkerSeq = 0
function labelPx(s: string) {
  let px = 0
  for (const ch of s) px += /[\u2e80-\uffff]/.test(ch) ? 13 : /[A-ZMW@#%&]/.test(ch) ? 8.6 : /[ilI1.,:;!|()/\- ]/.test(ch) ? 4.6 : 7.4
  return Math.ceil(px)
}
function createSvgShell(w: number, h: number) {
  const markerId = 'tycho-m-arrow-' + (++mermaidMarkerSeq)
  const svg = mkSvg('svg', { class: 'mermaid-svg', viewBox: `0 0 ${w} ${h}`, width: w, height: h, role: 'img', 'aria-label': tr('Mermaid 图表') }) as SVGSVGElement
  const defs = mkSvg('defs', {}), marker = mkSvg('marker', { id: markerId, viewBox: '0 0 10 10', refX: 9, refY: 5, markerWidth: 6, markerHeight: 6, orient: 'auto-start-reverse' })
  marker.append(mkSvg('path', { d: 'M 0 1 L 10 5 L 0 9 z', class: 'mermaid-arrow' })); defs.append(marker); svg.append(defs)
  return { svg, markerId }
}
function appendEdgeLabel(svg: SVGSVGElement, x: number, y: number, raw: string, maxW?: number) {
  const txt = raw.trim(); if (!txt) return
  const pillW = labelPx(txt) + 18, pillH = 22, cx = maxW ? Math.max(pillW / 2 + 6, Math.min(maxW - pillW / 2 - 6, x)) : x
  svg.append(mkSvg('rect', { x: cx - pillW / 2, y: y - pillH / 2, width: pillW, height: pillH, rx: 4, class: 'mermaid-edge-bg' }))
  const t = mkSvg('text', { x: cx, y: y + 4, 'text-anchor': 'middle', class: 'mermaid-edge-label' }); t.textContent = txt; svg.append(t)
}

export function parseMermaidSequence(source: string) {
  const participants: { id: string; label: string }[] = [], byId = new Map<string, { id: string; label: string }>()
  const ensure = (id: string, label?: string) => {
    const clean = id.trim(); if (!clean) return ''
    const ex = byId.get(clean); if (ex) { if (label) ex.label = label.trim(); return clean }
    const e = { id: clean, label: (label || clean).trim() }; byId.set(clean, e); participants.push(e); return clean
  }
  const messages: { from: string; to: string; label: string; dashed: boolean }[] = []
  const msgRx = /^([A-Za-z0-9_.\u4e00-\u9fff-]+?)\s*(-->>|->>|-->|->|--x|-x|--\)|-\))[+-]?\s*([A-Za-z0-9_.\u4e00-\u9fff-]+)\s*:\s*(.*)$/
  for (const line of splitMermaidStatements(source)) {
    if (!line || /^(?:sequenceDiagram|autonumber|end|else|loop|alt|opt|par|critical|break|rect|activate|deactivate|note|box|title)\b/i.test(line)) continue
    const decl = line.match(/^(?:participant|actor)\s+([^\s]+)(?:\s+as\s+(.+))?$/i)
    if (decl) { ensure(decl[1]!, decl[2]?.replace(/^["']|["']$/g, '')); continue }
    const m = line.match(msgRx)
    if (m) { const from = ensure(m[1]!), to = ensure(m[3]!); if (from && to) messages.push({ from, to, label: m[4]!.trim(), dashed: m[2]!.startsWith('--') }) }
  }
  return { participants, messages }
}

function renderSequenceSvg(source: string): SVGSVGElement | null {
  const { participants, messages } = parseMermaidSequence(source)
  if (!participants.length || !messages.length || participants.length > 12 || messages.length > 30) return null
  const padX = 28, padY = 20, boxH = 36, boxW = Math.max(120, ...participants.map((p) => labelPx(p.label) + 28))
  const idxOf = new Map(participants.map((p, i) => [p.id, i]))
  let colStep = boxW + 40, maxSelfW = 0
  for (const m of messages) {
    const lblW = m.label ? labelPx(m.label) + 40 : 0
    if (m.from === m.to) maxSelfW = Math.max(maxSelfW, lblW + 48)
    else colStep = Math.max(colStep, Math.ceil(lblW / Math.max(1, Math.abs((idxOf.get(m.to) ?? 0) - (idxOf.get(m.from) ?? 0)))))
  }
  const rowStep = 52, showFooter = messages.length >= 5, topY = padY, lifelineTop = topY + boxH, msgStartY = lifelineTop + 30
  const lifelineBottom = msgStartY + messages.length * rowStep + 6
  const w = padX * 2 + (participants.length - 1) * colStep + boxW + maxSelfW, h = lifelineBottom + (showFooter ? boxH + padY : padY)
  const colX = new Map(participants.map((p, idx) => [p.id, padX + idx * colStep + boxW / 2]))
  const { svg, markerId } = createSvgShell(w, h)
  for (const p of participants) svg.append(mkSvg('line', { x1: colX.get(p.id)!, y1: lifelineTop, x2: colX.get(p.id)!, y2: lifelineBottom, class: 'mermaid-lifeline' }))
  const drawBox = (y: number) => {
    for (const p of participants) {
      const cx = colX.get(p.id)!
      svg.append(mkSvg('rect', { x: cx - boxW / 2, y, width: boxW, height: boxH, rx: 6, class: 'mermaid-node' }))
      const t = mkSvg('text', { x: cx, y: y + boxH / 2 + 4, 'text-anchor': 'middle', class: 'mermaid-node-label' }); t.textContent = p.label; svg.append(t)
    }
  }
  drawBox(topY); if (showFooter) drawBox(lifelineBottom)
  messages.forEach((m, idx) => {
    const x1 = colX.get(m.from)!, x2 = colX.get(m.to)!, y = msgStartY + idx * rowStep
    if (m.from === m.to) {
      const attrs: Record<string, string | number> = { d: `M ${x1} ${y - 6} H ${x1 + 36} V ${y + 16} H ${x1 + 4}`, fill: 'none', class: 'mermaid-edge', 'marker-end': `url(#${markerId})` }
      if (m.dashed) attrs['stroke-dasharray'] = '5 3'
      svg.append(mkSvg('path', attrs))
      if (m.label) appendEdgeLabel(svg, x1 + 50 + labelPx(m.label) / 2, y + 5, m.label)
      return
    }
    const dir = x2 > x1 ? 1 : -1, attrs: Record<string, string | number> = { x1: x1 + dir * 2, y1: y, x2: x2 - dir * 4, y2: y, class: 'mermaid-edge', 'marker-end': `url(#${markerId})` }
    if (m.dashed) attrs['stroke-dasharray'] = '5 3'
    svg.append(mkSvg('line', attrs)); if (m.label) appendEdgeLabel(svg, (x1 + x2) / 2, y - 14, m.label)
  })
  return svg
}

export function parseMermaidState(source: string) {
  const edges: { a: string; b: string; label: string }[] = [], labels = new Map<string, string>()
  let direction: 'LR' | 'RL' | 'TD' | 'BT' = 'TD'
  const dm = source.match(/^\s*direction\s+(TB|TD|BT|RL|LR)\b/im)
  if (dm) direction = dm[1]!.toUpperCase() === 'TB' ? 'TD' : (dm[1]!.toUpperCase() as 'LR' | 'RL' | 'TD' | 'BT')
  const mapEp = (raw: string, isSrc: boolean) => {
    const t = raw.trim()
    if (t === '[*]') { const id = isSrc ? '__start__' : '__end__'; if (!labels.has(id)) labels.set(id, id); return id }
    const clean = t.replace(/^["']|["']$/g, '')
    if (!/^[A-Za-z0-9_\-\u4e00-\u9fff]+$/.test(clean)) return null
    if (!labels.has(clean)) labels.set(clean, clean); return clean
  }
  for (const line of splitMermaidStatements(source)) {
    if (!line || /^(?:stateDiagram(?:-v2)?|direction|note|classDef|class)\b|^\}$/i.test(line)) continue
    const alias = line.match(/^state\s+"([^"]+)"\s+as\s+([A-Za-z0-9_-]+)/i)
    if (alias) { labels.set(alias[2]!, alias[1]!.trim()); continue }
    if (line.includes('-->')) {
      const [lhs, rest] = line.split(/\s*-->\s*/, 2), ci = rest!.indexOf(':')
      const a = mapEp(lhs!, true), b = mapEp(ci >= 0 ? rest!.slice(0, ci) : rest!, false)
      if (a && b) edges.push({ a, b, label: ci >= 0 ? rest!.slice(ci + 1).trim() : '' })
      continue
    }
    const desc = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.+)$/)
    if (desc && !labels.has(desc[1]!)) labels.set(desc[1]!, `${desc[1]}: ${desc[2]!.trim()}`)
  }
  return { edges, labels, direction }
}

function layoutLayered(ids: string[], edges: { a: string; b: string }[], dir: 'LR' | 'RL' | 'TD' | 'BT', opts: { boxW: number; boxH: number; pad: number; gapX: number; gapY: number; startId?: string; endId?: string; extraW?: number }) {
  const indeg = new Map(ids.map((id) => [id, 0])), adj = new Map(ids.map((id) => [id, [] as string[]]))
  for (const e of edges) if (e.a !== e.b) { adj.get(e.a)?.push(e.b); indeg.set(e.b, (indeg.get(e.b) ?? 0) + 1) }
  const depth = new Map<string, number>(), roots = opts.startId && indeg.has(opts.startId) ? [opts.startId] : ids.filter((id) => (indeg.get(id) ?? 0) === 0)
  if (!roots.length) roots.push(ids[0]!)
  const queue = [...roots]; for (const r of roots) depth.set(r, 0)
  while (queue.length) { const u = queue.shift()!, d = depth.get(u) ?? 0; for (const v of adj.get(u) || []) if (!depth.has(v)) { depth.set(v, Math.min(d + 1, ids.length)); queue.push(v) } }
  for (const id of ids) if (!depth.has(id)) depth.set(id, 0)
  if (opts.endId && depth.has(opts.endId)) depth.set(opts.endId, Math.max(depth.get(opts.endId) ?? 0, Math.max(0, ...ids.filter((i) => i !== opts.endId).map((i) => depth.get(i) ?? 0)) + 1))
  const buckets = new Map<number, string[]>()
  for (const id of ids) { const d = depth.get(id) ?? 0; (buckets.get(d) ?? buckets.set(d, []).get(d)!).push(id) }
  const layerKeys = [...buckets.keys()].sort((a, b) => a - b)
  if (dir === 'RL' || dir === 'BT') layerKeys.reverse()
  const horiz = dir === 'LR' || dir === 'RL', { boxW, boxH, pad, gapX, gapY } = opts, maxPer = Math.max(...layerKeys.map((k) => buckets.get(k)!.length))
  const pos = new Map<string, { x: number; y: number; cx: number; cy: number }>()
  layerKeys.forEach((k, li) => buckets.get(k)!.forEach((id, si) => {
    const x = horiz ? pad + li * (boxW + gapX) : pad + ((maxPer - buckets.get(k)!.length) * (boxW + gapX)) / 2 + si * (boxW + gapX)
    const y = horiz ? pad + ((maxPer - buckets.get(k)!.length) * (boxH + gapY)) / 2 + si * (boxH + gapY) : pad + li * (boxH + gapY)
    pos.set(id, { x, y, cx: x + boxW / 2, cy: y + boxH / 2 })
  }))
  const cols = horiz ? layerKeys.length : maxPer, rows = horiz ? maxPer : layerKeys.length
  return { pos, depth, w: pad * 2 + cols * boxW + Math.max(0, cols - 1) * gapX + (opts.extraW ?? 0), h: pad * 2 + rows * boxH + Math.max(0, rows - 1) * gapY }
}

function renderStateSvg(source: string): SVGSVGElement | null {
  const { edges, labels, direction } = parseMermaidState(source), ids = [...labels.keys()]
  if (!edges.length || ids.length > 16) return null
  const horiz = direction === 'LR' || direction === 'RL', isSp = (id: string) => id === '__start__' || id === '__end__'
  const boxW = Math.max(144, ...ids.filter((id) => !isSp(id)).map((id) => labelPx(labels.get(id)!) + 28)), boxH = 38, pad = 28
  const maxLbl = Math.max(0, ...edges.map((e) => (e.label ? labelPx(e.label) + 18 : 0)))
  const gapX = horiz ? Math.max(96, maxLbl + 40) : Math.max(72, maxLbl * 2 + 28 - boxW), gapY = horiz ? 52 : (maxLbl > 0 ? 66 : 44)
  const selfExtra = Math.max(0, ...edges.filter((e) => e.a === e.b).map((e) => (e.label ? labelPx(e.label) + 24 : 0) + 48))
  const { pos, depth, w, h } = layoutLayered(ids, edges, direction, { boxW, boxH, pad, gapX, gapY, startId: '__start__', endId: '__end__', extraW: selfExtra })
  const { svg, markerId } = createSvgShell(w, h), pairSeen = new Set<string>(), pending: { x: number; y: number; text: string }[] = []
  const boundOff = (id: string, dx: number, dy: number, ex: number) => {
    if (isSp(id)) { const d = Math.hypot(dx, dy) || 1; return { x: (dx / d) * (12 + ex), y: (dy / d) * (12 + ex) } }
    const s = Math.min(dx !== 0 ? (boxW / 2 + ex) / Math.abs(dx) : Infinity, dy !== 0 ? (boxH / 2 + ex) / Math.abs(dy) : Infinity)
    return { x: dx * Math.min(0.45, s), y: dy * Math.min(0.45, s) }
  }
  for (const e of edges) {
    const p1 = pos.get(e.a)!, p2 = pos.get(e.b)!
    if (e.a === e.b) {
      const rx = p1.cx + boxW / 2, ry = p1.cy
      svg.append(mkSvg('path', { d: `M ${rx} ${ry - 8} C ${rx + 36} ${ry - 24}, ${rx + 36} ${ry + 24}, ${rx + 3} ${ry + 8}`, fill: 'none', class: 'mermaid-edge', 'marker-end': `url(#${markerId})` }))
      if (e.label) pending.push({ x: rx + 40 + labelPx(e.label) / 2, y: ry, text: e.label })
      continue
    }
    const dx = p2.cx - p1.cx, dy = p2.cy - p1.cy, o1 = boundOff(e.a, dx, dy, 2), o2 = boundOff(e.b, -dx, -dy, 4)
    const x1 = p1.cx + o1.x, y1 = p1.cy + o1.y, x2 = p2.cx + o2.x, y2 = p2.cy + o2.y
    const curved = pairSeen.has(`${e.b}\0${e.a}`) || (depth.get(e.b) ?? 0) < (depth.get(e.a) ?? 0); pairSeen.add(`${e.a}\0${e.b}`)
    if (curved) {
      const dist = Math.hypot(x2 - x1, y2 - y1) || 1, cx = (x1 + x2) / 2 - ((y2 - y1) / dist) * 34, cy = (y1 + y2) / 2 + ((x2 - x1) / dist) * 34
      svg.append(mkSvg('path', { d: `M ${x1} ${y1} Q ${cx} ${cy} ${x2} ${y2}`, fill: 'none', class: 'mermaid-edge', 'marker-end': `url(#${markerId})` }))
      if (e.label) pending.push({ x: (x1 + 2 * cx + x2) / 4, y: (y1 + 2 * cy + y2) / 4, text: e.label })
    } else { svg.append(mkSvg('line', { x1, y1, x2, y2, class: 'mermaid-edge', 'marker-end': `url(#${markerId})` })); if (e.label) pending.push({ x: (x1 + x2) / 2, y: (y1 + y2) / 2, text: e.label }) }
  }
  for (const id of ids) {
    const p = pos.get(id)!
    if (id === '__start__') { svg.append(mkSvg('circle', { cx: p.cx, cy: p.cy, r: 9, class: 'mermaid-state-start' })); continue }
    if (id === '__end__') { svg.append(mkSvg('circle', { cx: p.cx, cy: p.cy, r: 11, class: 'mermaid-state-end-outer' })); svg.append(mkSvg('circle', { cx: p.cx, cy: p.cy, r: 6, class: 'mermaid-state-end-inner' })); continue }
    svg.append(mkSvg('rect', { x: p.x, y: p.y, width: boxW, height: boxH, rx: 10, class: 'mermaid-node' }))
    const t = mkSvg('text', { x: p.cx, y: p.cy + 4, 'text-anchor': 'middle', class: 'mermaid-node-label' }); t.textContent = labels.get(id)!; svg.append(t)
  }
  for (const lbl of pending) appendEdgeLabel(svg, lbl.x, lbl.y, lbl.text, w)
  return svg
}

function renderMermaidSvg(source: string): SVGSVGElement | null {
  if (/^\s*sequenceDiagram\b/im.test(source)) return renderSequenceSvg(source)
  if (/^\s*stateDiagram(?:-v2)?\b/im.test(source)) return renderStateSvg(source)
  if (/^\s*(?:erDiagram|classDiagram|gantt|pie|gitGraph|mindmap|timeline)\b/im.test(source)) return null
  const { edges, labels, direction } = parseMermaidFlowchart(source), ids = [...labels.keys()]
  if (!edges.length || ids.length > 14) return null
  const maxLbl = Math.max(0, ...edges.map((e) => (e.label ? labelPx(e.label) + 18 : 0)))
  const boxW = Math.max(148, ...ids.map((id) => labelPx(labels.get(id)!) + 28)), boxH = 38, pad = 20
  const { pos, w, h } = layoutLayered(ids, edges, direction, { boxW, boxH, pad, gapX: maxLbl > 0 ? Math.max(108, maxLbl + 36) : 64, gapY: maxLbl > 0 ? 58 : 38 })
  const { svg, markerId } = createSvgShell(w, h)
  for (const e of edges) {
    const p1 = pos.get(e.a)!, p2 = pos.get(e.b)!, dx = p2.cx - p1.cx, dy = p2.cy - p1.cy
    const s1 = dx || dy ? Math.min(dx ? (boxW / 2 + 2) / Math.abs(dx) : Infinity, dy ? (boxH / 2 + 2) / Math.abs(dy) : Infinity) : 0
    const s2 = dx || dy ? Math.min(dx ? (boxW / 2 + 4) / Math.abs(dx) : Infinity, dy ? (boxH / 2 + 4) / Math.abs(dy) : Infinity) : 0
    const x1 = p1.cx + dx * Math.min(0.45, s1), y1 = p1.cy + dy * Math.min(0.45, s1), x2 = p2.cx - dx * Math.min(0.45, s2), y2 = p2.cy - dy * Math.min(0.45, s2)
    const attrs: Record<string, string | number> = { x1, y1, x2, y2, class: 'mermaid-edge', 'marker-end': `url(#${markerId})` }
    if (e.dashed) attrs['stroke-dasharray'] = '4 3'
    svg.append(mkSvg('line', attrs)); if (e.label) appendEdgeLabel(svg, (x1 + x2) / 2, (y1 + y2) / 2, e.label)
  }
  for (const id of ids) {
    const p = pos.get(id)!; svg.append(mkSvg('rect', { x: p.x, y: p.y, width: boxW, height: boxH, rx: 6, class: 'mermaid-node' }))
    const t = mkSvg('text', { x: p.cx, y: p.cy + 4, 'text-anchor': 'middle', class: 'mermaid-node-label' }); t.textContent = labels.get(id)!; svg.append(t)
  }
  return svg
}

function renderMermaidCard(source: string) {
  const card = el('div', 'mermaid-card'), svg = renderMermaidSvg(source)
  let expanded = false, showSrc = !svg
  const code = el('pre', 'mermaid-src', el('code', '', source)); code.hidden = !showSrc
  const srcBtn = svg ? el('button', 'mermaid-src-toggle', glyph(ICO_CODE), tr('显示源码')) : null
  if (srcBtn) { srcBtn.type = 'button'; srcBtn.onclick = () => { showSrc = !showSrc; code.hidden = !showSrc; srcBtn.replaceChildren(glyph(ICO_CODE), showSrc ? tr('隐藏源码') : tr('显示源码')) } }
  const toggle = el('button', 'mermaid-toggle', glyph(ICO_MAX), tr('展开')); toggle.type = 'button'
  toggle.onclick = () => {
    expanded = !expanded; card.classList.toggle('expanded', expanded)
    if (expanded && svg) { showSrc = true; code.hidden = false; srcBtn?.replaceChildren(glyph(ICO_CODE), tr('隐藏源码')) }
    toggle.replaceChildren(glyph(expanded ? ICO_MIN : ICO_MAX), expanded ? tr('收起') : tr('展开'))
  }
  const head = el('div', 'mermaid-head', el('span', 'mermaid-badge', 'Mermaid'), el('span', 'grow'), srcBtn, toggle, makeCopyBtn(() => source, 'mermaid-src-toggle'))
  card.append(head, svg ? el('div', 'mermaid-stage', svg) : el('p', 'mermaid-fallback', tr('暂不支持该 Mermaid 图表类型的图形渲染，已显示源码。')), code)
  return card
}

function isSafeResolvedImgSrc(src: string): boolean {
  if (!src || /[\x00-\x1f]/.test(src)) return false
  if (src.startsWith('/') && !src.startsWith('//')) return true
  if (/^https?:\/\//i.test(src) || /^blob:/i.test(src)) return true
  return /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=\s]+$/i.test(src)
}

/**
 * Safe URI allowlist for DOMPurify when local file links or preview image
 * resolvers are enabled. Extends DOMPurify's default safe-URI pattern to allow
 * local `file:` URIs, Windows drive paths (`D:/...`, `D:\...`), and bare
 * `file.ext:line` references while still stripping `javascript:`, `vbscript:`,
 * `data:`, and remote `file://host/...` shares. Post-sanitize handlers further
 * enforce `isLocalFileHref` / `isSafeResolvedImgSrc` and rewrite local hrefs.
 */
export const LOCAL_FILE_URI_REGEXP =
  /^(?:(?:(?:f|ht)tps?|mailto|tel|callto|sms|cid|xmpp|matrix):|file:(?!\/\/(?!\/|localhost(?:\/|$)|[a-z]:))|[a-z]:[/\\]|[^/\\:]+\.[a-z0-9]{1,10}:\d+(?:[:-]\d+)?$|[^a-z]|[a-z+.\-]+(?:[^a-z+.\-:]|$))/i

export function markdown(host: HTMLElement, text: string, opts?: MarkdownOptions) {
  const { masked, nonce, tokens } = extractMath(text)
  const allowImg = Boolean(opts?.resolveImageUrl)
  const allowLocalUris = Boolean(opts?.onFileLink || opts?.resolveImageUrl)
  const allowedTags = [
    'p', 'br', 'hr', 'strong', 'em', 'del', 'ul', 'ol', 'li', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
    'table', 'thead', 'tbody', 'tr', 'th', 'td', 'blockquote', 'code', 'pre', 'a', 'sub', 'sup', 'kbd',
    ...(allowImg ? ['img'] : []),
  ]
  const allowedAttr = ['href', 'title', 'start', 'align', 'class', ...(allowImg ? ['src', 'alt'] : [])]
  const fragment = DOMPurify.sanitize(marked.parse(masked, { async: false }), {
    RETURN_DOM_FRAGMENT: true,
    ALLOWED_TAGS: allowedTags,
    ALLOWED_ATTR: allowedAttr,
    ALLOW_DATA_ATTR: false,
    ALLOW_ARIA_ATTR: false,
    ...(allowLocalUris ? { ALLOWED_URI_REGEXP: LOCAL_FILE_URI_REGEXP } : {}),
  })
  if (!fragment) { host.textContent = text; return }
  for (const node of fragment.querySelectorAll('[class]')) {
    if (node.tagName !== 'CODE' || !/^language-[\w+-]+$/.test(node.className)) node.removeAttribute('class')
  }
  if (opts?.resolveImageUrl) {
    for (const img of [...fragment.querySelectorAll('img')]) {
      const rawSrc = (img.getAttribute('src') || '').trim()
      const resolved = rawSrc ? opts.resolveImageUrl(rawSrc).trim() : ''
      if (!isSafeResolvedImgSrc(resolved)) {
        img.remove()
        continue
      }
      img.setAttribute('src', resolved)
      img.setAttribute('loading', 'lazy')
      img.className = 'md-preview-img'
    }
  }
  for (const a of fragment.querySelectorAll('a')) {
    const href = (a.getAttribute('href') || '').trim()
    if (/^(https?:\/\/|mailto:)/i.test(href)) {
      a.rel = 'noopener noreferrer'
      a.target = '_blank'
    } else if (opts?.onWikiLink && href && !/^(javascript|data|vbscript):/i.test(href)) {
      a.classList.add('wiki-link')
      a.addEventListener('click', (ev) => { ev.preventDefault(); opts.onWikiLink!(href, 'link') })
    } else if (opts?.onFileLink && isLocalFileHref(href)) {
      a.classList.add('file-link')
      a.setAttribute('href', '#')
      if (!a.getAttribute('title')) a.setAttribute('title', href)
      const icon = glyph(ICO_FILE, 13)
      icon.setAttribute('class', 'file-link-ico')
      a.prepend(icon)
      a.addEventListener('click', (ev) => { ev.preventDefault(); opts.onFileLink!(href) })
    } else {
      a.removeAttribute('href')
    }
  }
  for (const pre of [...fragment.querySelectorAll('pre')]) {
    const mermaidCode = pre.querySelector('code.language-mermaid')
    if (mermaidCode) { pre.replaceWith(renderMermaidCard(mermaidCode.textContent || '')); continue }
    const codeEl = pre.querySelector('code')
    const langMatch = codeEl?.className.match(/^language-([\w+-]+)$/)
    const langLabel = langMatch?.[1] || 'code'
    const head = el(
      'div',
      'code-block-head',
      el('span', 'code-lang', langLabel),
      makeCopyBtn(() => codeEl?.textContent ?? pre.textContent ?? '', 'code-copy', true),
    )
    const wrap = el('div', 'code-block')
    pre.replaceWith(wrap)
    wrap.append(head, pre)
  }
  for (const table of fragment.querySelectorAll('table')) { const wrap = el('div', 'table-wrap'); table.replaceWith(wrap); wrap.append(table) }
  if (tokens.length) {
    const rx = new RegExp(`@@TM${nonce}_(\\d+)@@`, 'g'), walker = document.createTreeWalker(fragment, NodeFilter.SHOW_TEXT), nodes: Text[] = []
    for (let n = walker.nextNode(); n; n = walker.nextNode()) if (!n.parentElement?.closest('pre,code,.mermaid-card') && n.textContent?.includes(`@@TM${nonce}_`)) nodes.push(n as Text)
    for (const tn of nodes) {
      const raw = tn.textContent || '', out = document.createDocumentFragment(); let last = 0
      for (const m of raw.matchAll(rx)) { const pos = m.index ?? 0; if (pos > last) out.append(document.createTextNode(raw.slice(last, pos))); const tok = tokens[Number(m[1])]; if (tok) out.append(renderMathNode(tok)); last = pos + m[0].length }
      if (last < raw.length) out.append(document.createTextNode(raw.slice(last))); tn.replaceWith(out)
    }
  }
  if (opts?.onWikiLink) {
    const rx = /\[\[([^[\]|]+)(?:\|([^[\]]+))?\]\]/g, walker = document.createTreeWalker(fragment, NodeFilter.SHOW_TEXT), nodes: Text[] = []
    for (let n = walker.nextNode(); n; n = walker.nextNode()) if (!n.parentElement?.closest('pre,code,a,button,.mermaid-card,.math-inline,.math-block') && n.textContent?.includes('[[')) nodes.push(n as Text)
    for (const tn of nodes) {
      const raw = tn.textContent || '', out = document.createDocumentFragment(); let last = 0
      for (const m of raw.matchAll(rx)) {
        const pos = m.index ?? 0; if (pos > last) out.append(document.createTextNode(raw.slice(last, pos)))
        const link = el('a', 'link wiki-link', (m[2] || m[1]!).trim()); link.href = '#'
        link.addEventListener('click', (ev) => { ev.preventDefault(); opts.onWikiLink!(m[1]!.trim(), 'wikilink') })
        out.append(link); last = pos + m[0].length
      }
      if (last < raw.length) out.append(document.createTextNode(raw.slice(last))); tn.replaceWith(out)
    }
  }
  host.replaceChildren(fragment)
}
