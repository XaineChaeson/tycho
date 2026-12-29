import { MessageCircleQuestion, Monitor, Sparkles, Terminal } from 'lucide-react'
import type { Project } from '../../../contracts/api.ts'
import { useLocale } from '../../lib/i18n-react.ts'

function toneOf(id: string): number {
  let h = 0
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) >>> 0
  return h % 6
}

export type ChatEmptyStateProps = {
  project?: Project
  projectName: string
  envLabel?: string
  skillTrigger?: '/' | '$'
  onOpenLocation?: () => void
  onInsertTrigger?: (trigger: '/' | '$') => void
  onOpenSideQuestion?: () => void
}

const CHIP_CLS =
  'inline-flex min-h-[var(--control-sm)] [@media(pointer:coarse)]:min-h-[var(--control-touch)] items-center gap-1.5 rounded-control border border-border-subtle bg-rail/70 px-2.5 py-1 text-caption text-content-secondary hover:border-border hover:bg-hover hover:text-content transition-[background-color,border-color,color] duration-[var(--duration-fast)] ease-ui cursor-pointer'

const KBD_CLS =
  'rounded-chip border border-border-subtle bg-canvas px-1.5 py-px font-code text-micro font-medium text-content'

export function ChatEmptyState({
  project,
  projectName,
  envLabel,
  skillTrigger = '$',
  onOpenLocation,
  onInsertTrigger,
  onOpenSideQuestion,
}: ChatEmptyStateProps) {
  const { tr } = useLocale()
  const tone = toneOf(project?.id || projectName)
  const glyph = (project?.icon || Array.from(projectName)[0]?.toUpperCase() || 'T').trim().slice(0, 4)
  const note = project?.note?.trim()

  return (
    <div
      data-testid="chat-empty-state"
      className="mx-auto my-auto flex w-full max-w-[560px] flex-col items-center justify-center gap-3 px-4 py-14 text-center"
    >
      <span
        aria-hidden="true"
        data-tone={tone}
        style={{
          backgroundColor: `var(--badge-${tone}-bg)`,
          color: `var(--badge-${tone}-fg)`,
          borderColor: `var(--badge-${tone}-stroke)`,
        }}
        className="inline-flex h-11 min-w-[44px] items-center justify-center rounded-panel border px-2 text-subtitle font-semibold"
      >
        {glyph}
      </span>

      <h1 className="m-0 text-page font-semibold tracking-[var(--tracking-tight)] text-content">
        {tr('开始与「{0}」对话', projectName)}
      </h1>

      {note && (
        <p className="m-0 max-w-[48ch] line-clamp-2 text-balance text-ui text-content-secondary">{note}</p>
      )}

      {envLabel && (
        onOpenLocation ? (
          <button
            type="button"
            onClick={onOpenLocation}
            className="inline-flex max-w-full min-h-[var(--control-sm)] [@media(pointer:coarse)]:min-h-[var(--control-touch)] items-center gap-1.5 rounded-control px-2.5 py-1 text-caption text-content-tertiary hover:bg-hover hover:text-content-secondary transition-[background-color,color] duration-[var(--duration-fast)] ease-ui cursor-pointer"
          >
            <Monitor className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span className="truncate">{envLabel}</span>
          </button>
        ) : (
          <div className="inline-flex max-w-full items-center gap-1.5 text-caption text-content-tertiary">
            <Monitor className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span className="truncate">{envLabel}</span>
          </div>
        )
      )}

      {(onInsertTrigger || onOpenSideQuestion) && (
        <div className="mt-2 flex flex-wrap items-center justify-center gap-2">
          {onInsertTrigger && (
            <button type="button" className={CHIP_CLS} onClick={() => onInsertTrigger('/')}>
              <Terminal className="h-3.5 w-3.5 shrink-0 text-content-tertiary" aria-hidden="true" />
              <kbd className={KBD_CLS}>/</kbd>
              <span>{tr('命令')}</span>
            </button>
          )}
          {onInsertTrigger && (
            <button type="button" className={CHIP_CLS} onClick={() => onInsertTrigger(skillTrigger)}>
              <Sparkles className="h-3.5 w-3.5 shrink-0 text-content-tertiary" aria-hidden="true" />
              <kbd className={KBD_CLS}>{skillTrigger}</kbd>
              <span>{tr('技能')}</span>
            </button>
          )}
          {onOpenSideQuestion && (
            <button type="button" className={CHIP_CLS} onClick={onOpenSideQuestion}>
              <MessageCircleQuestion
                className="h-3.5 w-3.5 shrink-0 text-content-tertiary"
                aria-hidden="true"
              />
              <kbd className={KBD_CLS}>Alt+B</kbd>
              <span>{tr('追问')}</span>
            </button>
          )}
        </div>
      )}
    </div>
  )
}
