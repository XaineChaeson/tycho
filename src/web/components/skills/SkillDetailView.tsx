import { useQuery } from '@tanstack/react-query'
import {
  ArrowLeft, CheckCircle2, Diff, File, FileCode2, FileText, FolderGit2,
  PanelLeftClose, PanelLeftOpen, RotateCcw, Search, Terminal, UploadCloud, X,
} from 'lucide-react'
import { Suspense, lazy, useEffect, useMemo, useState } from 'react'
import type { Machine } from '../../../contracts/api.ts'
import { api } from '../../lib/api.ts'
import { useLocale } from '../../lib/i18n-react.ts'
import { MarkdownContent } from '../chat/MarkdownContent.tsx'
import { Callout, SimpleTable } from '../settings/shared.tsx'
import type { FolderTreeItem } from '../ui/FolderTree.tsx'
import type { DiffFile } from '../ui/GitDiffViewer.tsx'
import {
  Button, EmptyState, ErrorState, INPUT_CLS, IdChip, LoadingState, Lozenge,
  SegmentedControl, StatusDot, Switch, Tabs, Tooltip, cn,
} from '../ui/index.ts'
import {
  ICO, basenameOf, fmtText, formatBytes, getCellSyncState, getSkillDriftSummary,
  isMarkdownPath, nodeHarnessProjection,
  type CatalogEntry, type MachineDrift, type SkillDetailResponse,
  type SkillDiffResponse, type SkillFileResponse,
} from './skills-types.ts'

const CodeViewer = lazy(() => import('../ui/CodeViewer.tsx'))
const FolderTree = lazy(() => import('../ui/FolderTree.tsx'))
const GitDiffViewer = lazy(() => import('../ui/GitDiffViewer.tsx'))

export type SkillDetailTab = 'files' | 'diff' | 'machines'

export type SkillDetailViewProps = {
  entry: CatalogEntry
  initialTab?: SkillDetailTab
  nodes: ReadonlyArray<Machine>
  driftMap: Map<string, MachineDrift>
  busyKey: string | null
  onBack: () => void
  onToggleGrant: (entry: CatalogEntry, nodeId: string, enable: boolean) => Promise<void>
  onSyncMachines: (ids: string[]) => Promise<void>
  onAdopt: (entry: CatalogEntry, alsoSync: boolean) => Promise<void>
  onRollbackGrant: (entry: CatalogEntry) => void
  onRollbackNodeMirror: (entry: CatalogEntry, node: Machine) => void
}

const CODE_EXT_RE = /\.(?:ts|tsx|js|jsx|mjs|cjs|py|sh|bash|zsh|ps1|json|ya?ml|toml|rs|go|css|html|sql|xml)$/i
const PINNED_SKILL_FILES = ['SKILL.md'] as const
const CLEAR_BTN_CLS =
  'absolute right-1 inline-flex min-h-[24px] min-w-[24px] items-center justify-center rounded-chip text-content-tertiary ' +
  'hover:bg-hover hover:text-content cursor-pointer [@media(pointer:coarse)]:min-h-[var(--control-touch)] [@media(pointer:coarse)]:min-w-[var(--control-touch)]'

function iconForFile(path: string, executable?: boolean) {
  if (executable) return <Terminal className={ICO} aria-hidden="true" />
  if (isMarkdownPath(path)) return <FileText className={ICO} aria-hidden="true" />
  if (CODE_EXT_RE.test(path)) return <FileCode2 className={ICO} aria-hidden="true" />
  return <File className={ICO} aria-hidden="true" />
}

