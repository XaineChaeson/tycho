import { useQuery, useQueryClient } from '@tanstack/react-query'
import { BookOpen, FileText, GitCommitHorizontal, History, Link2, Pencil, Plus, RefreshCw, Search } from 'lucide-react'
import { useEffect, useState } from 'react'
import type { Project } from '../../../contracts/api.ts'
import { api, isImeEvent } from '../../lib/api.ts'
import { useLocale } from '../../lib/i18n-react.ts'
import { navigateSettings } from '../../lib/router.ts'
import { useStateSnapshot } from '../../lib/store.ts'
import { MarkdownContent } from '../chat/MarkdownContent.tsx'
import { Button, Dialog, EmptyState, ErrorState, IdChip, LoadingState, Lozenge, cn, toast } from '../ui/index.ts'
import { CODE_BLOCK_CLS, Callout, Field, INPUT_CLS, SELECT_CLS, TEXTAREA_CLS, useConfirm } from '../settings/shared.tsx'

type VaultGrant = { readPrefixes?: string[]; writePrefixes?: string[]; pinnedCommit?: string }
type Vault = { id: string; name: string; projects: string[]; branch: string; remote?: string; readPrefixes?: string[]; writePrefixes?: string[]; pinnedCommit?: string; grants?: Record<string, VaultGrant> }
type PageSummary = { page_id: string; path: string; title: string; summary?: string; status?: string }
type FullPage = PageSummary & { content: string; body: string; blob: string; commit: string; cite: string; raw_frontmatter?: string; backlinks: PageSummary[] }
type Revision = { time: string; commit: string; title: string }

