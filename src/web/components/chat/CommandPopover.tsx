import { Popover as BasePopover } from '@base-ui/react'
import { RefreshCw, Sparkles, Terminal } from 'lucide-react'
import { useEffect, useMemo, useRef, type RefObject } from 'react'
import type { CommandInvocation, NativeCommand, SkillRef } from '../../../contracts/api.ts'
import { useLocale } from '../../lib/i18n-react.ts'
import { Button, Lozenge, ScrollArea, cn } from '../ui/index.ts'

export type ActiveTrigger = { trigger: '/' | '$'; start: number; end: number; query: string }
export type AttachedSkill = SkillRef & { trigger: '/' | '$' }

export const skillKey = (s: Pick<SkillRef, 'id' | 'name' | 'path'>) => s.path || s.id || s.name

export function textContainsToken(text: string, trigger: '/' | '$', name: string): boolean {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return (trigger === '$' ? new RegExp(`(?:^|\\s)\\$${escaped}(?=\\s|$)`) : new RegExp(`(?:^|\\s)/${escaped}(?=\\s|$)`)).test(text)
}

const HOME_SKILL_RE = /^(?:~|(?:[a-zA-Z]:)?\/(?:Users|home)\/[^/]+|\/root)\/\.(?:agents|codex|claude|gemini)\//i
const LOCAL_AGENTS_RE = /(?:^|\/)\.agents\/skills(?:\/|$)/i
const LOCAL_CODEX_RE = /(?:^|\/)\.codex\/skills(?:\/|$)/i

function skillPriority(cmd: NativeCommand): number {
  const scope = (cmd.scope || '').trim().toLowerCase()
  const path = typeof cmd.meta?.path === 'string' ? cmd.meta.path.replaceAll('\\', '/').trim() : ''
  const isHome = HOME_SKILL_RE.test(path)
  const isRepoScope = scope === 'repo' || scope === 'project'
  const isAgentsDir = LOCAL_AGENTS_RE.test(path)
  const isCodexDir = LOCAL_CODEX_RE.test(path)
  const isLocalDir = !isHome && (isAgentsDir || isCodexDir)

  if (isRepoScope && isAgentsDir) return 0
  if (isRepoScope && isCodexDir) return 1
  if (isRepoScope) return 2
  if (isLocalDir && isAgentsDir) return 3
  if (isLocalDir && isCodexDir) return 4
  if (isHome && isAgentsDir) return 5
  if (isHome && isCodexDir) return 6
  if (scope === 'user' || scope === 'personal') return 7
  if (scope === 'plugin') return 8
  if (scope === 'system') return 9
  return 10
}

export function dedupeNativeCommands(commands: ReadonlyArray<NativeCommand>): NativeCommand[] {
  const out: NativeCommand[] = []
  const skillSlots = new Map<string, { index: number; priority: number }>()
  for (const cmd of commands) {
    if (cmd.kind !== 'skill') {
      out.push(cmd)
      continue
    }
    const desc = (cmd.description ?? '').trim().replace(/\s+/g, ' ')
    const key = `${cmd.trigger}\0${cmd.name}\0${desc}`
    const priority = skillPriority(cmd)
    const existing = skillSlots.get(key)
    if (!existing) {
      skillSlots.set(key, { index: out.length, priority })
      out.push(cmd)
    } else if (priority < existing.priority) {
      out[existing.index] = cmd
      existing.priority = priority
    }
  }
  return out
}

