import { Autocomplete, Dialog as BaseDialog } from '@base-ui/react'
import { Folder, MessageSquare, Search, Settings, Sparkles } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { api, isImeEvent } from '../../lib/api.ts'
import { useLocale, useTheme } from '../../lib/i18n-react.ts'
import { navigateProject, navigateSettings, type SettingsSection } from '../../lib/router.ts'
import { useSession } from '../../lib/store.ts'

type PaletteItem = { id: string; group: string; label: string; meta?: string; kind: 'project' | 'topic' | 'setting' | 'action' | 'message'; run: () => void }
type SearchHit = { topic: string; project: string; text: string }

export function CommandPalette({ open, onOpenChange, activeProjectId, onOpenShortcuts }: {
  open: boolean; onOpenChange: (open: boolean) => void; activeProjectId?: string; onOpenShortcuts: () => void
}) {
  const { tr, lang, setLanguage } = useLocale()
  const { theme, setTheme } = useTheme()
  const { state } = useSession()
  const [query, setQuery] = useState(''), [hits, setHits] = useState<SearchHit[]>([])

  useEffect(() => {
    if (!open) { setQuery(''); setHits([]); return }
    const q = query.trim()
    if (q.length < 2) { setHits([]); return }
    const timer = window.setTimeout(() => {
      api<{ results?: SearchHit[] } | SearchHit[]>(`/api/search?q=${encodeURIComponent(q)}&limit=8`)
        .then((res) => setHits(Array.isArray(res) ? res : (res.results ?? []))).catch(() => setHits([]))
    }, 180)
    return () => clearTimeout(timer)
  }, [open, query])

  const projNames = useMemo(() => new Map(state.projects.map((p) => [p.id, p.name])), [state.projects])
  const items = useMemo<PaletteItem[]>(() => {
    const out: PaletteItem[] = []
    for (const p of state.projects.filter((x) => !x.archived)) out.push({ id: `p:${p.id}`, group: tr('项目'), label: p.name, meta: p.group || undefined, kind: 'project', run: () => navigateProject(p.id) })
    for (const t of state.topics.filter((x) => !x.archived).sort((a, b) => b.updated - a.updated).slice(0, 12)) out.push({ id: `t:${t.id}`, group: tr('对话'), label: t.name, meta: projNames.get(t.project), kind: 'topic', run: () => navigateProject(t.project, t.id, 'chat') })
    const secs: Array<[SettingsSection, string]> = [
      ['general', tr('常规')], ['accounts', tr('账号')], ['usage', tr('用量')], ['nodes', tr('节点与工具')], ['nodes/updates', tr('工具版本与升级')],
      ['channels', tr('消息渠道')], ['channels/notifications', tr('免打扰与通知')], ['webhooks', tr('Webhooks')], ['skills', tr('个人技能')],
      ['wiki', tr('知识库管理')], ['security', tr('安全')], ['maintenance', tr('系统维护')], ['maintenance/receipts', tr('投递日志')],
    ]
    for (const [sec, lbl] of secs) out.push({ id: `s:${sec}`, group: tr('设置'), label: lbl, kind: 'setting', run: () => navigateSettings(sec) })
    if (activeProjectId) out.push({ id: 'a:new', group: tr('快速操作'), label: tr('新建对话'), kind: 'action', run: () => navigateProject(activeProjectId, 'new', 'chat') })
    out.push({ id: 'a:theme', group: tr('快速操作'), label: `${tr('外观与主题')}: ${theme}`, kind: 'action', run: () => setTheme(theme === 'light' ? 'dark' : theme === 'dark' ? 'auto' : 'light') })
    out.push({ id: 'a:lang', group: tr('快速操作'), label: `${tr('语言')}: ${lang === 'en' ? '中文' : 'English'}`, kind: 'action', run: () => setLanguage(lang === 'en' ? 'zh-CN' : 'en') })
    out.push({ id: 'a:keys', group: tr('快速操作'), label: tr('键盘快捷键'), kind: 'action', run: onOpenShortcuts })
    for (const [i, h] of hits.entries()) out.push({ id: `m:${h.topic}:${i}`, group: tr('搜索对话'), label: h.text.slice(0, 80), meta: projNames.get(h.project), kind: 'message', run: () => navigateProject(h.project, h.topic, 'chat') })
    return out
  }, [state.projects, state.topics, hits, activeProjectId, theme, lang, tr, projNames])

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    return (!q ? items : items.filter((it) => it.kind === 'message' || it.label.toLowerCase().includes(q) || (it.meta || '').toLowerCase().includes(q))).slice(0, 26)
  }, [items, query])

  const isCoarse = typeof matchMedia === 'function' && matchMedia('(pointer:coarse)').matches
  return (
    <BaseDialog.Root open={open} onOpenChange={onOpenChange}>
      <BaseDialog.Portal>
        <BaseDialog.Backdrop className="fixed inset-0 z-[var(--z-modal)] bg-backdrop" />
        <BaseDialog.Popup aria-modal="true" onKeyDownCapture={(e) => { if (e.key === 'Escape' && !isImeEvent(e)) { e.preventDefault(); e.stopPropagation(); onOpenChange(false) } }} className="fixed left-1/2 top-[12vh] z-[var(--z-modal)] w-[min(94vw,560px)] -translate-x-1/2 overflow-hidden rounded-panel border border-border bg-panel text-content shadow-modal outline-none">
          <BaseDialog.Title className="sr-only">{tr('搜索')}</BaseDialog.Title>
          <Autocomplete.Root inline open items={filtered} value={query} onValueChange={setQuery} itemToStringValue={(it) => it.label} filter={null}>
            <div className="flex items-center gap-2 border-b border-border-subtle px-3.5 py-2.5 focus-within:border-accent focus-within:shadow-ring">
              <Search className="h-4 w-4 shrink-0 text-content-tertiary" aria-hidden="true" />
              <Autocomplete.Input autoFocus={!isCoarse} placeholder={tr('搜索项目、对话、设置或消息…')} aria-label={tr('搜索项目、对话、设置或消息…')} className="w-full border-0 bg-transparent text-ui text-content outline-none placeholder:text-content-secondary" />
            </div>
            <Autocomplete.List className="max-h-[min(60dvh,420px)] overflow-y-auto overscroll-contain p-1.5">
              {filtered.length === 0 ? <div className="py-8 text-center text-caption text-content-secondary">{tr('没有匹配结果')}</div>
                : filtered.map((item) => {
                  const Ico = item.kind === 'project' ? Folder : item.kind === 'setting' ? Settings : item.kind === 'action' ? Sparkles : MessageSquare
                  return (
                    <Autocomplete.Item key={item.id} value={item} onClick={() => { onOpenChange(false); item.run() }}
                      className="flex items-center gap-2.5 rounded-control px-2.5 py-2 text-ui cursor-pointer data-[highlighted]:bg-selected data-[highlighted]:text-accent hover:bg-hover">
                      <Ico className="h-4 w-4 shrink-0 text-content-secondary" aria-hidden="true" />
                      <span className="min-w-0 flex-1 truncate">{item.label}</span>
                      {item.meta && <span className="truncate text-caption text-content-tertiary">{item.meta}</span>}
                      <span className="shrink-0 text-micro text-content-tertiary">{item.group}</span>
                    </Autocomplete.Item>
                  )
                })}
            </Autocomplete.List>
          </Autocomplete.Root>
        </BaseDialog.Popup>
      </BaseDialog.Portal>
    </BaseDialog.Root>
  )
}