function normalizePath(basePath: string, rel: string) {
  const clean = rel.split(/[?#]/)[0]!.trim().replace(/\\/g, '/')
  if (!clean) return ''
  const parts = clean.startsWith('/') ? [] : basePath.split('/').slice(0, -1)
  for (const seg of clean.split('/')) { if (!seg || seg === '.') continue; if (seg === '..') parts.pop(); else parts.push(seg) }
  return parts.join('/')
}
function resolveWikiTarget(pages: PageSummary[], cur: string, raw: string, kind: 'link' | 'wikilink') {
  const target = (kind === 'wikilink' ? raw.split('|')[0]! : raw).split('#')[0]!.split('?')[0]!.trim()
  if (!target) return null
  const lo = target.toLowerCase(), md = lo.endsWith('.md') ? target : `${target}.md`, mdLo = md.toLowerCase()
  if (kind === 'link') {
    const norm = normalizePath(cur, target), nl = norm.toLowerCase(), nmd = nl.endsWith('.md') ? nl : `${nl}.md`
    const hit = pages.find((p) => p.path.toLowerCase() === nl || p.path.toLowerCase() === nmd)
    if (hit) return hit.path
    if (norm.endsWith('.md')) return norm
  }
  return pages.find((p) => p.path.toLowerCase() === lo || p.path.toLowerCase() === mdLo || p.page_id.toLowerCase() === lo)?.path
    ?? pages.find((p) => p.path.toLowerCase() === normalizePath(cur, md).toLowerCase())?.path
    ?? pages.find((p) => { const b = p.path.split('/').pop()?.toLowerCase() ?? ''; return b === lo || b === mdLo || p.title.toLowerCase() === lo })?.path ?? null
}

export function WikiView({ project, compact }: { project: Project; compact?: boolean }) {
  const { tr, fmtDate } = useLocale()
  const state = useStateSnapshot()
  const qc = useQueryClient()
  const { ask, dialog: confirmDialog } = useConfirm()
  const [vaultId, setVaultId] = useState(''), [search, setSearch] = useState(''), [queryText, setQueryText] = useState(''), [inclDep, setInclDep] = useState(false), [activePath, setActivePath] = useState('')
  const [editModal, setEditModal] = useState<{ original?: FullPage; path: string; content: string; rationale: string; title: string } | null>(null), [busy, setBusy] = useState(false), [err, setErr] = useState<string | null>(null)
  const [histModal, setHistModal] = useState<{ page?: FullPage; dirty: boolean; commits: Revision[] } | null>(null), [previewRev, setPreviewRev] = useState<{ page: FullPage; prev: FullPage; commit: string } | null>(null)

  const vaultsQ = useQuery({ queryKey: ['wiki-project-vaults', project.id], queryFn: () => api<{ vaults: Vault[] }>(`/api/wiki?${new URLSearchParams({ project: project.id })}`) })
  const vaults = vaultsQ.data?.vaults ?? []
  useEffect(() => { if (!vaults.some((v) => v.id === vaultId)) setVaultId(vaults[0]?.id ?? '') }, [project.id, vaults.length])
  const vault = vaults.find((v) => v.id === vaultId), parent = project.parent ? state.projects.find((p) => p.id === project.parent) : undefined
  const grant = vault?.grants?.[project.id] ?? { readPrefixes: vault?.readPrefixes, writePrefixes: vault?.writePrefixes, pinnedCommit: vault?.pinnedCommit }, pGrant = parent ? vault?.grants?.[parent.id] : undefined
  const readOnly = Boolean(grant?.pinnedCommit || pGrant?.pinnedCommit || vault?.pinnedCommit || (Array.isArray(grant?.writePrefixes) && !grant.writePrefixes.length) || (Array.isArray(pGrant?.writePrefixes) && !pGrant.writePrefixes.length))
  const defaultPrefix = () => { const c = (grant?.writePrefixes?.[0] ?? vault?.writePrefixes?.[0])?.trim().replace(/^\/+|\/+$/g, ''); return c ? `${c}/` : `projects/${project.id}/` }

  const pagesQ = useQuery({ queryKey: ['wiki-pages', project.id, vaultId, queryText, inclDep], queryFn: () => api<{ items?: PageSummary[]; pages?: PageSummary[]; total: number }>(`/api/wiki/pages?${new URLSearchParams({ project: project.id, vault_id: vaultId, query: queryText, include_deprecated: String(inclDep) })}`), enabled: Boolean(vaultId) })
  const pages = pagesQ.data?.items ?? pagesQ.data?.pages ?? []
  useEffect(() => { if (!pages.length) setActivePath(''); else if (!pages.some((p) => p.path === activePath)) setActivePath(pages[0]!.path) }, [pages, vaultId])
  const pageQ = useQuery({ queryKey: ['wiki-page', project.id, vaultId, activePath], queryFn: () => api<FullPage>(`/api/wiki/page?${new URLSearchParams({ project: project.id, vault_id: vaultId, cite: `wiki:${vaultId}/${activePath}` })}`), enabled: Boolean(vaultId && activePath) })

  const openEditor = (original?: FullPage, restore?: FullPage) => { setErr(null); setEditModal({ original, path: original?.path ?? defaultPrefix(), content: restore?.content ?? original?.content ?? '# ', rationale: restore ? tr('恢复到 {0}', restore.commit.slice(0, 9)) : '', title: restore ? tr('恢复历史版本') : original ? tr('编辑页面') : tr('新建 Markdown 页面') }) }
  const openHistory = async (page?: FullPage) => { if (!vaultId) return; try { const r = await api<{ dirty?: boolean; commits: Revision[] }>(`/api/wiki/history?${new URLSearchParams({ project: project.id, vault_id: vaultId, ...(page ? { path: page.path } : {}) })}`); setHistModal({ page, dirty: Boolean(r.dirty), commits: r.commits ?? [] }) } catch (e) { toast(e as Error) } }
  const savePage = async () => {
    if (!editModal || !vaultId) return; setBusy(true); setErr(null)
    try { const next = await api<{ path: string; status?: string }>('/api/wiki/page', { project: project.id, vault_id: vaultId, path: editModal.path.trim(), content: editModal.content, rationale: editModal.rationale.trim(), base_blob: editModal.original?.blob }); setEditModal(null); setActivePath(next.path); setSearch(''); setQueryText(''); if (next.status === 'deprecated') setInclDep(true); await Promise.all([qc.invalidateQueries({ queryKey: ['wiki-pages'] }), qc.invalidateQueries({ queryKey: ['wiki-page'] })]) }
    catch (e) { setErr((e as Error).message) } finally { setBusy(false) }
  }

  return (
    <div className={cn('@container mx-auto flex w-full max-w-[1200px] flex-col gap-4', compact ? 'px-3 py-4' : 'px-4 py-6 sm:px-6')}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2"><BookOpen className="h-5 w-5 text-accent" aria-hidden="true" /><h1 className="m-0 text-dialog font-semibold text-content">{tr('项目知识')}</h1>{vaults.length > 0 && <select aria-label={tr('选择知识库')} value={vaultId} onChange={(e) => { setVaultId(e.target.value); setActivePath('') }} className={cn(SELECT_CLS, 'max-w-[220px] sm:w-auto')}>{vaults.map((v) => <option key={v.id} value={v.id}>{v.name}</option>)}</select>}</div>
        {vault && <div className="flex flex-wrap items-center gap-1.5"><Button size="sm" onClick={() => void pagesQ.refetch()}><RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />{tr('刷新')}</Button><Button size="sm" onClick={() => void openHistory()}><History className="h-3.5 w-3.5" aria-hidden="true" />{tr('提交历史')}</Button>{!readOnly && <Button size="sm" variant="primary" onClick={() => openEditor()}><Plus className="h-3.5 w-3.5" aria-hidden="true" />{tr('新建页面')}</Button>}</div>}
      </div>
      {vault && <div className="flex flex-wrap items-center gap-1.5">{grant?.pinnedCommit ? <Lozenge tone="warning">{tr('只读固定版本 · {0}', grant.pinnedCommit.slice(0, 9))}</Lozenge> : readOnly ? <Lozenge tone="neutral">{tr('只读权限')}</Lozenge> : null}{grant?.readPrefixes?.length ? <Lozenge tone="info">{tr('可读前缀 · {0}', grant.readPrefixes.join(', '))}</Lozenge> : null}{grant?.writePrefixes?.length ? <Lozenge tone="success">{tr('可写前缀 · {0}', grant.writePrefixes.join(', '))}</Lozenge> : null}</div>}
      {vaultsQ.isLoading ? <LoadingState /> : vaultsQ.error ? <ErrorState message={(vaultsQ.error as Error).message} onRetry={() => void vaultsQ.refetch()} /> : !vault ? (
        <EmptyState title={tr('连接 Git 仓库，开始整理知识')} description={tr('从已有仓库读取 Markdown，或在主机建立本地知识库。原生 Agent 可通过 MCP 检索和维护项目资料。')} action={<Button variant="primary" size="sm" onClick={() => navigateSettings('wiki')}>{tr('知识库管理')}</Button>} />
      ) : (
        <div className="grid grid-cols-1 gap-4 @[680px]:grid-cols-[240px_minmax(0,1fr)]">
          <aside className="flex flex-col gap-2 rounded-card border border-border bg-rail p-3">
            <div className="flex items-center gap-1.5"><input value={search} onChange={(e) => { setSearch(e.target.value); if (!e.target.value) setQueryText('') }} onKeyDown={(e) => { if (e.key === 'Enter' && !isImeEvent(e)) setQueryText(search.trim()) }} aria-label={tr('搜索知识库')} placeholder={tr('搜索标题和正文')} className={cn(INPUT_CLS, 'w-full min-w-0 flex-1')} /><Button size="icon" aria-label={tr('搜索')} onClick={() => setQueryText(search.trim())}><Search className="h-4 w-4" aria-hidden="true" /></Button></div>
            <div className="flex items-center justify-between text-caption text-content-secondary tabular"><span>{pagesQ.data ? (pagesQ.data.total > pages.length ? tr('前 {0} / {1} 页', pages.length, pagesQ.data.total) : tr('{0} 页', pages.length)) : '—'}</span><label className="inline-flex items-center gap-1.5 cursor-pointer"><input type="checkbox" checked={inclDep} onChange={(e) => setInclDep(e.target.checked)} /><span>{tr('含废弃')}</span></label></div>
            <div className="flex max-h-[60dvh] flex-col gap-0.5 overflow-y-auto">{pagesQ.isLoading ? <LoadingState /> : pagesQ.error ? <ErrorState message={(pagesQ.error as Error).message} onRetry={() => void pagesQ.refetch()} /> : pages.map((p) => <button key={p.path} type="button" aria-pressed={activePath === p.path} onClick={() => setActivePath(p.path)} className={cn('flex shrink-0 min-h-[var(--control-md)] [@media(pointer:coarse)]:min-h-[var(--control-touch)] flex-col justify-center rounded-control px-2.5 py-2 text-left cursor-pointer transition-[background-color] duration-[var(--duration-fast)] ease-ui', activePath === p.path ? 'bg-selected text-accent' : 'text-content hover:bg-hover')}><span className="truncate text-ui font-medium">{(p.status === 'deprecated' ? tr('已废弃 · ') : '') + p.title}</span><span className="truncate text-caption text-content-secondary">{p.summary || p.path}</span></button>)}</div>
          </aside>
          <article className="min-w-0 rounded-card border border-border bg-card p-5">
            {!activePath ? <EmptyState title={queryText ? tr('未找到匹配的页面。') : tr('当前目录下还没有页面。')} action={!queryText && !readOnly ? <Button size="sm" variant="primary" onClick={() => openEditor()}><Plus className="h-3.5 w-3.5" aria-hidden="true" />{tr('新建页面')}</Button> : undefined} /> : pageQ.isLoading ? <LoadingState label={tr('正在读取页面…')} /> : pageQ.error ? <ErrorState message={(pageQ.error as Error).message} onRetry={() => void pageQ.refetch()} /> : pageQ.data && (
              <div className="flex flex-col gap-4">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border-subtle pb-3">
                  <div className="flex flex-wrap items-center gap-2"><code className="font-code text-caption text-content">{pageQ.data.path}</code><IdChip id={pageQ.data.commit} label={pageQ.data.commit.slice(0, 9)} /></div>
                  <div className="flex flex-wrap items-center gap-1.5"><Button size="sm" onClick={() => void navigator.clipboard.writeText(pageQ.data!.cite).then(() => toast(tr('已复制页面引用')), (e) => toast(e as Error))}><Link2 className="h-3.5 w-3.5" aria-hidden="true" />{tr('复制引用')}</Button><Button size="sm" onClick={() => void openHistory(pageQ.data!)}><History className="h-3.5 w-3.5" aria-hidden="true" />{tr('历史')}</Button>{!readOnly && <Button size="sm" variant="primary" onClick={() => openEditor(pageQ.data!)}><Pencil className="h-3.5 w-3.5" aria-hidden="true" />{tr('编辑')}</Button>}</div>
                </div>
                {pageQ.data.status === 'deprecated' && <Callout tone="warning"><span>{tr('此页已废弃')}</span></Callout>}
                {pageQ.data.raw_frontmatter && <details><summary className="cursor-pointer text-caption font-medium text-content-secondary">{tr('页面属性')}</summary><pre className={CODE_BLOCK_CLS + ' mt-2'}>{pageQ.data.raw_frontmatter}</pre></details>}
                <MarkdownContent text={pageQ.data.body} onWikiLink={(t, k) => { const hit = resolveWikiTarget(pages, pageQ.data!.path, t, k); if (hit) { if (queryText && !pages.some((p) => p.path === hit)) { setSearch(''); setQueryText('') } setActivePath(hit) } else toast(tr('未找到页面「{0}」', t)) }} />
                {pageQ.data.backlinks.length > 0 && <div className="border-t border-border-subtle pt-3"><div className="mb-2 text-caption font-semibold text-content-secondary">{tr('引用此页')}</div><div className="flex flex-wrap gap-1.5">{pageQ.data.backlinks.map((b) => <Button key={b.path} size="sm" onClick={() => setActivePath(b.path)}><FileText className="h-3.5 w-3.5" aria-hidden="true" />{b.title}</Button>)}</div></div>}
              </div>
            )}
          </article>
        </div>
      )}
      <Dialog open={Boolean(editModal)} onOpenChange={(o) => { if (!o) setEditModal(null) }} title={editModal?.title ?? ''} size="xl" error={err} footer={<><Button disabled={busy} onClick={() => setEditModal(null)}>{tr('取消')}</Button><Button variant="primary" disabled={busy || !editModal?.path.trim() || !editModal?.rationale.trim()} onClick={() => void savePage()}>{tr('提交到本地 Git')}</Button></>}>
        {editModal && <div className="flex flex-col gap-3"><Field label={tr('相对路径')}><input disabled={Boolean(editModal.original)} value={editModal.path} onChange={(e) => setEditModal((p) => p ? { ...p, path: e.target.value } : null)} className={INPUT_CLS} /></Field><Field label={tr('Markdown 正文和 YAML 文件头')}><textarea rows={14} spellCheck={false} value={editModal.content} onChange={(e) => setEditModal((p) => p ? { ...p, content: e.target.value } : null)} className={TEXTAREA_CLS + ' font-code text-caption'} /></Field><Field label={tr('提交说明')} hint={tr('提交只写入主机上的知识库。连接了远端时，可点「同步」推送。')}><input value={editModal.rationale} onChange={(e) => setEditModal((p) => p ? { ...p, rationale: e.target.value } : null)} placeholder={tr('说明本次改动')} className={INPUT_CLS} /></Field></div>}
      </Dialog>
      <Dialog open={Boolean(histModal)} onOpenChange={(o) => { if (!o) setHistModal(null) }} title={histModal?.page ? tr('页面历史') : tr('提交历史')} size="lg" footer={<Button onClick={() => setHistModal(null)}>{tr('关闭')}</Button>}>
        {histModal && <div className="flex flex-col gap-2">{histModal.dirty && <Callout tone="warning"><span>{tr('主机有未提交的修改。以下仅显示已提交的历史。')}</span></Callout>}{histModal.commits.map((r) => <div key={r.commit} className="flex flex-wrap items-center justify-between gap-2 rounded-control border border-border-subtle px-3 py-2"><div className="flex items-center gap-2 min-w-0"><GitCommitHorizontal className="h-4 w-4 shrink-0 text-content-secondary" aria-hidden="true" /><div className="min-w-0"><div className="truncate font-medium text-content">{r.title}</div><div className="flex items-center gap-2 text-caption text-content-secondary tabular"><span>{fmtDate(r.time)}</span><code className="font-code">{r.commit.slice(0, 9)}</code></div></div></div><div className="flex items-center gap-1.5">{histModal.page && <Button size="sm" onClick={async () => { try { const prev = await api<FullPage>(`/api/wiki/page?${new URLSearchParams({ project: project.id, vault_id: vaultId, cite: `wiki:${vaultId}/${histModal.page!.path}@${r.commit}` })}`); setPreviewRev({ page: histModal.page!, prev, commit: r.commit }) } catch (e) { toast(e as Error) } }}>{tr('查看')}</Button>}{!readOnly && <Button size="sm" variant="danger" onClick={() => ask({ title: tr('确认回退提交'), desc: tr('将基于 {0} 创建一条反向回退提交？', r.commit.slice(0, 9)), label: tr('回退此提交'), danger: true, run: async () => { await api('/api/wiki/revert', { project: project.id, vault_id: vaultId, commit: r.commit }); setHistModal(null); toast({ title: tr('已回退提交'), tone: 'success' }); await Promise.all([qc.invalidateQueries({ queryKey: ['wiki-pages'] }), qc.invalidateQueries({ queryKey: ['wiki-page'] })]) } })}>{tr('回退此提交')}</Button>}</div></div>)}</div>}
      </Dialog>
      <Dialog open={Boolean(previewRev)} onOpenChange={(o) => { if (!o) setPreviewRev(null) }} title={previewRev ? tr('版本 {0}', previewRev.commit.slice(0, 9)) : ''} size="xl" footer={previewRev && (<><Button onClick={() => setPreviewRev(null)}>{tr('关闭')}</Button>{!readOnly && previewRev.page.blob !== previewRev.prev.blob && <Button variant="primary" onClick={() => { const { page, prev } = previewRev; setPreviewRev(null); setHistModal(null); openEditor(page, prev) }}>{tr('恢复为新提交')}</Button>}</>)}>
        {previewRev && <pre className={CODE_BLOCK_CLS + ' max-h-[60dvh]'}>{previewRev.prev.content}</pre>}
      </Dialog>
      {confirmDialog}
    </div>
  )
}
