import {
  EditorContent, NodeViewContent, NodeViewWrapper, ReactNodeViewRenderer,
  useEditor, useEditorState, type ReactNodeViewProps,
} from '@tiptap/react'
import {
  Bold, Code, FileSymlink, Heading1, Heading2, Heading3, Italic, Link2, List,
  ListOrdered, ListTodo, Lock, LockOpen, Minus, Quote, Redo2, SquareCode,
  Strikethrough, Table2, Trash2, Undo2, type LucideIcon,
} from 'lucide-react'
import {
  Fragment, useCallback, useEffect, useMemo, useRef, useState,
  type MouseEvent as ReactMouseEvent,
} from 'react'
import { isImeEvent } from '../../lib/api.ts'
import { useLocale } from '../../lib/i18n-react.ts'
import { Button, INPUT_CLS, Tooltip, cn } from './index.ts'
import { Popover } from './overlays.tsx'
import {
  HumanLockedBlock, attachToolbarRovingFocus, computeWikiSuggest, createSaveShortcutExtension,
  createWikiTiptapExtensions, filterWikiPages, insertWikiLinkIntoEditor, insertWikiLinkViaView,
  normalizeWikiHref, selectWikiEditorState, serializeEditorMarkdown, stripMdExt,
  unwrapHumanLockedAtPos, type WikiLinkOption, type WikiSuggestState,
} from './wiki-tiptap-extensions.ts'

export type { WikiLinkOption }

export type WikiWysiwygEditorProps = {
  value: string
  onChange: (nextMarkdown: string) => void
  onSave?: () => void
  pages?: ReadonlyArray<WikiLinkOption>
  placeholder?: string
  readOnly?: boolean
  ariaLabel?: string
  className?: string
}

type ToolItem = { key: string; label: string; icon: LucideIcon; active?: boolean; pressed?: boolean; disabled?: boolean; run: () => void }
type ToolGroup = { key: string; label: string; items: ToolItem[] }

const tBtn = (key: string, label: string, icon: LucideIcon, run: () => void, active?: boolean, disabled?: boolean): ToolItem =>
  ({ key, label, icon, run, active, pressed: active !== undefined ? active : undefined, disabled })

const ICO = 'h-3.5 w-3.5'
const TOOL_BTN_CLS =
  'min-h-[var(--control-sm)] min-w-[var(--control-sm)] px-1.5 py-1 ' +
  '[@media(pointer:coarse)]:min-h-[var(--control-touch)] [@media(pointer:coarse)]:min-w-[var(--control-touch)]'
const SEP_CLS = 'mx-0.5 h-4 shrink-0 border-l border-border-subtle'
const LOCK_UNWRAP_CLS =
  'ml-auto inline-flex min-h-[24px] [@media(pointer:coarse)]:min-h-[var(--control-touch)] ' +
  'items-center gap-1 rounded-control px-1.5 py-0.5 text-caption text-status-warning-fg ' +
  'hover:bg-status-warning-bg cursor-pointer transition-[background-color] duration-[var(--duration-fast)] ease-ui'

function HumanLockedNodeView({ node, editor, getPos }: ReactNodeViewProps) {
  const { trLabel } = useLocale()
  const lockId = typeof node.attrs.lockId === 'string' && node.attrs.lockId.trim()
    ? node.attrs.lockId.trim()
    : null
  const label = trLabel('Human-locked area · AI will not modify', '人工保护区 · AI 不会自动修改')
  const unlockLabel = trLabel('Unlock region', '解除锁定')

  return (
    <NodeViewWrapper
      as="div"
      data-human-locked=""
      data-lock-id={lockId ?? undefined}
      role="region"
      aria-label={lockId ? `${label} (${lockId})` : label}
      className="tycho-human-locked-card border-status-warning-stroke bg-status-warning-bg/35"
    >
      <div contentEditable={false} className="tycho-human-locked-bar">
        <Lock className={ICO} aria-hidden="true" />
        <span className="min-w-0 truncate">{label}</span>
        {lockId && (
          <code className="rounded-chip border border-status-warning-stroke bg-card px-1.5 py-0.5 font-code text-micro text-status-warning-fg">
            {lockId}
          </code>
        )}
        {editor.isEditable && (
          <button
            type="button"
            aria-label={unlockLabel}
            title={unlockLabel}
            className={LOCK_UNWRAP_CLS}
            onClick={() => {
              const pos = typeof getPos === 'function' ? getPos() : undefined
              if (typeof pos === 'number') unwrapHumanLockedAtPos(editor, pos)
            }}
          >
            <LockOpen className="h-3 w-3" aria-hidden="true" />
            <span>{unlockLabel}</span>
          </button>
        )}
      </div>
      <NodeViewContent className="tycho-human-locked-body" />
    </NodeViewWrapper>
  )
}

