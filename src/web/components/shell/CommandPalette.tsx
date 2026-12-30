import { Autocomplete, Dialog as BaseDialog } from '@base-ui/react'
import {
  Activity, BookOpen, CalendarClock, Folder, Inbox, MessageSquare,
  Search, Settings, Sparkles, X,
} from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { api, isImeEvent } from '../../lib/api.ts'
import { useLocale, useTheme } from '../../lib/i18n-react.ts'
import {
  navigateGlobal, navigateProject, navigateSettings, type SettingsSection,
} from '../../lib/router.ts'
import { useSession } from '../../lib/store.ts'
import { formatProjectLabel } from '../../lib/ui-helpers.ts'

type PaletteKind =
  | 'overview' | 'inbox' | 'schedules' | 'wiki' | 'skills'
  | 'project' | 'topic' | 'setting' | 'action' | 'message'
type PaletteItem = {
  id: string
  group: string
  label: string
  meta?: string
  kind: PaletteKind
  run: () => void
}
type SearchHit = { topic: string; project: string; text: string }

function itemIcon(kind: PaletteKind) {
  if (kind === 'overview') return Activity
  if (kind === 'inbox') return Inbox
  if (kind === 'schedules') return CalendarClock
  if (kind === 'wiki') return BookOpen
  if (kind === 'skills' || kind === 'action') return Sparkles
  if (kind === 'project') return Folder
  if (kind === 'setting') return Settings
  return MessageSquare
}

