import { Extension, Node, mergeAttributes, type AnyExtension, type Editor } from '@tiptap/core'
import { Markdown } from '@tiptap/markdown'
import Placeholder from '@tiptap/extension-placeholder'
import { Table, TableCell, TableHeader, TableRow } from '@tiptap/extension-table'
import TaskItem from '@tiptap/extension-task-item'
import TaskList from '@tiptap/extension-task-list'
import { Plugin, PluginKey, TextSelection } from '@tiptap/pm/state'
import { Decoration, DecorationSet, type EditorView } from '@tiptap/pm/view'
import StarterKit from '@tiptap/starter-kit'

declare module '@tiptap/core' {
  interface Commands<ReturnType> {
    humanLockedBlock: {
      setHumanLockedBlock: (attrs?: { lockId?: string | null }) => ReturnType
      toggleHumanLockedBlock: (attrs?: { lockId?: string | null }) => ReturnType
      unsetHumanLockedBlock: () => ReturnType
    }
  }
}

export type WikiLinkOption = {
  path: string
  title?: string
  summary?: string
}

export type WikiSuggestState = {
  from: number
  to: number
  query: string
  top: number
  left: number
}

export type HumanLockedBlockOptions = {
  label: string
  HTMLAttributes: Record<string, unknown>
}

export type WikiEditorToolbarState = {
  canUndo: boolean
  canRedo: boolean
  h1: boolean
  h2: boolean
  h3: boolean
  bold: boolean
  italic: boolean
  strike: boolean
  code: boolean
  bulletList: boolean
  orderedList: boolean
  taskList: boolean
  blockquote: boolean
  codeBlock: boolean
  link: boolean
  inTable: boolean
  humanLocked: boolean
}

const HUMAN_LOCKED_START_RE = /^[ \t]*<!--\s*tycho:human-locked(?::[\w.-]+)?\s*-->/m
const HUMAN_LOCKED_BLOCK_RE =
  /^[ \t]*<!--\s*tycho:human-locked(?::([\w.-]+))?\s*-->[ \t]*(?:\r?\n)?([\s\S]*?)(?:\r?\n)?[ \t]*<!--\s*\/tycho:human-locked(?::[\w.-]+)?\s*-->[ \t]*(?:\r?\n|$)/
const WIKILINK_INLINE_RE = /^\[\[([^[\]\n]+)\]\]/
const WIKILINK_GLOBAL_RE = /\[\[([^[\]\n]+)\]\]/g
const ESCAPED_WIKILINK_RE = /\\\[\\\[((?:\\.|[^\]\n])+?)\\\]\\\]/g
const SAFE_HREF_RE = /^(?:https?:\/\/|mailto:|\/|\.{1,2}\/|#)/i
const WIKILINK_DECO_KEY = new PluginKey<DecorationSet>('tychoWikiLinkDecoration')

export function normalizeWikiHref(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed || /^(?:javascript|data|vbscript):/i.test(trimmed)) return null
  return SAFE_HREF_RE.test(trimmed) ? trimmed : `https://${trimmed}`
}

export function stripMdExt(path: string): string {
  return path.replace(/\.md$/i, '')
}

export function filterWikiPages(
  pages: ReadonlyArray<WikiLinkOption> | undefined,
  query: string,
  limit = 10,
): WikiLinkOption[] {
  if (!pages?.length) return []
  const q = query.trim().toLowerCase()
  const out: WikiLinkOption[] = []
  for (const page of pages) {
    const title = page.title?.trim() ?? ''
    const summary = page.summary?.trim() ?? ''
    if (
      q &&
      !page.path.toLowerCase().includes(q) &&
      !title.toLowerCase().includes(q) &&
      !summary.toLowerCase().includes(q)
    ) {
      continue
    }
    out.push(page)
    if (out.length >= limit) break
  }
  return out
}

