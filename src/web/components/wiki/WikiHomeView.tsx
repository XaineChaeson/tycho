import { useQuery } from '@tanstack/react-query'
import {
  Activity, AlertTriangle, BookOpen, CheckCircle2, Clock, FileText, Folder,
  Network, Plus, RefreshCw, Search, Settings, Sparkles, X,
} from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import type { Project } from '../../../contracts/api.ts'
import { api } from '../../lib/api.ts'
import { useLocale } from '../../lib/i18n-react.ts'
import { ProjectBadge } from '../shell/SidebarProjectItems.tsx'
import { Callout } from '../settings/shared.tsx'
import {
  Button, EmptyState, INPUT_CLS, Lozenge, StatusDot, Tooltip, cn,
} from '../ui/index.ts'
import {
  fmtRelativeTime, groupPagesBySpace, humanizeFolderPath, pathMatchesPrefix,
  resolveEffectiveAccess, uniqueFolderPrefixes, wt,
  type LintIssueRow, type PageSummary, type Vault, type WikiSpaceGroup,
} from './wiki-helpers.ts'

const ICO = 'h-3.5 w-3.5'
const CLEAR_BTN_CLS =
  'absolute right-1.5 [@media(pointer:coarse)]:right-0 inline-flex min-h-[24px] min-w-[24px] ' +
  '[@media(pointer:coarse)]:min-h-[var(--control-touch)] [@media(pointer:coarse)]:min-w-[var(--control-touch)] ' +
  'items-center justify-center rounded-chip text-content-tertiary hover:bg-hover hover:text-content cursor-pointer'

export type WikiHomeViewProps = {
  vault: Vault
  pages: PageSummary[]
  projects: Project[]
  folderLabels: Readonly<Record<string, string>>
  project?: Project
  readOnly: boolean
  includeDeprecated: boolean
  syncBusy: boolean
  lintBusy: boolean
  lintResult: { scanned: number; issues: LintIssueRow[] } | null
  onSelectPage: (path: string) => void
  onCreatePage: (folderPrefix?: string) => void
  onSync: () => void
  onRunLint: () => void
  onOpenManage: () => void
  onOpenGraph: () => void
}

