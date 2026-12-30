import { Popover as BasePopover } from '@base-ui/react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
  ArrowUpRight, BookOpen, ChevronDown, ChevronRight, Folder, FolderPlus,
  Pencil, Plus, RotateCcw, Save, Search, SlidersHorizontal, X,
} from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import type { Project } from '../../../contracts/api.ts'
import { api, isImeEvent } from '../../lib/api.ts'
import { useLocale } from '../../lib/i18n-react.ts'
import { navigateGlobal } from '../../lib/router.ts'
import {
  Button, Checkbox, INPUT_CLS, LoadingState, Lozenge, SegmentedControl,
  SettingsGroup, cn, toast,
} from '../ui/index.ts'
import {
  buildFolderLabels, buildFolderScopeTree, ensureWriteReadable, extractVaultFolders,
  filterFolderScopeTree, humanizeFolderPath, matchExistingVaultFolder, normalizeFolderPrefix,
  pathMatchesPrefix, resolveEffectiveAccess, uniqueFolderPrefixes, validateNewFolderPath, wt,
  type EffectiveVaultAccess, type FolderTreeNode, type Vault, type VaultFolderEntry,
} from './wiki-helpers.ts'

const ICO = 'h-3.5 w-3.5'
const POPUP_CLS = [
  'w-[min(368px,92vw)] overflow-hidden rounded-panel border border-border bg-panel text-content shadow-popover outline-none',
  'origin-[var(--transform-origin)] transition-[opacity,scale] duration-[var(--duration-fast)] ease-enter',
  'data-[starting-style]:scale-[0.97] data-[starting-style]:opacity-0',
  'data-[ending-style]:scale-[0.97] data-[ending-style]:opacity-0 data-[ending-style]:ease-exit',
  'motion-reduce:data-[starting-style]:scale-100 motion-reduce:data-[ending-style]:scale-100',
].join(' ')

export type WikiFolderScopePickerProps = {
  value: string[]
  onChange: (next: string[]) => void
  folders: ReadonlyArray<VaultFolderEntry>
  folderLabels: Readonly<Record<string, string>>
  ariaLabel: string
  placeholder?: string
  emptyHint?: string
  disabled?: boolean
  allowCreate?: boolean
  size?: 'sm' | 'md'
  className?: string
}

