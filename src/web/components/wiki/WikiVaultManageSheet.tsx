import { useQuery } from '@tanstack/react-query'
import {
  Activity, AlertTriangle, BookMarked, CheckCircle2, CloudSync, CornerDownRight,
  FolderGit2, GitCommitHorizontal, Plus, RefreshCw, RotateCcw, Save,
  SlidersHorizontal, Trash2, Upload,
} from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import type { Project } from '../../../contracts/api.ts'
import { api } from '../../lib/api.ts'
import { useLocale } from '../../lib/i18n-react.ts'
import { ProjectBadge } from '../shell/SidebarProjectItems.tsx'
import { Callout, Field, useConfirm } from '../settings/shared.tsx'
import {
  Button, Checkbox, Collapsible, Dialog, EmptyState, INPUT_CLS, Lozenge,
  SegmentedControl, Select, Sheet, Switch, cn, toast, type SelectOption,
} from '../ui/index.ts'
import { AccessScopeSummary, WikiFolderScopePicker } from './WikiFolderScopePicker.tsx'
import {
  buildFolderLabels, ensureWriteReadable, extractVaultFolders, formatWikiProjectLabel,
  humanizeFolderPath, matchExistingVaultFolder, normalizeLintIssues, resolveEffectiveAccess,
  uniqueFolderPrefixes, wt,
  type LintIssueRow, type PageSummary, type Revision, type Vault, type VaultFolderEntry,
} from './wiki-helpers.ts'

const ICO = 'h-3.5 w-3.5'
const CUSTOM_SHA_VAL = '__tycho_custom_sha__'
const sameList = (a: ReadonlyArray<string>, b: ReadonlyArray<string>) =>
  a.length === b.length && a.every((x, i) => x === b[i])

export type WikiVaultManageSheetProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  vaults: Vault[]
  activeVaultId: string
  projects: Project[]
  suggestedFolders: string[]
  pages?: PageSummary[]
  folderLabels?: Readonly<Record<string, string>>
  onSelectVault: (vaultId: string) => void
  onSelectPage?: (vaultId: string, path: string) => void
  onRefresh: () => Promise<void>
}

