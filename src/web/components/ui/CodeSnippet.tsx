import { Check, Copy } from 'lucide-react'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { useLocale } from '../../lib/i18n-react.ts'
import { copyText } from '../../lib/ui-helpers.ts'
import { SegmentedControl } from './controls.tsx'
import { Button, cn } from './primitives.tsx'

export type CodeSnippetTab = {
  id: string
  label: string
  code: string
  language?: string
}

export type CodeSnippetProps = {
  code?: string
  language?: string
  title?: ReactNode
  tabs?: ReadonlyArray<CodeSnippetTab>
  defaultTabId?: string
  maxHeightClass?: string
  className?: string
}

let lastCopyAnnouncement = ''

export function CodeSnippet({
  code = '',
  language,
  title,
  tabs,
  defaultTabId,
  maxHeightClass = 'max-h-72',
  className,
}: CodeSnippetProps) {
  const { tr } = useLocale()
  const hasTabs = Boolean(tabs && tabs.length > 0)
  const [activeId, setActiveId] = useState<string>(() => defaultTabId || tabs?.[0]?.id || '')
  const [copied, setCopied] = useState(false)
  const [announcement, setAnnouncement] = useState('')
  const timerRef = useRef<number | null>(null)

  useEffect(() => {
    if (tabs?.length && !tabs.some((t) => t.id === activeId)) {
      setActiveId(defaultTabId && tabs.some((t) => t.id === defaultTabId) ? defaultTabId : tabs[0]!.id)
    }
  }, [tabs, activeId, defaultTabId])

  useEffect(() => () => { if (timerRef.current !== null) window.clearTimeout(timerRef.current) }, [])

  const activeTab = hasTabs ? tabs!.find((t) => t.id === activeId) ?? tabs![0]! : null
  const activeCode = activeTab ? activeTab.code : code
  const activeLang = activeTab ? activeTab.language : language

  const onCopy = async () => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current)
    const ok = await copyText(activeCode, '')
    setCopied(ok)
    let msg = ok ? tr('已复制') : tr('复制失败')
    if (msg === lastCopyAnnouncement) msg += '\u00A0'
    lastCopyAnnouncement = msg
    setAnnouncement(msg)
    timerRef.current = window.setTimeout(() => {
      setCopied(false)
      setAnnouncement('')
    }, 1800)
  }

  return (
    <div className={cn('overflow-hidden rounded-card border border-border bg-code', className)}>
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border-subtle bg-rail px-3 py-1.5">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          {hasTabs ? (
            <SegmentedControl
              size="sm"
              ariaLabel={tr('复制代码')}
              value={activeTab!.id}
              onValueChange={setActiveId}
              options={tabs!.map((t) => ({ value: t.id, label: t.label }))}
            />
          ) : (
            <>
              {title && <span className="truncate text-caption font-medium text-content">{title}</span>}
              {activeLang && (
                <span className="rounded-lozenge border border-border-subtle bg-subtle px-1.5 py-0.5 font-code text-micro text-content-secondary">
                  {activeLang}
                </span>
              )}
            </>
          )}
        </div>
        <div className="flex items-center gap-1.5">
          <Button size="sm" variant="ghost" aria-label={tr('复制代码')} onClick={() => void onCopy()}>
            {copied ? <Check className="h-3.5 w-3.5 text-status-success-fg" aria-hidden="true" /> : <Copy className="h-3.5 w-3.5" aria-hidden="true" />}
            <span>{copied ? tr('已复制') : tr('复制')}</span>
          </Button>
          <span role="status" className="sr-only">{announcement}</span>
        </div>
      </div>
      <pre
        tabIndex={0}
        className={cn(
          'm-0 overflow-auto bg-code p-3 font-code text-caption leading-[var(--leading-code)] text-content whitespace-pre',
          maxHeightClass,
        )}
      >
        <code translate="no">{activeCode}</code>
      </pre>
    </div>
  )
}