function SkillDiffPanel({
  entry, busyKey, onAdopt, onRollbackGrant,
}: {
  entry: CatalogEntry; busyKey: string | null
  onAdopt: (entry: CatalogEntry, alsoSync: boolean) => Promise<void>
  onRollbackGrant: (entry: CatalogEntry) => void
}) {
  const { tr, lang } = useLocale()
  const fmtNum = useMemo(() => new Intl.NumberFormat(lang), [lang])
  const diffQ = useQuery({
    queryKey: ['skill-diff', entry.source.id, entry.skill.slug, entry.grant?.revision ?? '', entry.grant?.pendingRevision ?? ''],
    queryFn: () => api<SkillDiffResponse>(`/api/skills/diff?${new URLSearchParams({ source: entry.source.id, skill: entry.skill.slug })}`),
    enabled: entry.pending,
  })
  const diffFiles = useMemo<DiffFile[]>(
    () => (diffQ.data?.files ?? []).map((f) => ({ path: f.path, original: f.before, modified: f.after, status: f.status, binary: f.binary })),
    [diffQ.data],
  )
  const pDiff = entry.grant?.pendingDiff

  if (!entry.pending) {
    return (
      <div className="rounded-card border border-border bg-card p-4">
        <EmptyState
          icon={<CheckCircle2 className="h-5 w-5" aria-hidden="true" />}
          title={tr('当前无待审核的上游变更。')}
          action={entry.grant?.previousRevision ? (
            <Button size="sm" onClick={() => onRollbackGrant(entry)}>
              <RotateCcw className={ICO} aria-hidden="true" />{tr('回滚主机授权版本')}
            </Button>
          ) : undefined}
        />
      </div>
    )
  }

  return (
    <div className="flex flex-col gap-3.5 rounded-card border border-border bg-card p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          {entry.grant && <IdChip id={entry.grant.revision} label={entry.grant.revision.slice(0, 12)} />}
          {entry.grant?.pendingRevision && (
            <>
              <span className="text-content-secondary" aria-hidden="true">→</span>
              <IdChip id={entry.grant.pendingRevision} label={entry.grant.pendingRevision.slice(0, 12)} />
            </>
          )}
        </div>
        {pDiff && (
          <div className="flex flex-wrap items-center gap-2 text-caption tabular">
            {pDiff.added.length > 0 && <Lozenge tone="success">{`${tr('新增文件')} ${pDiff.added.length}`}</Lozenge>}
            {pDiff.modified.length > 0 && <Lozenge tone="info">{`${tr('修改文件')} ${pDiff.modified.length}`}</Lozenge>}
            {pDiff.removed.length > 0 && <Lozenge tone="danger">{`${tr('移除文件')} ${pDiff.removed.length}`}</Lozenge>}
            <span className="text-content-secondary">
              {tr('大小变化：{0} 字节', `${pDiff.bytesDelta > 0 ? '+' : ''}${fmtNum.format(pDiff.bytesDelta)}`)}
            </span>
          </div>
        )}
      </div>
      {entry.removedUpstream && <Callout tone="warning"><span>{tr('上游已移除此技能')}</span></Callout>}
      {diffQ.isLoading ? <LoadingState /> : diffQ.error ? (
        <ErrorState message={(diffQ.error as Error).message} onRetry={() => void diffQ.refetch()} />
      ) : diffFiles.length > 0 ? (
        <Suspense fallback={<LoadingState />}>
          <GitDiffViewer
            files={diffFiles} maxHeight="56dvh"
            originalLabel={diffQ.data?.baseCommit.slice(0, 9)} modifiedLabel={diffQ.data?.headCommit.slice(0, 9)}
          />
        </Suspense>
      ) : <p className="m-0 text-caption text-content-secondary">{tr('无详细文件差异记录。')}</p>}
      <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border-subtle pt-3">
        {entry.grant?.previousRevision && (
          <Button size="sm" onClick={() => onRollbackGrant(entry)}>
            <RotateCcw className={ICO} aria-hidden="true" />{tr('回滚主机授权版本')}
          </Button>
        )}
        {entry.grant?.pendingRevision && (
          <>
            <Button size="sm" disabled={busyKey !== null} onClick={() => void onAdopt(entry, false)}>{tr('仅采纳授权')}</Button>
            <Button size="sm" variant="primary" disabled={busyKey !== null} onClick={() => void onAdopt(entry, true)}>
              <UploadCloud className={ICO} aria-hidden="true" />{tr('采纳并同步在线机器')}
            </Button>
          </>
        )}
      </div>
    </div>
  )
}