export function buildPassthroughMeta(
  rawText: string,
  commands: ReadonlyArray<NativeCommand>,
  attachedSkills: ReadonlyArray<AttachedSkill>,
  selectedCommand: NativeCommand | null,
): { command?: CommandInvocation; skills?: SkillRef[] } {
  const deduped = dedupeNativeCommands(commands)
  let command: CommandInvocation | undefined
  const skillMap = new Map<string, SkillRef>()
  for (const s of attachedSkills) {
    skillMap.set(skillKey(s), { id: s.id, name: s.name, ...(s.path ? { path: s.path } : {}) })
  }

  const leadMatch = /^\/([^\s]+)(?:\s+([\s\S]*))?$/.exec(rawText.trimStart())
  if (leadMatch) {
    const name = leadMatch[1]!
    const args = (leadMatch[2] ?? '').trim()
    const matched = selectedCommand?.trigger === '/' && selectedCommand.name === name
      ? selectedCommand
      : deduped.find((c) => c.trigger === '/' && c.name === name)
    if (matched) {
      if (matched.kind === 'command') {
        command = { id: matched.id, name: matched.name, ...(args ? { args } : {}), ...(matched.meta ? { meta: matched.meta } : {}) }
      } else if (matched.kind === 'skill') {
        const ref: SkillRef = { id: matched.id, name: matched.name, ...(typeof matched.meta?.path === 'string' ? { path: matched.meta.path } : {}) }
        if (!skillMap.has(skillKey(ref))) skillMap.set(skillKey(ref), ref)
      }
    }
  }

  const dollarSkills = deduped.filter((c) => c.trigger === '$' && c.kind === 'skill')
  if (dollarSkills.length) {
    for (const m of rawText.matchAll(/(?:^|\s)\$([^\s$]+)/g)) {
      const name = m[1]!
      if ([...skillMap.values()].some((s) => s.name === name)) continue
      const matches = dollarSkills.filter((c) => c.name === name)
      if (matches.length === 1) {
        const only = matches[0]!
        const ref: SkillRef = { id: only.id, name: only.name, ...(typeof only.meta?.path === 'string' ? { path: only.meta.path } : {}) }
        skillMap.set(skillKey(ref), ref)
      }
    }
  }

  const skills = [...skillMap.values()]
  return { ...(command ? { command } : {}), ...(skills.length ? { skills } : {}) }
}

export function findCommandTrigger(
  text: string,
  cursor: number,
  commands: ReadonlyArray<NativeCommand>,
): ActiveTrigger | null {
  if (cursor < 0 || cursor > text.length || commands.length === 0) return null
  const before = text.slice(0, cursor)

  if (commands.some((c) => c.trigger === '/') && before.startsWith('/')) {
    const slashMatch = /^\/([^\s]*)$/.exec(before)
    if (slashMatch) {
      let end = cursor
      while (end < text.length && !/\s/.test(text[end]!)) end++
      return { trigger: '/', start: 0, end, query: slashMatch[1]! }
    }
  }

  if (commands.some((c) => c.trigger === '$')) {
    const dollarMatch = /(^|\s)\$([^\s$]*)$/.exec(before)
    if (dollarMatch) {
      const start = dollarMatch.index + dollarMatch[1]!.length
      let end = cursor
      while (end < text.length && !/\s/.test(text[end]!)) end++
      return { trigger: '$', start, end, query: dollarMatch[2]! }
    }
  }

  return null
}

export function filterNativeCommands(
  commands: ReadonlyArray<NativeCommand>,
  trigger: '/' | '$',
  query: string,
): NativeCommand[] {
  const q = query.trim().toLowerCase()
  const scoped = dedupeNativeCommands(commands).filter((c) => c.trigger === trigger)
  if (!q) {
    return [...scoped].sort((a, b) => (a.kind !== b.kind ? (a.kind === 'command' ? -1 : 1) : a.name.localeCompare(b.name)))
  }
  const scored: Array<{ cmd: NativeCommand; rank: number }> = []
  for (const cmd of scoped) {
    const name = cmd.name.toLowerCase()
    const hay = `${cmd.description || ''} ${cmd.argumentHint || ''} ${cmd.scope || ''} ${cmd.source || ''}`.toLowerCase()
    if (name === q) scored.push({ cmd, rank: 0 })
    else if (name.startsWith(q)) scored.push({ cmd, rank: 1 })
    else if (name.includes(q)) scored.push({ cmd, rank: 2 })
    else if (hay.includes(q)) scored.push({ cmd, rank: 3 })
  }
  return scored
    .sort((a, b) => a.rank - b.rank || (a.cmd.kind === b.cmd.kind ? a.cmd.name.localeCompare(b.cmd.name) : a.cmd.kind === 'command' ? -1 : 1))
    .map((x) => x.cmd)
}

