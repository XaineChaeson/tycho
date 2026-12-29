import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { extname, join } from 'node:path'

const ROOT_DIR = join(import.meta.dirname, '..')

export const ALL_RULES = [
  'no-raw-hex', 'no-transition-all', 'no-font-weight-550',
  'no-raw-legacy-primitives', 'no-raw-checkbox-radio', 'no-html5-draggable',
  'motion-reduce-on-loops', 'no-hardcoded-z-index', 'no-naked-outline-none',
  'no-resting-low-opacity', 'no-toast-ending-hidden', 'desktop-token-parity',
] as const

export type RuleId = (typeof ALL_RULES)[number]
export type Violation = { rule: RuleId; file: string; line: number; message: string; snippet?: string }
export type UiSpecReport = {
  ok: boolean
  filesScanned: number
  durationMs: number
  rules: Record<RuleId, { passed: boolean; count: number }>
  violations: Violation[]
}
type JsxTag = { tagName: string; attrs: string; start: number; attrsStart: number; end: number; ancestors: JsxTag[] }

const SKIP_DIRS = new Set(['node_modules', 'dist', 'target', '.git'])
const VOID_TAGS = new Set(['input', 'img', 'br', 'hr', 'meta', 'link', 'area', 'base', 'col', 'embed', 'source', 'track', 'wbr'])
const HASH_ALLOW = new Set(['#t', '#view', '#settings', '#login', '#top', '#sidebar', '#notices'])
const REGEX_PREV = new Set(['=', '(', '[', '{', ',', ':', ';', '!', '&', '|', '?', '~', '+', '-', '*', '%', '^'])
const TDU_MAP: Record<string, string> = {
  '--tdu-bg': '--surface-overlay', '--tdu-fg': '--ink-primary', '--tdu-border': '--stroke-default',
  '--tdu-accent': '--accent', '--tdu-accent-hover': '--accent-hover', '--tdu-on-accent': '--ink-on-accent',
  '--tdu-btn-bg': '--surface-card', '--tdu-btn-hover': '--surface-hover', '--tdu-focus': '--stroke-focus',
  '--tdu-info-bg': '--status-info-bg', '--tdu-info-fg': '--status-info-fg', '--tdu-info-stroke': '--status-info-stroke',
  '--tdu-ok-bg': '--status-success-bg', '--tdu-ok-fg': '--status-success-fg', '--tdu-ok-stroke': '--status-success-stroke',
  '--tdu-err-bg': '--status-danger-bg', '--tdu-err-fg': '--status-danger-fg', '--tdu-err-stroke': '--status-danger-stroke',
}