export function WikiFolderScopePicker({
  value, onChange, folders, folderLabels, ariaLabel, placeholder, emptyHint,
  disabled, allowCreate = true, size = 'sm', className,
}: WikiFolderScopePickerProps) {
  const { tr, trLabel, lang } = useLocale()
  const t = (zh: string, en: string, ...vals: Array<string | number>) => wt(trLabel, lang, zh, en, ...vals)

  const [open, setOpen] = useState(false)
  const [search, setSearch] = useState('')
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set())
  const [creating, setCreating] = useState(false)
  const [newDir, setNewDir] = useState('')
  const [newErr, setNewErr] = useState<string | null>(null)
  const [createdDirs, setCreatedDirs] = useState<string[]>([])

  const selected = useMemo(() => uniqueFolderPrefixes(value), [value])
  const selectedSet = useMemo(() => new Set(selected), [selected])

  const allEntries = useMemo<VaultFolderEntry[]>(() => {
    const map = new Map<string, number>()
    for (const f of folders) {
      const clean = normalizeFolderPrefix(f.path)
      if (clean) map.set(clean, Math.max(map.get(clean) ?? 0, f.count))
    }
    for (const c of createdDirs) if (!map.has(c)) map.set(c, 0)
    return [...map.entries()].map(([path, count]) => ({ path, count }))
  }, [folders, createdDirs])

  const tree = useMemo(() => buildFolderScopeTree(allEntries, selected, folderLabels), [allEntries, selected, folderLabels])
  const visibleTree = useMemo(() => filterFolderScopeTree(tree, search.trim(), folderLabels, lang), [tree, search, folderLabels, lang])

  const isCoveredByAncestor = (dirPath: string) => selected.some((sel) => sel !== dirPath && pathMatchesPrefix(dirPath, sel))
  const hasSelectedDescendant = (dirPath: string) => selected.some((sel) => sel !== dirPath && pathMatchesPrefix(sel, dirPath))

  const toggleFolder = (dirPath: string, checked: boolean) => {
    if (checked) onChange([...selected.filter((s) => !pathMatchesPrefix(s, dirPath)), dirPath])
    else onChange(selected.filter((s) => s !== dirPath))
  }

  const toggleExpand = (dirPath: string) => {
    setExpanded((prev) => {
      const next = new Set(prev)
      if (next.has(dirPath)) next.delete(dirPath)
      else next.add(dirPath)
      return next
    })
  }

  const submitNewFolder = () => {
    const res = validateNewFolderPath(newDir)
    if (res.error === 'empty') { setNewErr(t('请输入目录路径', 'Enter a folder path')); return }
    if (res.error === 'invalid' || !res.path) { setNewErr(t('目录名包含无效字符或相对路径', 'Folder name contains invalid characters')); return }
    const target = res.path
    setCreatedDirs((prev) => (prev.includes(target) ? prev : [...prev, target]))
    if (!selectedSet.has(target) && !isCoveredByAncestor(target)) toggleFolder(target, true)
    setNewDir(''); setNewErr(null); setCreating(false)
  }

  const renderNodes = (nodes: ReadonlyArray<FolderTreeNode>, depth: number) =>
    nodes.map((node) => {
      const hasChildren = node.children.length > 0
      const covered = isCoveredByAncestor(node.path)
      const directChecked = selectedSet.has(node.path)
      const indeterminate = !directChecked && !covered && hasSelectedDescendant(node.path)
      const isExpanded = Boolean(search.trim()) || depth === 0 || expanded.has(node.path) || indeterminate
      const showRaw = node.label.toLowerCase() !== node.segment.toLowerCase()

      return (
        <div key={node.path}>
          <div
            style={{ paddingLeft: `${depth * 16 + 4}px` }}
            className="flex min-h-[var(--control-sm)] [@media(pointer:coarse)]:min-h-[var(--control-touch)] items-center gap-1 rounded-control pr-2 py-0.5 transition-[background-color] duration-[var(--duration-fast)] ease-ui hover:bg-hover"
          >
            {hasChildren ? (
              <button
                type="button"
                aria-expanded={isExpanded}
                aria-label={isExpanded ? t('折叠目录', 'Collapse folder') : t('展开目录', 'Expand folder')}
                onClick={() => toggleExpand(node.path)}
                className="inline-flex h-5 w-5 [@media(pointer:coarse)]:min-h-[var(--control-touch)] [@media(pointer:coarse)]:min-w-[var(--control-touch)] shrink-0 items-center justify-center rounded-chip text-content-secondary hover:bg-active hover:text-content cursor-pointer"
              >
                <ChevronRight
                  className={cn('h-3.5 w-3.5 transition-transform duration-[var(--duration-fast)] ease-ui', isExpanded && 'rotate-90')}
                  aria-hidden="true"
                />
              </button>
            ) : (
              <span aria-hidden="true" className="inline-block w-5 shrink-0" />
            )}

            <Checkbox
              checked={directChecked || covered}
              indeterminate={indeterminate}
              disabled={covered}
              onCheckedChange={(checked) => toggleFolder(node.path, checked)}
              className="min-w-0 flex-1 items-center"
              label={
                <span className="flex min-w-0 items-center gap-1.5">
                  <Folder className={`${ICO} shrink-0 text-content-tertiary`} aria-hidden="true" />
                  <span className="truncate text-ui text-content">{node.label}</span>
                  {showRaw && <code translate="no" className="truncate font-code text-micro text-content-tertiary">{node.segment}</code>}
                </span>
              }
            />

            {covered ? (
              <span className="shrink-0 text-micro text-content-tertiary">{t('上级已含', 'Included')}</span>
            ) : node.count > 0 ? (
              <span className="shrink-0 text-micro text-content-tertiary tabular">{t('{0} 篇', '{0}', node.count)}</span>
            ) : null}
          </div>
          {hasChildren && isExpanded && renderNodes(node.children, depth + 1)}
        </div>
      )
    })

  return (
    <div className={cn('flex flex-col gap-1.5', className)}>
      <div className="flex flex-wrap items-center gap-1.5 rounded-control border border-border-strong bg-input px-2 py-1.5">
        {selected.length === 0 ? (
          <span className="px-1 text-caption text-content-tertiary">{emptyHint || placeholder || t('未选择目录', 'No folders selected')}</span>
        ) : (
          selected.map((dir) => {
            const human = humanizeFolderPath(dir, folderLabels, lang)
            const showRaw = human.toLowerCase() !== dir.toLowerCase()
            return (
              <span key={dir} className="inline-flex max-w-full items-center gap-1 rounded-lozenge border border-border-subtle bg-subtle px-2 py-0.5 text-caption text-content">
                <Folder className="h-3 w-3 shrink-0 text-content-secondary" aria-hidden="true" />
                <span className="truncate font-medium">{human}</span>
                {showRaw && <code translate="no" className="hidden sm:inline truncate font-code text-micro text-content-tertiary">{dir}</code>}
                {!disabled && (
                  <button
                    type="button"
                    aria-label={t('移除目录 {0}', 'Remove folder {0}', human)}
                    onClick={() => onChange(selected.filter((s) => s !== dir))}
                    className="inline-flex h-4 w-4 [@media(pointer:coarse)]:min-h-[var(--control-touch)] [@media(pointer:coarse)]:min-w-[var(--control-touch)] shrink-0 items-center justify-center rounded-chip text-content-secondary hover:bg-hover hover:text-content cursor-pointer"
                  >
                    <X className="h-3 w-3" aria-hidden="true" />
                  </button>
                )}
              </span>
            )
          })
        )}

        <BasePopover.Root
          open={open}
          onOpenChange={(next) => {
            setOpen(next)
            if (!next) { setSearch(''); setCreating(false); setNewDir(''); setNewErr(null) }
          }}
        >
          <BasePopover.Trigger
            render={
              <Button size={size} variant="ghost" disabled={disabled} aria-label={ariaLabel} className="ml-auto">
                <span>{selected.length ? t('调整目录', 'Edit folders') : t('选择目录', 'Pick folders')}</span>
                <ChevronDown className={ICO} aria-hidden="true" />
              </Button>
            }
          />
          <BasePopover.Portal>
            <BasePopover.Positioner align="start" side="bottom" sideOffset={6} className="z-[var(--z-select)]">
              <BasePopover.Popup className={POPUP_CLS}>
                <div className="flex items-center gap-2 border-b border-border-subtle bg-rail/60 px-2.5 py-1.5 focus-within:border-accent focus-within:shadow-ring">
                  <Search className={`${ICO} shrink-0 text-content-tertiary`} aria-hidden="true" />
                  <input
                    type="search"
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    aria-label={t('筛选目录', 'Filter folders')}
                    placeholder={t('搜索目录名称或路径…', 'Filter folders…')}
                    className="min-h-[var(--control-sm)] [@media(pointer:coarse)]:min-h-[var(--control-touch)] w-full border-0 bg-transparent text-caption text-content outline-none placeholder:text-content-tertiary"
                  />
                  {search && (
                    <button
                      type="button"
                      aria-label={tr('清空')}
                      onClick={() => setSearch('')}
                      className="inline-flex h-5 w-5 [@media(pointer:coarse)]:min-h-[var(--control-touch)] [@media(pointer:coarse)]:min-w-[var(--control-touch)] items-center justify-center rounded-chip text-content-tertiary hover:bg-hover hover:text-content cursor-pointer"
                    >
                      <X className={ICO} aria-hidden="true" />
                    </button>
                  )}
                </div>

                <div className="max-h-[240px] overflow-y-auto overscroll-contain p-1.5">
                  {visibleTree.length === 0 ? (
                    <div className="px-3 py-5 text-center text-caption text-content-secondary">
                      {search.trim() ? tr('没有匹配结果') : t('当前知识库暂无子目录，可直接新建目录。', 'No folders yet — create one below.')}
                    </div>
                  ) : (
                    renderNodes(visibleTree, 0)
                  )}
                </div>

                {allowCreate && (
                  <div className="border-t border-border-subtle bg-rail/40 px-2.5 py-2">
                    {creating ? (
                      <div className="flex flex-col gap-1.5">
                        <div className="flex items-center gap-1.5">
                          <input
                            autoFocus
                            value={newDir}
                            onChange={(e) => { setNewDir(e.target.value); setNewErr(null) }}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter' && !isImeEvent(e)) { e.preventDefault(); submitNewFolder() }
                              else if (e.key === 'Escape') { e.stopPropagation(); setCreating(false); setNewErr(null) }
                            }}
                            aria-label={t('新建目录路径', 'New folder path')}
                            placeholder={t('例如：playbooks 或 product/spec', 'e.g. playbooks or product/spec')}
                            className={cn(INPUT_CLS, 'min-w-0 flex-1 font-code text-caption')}
                          />
                          <Button size="sm" variant="primary" onClick={submitNewFolder}>
                            <Plus className={ICO} aria-hidden="true" />
                            <span>{t('添加', 'Add')}</span>
                          </Button>
                        </div>
                        {newErr && <span role="alert" className="text-micro text-status-danger-fg">{newErr}</span>}
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={() => setCreating(true)}
                        className="flex min-h-[var(--control-sm)] [@media(pointer:coarse)]:min-h-[var(--control-touch)] w-full items-center gap-1.5 rounded-control px-2 text-caption font-medium text-accent hover:bg-hover cursor-pointer"
                      >
                        <FolderPlus className={ICO} aria-hidden="true" />
                        <span>{t('+ 新建目录', '+ New folder')}</span>
                      </button>
                    )}
                  </div>
                )}

                <div className="flex items-center justify-between gap-2 border-t border-border-subtle bg-rail/60 px-2.5 py-2 text-caption">
                  <span className="text-content-secondary tabular">
                    {selected.length ? t('已选 {0} 个目录', '{0} selected', selected.length) : t('未选择目录', 'None selected')}
                  </span>
                  <div className="flex items-center gap-1.5">
                    {selected.length > 0 && <Button size="sm" variant="ghost" onClick={() => onChange([])}>{tr('清空')}</Button>}
                    <BasePopover.Close render={<Button size="sm" variant="primary">{tr('完成')}</Button>} />
                  </div>
                </div>
              </BasePopover.Popup>
            </BasePopover.Positioner>
          </BasePopover.Portal>
        </BasePopover.Root>
      </div>
    </div>
  )
}

