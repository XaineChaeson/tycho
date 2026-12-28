import { HighlightStyle, syntaxHighlighting } from '@codemirror/language'
import type { Extension } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { tags } from '@lezer/highlight'

const markdownHighlight = HighlightStyle.define([
  { tag: tags.heading, color: 'var(--ink-primary)', fontWeight: '600' },
  { tag: tags.heading1, fontSize: '1.22em' },
  { tag: tags.heading2, fontSize: '1.12em' },
  { tag: tags.heading3, fontSize: '1.04em' },
  { tag: [tags.strong], color: 'var(--ink-primary)', fontWeight: '600' },
  { tag: [tags.emphasis], fontStyle: 'italic' },
  { tag: [tags.strikethrough], textDecoration: 'line-through', color: 'var(--ink-tertiary)' },
  { tag: [tags.link, tags.url], color: 'var(--accent)', textDecoration: 'underline' },
  { tag: [tags.monospace, tags.string], color: 'var(--status-info-fg)' },
  { tag: [tags.comment, tags.quote, tags.meta, tags.processingInstruction], color: 'var(--ink-tertiary)' },
  { tag: [tags.keyword, tags.propertyName, tags.attributeName], color: 'var(--status-warning-fg)' },
  { tag: [tags.number, tags.bool, tags.atom], color: 'var(--status-success-fg)' },
  { tag: [tags.deleted], color: 'var(--status-danger-fg)' },
  { tag: [tags.inserted], color: 'var(--status-success-fg)' },
])

export const tychoCodeMirrorTheme: Extension = [
  syntaxHighlighting(markdownHighlight),
  EditorView.theme({
    '&': {
      backgroundColor: 'var(--surface-code)',
      color: 'var(--ink-primary)',
      fontFamily: 'var(--font-mono)',
      fontSize: 'var(--text-xs)',
      lineHeight: 'var(--leading-code)',
    },
    '&.cm-focused': {
      outline: 'none',
    },
    '.cm-scroller': {
      fontFamily: 'var(--font-mono)',
      lineHeight: 'var(--leading-code)',
      overflow: 'auto',
    },
    '.cm-content': {
      caretColor: 'var(--accent)',
      padding: '10px 0',
    },
    '.cm-line': {
      padding: '0 12px',
    },
    '.cm-cursor, .cm-dropCursor': {
      borderLeftColor: 'var(--accent)',
      borderLeftWidth: '2px',
    },
    '.cm-selectionBackground, &.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, ::selection': {
      backgroundColor: 'var(--accent-soft)',
    },
    '.cm-activeLine': {
      backgroundColor: 'color-mix(in oklab, var(--surface-hover) 55%, transparent)',
    },
    '.cm-gutters': {
      backgroundColor: 'var(--surface-rail)',
      color: 'var(--ink-tertiary)',
      borderRight: '1px solid var(--stroke-subtle)',
      fontVariantNumeric: 'tabular-nums',
      userSelect: 'none',
    },
    '.cm-gutterElement': {
      padding: '0 8px 0 10px',
    },
    '.cm-activeLineGutter': {
      backgroundColor: 'var(--surface-hover)',
      color: 'var(--ink-primary)',
    },
    '.cm-placeholder': {
      color: 'var(--ink-tertiary)',
    },
    '.cm-tooltip': {
      backgroundColor: 'var(--surface-overlay)',
      color: 'var(--ink-primary)',
      border: '1px solid var(--stroke-default)',
      borderRadius: 'var(--radius-lg)',
      boxShadow: 'var(--shadow-md)',
      overflow: 'hidden',
    },
    '.cm-tooltip-autocomplete > ul': {
      fontFamily: 'var(--font-sans)',
      fontSize: 'var(--text-sm)',
      maxHeight: '240px',
      padding: '4px',
    },
    '.cm-tooltip-autocomplete > ul > li': {
      padding: '6px 8px',
      borderRadius: 'var(--radius-md)',
      color: 'var(--ink-primary)',
    },
    '.cm-tooltip-autocomplete > ul > li[aria-selected]': {
      backgroundColor: 'var(--surface-selected)',
      color: 'var(--accent)',
      fontWeight: '500',
    },
    '.cm-completionDetail': {
      marginLeft: '8px',
      color: 'var(--ink-secondary)',
      fontFamily: 'var(--font-mono)',
      fontSize: 'var(--text-xs)',
    },
    '.cm-panels': {
      backgroundColor: 'var(--surface-rail)',
      color: 'var(--ink-primary)',
      borderColor: 'var(--stroke-subtle)',
    },
    '.cm-panels.cm-panels-top': {
      borderBottom: '1px solid var(--stroke-subtle)',
    },
    '.cm-panels.cm-panels-bottom': {
      borderTop: '1px solid var(--stroke-subtle)',
    },
    '.cm-searchMatch': {
      backgroundColor: 'var(--status-warning-bg)',
      outline: '1px solid var(--status-warning-stroke)',
    },
    '.cm-searchMatch.cm-searchMatch-selected': {
      backgroundColor: 'var(--accent-soft)',
      outline: '1px solid var(--accent)',
    },
    '.cm-textfield': {
      backgroundColor: 'var(--surface-input)',
      color: 'var(--ink-primary)',
      border: '1px solid var(--stroke-strong)',
      borderRadius: 'var(--radius-md)',
      padding: '2px 6px',
    },
    '.cm-button': {
      backgroundColor: 'var(--surface-card)',
      backgroundImage: 'none',
      color: 'var(--ink-primary)',
      border: '1px solid var(--stroke-default)',
      borderRadius: 'var(--radius-md)',
      padding: '2px 8px',
      cursor: 'pointer',
    },
  }),
]