const HEX_RE = /(?<![A-Za-z0-9_&-])#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})(?![A-Za-z0-9_=-])/g
const TRANS_ALL_RE = /(?<![A-Za-z0-9_-])transition-all(?![A-Za-z0-9_-])|\btransition\s*:\s*all\b/gi
const FW550_RE = /\bfont-weight\s*:\s*550\b|(?<![A-Za-z0-9_-])font-\[550\]|\bfontWeight\s*:\s*['"]?550\b/g
const LOOP_ANIM_RE = /(?<![A-Za-z0-9_-])animate-(?:spin|pulse|bounce|ping)(?![A-Za-z0-9_-])/g
const RAW_CHK_RE = /\btype\s*=\s*(?:["'](?:checkbox|radio)["']|\{[^}]*['"](?:checkbox|radio)['"][^}]*\})/i
const FOCUS_IND = '(?:outline-(?!(?:none|hidden|0|\\[0(?:px)?\\])(?![A-Za-z0-9_.-]))|ring\\b(?!-0(?![A-Za-z0-9_.-]))|shadow-ring)'
const SELF_FOCUS_RE = new RegExp(`(?:^|[\\s"'\`])focus-visible:${FOCUS_IND}`)
const PARENT_FOCUS_RE = new RegExp(`(?:^|[\\s"'\`])focus-within:${FOCUS_IND}`)
const CTRL_CONST_RE = /(?:INPUT|BTN|BUTTON|TEXTAREA)/i
const LOW_OP_RE = /((?:[a-z0-9_\[\]-]+:)*)opacity-(?:[1-7]\d|80)(?![A-Za-z0-9_-])/gi
const OP_PREFIX_OK = /(?:^|:)(?:disabled|data-\[disabled\]|data-\[starting-style\]|data-\[ending-style\]):$/i
const OP_GUARD_OK = /\b(?:is)?(?:disabled|dragging|dragSource)\b[^'"`\n]{0,24}(?:&&|\?)\s*['"`][^'"`\n]*$/i
const LD_RE = /(--[a-z0-9-]+)\s*:\s*light-dark\(\s*(#[0-9a-fA-F]{3,8})\s*,\s*(#[0-9a-fA-F]{3,8})\s*\)/g
const CSS_HEX_RE = /(--[a-z0-9-]+)\s*:\s*(#[0-9a-fA-F]{3,8})\b/g

function walkFiles(rootDir: string, relBase: string, exts: Set<string>): string[] {
  const absBase = join(rootDir, relBase)
  if (!existsSync(absBase)) return []
  const out: string[] = []
  const visit = (absDir: string, relDir: string) => {
    for (const ent of readdirSync(absDir, { withFileTypes: true })) {
      if (SKIP_DIRS.has(ent.name)) continue
      const rel = relDir ? `${relDir}/${ent.name}` : ent.name
      const full = join(absDir, ent.name)
      if (ent.isDirectory()) visit(full, rel)
      else if (ent.isFile() && exts.has(extname(ent.name).toLowerCase())) out.push(rel)
    }
  }
  visit(absBase, relBase.replaceAll('\\', '/'))
  return out.sort()
}

function buildLineOffsets(src: string): number[] {
  const offs = [0]
  for (let i = 0; i < src.length; i++) if (src[i] === '\n') offs.push(i + 1)
  return offs
}

function offsetToLine(offs: number[], pos: number): number {
  let lo = 0, hi = offs.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (offs[mid]! <= pos) lo = mid + 1
    else hi = mid - 1
  }
  return Math.max(1, hi + 1)
}

const isQuoteStart = (src: string, i: number) => src[i] === '"' || (src[i] === "'" && !(i > 0 && /[A-Za-z0-9]/.test(src[i - 1]!)))
const getLine = (src: string, offs: number[], n: number) => src.slice(offs[n - 1] ?? 0, offs[n] ?? src.length).replace(/\r?\n$/, '').trim()

function skipStr(src: string, i: number): number {
  const q = src[i++]!
  if (q === '`') {
    while (i < src.length) {
      const c = src[i]!
      if (c === '\\') { i += 2; continue }
      if (c === '`') return i + 1
      if (c === '$' && src[i + 1] === '{') {
        i += 2
        for (let depth = 1; i < src.length && depth > 0; ) {
          const ic = src[i]!
          if (ic === '"' || ic === "'" || ic === '`') { i = skipStr(src, i); continue }
          if (ic === '{') depth++
          else if (ic === '}') depth--
          i++
        }
        continue
      }
      i++
    }
    return i
  }
  while (i < src.length && src[i] !== q && src[i] !== '\n') i += src[i] === '\\' ? 2 : 1
  return i < src.length && src[i] === q ? i + 1 : i
}

function skipTypeArgs(src: string, start: number): number {
  if (src[start] !== '<') return -1
  let i = start + 1, angle = 1, paren = 0, brace = 0, bracket = 0
  while (i < src.length && angle > 0) {
    const c = src[i]!
    if (c === '"' || c === "'" || c === '`') { i = skipStr(src, i); continue }
    if (c === '(') paren++
    else if (c === ')') paren = Math.max(0, paren - 1)
    else if (c === '{') brace++
    else if (c === '}') brace = Math.max(0, brace - 1)
    else if (c === '[') bracket++
    else if (c === ']') bracket = Math.max(0, bracket - 1)
    else if (paren === 0 && brace === 0 && bracket === 0) {
      if (c === '<') angle++
      else if (c === '>' && src[i - 1] !== '=') angle--
      else if (c === ';') return -1
    }
    i++
  }
  return angle === 0 ? i : -1
}