function SkillMachinesPanel({
  entry, nodes, driftMap, busyKey, onToggleGrant, onSyncMachines, onRollbackNodeMirror,
}: {
  entry: CatalogEntry; nodes: ReadonlyArray<Machine>; driftMap: Map<string, MachineDrift>; busyKey: string | null
  onToggleGrant: (entry: CatalogEntry, nodeId: string, enable: boolean) => Promise<void>
  onSyncMachines: (ids: string[]) => Promise<void>
  onRollbackNodeMirror: (entry: CatalogEntry, node: Machine) => void
}) {
  const { tr, trLabel, fmtDate } = useLocale()
  const grantBusy = Boolean(busyKey && busyKey.startsWith(`grant:${entry.key}:`))
  return (
    <SimpleTable
      label={trLabel(undefined, '机器与目录详情')} empty={tr('尚无执行机器')}
      headers={[
        { label: tr('机器') }, { label: tr('可用 Harness 与投射目录') },
        { label: trLabel(undefined, '同步状态') }, { label: tr('授权') }, { label: tr('操作'), align: 'right' },
      ]}
      rows={nodes.map((node) => {
        const granted = entry.grantedMachines.includes(node.id)
        const proj = nodeHarnessProjection(node)
        const drift = driftMap.get(node.id)
        const cell = getCellSyncState(entry, node.id, driftMap)
        const canSync = node.online && busyKey === null && (granted || cell === 'remove')
        return {
          key: node.id,
          cells: [
            <div className="flex flex-col gap-0.5">
              <span className="font-medium text-content">{node.name}</span>
              <div className="flex flex-wrap items-center gap-1.5">
                <StatusDot tone={node.online ? 'online' : 'offline'} label={node.online ? tr('在线') : tr('离线')} />
                <span className="text-micro text-content-tertiary">{node.platform}</span>
              </div>
            </div>,
            <div className="flex flex-col gap-1">
              <div className="flex flex-wrap items-center gap-1">
                {proj.harnesses.length === 0
                  ? <span className="text-caption text-content-tertiary">—</span>
                  : proj.harnesses.map((h) => <Lozenge key={h} tone="neutral">{h}</Lozenge>)}
              </div>
              <div className="flex flex-wrap items-center gap-1 font-code text-micro">
                {proj.dirs.map((d) => <code key={d} className="rounded-chip bg-subtle px-1 py-0.5 text-content-secondary">{d}</code>)}
              </div>
            </div>,
            <div className="flex flex-col gap-0.5">
              {cell === 'synced' ? <Lozenge tone="success">{trLabel(undefined, '已同步')}</Lozenge>
                : cell === 'remove' ? <Lozenge tone="warning">{trLabel(undefined, '待移除')}</Lozenge>
                  : cell === 'add' || cell === 'update' ? (
                    <Lozenge tone="warning">{cell === 'update' ? trLabel(undefined, '待更新版本') : trLabel(undefined, '待同步')}</Lozenge>
                  ) : <Lozenge tone="neutral">{tr('未授权')}</Lozenge>}
              <span className="text-micro text-content-tertiary tabular">
                {drift?.syncedAt ? fmtDate(drift.syncedAt) : trLabel(undefined, '尚未同步')}
              </span>
            </div>,
            <Switch
              checked={granted} disabled={entry.removedUpstream || grantBusy}
              ariaLabel={`${tr('授权')} ${node.name}`}
              onCheckedChange={(next) => void onToggleGrant(entry, node.id, next)}
            />,
            <div className="flex flex-wrap items-center justify-end gap-1.5">
              {!node.online ? (
                <Tooltip content={trLabel(undefined, '机器当前离线，上线后可同步')}>
                  <span className="inline-flex">
                    <Button size="sm" disabled><UploadCloud className={ICO} aria-hidden="true" />{tr('同步')}</Button>
                  </span>
                </Tooltip>
              ) : (
                <Button size="sm" disabled={!canSync} onClick={() => void onSyncMachines([node.id])}>
                  <UploadCloud className={ICO} aria-hidden="true" />{tr('同步')}
                </Button>
              )}
              <Button size="sm" disabled={!granted || !node.online || busyKey !== null} onClick={() => onRollbackNodeMirror(entry, node)}>
                <RotateCcw className={ICO} aria-hidden="true" />{tr('回滚镜像')}
              </Button>
            </div>,
          ],
        }
      })}
    />
  )
}