export function AccessScopeSummary({
  access,
  folderLabels,
}: {
  access: EffectiveVaultAccess
  folderLabels: Readonly<Record<string, string>>
}) {
  const { trLabel, lang } = useLocale()
  const t = (zh: string, en: string, ...vals: Array<string | number>) => wt(trLabel, lang, zh, en, ...vals)
  const writes = uniqueFolderPrefixes(access.writePrefixes ?? [])
  const unrestrictedRead = access.readPrefixes == null
  const reads = unrestrictedRead ? [] : uniqueFolderPrefixes(access.readPrefixes ?? [])

  return (
    <div className="flex flex-wrap items-center gap-1.5 text-caption text-content-secondary">
      <span className="text-content-tertiary">{t('可写：', 'Write:')}</span>
      {writes.length > 0 ? (
        writes.map((dir) => (
          <span key={`w:${dir}`} className="inline-flex items-center gap-1 rounded-lozenge border border-border-subtle bg-subtle px-1.5 py-0.5 text-micro text-content">
            <Folder className="h-3 w-3 shrink-0 text-content-tertiary" aria-hidden="true" />
            <span>{humanizeFolderPath(dir, folderLabels, lang)}</span>
          </span>
        ))
      ) : (
        <span className="text-content-tertiary">{t('仅只读', 'Read-only')}</span>
      )}
      <span aria-hidden="true" className="text-border-strong">·</span>
      <span className="text-content-tertiary">{t('可读：', 'Read:')}</span>
      {unrestrictedRead ? (
        <span>{t('全库可读', 'Entire vault')}</span>
      ) : reads.length > 0 ? (
        reads.map((dir) => (
          <span key={`r:${dir}`} className="inline-flex items-center gap-1 rounded-lozenge border border-border-subtle bg-subtle px-1.5 py-0.5 text-micro text-content">
            <span>{humanizeFolderPath(dir, folderLabels, lang)}</span>
          </span>
        ))
      ) : (
        <span className="text-content-tertiary">{t('无可读目录', 'No readable folders')}</span>
      )}
      {access.pinnedCommit && (
        <>
          <span aria-hidden="true" className="text-border-strong">·</span>
          <Lozenge tone="warning" className="tabular">{`@${access.pinnedCommit.slice(0, 7)}`}</Lozenge>
        </>
      )}
    </div>
  )
}