export function stripCommentsPreserveLines(src: string, kind: 'ts' | 'css' | 'html'): string {
  const n = src.length
  let out = '', i = 0, prev = ''
  const tplBraces: number[] = []
  const blankTo = (end: number) => { out += src.slice(i, end).replace(/[^\n]/g, ' '); i = end }
  const scanTpl = () => {
    const start = i
    while (i < n) {
      if (src[i] === '\\') i += 2
      else if (src[i] === '`') { i++; break }
      else if (src[i] === '$' && src[i + 1] === '{') { i += 2; tplBraces.push(1); break }
      else i++
    }
    out += src.slice(start, i)
  }

  while (i < n) {
    const c = src[i]!, next = src[i + 1] ?? ''
    if (kind === 'html' && c === '<' && src.startsWith('<!--', i)) { const s = src.indexOf('-->', i + 4); blankTo(s < 0 ? n : s + 3); continue }
    if (c === '/' && next === '*') { const s = src.indexOf('*/', i + 2); blankTo(s < 0 ? n : s + 2); continue }
    if (kind === 'ts' && c === '/' && next === '/' && !(i >= 2 && src[i - 1] === ':' && /[A-Za-z]/.test(src[i - 2]!))) {
      const nl = src.indexOf('\n', i + 2)
      blankTo(nl < 0 ? n : nl); continue
    }
    if (isQuoteStart(src, i)) { const e = skipStr(src, i); out += src.slice(i, e); i = e; prev = c; continue }
    if (kind === 'ts' && c === '`') { i++; out += '`'; scanTpl(); prev = '{'; continue }
    if (kind === 'ts' && c === '{' && tplBraces.length) { tplBraces[tplBraces.length - 1]!++; out += c; prev = c; i++; continue }
    if (kind === 'ts' && c === '}' && tplBraces.length) {
      out += c; i++
      if (--tplBraces[tplBraces.length - 1]! === 0) { tplBraces.pop(); scanTpl() }
      prev = '}'; continue
    }
    if (kind === 'ts' && c === '/' && next !== '/' && next !== '*' && REGEX_PREV.has(prev)) {
      const start = i++
      for (let inCls = false; i < n && src[i] !== '\n'; ) {
        if (src[i] === '\\') { i += 2; continue }
        if (src[i] === '[') inCls = true
        else if (src[i] === ']') inCls = false
        else if (src[i] === '/' && !inCls) { i++; break }
        i++
      }
      out += src.slice(start, i); prev = '/'; continue
    }
    out += c; if (!/\s/.test(c)) prev = c; i++
  }
  return out
}