function AccessScopeEditor(props: {
  vault: Vault; project: Project
  initialReadPrefixes?: string[]; initialWritePrefixes?: string[]; initialPinnedCommit?: string
  forceDirty?: boolean; folders: ReadonlyArray<VaultFolderEntry>
  folderLabels: Readonly<Record<string, string>>; busy: boolean
  onBusyChange: (busy: boolean) => void; onCancel?: () => void; onSaved: () => Promise<void>
}) {
  const {
    vault, project, initialReadPrefixes, initialWritePrefixes, initialPinnedCommit,
    forceDirty, folders, folderLabels, busy, onBusyChange, onCancel, onSaved,
  } = props
  const { tr, trLabel, lang, fmtDate } = useLocale()
  const t = (zh: string, en: string, ...vals: Array<string | number>) => wt(trLabel, lang, zh, en, ...vals)

  const initReadAll = initialReadPrefixes == null
  const initReadList = useMemo(() => (initReadAll ? [] : uniqueFolderPrefixes(initialReadPrefixes ?? [])), [initReadAll, initialReadPrefixes])
  const initWriteList = useMemo(() => uniqueFolderPrefixes(initialWritePrefixes ?? []), [initialWritePrefixes])
  const initPinned = (initialPinnedCommit ?? '').trim()

  const [readMode, setReadMode] = useState<'all' | 'scoped'>(initReadAll ? 'all' : 'scoped')
  const [readFolders, setReadFolders] = useState<string[]>(initReadList)
  const [writeFolders, setWriteFolders] = useState<string[]>(initWriteList)
  const [pinned, setPinned] = useState(initPinned)
  const [advOpen, setAdvOpen] = useState(false)
  const [customShaMode, setCustomShaMode] = useState(false)

  useEffect(() => {
    setReadMode(initReadAll ? 'all' : 'scoped')
    setReadFolders(initReadList); setWriteFolders(initWriteList)
    setPinned(initPinned); setCustomShaMode(false)
  }, [vault.id, project.id, initReadAll, initReadList, initWriteList, initPinned])

  const historyQ = useQuery({
    queryKey: ['wiki-vault-history', vault.id],
    queryFn: () => api<{ commits?: Revision[] }>(`/api/wiki/history?${new URLSearchParams({ vault_id: vault.id })}`).catch(() => ({ commits: [] as Revision[] })),
    enabled: advOpen || Boolean(pinned),
    staleTime: 30_000,
  })
  const recentCommits = historyQ.data?.commits ?? []

  const commitOptions = useMemo<SelectOption[]>(() => {
    const opts: SelectOption[] = [{ value: '', label: t('跟随最新分支 (HEAD)', 'Track latest branch (HEAD)') }]
    const seen = new Set<string>()
    for (const rev of recentCommits.slice(0, 20)) {
      seen.add(rev.commit)
      opts.push({ value: rev.commit, label: rev.title || rev.commit.slice(0, 9), description: `${rev.commit.slice(0, 9)} · ${fmtDate(rev.time)}` })
    }
    if (pinned && !customShaMode && !seen.has(pinned)) {
      opts.push({ value: pinned, label: t('当前固定提交 @{0}', 'Pinned commit @{0}', pinned.slice(0, 9)), description: pinned, mono: true })
    }
    opts.push({ value: CUSTOM_SHA_VAL, label: t('输入其他提交 SHA…', 'Enter custom commit SHA…') })
    return opts
  }, [recentCommits, pinned, customShaMode, lang, trLabel, fmtDate])

  const dirty = Boolean(forceDirty) || (
    (readMode === 'all') !== initReadAll ||
    (readMode === 'scoped' && !sameList(readFolders, initReadList)) ||
    !sameList(writeFolders, initWriteList) ||
    pinned.trim() !== initPinned
  )

  const handleWriteChange = (nextWrites: string[]) => {
    const clean = uniqueFolderPrefixes(nextWrites)
    setWriteFolders(clean)
    if (readMode === 'scoped' && clean.length > 0) setReadFolders((prev) => ensureWriteReadable(prev, clean))
  }

  const handleReadModeChange = (nextMode: 'all' | 'scoped') => {
    setReadMode(nextMode)
    if (nextMode === 'scoped' && writeFolders.length > 0) setReadFolders((prev) => ensureWriteReadable(prev, writeFolders))
  }

  const saveGrant = async () => {
    onBusyChange(true)
    try {
      const writes = uniqueFolderPrefixes(writeFolders)
      const reads = readMode === 'all' ? null : ensureWriteReadable(readFolders, writes)
      await api('/api/wiki/grants', {
        vault_id: vault.id, project: project.id,
        readPrefixes: readMode === 'all' ? null : reads, writePrefixes: writes, pinnedCommit: pinned.trim() || null,
      })
      toast({ title: tr('已更新知识库权限'), tone: 'success' })
      await onSaved()
    } catch (err) { toast(err as Error) } finally { onBusyChange(false) }
  }

  return (
    <div className="flex flex-col gap-2.5 border-t border-border-subtle pt-2.5">
      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
        <div className="flex flex-col gap-1">
          <span className="text-caption font-medium text-content-secondary">{t('负责目录（可读写）', 'Writable folders')}</span>
          <WikiFolderScopePicker
            value={writeFolders} onChange={handleWriteChange} folders={folders} folderLabels={folderLabels}
            ariaLabel={t('选择可读写目录', 'Select writable folders')} emptyHint={t('未选择（仅只读）', 'None (read-only)')} disabled={busy}
          />
        </div>
        <div className="flex flex-col gap-1">
          <span className="text-caption font-medium text-content-secondary">{tr('可读范围')}</span>
          <SegmentedControl<'all' | 'scoped'>
            size="sm" fullWidth ariaLabel={tr('可读范围')} value={readMode} onValueChange={handleReadModeChange} disabled={busy}
            options={[{ value: 'all', label: t('读取全库', 'Entire vault') }, { value: 'scoped', label: t('仅限指定目录', 'Specific folders') }]}
          />
        </div>
      </div>

      {readMode === 'scoped' && (
        <div className="flex flex-col gap-1">
          <span className="text-caption font-medium text-content-secondary">{t('允许读取的目录', 'Readable folders')}</span>
          <WikiFolderScopePicker
            value={readFolders}
            onChange={(nextR) => {
              const clean = uniqueFolderPrefixes(nextR)
              setReadFolders(writeFolders.length > 0 ? ensureWriteReadable(clean, writeFolders) : clean)
            }}
            folders={folders} folderLabels={folderLabels} ariaLabel={t('选择允许读取的目录', 'Select readable folders')}
            emptyHint={t('选择允许读取的目录（已自动包含可写目录）', 'Pick readable folders (writable folders auto-included)')} disabled={busy}
          />
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2">
        <Collapsible
          variant="inline" open={advOpen} onOpenChange={setAdvOpen} className="min-w-[200px] flex-1"
          title={t('高级选项（固定只读提交）', 'Advanced (pinned commit)')}
          badge={pinned.trim() ? <Lozenge tone="warning" className="tabular">{`@${pinned.trim().slice(0, 7)}`}</Lozenge> : undefined}
        >
          <div className="flex flex-col gap-2">
            <div className="flex flex-col gap-1">
              <span className="inline-flex items-center gap-1 text-caption font-medium text-content-secondary">
                <GitCommitHorizontal className={ICO} aria-hidden="true" />
                <span>{t('固定只读提交', 'Pinned read-only commit')}</span>
              </span>
              <Select
                size="sm" ariaLabel={t('固定只读提交', 'Pinned read-only commit')}
                value={customShaMode ? CUSTOM_SHA_VAL : pinned} options={commitOptions} disabled={busy}
                onValueChange={(nextVal) => {
                  if (nextVal === CUSTOM_SHA_VAL) setCustomShaMode(true)
                  else { setCustomShaMode(false); setPinned(nextVal) }
                }}
              />
            </div>
            {customShaMode && (
              <Field label={t('自定义提交 SHA', 'Custom commit SHA')}>
                <input
                  spellCheck={false} autoComplete="off" value={pinned} onChange={(e) => setPinned(e.target.value)}
                  placeholder={t('输入完整 40 位提交 SHA', 'Enter full 40-char commit SHA')}
                  className={cn(INPUT_CLS, 'font-code text-caption')}
                />
              </Field>
            )}
          </div>
        </Collapsible>

        <div className="flex shrink-0 items-center gap-1.5">
          {onCancel && <Button size="sm" variant="ghost" disabled={busy} onClick={onCancel}>{tr('取消')}</Button>}
          {dirty && (
            <Button size="sm" variant="primary" disabled={busy} onClick={() => void saveGrant()}>
              <Save className={ICO} aria-hidden="true" />
              <span>{t('保存授权', 'Save access')}</span>
            </Button>
          )}
        </div>
      </div>
    </div>
  )
}

function LeadMountRow(props: {
  vault: Vault; lead: Project; parent: Project; allProjects: ReadonlyArray<Project>
  folders: ReadonlyArray<VaultFolderEntry>; folderLabels: Readonly<Record<string, string>>; onRefresh: () => Promise<void>
}) {
  const { vault, lead, parent, allProjects, folders, folderLabels, onRefresh } = props
  const { tr, trLabel, lang } = useLocale()
  const t = (zh: string, en: string, ...vals: Array<string | number>) => wt(trLabel, lang, zh, en, ...vals)

  const access = useMemo(() => resolveEffectiveAccess(vault, lead, allProjects), [vault, lead, allProjects])
  const parentAccess = useMemo(() => resolveEffectiveAccess(vault, parent, allProjects), [vault, parent, allProjects])
  const [editingOverride, setEditingOverride] = useState(false)
  const [busy, setBusy] = useState(false)

  useEffect(() => { setEditingOverride(false) }, [vault.id, lead.id, access.mode])

  const resetToInherit = async () => {
    setBusy(true)
    try {
      await api('/api/wiki/grants', { vault_id: vault.id, project: lead.id, reset: true })
      toast({ title: t('已恢复继承主项目授权', 'Restored inherited access'), tone: 'success' })
      setEditingOverride(false)
      await onRefresh()
    } catch (err) { toast(err as Error) } finally { setBusy(false) }
  }

  const toggleStandalone = async (nextChecked: boolean) => {
    setBusy(true)
    try {
      if (nextChecked) {
        const guess = matchExistingVaultFolder(lead, folders)
        await api('/api/wiki/grants', {
          vault_id: vault.id, project: lead.id, readPrefixes: null, writePrefixes: guess ? [guess] : [], pinnedCommit: null,
        })
        toast({ title: t('已接入项目「{0}」', 'Connected project “{0}”', lead.name), tone: 'success' })
      } else {
        await api('/api/wiki/detach', { vault_id: vault.id, project: lead.id })
        toast({ title: t('已断开项目「{0}」', 'Disconnected project “{0}”', lead.name), tone: 'success' })
      }
      await onRefresh()
    } catch (err) { toast(err as Error) } finally { setBusy(false) }
  }

  const isInherited = access.mode === 'inherited'
  const isOverride = access.mode === 'override'
  const parentConnected = parentAccess.mode !== 'none'

  return (
    <div className="flex flex-col gap-2 rounded-control border border-border-subtle bg-rail/45 p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
          <CornerDownRight className={`${ICO} shrink-0 text-content-tertiary`} aria-hidden="true" />
          <span className="truncate text-ui font-medium text-content">{lead.name}</span>
          {isInherited && !editingOverride && <Lozenge tone="info">{t('继承主项目（{0}）', 'Inherits ({0})', parent.name)}</Lozenge>}
          {(isOverride || editingOverride) && <Lozenge tone="warning">{t('独立覆盖', 'Custom override')}</Lozenge>}
          {access.mode !== 'none' && (
            access.pinnedCommit ? <Lozenge tone="warning">{t('固定只读', 'Pinned read-only')}</Lozenge>
              : !access.writable ? <Lozenge tone="neutral">{tr('只读权限')}</Lozenge>
                : <Lozenge tone="success">{t('可读写', 'Read & write')}</Lozenge>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {parentConnected ? (
            isInherited && !editingOverride ? (
              <Button size="sm" disabled={busy} onClick={() => setEditingOverride(true)}>
                <SlidersHorizontal className={ICO} aria-hidden="true" />
                <span>{t('自定义覆盖', 'Custom override')}</span>
              </Button>
            ) : isOverride ? (
              <Button size="sm" disabled={busy} onClick={() => void resetToInherit()}>
                <RotateCcw className={ICO} aria-hidden="true" />
                <span>{t('恢复继承', 'Restore inheritance')}</span>
              </Button>
            ) : null
          ) : (
            <Switch
              checked={access.mode !== 'none'} disabled={busy} onCheckedChange={(v) => void toggleStandalone(v)}
              ariaLabel={t('接入项目 {0}', 'Connect {0}', lead.name)}
            />
          )}
        </div>
      </div>

      {isInherited && !editingOverride && <AccessScopeSummary access={access} folderLabels={folderLabels} />}

      {(isOverride || editingOverride || (!parentConnected && access.mode !== 'none')) && (
        <AccessScopeEditor
          vault={vault} project={lead} initialReadPrefixes={access.readPrefixes}
          initialWritePrefixes={access.writePrefixes} initialPinnedCommit={access.pinnedCommit}
          forceDirty={editingOverride && !isOverride} folders={folders} folderLabels={folderLabels}
          busy={busy} onBusyChange={setBusy}
          onCancel={editingOverride && !isOverride ? () => setEditingOverride(false) : undefined}
          onSaved={async () => { setEditingOverride(false); await onRefresh() }}
        />
      )}
    </div>
  )
}

function ParentProjectCard(props: {
  vault: Vault; project: Project; leads: Project[]; allProjects: ReadonlyArray<Project>
  folders: ReadonlyArray<VaultFolderEntry>; folderLabels: Readonly<Record<string, string>>; onRefresh: () => Promise<void>
}) {
  const { vault, project, leads, allProjects, folders, folderLabels, onRefresh } = props
  const { tr, trLabel, lang } = useLocale()
  const t = (zh: string, en: string, ...vals: Array<string | number>) => wt(trLabel, lang, zh, en, ...vals)

  const access = useMemo(() => resolveEffectiveAccess(vault, project, allProjects), [vault, project, allProjects])
  const connected = access.mode !== 'none'
  const [busy, setBusy] = useState(false)

  const toggleProject = async (nextChecked: boolean) => {
    setBusy(true)
    try {
      if (nextChecked) {
        const guess = matchExistingVaultFolder(project, folders)
        await api('/api/wiki/grants', {
          vault_id: vault.id, project: project.id, readPrefixes: null, writePrefixes: guess ? [guess] : [], pinnedCommit: null,
        })
        toast({ title: t('已接入项目「{0}」', 'Connected project “{0}”', project.name), tone: 'success' })
      } else {
        await api('/api/wiki/detach', { vault_id: vault.id, project: project.id })
        toast({ title: t('已断开项目「{0}」', 'Disconnected project “{0}”', project.name), tone: 'success' })
      }
      await onRefresh()
    } catch (err) { toast(err as Error) } finally { setBusy(false) }
  }

  return (
    <div className="flex flex-col gap-3 rounded-card border border-border-subtle bg-card p-3.5">
      <div className="flex items-center justify-between gap-3">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
          <ProjectBadge project={project} />
          <span className="truncate text-ui font-semibold text-content">{project.name}</span>
          {connected && (
            access.pinnedCommit ? <Lozenge tone="warning">{t('固定只读', 'Pinned read-only')}</Lozenge>
              : !access.writable ? <Lozenge tone="neutral">{tr('只读权限')}</Lozenge>
                : <Lozenge tone="success">{t('可读写', 'Read & write')}</Lozenge>
          )}
        </div>
        <Switch checked={connected} disabled={busy} onCheckedChange={(v) => void toggleProject(v)} ariaLabel={t('接入项目 {0}', 'Connect {0}', project.name)} />
      </div>

      {connected && (
        <AccessScopeEditor
          vault={vault} project={project} initialReadPrefixes={access.readPrefixes}
          initialWritePrefixes={access.writePrefixes} initialPinnedCommit={access.pinnedCommit}
          folders={folders} folderLabels={folderLabels} busy={busy} onBusyChange={setBusy} onSaved={onRefresh}
        />
      )}

      {leads.length > 0 && (
        <div className="ml-2.5 flex flex-col gap-2 border-l-2 border-border-subtle pl-3">
          {leads.map((lead) => (
            <LeadMountRow
              key={lead.id} vault={vault} lead={lead} parent={project} allProjects={allProjects}
              folders={folders} folderLabels={folderLabels} onRefresh={onRefresh}
            />
          ))}
        </div>
      )}
    </div>
  )
}

export function WikiVaultManageSheet(props: WikiVaultManageSheetProps) {
  const {
    open, onOpenChange, vaults, activeVaultId, projects, suggestedFolders,
    pages, folderLabels: propFolderLabels, onSelectVault, onSelectPage, onRefresh,
  } = props
  const { tr, trLabel, lang } = useLocale()
  const t = (zh: string, en: string, ...vals: Array<string | number>) => wt(trLabel, lang, zh, en, ...vals)
  const { ask, dialog: confirmDialog } = useConfirm()

  const activeProjects = useMemo(() => projects.filter((p) => !p.archived), [projects])
  const projectHierarchy = useMemo(() => {
    const activeIds = new Set(activeProjects.map((p) => p.id))
    const byOrder = (a: Project, b: Project) =>
      (a.order ?? 0) - (b.order ?? 0) || a.name.localeCompare(b.name, undefined, { sensitivity: 'base' })
    const roots = activeProjects.filter((p) => !p.parent || !activeIds.has(p.parent)).sort(byOrder)
    const leadsByParent = new Map<string, Project[]>()
    for (const p of activeProjects) {
      if (p.parent && activeIds.has(p.parent)) {
        const list = leadsByParent.get(p.parent) ?? []
        list.push(p)
        leadsByParent.set(p.parent, list)
      }
    }
    for (const list of leadsByParent.values()) list.sort(byOrder)
    return roots.map((root) => ({ root, leads: leadsByParent.get(root.id) ?? [] }))
  }, [activeProjects])

  const [selectedId, setSelectedId] = useState(activeVaultId)
  const [actionBusy, setActionBusy] = useState<'sync' | 'push' | 'lint' | 'default' | null>(null)
  const [lintIssues, setLintIssues] = useState<LintIssueRow[] | null>(null)
  const [reg, setReg] = useState<{
    name: string; remote: string; branch: string; projects: string[]; busy: boolean; err: string | null
  } | null>(null)

  useEffect(() => {
    if (!open) return
    setSelectedId(vaults.some((v) => v.id === activeVaultId) ? activeVaultId : (vaults[0]?.id ?? ''))
    setLintIssues(null)
  }, [open, activeVaultId, vaults])

  const vault = vaults.find((v) => v.id === selectedId) ?? vaults[0]

  const foldersQ = useQuery({
    queryKey: ['wiki-vault-folders', vault?.id ?? ''],
    queryFn: () => api<{ folders?: VaultFolderEntry[] }>(`/api/wiki/folders?${new URLSearchParams({ vault_id: vault!.id })}`).catch(() => null),
    enabled: open && Boolean(vault?.id),
    staleTime: 15_000,
  })
  const folderLabels = useMemo(() => propFolderLabels ?? buildFolderLabels(projects, lang, pages), [propFolderLabels, projects, lang, pages])
  const vaultFolders = useMemo<VaultFolderEntry[]>(
    () => extractVaultFolders(vault && foldersQ.data?.folders ? { ...vault, folders: foldersQ.data.folders } : vault, pages, suggestedFolders),
    [vault, foldersQ.data?.folders, pages, suggestedFolders],
  )
  const vaultOptions = useMemo<SelectOption[]>(
    () => vaults.map((v) => ({ value: v.id, label: v.name, description: v.remote || tr('主机本地知识库') })),
    [vaults, tr],
  )

  const openRegister = () => {
    const firstRoot = projectHierarchy[0]?.root ?? activeProjects[0]
    setReg({ name: '', remote: '', branch: '', projects: firstRoot ? [firstRoot.id] : [], busy: false, err: null })
  }

  const runVaultOp = async (kind: 'sync' | 'push' | 'lint' | 'default') => {
    setActionBusy(kind)
    try {
      if (kind === 'default') {
        const created = await api<Vault>('/api/wiki/default', {})
        toast({ title: t('已创建默认知识库', 'Default vault created'), tone: 'success' })
        await onRefresh()
        if (created?.id) onSelectVault(created.id)
      } else if (vault && kind === 'sync') {
        const r = await api<{ state?: string; status?: string; commit?: string }>('/api/wiki/sync', { vault_id: vault.id })
        const st = r.state ?? r.status ?? 'current'
        const msg = st === 'pushed' ? tr('已推送本地提交') : st === 'pulled' ? tr('已更新本地版本') : tr('与远端一致')
        toast({ title: r.commit ? `${msg} · ${r.commit.slice(0, 9)}` : msg, tone: 'success' })
        await onRefresh()
      } else if (vault && kind === 'push') {
        await api('/api/wiki/push', { vault_id: vault.id })
        toast({ title: tr('已推送到远端'), tone: 'success' })
      } else if (vault && kind === 'lint') {
        const r = await api<{ issues?: unknown[] }>(`/api/wiki/lint?${new URLSearchParams({ vault_id: vault.id })}`)
        setLintIssues(normalizeLintIssues(r?.issues))
      }
    } catch (err) { toast(err as Error) } finally { setActionBusy(null) }
  }

  const submitRegister = async () => {
    if (!reg) return
    if (!reg.name.trim()) { setReg((p) => (p ? { ...p, err: t('请填写知识库名称', 'Enter a vault name') } : null)); return }
    if (!reg.projects.length) { setReg((p) => (p ? { ...p, err: tr('请至少选择一个项目。') } : null)); return }
    setReg((p) => (p ? { ...p, busy: true, err: null } : null))
    try {
      const created = await api<Vault>('/api/wiki/register', {
        name: reg.name.trim(), remote: reg.remote.trim(), branch: reg.branch.trim(), projects: reg.projects,
      })
      setReg(null)
      toast({ title: t('已连接知识库「{0}」', 'Connected vault “{0}”', created.name), tone: 'success' })
      await onRefresh()
      if (created?.id) { setSelectedId(created.id); onSelectVault(created.id) }
    } catch (err) { setReg((p) => (p ? { ...p, busy: false, err: (err as Error).message } : null)) }
  }

  return (
    <>
      <Sheet
        open={open} onOpenChange={onOpenChange} widthClass="sm:w-[min(760px,96vw)]"
        title={t('知识库设置', 'Vault settings')}
        description={t('管理 Git 同步、健康巡检与各项目的目录读写范围。', 'Manage Git sync, health checks, and project folder access.')}
      >
        <div className="flex flex-col gap-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            {vaults.length > 1 ? (
              <div className="w-[min(280px,100%)]">
                <Select
                  size="sm" ariaLabel={tr('选择知识库')} value={vault?.id ?? ''} options={vaultOptions}
                  onValueChange={(nextId) => { setSelectedId(nextId); setLintIssues(null); onSelectVault(nextId) }}
                />
              </div>
            ) : (
              <div className="flex items-center gap-2 text-subtitle font-semibold text-content">
                <BookMarked className="h-4 w-4 text-accent" aria-hidden="true" />
                <span>{vault?.name || t('尚未连接知识库', 'No vaults connected')}</span>
              </div>
            )}
            <Button size="sm" variant="primary" onClick={openRegister} disabled={!activeProjects.length}>
              <Plus className={ICO} aria-hidden="true" />
              <span>{t('连接 / 新建知识库', 'Connect / New vault')}</span>
            </Button>
          </div>

          {!vault ? (
            <EmptyState
              icon={<FolderGit2 className="h-5 w-5" aria-hidden="true" />}
              title={tr('连接 Git 仓库，开始整理知识')}
              description={t('可以立即创建一个主机本地知识库，或连接已有 Git 仓库。', 'Create a local Host vault right away or connect an existing Git repo.')}
              action={
                <div className="flex flex-wrap items-center justify-center gap-2">
                  <Button size="sm" variant="primary" disabled={actionBusy === 'default'} onClick={() => void runVaultOp('default')}>
                    {t('创建默认本地知识库', 'Create default local vault')}
                  </Button>
                  {activeProjects.length > 0 && <Button size="sm" onClick={openRegister}>{tr('连接知识库')}</Button>}
                </div>
              }
            />
          ) : (
            <>
              <section className="flex flex-col gap-3 rounded-card border border-border bg-rail/50 p-4">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-subtitle font-semibold text-content">{vault.name}</span>
                    <Lozenge tone="neutral">{vault.branch}</Lozenge>
                  </div>
                  <p className="mt-1 mb-0 break-all text-caption text-content-secondary">{vault.remote || tr('主机本地知识库')}</p>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  {vault.remote && (
                    <>
                      <Button size="sm" disabled={actionBusy !== null} onClick={() => void runVaultOp('sync')}>
                        <CloudSync className={cn(ICO, actionBusy === 'sync' && 'animate-spin motion-reduce:animate-none')} aria-hidden="true" />
                        <span>{t('同步远端', 'Sync remote')}</span>
                      </Button>
                      <Button size="sm" disabled={actionBusy !== null} onClick={() => void runVaultOp('push')}>
                        <Upload className={ICO} aria-hidden="true" />
                        <span>{tr('推送远端')}</span>
                      </Button>
                    </>
                  )}
                  <Button size="sm" disabled={actionBusy !== null} onClick={() => void runVaultOp('lint')}>
                    <Activity className={cn(ICO, actionBusy === 'lint' && 'animate-spin motion-reduce:animate-none')} aria-hidden="true" />
                    <span>{t('健康巡检', 'Health check')}</span>
                  </Button>
                  <Button
                    size="sm" variant="danger"
                    onClick={() =>
                      ask({
                        title: tr('确认解除知识库关联'),
                        desc: tr('解除「{0}」在 Tycho 中的登记？本地 Git 仓库文件不会被删除。', vault.name),
                        label: tr('解除关联'), danger: true,
                        run: async () => {
                          await api('/api/wiki/detach', { vault_id: vault.id })
                          toast({ title: t('已解除知识库登记', 'Vault detached'), tone: 'success' })
                          await onRefresh()
                        },
                      })
                    }
                  >
                    <Trash2 className={ICO} aria-hidden="true" />
                    <span>{tr('解除关联')}</span>
                  </Button>
                </div>

                {lintIssues !== null && (
                  lintIssues.length === 0 ? (
                    <Callout tone="success">
                      <span className="inline-flex items-center gap-1.5 text-caption">
                        <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden="true" />
                        <span>{tr('未发现断链、过期页或冲突标记。')}</span>
                      </span>
                    </Callout>
                  ) : (
                    <div className="flex max-h-[200px] flex-col gap-1.5 overflow-y-auto rounded-control border border-border-subtle bg-card p-2.5">
                      <div className="text-caption font-medium text-content-secondary tabular">
                        {t('发现 {0} 项待处理问题（点击直达页面）', '{0} issue(s) found (click to open page)', lintIssues.length)}
                      </div>
                      {lintIssues.map((issue, idx) => {
                        const pageMatch = pages?.find((p) => p.path === issue.path)
                        const dir = issue.path ? issue.path.split('/').slice(0, -1).join('/') : ''
                        return (
                          <button
                            key={`${issue.path}-${idx}`} type="button" disabled={!issue.path || !onSelectPage}
                            onClick={() => { if (issue.path && onSelectPage) { onSelectPage(vault.id, issue.path); onOpenChange(false) } }}
                            className="flex min-h-[var(--control-sm)] [@media(pointer:coarse)]:min-h-[var(--control-touch)] items-start gap-2 rounded-control px-2 py-1.5 text-left hover:bg-hover cursor-pointer"
                          >
                            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-status-warning-fg" aria-hidden="true" />
                            <span className="min-w-0 flex-1">
                              <span className="flex items-center gap-1.5">
                                <span className="truncate text-caption font-medium text-content">{pageMatch?.title || issue.path || '—'}</span>
                                {dir && <span className="shrink-0 text-micro text-content-tertiary">{humanizeFolderPath(dir, folderLabels, lang)}</span>}
                              </span>
                              <span className="block text-micro text-content-secondary">{issue.message}</span>
                            </span>
                          </button>
                        )
                      })}
                    </div>
                  )
                )}
              </section>

              <section className="flex flex-col gap-3">
                <div>
                  <h2 className="m-0 text-subtitle font-semibold text-content">{t('项目目录授权', 'Project folder access')}</h2>
                  <p className="mt-0.5 mb-0 text-caption text-content-secondary">
                    {t('开启后，项目内的 AI 对话与工作流可按目录范围读写此知识库；子项目（分管）默认继承主项目授权。', 'Enable a project to let its AI chats access configured folders; child leads inherit parent access by default.')}
                  </p>
                </div>
                {projectHierarchy.length === 0 ? (
                  <p className="m-0 text-caption text-content-secondary">{tr('请先创建至少一个项目。')}</p>
                ) : (
                  <div className="flex flex-col gap-3">
                    {projectHierarchy.map(({ root, leads }) => (
                      <ParentProjectCard
                        key={root.id} vault={vault} project={root} leads={leads} allProjects={projects}
                        folders={vaultFolders} folderLabels={folderLabels} onRefresh={onRefresh}
                      />
                    ))}
                  </div>
                )}
              </section>
            </>
          )}
        </div>
      </Sheet>

      <Dialog
        open={Boolean(reg)} onOpenChange={(o) => { if (!o) setReg(null) }} title={tr('连接 Git 知识库')} error={reg?.err}
        footer={
          <>
            <Button disabled={reg?.busy} onClick={() => setReg(null)}>{tr('取消')}</Button>
            <Button variant="primary" disabled={reg?.busy} onClick={() => void submitRegister()}>
              {reg?.busy && <RefreshCw className={`${ICO} animate-spin motion-reduce:animate-none`} aria-hidden="true" />}
              <span>{tr('连接知识库')}</span>
            </Button>
          </>
        }
      >
        {reg && (
          <div className="flex flex-col gap-3">
            <Field label={tr('知识库名称')}>
              <input value={reg.name} onChange={(e) => setReg((p) => (p ? { ...p, name: e.target.value } : null))} placeholder={tr('项目资料')} className={INPUT_CLS} />
            </Field>
            <Field label={tr('Git 远端地址或主机上的绝对路径')}>
              <input value={reg.remote} onChange={(e) => setReg((p) => (p ? { ...p, remote: e.target.value } : null))} placeholder={tr('可留空，创建主机本地仓库')} className={INPUT_CLS} />
            </Field>
            <Field label={tr('分支')}>
              <input value={reg.branch} onChange={(e) => setReg((p) => (p ? { ...p, branch: e.target.value } : null))} placeholder={tr('自动识别默认分支')} className={INPUT_CLS} />
            </Field>
            <div className="flex flex-col gap-2">
              <span className="text-caption font-medium text-content-secondary">{tr('允许使用的项目')}</span>
              <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                {projectHierarchy.flatMap(({ root, leads }) => [root, ...leads]).map((p) => (
                  <Checkbox
                    key={p.id} label={formatWikiProjectLabel(p, activeProjects)} checked={reg.projects.includes(p.id)}
                    onCheckedChange={(checked) =>
                      setReg((prev) =>
                        prev ? { ...prev, projects: checked ? [...new Set([...prev.projects, p.id])] : prev.projects.filter((id) => id !== p.id) } : null,
                      )
                    }
                  />
                ))}
              </div>
            </div>
          </div>
        )}
      </Dialog>

      {confirmDialog}
    </>
  )
}