export function selectWikiEditorState(ed: Editor | null): WikiEditorToolbarState {
  return {
    canUndo: ed ? ed.can().undo() : false,
    canRedo: ed ? ed.can().redo() : false,
    h1: ed ? ed.isActive('heading', { level: 1 }) : false,
    h2: ed ? ed.isActive('heading', { level: 2 }) : false,
    h3: ed ? ed.isActive('heading', { level: 3 }) : false,
    bold: ed ? ed.isActive('bold') : false,
    italic: ed ? ed.isActive('italic') : false,
    strike: ed ? ed.isActive('strike') : false,
    code: ed ? ed.isActive('code') : false,
    bulletList: ed ? ed.isActive('bulletList') : false,
    orderedList: ed ? ed.isActive('orderedList') : false,
    taskList: ed ? ed.isActive('taskList') : false,
    blockquote: ed ? ed.isActive('blockquote') : false,
    codeBlock: ed ? ed.isActive('codeBlock') : false,
    link: ed ? ed.isActive('link') : false,
    inTable: ed ? ed.isActive('table') : false,
    humanLocked: ed ? ed.isActive('humanLockedBlock') : false,
  }
}

export function computeWikiSuggest(
  ed: Editor,
  host: HTMLElement | null,
  hasPages: boolean,
): WikiSuggestState | null {
  if (!ed.isEditable || !hasPages || !host) return null
  const { selection } = ed.state
  if (!selection.empty || ed.isActive('codeBlock') || ed.isActive('code')) return null
  const { $from } = selection
  const before = $from.parent.textBetween(0, $from.parentOffset, '\uFFFC', '\uFFFC')
  const match = /\[\[([^[\]\n\uFFFC]*)$/.exec(before)
  if (!match) return null
  let coords: { left: number; bottom: number }
  try {
    coords = ed.view.coordsAtPos(selection.from)
  } catch {
    return null
  }
  const hostRect = host.getBoundingClientRect()
  const left = Math.max(8, Math.min(coords.left - hostRect.left, Math.max(8, hostRect.width - 280)))
  const top = Math.max(40, coords.bottom - hostRect.top + 6)
  return {
    from: selection.from - match[0].length,
    to: selection.from,
    query: match[1] ?? '',
    top,
    left,
  }
}

export function insertWikiLinkIntoEditor(
  editor: Editor,
  path: string,
  range?: { from: number; to: number },
): void {
  const target = stripMdExt(path)
  if (!target) return
  if (range) {
    const docSize = editor.state.doc.content.size
    const after = editor.state.doc.textBetween(range.to, Math.min(docSize, range.to + 2), '', '')
    const to = after === ']]' ? range.to + 2 : range.to
    editor.chain().focus().insertContentAt({ from: range.from, to }, `[[${target}]]`).run()
  } else {
    editor.chain().focus().insertContent(`[[${target}]]`).run()
  }
}

export function insertWikiLinkViaView(
  view: EditorView,
  path: string,
  range: { from: number; to: number },
): void {
  const target = stripMdExt(path)
  if (!target) return
  const docSize = view.state.doc.content.size
  const after = view.state.doc.textBetween(range.to, Math.min(docSize, range.to + 2), '', '')
  const to = after === ']]' ? range.to + 2 : range.to
  view.dispatch(view.state.tr.insertText(`[[${target}]]`, range.from, to).scrollIntoView())
}

export function unwrapHumanLockedAtPos(editor: Editor, pos: number): void {
  editor.chain().focus().command(({ tr, state }) => {
    const target = state.doc.nodeAt(pos)
    if (!target || target.type.name !== 'humanLockedBlock') return false
    tr.replaceWith(pos, pos + target.nodeSize, target.content)
    return true
  }).run()
}

export function attachToolbarRovingFocus(bar: HTMLElement): () => void {
  if (typeof HTMLElement === 'undefined' || 'focusGroup' in HTMLElement.prototype) return () => {}
  const getButtons = () =>
    Array.from(bar.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'))
  const syncTabs = (activeBtn?: HTMLButtonElement) => {
    const items = getButtons()
    const current = activeBtn && items.includes(activeBtn) ? activeBtn : items[0]
    items.forEach((btn) => { btn.tabIndex = btn === current ? 0 : -1 })
  }
  syncTabs()
  const onFocusIn = (e: FocusEvent) => {
    if (e.target instanceof HTMLButtonElement) syncTabs(e.target)
  }
  const onKeyDown = (e: KeyboardEvent) => {
    const items = getButtons()
    const idx = items.indexOf(document.activeElement as HTMLButtonElement)
    if (idx < 0 || !items.length) return
    let nextIdx = -1
    if (e.key === 'ArrowRight') nextIdx = (idx + 1) % items.length
    else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + items.length) % items.length
    else if (e.key === 'Home') nextIdx = 0
    else if (e.key === 'End') nextIdx = items.length - 1
    if (nextIdx >= 0) {
      e.preventDefault()
      const target = items[nextIdx]!
      syncTabs(target)
      target.focus()
    }
  }
  bar.addEventListener('focusin', onFocusIn)
  bar.addEventListener('keydown', onKeyDown)
  return () => {
    bar.removeEventListener('focusin', onFocusIn)
    bar.removeEventListener('keydown', onKeyDown)
  }
}

export function createSaveShortcutExtension(getOnSave: () => (() => void) | undefined): AnyExtension {
  return Extension.create({
    name: 'tychoSaveShortcut',
    addKeyboardShortcuts() {
      return {
        'Mod-s': () => {
          getOnSave()?.()
          return true
        },
      }
    },
  })
}

function findEnclosingLockedDepth(state: Editor['state']): number {
  const { $from } = state.selection
  for (let d = $from.depth; d > 0; d--) {
    if ($from.node(d).type.name === 'humanLockedBlock') return d
  }
  return -1
}

/**
 * Custom Tiptap container node for Tycho `<!-- tycho:human-locked -->` regions.
 * Preserves optional `:lockId` suffixes and lossless inner Markdown round-trip.
 */
export const HumanLockedBlock = Node.create<HumanLockedBlockOptions>({
  name: 'humanLockedBlock',
  group: 'block',
  content: 'block+',
  defining: true,

  addOptions() {
    return { label: '人工保护区 · AI 不会自动修改', HTMLAttributes: {} }
  },

  addAttributes() {
    return {
      lockId: {
        default: null,
        parseHTML: (element: HTMLElement) => element.getAttribute('data-lock-id') || null,
        renderHTML: (attrs: { lockId?: string | null }) =>
          attrs.lockId ? { 'data-lock-id': String(attrs.lockId) } : {},
      },
    }
  },

  parseHTML() {
    return [{ tag: 'div[data-human-locked]' }]
  },

  renderHTML({ node, HTMLAttributes }) {
    const lockId = typeof node.attrs.lockId === 'string' && node.attrs.lockId.trim()
      ? node.attrs.lockId.trim()
      : null
    const header = lockId ? `${this.options.label} (${lockId})` : this.options.label
    return [
      'div',
      mergeAttributes(
        { 'data-human-locked': '', 'data-lock-label': header, role: 'region', 'aria-label': header },
        this.options.HTMLAttributes,
        HTMLAttributes,
      ),
      0,
    ]
  },

  markdownTokenName: 'humanLockedBlock',

  markdownTokenizer: {
    name: 'humanLockedBlock',
    level: 'block',
    start(src: string) {
      const match = HUMAN_LOCKED_START_RE.exec(src)
      return match ? match.index : -1
    },
    tokenize(src, _tokens, lexer) {
      const match = HUMAN_LOCKED_BLOCK_RE.exec(src)
      if (!match) return undefined
      const lockId = match[1] || null
      const innerRaw = (match[2] ?? '')
        .replace(/^(?:[ \t]*\r?\n)+/, '')
        .replace(/(?:\r?\n[ \t]*)+$/, '')
      const tokens = innerRaw ? lexer.blockTokens(innerRaw) : []
      return { type: 'humanLockedBlock', raw: match[0], lockId, tokens }
    },
  },

  parseMarkdown(token, helpers) {
    const parseBlocks = helpers.parseBlockChildren ?? helpers.parseChildren
    const children = token.tokens?.length ? parseBlocks(token.tokens) : []
    const content = children.length > 0 ? children : [helpers.createNode('paragraph')]
    const lockId = typeof token.lockId === 'string' && token.lockId.trim() ? token.lockId.trim() : null
    return helpers.createNode('humanLockedBlock', lockId ? { lockId } : undefined, content)
  },

  renderMarkdown(node, helpers) {
    const lockId = typeof node.attrs?.lockId === 'string' && node.attrs.lockId.trim()
      ? node.attrs.lockId.trim()
      : null
    const openTag = lockId ? `<!-- tycho:human-locked:${lockId} -->` : '<!-- tycho:human-locked -->'
    const closeTag = '<!-- /tycho:human-locked -->'
    const rendered = node.content?.length ? helpers.renderChildren(node.content, '\n\n') : ''
    const trimmed = rendered.replace(/^(?:[ \t]*\r?\n)+/, '').replace(/(?:\r?\n[ \t]*)+$/, '')
    if (!trimmed || trimmed === '&nbsp;') return `${openTag}\n\n${closeTag}`
    return `${openTag}\n${trimmed}\n${closeTag}`
  },

  addCommands() {
    return {
      setHumanLockedBlock: (attrs) => ({ commands }) => commands.wrapIn(this.name, attrs),
      unsetHumanLockedBlock: () => ({ state, tr, dispatch }) => {
        const depth = findEnclosingLockedDepth(state)
        if (depth < 0) return false
        const start = state.selection.$from.before(depth)
        const node = state.doc.nodeAt(start)
        if (!node || node.type.name !== this.name) return false
        if (dispatch) {
          tr.replaceWith(start, start + node.nodeSize, node.content)
          dispatch(tr.scrollIntoView())
        }
        return true
      },
      toggleHumanLockedBlock: (attrs) => ({ state, commands }) =>
        findEnclosingLockedDepth(state) >= 0
          ? commands.unsetHumanLockedBlock()
          : commands.wrapIn(this.name, attrs),
    }
  },

  addKeyboardShortcuts() {
    return {
      'Mod-Enter': () => {
        const { state, view } = this.editor
        const depth = findEnclosingLockedDepth(state)
        if (depth < 0) return false
        const afterPos = state.selection.$from.after(depth)
        const paragraphType = state.schema.nodes.paragraph
        if (!paragraphType) return false
        const tr = state.tr.insert(afterPos, paragraphType.create())
        tr.setSelection(TextSelection.create(tr.doc, afterPos + 1))
        view.dispatch(tr.scrollIntoView())
        return true
      },
    }
  },
})

function buildWikiLinkDecorations(doc: Editor['state']['doc']): DecorationSet {
  const decorations: Decoration[] = []
  doc.descendants((node, pos, parent) => {
    if (node.type.name === 'codeBlock') return false
    if (!node.isText || !node.text || parent?.type.name === 'codeBlock') return
    if (node.marks.some((mark) => mark.type.spec.code)) return
    WIKILINK_GLOBAL_RE.lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = WIKILINK_GLOBAL_RE.exec(node.text)) !== null) {
      decorations.push(
        Decoration.inline(pos + match.index, pos + match.index + match[0].length, {
          class: 'tycho-wikilink-token',
        }),
      )
    }
  })
  return DecorationSet.create(doc, decorations)
}