function parseJsxTags(clean: string, baseOffset = 0, initAncestors: JsxTag[] = []): JsxTag[] {
  const tags: JsxTag[] = []
  const stack: JsxTag[] = [...initAncestors]
  for (let i = 0, n = clean.length; i < n; ) {
    const ch = clean[i]!
    if (isQuoteStart(clean, i) || ch === '`') { i = skipStr(clean, i); continue }
    if (ch !== '<') { i++; continue }
    if (clean[i + 1] === '/') {
      const cm = /^<\/([A-Za-z][A-Za-z0-9._-]*)\s*>/.exec(clean.slice(i, i + 80))
      if (cm) {
        for (let k = stack.length - 1; k >= initAncestors.length; k--) {
          if (stack[k]!.tagName === cm[1]) { stack.length = k; break }
        }
        i += cm[0].length
      } else i++
      continue
    }
    if (i > 0 && /[A-Za-z0-9_$)\]]/.test(clean[i - 1]!)) { i++; continue }
    const om = /^<([A-Za-z][A-Za-z0-9._-]*)/.exec(clean.slice(i, i + 80))
    if (!om) { i++; continue }

    const tagName = om[1]!
    let attrsStart = i + om[0].length
    if (clean[attrsStart] === '<') {
      const taEnd = skipTypeArgs(clean, attrsStart)
      if (taEnd < 0) { i++; continue }
      attrsStart = taEnd
    }
    if (attrsStart >= n || !/[\s/>]/.test(clean[attrsStart]!)) { i++; continue }

    let j = attrsStart, depth = 0, valid = true, exprStart = -1, lastTopNonWs = '', depth0Text = ''
    const spans: Array<[number, number]> = []
    while (j < n) {
      const c = clean[j]!
      if (depth > 0) {
        if (isQuoteStart(clean, j) || c === '`') { j = skipStr(clean, j); continue }
        if (c === '{') { depth++; j++; continue }
        if (c === '}') {
          if (--depth === 0 && exprStart >= 0) { spans.push([exprStart, j]); exprStart = -1 }
          j++; continue
        }
        j++
        continue
      }
      if (c === '"' || c === "'") {
        if (lastTopNonWs !== '=') { valid = false; break }
        j = skipStr(clean, j); lastTopNonWs = '"'; continue
      }
      if (c === '`') { valid = false; break }
      if (c === '{') { exprStart = j + 1; depth++; lastTopNonWs = '{'; j++; continue }
      if (c === '}' || ';<|&,()[]?'.includes(c)) { valid = false; break }
      if (c === '>') break
      depth0Text += c
      if (!/\s/.test(c)) lastTopNonWs = c
      j++
    }
    if (!valid || j >= n || clean[j] !== '>' || /\bextends\b/.test(depth0Text)) { i++; continue }
    const selfClosing = clean[j - 1] === '/'
    if (!selfClosing && depth0Text.trim() === '' && stack.length === initAncestors.length && /^\s*\(/.test(clean.slice(j + 1, j + 24))) {
      i++
      continue
    }
    const tag: JsxTag = {
      tagName, attrs: clean.slice(attrsStart, selfClosing ? j - 1 : j),
      start: baseOffset + i, attrsStart: baseOffset + attrsStart, end: baseOffset + j + 1, ancestors: [...stack],
    }
    tags.push(tag)
    for (const [es, ee] of spans) {
      const slice = clean.slice(es, ee)
      if (slice.includes('<')) tags.push(...parseJsxTags(slice, baseOffset + es, [...stack, tag]))
    }
    if (!selfClosing && !VOID_TAGS.has(tagName)) stack.push(tag)
    i = j + 1
  }
  return tags
}

type ClassConst = { name: string; exported: boolean; text: string; start: number; end: number }

