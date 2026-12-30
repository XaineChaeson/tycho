import { useQuery } from '@tanstack/react-query'
import {
  AlertTriangle, ChevronRight, Clock, Ellipsis, FileCode2, FileText, FolderInput,
  GitCommitHorizontal, History, Home, Link2, ListTree, Lock, Network, Pencil,
  RotateCcw, Sparkles, Tag, Trash2,
} from 'lucide-react'
import { Suspense, lazy, useEffect, useMemo, useRef, useState } from 'react'
import type { Project } from '../../../contracts/api.ts'
import { api } from '../../lib/api.ts'
import { prefersReducedMotion } from '../../lib/chart-theme.ts'
import { useLocale } from '../../lib/i18n-react.ts'
import { copyText } from '../../lib/ui-helpers.ts'
import { MarkdownContent } from '../chat/MarkdownContent.tsx'
import { CODE_BLOCK_CLS, Callout, useConfirm } from '../settings/shared.tsx'
import {
  Button, Collapsible, Dialog, ErrorState, IdChip, LoadingState, Lozenge,
  Menu, MenuItem, MenuSeparator, SegmentedControl, Sheet, Tooltip, cn, toast,
} from '../ui/index.ts'
import {
  buildWikiPageParams, derivePageAudienceProjects, formatMetaValue, formatReviewDate,
  formatWikiProjectLabel, humanizeBreadcrumbs, humanizeFolderPath, parsePageFrontmatter,
  resolveWikiTarget, splitLockedSections, wt,
  type FullPage, type PageSummary, type Revision, type TocItem, type Vault,
} from './wiki-helpers.ts'
import { WikiLocalGraph } from './WikiLocalGraph.tsx'

const GitDiffViewer = lazy(() => import('../ui/GitDiffViewer.tsx'))
const ICO = 'h-3.5 w-3.5'
const BACKLINK_CLS =
  'flex min-h-[var(--control-touch)] flex-col gap-1 rounded-card border border-border-subtle bg-rail/60 p-3 text-left cursor-pointer ' +
  'transition-[border-color,background-color] duration-[var(--duration-fast)] ease-ui hover:border-border-strong hover:bg-hover/60'
const RIGHT_RAIL_CLS =
  'hidden @[1100px]:flex w-[228px] shrink-0 flex-col gap-4 sticky top-4 max-h-[calc(100dvh-140px)] overflow-y-auto pr-0.5'

type DiffCompareMode = 'parent' | 'current'

export type WikiPageReaderProps = {
  vault: Vault
  page: FullPage
  allPages: PageSummary[]
  folderLabels: Readonly<Record<string, string>>
  project?: Project
  projects?: Project[]
  readOnly: boolean
  compact?: boolean
  onSelectPath: (path: string) => void
  onGoHome: () => void
  onEdit: (page: FullPage) => void
  onMove: (page: FullPage) => void
  onDelete: (page: FullPage) => void
  onOpenGraph: (focusPath?: string) => void
  onReverted: () => Promise<void>
}

function TocNav({ items, activeId, onJump, ariaLabel }: {
  items: TocItem[]; activeId: string; onJump: (id: string) => void; ariaLabel: string
}) {
  return (
    <nav aria-label={ariaLabel} className="flex flex-col gap-0.5 border-l border-border-subtle">
      {items.map((item) => {
        const active = activeId === item.id
        return (
          <button
            key={item.id} type="button" aria-current={active ? 'true' : undefined}
            onClick={() => onJump(item.id)}
            className={cn(
              '-ml-px border-l-2 py-1 text-left text-caption cursor-pointer [@media(pointer:coarse)]:min-h-[var(--control-touch)]',
              'transition-[color,border-color] duration-[var(--duration-fast)] ease-ui',
              item.level === 3 ? 'pl-5' : item.level === 2 ? 'pl-3' : 'pl-2',
              active ? 'border-accent font-medium text-accent' : 'border-transparent text-content-secondary hover:border-border-strong hover:text-content',
            )}
          >
            <span className="block truncate">{item.text}</span>
          </button>
        )
      })}
    </nav>
  )
}