/**
 * Preserves `[[wikilink]]` syntax cleanly during marked parsing (preventing underscores
 * inside targets from turning into italic emphasis) and adds subtle WYSIWYG highlighting.
 */
export const WikiLinkExtension = Extension.create({
  name: 'wikiLink',
  markdownTokenName: 'wikiLink',
  markdownTokenizer: {
    name: 'wikiLink',
    level: 'inline',
    start: '[[',
    tokenize(src: string) {
      const match = WIKILINK_INLINE_RE.exec(src)
      if (!match) return undefined
      return { type: 'wikiLink', raw: match[0], text: match[0] }
    },
  },
  parseMarkdown(token, helpers) {
    return helpers.createTextNode(token.text || token.raw || '')
  },
  addProseMirrorPlugins() {
    return [
      new Plugin<DecorationSet>({
        key: WIKILINK_DECO_KEY,
        state: {
          init: (_config, state) => buildWikiLinkDecorations(state.doc),
          apply: (tr, oldSet, _oldState, newState) =>
            tr.docChanged ? buildWikiLinkDecorations(newState.doc) : oldSet,
        },
        props: {
          decorations(state) {
            return WIKILINK_DECO_KEY.getState(state)
          },
        },
      }),
    ]
  },
})

function unescapeWikiLinksInLine(line: string): string {
  let out = ''
  let i = 0
  let plainStart = 0
  const flushPlain = (end: number) => {
    if (end <= plainStart) return
    out += line.slice(plainStart, end).replace(ESCAPED_WIKILINK_RE, (_m, inner: string) =>
      `[[${inner.replace(/\\([\\`*_[\]~])/g, '$1')}]]`)
  }
  while (i < line.length) {
    if (line[i] === '`') {
      let ticks = 1
      while (i + ticks < line.length && line[i + ticks] === '`') ticks++
      const closeIdx = line.indexOf('`'.repeat(ticks), i + ticks)
      if (closeIdx !== -1) {
        flushPlain(i)
        out += line.slice(i, closeIdx + ticks)
        i = closeIdx + ticks
        plainStart = i
        continue
      }
      i += ticks
      continue
    }
    i++
  }
  flushPlain(line.length)
  return out
}