function shortSkillPath(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw.trim()) return null
  const parts = raw.replaceAll('\\', '/').split('/').filter(Boolean)
  return parts.length <= 2 ? parts.join('/') : `…/${parts.slice(-3).join('/')}`
}

export type CommandPopoverProps = {
  open: boolean; anchorRef: RefObject<HTMLElement | null>; listboxId: string
  trigger: '/' | '$'; items: ReadonlyArray<NativeCommand>; activeIndex: number
  onActiveIndexChange: (index: number) => void; onSelect: (cmd: NativeCommand) => void
  onDismiss: () => void; driverLabel?: string; refreshing?: boolean; onRefresh?: () => void
}

export function CommandPopover({
  open, anchorRef, listboxId, trigger, items, activeIndex,
  onActiveIndexChange, onSelect, onDismiss, driverLabel, refreshing, onRefresh,
}: CommandPopoverProps) {
  const { tr } = useLocale()
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([])

  const nameCounts = useMemo(() => {
    const counts = new Map<string, number>()
    for (const item of items) counts.set(item.name, (counts.get(item.name) ?? 0) + 1)
    return counts
  }, [items])

  const sections = useMemo(() => {
    const cmds: Array<{ cmd: NativeCommand; index: number }> = []
    const skills: Array<{ cmd: NativeCommand; index: number }> = []
    items.forEach((cmd, index) => (cmd.kind === 'skill' ? skills : cmds).push({ cmd, index }))
    const out: Array<{ key: 'command' | 'skill'; title: string; entries: Array<{ cmd: NativeCommand; index: number }> }> = []
    if (cmds.length) out.push({ key: 'command', title: tr('命令'), entries: cmds })
    if (skills.length) out.push({ key: 'skill', title: tr('技能'), entries: skills })
    return out
  }, [items, tr])

  useEffect(() => {
    if (open) itemRefs.current[activeIndex]?.scrollIntoView({ block: 'nearest' })
  }, [open, activeIndex, items.length])

  const scopeBadge = (cmd: NativeCommand): string | null => {
    const raw = (cmd.scope || cmd.source || '').trim().toLowerCase()
    if (!raw) return null
    if (raw === 'builtin') return tr('内置')
    if (raw === 'repo' || raw === 'project') return tr('仓库')
    if (raw === 'user' || raw === 'personal') return tr('个人')
    if (raw === 'plugin') return tr('插件')
    if (raw === 'system') return tr('系统')
    return cmd.scope || cmd.source || null
  }

  return (
    <BasePopover.Root
      open={open} modal={false}
      onOpenChange={(next, details) => {
        if (!next && (details.reason === 'outside-press' || details.reason === 'escape-key')) onDismiss()
      }}
    >
      <BasePopover.Portal>
        <BasePopover.Positioner anchor={anchorRef} side="top" align="start" sideOffset={8} className="z-[var(--z-popover)] outline-none">
          <BasePopover.Popup
            initialFocus={false} finalFocus={false}
            className="w-[min(92vw,460px)] overflow-hidden rounded-panel border border-border bg-panel text-content shadow-popover outline-none origin-[var(--transform-origin)] transition-[opacity,translate] duration-[var(--duration-fast)] ease-enter data-[starting-style]:translate-y-1 data-[starting-style]:opacity-0 data-[ending-style]:translate-y-1 data-[ending-style]:opacity-0 data-[ending-style]:ease-exit motion-reduce:data-[starting-style]:translate-y-0 motion-reduce:data-[ending-style]:translate-y-0"
          >
            <div className="flex items-center justify-between gap-2 border-b border-border-subtle bg-rail px-3 py-1.5">
              <div className="flex min-w-0 items-center gap-1.5 text-caption font-medium text-content">
                {trigger === '$'
                  ? <Sparkles className="h-3.5 w-3.5 shrink-0 text-accent" aria-hidden="true" />
                  : <Terminal className="h-3.5 w-3.5 shrink-0 text-accent" aria-hidden="true" />}
                <span className="truncate">{driverLabel ? `${driverLabel} · ${tr('原生命令与技能')}` : tr('原生命令与技能')}</span>
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                <span className="hidden text-micro text-content-tertiary sm:inline">{tr('↑↓ 选择 · ↵/Tab 插入 · Esc 关闭')}</span>
                {onRefresh && (
                  <Button
                    size="icon" variant="ghost" aria-label={tr('刷新')} title={tr('刷新')} disabled={refreshing}
                    className="[@media(pointer:fine)]:h-6 [@media(pointer:fine)]:min-h-[24px] [@media(pointer:fine)]:w-6 [@media(pointer:fine)]:min-w-[24px]"
                    onMouseDown={(e) => e.preventDefault()} onClick={onRefresh}
                  >
                    <RefreshCw className={cn('h-3 w-3', refreshing && 'animate-spin motion-reduce:animate-none')} aria-hidden="true" />
                  </Button>
                )}
              </div>
            </div>

            {items.length === 0 ? (
              <div className="px-3.5 py-5 text-center text-caption text-content-secondary">{tr('未找到匹配的原生命令或技能')}</div>
            ) : (
              <ScrollArea viewportClassName="max-h-[min(42dvh,280px)] p-1">
                <div id={listboxId} role="listbox" aria-label={tr('可用命令')} className="flex flex-col gap-1">
                  {sections.map((section) => (
                    <div key={section.key} className="flex flex-col gap-0.5">
                      {sections.length > 1 && (
                        <div className="px-2.5 pt-1.5 pb-0.5 text-micro font-semibold text-content-tertiary">{section.title}</div>
                      )}
                      {section.entries.map(({ cmd, index }) => {
                        const highlighted = index === activeIndex
                        const pathHint = (nameCounts.get(cmd.name) ?? 0) > 1 ? shortSkillPath(cmd.meta?.path) : null
                        const badge = scopeBadge(cmd)
                        return (
                          <button
                            key={`${cmd.id}-${index}`}
                            ref={(el) => { itemRefs.current[index] = el }}
                            id={`${listboxId}-${index}`}
                            type="button" role="option" aria-selected={highlighted}
                            onMouseDown={(e) => e.preventDefault()}
                            onMouseEnter={() => onActiveIndexChange(index)}
                            onClick={() => onSelect(cmd)}
                            className={cn(
                              'flex min-h-[40px] [@media(pointer:coarse)]:min-h-[var(--control-touch)] w-full items-start gap-2.5 rounded-control px-2.5 py-1.5 text-left cursor-pointer transition-[background-color,color] duration-[var(--duration-fast)] ease-ui',
                              highlighted ? 'bg-selected' : 'hover:bg-hover',
                            )}
                          >
                            <span
                              aria-hidden="true"
                              className={cn(
                                'mt-0.5 inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-lozenge border font-code text-caption font-semibold',
                                cmd.trigger === '$'
                                  ? 'border-status-info-stroke/70 bg-status-info-bg text-status-info-fg'
                                  : 'border-accent-stroke/70 bg-accent-soft text-accent',
                              )}
                            >
                              {cmd.trigger}
                            </span>
                            <span className="min-w-0 flex-1">
                              <span className="flex flex-wrap items-baseline gap-x-1.5">
                                <code translate="no" className={cn('font-code text-ui font-medium', highlighted ? 'text-accent' : 'text-content')}>
                                  {`${cmd.trigger}${cmd.name}`}
                                </code>
                                {cmd.argumentHint && (
                                  <code translate="no" className="truncate font-code text-caption text-content-tertiary">{cmd.argumentHint}</code>
                                )}
                              </span>
                              {cmd.description && <span className="block truncate text-caption text-content-secondary">{cmd.description}</span>}
                              {pathHint && <span className="block truncate font-code text-micro text-content-tertiary">{pathHint}</span>}
                            </span>
                            {badge && <span className="shrink-0 pt-0.5"><Lozenge tone="neutral">{badge}</Lozenge></span>}
                          </button>
                        )
                      })}
                    </div>
                  ))}
                </div>
              </ScrollArea>
            )}
          </BasePopover.Popup>
        </BasePopover.Positioner>
      </BasePopover.Portal>
    </BasePopover.Root>
  )
}