export function WikiHomeView(props: WikiHomeViewProps) {
  const {
    vault, pages, projects, folderLabels, project, readOnly, includeDeprecated,
    syncBusy, lintBusy, lintResult, onSelectPage, onCreatePage, onSync,
    onRunLint, onOpenManage, onOpenGraph,
  } = props
  const { tr, trLabel, lang } = useLocale()
  const t = (zh: string, en: string, ...vals: Array<string | number>) =>
    wt(trLabel, lang, zh, en, ...vals)

  const [searchInput, setSearchInput] = useState('')
  const [debouncedQuery, setDebouncedQuery] = useState('')
  const [expandedSpaces, setExpandedSpaces] = useState<Set<string>>(() => new Set())

  useEffect(() => {
    const trimmed = searchInput.trim()
    if (!trimmed) {
      setDebouncedQuery('')
      return
    }
    const timer = window.setTimeout(() => setDebouncedQuery(trimmed), 220)
    return () => window.clearTimeout(timer)
  }, [searchInput])

  const searchQ = useQuery({
    queryKey: ['wiki-home-search', vault.id, project?.id ?? '', debouncedQuery, includeDeprecated],
    queryFn: () => {
      const qs = new URLSearchParams({
        vault_id: vault.id,
        query: debouncedQuery,
        include_deprecated: String(includeDeprecated),
      })
      if (project) qs.set('project', project.id)
      return api<{ total?: number; items?: PageSummary[]; pages?: PageSummary[] }>(`/api/wiki/pages?${qs}`)
    },
    enabled: Boolean(vault.id && debouncedQuery),
  })

  const activePages = useMemo(
    () => pages.filter((p) => p.status !== 'deprecated'),
    [pages],
  )

  const spaces = useMemo(
    () => groupPagesBySpace(activePages, projects, folderLabels, lang),
    [activePages, projects, folderLabels, lang],
  )

  const projectAccess = useMemo(
    () => (project ? resolveEffectiveAccess(vault, project, projects) : null),
    [vault, project, projects],
  )
  const inheritedParent = useMemo(
    () => (projectAccess?.mode === 'inherited' && projectAccess.inheritedFrom
      ? projects.find((p) => p.id === projectAccess.inheritedFrom)
      : undefined),
    [projectAccess, projects],
  )
  const writePrefixes = useMemo(
    () => (project && projectAccess ? uniqueFolderPrefixes(projectAccess.writePrefixes ?? []) : []),
    [project, projectAccess],
  )
  const splitSpaces = useMemo(() => {
    if (!project || writePrefixes.length === 0) return null
    const ownedPages: PageSummary[] = []
    const refPages: PageSummary[] = []
    for (const p of activePages) {
      if (writePrefixes.some((pre) => pathMatchesPrefix(p.path, pre))) ownedPages.push(p)
      else refPages.push(p)
    }
    const owned = groupPagesBySpace(ownedPages, projects, folderLabels, lang)
    const covered = new Set(owned.map((s) => s.folderPrefix.toLowerCase()))
    for (const pre of writePrefixes) {
      if (!owned.some((s) => s.folderPrefix && pathMatchesPrefix(pre, s.folderPrefix)) && !covered.has(pre.toLowerCase())) {
        owned.push({
          key: `__owned__:${pre.toLowerCase()}`,
          label: humanizeFolderPath(pre, folderLabels, lang),
          folderPrefix: pre,
          pages: [],
        })
      }
    }
    return {
      owned,
      reference: groupPagesBySpace(refPages, projects, folderLabels, lang),
    }
  }, [project, writePrefixes, activePages, projects, folderLabels, lang])

  const recentPages = useMemo(() => {
    return [...activePages]
      .sort((a, b) => {
        const ta = a.updated_at ? Date.parse(a.updated_at) : 0
        const tb = b.updated_at ? Date.parse(b.updated_at) : 0
        if (ta !== tb) return tb - ta
        return a.title.localeCompare(b.title, undefined, { sensitivity: 'base' })
      })
      .slice(0, 6)
  }, [activePages])

  const healthCounts = useMemo(() => {
    let resident = 0
    let stale = 0
    for (const p of activePages) {
      if (p.always_load || p.loading === 'resident') resident++
      if (p.stale) stale++
    }
    return { total: activePages.length, resident, stale }
  }, [activePages])

  const searchResults = useMemo(() => {
    const q = searchInput.trim().toLowerCase()
    if (!q) return []
    const remoteItems = searchQ.data?.items ?? searchQ.data?.pages ?? []
    const merged = new Map<string, PageSummary>()
    for (const item of remoteItems) merged.set(item.path, item)
    for (const p of pages) {
      if (merged.has(p.path)) continue
      const folder = humanizeFolderPath(p.path.split('/').slice(0, -1).join('/'), folderLabels, lang)
      const haystack = [p.title, p.summary ?? '', ...(p.tags ?? []), folder, p.path].join(' ').toLowerCase()
      if (haystack.includes(q)) merged.set(p.path, p)
    }
    return [...merged.values()].slice(0, 12)
  }, [searchInput, searchQ.data, pages, folderLabels, lang])

  const lintCounts = useMemo(() => {
    const issues = lintResult?.issues ?? []
    return {
      broken: issues.filter((i) => i.kind === 'broken_link').length,
      overdue: issues.filter((i) => i.kind === 'overdue_review').length,
      conflict: issues.filter((i) => i.kind === 'conflict_marker').length,
    }
  }, [lintResult])

  const toggleSpaceExpand = (key: string) => {
    setExpandedSpaces((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  return (
    <div className="mx-auto flex w-full max-w-[1040px] flex-col gap-6">
      {/* Hero / Header Bar */}
      <section className="flex flex-col gap-4 rounded-card border border-border bg-card p-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2.5">
              <h1 className="m-0 truncate text-page font-semibold tracking-[var(--tracking-tight)] text-content">
                {project ? `${project.name} · ${t('知识库', 'Wiki')}` : vault.name}
              </h1>
              <Lozenge tone="neutral">{vault.branch}</Lozenge>
              {inheritedParent && (
                <Lozenge tone="info">{t('继承主项目（{0}）', 'Inherits ({0})', inheritedParent.name)}</Lozenge>
              )}
              <StatusDot
                tone={vault.remote ? 'ok' : 'muted'}
                label={vault.remote ? t('Git 远端已连接', 'Git remote connected') : t('本地库', 'Local vault')}
              />
            </div>
            <p className="mt-1 mb-0 text-ui text-content-secondary tabular">
              {t('共 {0} 篇有效文档 · {1} 个主题空间', '{0} active pages · {1} spaces', activePages.length, spaces.length)}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <Button size="sm" disabled={syncBusy} onClick={onSync}>
              <RefreshCw className={cn(ICO, syncBusy && 'animate-spin motion-reduce:animate-none')} aria-hidden="true" />
              <span>{vault.remote ? t('同步远端', 'Sync remote') : tr('刷新')}</span>
            </Button>
            <Button size="sm" disabled={lintBusy} onClick={onRunLint}>
              <Activity className={cn(ICO, lintBusy && 'animate-spin motion-reduce:animate-none')} aria-hidden="true" />
              <span>{t('健康巡检', 'Health check')}</span>
            </Button>
            <Button size="sm" onClick={onOpenManage}>
              <Settings className={ICO} aria-hidden="true" />
              <span>{t('知识库设置', 'Vault settings')}</span>
            </Button>
            {!readOnly && (
              <Button size="sm" variant="primary" onClick={() => onCreatePage()}>
                <Plus className={ICO} aria-hidden="true" />
                <span>{tr('新建页面')}</span>
              </Button>
            )}
          </div>
        </div>

        {/* Prominent Live Search */}
        <search aria-label={tr('搜索知识库')} className="relative">
          <Search
            className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-content-tertiary"
            aria-hidden="true"
          />
          <input
            type="search"
            value={searchInput}
            onChange={(e) => setSearchInput(e.target.value)}
            aria-label={tr('搜索知识库')}
            placeholder={t('搜索标题、标签或正文…', 'Search titles, tags, or content…')}
            className={cn(INPUT_CLS, 'w-full pl-9 pr-8 [@media(pointer:coarse)]:pr-11')}
          />
          {searchInput && (
            <button
              type="button"
              aria-label={tr('清空')}
              onClick={() => { setSearchInput(''); setDebouncedQuery('') }}
              className={cn(CLEAR_BTN_CLS, 'top-1/2 -translate-y-1/2')}
            >
              <X className={ICO} aria-hidden="true" />
            </button>
          )}
        </search>

        {searchInput.trim() && (
          <div className="flex flex-col gap-1.5 rounded-card border border-border-subtle bg-rail/60 p-2.5">
            <div className="flex items-center justify-between px-1.5 text-caption text-content-secondary tabular">
              <span>{t('搜索结果 ({0})', 'Search results ({0})', searchResults.length)}</span>
              {searchQ.isFetching && <span>{t('全文检索中…', 'Searching full text…')}</span>}
            </div>
            {searchResults.length === 0 ? (
              <div className="px-2 py-4 text-center text-caption text-content-secondary">
                {tr('没有匹配结果')}
              </div>
            ) : (
              <div className="grid grid-cols-1 gap-1.5 @[720px]:grid-cols-2">
                {searchResults.map((hit) => {
                  const dir = hit.path.split('/').slice(0, -1).join('/')
                  return (
                    <button
                      key={hit.path}
                      type="button"
                      onClick={() => onSelectPage(hit.path)}
                      className={cn(
                        'flex min-h-[var(--control-touch)] flex-col gap-1 rounded-control border border-border-subtle bg-card px-3 py-2 text-left cursor-pointer',
                        'transition-[border-color,background-color] duration-[var(--duration-fast)] ease-ui hover:border-border-strong hover:bg-hover/60',
                      )}
                    >
                      <div className="flex items-center gap-1.5 text-ui font-medium text-content">
                        <FileText className={`${ICO} shrink-0 text-accent`} aria-hidden="true" />
                        <span className="min-w-0 flex-1 truncate">{hit.title}</span>
                        <span className="shrink-0 text-micro text-content-tertiary">
                          {humanizeFolderPath(dir, folderLabels, lang)}
                        </span>
                      </div>
                      {hit.summary && (
                        <span className="line-clamp-1 text-caption text-content-secondary">{hit.summary}</span>
                      )}
                    </button>
                  )
                })}
              </div>
            )}
          </div>
        )}
      </section>

      {/* Semantic Space Cards Grid */}
      {(() => {
        const renderSpaceCard = (space: WikiSpaceGroup, allowCreateHere: boolean) => {
          const expanded = expandedSpaces.has(space.key)
          const visiblePages = expanded ? space.pages : space.pages.slice(0, 4)
          const hiddenCount = space.pages.length - visiblePages.length
          return (
            <div
              key={space.key}
              className="flex flex-col gap-2.5 rounded-card border border-border bg-card p-4"
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex min-w-0 flex-1 items-center gap-2">
                  {space.project ? (
                    <ProjectBadge project={space.project} />
                  ) : (
                    <span
                      aria-hidden="true"
                      className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-control border border-border-subtle bg-subtle text-content-secondary"
                    >
                      {space.key === '__root__' ? <BookOpen className={ICO} /> : <Folder className={ICO} />}
                    </span>
                  )}
                  <h3 className="m-0 min-w-0 flex-1 truncate text-ui font-semibold text-content">
                    {space.label}
                  </h3>
                  <Lozenge tone="neutral" className="tabular">
                    {t('{0} 篇', '{0}', space.pages.length)}
                  </Lozenge>
                </div>
                {allowCreateHere && !readOnly && (
                  <Button
                    size="sm"
                    variant="ghost"
                    aria-label={t('在 {0} 新建页面', 'New page in {0}', space.label)}
                    onClick={() => onCreatePage(space.folderPrefix)}
                  >
                    <Plus className={ICO} aria-hidden="true" />
                    <span>{tr('新建')}</span>
                  </Button>
                )}
              </div>

              {space.pages.length === 0 ? (
                <p className="m-0 py-1 text-caption text-content-tertiary">
                  {t('此目录暂无页面，点击右上角「新建」开始整理。', 'No pages in this folder yet.')}
                </p>
              ) : (
                <div className="flex flex-col gap-0.5">
                  {visiblePages.map((p) => (
                    <button
                      key={p.path}
                      type="button"
                      onClick={() => onSelectPage(p.path)}
                      className={cn(
                        'flex min-h-[var(--control-sm)] [@media(pointer:coarse)]:min-h-[var(--control-touch)] w-full items-center gap-2 rounded-control px-2 py-1 text-left text-ui text-content cursor-pointer',
                        'transition-[background-color,color] duration-[var(--duration-fast)] ease-ui hover:bg-hover hover:text-accent',
                      )}
                    >
                      <FileText className={`${ICO} shrink-0 text-content-tertiary`} aria-hidden="true" />
                      <span className="min-w-0 flex-1 truncate">{p.title}</span>
                      {(p.always_load || p.loading === 'resident') && (
                        <Tooltip content={t('开启后，该页面会自动带入关联项目的 AI 对话上下文', 'Automatically included in linked project AI context')}>
                          <span className="inline-flex shrink-0 text-status-info-fg">
                            <Sparkles className="h-3 w-3" aria-hidden="true" />
                          </span>
                        </Tooltip>
                      )}
                    </button>
                  ))}
                </div>
              )}

              {(hiddenCount > 0 || expanded) && space.pages.length > 4 && (
                <button
                  type="button"
                  onClick={() => toggleSpaceExpand(space.key)}
                  className="self-start rounded-chip px-2 py-0.5 [@media(pointer:coarse)]:min-h-[var(--control-touch)] text-caption font-medium text-accent hover:bg-hover cursor-pointer"
                >
                  {expanded
                    ? tr('收起')
                    : t('查看其余 {0} 篇', 'Show {0} more', hiddenCount)}
                </button>
              )}
            </div>
          )
        }

        if (splitSpaces) {
          return (
            <div className="flex flex-col gap-6">
              <section className="flex flex-col gap-3">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <h2 className="m-0 text-subtitle font-semibold text-content">
                      {t('本项目负责目录', 'Project writable folders')}
                    </h2>
                    <Lozenge tone="success" className="tabular">{writePrefixes.length}</Lozenge>
                  </div>
                  <Button size="sm" variant="ghost" onClick={onOpenGraph}>
                    <Network className={ICO} aria-hidden="true" />
                    <span>{t('知识图谱', 'Knowledge graph')}</span>
                  </Button>
                </div>
                <div className="grid grid-cols-1 gap-3.5 @[620px]:grid-cols-2 @[940px]:grid-cols-3">
                  {splitSpaces.owned.map((space) => renderSpaceCard(space, true))}
                </div>
              </section>

              {splitSpaces.reference.length > 0 && (
                <section className="flex flex-col gap-3">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <h2 className="m-0 text-subtitle font-semibold text-content">
                        {t('关联参考 / 全库', 'Reference & vault-wide')}
                      </h2>
                      <Lozenge tone="neutral" className="tabular">{splitSpaces.reference.length}</Lozenge>
                    </div>
                  </div>
                  <div className="grid grid-cols-1 gap-3.5 @[620px]:grid-cols-2 @[940px]:grid-cols-3">
                    {splitSpaces.reference.map((space) => renderSpaceCard(space, false))}
                  </div>
                </section>
              )}
            </div>
          )
        }

        return (
          <section className="flex flex-col gap-3">
            <div className="flex items-center justify-between gap-2">
              <h2 className="m-0 text-subtitle font-semibold text-content">
                {t('主题空间', 'Spaces')}
              </h2>
              <Button size="sm" variant="ghost" onClick={onOpenGraph}>
                <Network className={ICO} aria-hidden="true" />
                <span>{t('知识图谱', 'Knowledge graph')}</span>
              </Button>
            </div>

            {spaces.length === 0 ? (
              <EmptyState
                icon={<BookOpen className="h-5 w-5" aria-hidden="true" />}
                title={t('这个知识库还没有文档', 'No pages in this vault yet')}
                description={t('创建第一篇文档，团队与 AI 助手即可共享结构化知识。', 'Create your first page to organize structured knowledge.')}
                action={
                  !readOnly ? (
                    <Button size="sm" variant="primary" onClick={() => onCreatePage()}>
                      <Plus className={ICO} aria-hidden="true" />
                      <span>{tr('新建页面')}</span>
                    </Button>
                  ) : undefined
                }
              />
            ) : (
              <div className="grid grid-cols-1 gap-3.5 @[620px]:grid-cols-2 @[940px]:grid-cols-3">
                {spaces.map((space) => renderSpaceCard(space, !project))}
              </div>
            )}
          </section>
        )
      })()}

      {/* Recent Updates & Health Panel */}
      <section className="grid grid-cols-1 gap-4 @[820px]:grid-cols-[minmax(0,1.35fr)_minmax(0,1fr)]">
        <div className="flex flex-col gap-3 rounded-card border border-border bg-card p-4">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5">
              <Clock className={`${ICO} text-content-secondary`} aria-hidden="true" />
              <h2 className="m-0 text-subtitle font-semibold text-content">
                {t('最近更新', 'Recent updates')}
              </h2>
            </div>
            <span className="text-caption text-content-tertiary tabular">
              {t('最新 {0} 篇', 'Latest {0}', recentPages.length)}
            </span>
          </div>

          {recentPages.length === 0 ? (
            <p className="m-0 py-4 text-center text-caption text-content-secondary">{tr('暂无数据')}</p>
          ) : (
            <div className="divide-y divide-border-subtle">
              {recentPages.map((p) => {
                const dir = p.path.split('/').slice(0, -1).join('/')
                const relTime = fmtRelativeTime(p.updated_at, lang)
                return (
                  <button
                    key={p.path}
                    type="button"
                    onClick={() => onSelectPage(p.path)}
                    className={cn(
                      'flex min-h-[var(--control-touch)] w-full items-center justify-between gap-3 py-2.5 px-2 -mx-2 rounded-control text-left cursor-pointer',
                      'transition-[background-color] duration-[var(--duration-fast)] ease-ui hover:bg-hover',
                    )}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate text-ui font-medium text-content">{p.title}</span>
                        {(p.always_load || p.loading === 'resident') && (
                          <Lozenge tone="info">{t('AI 自动加载', 'AI auto-load')}</Lozenge>
                        )}
                      </div>
                      <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-caption text-content-secondary">
                        <span>{humanizeFolderPath(dir, folderLabels, lang)}</span>
                        {(p.tags ?? []).slice(0, 2).map((tag) => (
                          <span key={tag} className="text-content-tertiary">#{tag}</span>
                        ))}
                      </div>
                    </div>
                    {relTime && (
                      <span className="shrink-0 text-caption text-content-tertiary tabular">
                        {relTime}
                      </span>
                    )}
                  </button>
                )
              })}
            </div>
          )}
        </div>

        <div className="flex flex-col gap-3 rounded-card border border-border bg-card p-4">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5">
              <Activity className={`${ICO} text-content-secondary`} aria-hidden="true" />
              <h2 className="m-0 text-subtitle font-semibold text-content">
                {t('知识库健康', 'Vault health')}
              </h2>
            </div>
            <Button size="sm" disabled={lintBusy} onClick={onRunLint}>
              <RefreshCw className={cn(ICO, lintBusy && 'animate-spin motion-reduce:animate-none')} aria-hidden="true" />
              <span>{t('运行巡检', 'Run check')}</span>
            </Button>
          </div>

          <div className="grid grid-cols-3 gap-2">
            <div className="rounded-control border border-border-subtle bg-rail/60 px-2.5 py-2">
              <div className="text-micro text-content-secondary">{t('有效文档', 'Active')}</div>
              <div className="mt-0.5 text-subtitle font-semibold text-content tabular">{healthCounts.total}</div>
            </div>
            <div className="rounded-control border border-border-subtle bg-rail/60 px-2.5 py-2">
              <div className="text-micro text-content-secondary">{t('AI 自动加载', 'AI auto-load')}</div>
              <div className="mt-0.5 text-subtitle font-semibold text-status-info-fg tabular">{healthCounts.resident}</div>
            </div>
            <div className="rounded-control border border-border-subtle bg-rail/60 px-2.5 py-2">
              <div className="text-micro text-content-secondary">{t('待复核', 'Overdue')}</div>
              <div
                className={cn(
                  'mt-0.5 text-subtitle font-semibold tabular',
                  healthCounts.stale > 0 ? 'text-status-warning-fg' : 'text-content',
                )}
              >
                {healthCounts.stale}
              </div>
            </div>
          </div>

          {lintResult ? (
            lintResult.issues.length === 0 ? (
              <Callout tone="success">
                <span className="inline-flex items-center gap-1.5 text-caption">
                  <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden="true" />
                  <span>{t('已巡检 {0} 篇文档，未发现断链、过期页或冲突标记。', 'Scanned {0} pages — no issues found.', lintResult.scanned)}</span>
                </span>
              </Callout>
            ) : (
              <div className="flex flex-col gap-2">
                <div className="flex flex-wrap items-center gap-1.5">
                  {lintCounts.broken > 0 && <Lozenge tone="danger">{`${tr('断链')} ${lintCounts.broken}`}</Lozenge>}
                  {lintCounts.overdue > 0 && <Lozenge tone="warning">{`${tr('复核过期')} ${lintCounts.overdue}`}</Lozenge>}
                  {lintCounts.conflict > 0 && <Lozenge tone="danger">{`${tr('冲突标记')} ${lintCounts.conflict}`}</Lozenge>}
                </div>
                <div className="flex max-h-[220px] flex-col gap-1 overflow-y-auto pr-0.5">
                  {lintResult.issues.slice(0, 12).map((issue, idx) => (
                    <button
                      key={`${issue.path}-${idx}`}
                      type="button"
                      disabled={!issue.path}
                      onClick={() => { if (issue.path) onSelectPage(issue.path) }}
                      className={cn(
                        'flex min-h-[var(--control-sm)] [@media(pointer:coarse)]:min-h-[var(--control-touch)] items-start gap-2 rounded-control border border-border-subtle bg-rail/50 px-2.5 py-2 text-left cursor-pointer',
                        'transition-[border-color,background-color] duration-[var(--duration-fast)] ease-ui hover:border-border-strong hover:bg-hover/60',
                      )}
                    >
                      <AlertTriangle
                        className={cn(
                          'mt-0.5 h-3.5 w-3.5 shrink-0',
                          issue.kind === 'overdue_review' ? 'text-status-warning-fg' : 'text-status-danger-fg',
                        )}
                        aria-hidden="true"
                      />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-caption font-medium text-content">
                          {pages.find((p) => p.path === issue.path)?.title || issue.path}
                        </span>
                        <span className="block text-micro text-content-secondary">{issue.message}</span>
                      </span>
                    </button>
                  ))}
                </div>
              </div>
            )
          ) : (
            <p className="m-0 text-caption text-content-secondary">
              {t('随时运行巡检，一键发现失效双链、过期复核日期或 Git 冲突标记。', 'Run a quick check anytime to catch broken wikilinks, overdue reviews, or Git conflicts.')}
            </p>
          )}
        </div>
      </section>
    </div>
  )
}