function extractClassConsts(clean: string): ClassConst[] {
  const out: ClassConst[] = []
  const declRe = /(?:^|\n)(export\s+)?const\s+([A-Za-z_$][A-Za-z0-9_$]*)(?:\s*:\s*[^=\n]+)?\s*=\s*/g
  for (const m of clean.matchAll(declRe)) {
    const exported = Boolean(m[1])
    const name = m[2]!
    const start = (m.index ?? 0) + m[0].length
    let i = start, paren = 0, bracket = 0, brace = 0, hasArrowAtTop = false, hasQuote = false
    while (i < clean.length) {
      const c = clean[i]!
      if (c === '"' || c === "'" || c === '`') { hasQuote = true; i = skipStr(clean, i); continue }
      if (c === '(') paren++
      else if (c === ')') paren = Math.max(0, paren - 1)
      else if (c === '[') bracket++
      else if (c === ']') bracket = Math.max(0, bracket - 1)
      else if (c === '{') brace++
      else if (c === '}') brace = Math.max(0, brace - 1)
      else if (paren === 0 && bracket === 0 && brace === 0) {
        if (c === '=' && clean[i + 1] === '>') { hasArrowAtTop = true; break }
        if (c === ';') break
        if (c === '\n') {
          const rest = clean.slice(i + 1)
          if (!/^[ \t]*(?:[.?+:)|&\]]|\|\||&&)/.test(rest)) {
            const prev = clean.slice(start, i).trimEnd()
            if (prev.length > 0 && !/[=+?:,([{&|]$/.test(prev)) break
          }
        }
      }
      i++
    }
    if (hasArrowAtTop || !hasQuote) continue
    const text = clean.slice(start, i)
    if (/^<[A-Za-z]/.test(text.trimStart())) continue
    out.push({ name, exported, text, start, end: i })
  }
  return out
}

function expandConsts(attrs: string, constMap: Map<string, ClassConst>): string {
  if (constMap.size === 0) return attrs
  let extra = ''
  for (const m of attrs.matchAll(/\b([A-Za-z_$][A-Za-z0-9_$]*)\b/g)) {
    const def = constMap.get(m[1]!)
    if (def) extra += ` ${def.text}`
  }
  return extra ? `${attrs}${extra}` : attrs
}

function enclosingExprScope(clean: string, offs: number[], idx: number, constDefs: ClassConst[]): string {
  const insideConst = constDefs.find((c) => c.start <= idx && idx < c.end)
  if (insideConst) return insideConst.text
  const loBound = Math.max(0, idx - 600)
  const hiBound = Math.min(clean.length, idx + 600)
  let openPos = -1, openCh = '', pDepth = 0, bDepth = 0
  for (let k = idx - 1; k >= loBound; k--) {
    const c = clean[k]!
    if (c === ')') pDepth++
    else if (c === '(') { if (pDepth === 0) { openPos = k; openCh = '('; break } pDepth-- }
    else if (c === ']') bDepth++
    else if (c === '[') { if (bDepth === 0) { openPos = k; openCh = '['; break } bDepth-- }
    else if (c === ';' && pDepth === 0 && bDepth === 0) break
  }
  if (openPos >= 0) {
    const closeCh = openCh === '(' ? ')' : ']'
    let depth = 0
    for (let k = openPos; k < hiBound; k++) {
      const c = clean[k]!
      if (c === '"' || c === "'" || c === '`') { k = skipStr(clean, k) - 1; continue }
      if (c === openCh) depth++
      else if (c === closeCh && --depth === 0) return clean.slice(openPos, k + 1)
    }
  }
  // Check enclosing backtick template literal spanning multiple lines
  let tplStart = -1
  for (let k = idx - 1; k >= loBound; k--) {
    if (clean[k] === '`' && clean[k - 1] !== '\\') { tplStart = k; break }
    if (clean[k] === ';') break
  }
  if (tplStart >= 0) {
    const tplEnd = skipStr(clean, tplStart)
    if (tplEnd > idx) return clean.slice(tplStart, tplEnd)
  }
  return getLine(clean, offs, offsetToLine(offs, idx))
}

function hasTopLevelJsxAttr(attrs: string, name: string): boolean {
  for (let i = 0, depth = 0; i < attrs.length; ) {
    const c = attrs[i]!
    if (isQuoteStart(attrs, i)) { i = skipStr(attrs, i); continue }
    if (c === '{') { depth++; i++; continue }
    if (c === '}') { depth = Math.max(0, depth - 1); i++; continue }
    if (depth === 0 && /[A-Za-z_]/.test(c)) {
      const start = i
      while (i < attrs.length && /[A-Za-z0-9_-]/.test(attrs[i]!)) i++
      let k = i
      while (k < attrs.length && /\s/.test(attrs[k]!)) k++
      if (attrs.slice(start, i) === name && (attrs[k] ?? '') !== ':') return true
      continue
    }
    i++
  }
  return false
}

function extractCssBlock(src: string, anchor: RegExp): { body: string; offset: number } | null {
  const m = anchor.exec(src)
  const open = m ? src.indexOf('{', m.index) : -1
  if (open === -1) return null
  for (let i = open, depth = 0; i < src.length; i++) {
    if (src[i] === '{') depth++
    else if (src[i] === '}' && --depth === 0) return { body: src.slice(open + 1, i), offset: open + 1 }
  }
  return null
}

function checkDesktopParity(rootDir: string, add: (v: Violation) => void): void {
  const tokensPath = join(rootDir, 'src/web/tokens.css')
  if (!existsSync(tokensPath)) return
  const tokens = new Map<string, { light: string; dark: string }>()
  for (const m of stripCommentsPreserveLines(readFileSync(tokensPath, 'utf8'), 'css').matchAll(LD_RE)) {
    tokens.set(m[1]!, { light: m[2]!.toLowerCase(), dark: m[3]!.toLowerCase() })
  }
  const cmp = (file: string, offs: number[], pos: number, name: string, got: string, want: string, mode: string) => {
    if (got.toLowerCase() === want.toLowerCase()) return
    add({
      rule: 'desktop-token-parity', file, line: offsetToLine(offs, pos),
      message: `${name} (${mode}) is ${got.toLowerCase()}, expected ${want.toLowerCase()}`,
    })
  }
  const withFile = (rel: string, fn: (raw: string, offs: number[]) => void) => {
    const abs = join(rootDir, rel)
    if (existsSync(abs)) { const raw = readFileSync(abs, 'utf8'); fn(raw, buildLineOffsets(raw)) }
  }
  const checkBlock = (
    file: string, offs: number[], block: { body: string; offset: number } | null,
    mode: 'light' | 'dark', map?: Record<string, string>,
  ) => {
    if (!block) return
    for (const m of block.body.matchAll(CSS_HEX_RE)) {
      const target = map ? map[m[1]!] : m[1]!, tok = target ? tokens.get(target) : undefined
      if (tok) cmp(file, offs, block.offset + (m.index ?? 0), map ? `${m[1]!} (${target})` : m[1]!, m[2]!, tok[mode], mode)
    }
  }

  withFile('src/web/manifest.webmanifest', (raw, offs) => {
    const rel = 'src/web/manifest.webmanifest'
    const bg = /"background_color"\s*:\s*"(#[0-9a-fA-F]{3,8})"/i.exec(raw)
    if (bg && tokens.has('--surface-rail')) cmp(rel, offs, bg.index, 'background_color', bg[1]!, tokens.get('--surface-rail')!.light, 'light')
    const tc = /"theme_color"\s*:\s*"(#[0-9a-fA-F]{3,8})"/i.exec(raw)
    if (tc && tokens.has('--accent')) cmp(rel, offs, tc.index, 'theme_color', tc[1]!, tokens.get('--accent')!.light, 'light')
  })
  withFile('src/web/lib/i18n-react.ts', (raw, offs) => {
    const rail = tokens.get('--surface-rail')
    const m = /meta\.content\s*=\s*isDark\s*\?\s*['"](#[0-9a-fA-F]{3,8})['"]\s*:\s*['"](#[0-9a-fA-F]{3,8})['"]/.exec(raw)
    if (rail && m) {
      cmp('src/web/lib/i18n-react.ts', offs, m.index, 'theme-color meta', m[1]!, rail.dark, 'dark')
      cmp('src/web/lib/i18n-react.ts', offs, m.index, 'theme-color meta', m[2]!, rail.light, 'light')
    }
  })
  withFile('desktop/launcher/index.html', (raw, offs) => {
    const rel = 'desktop/launcher/index.html', clean = stripCommentsPreserveLines(raw, 'html'), rail = tokens.get('--surface-rail')
    if (rail) {
      const ml = /<meta[^>]*name="theme-color"[^>]*content="(#[0-9a-fA-F]{3,8})"[^>]*prefers-color-scheme:\s*light/i.exec(clean)
      if (ml) cmp(rel, offs, ml.index, 'meta[theme-color]', ml[1]!, rail.light, 'light')
      const md = /<meta[^>]*name="theme-color"[^>]*content="(#[0-9a-fA-F]{3,8})"[^>]*prefers-color-scheme:\s*dark/i.exec(clean)
      if (md) cmp(rel, offs, md.index, 'meta[theme-color]', md[1]!, rail.dark, 'dark')
    }
    checkBlock(rel, offs, extractCssBlock(clean, /:root\s*\{/), 'light')
    checkBlock(rel, offs, extractCssBlock(clean, /@media\s*\(prefers-color-scheme:\s*dark\)\s*\{/), 'dark')
    for (const m of clean.matchAll(LD_RE)) {
      const tok = tokens.get(m[1]!)
      if (!tok) continue
      cmp(rel, offs, m.index ?? 0, m[1]!, m[2]!, tok.light, 'light-dark light')
      cmp(rel, offs, m.index ?? 0, m[1]!, m[3]!, tok.dark, 'light-dark dark')
    }
  })
  withFile('desktop/src-tauri/src/lib.rs', (raw, offs) => {
    const rel = 'desktop/src-tauri/src/lib.rs'
    checkBlock(rel, offs, extractCssBlock(raw, /(?<![a-zA-Z0-9\]"'-])#tycho-desktop-update-bar\s*\{/), 'light', TDU_MAP)
    checkBlock(rel, offs, extractCssBlock(raw, /:root:not\(\[data-theme="light"\]\)\s+#tycho-desktop-update-bar\s*\{/), 'dark', TDU_MAP)
    checkBlock(rel, offs, extractCssBlock(raw, /:root\[data-theme="dark"\]\s+#tycho-desktop-update-bar\s*\{/), 'dark', TDU_MAP)
  })
}

export function runUiSpecCheck(rootDir: string = ROOT_DIR): UiSpecReport {
  const started = performance.now()
  const violations: Violation[] = []
  const add = (v: Violation) => violations.push(v)
  const webFiles = walkFiles(rootDir, 'src/web', new Set(['.ts', '.tsx', '.css', '.html']))
  const launcherRel = 'desktop/launcher/index.html'
  const allScanned = existsSync(join(rootDir, launcherRel)) ? [...webFiles, launcherRel] : webFiles

  for (const rel of allScanned) {
    const raw = readFileSync(join(rootDir, rel), 'utf8')
    const ext = extname(rel).toLowerCase()
    const clean = stripCommentsPreserveLines(raw, ext === '.css' ? 'css' : ext === '.html' ? 'html' : 'ts')
    const offs = buildLineOffsets(raw)
    const isWeb = rel.startsWith('src/web/'), isTsx = ext === '.tsx', isComp = rel.startsWith('src/web/components/') && isTsx
    const hit = (rule: RuleId, pos: number, message: string) => {
      const line = offsetToLine(offs, pos)
      add({ rule, file: rel, line, message, snippet: getLine(raw, offs, line) })
    }

    if (isWeb && (ext === '.ts' || ext === '.tsx' || ext === '.css') && rel !== 'src/web/tokens.css') {
      for (const m of clean.matchAll(HEX_RE)) {
        const line = offsetToLine(offs, m.index ?? 0), snip = getLine(raw, offs, line)
        if (HASH_ALLOW.has(m[0].toLowerCase()) || (rel === 'src/web/lib/i18n-react.ts' && /\bmeta\.content\s*=/.test(snip))) continue
        add({ rule: 'no-raw-hex', file: rel, line, message: `Raw hex ${m[0]} banned outside tokens.css`, snippet: snip })
      }
    }
    for (const m of clean.matchAll(TRANS_ALL_RE)) hit('no-transition-all', m.index ?? 0, `Banned '${m[0]}'`)
    for (const m of clean.matchAll(FW550_RE)) hit('no-font-weight-550', m.index ?? 0, 'Forbidden weight 550')
    if (rel.startsWith('src/web/components/ui/')) {
      for (const m of clean.matchAll(/data-\[ending-style\]:hidden/g)) {
        hit('no-toast-ending-hidden', m.index ?? 0, 'data-[ending-style]:hidden aborts exit animation')
      }
    }
    if (!isWeb || !isTsx) continue

    const tags = parseJsxTags(clean)
    const constDefs = extractClassConsts(clean)
    const constMap = new Map(constDefs.map((c) => [c.name, c]))
    const usedOnCtrl = new Set<string>()
    if (isComp) {
      for (const tag of tags) {
        if (tag.tagName === 'details' || tag.tagName === 'select' || tag.tagName === 'dialog') hit('no-raw-legacy-primitives', tag.start, `Raw <${tag.tagName}> banned`)
        if (tag.tagName === 'input' && RAW_CHK_RE.test(tag.attrs)) hit('no-raw-checkbox-radio', tag.start, 'Raw checkbox/radio <input> banned')
      }
      for (const m of clean.matchAll(/\b(?:window|globalThis)\.(confirm|alert|prompt)\s*\(/g)) hit('no-raw-legacy-primitives', m.index ?? 0, `Banned ${m[0]}`)
    }
    for (const tag of tags) {
      if (hasTopLevelJsxAttr(tag.attrs, 'draggable')) hit('no-html5-draggable', tag.start, `HTML5 draggable on <${tag.tagName}> banned`)
      const isCtrl = ['input', 'textarea', 'button', 'Button'].includes(tag.tagName) || tag.tagName.endsWith('.Input')
      if (isCtrl) {
        for (const m of tag.attrs.matchAll(/\b([A-Za-z_$][A-Za-z0-9_$]*)\b/g)) {
          if (constMap.has(m[1]!)) usedOnCtrl.add(m[1]!)
        }
        const effAttrs = expandConsts(tag.attrs, constMap)
        if (/(?<![A-Za-z0-9_-])outline-none(?![A-Za-z0-9_-])/.test(effAttrs)) {
          if (!SELF_FOCUS_RE.test(effAttrs) && !tag.ancestors.some((a) => PARENT_FOCUS_RE.test(expandConsts(a.attrs, constMap)))) {
            hit('no-naked-outline-none', tag.start, `Naked outline-none on <${tag.tagName}> lacks focus indicator`)
          }
        }
      }
      if (!/\baria-hidden\s*=\s*(?:["']true["']|\{\s*true\s*\})/.test(tag.attrs)) {
        for (const om of tag.attrs.matchAll(LOW_OP_RE)) {
          if (OP_PREFIX_OK.test(om[1] ?? '') || OP_GUARD_OK.test(tag.attrs.slice(Math.max(0, (om.index ?? 0) - 80), om.index ?? 0))) continue
          hit('no-resting-low-opacity', tag.attrsStart + (om.index ?? 0), `Resting low opacity '${om[0]}' on <${tag.tagName}>`)
        }
      }
    }
    for (const def of constDefs) {
      if (CTRL_CONST_RE.test(def.name) && !usedOnCtrl.has(def.name) && /(?<![A-Za-z0-9_-])outline-none(?![A-Za-z0-9_-])/.test(def.text) && !SELF_FOCUS_RE.test(def.text)) {
        hit('no-naked-outline-none', def.start, `Naked outline-none in ${def.name} lacks focus indicator`)
      }
      for (const om of def.text.matchAll(LOW_OP_RE)) {
        if (OP_PREFIX_OK.test(om[1] ?? '') || OP_GUARD_OK.test(def.text.slice(Math.max(0, (om.index ?? 0) - 80), om.index ?? 0))) continue
        hit('no-resting-low-opacity', def.start + (om.index ?? 0), `Resting low opacity '${om[0]}' in ${def.name}`)
      }
    }
    for (const am of clean.matchAll(LOOP_ANIM_RE)) {
      const idx = am.index ?? 0
      let host: JsxTag | undefined
      for (const t of tags) if (t.attrsStart <= idx && idx < t.end && (!host || t.attrsStart >= host.attrsStart)) host = t
      const scope = host ? expandConsts(host.attrs, constMap) : enclosingExprScope(clean, offs, idx, constDefs)
      if (!scope.includes('motion-reduce:animate-none')) hit('motion-reduce-on-loops', idx, `${am[0]} requires motion-reduce:animate-none`)
    }
    for (const zm of clean.matchAll(/(?<![A-Za-z0-9_-])z-\[\d+\]/g)) hit('no-hardcoded-z-index', zm.index ?? 0, `Hardcoded ${zm[0]} banned`)
  }

  checkDesktopParity(rootDir, add)
  const rules = {} as Record<RuleId, { passed: boolean; count: number }>
  for (const id of ALL_RULES) rules[id] = { passed: true, count: 0 }
  for (const v of violations) { rules[v.rule].count++; rules[v.rule].passed = false }
  return { ok: violations.length === 0, filesScanned: allScanned.length, durationMs: +(performance.now() - started).toFixed(1), rules, violations }
}

if (import.meta.main) {
  const report = runUiSpecCheck(ROOT_DIR)
  if (process.argv.includes('--json')) console.log(JSON.stringify(report, null, 2))
  else {
    const passed = ALL_RULES.filter((r) => report.rules[r].passed).length
    console.log(`Tycho UI Spec Guardrail (${passed}/${ALL_RULES.length} PASS, ${report.filesScanned} files, ${report.durationMs}ms)`)
    for (const id of ALL_RULES) console.log(`  [${report.rules[id].passed ? 'PASS' : 'FAIL'}] ${id}${report.rules[id].passed ? '' : ` (${report.rules[id].count})`}`)
    for (const v of report.violations) console.error(`  ${v.file}:${v.line} [${v.rule}] ${v.message}${v.snippet ? `\n    > ${v.snippet}` : ''}`)
  }
  if (!report.ok) process.exitCode = 1
}