/**
 * Restores `[[wikilink]]` tokens escaped by `@tiptap/markdown`'s `escapeMarkdownSyntax`
 * outside fenced code blocks and inline code spans.
 */
export function unescapeWikiLinksInMarkdown(markdown: string): string {
  if (!markdown.includes('\\[\\[')) return markdown
  let activeFence: { char: string; len: number } | null = null
  return markdown
    .split('\n')
    .map((line) => {
      const trimmed = line.replace(/\r$/, '')
      const fenceMatch = /^[ \t]{0,3}(`{3,}|~{3,})(.*)$/.exec(trimmed)
      if (activeFence) {
        const closeRe = new RegExp(`^[ \\t]{0,3}${activeFence.char}{${activeFence.len},}[ \\t]*$`)
        if (closeRe.test(trimmed)) activeFence = null
        return line
      }
      if (fenceMatch) {
        const marker = fenceMatch[1]!
        const rest = fenceMatch[2] ?? ''
        if (marker[0] === '~' || !rest.includes('`')) {
          activeFence = { char: marker[0]!, len: marker.length }
          return line
        }
      }
      return unescapeWikiLinksInLine(line)
    })
    .join('\n')
}

export function serializeEditorMarkdown(editor: Editor): string {
  return unescapeWikiLinksInMarkdown(editor.getMarkdown())
}

export function createWikiTiptapExtensions(options?: {
  placeholder?: string | (() => string)
  humanLockedExtension?: AnyExtension
  extraExtensions?: AnyExtension[]
}): AnyExtension[] {
  const placeholderOpt = options?.placeholder
  const extensions: AnyExtension[] = [
    StarterKit.configure({
      link: { openOnClick: false, autolink: true, linkOnPaste: true },
    }),
    Table.configure({ resizable: false }),
    TableRow,
    TableHeader,
    TableCell,
    TaskList,
    TaskItem.configure({ nested: true }),
    Markdown.configure({
      indentation: { style: 'space', size: 2 },
      markedOptions: { gfm: true, breaks: false },
    }),
    WikiLinkExtension,
    options?.humanLockedExtension ?? HumanLockedBlock,
  ]
  if (placeholderOpt !== undefined) {
    extensions.push(
      Placeholder.configure({
        placeholder: typeof placeholderOpt === 'function' ? () => placeholderOpt() : placeholderOpt,
      }),
    )
  }
  if (options?.extraExtensions?.length) extensions.push(...options.extraExtensions)
  return extensions
}