export function CommandPalette({
  open,
  onOpenChange,
  activeProjectId,
  onOpenShortcuts,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  activeProjectId?: string
  onOpenShortcuts: () => void
}) {
  const { tr, trLabel, lang, setLanguage } = useLocale()
  const { theme, setTheme } = useTheme()
  const { state } = useSession()
  const [query, setQuery] = useState('')
  const [hits, setHits] = useState<SearchHit[]>([])

  useEffect(() => {
    if (!open) {
      setQuery('')
      setHits([])
      return
    }
    const q = query.trim()
    if (q.length < 2) {
      setHits([])
      return
    }
    const timer = window.setTimeout(() => {
      api<{ results?: SearchHit[] } | SearchHit[]>(`/api/search?q=${encodeURIComponent(q)}&limit=8`)
        .then((res) => setHits(Array.isArray(res) ? res : (res.results ?? [])))
        .catch(() => setHits([]))
    }, 180)
    return () => clearTimeout(timer)
  }, [open, query])

  const { projNames, projLabels } = useMemo(() => {
    const names = new Map<string, string>()
    const labels = new Map<string, string>()
    for (const p of state.projects) {
      names.set(p.id, p.name)
      labels.set(p.id, formatProjectLabel(p, state.projects))
    }
    return { projNames: names, projLabels: labels }
  }, [state.projects])

  const items = useMemo<PaletteItem[]>(() => {
    const out: PaletteItem[] = [
      { id: 'g:overview', group: tr('工作台'), label: tr('工作概览'), kind: 'overview', run: () => navigateGlobal('overview') },
      { id: 'g:inbox', group: tr('工作台'), label: tr('收件箱'), kind: 'inbox', run: () => navigateGlobal('inbox') },
      {
        id: 'g:schedules',
        group: tr('工作台'),
        label: trLabel('Schedules', '定时任务'),
        kind: 'schedules',
        run: () => navigateGlobal('schedules'),
      },
      { id: 'g:wiki', group: tr('工作台'), label: tr('知识库'), kind: 'wiki', run: () => navigateGlobal('wiki') },
      { id: 'g:skills', group: tr('工作台'), label: tr('技能'), kind: 'skills', run: () => navigateGlobal('skills') },
    ]

    for (const p of state.projects.filter((x) => !x.archived)) {
      const parentName = p.parent ? projNames.get(p.parent) : undefined
      const meta = [parentName, p.group].filter(Boolean).join(' · ') || undefined
      out.push({
        id: `p:${p.id}`,
        group: tr('项目'),
        label: p.name,
        meta,
        kind: 'project',
        run: () => navigateProject(p.id),
      })
    }

    const recentTopics = state.topics
      .filter((x) => !x.archived)
      .sort((a, b) => b.updated - a.updated)
      .slice(0, 12)
    for (const t of recentTopics) {
      out.push({
        id: `t:${t.id}`,
        group: tr('对话'),
        label: t.name,
        meta: projLabels.get(t.project),
        kind: 'topic',
        run: () => navigateProject(t.project, t.id, 'chat'),
      })
    }

    const secs: Array<[SettingsSection, string]> = [
      ['general', tr('常规')],
      ['accounts', tr('账号')],
      ['usage', tr('用量')],
      ['nodes', tr('节点与工具')],
      ['nodes/updates', tr('工具版本与升级')],
      ['channels', tr('消息渠道')],
      ['channels/notifications', tr('免打扰与通知')],
      ['webhooks', tr('Webhooks')],
      ['security', tr('安全')],
      ['maintenance', tr('系统维护')],
      ['maintenance/receipts', trLabel('Delivery receipts', '投递回执')],
    ]
    for (const [sec, lbl] of secs) {
      out.push({
        id: `s:${sec}`,
        group: tr('设置'),
        label: lbl,
        kind: 'setting',
        run: () => navigateSettings(sec),
      })
    }

    if (activeProjectId) {
      out.push({
        id: 'a:new',
        group: tr('快速操作'),
        label: tr('新建对话'),
        kind: 'action',
        run: () => navigateProject(activeProjectId, 'new', 'chat'),
      })
    }
    out.push({
      id: 'a:theme',
      group: tr('快速操作'),
      label: `${tr('外观与主题')}: ${theme}`,
      kind: 'action',
      run: () => setTheme(theme === 'light' ? 'dark' : theme === 'dark' ? 'auto' : 'light'),
    })
    out.push({
      id: 'a:lang',
      group: tr('快速操作'),
      label: `${tr('语言')}: ${lang === 'en' ? '中文' : 'English'}`,
      kind: 'action',
      run: () => setLanguage(lang === 'en' ? 'zh-CN' : 'en'),
    })
    out.push({
      id: 'a:keys',
      group: tr('快速操作'),
      label: tr('键盘快捷键'),
      kind: 'action',
      run: onOpenShortcuts,
    })

    for (const [i, h] of hits.entries()) {
      out.push({
        id: `m:${h.topic}:${i}`,
        group: tr('搜索对话'),
        label: h.text.slice(0, 80),
        meta: projLabels.get(h.project),
        kind: 'message',
        run: () => navigateProject(h.project, h.topic, 'chat'),
      })
    }
    return out
  }, [state.projects, state.topics, hits, activeProjectId, theme, lang, tr, trLabel, projNames, projLabels])

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return items.slice(0, 26)
    return items
      .filter(
        (it) =>
          it.kind === 'message'
          || it.label.toLowerCase().includes(q)
          || (it.meta || '').toLowerCase().includes(q),
      )
      .slice(0, 26)
  }, [items, query])

  const isCoarse = typeof matchMedia === 'function' && matchMedia('(pointer:coarse)').matches

  return (
    <BaseDialog.Root open={open} onOpenChange={onOpenChange}>
      <BaseDialog.Portal>
        <BaseDialog.Backdrop
          className={
            'fixed inset-0 z-[var(--z-modal)] bg-backdrop transition-opacity duration-[var(--duration-normal)] ease-enter ' +
            'data-[starting-style]:opacity-0 data-[ending-style]:opacity-0 ' +
            'data-[ending-style]:duration-[var(--duration-fast)] data-[ending-style]:ease-exit'
          }
        />
        <BaseDialog.Popup
          aria-modal="true"
          onKeyDownCapture={(e) => {
            if (e.key === 'Escape' && !isImeEvent(e)) {
              e.preventDefault()
              e.stopPropagation()
              onOpenChange(false)
            }
          }}
          className={
            'fixed left-1/2 top-[12vh] z-[var(--z-modal)] w-[min(94vw,560px)] -translate-x-1/2 overflow-hidden ' +
            'rounded-panel border border-border bg-panel text-content shadow-modal outline-none overscroll-contain ' +
            'transition-[opacity,scale,translate] duration-[var(--duration-normal)] ease-enter ' +
            'data-[starting-style]:-translate-y-1 data-[starting-style]:scale-[0.98] data-[starting-style]:opacity-0 ' +
            'data-[ending-style]:-translate-y-1 data-[ending-style]:scale-[0.98] data-[ending-style]:opacity-0 ' +
            'data-[ending-style]:duration-[var(--duration-fast)] data-[ending-style]:ease-exit ' +
            'motion-reduce:data-[starting-style]:translate-y-0 motion-reduce:data-[starting-style]:scale-100 ' +
            'motion-reduce:data-[ending-style]:translate-y-0 motion-reduce:data-[ending-style]:scale-100'
          }
        >
          <BaseDialog.Title className="sr-only">{tr('搜索')}</BaseDialog.Title>
          <Autocomplete.Root
            inline
            open
            items={filtered}
            value={query}
            onValueChange={setQuery}
            itemToStringValue={(it) => it.label}
            filter={null}
          >
            <div className="flex items-center gap-2 border-b border-border-subtle px-3.5 py-2 focus-within:border-accent focus-within:shadow-ring">
              <Search className="h-4 w-4 shrink-0 text-content-tertiary" aria-hidden="true" />
              <Autocomplete.Input
                autoFocus={!isCoarse}
                placeholder={tr('搜索项目、对话、设置或消息…')}
                aria-label={tr('搜索项目、对话、设置或消息…')}
                className="min-h-[var(--control-sm)] [@media(pointer:coarse)]:min-h-[var(--control-touch)] w-full border-0 bg-transparent text-ui text-content outline-none placeholder:text-content-secondary"
              />
              {query && (
                <button
                  type="button"
                  aria-label={tr('清空')}
                  title={tr('清空')}
                  onClick={() => setQuery('')}
                  className={
                    'inline-flex h-7 w-7 [@media(pointer:coarse)]:min-h-[var(--control-touch)] ' +
                    '[@media(pointer:coarse)]:min-w-[var(--control-touch)] shrink-0 items-center justify-center ' +
                    'rounded-control text-content-secondary hover:bg-hover hover:text-content ' +
                    'transition-[background-color,color] duration-[var(--duration-fast)] ease-ui cursor-pointer'
                  }
                >
                  <X className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              )}
              <BaseDialog.Close
                aria-label={tr('关闭')}
                title={tr('关闭')}
                className={
                  'inline-flex h-7 w-7 [@media(pointer:coarse)]:min-h-[var(--control-touch)] ' +
                  '[@media(pointer:coarse)]:min-w-[var(--control-touch)] shrink-0 items-center justify-center ' +
                  'rounded-control text-content-secondary hover:bg-hover hover:text-content ' +
                  'transition-[background-color,color] duration-[var(--duration-fast)] ease-ui cursor-pointer'
                }
              >
                <X className="h-4 w-4" aria-hidden="true" />
              </BaseDialog.Close>
            </div>
            <Autocomplete.List className="max-h-[min(60dvh,420px)] overflow-y-auto overscroll-contain p-1.5">
              {filtered.length === 0 ? (
                <div className="py-8 text-center text-caption text-content-secondary">
                  {tr('没有匹配结果')}
                </div>
              ) : (
                filtered.map((item) => {
                  const Ico = itemIcon(item.kind)
                  return (
                    <Autocomplete.Item
                      key={item.id}
                      value={item}
                      onClick={() => {
                        onOpenChange(false)
                        item.run()
                      }}
                      className={
                        'flex min-h-[var(--control-md)] [@media(pointer:coarse)]:min-h-[var(--control-touch)] ' +
                        'items-center gap-2.5 rounded-control px-2.5 py-2 text-ui cursor-pointer ' +
                        'data-[highlighted]:bg-selected data-[highlighted]:text-accent hover:bg-hover'
                      }
                    >
                      <Ico className="h-4 w-4 shrink-0 text-content-secondary" aria-hidden="true" />
                      <span className="min-w-0 flex-1 truncate">{item.label}</span>
                      {item.meta && (
                        <span className="truncate text-caption text-content-tertiary">{item.meta}</span>
                      )}
                      <span className="shrink-0 text-micro text-content-tertiary">{item.group}</span>
                    </Autocomplete.Item>
                  )
                })
              )}
            </Autocomplete.List>
          </Autocomplete.Root>
        </BaseDialog.Popup>
      </BaseDialog.Portal>
    </BaseDialog.Root>
  )
}
