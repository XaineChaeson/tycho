import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
  AlertTriangle, BookOpen, ChevronDown, ChevronRight, Clock, Code2, Eye, FileCode2, FileText,
  FolderTree as FolderTreeIcon, GitCommitHorizontal, History, Link2, ListTree, Lock, Network,
  Pencil, Plus, RefreshCw, Search, Sparkles, X,
} from 'lucide-react'
import { Suspense, lazy, useEffect, useMemo, useRef, useState, type RefObject } from 'react'
import type { Project } from '../../../contracts/api.ts'
import { api, isImeEvent } from '../../lib/api.ts'
import { prefersReducedMotion } from '../../lib/chart-theme.ts'
import { useLocale } from '../../lib/i18n-react.ts'
import { navigateSettings } from '../../lib/router.ts'
import { useStateSnapshot } from '../../lib/store.ts'
import { copyText } from '../../lib/ui-helpers.ts'
import { MarkdownContent } from '../chat/MarkdownContent.tsx'
import { CODE_BLOCK_CLS, Callout, Field, useConfirm, type ConfirmSpec } from '../settings/shared.tsx'
import type { FolderTreeItem } from '../ui/FolderTree.tsx'
import type { MarkdownEditorHandle } from '../ui/MarkdownEditor.tsx'
import {
  Button, Checkbox, Collapsible, EmptyState, ErrorState, INPUT_CLS, IdChip, LoadingState,
  Lozenge, SegmentedControl, Select, Sheet, SkeletonCard, Tooltip, cn, toast, type SelectOption,
} from '../ui/index.ts'

const FolderTree = lazy(() => import('../ui/FolderTree.tsx'))
const MarkdownEditor = lazy(() => import('../ui/MarkdownEditor.tsx'))
const GitDiffViewer = lazy(() => import('../ui/GitDiffViewer.tsx'))
const WikiGraph = lazy(() => import('./WikiGraph.tsx'))

type VaultGrant = { readPrefixes?: string[]; writePrefixes?: string[]; pinnedCommit?: string }
type Vault = {
  id: string; name: string; projects: string[]; branch: string; remote?: string
  readPrefixes?: string[]; writePrefixes?: string[]; pinnedCommit?: string; grants?: Record<string, VaultGrant>
}
type PageSummary = {
  page_id: string; path: string; title: string; summary?: string; status?: string
  loading?: string; review_after?: string | number; stale?: boolean; commit?: string; links?: string[]
}
type FullPage = PageSummary & {
  content: string; body: string; blob: string; commit: string; cite: string
  raw_frontmatter?: string; owner?: unknown; scope?: unknown; superseded_by?: unknown
  locked_sections?: string[]; links?: string[]; backlinks: PageSummary[]
}
type Revision = { time: string; commit: string; parent?: string; title: string }
type WikiMode = 'read' | 'edit' | 'graph'
type EditViewMode = 'source' | 'split' | 'preview'
type DiffCompareMode = 'parent' | 'current'
type TocItem = { id: string; text: string; level: 1 | 2 | 3 }
type EditDraft = { original?: FullPage; path: string; content: string; initialContent: string; rationale: string }
type HistorySheetState = { page?: FullPage; dirty: boolean; commits: Revision[] }

const ICO = 'h-3.5 w-3.5'
const BACKLINK_CLS =
  'flex min-h-[var(--control-touch)] flex-col gap-1 rounded-card border border-border bg-rail/60 p-3 text-left cursor-pointer ' +
  'transition-[border-color,background-color] duration-[var(--duration-fast)] ease-ui hover:border-border-strong hover:bg-hover/60'
const PICKER_CLS =
  'flex min-h-[var(--control-md)] [@media(pointer:coarse)]:min-h-[var(--control-touch)] min-w-0 flex-1 items-center justify-between gap-2 ' +
  'rounded-control border border-border bg-rail px-3 py-1.5 text-left text-ui text-content cursor-pointer hover:bg-hover ' +
  'transition-[background-color] duration-[var(--duration-fast)] ease-ui'
const CLEAR_BTN_CLS =
  'absolute right-1.5 [@media(pointer:coarse)]:right-0 inline-flex min-h-[24px] min-w-[24px] ' +
  '[@media(pointer:coarse)]:min-h-[var(--control-touch)] [@media(pointer:coarse)]:min-w-[var(--control-touch)] ' +
  'items-center justify-center rounded-chip text-content-tertiary hover:bg-hover hover:text-content cursor-pointer'
const TOC_RAIL_CLS =
  'hidden @[1100px]:flex flex-col gap-3 sticky top-4 max-h-[calc(100dvh-140px)] overflow-y-auto ' +
  'rounded-card border border-border-subtle bg-rail/50 p-3.5'