const HumanLockedBlockWithView = HumanLockedBlock.extend({
  addNodeView() {
    return ReactNodeViewRenderer(HumanLockedNodeView)
  },
})

/**
 * Strictly lazy-only headless Tiptap v3 WYSIWYG Markdown editor with lossless
 * `<!-- tycho:human-locked -->` & `[[wikilink]]` round-trip.
 * Import via `React.lazy(() => import('../ui/WikiWysiwygEditor.tsx'))`; NEVER re-export from `ui/index.ts`.
 */
export function WikiWysiwygEditor({
  value,
  onChange,
  onSave,
  pages,
  placeholder,
  readOnly = false,
  ariaLabel,
  className,
}: WikiWysiwygEditorProps) {
  const { tr, trLabel } = useLocale()
  const lbl = (zh: string, en: string) => trLabel(en, zh)

  const containerRef = useRef<HTMLDivElement | null>(null)
  const toolbarRef = useRef<HTMLDivElement | null>(null)
  const lastEmittedRef = useRef<string>(value)
  const isSyncingRef = useRef(false)
  const callbacksRef = useRef({ onChange, onSave, pages })
  callbacksRef.current = { onChange, onSave, pages }

  const resolvedPlaceholder = placeholder ?? lbl('输入正文内容，键入 [[ 插入页面双链…', 'Write content, type [[ for wiki links…')
  const placeholderRef = useRef(resolvedPlaceholder)
  placeholderRef.current = resolvedPlaceholder
  const resolvedAriaLabel = ariaLabel ?? lbl('所见即所得文档编辑器', 'WYSIWYG document editor')

  const [suggest, setSuggest] = useState<WikiSuggestState | null>(null)
  const [activeSuggestIdx, setActiveSuggestIdx] = useState(0)
  const suggestRef = useRef<WikiSuggestState | null>(null)
  suggestRef.current = suggest
  const activeIdxRef = useRef(0)
  activeIdxRef.current = activeSuggestIdx

  const [linkOpen, setLinkOpen] = useState(false)
  const [linkUrl, setLinkUrl] = useState('')
  const [linkText, setLinkText] = useState('')
  const [linkErr, setLinkErr] = useState<string | null>(null)
  const [wikiOpen, setWikiOpen] = useState(false)
  const [wikiQuery, setWikiQuery] = useState('')

  const suggestItems = useMemo(() => (suggest ? filterWikiPages(pages, suggest.query) : []), [pages, suggest])
  const suggestItemsRef = useRef<WikiLinkOption[]>(suggestItems)
  suggestItemsRef.current = suggestItems
  const wikiPopoverItems = useMemo(() => filterWikiPages(pages, wikiQuery), [pages, wikiQuery])

  const extensions = useMemo(
    () =>
      createWikiTiptapExtensions({
        placeholder: () => placeholderRef.current,
        humanLockedExtension: HumanLockedBlockWithView,
        extraExtensions: [createSaveShortcutExtension(() => callbacksRef.current.onSave)],
      }),
    [],
  )

  const syncSuggest = useCallback((ed: NonNullable<ReturnType<typeof useEditor>>) => {
    const next = computeWikiSuggest(ed, containerRef.current, Boolean(callbacksRef.current.pages?.length))
    setSuggest((prev) => {
      if (next && prev?.query !== next.query) setActiveSuggestIdx(0)
      return next
    })
  }, [])

  const editor = useEditor({
    extensions,
    content: value,
    contentType: 'markdown',
    editable: !readOnly,
    editorProps: {
      attributes: { 'aria-label': resolvedAriaLabel, spellcheck: 'true' },
      handleKeyDown: (view, event) => {
        const cur = suggestRef.current
        if (!cur || isImeEvent(event)) return false
        const items = suggestItemsRef.current
        if (event.key === 'Escape') { event.preventDefault(); setSuggest(null); return true }
        if (!items.length) return false
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          event.preventDefault()
          const delta = event.key === 'ArrowDown' ? 1 : -1
          setActiveSuggestIdx((idx) => (idx + delta + items.length) % items.length)
          return true
        }
        if (event.key === 'Enter' || event.key === 'Tab') {
          const picked = items[activeIdxRef.current] ?? items[0]
          if (!picked) return false
          event.preventDefault()
          insertWikiLinkViaView(view, picked.path, cur)
          setSuggest(null)
          return true
        }
        return false
      },
    },
    onUpdate: ({ editor: ed }) => {
      syncSuggest(ed)
      if (isSyncingRef.current) return
      const next = serializeEditorMarkdown(ed)
      if (next === lastEmittedRef.current) return
      lastEmittedRef.current = next
      callbacksRef.current.onChange(next)
    },
    onSelectionUpdate: ({ editor: ed }) => syncSuggest(ed),
    onBlur: () => setSuggest(null),
  })

  useEffect(() => { editor?.setEditable(!readOnly) }, [editor, readOnly])

  useEffect(() => {
    if (!editor || value === lastEmittedRef.current) return
    if (serializeEditorMarkdown(editor) === value) { lastEmittedRef.current = value; return }
    isSyncingRef.current = true
    try {
      lastEmittedRef.current = value
      if (value.trim()) editor.commands.setContent(value, { contentType: 'markdown', emitUpdate: false })
      else editor.commands.setContent('', { emitUpdate: false })
    } finally {
      isSyncingRef.current = false
    }
  }, [editor, value])

  useEffect(() => {
    if (readOnly || !toolbarRef.current) return
    return attachToolbarRovingFocus(toolbarRef.current)
  }, [readOnly])

  const edState = useEditorState({ editor, selector: ({ editor: ed }) => selectWikiEditorState(ed) })

  const openLinkPopover = (nextOpen: boolean) => {
    setLinkOpen(nextOpen)
    setLinkErr(null)
    if (nextOpen && editor) {
      const attrs = editor.getAttributes('link')
      setLinkUrl(typeof attrs.href === 'string' ? attrs.href : '')
      const { from, to } = editor.state.selection
      setLinkText(from === to ? '' : editor.state.doc.textBetween(from, to, ' '))
    }
  }

  const applyLink = () => {
    if (!editor) return
    const href = normalizeWikiHref(linkUrl)
    if (!href) { setLinkErr(lbl('请输入有效的链接地址', 'Enter a valid URL')); return }
    if (editor.state.selection.empty) {
      const text = linkText.trim() || href
      editor.chain().focus().insertContent({ type: 'text', text, marks: [{ type: 'link', attrs: { href } }] }).run()
    } else {
      editor.chain().focus().extendMarkRange('link').setLink({ href }).run()
    }
    setLinkOpen(false)
  }

  const ch = () => editor!.chain().focus()
  const toolGroups: ToolGroup[] = editor
    ? [
        {
          key: 'history', label: lbl('历史记录', 'History'),
          items: [
            tBtn('undo', lbl('撤销编辑', 'Undo'), Undo2, () => ch().undo().run(), undefined, !edState.canUndo),
            tBtn('redo', lbl('重做编辑', 'Redo'), Redo2, () => ch().redo().run(), undefined, !edState.canRedo),
          ],
        },
        {
          key: 'headings', label: lbl('标题层级', 'Headings'),
          items: [
            tBtn('h1', lbl('一级标题', 'Heading 1'), Heading1, () => ch().toggleHeading({ level: 1 }).run(), edState.h1),
            tBtn('h2', lbl('二级标题', 'Heading 2'), Heading2, () => ch().toggleHeading({ level: 2 }).run(), edState.h2),
            tBtn('h3', lbl('三级标题', 'Heading 3'), Heading3, () => ch().toggleHeading({ level: 3 }).run(), edState.h3),
          ],
        },
        {
          key: 'marks', label: lbl('文本样式', 'Text style'),
          items: [
            tBtn('bold', lbl('加粗', 'Bold'), Bold, () => ch().toggleBold().run(), edState.bold),
            tBtn('italic', lbl('斜体', 'Italic'), Italic, () => ch().toggleItalic().run(), edState.italic),
            tBtn('strike', lbl('删除线', 'Strikethrough'), Strikethrough, () => ch().toggleStrike().run(), edState.strike),
            tBtn('code', lbl('行内代码', 'Inline code'), Code, () => ch().toggleCode().run(), edState.code),
          ],
        },
        {
          key: 'lists', label: lbl('列表', 'Lists'),
          items: [
            tBtn('bullet', lbl('无序列表', 'Bullet list'), List, () => ch().toggleBulletList().run(), edState.bulletList),
            tBtn('ordered', lbl('有序列表', 'Ordered list'), ListOrdered, () => ch().toggleOrderedList().run(), edState.orderedList),
            tBtn('task', lbl('任务列表', 'Task list'), ListTodo, () => ch().toggleTaskList().run(), edState.taskList),
          ],
        },
        {
          key: 'blocks', label: lbl('区块与插入', 'Blocks and insert'),
          items: [
            tBtn('quote', tr('引用'), Quote, () => ch().toggleBlockquote().run(), edState.blockquote),
            tBtn('codeBlock', tr('代码块'), SquareCode, () => ch().toggleCodeBlock().run(), edState.codeBlock),
            tBtn('table', lbl('插入表格', 'Insert table'), Table2, () => ch().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run()),
            tBtn('hr', lbl('分隔线', 'Horizontal divider'), Minus, () => ch().setHorizontalRule().run()),
          ],
        },
      ]
    : []

  const preventBlur = (e: ReactMouseEvent<HTMLButtonElement>) => e.preventDefault()

  return (
    <div
      ref={containerRef}
      className={cn(
        'tycho-wysiwyg relative flex flex-col overflow-hidden rounded-card border border-border-strong bg-canvas',
        'transition-[border-color,box-shadow] duration-[var(--duration-fast)] ease-ui',
        'focus-within:border-accent focus-within:shadow-ring',
        className,
      )}
    >
      {!readOnly && editor && (
        <div
          ref={toolbarRef}
          role="toolbar"
          aria-label={lbl('文档格式工具栏', 'Document formatting toolbar')}
          {...({ focusgroup: 'toolbar wrap' } as Record<string, string>)}
          className="flex flex-wrap items-center gap-1 border-b border-border-subtle bg-rail px-2 py-1.5"
        >
          {toolGroups.map((group, gIdx) => (
            <Fragment key={group.key}>
              {gIdx > 0 && <span role="separator" aria-orientation="vertical" className={SEP_CLS} />}
              <div role="group" aria-label={group.label} className="inline-flex items-center gap-0.5">
                {group.items.map(({ key, label, icon: Icon, active, pressed, disabled, run }) => (
                  <Tooltip key={key} content={label}>
                    <Button
                      size="sm" variant="ghost" active={active} disabled={disabled}
                      aria-label={label} aria-pressed={pressed} title={label}
                      className={TOOL_BTN_CLS} onMouseDown={preventBlur} onClick={run}
                    >
                      <Icon className={ICO} aria-hidden="true" />
                    </Button>
                  </Tooltip>
                ))}
              </div>
            </Fragment>
          ))}

          <div role="group" aria-label={lbl('链接与双链', 'Links and wikilinks')} className="inline-flex items-center gap-0.5">
            <Popover
              open={linkOpen}
              onOpenChange={openLinkPopover}
              className="w-[300px] p-3"
              trigger={
                <Button
                  size="sm" variant="ghost" active={edState.link}
                  aria-label={lbl('插入链接', 'Insert link')} title={lbl('插入链接', 'Insert link')}
                  className={TOOL_BTN_CLS}
                >
                  <Link2 className={ICO} aria-hidden="true" />
                </Button>
              }
            >
              <div className="flex flex-col gap-2">
                <div className="text-caption font-medium text-content">{lbl('插入链接', 'Insert link')}</div>
                <input
                  type="url" value={linkUrl} placeholder="https://example.com"
                  aria-label={lbl('链接地址', 'Link URL')}
                  className={cn(INPUT_CLS, 'w-full font-code text-caption')}
                  onChange={(e) => { setLinkUrl(e.target.value); setLinkErr(null) }}
                  onKeyDown={(e) => { if (e.key === 'Enter' && !isImeEvent(e)) { e.preventDefault(); applyLink() } }}
                />
                {editor.state.selection.empty && (
                  <input
                    type="text" value={linkText}
                    aria-label={lbl('显示文字', 'Display text')}
                    placeholder={lbl('显示文字（可选）', 'Display text (optional)')}
                    className={cn(INPUT_CLS, 'w-full text-caption')}
                    onChange={(e) => setLinkText(e.target.value)}
                    onKeyDown={(e) => { if (e.key === 'Enter' && !isImeEvent(e)) { e.preventDefault(); applyLink() } }}
                  />
                )}
                {linkErr && <p role="alert" className="m-0 text-caption text-status-danger-fg">{linkErr}</p>}
                <div className="flex items-center justify-end gap-1.5 pt-1">
                  {edState.link && (
                    <Button
                      size="sm" variant="danger"
                      onClick={() => { editor.chain().focus().extendMarkRange('link').unsetLink().run(); setLinkOpen(false) }}
                    >
                      {lbl('移除链接', 'Remove')}
                    </Button>
                  )}
                  <Button size="sm" onClick={() => setLinkOpen(false)}>{tr('取消')}</Button>
                  <Button size="sm" variant="primary" onClick={applyLink}>{tr('确定')}</Button>
                </div>
              </div>
            </Popover>

            <Popover
              open={wikiOpen}
              onOpenChange={(next) => { setWikiOpen(next); if (next) setWikiQuery('') }}
              className="w-[300px] p-2"
              trigger={
                <Button
                  size="sm" variant="ghost"
                  aria-label={lbl('插入页面双链', 'Insert wiki link')} title={lbl('插入页面双链', 'Insert wiki link')}
                  className={TOOL_BTN_CLS}
                >
                  <FileSymlink className={ICO} aria-hidden="true" />
                </Button>
              }
            >
              <div className="flex flex-col gap-1.5">
                <input
                  type="search" value={wikiQuery} placeholder={tr('搜索')}
                  aria-label={lbl('搜索页面双链', 'Search wiki pages')}
                  className={cn(INPUT_CLS, 'w-full text-caption')}
                  onChange={(e) => setWikiQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !isImeEvent(e) && wikiPopoverItems[0]) {
                      e.preventDefault()
                      insertWikiLinkIntoEditor(editor, wikiPopoverItems[0].path)
                      setWikiOpen(false)
                    }
                  }}
                />
                <div role="listbox" aria-label={tr('双链')} className="flex max-h-56 flex-col gap-0.5 overflow-y-auto">
                  {wikiPopoverItems.length > 0 ? (
                    wikiPopoverItems.map((page) => (
                      <button
                        key={page.path} type="button" role="option" aria-selected={false}
                        onClick={() => { insertWikiLinkIntoEditor(editor, page.path); setWikiOpen(false) }}
                        className="flex flex-col rounded-control px-2 py-1.5 text-left hover:bg-hover cursor-pointer transition-[background-color] duration-[var(--duration-fast)] ease-ui"
                      >
                        <span className="truncate text-caption font-medium text-content">
                          {page.title?.trim() || stripMdExt(page.path)}
                        </span>
                        <span className="truncate font-code text-micro text-content-tertiary">{page.path}</span>
                      </button>
                    ))
                  ) : (
                    <div className="px-2 py-3 text-center text-caption text-content-tertiary">
                      {lbl('没有匹配的页面', 'No matching pages')}
                    </div>
                  )}
                </div>
              </div>
            </Popover>
          </div>

          <span role="separator" aria-orientation="vertical" className={SEP_CLS} />

          <div role="group" aria-label={lbl('保护区域', 'Protection')} className="inline-flex items-center">
            <Tooltip content={lbl('标记人工保护区，AI 不会自动改写其中内容', 'Mark human-locked block protected from AI edits')}>
              <Button
                size="sm" variant="ghost"
                aria-pressed={edState.humanLocked}
                aria-label={lbl('锁定保护区', 'Lock region')}
                title={lbl('锁定保护区', 'Lock region')}
                className={cn(
                  'min-h-[var(--control-sm)] [@media(pointer:coarse)]:min-h-[var(--control-touch)] px-2',
                  edState.humanLocked &&
                    'border-status-warning-stroke bg-status-warning-bg text-status-warning-fg hover:bg-status-warning-bg',
                )}
                onMouseDown={preventBlur}
                onClick={() => editor.chain().focus().toggleHumanLockedBlock().run()}
              >
                <Lock className={ICO} aria-hidden="true" />
                <span>{lbl('锁定保护区', 'Lock region')}</span>
              </Button>
            </Tooltip>
          </div>
        </div>
      )}

      {!readOnly && editor && edState.inTable && (
        <div
          role="toolbar"
          aria-label={lbl('表格操作', 'Table actions')}
          className="flex flex-wrap items-center gap-1 border-b border-border-subtle bg-subtle/60 px-2.5 py-1 text-caption"
        >
          <Button size="sm" variant="ghost" onMouseDown={preventBlur} onClick={() => editor.chain().focus().addRowAfter().run()}>{lbl('+ 行', '+ Row')}</Button>
          <Button size="sm" variant="ghost" onMouseDown={preventBlur} onClick={() => editor.chain().focus().addColumnAfter().run()}>{lbl('+ 列', '+ Col')}</Button>
          <Button size="sm" variant="ghost" onMouseDown={preventBlur} onClick={() => editor.chain().focus().deleteRow().run()}>{lbl('删行', 'Del row')}</Button>
          <Button size="sm" variant="ghost" onMouseDown={preventBlur} onClick={() => editor.chain().focus().deleteColumn().run()}>{lbl('删列', 'Del col')}</Button>
          <Button size="sm" variant="ghost" onMouseDown={preventBlur} onClick={() => editor.chain().focus().deleteTable().run()}>
            <Trash2 className={ICO} aria-hidden="true" />
            {lbl('删表', 'Del table')}
          </Button>
        </div>
      )}

      <EditorContent editor={editor} className="min-h-[360px] flex-1" />

      {!readOnly && editor && suggest && (
        <div
          role="listbox"
          aria-label={lbl('页面双链建议', 'Wiki link suggestions')}
          style={{ top: suggest.top, left: suggest.left }}
          className="absolute z-[var(--z-popover)] w-[272px] max-w-[calc(100%-16px)] rounded-panel border border-border bg-panel p-1 shadow-popover"
        >
          {suggestItems.length > 0 ? (
            suggestItems.map((page, idx) => (
              <button
                key={page.path} type="button" role="option" aria-selected={idx === activeSuggestIdx}
                onMouseDown={(e) => {
                  e.preventDefault()
                  insertWikiLinkIntoEditor(editor, page.path, suggest)
                  setSuggest(null)
                }}
                onMouseEnter={() => setActiveSuggestIdx(idx)}
                className={cn(
                  'flex w-full flex-col rounded-control px-2 py-1.5 text-left cursor-pointer transition-[background-color,color] duration-[var(--duration-fast)] ease-ui',
                  idx === activeSuggestIdx ? 'bg-selected text-accent' : 'text-content hover:bg-hover',
                )}
              >
                <span className="truncate text-caption font-medium">{page.title?.trim() || stripMdExt(page.path)}</span>
                <span className="truncate font-code text-micro text-content-tertiary">{page.path}</span>
              </button>
            ))
          ) : (
            <div className="px-2 py-2 text-caption text-content-tertiary">{lbl('没有匹配的页面', 'No matching pages')}</div>
          )}
        </div>
      )}
    </div>
  )
}

export default WikiWysiwygEditor