function ProjectWikiMountRow({
  vault, project, parent, allProjects, folderLabels, onChanged,
}: {
  vault: Vault; project: Project; parent?: Project
  allProjects: ReadonlyArray<Project>; folderLabels: Readonly<Record<string, string>>; onChanged: () => Promise<void>
}) {
  const { tr, trLabel, lang } = useLocale()
  const t = (zh: string, en: string, ...vals: Array<string | number>) => wt(trLabel, lang, zh, en, ...vals)

  const access = useMemo(() => resolveEffectiveAccess(vault, project, allProjects), [vault, project, allProjects])
  const [editing, setEditing] = useState(false)
  const [busy, setBusy] = useState(false)
  const [readMode, setReadMode] = useState<'all' | 'scoped'>('all')
  const [readFolders, setReadFolders] = useState<string[]>([])
  const [writeFolders, setWriteFolders] = useState<string[]>([])

  const foldersQ = useQuery({
    queryKey: ['wiki-vault-folders', vault.id],
    queryFn: () => api<{ folders?: VaultFolderEntry[] }>(`/api/wiki/folders?${new URLSearchParams({ vault_id: vault.id })}`).catch(() => null),
    enabled: editing,
    staleTime: 15_000,
  })
  const vaultFolders = useMemo<VaultFolderEntry[]>(
    () => extractVaultFolders(foldersQ.data?.folders ? { ...vault, folders: foldersQ.data.folders } : vault),
    [vault, foldersQ.data?.folders],
  )

  useEffect(() => { setEditing(false) }, [project.id, vault.id])

  const openEdit = () => {
    const unrestricted = access.readPrefixes == null
    const initReads = unrestricted ? [] : uniqueFolderPrefixes(access.readPrefixes ?? [])
    setReadMode(unrestricted ? 'all' : 'scoped')
    setReadFolders(initReads)
    setWriteFolders(uniqueFolderPrefixes(access.writePrefixes ?? []))
    setEditing(true)
  }

  const saveMount = async () => {
    setBusy(true)
    try {
      const writes = uniqueFolderPrefixes(writeFolders)
      const reads = readMode === 'all' ? null : ensureWriteReadable(readFolders, writes)
      await api('/api/wiki/grants', {
        vault_id: vault.id, project: project.id,
        readPrefixes: readMode === 'all' ? null : reads, writePrefixes: writes,
      })
      toast({ title: tr('已更新知识库权限'), tone: 'success' })
      setEditing(false)
      await onChanged()
    } catch (err) { toast(err as Error) } finally { setBusy(false) }
  }

  const resetInherit = async () => {
    setBusy(true)
    try {
      await api('/api/wiki/grants', { vault_id: vault.id, project: project.id, reset: true })
      toast({ title: t('已恢复继承主项目授权', 'Restored inherited access'), tone: 'success' })
      setEditing(false)
      await onChanged()
    } catch (err) { toast(err as Error) } finally { setBusy(false) }
  }

  return (
    <div className="flex flex-col gap-2.5 px-4 py-3.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
          <span className="truncate text-ui font-medium text-content">{vault.name}</span>
          <Lozenge tone="neutral">{vault.branch}</Lozenge>
          {access.mode === 'inherited' && parent && (
            <Lozenge tone="info">{t('继承主项目（{0}）', 'Inherits ({0})', parent.name)}</Lozenge>
          )}
          {access.mode === 'override' && <Lozenge tone="warning">{t('独立覆盖', 'Custom override')}</Lozenge>}
          {access.pinnedCommit ? <Lozenge tone="warning">{t('固定只读', 'Pinned read-only')}</Lozenge>
            : !access.writable ? <Lozenge tone="neutral">{tr('只读权限')}</Lozenge>
              : <Lozenge tone="success">{t('可读写', 'Read & write')}</Lozenge>}
        </div>
        {!editing && (
          <div className="flex shrink-0 flex-wrap items-center gap-1.5">
            {access.mode === 'inherited' ? (
              <Button size="sm" disabled={busy} onClick={openEdit}>
                <SlidersHorizontal className={ICO} aria-hidden="true" />
                <span>{t('自定义覆盖', 'Custom override')}</span>
              </Button>
            ) : (
              <>
                {access.mode === 'override' && (
                  <Button size="sm" disabled={busy} onClick={() => void resetInherit()}>
                    <RotateCcw className={ICO} aria-hidden="true" />
                    <span>{t('恢复继承', 'Restore inheritance')}</span>
                  </Button>
                )}
                <Button size="sm" disabled={busy} onClick={openEdit}>
                  <Pencil className={ICO} aria-hidden="true" />
                  <span>{t('调整目录', 'Edit folders')}</span>
                </Button>
              </>
            )}
          </div>
        )}
      </div>

      {!editing ? (
        <AccessScopeSummary access={access} folderLabels={folderLabels} />
      ) : (
        <div className="flex flex-col gap-2.5 rounded-control border border-border-subtle bg-rail/50 p-3">
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
            <div className="flex flex-col gap-1">
              <span className="text-caption font-medium text-content-secondary">{t('负责目录（可读写）', 'Writable folders')}</span>
              <WikiFolderScopePicker
                value={writeFolders}
                onChange={(nextW) => {
                  const clean = uniqueFolderPrefixes(nextW)
                  setWriteFolders(clean)
                  if (readMode === 'scoped' && clean.length > 0) setReadFolders((prev) => ensureWriteReadable(prev, clean))
                }}
                folders={vaultFolders}
                folderLabels={folderLabels}
                ariaLabel={t('选择可读写目录', 'Select writable folders')}
                emptyHint={t('未选择（仅只读）', 'None (read-only)')}
                disabled={busy}
              />
            </div>
            <div className="flex flex-col gap-1">
              <span className="text-caption font-medium text-content-secondary">{tr('可读范围')}</span>
              <SegmentedControl<'all' | 'scoped'>
                size="sm"
                fullWidth
                ariaLabel={tr('可读范围')}
                value={readMode}
                onValueChange={(nextMode) => {
                  setReadMode(nextMode)
                  if (nextMode === 'scoped' && writeFolders.length > 0) setReadFolders((prev) => ensureWriteReadable(prev, writeFolders))
                }}
                disabled={busy}
                options={[
                  { value: 'all', label: t('读取全库', 'Entire vault') },
                  { value: 'scoped', label: t('仅限指定目录', 'Specific folders') },
                ]}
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
                folders={vaultFolders}
                folderLabels={folderLabels}
                ariaLabel={t('选择允许读取的目录', 'Select readable folders')}
                emptyHint={t('选择允许读取的目录（已自动包含可写目录）', 'Pick readable folders (writable folders auto-included)')}
                disabled={busy}
              />
            </div>
          )}

          <div className="flex items-center justify-end gap-1.5">
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => setEditing(false)}>{tr('取消')}</Button>
            <Button size="sm" variant="primary" disabled={busy} onClick={() => void saveMount()}>
              <Save className={ICO} aria-hidden="true" />
              <span>{t('保存授权', 'Save access')}</span>
            </Button>
          </div>
        </div>
      )}
    </div>
  )
}