function normalizePath(basePath: string, rel: string) {
  const clean = rel.split(/[?#]/)[0]!.trim().replaceAll('\\', '/')
  if (!clean) return ''
  const parts = clean.startsWith('/') ? [] : basePath.split('/').slice(0, -1)
  for (const seg of clean.split('/')) {
    if (!seg || seg === '.') continue
    if (seg === '..') parts.pop()
    else parts.push(seg)
  }
  return parts.join('/')
}

function resolveWikiTarget(pages: ReadonlyArray<PageSummary>, cur: string, raw: string, kind: 'link' | 'wikilink') {
  const target = (kind === 'wikilink' ? raw.split('|')[0]! : raw).split('#')[0]!.split('?')[0]!.trim()
  if (!target) return null
  const lo = target.toLowerCase()
  const md = lo.endsWith('.md') ? target : `${target}.md`
  const mdLo = md.toLowerCase()
  if (kind === 'link') {
    const norm = normalizePath(cur, target)
    const nl = norm.toLowerCase()
    const nmd = nl.endsWith('.md') ? nl : `${nl}.md`
    const hit = pages.find((p) => p.path.toLowerCase() === nl || p.path.toLowerCase() === nmd)
    if (hit) return hit.path
    if (norm.endsWith('.md')) return norm
  }
  return (
    pages.find((p) => p.path.toLowerCase() === lo || p.path.toLowerCase() === mdLo || p.page_id.toLowerCase() === lo)?.path ??
    pages.find((p) => p.path.toLowerCase() === normalizePath(cur, md).toLowerCase())?.path ??
    pages.find((p) => {
      const base = p.path.split('/').pop()?.toLowerCase() ?? ''
      return base === lo || base === mdLo || p.title.toLowerCase() === lo
    })?.path ??
    null
  )
}

function stripFrontmatter(raw: string): string {
  const m = /^\uFEFF?---[ \t]*\r?\n[\s\S]*?^---[ \t]*(?:\r?\n|$)/m.exec(raw)
  return m && m.index === 0 ? raw.slice(m[0].length) : raw
}

function formatMetaValue(v: unknown): string {
  if (v == null) return ''
  if (Array.isArray(v)) return v.map((x) => String(x)).filter(Boolean).join(', ')
  return typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' ? String(v) : ''
}

function formatReviewDate(v: unknown): string {
  const raw = v == null ? '' : String(v).trim()
  if (!raw) return ''
  const parsed = Date.parse(raw)
  return Number.isFinite(parsed) ? new Date(parsed).toISOString().slice(0, 10) : raw
}

function TocNav({ items, activeId, onJump }: { items: TocItem[]; activeId: string; onJump: (id: string) => void }) {
  const { tr } = useLocale()
  return (
    <nav aria-label={tr('本页目录')} className="flex flex-col gap-0.5 border-l border-border-subtle">
      {items.map((item) => {
        const active = activeId === item.id
        return (
          <button
            key={item.id}
            type="button"
            aria-current={active ? 'true' : undefined}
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

function WikiEditorPane(props: {
  draft: EditDraft; compact?: boolean; isDirty: boolean; editView: EditViewMode; saveBusy: boolean; saveErr: string | null
  defaultPrefix: string; allPages: PageSummary[]; editorRef: RefObject<MarkdownEditorHandle | null>
  onEditViewChange: (v: EditViewMode) => void; onDraftChange: (fn: (prev: EditDraft) => EditDraft) => void
  onSave: () => void; onCancel: () => void
}) {
  const { tr } = useLocale()
  const { draft, compact, isDirty, editView, saveBusy, saveErr, defaultPrefix, allPages, editorRef } = props
  const inserts = [
    { key: 'link', label: tr('双链'), icon: Link2, text: '[[', offset: 2 },
    { key: 'lock', label: tr('人工锁定区块'), icon: Lock, text: '\n<!-- tycho:human-locked -->\n\n<!-- /tycho:human-locked -->\n', offset: 30 },
    { key: 'code', label: tr('代码块'), icon: Code2, text: '\n```\n\n```\n', offset: 5 },
  ] as const

  return (
    <div className="flex flex-col gap-3.5">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border-subtle pb-3">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
          {draft.original ? (
            <code className="truncate font-code text-caption font-medium text-content">{draft.path}</code>
          ) : (
            <input
              value={draft.path} aria-label={tr('相对路径')} placeholder={`${defaultPrefix}notes.md`}
              onChange={(e) => props.onDraftChange((p) => ({ ...p, path: e.target.value }))}
              className={cn(INPUT_CLS, 'min-w-[200px] flex-1 font-code text-caption')}
            />
          )}
          {isDirty && <Lozenge tone="warning">{tr('未保存的修改')}</Lozenge>}
        </div>
        <SegmentedControl<EditViewMode>
          size="sm" ariaLabel={tr('预览')} value={editView} onValueChange={props.onEditViewChange}
          options={[
            { value: 'source', label: tr('源码'), icon: <FileCode2 className={ICO} /> },
            ...(!compact ? [{ value: 'split' as const, label: tr('分屏预览'), icon: <Code2 className={ICO} /> }] : []),
            { value: 'preview', label: tr('预览'), icon: <Eye className={ICO} /> },
          ]}
        />
      </div>

      {editView !== 'preview' && (
        <div className="flex flex-wrap items-center gap-1.5">
          {inserts.map(({ key, label, icon: Icon, text, offset }) => (
            <Button key={key} size="sm" variant="ghost" onClick={() => editorRef.current?.insertAtCursor(text, offset)}>
              <Icon className={ICO} aria-hidden="true" />{label}
            </Button>
          ))}
        </div>
      )}

      <div className={cn('grid gap-3', editView === 'split' && !compact ? 'grid-cols-1 @[780px]:grid-cols-2' : 'grid-cols-1')}>
        {editView !== 'preview' && (
          <Suspense fallback={<SkeletonCard rows={6} />}>
            <MarkdownEditor
              value={draft.content} onChange={(next) => props.onDraftChange((p) => ({ ...p, content: next }))}
              onSave={props.onSave} pages={allPages} editorRef={editorRef}
              minHeight="420px" ariaLabel={tr('Markdown 正文和 YAML 文件头')}
            />
          </Suspense>
        )}
        {editView !== 'source' && (
          <div className="min-h-[420px] max-h-[62dvh] overflow-y-auto rounded-card border border-border-subtle bg-canvas p-4">
            <MarkdownContent
              text={stripFrontmatter(draft.content)}
              onWikiLink={(t, k) => { const hit = resolveWikiTarget(allPages, draft.path, t, k); if (hit) toast(`${t} → ${hit}`) }}
            />
          </div>
        )}
      </div>

      {saveErr && (
        <div role="alert" className="rounded-control border border-status-danger-stroke bg-status-danger-bg px-3 py-2 text-caption text-status-danger-fg">
          {saveErr}
        </div>
      )}

      <div className="flex flex-col gap-2.5 rounded-card border border-border-subtle bg-rail/70 p-3 sm:flex-row sm:items-end">
        <Field label={tr('提交说明')} hint={tr('提交只写入主机上的知识库。连接了远端时，可点「同步」推送。')} className="min-w-0 flex-1">
          <input
            value={draft.rationale} placeholder={tr('说明本次改动')} className={INPUT_CLS}
            onChange={(e) => props.onDraftChange((p) => ({ ...p, rationale: e.target.value }))}
          />
        </Field>
        <div className="flex shrink-0 items-center justify-end gap-2">
          <Button disabled={saveBusy} onClick={props.onCancel}>{tr('取消')}</Button>
          <Button variant="primary" disabled={saveBusy || !draft.path.trim() || !draft.rationale.trim()} onClick={props.onSave}>
            {tr('提交到本地 Git')}
          </Button>
        </div>
      </div>
    </div>
  )
}

function WikiReadPane(props: {
  vault: Vault; page: FullPage; allPages: PageSummary[]; readOnly: boolean; compact?: boolean
  tocItems: TocItem[]; activeHeadingId: string; articleBodyRef: RefObject<HTMLDivElement | null>
  onFilterPrefix: (prefix: string) => void; onSelectPath: (path: string) => void
  onOpenHistory: (page: FullPage) => void; onEdit: (page: FullPage) => void; onJumpHeading: (id: string) => void
}) {
  const { tr } = useLocale()
  const { vault, page, allPages, readOnly, compact, tocItems, activeHeadingId, articleBodyRef } = props
  const breadcrumbs = page.path.split('/')
  const owner = formatMetaValue(page.owner)
  const scope = formatMetaValue(page.scope)
  const reviewDate = formatReviewDate(page.review_after)
  const supersededBy = formatMetaValue(page.superseded_by)
  const hasMeta = page.loading === 'resident' || Boolean(page.stale || owner || scope || reviewDate)

  const outgoingLinks = useMemo(
    () =>
      (page.links ?? []).map((raw) => {
        const hit = resolveWikiTarget(allPages, page.path, raw, 'wikilink')
        return { raw, path: hit, title: hit ? allPages.find((p) => p.path === hit)?.title : undefined }
      }),
    [page.links, page.path, allPages],
  )

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border-subtle pb-3">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <nav aria-label={tr('路径')} className="flex min-w-0 flex-wrap items-center gap-1 text-caption">
            <span className="font-medium text-content-secondary">{vault.name}</span>
            {breadcrumbs.map((seg, idx) => {
              const prefix = breadcrumbs.slice(0, idx + 1).join('/')
              return (
                <span key={prefix} className="inline-flex min-w-0 items-center gap-1">
                  <ChevronRight className={`${ICO} shrink-0 text-content-tertiary`} aria-hidden="true" />
                  {idx === breadcrumbs.length - 1 ? (
                    <code className="truncate font-code font-medium text-content">{seg}</code>
                  ) : (
                    <button
                      type="button" onClick={() => props.onFilterPrefix(prefix)}
                      className="inline-flex items-center truncate rounded-chip px-1 py-0.5 [@media(pointer:coarse)]:min-h-[var(--control-touch)] [@media(pointer:coarse)]:min-w-[var(--control-touch)] text-content-secondary hover:bg-hover hover:text-content cursor-pointer"
                    >
                      {seg}
                    </button>
                  )}
                </span>
              )
            })}
          </nav>
          <IdChip id={page.commit} label={page.commit.slice(0, 9)} />
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <Button size="sm" onClick={() => void copyText(page.cite, tr('已复制页面引用'))}>
            <Link2 className={ICO} aria-hidden="true" />{tr('复制引用')}
          </Button>
          <Button size="sm" onClick={() => props.onOpenHistory(page)}>
            <History className={ICO} aria-hidden="true" />{tr('历史 Diff')}
          </Button>
          {!readOnly && (
            <Button size="sm" variant="primary" onClick={() => props.onEdit(page)}>
              <Pencil className={ICO} aria-hidden="true" />{tr('编辑')}
            </Button>
          )}
        </div>
      </div>

      {page.status === 'deprecated' && (
        <Callout tone="warning">
          <span className="inline-flex items-center gap-1.5">
            <AlertTriangle className="h-4 w-4 shrink-0" aria-hidden="true" />{tr('此页已废弃')}
          </span>
          {supersededBy && (
            <Button
              size="sm"
              onClick={() => {
                const hit = resolveWikiTarget(allPages, page.path, supersededBy, 'wikilink')
                if (hit) props.onSelectPath(hit)
                else toast(tr('未找到页面「{0}」', supersededBy))
              }}
            >
              {supersededBy}
            </Button>
          )}
        </Callout>
      )}

      {hasMeta && (
        <div className="flex flex-wrap items-center gap-1.5">
          {page.loading === 'resident' && (
            <Tooltip content={tr('常驻注入 Agent 上下文')}>
              <span className="inline-flex"><Lozenge tone="info"><Sparkles className="h-3 w-3" aria-hidden="true" />{tr('常驻注入')}</Lozenge></span>
            </Tooltip>
          )}
          {page.stale && (
            <Lozenge tone="warning">
              <Clock className="h-3 w-3" aria-hidden="true" />
              {reviewDate ? `${tr('复核过期')} · ${reviewDate}` : tr('复核过期')}
            </Lozenge>
          )}
          {!page.stale && reviewDate && <Lozenge tone="neutral" className="tabular"><Clock className="h-3 w-3" aria-hidden="true" />{reviewDate}</Lozenge>}
          {owner && <Lozenge tone="neutral">{`${tr('负责人')}: ${owner}`}</Lozenge>}
          {scope && <Lozenge tone="neutral">{`${tr('范围')}: ${scope}`}</Lozenge>}
        </div>
      )}

      {page.raw_frontmatter && (
        <Collapsible variant="inline" title={tr('原始 YAML')}><pre className={CODE_BLOCK_CLS}>{page.raw_frontmatter}</pre></Collapsible>
      )}

      {tocItems.length > 0 && (
        <div className={cn(!compact && '@[1100px]:hidden')}>
          <Collapsible variant="inline" title={tr('本页目录')} badge={<Lozenge tone="neutral" className="tabular">{tocItems.length}</Lozenge>}>
            <TocNav items={tocItems} activeId={activeHeadingId} onJump={props.onJumpHeading} />
          </Collapsible>
        </div>
      )}

      <div ref={articleBodyRef} className="min-w-0">
        <MarkdownContent
          text={page.body}
          onWikiLink={(t, k) => {
            const hit = resolveWikiTarget(allPages, page.path, t, k)
            if (hit) props.onSelectPath(hit)
            else toast(tr('未找到页面「{0}」', t))
          }}
        />
      </div>

      {outgoingLinks.length > 0 && (
        <div className="border-t border-border-subtle pt-3.5">
          <div className="mb-2 flex items-center gap-1.5 text-caption font-semibold text-content-secondary tabular">
            <Link2 className={ICO} aria-hidden="true" /><span>{`${tr('出链')} (${outgoingLinks.length})`}</span>
          </div>
          <div className="flex flex-wrap gap-1.5">
            {outgoingLinks.map((lnk) =>
              lnk.path ? (
                <Button key={lnk.raw} size="sm" onClick={() => props.onSelectPath(lnk.path!)}>
                  <FileText className={ICO} aria-hidden="true" />{lnk.title || lnk.raw}
                </Button>
              ) : (
                <Lozenge key={lnk.raw} tone="warning">
                  <AlertTriangle className="h-3 w-3" aria-hidden="true" />{`${tr('断链')}: [[${lnk.raw}]]`}
                </Lozenge>
              ),
            )}
          </div>
        </div>
      )}

      {page.backlinks.length > 0 && (
        <div className="border-t border-border-subtle pt-3.5">
          <div className="mb-2.5 flex items-center gap-1.5 text-caption font-semibold text-content-secondary tabular">
            <FileText className={ICO} aria-hidden="true" /><span>{`${tr('引用此页')} (${page.backlinks.length})`}</span>
          </div>
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
            {page.backlinks.map((b) => (
              <button key={b.path} type="button" onClick={() => props.onSelectPath(b.path)} className={BACKLINK_CLS}>
                <div className="flex items-center gap-1.5 text-ui font-medium text-content">
                  <FileText className={`${ICO} shrink-0 text-accent`} aria-hidden="true" />
                  <span className="truncate">{b.title}</span>
                </div>
                <code className="truncate font-code text-micro text-content-tertiary">{b.path}</code>
                {b.summary && <span className="line-clamp-2 text-caption text-content-secondary">{b.summary}</span>}
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  )
}

function WikiHistorySheet(props: {
  projectId: string; vault?: Vault; histSheet: HistorySheetState | null; activePage?: FullPage; activePath: string
  readOnly: boolean; onClose: () => void; onRestore: (target: FullPage, prev: FullPage) => void
  onReverted: () => Promise<void>; ask: (spec: ConfirmSpec) => void
}) {
  const { tr, fmtDate } = useLocale()
  const { projectId, vault, histSheet, activePage, activePath, readOnly } = props
  const [selectedCommit, setSelectedCommit] = useState<Revision | null>(null)
  const [compareMode, setCompareMode] = useState<DiffCompareMode>('parent')

  useEffect(() => {
    setCompareMode('parent')
    setSelectedCommit(histSheet?.page && histSheet.commits.length > 0 ? histSheet.commits[0]! : null)
  }, [histSheet])

  const diffPath = histSheet?.page?.path || activePath
  const revDiffQ = useQuery({
    queryKey: ['wiki-rev-diff', projectId, vault?.id ?? '', diffPath, selectedCommit?.commit ?? '', selectedCommit?.parent ?? '', compareMode],
    queryFn: async () => {
      const rev = selectedCommit!
      const fetchAt = (sha: string) =>
        api<FullPage>(`/api/wiki/page?${new URLSearchParams({ project: projectId, vault_id: vault!.id, cite: `wiki:${vault!.id}/${diffPath}@${sha}` })}`)
      const head = await fetchAt(rev.commit)
      if (compareMode === 'current') {
        const cur = histSheet?.page ?? activePage
        return { revPage: head, original: head.content, modified: cur?.content ?? head.content, originalLabel: rev.commit.slice(0, 9), modifiedLabel: tr('当前') }
      }
      let before = ''
      if (rev.parent) { try { before = (await fetchAt(rev.parent)).content } catch { before = '' } }
      return {
        revPage: head, original: before, modified: head.content,
        originalLabel: rev.parent ? rev.parent.slice(0, 9) : tr('旧版本'), modifiedLabel: rev.commit.slice(0, 9),
      }
    },
    enabled: Boolean(histSheet && selectedCommit && vault?.id && diffPath),
  })

  const restoreTarget = histSheet?.page ?? activePage
  return (
    <Sheet
      open={Boolean(histSheet)} onOpenChange={(open) => { if (!open) props.onClose() }}
      title={histSheet?.page ? tr('页面历史') : tr('提交历史')} description={histSheet?.page?.path || vault?.name}
      widthClass="sm:w-[min(940px,96vw)]"
    >
      {histSheet && (
        <div className="flex flex-col gap-3">
          {histSheet.dirty && <Callout tone="warning"><span>{tr('主机有未提交的修改。以下仅显示已提交的历史。')}</span></Callout>}
          <div className={cn('grid grid-cols-1 gap-4', selectedCommit && diffPath && 'lg:grid-cols-[310px_minmax(0,1fr)]')}>
            <div className="flex max-h-[68dvh] flex-col gap-2 overflow-y-auto pr-0.5">
              {histSheet.commits.length === 0 ? (
                <div className="py-6 text-center text-caption text-content-secondary">{tr('暂无数据')}</div>
              ) : (
                histSheet.commits.map((r) => {
                  const active = selectedCommit?.commit === r.commit
                  return (
                    <div
                      key={r.commit}
                      className={cn(
                        'flex flex-col gap-2 rounded-control border p-3 transition-[border-color,background-color] duration-[var(--duration-fast)] ease-ui',
                        active ? 'border-accent bg-selected/35' : 'border-border-subtle bg-card hover:border-border',
                      )}
                    >
                      <div className="flex items-start gap-2 min-w-0">
                        <GitCommitHorizontal className="mt-0.5 h-4 w-4 shrink-0 text-content-secondary" aria-hidden="true" />
                        <div className="min-w-0 flex-1">
                          <div className="break-all text-ui font-medium text-content">{r.title}</div>
                          <div className="mt-0.5 flex flex-wrap items-center gap-2 text-caption text-content-secondary tabular">
                            <span>{fmtDate(r.time)}</span>
                            <code className="font-code">{r.commit.slice(0, 9)}</code>
                          </div>
                        </div>
                      </div>
                      <div className="flex flex-wrap items-center justify-end gap-1.5">
                        {diffPath && <Button size="sm" active={active} onClick={() => setSelectedCommit(r)}>{tr('查看')}</Button>}
                        {!readOnly && vault && (
                          <Button
                            size="sm" variant="danger"
                            onClick={() =>
                              props.ask({
                                title: tr('确认回退提交'), desc: tr('将基于 {0} 创建一条反向回退提交？', r.commit.slice(0, 9)),
                                label: tr('回退此提交'), danger: true,
                                run: async () => {
                                  await api('/api/wiki/revert', { project: projectId, vault_id: vault.id, commit: r.commit })
                                  props.onClose(); toast({ title: tr('已回退提交'), tone: 'success' }); await props.onReverted()
                                },
                              })
                            }
                          >
                            {tr('回退此提交')}
                          </Button>
                        )}
                      </div>
                    </div>
                  )
                })
              )}
            </div>

            {selectedCommit && diffPath && (
              <div className="flex min-w-0 flex-col gap-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <SegmentedControl<DiffCompareMode>
                    size="sm" ariaLabel={tr('差异对比')} value={compareMode} onValueChange={setCompareMode}
                    options={[{ value: 'parent', label: tr('与父提交对比') }, { value: 'current', label: tr('与当前版本对比') }]}
                  />
                  {!readOnly && revDiffQ.data && restoreTarget && restoreTarget.blob !== revDiffQ.data.revPage.blob && (
                    <Button size="sm" variant="primary" onClick={() => props.onRestore(restoreTarget, revDiffQ.data!.revPage)}>
                      {tr('恢复为新提交')}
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
  )
}

export function WikiView({ project, compact }: { project: Project; compact?: boolean }) {
  const { tr } = useLocale()
  const state = useStateSnapshot()
  const qc = useQueryClient()
  const { ask, dialog: confirmDialog } = useConfirm()

  const [vaultId, setVaultId] = useState('')
  const [search, setSearch] = useState('')
  const [queryText, setQueryText] = useState('')
  const [inclDep, setInclDep] = useState(false)
  const [activePath, setActivePath] = useState('')
  const [mode, setMode] = useState<WikiMode>('read')
  const [editView, setEditView] = useState<EditViewMode>(() => (compact ? 'source' : 'split'))
  const [draft, setDraft] = useState<EditDraft | null>(null)
  const [saveBusy, setSaveBusy] = useState(false)
  const [syncBusy, setSyncBusy] = useState(false)
  const [saveErr, setSaveErr] = useState<string | null>(null)
  const [pickerOpen, setPickerOpen] = useState(false)
  const [histSheet, setHistSheet] = useState<HistorySheetState | null>(null)
  const [tocItems, setTocItems] = useState<TocItem[]>([])
  const [activeHeadingId, setActiveHeadingId] = useState('')
  const editorRef = useRef<MarkdownEditorHandle | null>(null)
  const articleBodyRef = useRef<HTMLDivElement | null>(null)

  const invalidateWiki = () =>
    Promise.all([qc.invalidateQueries({ queryKey: ['wiki-pages'] }), qc.invalidateQueries({ queryKey: ['wiki-page'] })])

  const vaultsQ = useQuery({
    queryKey: ['wiki-project-vaults', project.id],
    queryFn: () => api<{ vaults: Vault[] }>(`/api/wiki?${new URLSearchParams({ project: project.id })}`),
  })
  const vaults = vaultsQ.data?.vaults ?? []

  useEffect(() => {
    if (!vaults.some((v) => v.id === vaultId)) setVaultId(vaults[0]?.id ?? '')
  }, [project.id, vaults.length, vaultId, vaults])

  const vault = vaults.find((v) => v.id === vaultId)
  const parent = project.parent ? state.projects.find((p) => p.id === project.parent) : undefined
  const grant = vault?.grants?.[project.id] ?? { readPrefixes: vault?.readPrefixes, writePrefixes: vault?.writePrefixes, pinnedCommit: vault?.pinnedCommit }
  const pGrant = parent ? vault?.grants?.[parent.id] : undefined
  const readOnly = Boolean(
    grant?.pinnedCommit || pGrant?.pinnedCommit || vault?.pinnedCommit ||
    (Array.isArray(grant?.writePrefixes) && !grant.writePrefixes.length) ||
    (Array.isArray(pGrant?.writePrefixes) && !pGrant.writePrefixes.length),
  )

  const defaultPrefix = () => {
    const c = (grant?.writePrefixes?.[0] ?? vault?.writePrefixes?.[0])?.trim().replace(/^\/+|\/+$/g, '')
    return c ? `${c}/` : `projects/${project.id}/`
  }

  const fetchPages = (q: string) =>
    api<{ items?: PageSummary[]; pages?: PageSummary[]; total?: number }>(
      `/api/wiki/pages?${new URLSearchParams({ project: project.id, vault_id: vaultId, include_deprecated: String(inclDep), ...(q ? { query: q } : {}) })}`,
    )

  const allPagesQ = useQuery({ queryKey: ['wiki-pages', project.id, vaultId, '', inclDep], queryFn: () => fetchPages(''), enabled: Boolean(vaultId) })
  const searchPagesQ = useQuery({
    queryKey: ['wiki-pages', project.id, vaultId, queryText, inclDep],
    queryFn: () => fetchPages(queryText),
    enabled: Boolean(vaultId && queryText),
  })
  const activePagesQ = queryText ? searchPagesQ : allPagesQ
  const allPages = allPagesQ.data?.pages ?? allPagesQ.data?.items ?? []
  const pages = activePagesQ.data?.items ?? activePagesQ.data?.pages ?? []
  const totalPages = activePagesQ.data?.total ?? pages.length

  useEffect(() => {
    if (!pages.length) setActivePath('')
    else if (!pages.some((p) => p.path === activePath)) setActivePath(pages[0]!.path)
  }, [pages, vaultId, activePath])

  const pageQ = useQuery({
    queryKey: ['wiki-page', project.id, vaultId, activePath],
    queryFn: () => api<FullPage>(`/api/wiki/page?${new URLSearchParams({ project: project.id, vault_id: vaultId, cite: `wiki:${vaultId}/${activePath}` })}`),
    enabled: Boolean(vaultId && activePath),
  })

  const isDirty = Boolean(
    mode === 'edit' && draft && (draft.content !== draft.initialContent || (!draft.original && draft.path.trim() !== `${defaultPrefix()}untitled.md`)),
  )

  const guardUnsaved = (action: () => void) => {
    if (!isDirty) return action()
    ask({
      title: tr('未保存的修改'), desc: tr('未保存的编辑内容将被丢弃，确认离开？'), label: tr('放弃编辑'), danger: true,
      run: () => { setDraft(null); setSaveErr(null); action() },
    })
  }

  // Extract h1/h2/h3 headings for sticky On This Page TOC & Scrollspy
  useEffect(() => {
    if (mode !== 'read' || !pageQ.data) { setTocItems([]); setActiveHeadingId(''); return }
    const root = articleBodyRef.current
    if (!root) return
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
        const visible = entries.filter((e) => e.isIntersecting).sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top)
        if (visible[0]?.target?.id) setActiveHeadingId(visible[0].target.id)
      },
      { rootMargin: '-12% 0px -70% 0px', threshold: 0 },
    )
    for (const el of headings) observer.observe(el)
    return () => observer.disconnect()
  }, [mode, pageQ.data?.body, pageQ.data?.path, pageQ.data?.commit])

  useEffect(() => { if (readOnly && mode === 'edit') { setMode('read'); setDraft(null) } }, [readOnly, mode])

  const startEditing = (original?: FullPage, restore?: FullPage) => {
    if (readOnly) return
    const content = restore?.content ?? original?.content ?? '# \n'
    const path = original?.path ?? `${defaultPrefix()}untitled.md`
    const rationale = restore ? tr('恢复到 {0}', restore.commit.slice(0, 9)) : original ? `${tr('编辑页面')}: ${original.title}` : tr('新建页面')
    setSaveErr(null)
    setDraft({ original, path, content, initialContent: original?.content ?? content, rationale })
    setMode('edit')
  }

  const openHistory = async (page?: FullPage) => {
    if (!vaultId) return
    try {
      const r = await api<{ dirty?: boolean; commits: Revision[] }>(
        `/api/wiki/history?${new URLSearchParams({ project: project.id, vault_id: vaultId, ...(page ? { path: page.path } : {}) })}`,
      )
      setHistSheet({ page, dirty: Boolean(r.dirty), commits: r.commits ?? [] })
    } catch (e) { toast(e as Error) }
  }

  const syncVault = async () => {
    if (!vault) return
    if (!vault.remote) { await Promise.all([allPagesQ.refetch(), pageQ.refetch()]); return }
    setSyncBusy(true)
    try {
      const r = await api<{ status?: string }>('/api/wiki/sync', { vault_id: vault.id })
      toast({ title: r?.status === 'pushed' ? tr('已推送本地提交') : r?.status === 'pulled' ? tr('已更新本地版本') : tr('与远端一致'), tone: 'success' })
      await invalidateWiki()
    } catch (e) { toast(e as Error) } finally { setSyncBusy(false) }
  }

  const savePage = async () => {
    if (!draft || !vaultId || readOnly || saveBusy) return
    const cleanPath = draft.path.trim()
    if (!cleanPath) return
    setSaveBusy(true); setSaveErr(null)
    try {
      const next = await api<{ path: string; status?: string }>('/api/wiki/page', {
        project: project.id, vault_id: vaultId, path: cleanPath, content: draft.content,
        rationale: draft.rationale.trim() || tr('编辑页面'), base_blob: draft.original?.blob,
      })
      setDraft(null); setMode('read'); setActivePath(next.path); setSearch(''); setQueryText('')
      if (next.status === 'deprecated') setInclDep(true)
      await invalidateWiki()
    } catch (e) { setSaveErr((e as Error).message) } finally { setSaveBusy(false) }
  }

  const selectPagePath = (nextPath: string) =>
    guardUnsaved(() => {
      if (queryText && !pages.some((p) => p.path === nextPath)) { setSearch(''); setQueryText('') }
      setActivePath(nextPath); setMode('read'); setPickerOpen(false)
    })

  const handleModeChange = (next: WikiMode) => {
    if (next === mode) return
    if (next === 'edit') { if (!readOnly) { if (!draft) startEditing(pageQ.data); else setMode('edit') } return }
    guardUnsaved(() => { setDraft(null); setSaveErr(null); setMode(next) })
  }

  const scrollToHeading = (id: string) => {
    const target = document.getElementById(id)
    if (!target) return
    target.scrollIntoView({ behavior: prefersReducedMotion() ? 'auto' : 'smooth', block: 'start' })
    target.focus({ preventScroll: true })
    setActiveHeadingId(id)
  }

  const vaultOptions = useMemo<SelectOption[]>(
    () =>
      vaults.map((v) => {
        const g = v.grants?.[project.id]
        const isRo = Boolean(g?.pinnedCommit || v.pinnedCommit || (Array.isArray(g?.writePrefixes) && !g.writePrefixes.length))
        return { value: v.id, label: v.name, description: v.branch, badge: isRo ? <Lozenge tone="neutral">{tr('只读权限')}</Lozenge> : undefined }
      }),
    [vaults, project.id, tr],
  )

  const treeItems = useMemo<FolderTreeItem[]>(
    () =>
      pages.map((p) => ({
        id: p.path, path: p.path, label: (p.status === 'deprecated' ? tr('已废弃 · ') : '') + p.title,
        meta: p.summary, deprecated: p.status === 'deprecated',
        badge:
          p.loading === 'resident' || p.stale ? (
            <span className="inline-flex items-center gap-1">
              {p.loading === 'resident' && (
                <Tooltip content={tr('常驻注入 Agent 上下文')}>
                  <span className="inline-flex text-status-info-fg"><Sparkles className={ICO} aria-hidden="true" /></span>
                </Tooltip>
              )}
              {p.stale && (
                <Tooltip content={tr('复核过期')}>
                  <span className="inline-flex text-status-warning-fg"><Clock className={ICO} aria-hidden="true" /></span>
                </Tooltip>
              )}
            </span>
          ) : undefined,
      })),
    [pages, tr],
  )

  const activeSummary = pages.find((p) => p.path === activePath) ?? allPages.find((p) => p.path === activePath)
  const modeOptions = useMemo(
    () => [
      { value: 'read' as const, label: tr('阅读'), icon: <BookOpen className={ICO} /> },
      ...(!readOnly ? [{ value: 'edit' as const, label: tr('编辑'), icon: <Pencil className={ICO} /> }] : []),
      { value: 'graph' as const, label: tr('图谱'), icon: <Network className={ICO} /> },
    ],
    [readOnly, tr],
  )

  const renderTreeRail = (inSheet: boolean) => (
    <div className="flex flex-col gap-2.5">
      <search aria-label={tr('搜索知识库')} className="flex items-center gap-1.5">
        <div className="relative flex min-w-0 flex-1 items-center">
          <Search className={`pointer-events-none absolute left-2.5 ${ICO} text-content-tertiary`} aria-hidden="true" />
          <input
            type="search" value={search} aria-label={tr('搜索知识库')} placeholder={tr('搜索标题和正文')}
            onChange={(e) => { setSearch(e.target.value); if (!e.target.value) setQueryText('') }}
            onKeyDown={(e) => { if (e.key === 'Enter' && !isImeEvent(e)) setQueryText(search.trim()) }}
            className={cn(INPUT_CLS, 'w-full pl-8 pr-7 [@media(pointer:coarse)]:pr-11')}
          />
          {search && (
            <button type="button" aria-label={tr('清空')} onClick={() => { setSearch(''); setQueryText('') }} className={CLEAR_BTN_CLS}>
              <X className={ICO} aria-hidden="true" />
            </button>
          )}
        </div>
        <Button size="icon" aria-label={tr('搜索')} onClick={() => setQueryText(search.trim())}><Search className="h-4 w-4" aria-hidden="true" /></Button>
      </search>
      <div className="flex items-center justify-between gap-2 text-caption text-content-secondary tabular">
        <span>{activePagesQ.data ? (totalPages > pages.length ? tr('前 {0} / {1} 页', pages.length, totalPages) : tr('{0} 页', pages.length)) : '—'}</span>
        <Checkbox checked={inclDep} onCheckedChange={setInclDep} label={<span className="text-caption text-content-secondary">{tr('含废弃')}</span>} />
      </div>
      <div className={cn('overflow-y-auto overscroll-contain', inSheet ? 'max-h-[68dvh]' : 'max-h-[66dvh]')}>
        {activePagesQ.isLoading ? (
          <SkeletonCard rows={4} />
        ) : activePagesQ.error ? (
          <ErrorState message={(activePagesQ.error as Error).message} onRetry={() => void activePagesQ.refetch()} />
        ) : (
          <Suspense fallback={<SkeletonCard rows={4} />}>
            <FolderTree
              items={treeItems} activeId={activePath} onSelect={(item) => selectPagePath(item.path)}
              query={queryText ? '' : search} ariaLabel={tr('目录树')}
              emptyText={queryText ? tr('未找到匹配的页面。') : tr('当前目录下还没有页面。')}
            />
          </Suspense>
        )}
      </div>
    </div>
  )

  return (
    <div className={cn('@container mx-auto flex w-full max-w-[1280px] flex-col gap-4', compact ? 'px-2 py-3' : 'px-4 py-5 sm:px-6')}>
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <BookOpen className="h-5 w-5 shrink-0 text-accent" aria-hidden="true" />
          <h1 className="m-0 text-dialog font-semibold tracking-[var(--tracking-tight)] text-content">{tr('项目知识')}</h1>
          {vaults.length > 0 && (
            <div className="w-[min(220px,64vw)]">
              <Select
                size="sm" ariaLabel={tr('选择知识库')} value={vaultId} options={vaultOptions}
                onValueChange={(nextId) => guardUnsaved(() => { setVaultId(nextId); setActivePath(''); setDraft(null); setMode('read') })}
              />
            </div>
          )}
          {vault && <SegmentedControl<WikiMode> size="sm" ariaLabel={tr('项目知识')} value={mode} onValueChange={handleModeChange} options={modeOptions} />}
        </div>
        {vault && (
          <div className="flex flex-wrap items-center gap-1.5">
            <Button size="sm" disabled={syncBusy} onClick={() => void syncVault()}>
              <RefreshCw className={cn(ICO, syncBusy && 'animate-spin motion-reduce:animate-none')} aria-hidden="true" />
              {vault.remote ? tr('同步') : tr('刷新')}
            </Button>
            <Button size="sm" onClick={() => void openHistory()}>
              <History className={ICO} aria-hidden="true" />{tr('提交历史')}
            </Button>
            {!readOnly && (
              <Button size="sm" variant="primary" onClick={() => guardUnsaved(() => startEditing())}>
                <Plus className={ICO} aria-hidden="true" />{tr('新建页面')}
              </Button>
            )}
          </div>
        )}
      </div>

      {vault && (grant?.pinnedCommit || readOnly || grant?.readPrefixes?.length || grant?.writePrefixes?.length) && (
        <div className="flex flex-wrap items-center gap-1.5">
          {grant?.pinnedCommit ? (
            <Lozenge tone="warning">{tr('只读固定版本 · {0}', grant.pinnedCommit.slice(0, 9))}</Lozenge>
          ) : readOnly ? (
            <Lozenge tone="neutral">{tr('只读权限')}</Lozenge>
          ) : null}
          {grant?.readPrefixes?.length ? <Lozenge tone="info">{tr('可读前缀 · {0}', grant.readPrefixes.join(', '))}</Lozenge> : null}
          {grant?.writePrefixes?.length ? <Lozenge tone="success">{tr('可写前缀 · {0}', grant.writePrefixes.join(', '))}</Lozenge> : null}
        </div>
      )}

      {vaultsQ.isLoading ? (
        <SkeletonCard rows={4} />
      ) : vaultsQ.error ? (
        <ErrorState message={(vaultsQ.error as Error).message} onRetry={() => void vaultsQ.refetch()} />
      ) : !vault ? (
        <EmptyState
          icon={<BookOpen className="h-5 w-5" aria-hidden="true" />}
          title={tr('连接 Git 仓库，开始整理知识')}
          description={tr('从已有仓库读取 Markdown，或在主机建立本地知识库。原生 Agent 可通过 MCP 检索和维护项目资料。')}
          action={<Button variant="primary" size="sm" onClick={() => navigateSettings('wiki')}>{tr('知识库管理')}</Button>}
        />
      ) : (
        <>
          <div className={cn('flex items-center gap-2', !compact && '@[720px]:hidden')}>
            <button type="button" onClick={() => setPickerOpen(true)} className={PICKER_CLS}>
              <span className="flex min-w-0 items-center gap-2">
                <FolderTreeIcon className="h-4 w-4 shrink-0 text-content-secondary" aria-hidden="true" />
                <span className="truncate font-medium">{activeSummary?.title || activePath || tr('目录树')}</span>
              </span>
              <span className="flex shrink-0 items-center gap-1.5 text-caption text-content-secondary tabular">
                <span>{tr('{0} 页', pages.length)}</span>
                <ChevronDown className={ICO} aria-hidden="true" />
              </span>
            </button>
          </div>

          <div
            className={cn(
              'grid grid-cols-1 gap-4 items-start',
              !compact && '@[720px]:grid-cols-[256px_minmax(0,1fr)]',
              !compact && mode === 'read' && tocItems.length > 0 && '@[1100px]:grid-cols-[256px_minmax(0,1fr)_212px]',
            )}
          >
            {!compact && (
              <aside aria-label={tr('目录树')} className="hidden @[720px]:flex flex-col rounded-card border border-border bg-rail p-3 sticky top-4">
                {renderTreeRail(false)}
              </aside>
            )}

            <article className="min-w-0 rounded-card border border-border bg-card p-4 sm:p-5">
              {mode === 'graph' ? (
                <Suspense fallback={<LoadingState />}>
                  <WikiGraph
                    pages={allPages} activePath={activePath} onSelectPage={selectPagePath}
                    resolveTarget={(cur, raw) => resolveWikiTarget(allPages, cur, raw, 'wikilink')}
                  />
                </Suspense>
              ) : mode === 'edit' && draft && !readOnly ? (
                <WikiEditorPane
                  draft={draft} compact={compact} isDirty={isDirty} editView={editView} saveBusy={saveBusy} saveErr={saveErr}
                  defaultPrefix={defaultPrefix()} allPages={allPages} editorRef={editorRef} onEditViewChange={setEditView}
                  onDraftChange={(fn) => setDraft((prev) => (prev ? fn(prev) : null))}
                  onSave={() => void savePage()}
                  onCancel={() => guardUnsaved(() => { setDraft(null); setSaveErr(null); setMode('read') })}
                />
              ) : !activePath ? (
                <EmptyState
                  icon={<FileText className="h-5 w-5" aria-hidden="true" />}
                  title={queryText ? tr('未找到匹配的页面。') : tr('当前目录下还没有页面。')}
                  action={!queryText && !readOnly ? <Button size="sm" variant="primary" onClick={() => startEditing()}><Plus className={ICO} aria-hidden="true" />{tr('新建页面')}</Button> : undefined}
                />
              ) : pageQ.isLoading ? (
                <LoadingState label={tr('正在读取页面…')} />
              ) : pageQ.error ? (
                <ErrorState message={(pageQ.error as Error).message} onRetry={() => void pageQ.refetch()} />
              ) : pageQ.data ? (
                <WikiReadPane
                  vault={vault} page={pageQ.data} allPages={allPages} readOnly={readOnly} compact={compact}
                  tocItems={tocItems} activeHeadingId={activeHeadingId} articleBodyRef={articleBodyRef}
                  onFilterPrefix={setSearch} onSelectPath={selectPagePath}
                  onOpenHistory={(p) => void openHistory(p)} onEdit={(p) => startEditing(p)} onJumpHeading={scrollToHeading}
                />
              ) : null}
            </article>

            {!compact && mode === 'read' && tocItems.length > 0 && (
              <aside aria-label={tr('本页目录')} className={TOC_RAIL_CLS}>
                <div className="flex items-center gap-1.5 text-caption font-semibold text-content">
                  <ListTree className={`${ICO} text-content-secondary`} aria-hidden="true" /><span>{tr('本页目录')}</span>
                </div>
                <TocNav items={tocItems} activeId={activeHeadingId} onJump={scrollToHeading} />
                {pageQ.data && (
                  <div className="mt-1 flex flex-col gap-1.5 border-t border-border-subtle pt-2.5 text-caption text-content-secondary tabular">
                    <span>{`${tr('引用此页')}: ${pageQ.data.backlinks.length}`}</span>
                    <IdChip id={pageQ.data.commit} label={pageQ.data.commit.slice(0, 9)} />
                  </div>
                )}
              </aside>
            )}
          </div>
        </>
      )}

      <Sheet
        open={pickerOpen} onOpenChange={setPickerOpen} title={vault?.name || tr('目录树')}
        description={vault ? `${vault.branch} · ${tr('{0} 页', pages.length)}` : undefined}
        widthClass="sm:w-[min(360px,92vw)]"
      >
        {renderTreeRail(true)}
      </Sheet>

      <WikiHistorySheet
        projectId={project.id} vault={vault} histSheet={histSheet} activePage={pageQ.data} activePath={activePath}
        readOnly={readOnly} onClose={() => setHistSheet(null)}
        onRestore={(target, prev) => { setHistSheet(null); startEditing(target, prev) }}
        onReverted={async () => { await invalidateWiki() }} ask={ask}
      />

      {confirmDialog}
    </div>
  )
}