export function SkillDetailView({
  entry, initialTab = 'files', nodes, driftMap, busyKey, onBack,
  onToggleGrant, onSyncMachines, onAdopt, onRollbackGrant, onRollbackNodeMirror,
}: SkillDetailViewProps) {
  const { tr, trLabel, lang } = useLocale()
  const fmtNum = useMemo(() => new Intl.NumberFormat(lang), [lang])
  const [tab, setTab] = useState<SkillDetailTab>(initialTab)
  const [selectedPath, setSelectedPath] = useState('SKILL.md')
  const [fileQuery, setFileQuery] = useState('')
  const [mdMode, setMdMode] = useState<'preview' | 'source'>('preview')
  const [treeOpen, setTreeOpen] = useState(true)
  const [mobileTreeOpen, setMobileTreeOpen] = useState(false)

  useEffect(() => {
    setSelectedPath('SKILL.md'); setFileQuery(''); setMdMode('preview'); setTab(initialTab)
  }, [entry.key, initialTab])

  const detailQ = useQuery({
    queryKey: ['skill-detail', entry.source.id, entry.skill.slug, entry.grant?.revision ?? entry.skill.revision],
    queryFn: () => api<SkillDetailResponse>(`/api/skills/detail?${new URLSearchParams({ source: entry.source.id, skill: entry.skill.slug })}`),
    enabled: !entry.removedUpstream,
  })
  const activeCommit = detailQ.data?.commit || entry.source.commit
  const isRootSkillMd = selectedPath === 'SKILL.md'
  const fileQ = useQuery({
    queryKey: ['skill-file', entry.source.id, entry.skill.slug, selectedPath, activeCommit],
    queryFn: () => {
      const qs = new URLSearchParams({ source: entry.source.id, skill: entry.skill.slug, path: selectedPath })
      if (activeCommit) qs.set('ref', activeCommit)
      return api<SkillFileResponse>(`/api/skills/file?${qs}`)
    },
    enabled: tab === 'files' && !entry.removedUpstream && !isRootSkillMd && Boolean(selectedPath),
  })

  const driftSummary = useMemo(() => getSkillDriftSummary(entry, nodes, driftMap), [entry, nodes, driftMap])
  const treeItems = useMemo<FolderTreeItem[]>(() => (
    (detailQ.data?.files ?? []).map((f) => ({
      id: f.path, path: f.path, label: basenameOf(f.path), icon: iconForFile(f.path, f.executable),
      meta: `${f.path} · ${formatBytes(f.size)}`,
      badge: (
        <span className="inline-flex items-center gap-1 text-micro text-content-tertiary tabular">
          {f.executable && <Lozenge tone="info">+x</Lozenge>}
          <span>{formatBytes(f.size)}</span>
        </span>
      ),
    }))
  ), [detailQ.data?.files])
  const activeFileMeta = useMemo(() => detailQ.data?.files.find((f) => f.path === selectedPath), [detailQ.data?.files, selectedPath])
  const extraFrontmatter = useMemo(
    () => Object.entries(detailQ.data?.frontmatter ?? {}).filter(([k, v]) => k !== 'name' && k !== 'description' && v != null && v !== ''),
    [detailQ.data?.frontmatter],
  )

  const syncTargets = driftSummary.onlineDriftedNodes.length > 0 ? driftSummary.onlineDriftedNodes : entry.onlineGranted
  const grantBusy = Boolean(busyKey && busyKey.startsWith(`grant:${entry.key}:`))
  const isSelectedMd = isMarkdownPath(selectedPath)
  const showingCodeViewer = Boolean(
    (isRootSkillMd && mdMode === 'source') ||
    (!isRootSkillMd && !fileQ.isLoading && !fileQ.error && !fileQ.data?.binary && Boolean(fileQ.data?.content) && (!isSelectedMd || mdMode === 'source')),
  )
  const treeToggleControls = (
    <>
      <Button
        size="sm" variant="ghost" className="hidden lg:inline-flex"
        aria-label={treeOpen ? trLabel(undefined, '收起文件树') : trLabel(undefined, '展开文件树')}
        onClick={() => setTreeOpen((v) => !v)}
      >
        {treeOpen ? <PanelLeftClose className={ICO} aria-hidden="true" /> : <PanelLeftOpen className={ICO} aria-hidden="true" />}
      </Button>
      <Button size="sm" variant="secondary" className="lg:hidden" onClick={() => setMobileTreeOpen((v) => !v)}>
        <PanelLeftOpen className={ICO} aria-hidden="true" />{trLabel(undefined, '文件树')}
      </Button>
    </>
  )
  const mdModeToggle = isSelectedMd ? (
    <SegmentedControl<'preview' | 'source'>
      size="sm" ariaLabel={trLabel(undefined, '预览模式')} value={mdMode} onValueChange={setMdMode}
      options={[{ value: 'preview', label: trLabel(undefined, '渲染') }, { value: 'source', label: trLabel(undefined, '源码') }]}
    />
  ) : null

  const statusBadge = entry.removedUpstream ? <Lozenge tone="danger">{tr('上游已移除此技能')}</Lozenge>
    : entry.pending ? <Lozenge tone="warning">{tr('待审核更新')}</Lozenge>
      : driftSummary.driftedNodes.length > 0 ? (
        <Lozenge tone="warning" className="tabular">{fmtText(trLabel(undefined, '{0} 台待同步'), driftSummary.driftedNodes.length)}</Lozenge>
      ) : entry.grantedMachines.length > 0 ? <Lozenge tone="success">{trLabel(undefined, '已同步')}</Lozenge>
        : <Lozenge tone="neutral">{tr('未授权')}</Lozenge>

  const tabItems = [
    {
      value: 'files', label: trLabel(undefined, '文件与说明'),
      badge: <Lozenge tone="neutral" className="tabular">{detailQ.data?.files.length ?? entry.skill.files}</Lozenge>,
    },
    ...(entry.pending || entry.grant?.previousRevision ? [{
      value: 'diff', label: trLabel(undefined, '上游差异'),
      badge: entry.pending ? <Lozenge tone="warning">!</Lozenge> : undefined,
    }] : []),
    {
      value: 'machines', label: trLabel(undefined, '机器与目录详情'),
      badge: <Lozenge tone="neutral" className="tabular">{`${entry.grantedMachines.length}/${nodes.length}`}</Lozenge>,
    },
  ]

  const treeSidebar = (
    <div className="flex min-h-0 flex-col border-b border-border-subtle bg-rail/40 lg:border-b-0 lg:border-r">
      <div className="flex items-center justify-between gap-2 border-b border-border-subtle px-3 py-2">
        <span className="text-caption font-semibold text-content">{trLabel(undefined, '文件树')}</span>
        <span className="text-micro text-content-tertiary tabular">{tr('{0} 项', detailQ.data?.files.length ?? entry.skill.files)}</span>
      </div>
      <div className="border-b border-border-subtle p-2">
        <div className="relative flex items-center">
          <Search className="pointer-events-none absolute left-2.5 h-3.5 w-3.5 text-content-tertiary" aria-hidden="true" />
          <input
            type="search" value={fileQuery} onChange={(e) => setFileQuery(e.target.value)}
            aria-label={trLabel(undefined, '筛选文件…')} placeholder={trLabel(undefined, '筛选文件…')}
            className={cn(INPUT_CLS, 'w-full min-w-0 pl-8 pr-7 text-caption')}
          />
          {fileQuery && (
            <button type="button" aria-label={tr('清空')} onClick={() => setFileQuery('')} className={CLEAR_BTN_CLS}>
              <X className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          )}
        </div>
      </div>
      <div className="max-h-[38dvh] overflow-y-auto p-1.5 lg:max-h-[68dvh]">
        <Suspense fallback={<LoadingState />}>
          <FolderTree
            items={treeItems} activeId={selectedPath} query={fileQuery} pinnedPaths={PINNED_SKILL_FILES}
            ariaLabel={trLabel(undefined, '技能包文件树')}
            onSelect={(item) => { setSelectedPath(item.path); setMdMode('preview'); setMobileTreeOpen(false) }}
          />
        </Suspense>
      </div>
    </div>
  )

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Button size="sm" variant="ghost" onClick={onBack}>
          <ArrowLeft className={ICO} aria-hidden="true" />{trLabel(undefined, '返回技能列表')}
        </Button>
        <div className="flex flex-wrap items-center gap-2 text-caption text-content-secondary">
          <span className="inline-flex items-center gap-1 rounded-lozenge border border-border-subtle bg-subtle px-2 py-0.5">
            <FolderGit2 className="h-3 w-3 shrink-0" aria-hidden="true" /><span>{entry.source.name}</span>
          </span>
          <code className="font-code text-caption text-content-secondary">{entry.skill.slug}</code>
          {activeCommit && <IdChip id={activeCommit} label={activeCommit.slice(0, 10)} />}
        </div>
      </div>

      <section className="flex flex-col gap-3.5 rounded-card border border-border bg-card p-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="m-0 text-page font-semibold tracking-[var(--tracking-tight)] text-content">{entry.skill.name}</h1>
              {statusBadge}
            </div>
            {entry.skill.description && <p className="mt-1 mb-0 text-ui text-content-secondary">{entry.skill.description}</p>}
            <div className="mt-1.5 flex flex-wrap items-center gap-2 text-caption text-content-tertiary tabular">
              <span>{tr('{0} 个文件 · {1} 字节', entry.skill.files, fmtNum.format(entry.skill.bytes))}</span>
              {entry.grant && (
                <span>· {trLabel(undefined, '已授权版本')} <code className="font-code">{entry.grant.revision.slice(0, 8)}</code></span>
              )}
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {entry.pending && (
              <Button size="sm" variant="primary" onClick={() => setTab('diff')}>
                <Diff className={ICO} aria-hidden="true" />{tr('审查差异')}
              </Button>
            )}
            <Button
              size="sm" variant={driftSummary.onlineDriftedNodes.length > 0 ? 'primary' : 'secondary'}
              disabled={syncTargets.length === 0 || busyKey !== null} onClick={() => void onSyncMachines(syncTargets)}
            >
              <UploadCloud className={ICO} aria-hidden="true" />
              {driftSummary.onlineDriftedNodes.length > 0
                ? fmtText(trLabel(undefined, '同步待更新机器 ({0})'), driftSummary.onlineDriftedNodes.length)
                : trLabel(undefined, '同步已授权机器')}
            </Button>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 border-t border-border-subtle pt-3">
          <span className="text-caption font-medium text-content-secondary">{tr('授权机器')}</span>
          {nodes.length === 0 ? (
            <span className="text-caption text-content-tertiary">{tr('尚无执行机器')}</span>
          ) : nodes.map((node) => {
            const granted = entry.grantedMachines.includes(node.id)
            const cell = getCellSyncState(entry, node.id, driftMap)
            const drifted = cell === 'add' || cell === 'update' || cell === 'remove'
            return (
              <div
                key={node.id}
                className={cn(
                  'inline-flex items-center gap-2 rounded-control border px-2.5 py-1 text-caption',
                  drifted ? 'border-status-warning-stroke bg-status-warning-bg/40'
                    : granted ? 'border-accent-stroke bg-selected/40' : 'border-border-subtle bg-rail/60',
                )}
              >
                <StatusDot tone={node.online ? 'online' : 'offline'} label={<span className="font-medium text-content">{node.name}</span>} />
                {drifted && <Lozenge tone="warning">{cell === 'remove' ? trLabel(undefined, '待移除') : trLabel(undefined, '待同步')}</Lozenge>}
                <Switch
                  checked={granted} disabled={entry.removedUpstream || grantBusy}
                  ariaLabel={`${tr('授权')} ${node.name}`}
                  onCheckedChange={(next) => void onToggleGrant(entry, node.id, next)}
                />
              </div>
            )
          })}
        </div>
      </section>

      <Tabs value={tab} onValueChange={(next) => setTab(next as SkillDetailTab)} items={tabItems} />

      {tab === 'files' && (
        entry.removedUpstream ? (
          <Callout tone="warning">
            <span>{tr('上游已移除此技能')}</span>
            {entry.grant?.previousRevision && (
              <Button size="sm" onClick={() => onRollbackGrant(entry)}>
                <RotateCcw className={ICO} aria-hidden="true" />{tr('回滚主机授权版本')}
              </Button>
            )}
          </Callout>
        ) : detailQ.isLoading ? <LoadingState /> : detailQ.error ? (
          <ErrorState message={(detailQ.error as Error).message} onRetry={() => void detailQ.refetch()} />
        ) : detailQ.data ? (
          <div className={cn('overflow-hidden rounded-card border border-border bg-card', treeOpen ? 'lg:grid lg:grid-cols-[264px_minmax(0,1fr)]' : 'block')}>
            {treeOpen && <div className="hidden lg:block">{treeSidebar}</div>}
            {mobileTreeOpen && <div className="lg:hidden">{treeSidebar}</div>}
            <div className="flex min-w-0 flex-col bg-canvas">
              {!showingCodeViewer && (
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border-subtle bg-rail/60 px-3.5 py-2">
                  <div className="flex min-w-0 flex-1 items-center gap-2">
                    {treeToggleControls}
                    <code className="min-w-0 truncate font-code text-caption font-medium text-content">{selectedPath}</code>
                    {activeFileMeta && <span className="shrink-0 text-micro text-content-tertiary tabular">{formatBytes(activeFileMeta.size)}</span>}
                    {(activeFileMeta?.executable || fileQ.data?.executable) && <Lozenge tone="info">+x</Lozenge>}
                    {((isRootSkillMd && detailQ.data.truncated) || fileQ.data?.truncated) && <Lozenge tone="warning">{trLabel(undefined, '已截断')}</Lozenge>}
                  </div>
                  {mdModeToggle}
                </div>
              )}

              <div className="min-h-[420px] min-w-0 flex-1">
                {isRootSkillMd ? (
                  mdMode === 'source' ? (
                    <Suspense fallback={<LoadingState />}>
                      <CodeViewer
                        value={detailQ.data.content} filename="SKILL.md" sizeBytes={activeFileMeta?.size}
                        truncated={detailQ.data.truncated} minHeight="420px"
                        leading={treeToggleControls} extraActions={mdModeToggle}
                        className="rounded-none border-0"
                      />
                    </Suspense>
                  ) : (
                    <div className="flex flex-col gap-4 p-5">
                      {extraFrontmatter.length > 0 && (
                        <div className="flex flex-wrap items-center gap-1.5 border-b border-border-subtle pb-3">
                          {extraFrontmatter.map(([k, v]) => (
                            <Lozenge key={k} tone="neutral">{`${k}: ${Array.isArray(v) ? v.join(', ') : String(v)}`}</Lozenge>
                          ))}
                        </div>
                      )}
                      <MarkdownContent text={detailQ.data.body || detailQ.data.content} />
                    </div>
                  )
                ) : fileQ.isLoading ? <LoadingState /> : fileQ.error ? (
                  <div className="p-4"><ErrorState message={(fileQ.error as Error).message} onRetry={() => void fileQ.refetch()} /></div>
                ) : fileQ.data?.binary ? (
                  <div className="p-6">
                    <EmptyState
                      icon={<File className="h-5 w-5" aria-hidden="true" />}
                      title={trLabel(undefined, '二进制文件不支持文本预览')}
                      description={`${fileQ.data.path} · ${formatBytes(fileQ.data.size)}`}
                    />
                  </div>
                ) : !fileQ.data?.content ? (
                  <div className="p-6">
                    <EmptyState icon={<FileText className="h-5 w-5" aria-hidden="true" />} title={trLabel(undefined, '此文件为空')} description={selectedPath} />
                  </div>
                ) : isSelectedMd && mdMode === 'preview' ? (
                  <div className="p-5"><MarkdownContent text={fileQ.data.content} /></div>
                ) : (
                  <Suspense fallback={<LoadingState />}>
                    <CodeViewer
                      value={fileQ.data.content} filename={fileQ.data.path} executable={fileQ.data.executable}
                      sizeBytes={fileQ.data.size} truncated={fileQ.data.truncated} minHeight="420px"
                      leading={treeToggleControls} extraActions={mdModeToggle}
                      className="rounded-none border-0"
                    />
                  </Suspense>
                )}
              </div>
            </div>
          </div>
        ) : null
      )}

      {tab === 'diff' && <SkillDiffPanel entry={entry} busyKey={busyKey} onAdopt={onAdopt} onRollbackGrant={onRollbackGrant} />}
      {tab === 'machines' && (
        <SkillMachinesPanel
          entry={entry} nodes={nodes} driftMap={driftMap} busyKey={busyKey}
          onToggleGrant={onToggleGrant} onSyncMachines={onSyncMachines} onRollbackNodeMirror={onRollbackNodeMirror}
        />
      )}
    </div>
  )
}
