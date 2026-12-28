import { autocompletion, type Completion, type CompletionContext, type CompletionResult } from '@codemirror/autocomplete'
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands'
import { markdown } from '@codemirror/lang-markdown'
import { bracketMatching, indentOnInput } from '@codemirror/language'
import { highlightSelectionMatches, searchKeymap } from '@codemirror/search'
import { Compartment, EditorState } from '@codemirror/state'
import {
  drawSelection,
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
  placeholder as cmPlaceholder,
} from '@codemirror/view'
import { useEffect, useRef, type RefObject } from 'react'
import { useLocale } from '../../lib/i18n-react.ts'
import { tychoCodeMirrorTheme } from './cm-theme.ts'
import { cn } from './primitives.tsx'

export type WikiLinkOption = {
  path: string
  title?: string
  summary?: string
}

export type MarkdownEditorHandle = {
  insertAtCursor: (text: string, cursorOffset?: number) => void
  focus: () => void
}

export type MarkdownEditorProps = {
  value: string
  onChange: (next: string) => void
  onSave?: () => void
  pages?: ReadonlyArray<WikiLinkOption>
  placeholder?: string
  readOnly?: boolean
  minHeight?: string
  ariaLabel?: string
  editorRef?: RefObject<MarkdownEditorHandle | null>
  className?: string
}

/**
 * Strictly lazy-only modular CodeMirror 6 lossless Markdown editor.
 * Import via `React.lazy(() => import('../ui/MarkdownEditor.tsx'))`; NEVER re-export from `ui/index.ts`.
 */
export function MarkdownEditor({
  value,
  onChange,
  onSave,
  pages,
  placeholder,
  readOnly = false,
  minHeight = '360px',
  ariaLabel,
  editorRef,
  className,
}: MarkdownEditorProps) {
  const { tr } = useLocale()
  const hostRef = useRef<HTMLDivElement | null>(null)
  const viewRef = useRef<EditorView | null>(null)
  const readOnlyCompRef = useRef(new Compartment())
  const placeholderCompRef = useRef(new Compartment())
  const callbacksRef = useRef({ onChange, onSave, pages })
  callbacksRef.current = { onChange, onSave, pages }

  const resolvedPlaceholder = placeholder ?? tr('编辑 Markdown…')
  const resolvedAriaLabel = ariaLabel ?? tr('编辑 Markdown…')

  useEffect(() => {
    const host = hostRef.current
    if (!host) return

    const wikilinkSource = (context: CompletionContext): CompletionResult | null => {
      const match = context.matchBefore(/\[\[[^\]\n]*$/)
      const list = callbacksRef.current.pages
      if (!match || !list?.length) return null
      const query = match.text.slice(2).toLowerCase()
      const after = context.state.sliceDoc(context.pos, context.pos + 2)
      const suffix = after === ']]' ? '' : ']]'
      const options: Completion[] = []
      for (const page of list) {
        const title = page.title?.trim() || ''
        const target = page.path.replace(/\.md$/i, '')
        if (query && !page.path.toLowerCase().includes(query) && !title.toLowerCase().includes(query)) continue
        options.push({
          label: title || target,
          detail: page.path,
          info: page.summary || undefined,
          type: 'text',
          apply: `${target}${suffix}`,
        })
      }
      if (!options.length) return null
      return { from: match.from + 2, options, validFor: /^[^\]\n]*$/ }
    }

    const view = new EditorView({
      parent: host,
      state: EditorState.create({
        doc: value,
        extensions: [
          lineNumbers(),
          highlightActiveLineGutter(),
          highlightActiveLine(),
          history(),
          drawSelection(),
          indentOnInput(),
          bracketMatching(),
          highlightSelectionMatches(),
          EditorView.lineWrapping,
          markdown(),
          tychoCodeMirrorTheme,
          EditorView.contentAttributes.of({ 'aria-label': resolvedAriaLabel }),
          readOnlyCompRef.current.of([EditorState.readOnly.of(readOnly), EditorView.editable.of(!readOnly)]),
          placeholderCompRef.current.of(cmPlaceholder(resolvedPlaceholder)),
          autocompletion({ override: [wikilinkSource], activateOnTyping: true }),
          keymap.of([
            {
              key: 'Mod-s',
              preventDefault: true,
              run: () => {
                callbacksRef.current.onSave?.()
                return true
              },
            },
            indentWithTab,
            ...defaultKeymap,
            ...historyKeymap,
            ...searchKeymap,
          ]),
          EditorView.updateListener.of((update) => {
            if (update.docChanged) callbacksRef.current.onChange(update.state.doc.toString())
          }),
        ],
      }),
    })

    viewRef.current = view
    if (editorRef) {
      editorRef.current = {
        insertAtCursor(text: string, cursorOffset?: number) {
          const cur = viewRef.current
          if (!cur) return
          const { from, to } = cur.state.selection.main
          const anchor = from + (cursorOffset ?? text.length)
          cur.dispatch({ changes: { from, to, insert: text }, selection: { anchor }, scrollIntoView: true })
          cur.focus()
        },
        focus() {
          viewRef.current?.focus()
        },
      }
    }

    return () => {
      if (editorRef) editorRef.current = null
      view.destroy()
      viewRef.current = null
    }
  }, [resolvedAriaLabel])

  useEffect(() => {
    const view = viewRef.current
    if (!view) return
    const current = view.state.doc.toString()
    if (value !== current) {
      view.dispatch({ changes: { from: 0, to: current.length, insert: value } })
    }
  }, [value])

  useEffect(() => {
    const view = viewRef.current
    if (!view) return
    view.dispatch({
      effects: [
        readOnlyCompRef.current.reconfigure([EditorState.readOnly.of(readOnly), EditorView.editable.of(!readOnly)]),
        placeholderCompRef.current.reconfigure(cmPlaceholder(resolvedPlaceholder)),
      ],
    })
  }, [readOnly, resolvedPlaceholder])

  return (
    <div
      style={{ minHeight }}
      className={cn(
        'overflow-hidden rounded-card border border-border-strong bg-code transition-[border-color,box-shadow] duration-[var(--duration-fast)] ease-ui focus-within:border-accent focus-within:shadow-ring',
        className,
      )}
    >
      <div ref={hostRef} className="h-full w-full" />
    </div>
  )
}

export default MarkdownEditor