export function ProjectWikiMountSection({
  project, parent, allProjects,
}: {
  project: Project; parent?: Project; allProjects: ReadonlyArray<Project>
}) {
  const { trLabel, lang } = useLocale()
  const t = (zh: string, en: string, ...vals: Array<string | number>) => wt(trLabel, lang, zh, en, ...vals)
  const qc = useQueryClient()
  const [connectBusy, setConnectBusy] = useState<string | null>(null)

  const vaultsQ = useQuery({
    queryKey: ['wiki-vaults', 'global'],
    queryFn: () => api<{ vaults: Vault[] }>('/api/wiki').catch(() => ({ vaults: [] as Vault[] })),
  })
  const allVaults = vaultsQ.data?.vaults ?? []
  const folderLabels = useMemo(() => buildFolderLabels(allProjects, lang), [allProjects, lang])

  const mountedVaults = useMemo(
    () => allVaults.filter((v) => resolveEffectiveAccess(v, project, allProjects).mode !== 'none'),
    [allVaults, project, allProjects],
  )
  const unmountedVaults = useMemo(
    () => allVaults.filter((v) => resolveEffectiveAccess(v, project, allProjects).mode === 'none'),
    [allVaults, project, allProjects],
  )

  const refreshWiki = () =>
    Promise.all(['wiki-vaults', 'wiki-pages', 'wiki-home-search', 'wiki-vault-folders'].map((k) => qc.invalidateQueries({ queryKey: [k] })))

  const quickConnect = async (vault: Vault) => {
    setConnectBusy(vault.id)
    try {
      const guess = matchExistingVaultFolder(project, extractVaultFolders(vault))
      await api('/api/wiki/grants', {
        vault_id: vault.id, project: project.id,
        readPrefixes: null, writePrefixes: guess ? [guess] : [], pinnedCommit: null,
      })
      toast({ title: t('已接入知识库「{0}」', 'Connected vault “{0}”', vault.name), tone: 'success' })
      await refreshWiki()
    } catch (err) { toast(err as Error) } finally { setConnectBusy(null) }
  }

  return (
    <SettingsGroup
      icon={<BookOpen className="h-4 w-4" />}
      title={t('知识库挂载', 'Wiki mounts')}
      badge={mountedVaults.length > 0 ? <Lozenge tone="info" className="tabular">{mountedVaults.length}</Lozenge> : undefined}
      description={t('配置本项目与分管可自动读写的知识库目录，无需手动开启外部连接。', 'Configure wiki vault folders accessible to this project and its leads.')}
      actions={
        <Button size="sm" onClick={() => navigateGlobal('wiki')}>
          <span>{t('前往知识库', 'Open Wiki')}</span>
          <ArrowUpRight className={ICO} aria-hidden="true" />
        </Button>
      }
    >
      {vaultsQ.isLoading ? (
        <LoadingState />
      ) : mountedVaults.length === 0 ? (
        <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5 text-caption text-content-secondary">
          <span>
            {allVaults.length === 0
              ? t('尚未连接任何知识库，可前往全局知识库创建或连接 Git 仓库。', 'No wiki vaults connected yet. Open Wiki to create or connect a Git repository.')
              : t('此项目尚未挂载知识库。', 'No wiki vaults mounted for this project yet.')}
          </span>
          {unmountedVaults.length > 0 && !project.archived && (
            <div className="flex flex-wrap items-center gap-1.5">
              {unmountedVaults.slice(0, 3).map((v) => (
                <Button key={v.id} size="sm" disabled={connectBusy !== null} onClick={() => void quickConnect(v)}>
                  <Plus className={ICO} aria-hidden="true" />
                  <span>{t('挂载 {0}', 'Mount {0}', v.name)}</span>
                </Button>
              ))}
            </div>
          )}
        </div>
      ) : (
        <>
          {mountedVaults.map((v) => (
            <ProjectWikiMountRow
              key={v.id} vault={v} project={project} parent={parent}
              allProjects={allProjects} folderLabels={folderLabels}
              onChanged={async () => { await refreshWiki() }}
            />
          ))}
          {unmountedVaults.length > 0 && !project.archived && (
            <div className="flex flex-wrap items-center justify-between gap-2 bg-rail/40 px-4 py-2.5 text-caption text-content-secondary">
              <span>{t('其他可用知识库：', 'Other available vaults:')}</span>
              <div className="flex flex-wrap items-center gap-1.5">
                {unmountedVaults.slice(0, 3).map((v) => (
                  <Button key={v.id} size="sm" variant="ghost" disabled={connectBusy !== null} onClick={() => void quickConnect(v)}>
                    <Plus className={ICO} aria-hidden="true" />
                    <span>{v.name}</span>
                  </Button>
                ))}
              </div>
            </div>
          )}
        </>
      )}
    </SettingsGroup>
  )
}