function stripDuplicateH1(body: string, title: string): string {
  const m = /^\s*#[ \t]+(.+?)[ \t]*\r?\n/.exec(body)
  return m && m[1]!.trim().toLowerCase() === title.trim().toLowerCase() ? body.slice(m[0].length) : body
}

export function WikiPageReader(props: WikiPageReaderProps) {
  const {
    vault, page, allPages, folderLabels, project, projects = [], readOnly, compact,
    onSelectPath, onGoHome, onEdit, onMove, onDelete, onOpenGraph, onReverted,
  } = props
  const { tr, trLabel, lang, fmtDate } = useLocale()
  const t = (zh: string, en: string, ...vals: Array<string | number>) => wt(trLabel, lang, zh, en, ...vals)
  const { ask, dialog: confirmDialog } = useConfirm()

  const articleBodyRef = useRef<HTMLDivElement | null>(null)
  const [tocItems, setTocItems] = useState<TocItem[]>([])
  const [activeHeadingId, setActiveHeadingId] = useState('')
  const [propsOpen, setPropsOpen] = useState(false)
  const [histOpen, setHistOpen] = useState(false)
  const [selectedCommit, setSelectedCommit] = useState<Revision | null>(null)
  const [compareMode, setCompareMode] = useState<DiffCompareMode>('parent')

  const parsedFm = useMemo(() => parsePageFrontmatter(page.content || '', page.title), [page.content, page.title])
  const tags = useMemo(() => (page.tags?.length ? page.tags : parsedFm.tags), [page.tags, parsedFm.tags])
  const isAlwaysLoad = Boolean(page.always_load || page.loading === 'resident' || parsedFm.alwaysLoad)
  const audienceProjects = useMemo(
    () => (isAlwaysLoad ? derivePageAudienceProjects(page.path, vault, projects, page.audienceProjects) : []),
    [isAlwaysLoad, page.path, vault, projects, page.audienceProjects],
  )
  const reviewDate = formatReviewDate(page.review_after ?? parsedFm.reviewAfter)
  const supersededBy = formatMetaValue(page.superseded_by)
  const owner = formatMetaValue(page.owner)
  const scope = formatMetaValue(page.scope)
  const breadcrumbs = useMemo(() => humanizeBreadcrumbs(page.path, folderLabels), [page.path, folderLabels])
  const bodySegments = useMemo(() => splitLockedSections(stripDuplicateH1(page.body, page.title)), [page.body, page.title])
  const brokenLinks = useMemo(
    () => (page.links ?? []).filter((raw) => !resolveWikiTarget(allPages, page.path, raw, 'wikilink')),
    [page.links, page.path, allPages],
  )

  useEffect(() => {
    const root = articleBodyRef.current
    if (!root) { setTocItems([]); setActiveHeadingId(''); return }
    const headings = Array.from(root.querySelectorAll<HTMLElement>('h1, h2, h3'))
    const items: TocItem[] = headings.map((el, idx) => {
      const text = (el.textContent || '').trim()
      const slug = text.toLowerCase().replace(/[^\p{L}\p{N}\s-]/gu, '').trim().replace(/\s+/g, '-').slice(0, 48)
      const id = `wiki-toc-${idx}-${slug || 'sec'}`
      el.id = id; el.tabIndex = -1; el.classList.add('scroll-mt-4')
      return { id, text, level: Number(el.tagName[1]) as 1 | 2 | 3 }
    })
    setTocItems(items); setActiveHeadingId(items[0]?.id ?? '')
    if (!items.length || typeof IntersectionObserver === 'undefined') return
    const observer = new IntersectionObserver(
      (entries) => {
        const vis = entries.filter((e) => e.isIntersecting).sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top)
        if (vis[0]?.target?.id) setActiveHeadingId(vis[0].target.id)
      },
      { rootMargin: '-12% 0px -70% 0px', threshold: 0 },
    )
    for (const el of headings) observer.observe(el)
    return () => observer.disconnect()
  }, [page.body, page.path, page.commit])

  const historyQ = useQuery({
    queryKey: ['wiki-page-history', vault.id, project?.id ?? '', page.path],
    queryFn: () => {
      const qs = new URLSearchParams({ vault_id: vault.id, path: page.path })
      if (project) qs.set('project', project.id)
      return api<{ commit?: string; dirty?: boolean; commits: Revision[] }>(`/api/wiki/history?${qs}`)
    },
    enabled: histOpen,
  })

  useEffect(() => {
    if (!histOpen) { setSelectedCommit(null); setCompareMode('parent'); return }
    const list = historyQ.data?.commits ?? []
    if (list.length > 0 && (!selectedCommit || !list.some((c) => c.commit === selectedCommit.commit))) setSelectedCommit(list[0]!)
  }, [histOpen, historyQ.data?.commits, selectedCommit])

  const revDiffQ = useQuery({
    queryKey: ['wiki-rev-diff', vault.id, project?.id ?? '', page.path, selectedCommit?.commit ?? '', selectedCommit?.parent ?? '', compareMode],
    queryFn: async () => {
      const rev = selectedCommit!
      const fetchAt = (sha: string) =>
        api<FullPage>(`/api/wiki/page?${buildWikiPageParams({ vaultId: vault.id, path: page.path, commit: sha, projectId: project?.id })}`)
      const head = await fetchAt(rev.commit)
      if (compareMode === 'current') {
        return { revPage: head, original: head.content, modified: page.content, originalLabel: rev.commit.slice(0, 9), modifiedLabel: tr('当前') }
      }
      let before = ''
      if (rev.parent) { try { before = (await fetchAt(rev.parent)).content } catch { before = '' } }
      return {
        revPage: head, original: before, modified: head.content,
        originalLabel: rev.parent ? rev.parent.slice(0, 9) : tr('旧版本'), modifiedLabel: rev.commit.slice(0, 9),
      }
    },
    enabled: Boolean(histOpen && selectedCommit),
  })

  const scrollToHeading = (id: string) => {
    const target = document.getElementById(id)
    if (!target) return
    target.scrollIntoView({ behavior: prefersReducedMotion() ? 'auto' : 'smooth', block: 'start' })
    target.focus({ preventScroll: true })
    setActiveHeadingId(id)
  }

  const handleWikiLink = (target: string, kind: 'link' | 'wikilink') => {
    const hit = resolveWikiTarget(allPages, page.path, target, kind)
    if (hit) onSelectPath(hit)
    else toast(tr('未找到页面「{0}」', target))
  }

  const confirmRestoreCommit = (rev: Revision) =>
    ask({
      title: t('恢复此版本', 'Restore this version'),
      desc: t('将「{0}」恢复到提交 {1} 的内容？系统会保留完整 Git 记录并生成一条新提交。', 'Restore “{0}” to commit {1}? Full Git history is preserved in a new commit.', page.title, rev.commit.slice(0, 9)),
      label: t('恢复此版本', 'Restore version'),
      run: async () => {
        await api('/api/wiki/revert', { vault_id: vault.id, commit: rev.commit, path: page.path, ...(project ? { project: project.id } : {}) })
        setHistOpen(false)
        toast({ title: t('已恢复至所选版本', 'Restored selected version'), tone: 'success' })
        await onReverted()
      },
    })

  const showRightRail = !compact

  return (
    <div className="flex items-start justify-center gap-6">
      <div className="min-w-0 flex-1">
        <div className="mx-auto flex w-full max-w-[780px] flex-col gap-5">
          {/* Clean Breadcrumb & Actions Bar */}
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border-subtle pb-3">
            <nav aria-label={tr('路径')} className="flex min-w-0 flex-wrap items-center gap-1 text-caption text-content-secondary">
              <button
                type="button" onClick={onGoHome}
                className="inline-flex min-h-[26px] [@media(pointer:coarse)]:min-h-[var(--control-touch)] items-center gap-1 rounded-chip px-1.5 text-content-secondary hover:bg-hover hover:text-content cursor-pointer"
              >
                <Home className={ICO} aria-hidden="true" />
                <span>{t('首页', 'Home')}</span>
              </button>
              {breadcrumbs.map((crumb) => (
                <span key={crumb.folderPath} className="inline-flex min-w-0 items-center gap-1">
                  <ChevronRight className={`${ICO} shrink-0 text-content-tertiary`} aria-hidden="true" />
                  <span className="truncate">{crumb.label}</span>
                </span>
              ))}
              <ChevronRight className={`${ICO} shrink-0 text-content-tertiary`} aria-hidden="true" />
              <span className="truncate font-medium text-content">{page.title}</span>
            </nav>

            <div className="flex shrink-0 items-center gap-1.5">
              <Button size="sm" variant="ghost" onClick={() => onOpenGraph(page.path)}>
                <Network className={ICO} aria-hidden="true" />
                <span>{tr('图谱')}</span>
              </Button>
              {!readOnly && (
                <Button size="sm" variant="primary" onClick={() => onEdit(page)}>
                  <Pencil className={ICO} aria-hidden="true" />
                  <span>{tr('编辑')}</span>
                </Button>
              )}
              <Menu
                align="end"
                trigger={
                  <Button size="icon" variant="ghost" aria-label={t('页面更多操作', 'More page actions')}>
                    <Ellipsis className="h-4 w-4" aria-hidden="true" />
                  </Button>
                }
              >
                <MenuItem icon={<History className={ICO} />} onSelect={() => setHistOpen(true)}>
                  {t('版本历史与回退', 'Version history & restore')}
                </MenuItem>
                {!readOnly && (
                  <MenuItem icon={<FolderInput className={ICO} />} onSelect={() => onMove(page)}>
                    {t('移动 / 重命名', 'Move / Rename')}
                  </MenuItem>
                )}
                <MenuItem icon={<Network className={ICO} />} onSelect={() => onOpenGraph(page.path)}>
                  {t('查看知识图谱', 'View knowledge graph')}
                </MenuItem>
                <MenuItem icon={<Link2 className={ICO} />} onSelect={() => void copyText(page.cite, tr('已复制页面引用'))}>
                  {tr('复制引用')}
                </MenuItem>
                <MenuItem icon={<FileCode2 className={ICO} />} onSelect={() => setPropsOpen(true)}>
                  {t('查看页面属性', 'Page properties')}
                </MenuItem>
                {!readOnly && (
                  <>
                    <MenuSeparator />
                    <MenuItem icon={<Trash2 className={ICO} />} danger onSelect={() => onDelete(page)}>
                      {t('删除页面', 'Delete page')}
                    </MenuItem>
                  </>
                )}
              </Menu>
            </div>
          </div>

          {/* Editorial Title, Summary & Calm Signals */}
          <header className="flex flex-col gap-2.5">
            <h1 className="m-0 text-page font-semibold tracking-[var(--tracking-tight)] leading-[var(--leading-title)] text-content">
              {page.title}
            </h1>
            {parsedFm.summary && <p className="m-0 text-ui text-content-secondary">{parsedFm.summary}</p>}
            {(tags.length > 0 || isAlwaysLoad || page.stale) && (
              <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                {isAlwaysLoad && (
                  <Tooltip content={t('开启后，该页面会自动带入关联项目的 AI 对话上下文', 'Automatically included in linked project AI context')}>
                    <span className="inline-flex">
                      <Lozenge tone="info">
                        <Sparkles className="h-3 w-3" aria-hidden="true" />
                        <span>{t('AI 自动加载', 'AI auto-load')}</span>
                      </Lozenge>
                    </span>
                  </Tooltip>
                )}
                {page.stale && (
                  <Lozenge tone="warning" className="tabular">
                    <Clock className="h-3 w-3" aria-hidden="true" />
                    <span>{reviewDate ? `${t('需复核', 'Review due')} · ${reviewDate}` : t('需复核', 'Review due')}</span>
                  </Lozenge>
                )}
                {tags.map((tag) => (
                  <Lozenge key={tag} tone="neutral">
                    <Tag className="h-3 w-3" aria-hidden="true" />
                    <span>{tag}</span>
                  </Lozenge>
                ))}
              </div>
            )}
            {isAlwaysLoad && (
              <div className="flex flex-wrap items-center gap-1.5 rounded-control border border-status-info-stroke bg-status-info-bg/40 px-2.5 py-1.5 text-caption">
                <Sparkles className="h-3.5 w-3.5 shrink-0 text-status-info-fg" aria-hidden="true" />
                <span className="font-medium text-status-info-fg">
                  {t('自动加载至项目：', 'Auto-loaded in:')}
                </span>
                {audienceProjects.length > 0 ? (
                  <>
                    {audienceProjects.slice(0, 8).map((ap) => (
                      <span
                        key={ap.id}
                        className="inline-flex items-center gap-1 rounded-lozenge border border-border-subtle bg-card px-2 py-0.5 text-micro text-content"
                      >
                        <span>{formatWikiProjectLabel(ap, projects)}</span>
                        {ap.mode === 'inherited' && (
                          <span className="text-content-tertiary">{t('继承', 'inherited')}</span>
                        )}
                      </span>
                    ))}
                    {audienceProjects.length > 8 && (
                      <span className="text-micro text-content-secondary tabular">
                        {`+${audienceProjects.length - 8}`}
                      </span>
                    )}
                  </>
                ) : (
                  <span className="text-content-secondary">
                    {t('暂无项目可读此目录，请在知识库设置中授权', 'No projects currently have read access to this folder')}
                  </span>
                )}
              </div>
            )}
          </header>

          {page.status === 'deprecated' && (
            <Callout tone="warning">
              <span className="inline-flex items-center gap-1.5">
                <AlertTriangle className="h-4 w-4 shrink-0" aria-hidden="true" />
                <span>{tr('此页已废弃')}</span>
              </span>
              {supersededBy && <Button size="sm" onClick={() => handleWikiLink(supersededBy, 'wikilink')}>{supersededBy}</Button>}
            </Callout>
          )}

          {tocItems.length > 0 && (
            <div className={cn(!compact && '@[1100px]:hidden')}>
              <Collapsible variant="inline" title={tr('本页目录')} badge={<Lozenge tone="neutral" className="tabular">{tocItems.length}</Lozenge>}>
                <TocNav items={tocItems} activeId={activeHeadingId} onJump={scrollToHeading} ariaLabel={tr('本页目录')} />
              </Collapsible>
            </div>
          )}

          <div ref={articleBodyRef} className="min-w-0">
            {bodySegments.map((seg, idx) =>
              seg.kind === 'locked' ? (
                <section
                  key={`locked-${idx}`} aria-label={t('人工保护区', 'Human-protected section')}
                  className="my-4 rounded-card border border-status-warning-stroke bg-status-warning-bg/35 px-4 py-3"
                >
                  <div className="mb-2 flex items-center gap-1.5 text-caption font-medium text-status-warning-fg">
                    <Lock className={ICO} aria-hidden="true" />
                    <span>{t('人工保护区 · AI 不会自动修改', 'Protected section · AI will not overwrite')}</span>
                  </div>
                  <MarkdownContent text={seg.text} onWikiLink={handleWikiLink} />
                </section>
              ) : (
                <MarkdownContent key={`prose-${idx}`} text={seg.text} onWikiLink={handleWikiLink} />
              ),
            )}
          </div>

          {brokenLinks.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5 border-t border-border-subtle pt-3.5">
              <span className="text-caption font-medium text-content-secondary">{t('待修复双链', 'Broken links')}:</span>
              {brokenLinks.map((raw) => (
                <Lozenge key={raw} tone="warning">
                  <AlertTriangle className="h-3 w-3" aria-hidden="true" />
                  <span>{/\.md$/i.test(raw) ? raw : `[[${raw}]]`}</span>
                </Lozenge>
              ))}
            </div>
          )}

          {page.backlinks.length > 0 && (
            <div className={cn('border-t border-border-subtle pt-4', !compact && '@[1100px]:hidden')}>
              <div className="mb-2.5 flex items-center gap-1.5 text-caption font-semibold text-content-secondary tabular">
                <Link2 className={ICO} aria-hidden="true" />
                <span>{t('关联页面 ({0})', 'Linked pages ({0})', page.backlinks.length)}</span>
              </div>
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                {page.backlinks.map((b) => (
                  <button key={b.path} type="button" onClick={() => onSelectPath(b.path)} className={BACKLINK_CLS}>
                    <div className="flex items-center gap-1.5 text-ui font-medium text-content">
                      <FileText className={`${ICO} shrink-0 text-accent`} aria-hidden="true" />
                      <span className="truncate">{b.title}</span>
                    </div>
                    <span className="truncate text-micro text-content-tertiary">
                      {humanizeFolderPath(b.path.split('/').slice(0, -1).join('/'), folderLabels, lang)}
                    </span>
                    {b.summary && <span className="line-clamp-2 text-caption text-content-secondary">{b.summary}</span>}
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Right Rail: Local Graph + TOC + Backlinks */}
      {showRightRail && (
        <aside aria-label={tr('本页目录')} className={RIGHT_RAIL_CLS}>
          <WikiLocalGraph
            page={page}
            allPages={allPages}
            onSelectPath={onSelectPath}
            onOpenGraph={onOpenGraph}
          />
          {tocItems.length > 0 && (
            <div className="flex flex-col gap-2.5 rounded-card border border-border-subtle bg-rail/50 p-3.5">
              <div className="flex items-center gap-1.5 text-caption font-semibold text-content">
                <ListTree className={`${ICO} text-content-secondary`} aria-hidden="true" />
                <span>{tr('本页目录')}</span>
              </div>
              <TocNav items={tocItems} activeId={activeHeadingId} onJump={scrollToHeading} ariaLabel={tr('本页目录')} />
            </div>
          )}
          {page.backlinks.length > 0 && (
            <div className="flex flex-col gap-2 rounded-card border border-border-subtle bg-rail/50 p-3.5">
              <div className="flex items-center justify-between gap-1.5 text-caption font-semibold text-content tabular">
                <span className="inline-flex items-center gap-1.5">
                  <Link2 className={`${ICO} text-content-secondary`} aria-hidden="true" />
                  <span>{t('关联页面', 'Backlinks')}</span>
                </span>
                <span className="text-micro text-content-tertiary">{page.backlinks.length}</span>
              </div>
              <div className="flex flex-col gap-1.5">
                {page.backlinks.map((b) => (
                  <button
                    key={b.path} type="button" onClick={() => onSelectPath(b.path)}
                    className="flex flex-col gap-0.5 rounded-control border border-border-subtle bg-card px-2.5 py-2 text-left cursor-pointer transition-[border-color,background-color] duration-[var(--duration-fast)] ease-ui hover:border-border-strong hover:bg-hover/60"
                  >
                    <span className="truncate text-caption font-medium text-content">{b.title}</span>
                    <span className="truncate text-micro text-content-tertiary">
                      {humanizeFolderPath(b.path.split('/').slice(0, -1).join('/'), folderLabels, lang)}
                    </span>
                  </button>
                ))}
              </div>
            </div>
          )}
        </aside>
      )}

      {/* Version History & Restore Sheet */}
      <Sheet
        open={histOpen} onOpenChange={setHistOpen} widthClass="sm:w-[min(940px,96vw)]"
        title={t('版本历史与回退', 'Version history & restore')} description={page.title}
      >
        {historyQ.isLoading ? (
          <LoadingState />
        ) : historyQ.error ? (
          <ErrorState message={(historyQ.error as Error).message} onRetry={() => void historyQ.refetch()} />
        ) : (
          <div className="flex flex-col gap-3">
            {historyQ.data?.dirty && (
              <Callout tone="warning"><span>{tr('主机有未提交的修改。以下仅显示已提交的历史。')}</span></Callout>
            )}
            <div className={cn('grid grid-cols-1 gap-4', selectedCommit && 'lg:grid-cols-[300px_minmax(0,1fr)]')}>
              <div className="flex max-h-[68dvh] flex-col gap-2 overflow-y-auto pr-0.5">
                {(historyQ.data?.commits ?? []).length === 0 ? (
                  <div className="py-6 text-center text-caption text-content-secondary">{tr('暂无数据')}</div>
                ) : (
                  (historyQ.data?.commits ?? []).map((rev) => {
                    const active = selectedCommit?.commit === rev.commit
                    return (
                      <div
                        key={rev.commit}
                        className={cn(
                          'flex flex-col gap-2 rounded-control border p-3 transition-[border-color,background-color] duration-[var(--duration-fast)] ease-ui',
                          active ? 'border-accent bg-selected/35' : 'border-border-subtle bg-card hover:border-border',
                        )}
                      >
                        <div className="flex items-start gap-2 min-w-0">
                          <GitCommitHorizontal className="mt-0.5 h-4 w-4 shrink-0 text-content-secondary" aria-hidden="true" />
                          <div className="min-w-0 flex-1">
                            <div className="break-words text-ui font-medium text-content">{rev.title}</div>
                            <div className="mt-0.5 flex flex-wrap items-center gap-2 text-caption text-content-secondary tabular">
                              <span>{fmtDate(rev.time)}</span>
                              <code className="font-code">{rev.commit.slice(0, 9)}</code>
                            </div>
                          </div>
                        </div>
                        <div className="flex flex-wrap items-center justify-end gap-1.5">
                          <Button size="sm" active={active} onClick={() => setSelectedCommit(rev)}>{tr('查看')}</Button>
                          {!readOnly && rev.commit !== page.commit && (
                            <Button size="sm" variant="primary" onClick={() => confirmRestoreCommit(rev)}>
                              <RotateCcw className={ICO} aria-hidden="true" />
                              <span>{t('恢复此版本', 'Restore')}</span>
                            </Button>
                          )}
                        </div>
                      </div>
                    )
                  })
                )}
              </div>

              {selectedCommit && (
                <div className="flex min-w-0 flex-col gap-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <SegmentedControl<DiffCompareMode>
                      size="sm" ariaLabel={tr('差异对比')} value={compareMode} onValueChange={setCompareMode}
                      options={[
                        { value: 'parent', label: tr('与父提交对比') },
                        { value: 'current', label: tr('与当前版本对比') },
                      ]}
                    />
                    {!readOnly && revDiffQ.data && page.blob !== revDiffQ.data.revPage.blob && (
                      <Button size="sm" variant="primary" onClick={() => confirmRestoreCommit(selectedCommit)}>
                        <RotateCcw className={ICO} aria-hidden="true" />
                        <span>{t('恢复此版本', 'Restore this version')}</span>
                      </Button>
                    )}
                  </div>
                  {revDiffQ.isLoading ? (
                    <LoadingState label={tr('正在读取页面…')} />
                  ) : revDiffQ.error ? (
                    <ErrorState message={(revDiffQ.error as Error).message} onRetry={() => void revDiffQ.refetch()} />
                  ) : revDiffQ.data ? (
                    <Suspense fallback={<LoadingState />}>
                      <GitDiffViewer
                        original={revDiffQ.data.original} modified={revDiffQ.data.modified}
                        originalLabel={revDiffQ.data.originalLabel} modifiedLabel={revDiffQ.data.modifiedLabel} maxHeight="58dvh"
                      />
                    </Suspense>
                  ) : null}
                </div>
              )}
            </div>
          </div>
        )}
      </Sheet>

      {/* Page Properties Dialog */}
      <Dialog
        open={propsOpen} onOpenChange={setPropsOpen} size="md"
        title={t('页面属性', 'Page properties')} description={page.title}
        footer={<Button variant="primary" onClick={() => setPropsOpen(false)}>{tr('关闭')}</Button>}
      >
        <div className="flex flex-col gap-3 text-ui">
          <div className="grid grid-cols-[100px_minmax(0,1fr)] items-center gap-y-2.5 gap-x-3 text-caption">
            <span className="text-content-secondary">{tr('路径')}</span>
            <code translate="no" className="truncate font-code text-content">{page.path}</code>
            <span className="text-content-secondary">{t('提交版本', 'Commit')}</span>
            <div><IdChip id={page.commit} label={page.commit.slice(0, 9)} /></div>
            <span className="text-content-secondary">{t('页面引用', 'Citation')}</span>
            <div><IdChip id={page.cite} label={`${vault.id}/${page.path}`} /></div>
            {reviewDate && (<><span className="text-content-secondary">{t('复核日期', 'Review date')}</span><span className="tabular text-content">{reviewDate}</span></>)}
            {owner && (<><span className="text-content-secondary">{t('负责人', 'Owner')}</span><span className="text-content">{owner}</span></>)}
            {scope && (<><span className="text-content-secondary">{t('范围', 'Scope')}</span><span className="text-content">{scope}</span></>)}
          </div>
          {page.raw_frontmatter && (
            <Collapsible variant="inline" title={tr('原始 YAML')}><pre className={CODE_BLOCK_CLS}>{page.raw_frontmatter}</pre></Collapsible>
          )}
        </div>
      </Dialog>

      {confirmDialog}
    </div>
  )
}
