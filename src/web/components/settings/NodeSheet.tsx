import {
  AlertTriangle, ArrowUp, ChevronRight, Cpu, FileText, Folder, FolderGit2, FolderOpen, FolderPlus,
  Loader2, LogOut, Pencil, Plus, RefreshCw, Shield, ShieldAlert, ShieldCheck, ShieldOff, Terminal,
  Trash2,
} from 'lucide-react'
import { Fragment, useEffect, useMemo, useState } from 'react'
import type { Driver, Machine, NodeUpdateResult, Project } from '../../../contracts/api.ts'
import { api, type ApiError } from '../../lib/api.ts'
import { useLocale } from '../../lib/i18n-react.ts'
import { sessionStore, useStateSnapshot } from '../../lib/store.ts'
import {
  Button, CodeSnippet, Dialog, FolderBrowserDialog, LoadingState, Lozenge, RadioCardGroup,
  SettingRow, SettingsGroup, Sheet, StatusDot, Tooltip, cn, toast, type RadioCardOption,
} from '../ui/index.ts'
import {
  Callout, DriverAuthControl, Field, INPUT_CLS, SignInDialog, bytes, loginStateText, useConfirm,
  type ConfirmSpec,
} from './shared.tsx'

export type NodeAccessMode = 'default_paired' | 'restricted' | 'none'
export type PairedNodeUser = { nodeId: string; user: string; platform: string; accessMode: NodeAccessMode; verifiedAt: number }
export type NodeAccessRow = { nodeId: string; currentUser?: string; currentPlatform?: string; paired: PairedNodeUser | null; matched?: boolean }
type Directory = { path: string; folders: string[]; files: { name: string; size: number }[]; parent?: string }

const basePlat = (p?: string) => (p || '').trim().toLowerCase().split(/\s+/)[0] || ''

const normPath = (p: string | undefined, isWin: boolean) => {
  if (!p) return ''
  const trimmed = p.replace(/[\\/]+$/, '') || p
  return isWin ? trimmed.replaceAll('/', '\\').toLowerCase() : trimmed
}

export function accessMatched(n: Machine, row?: NodeAccessRow): boolean {
  if (!row?.paired) return true
  if (typeof row.matched === 'boolean') return row.matched
  const p1 = basePlat(row.paired.platform)
  const p2 = basePlat(row.currentPlatform || n.platform)
  if (p1 !== p2) return false
  const u1 = row.paired.user
  const u2 = row.currentUser || n.user || ''
  return p2 === 'win32'
    ? u1.slice(u1.lastIndexOf('\\') + 1).toLowerCase() === u2.slice(u2.lastIndexOf('\\') + 1).toLowerCase()
    : u1 === u2
}

export function buildRemoveOfflineNodeConfirm(
  node: Machine,
  projects: ReadonlyArray<Project>,
  tr: (k: any, ...a: Array<string | number>) => string,
  onRemoved: () => Promise<void> | void,
): ConfirmSpec {
  const refProjects = projects.filter((p) => p.node === node.id || p.machines?.includes(node.id))
  const desc =
    refProjects.length > 0
      ? tr(
          '机器「{0}」当前被 {1} 个项目引用（{2}）。移除后将自动解绑这些项目的默认机器与白名单配置，历史对话保留只读。确认移除？',
          node.name,
          refProjects.length,
          refProjects
            .slice(0, 4)
            .map((p) => p.name)
            .join('、') + (refProjects.length > 4 ? '…' : ''),
        )
      : tr('确认从控制台移除离线机器「{0}」？如需再次接入，请使用「接入新机器」重新配对。', node.name)

  return {
    title: tr('移除离线机器'),
    desc,
    label: tr('移除离线机器'),
    danger: true,
    run: async () => {
      await api('/api/machines/remove', { id: node.id, forceUnbind: true })
      await sessionStore.refresh()
      await onRemoved()
      toast({ title: tr('已移除离线机器「{0}」', node.name), tone: 'success' })
    },
  }
}

function splitBreadcrumbs(fullPath: string): Array<{ label: string; path: string }> {
  if (!fullPath) return []
  const isWin = fullPath.includes('\\')
  const sep = isWin ? '\\' : '/'
  const parts = fullPath.split(sep).filter(Boolean)
  if (!parts.length) return [{ label: sep, path: sep }]

  const crumbs: Array<{ label: string; path: string }> = []
  let acc = isWin ? '' : '/'
  if (!isWin) crumbs.push({ label: '/', path: '/' })
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!
    if (isWin && i === 0 && /^[a-zA-Z]:$/.test(part)) {
      acc = `${part}\\`
      crumbs.push({ label: part, path: acc })
    } else {
      acc = acc === '' ? part : acc.endsWith(sep) ? `${acc}${part}` : `${acc}${sep}${part}`
      crumbs.push({ label: part, path: acc })
    }
  }
  return crumbs
}

export function NodeSheet({
  node,
  access,
  onClose,
  onUpdated,
}: {
  node: Machine | null
  access?: NodeAccessRow
  onClose: () => void
  onUpdated: () => void
}) {
  const { tr, fmtDate } = useLocale()
  const state = useStateSnapshot()
  const { ask, dialog: confirmDialog } = useConfirm()

  const [saving, setSaving] = useState(false)
  const [probing, setProbing] = useState(false)
  const [sheetErr, setSheetErr] = useState<string | null>(null)
  const [signInTarget, setSignInTarget] = useState<{ node: Machine; driver: Driver } | null>(null)
  const [browsePath, setBrowsePath] = useState<string | null>(null)
  const [dirData, setDirData] = useState<Directory | null>(null)
  const [dirLoading, setDirLoading] = useState(false)
  const [dirErr, setDirErr] = useState<string | null>(null)
  const [prompt, setPrompt] = useState<{ mode: 'create' | 'rename'; basePath: string } | null>(null)
  const [folderName, setFolderName] = useState('')
  const [folderBusy, setFolderBusy] = useState(false)
  const [folderErr, setFolderErr] = useState<string | null>(null)

  const [newFolderPath, setNewFolderPath] = useState('')
  const [addingFolder, setAddingFolder] = useState(false)
  const [registerBrowserOpen, setRegisterBrowserOpen] = useState(false)
  const [folderMutBusy, setFolderMutBusy] = useState(false)
  const [folderOpErr, setFolderOpErr] = useState<string | null>(null)
  const [updatingNode, setUpdatingNode] = useState(false)
  const [updateReceipt, setUpdateReceipt] = useState<string | null>(null)
  const [updateErr, setUpdateErr] = useState<{ message: string; code?: string; manualCommand?: string } | null>(null)

  useEffect(() => {
    setBrowsePath(null); setDirData(null); setDirErr(null); setSheetErr(null)
    setNewFolderPath(''); setRegisterBrowserOpen(false); setFolderOpErr(null); setUpdateReceipt(null); setUpdateErr(null)
  }, [node?.id])

  useEffect(() => { if (node && !node.buildOutdated) setUpdateErr(null) }, [node?.buildOutdated])

  const isWinNode = basePlat(node?.platform) === 'win32'

  const loadDir = async (n: Machine, path: string) => {
    setBrowsePath(path); setDirLoading(true); setDirErr(null)
    try {
      setDirData(await api<Directory>(`/api/directories?${new URLSearchParams({ node: n.id, path })}`))
    } catch (e) { setDirErr((e as Error).message) } finally { setDirLoading(false) }
  }

  const saveAccess = async (mode: NodeAccessMode, msg: string) => {
    if (!node) return
    setSaving(true); setSheetErr(null)
    try {
      await api('/api/operations/node-access', { node: node.id, accessMode: mode })
      toast({ title: msg, tone: 'success' })
      onUpdated()
    } catch (e) { setSheetErr((e as Error).message) } finally { setSaving(false) }
  }

  const reprobe = async () => {
    if (!node) return
    setProbing(true); setSheetErr(null)
    try {
      await api('/api/machines/reprobe', { node: node.id })
      await sessionStore.refresh(); onUpdated()
      toast({ title: tr('已刷新工具版本'), tone: 'success' })
    } catch (e) { setSheetErr((e as Error).message) } finally { setProbing(false) }
  }

  const syncNodeBuild = async () => {
    if (!node) return
    setUpdatingNode(true); setUpdateErr(null); setUpdateReceipt(null)
    try {
      const res = await api<NodeUpdateResult>('/api/machines/update', { node: node.id })
      const short = res.appliedBuildId.slice(0, 8)
      const msg = res.alreadyCurrent
        ? tr('节点已与主控版本一致（{0}）', short)
        : tr('已应用主控版本 {0}，节点正在自动重启并重连…', short)
      setUpdateReceipt(msg)
      await sessionStore.refresh(); onUpdated()
      toast({ title: msg, tone: 'success' })
    } catch (e) {
      const err = e as ApiError
      const detail = err.detail && typeof err.detail === 'object' ? (err.detail as { manualCommand?: unknown }) : undefined
      const manualCommand =
        typeof detail?.manualCommand === 'string' && detail.manualCommand.trim() ? detail.manualCommand : undefined
      setUpdateErr({ message: err.message, code: err.code, manualCommand })
    } finally { setUpdatingNode(false) }
  }

  const addWorkingFolder = async () => {
    if (!node) return
    const target = newFolderPath.trim()
    if (!target) return
    setAddingFolder(true); setFolderOpErr(null)
    try {
      await api('/api/machines/folders', { node: node.id, action: 'add', path: target })
      setNewFolderPath(''); await sessionStore.refresh(); onUpdated()
      toast({ title: tr('已添加工作目录'), tone: 'success' })
    } catch (e) { setFolderOpErr((e as Error).message) } finally { setAddingFolder(false) }
  }

  const confirmRemoveFolder = (fp: string, refs: Project[]) => {
    if (!node) return
    setFolderOpErr(null)
    ask({
      title: tr('移除工作目录'),
      desc:
        refs.length > 0
          ? tr(
              '项目「{0}」当前使用此目录作为默认工作目录。移除后仅从节点配置解除登记（不会删除磁盘文件），相关项目需重新选择目录。确认移除？',
              refs.map((p) => p.name).join('、'),
            )
          : tr('确认从节点配置移除工作目录「{0}」？此操作不会删除磁盘上的任何文件。', fp),
      label: tr('移除目录'),
      danger: true,
      run: async () => {
        setFolderMutBusy(true)
        try {
          await api('/api/machines/folders', {
            node: node.id,
            action: 'remove',
            path: fp,
            ...(refs.length > 0 ? { force: true } : {}),
          })
          if (browsePath && normPath(browsePath, isWinNode).startsWith(normPath(fp, isWinNode))) {
            setBrowsePath(null)
            setDirData(null)
          }
          await sessionStore.refresh()
          onUpdated()
          toast({ title: tr('已移除工作目录'), tone: 'success' })
        } finally {
          setFolderMutBusy(false)
        }
      },
    })
  }

  const confirmSignOut = (n: Machine, d: Driver) => {
    ask({
      title: tr('退出原生 CLI 登录'),
      desc: tr(
        '确认退出机器「{0}」上的 {1}（{2}）原生登录？正在运行或排队的对话可能中断。',
        n.name,
        d.label,
        d.account || d.id,
      ),
      label: tr('退出登录'),
      danger: true,
      run: async () => {
        await api('/api/sign-out', { node: n.id, driver: d.id })
        await sessionStore.refresh()
        onUpdated()
        toast({ title: tr('已退出登录'), tone: 'success' })
      },
    })
  }

  const submitFolder = async () => {
    if (!node || !prompt) return
    const cleaned = folderName.trim()
    if (!cleaned) {
      setFolderErr(tr('名称不能为空'))
      return
    }
    setFolderBusy(true)
    setFolderErr(null)
    try {
      await api(
        prompt.mode === 'create' ? '/api/machines/dir/create' : '/api/machines/dir/rename',
        prompt.mode === 'create'
          ? { node: node.id, parent: prompt.basePath, name: cleaned }
          : { node: node.id, path: prompt.basePath, newName: cleaned },
      )
      setPrompt(null)
      if (dirData) await loadDir(node, dirData.path)
    } catch (e) {
      setFolderErr((e as Error).message)
    } finally {
      setFolderBusy(false)
    }
  }

  const paired = access?.paired ?? null
  const matched = node ? accessMatched(node, access) : true
  const mode: NodeAccessMode = paired?.accessMode ?? 'default_paired'
  const hostBuild = state.hostBuild
  const plat = basePlat(node?.platform)
  const manualLang = isWinNode ? 'powershell' : 'bash'
  const manualTitle = isWinNode
    ? 'Windows PowerShell'
    : plat.includes('darwin') || plat.includes('mac')
      ? 'macOS (launchctl)'
      : 'Linux (systemd)'
  const manualCmd =
    updateErr?.manualCommand ||
    node?.manualUpdateCommand ||
    `tycho update --from <release-dir> --version ${hostBuild?.version || '3.0.0'} --force`
  const showManualSnippet = Boolean(
    node?.online &&
      ((node.buildOutdated && !node.canSelfUpdate) ||
        updateErr?.code === 'DEPS_CHANGED_MANUAL_UPDATE' ||
        updateErr?.code === 'NODE_SELF_UPDATE_UNSUPPORTED'),
  )
  const sep = dirData?.path.includes('\\') ? '\\' : '/'
  const joinPath = (base: string, name: string) => `${base.endsWith(sep) ? base : base + sep}${name}`
  const breadcrumbs = useMemo(() => splitBreadcrumbs(dirData?.path || browsePath || ''), [dirData?.path, browsePath])

  const accessOptions = useMemo<RadioCardOption<NodeAccessMode>[]>(
    () => [
      { value: 'default_paired', label: tr('默认配对'), icon: <Shield className="h-4 w-4" /> },
      { value: 'restricted', label: tr('仅项目显式授权'), icon: <ShieldAlert className="h-4 w-4" /> },
      { value: 'none', label: tr('禁用跨机操作'), icon: <ShieldOff className="h-4 w-4" /> },
    ],
    [tr],
  )

  return (
    <>
      <Sheet
        open={Boolean(node)}
        onOpenChange={(o) => { if (!o) onClose() }}
        title={node?.name ?? ''}
        description={
          node ? (
            <span className="inline-flex flex-wrap items-center gap-2">
              <StatusDot
                tone={node.online ? 'online' : 'offline'}
                label={node.online ? tr('在线') : tr('离线')}
              />
              <span>
                {[node.platform, node.version ? tr('版本 {0}', node.version) : '', node.user]
                  .filter(Boolean)
                  .join(' · ')}
              </span>
            </span>
          ) : undefined
        }
        error={sheetErr}
        widthClass="sm:w-[min(600px,94vw)]"
        footer={
          node && (
            <>
              <Button size="sm" disabled={!node.online || probing} onClick={() => void reprobe()}>
                <RefreshCw className={cn('h-3.5 w-3.5', probing && 'animate-spin motion-reduce:animate-none')} aria-hidden="true" />
                <span>{tr('重新探测')}</span>
              </Button>
              <Button variant="primary" size="sm" onClick={onClose}>
                {tr('关闭')}
              </Button>
            </>
          )
        }
      >
        {node && (
          <div className="flex flex-col gap-4">
            <SettingsGroup
              icon={<Cpu className="h-4 w-4" />}
              title={tr('节点程序版本')}
              badge={
                !node.online ? <Lozenge tone="neutral">{tr('离线')}</Lozenge>
                  : node.buildOutdated ? <Lozenge tone="warning">{tr('版本落后')}</Lozenge>
                    : <Lozenge tone="success">{tr('已与主控同步')}</Lozenge>
              }
            >
              <SettingRow
                label={
                  <code translate="no" className="font-code text-ui text-content tabular">
                    {`${node.version || '—'} · ${node.buildId ? node.buildId.slice(0, 8) : tr('旧版')}`}
                  </code>
                }
                description={hostBuild?.buildId ? <span className="tabular">{`${tr('主控版本')}: ${hostBuild.version} · ${hostBuild.buildId.slice(0, 8)}`}</span> : undefined}
              >
                {node.online && node.buildOutdated && node.canSelfUpdate && (
                  <Button size="sm" variant="primary" disabled={updatingNode} onClick={() => void syncNodeBuild()}>
                    {updatingNode ? <Loader2 className="h-3.5 w-3.5 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />}
                    <span>{updatingNode ? tr('正在同步并重启…') : tr('同步至主控版本')}</span>
                  </Button>
                )}
              </SettingRow>

              {(updateReceipt || updateErr || showManualSnippet) && (
                <div className="flex flex-col gap-3 px-4 py-3">
                  {updateReceipt && <Callout tone="success"><span role="status" className="min-w-0 flex-1 text-caption">{updateReceipt}</span></Callout>}
                  {updateErr && <Callout tone="danger"><span role="alert" className="min-w-0 flex-1 text-caption">{updateErr.message}</span></Callout>}
                  {node.online && node.buildOutdated && !node.canSelfUpdate && (
                    <Callout tone="warning">
                      <span className="min-w-0 flex-1 text-caption">
                        {tr('该节点尚未支持一键在线同步（旧版节点或开发仓库模式），本次手动更新后，后续更新即可直接在控制台一键同步')}
                      </span>
                    </Callout>
                  )}
                  {showManualSnippet && (
                    <CodeSnippet
                      key={`${node.id}-${manualLang}`}
                      title={manualTitle}
                      language={manualLang}
                      code={manualCmd}
                    />
                  )}
                </div>
              )}
            </SettingsGroup>

            <SettingsGroup
              icon={<ShieldCheck className="h-4 w-4" />}
              title={tr('跨机操作与用户指纹')}
              description={paired?.verifiedAt ? <span className="tabular">{tr('核验于 {0}', fmtDate(paired.verifiedAt))}</span> : tr('尚未核验')}
              badge={
                <Lozenge tone={!paired ? 'neutral' : matched ? 'success' : 'warning'}>
                  {!paired ? tr('尚未核验') : matched ? tr('已核验') : tr('指纹已变化')}
                </Lozenge>
              }
              footer={
                <Button
                  size="sm"
                  disabled={!node.user || saving}
                  onClick={() => void saveAccess(mode, tr('已重新核验机器指纹'))}
                >
                  <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>{tr('重新核验指纹')}</span>
                </Button>
              }
            >
              <div className="p-4">
                <RadioCardGroup<NodeAccessMode>
                  columns={1}
                  ariaLabel={tr('跨机访问策略')}
                  disabled={!node.user || saving}
                  value={mode}
                  onValueChange={(next) => void saveAccess(next, tr('已更新机器访问策略'))}
                  options={accessOptions}
                />
              </div>
            </SettingsGroup>

            <SettingsGroup icon={<Terminal className="h-4 w-4" />} title={tr('Harness 与账号')}>
              {node.drivers.length === 0 ? (
                <div className="px-4 py-3.5 text-caption text-content-secondary">
                  {tr('这台机器没有可用工具。')}
                </div>
              ) : (
                node.drivers.map((d) => (
                  <SettingRow
                    key={d.id}
                    label={[d.label, d.version].filter(Boolean).join(' ')}
                    description={[d.account, loginStateText(d, tr)].filter(Boolean).join(' · ')}
                  >
                    <DriverAuthControl
                      node={node}
                      driver={d}
                      onSignIn={(n, drv) => setSignInTarget({ node: n, driver: drv })}
                    />
                    {d.canSignOut === true && d.login === true && (
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={!node.online}
                        className="hover:text-status-danger-fg"
                        onClick={() => confirmSignOut(node, d)}
                      >
                        <LogOut className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>{tr('退出登录')}</span>
                      </Button>
                    )}
                  </SettingRow>
                ))
              )}
            </SettingsGroup>

            <SettingsGroup
              icon={<FolderGit2 className="h-4 w-4" />}
              title={tr('工作目录')}
              actions={
                <Tooltip content={node.online ? tr('浏览或登记远程目录') : tr('执行机上线后可浏览远程目录')}>
                  <span className="inline-flex">
                    <Button size="sm" disabled={!node.online} onClick={() => setRegisterBrowserOpen(true)}>
                      <FolderOpen className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>{tr('浏览并添加')}</span>
                    </Button>
                  </span>
                </Tooltip>
              }
            >
              {node.folders.length === 0 ? (
                <div className="px-4 py-3.5 text-caption text-content-secondary">
                  {tr('这台机器没有登记工作目录。')}
                </div>
              ) : (
                node.folders.map((fp) => {
                  const fpNorm = normPath(fp, isWinNode)
                  const refs = state.projects.filter(
                    (p) => !p.archived && p.node === node.id && normPath(p.cwd, isWinNode) === fpNorm,
                  )
                  const isLastFolder = node.folders.length <= 1
                  const removeDisabled = !node.online || folderMutBusy || isLastFolder
                  const removeTip = !node.online
                    ? tr('执行机上线后可管理工作目录')
                    : isLastFolder
                      ? tr('至少保留一个工作目录')
                      : tr('移除目录')

                  return (
                    <SettingRow
                      key={fp}
                      label={<code translate="no" className="font-code text-caption text-content break-all">{fp}</code>}
                      badge={refs.length > 0 ? <Lozenge tone="neutral" className="tabular">{tr('{0} 个项目使用', refs.length)}</Lozenge> : undefined}
                    >
                      <Button size="sm" disabled={!node.online} onClick={() => void loadDir(node, fp)}>
                        <FolderOpen className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>{tr('浏览')}</span>
                      </Button>
                      <Tooltip content={removeTip}>
                        <span className="inline-flex">
                          <Button
                            size="icon"
                            variant="ghost"
                            aria-label={tr('移除目录')}
                            disabled={removeDisabled}
                            className="text-content-secondary hover:text-status-danger-fg"
                            onClick={() => confirmRemoveFolder(fp, refs)}
                          >
                            <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                          </Button>
                        </span>
                      </Tooltip>
                    </SettingRow>
                  )
                })
              )}

              <div className="bg-rail/40 px-4 py-3">
                <form
                  onSubmit={(e) => {
                    e.preventDefault()
                    void addWorkingFolder()
                  }}
                  className="flex items-center gap-2"
                >
                  <input
                    value={newFolderPath}
                    spellCheck={false}
                    disabled={!node.online || addingFolder}
                    aria-label={tr('添加工作目录路径')}
                    placeholder={isWinNode ? 'D:\\code\\workspace' : '/home/user/workspace'}
                    onChange={(e) => {
                      setNewFolderPath(e.target.value)
                      if (folderOpErr) setFolderOpErr(null)
                    }}
                    className={cn(INPUT_CLS, 'min-w-0 flex-1 font-code text-caption')}
                  />
                  <Button
                    type="submit"
                    size="sm"
                    variant="primary"
                    disabled={!node.online || addingFolder || !newFolderPath.trim()}
                  >
                    {addingFolder ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin motion-reduce:animate-none" aria-hidden="true" />
                    ) : (
                      <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                    )}
                    <span>{tr('添加目录')}</span>
                  </Button>
                </form>
                {folderOpErr && (
                  <p role="alert" className="mt-1.5 mb-0 text-caption text-status-danger-fg">
                    {folderOpErr}
                  </p>
                )}
                {!node.online && (
                  <p className="mt-1.5 mb-0 text-caption text-content-tertiary">
                    {tr('执行机上线后可添加或移除工作目录（需实时校验路径存在）。')}
                  </p>
                )}
              </div>
            </SettingsGroup>

            {browsePath && (
              <section className="overflow-hidden rounded-card border border-border bg-card">
                <div className="flex flex-wrap items-center gap-2 border-b border-border-subtle bg-rail/60 px-3 py-2">
                  {dirData?.parent && (
                    <Button
                      size="sm"
                      variant="ghost"
                      aria-label={tr('上级目录')}
                      onClick={() => void loadDir(node, dirData.parent!)}
                    >
                      <ArrowUp className="h-3.5 w-3.5" aria-hidden="true" />
                    </Button>
                  )}
                  <nav aria-label={tr('工作目录')} className="flex min-w-0 flex-1 flex-wrap items-center gap-1 font-code text-caption">
                    {breadcrumbs.map((crumb, idx) => {
                      const isLast = idx === breadcrumbs.length - 1
                      return (
                        <Fragment key={`${crumb.path}-${idx}`}>
                          {idx > 0 && (
                            <ChevronRight className="h-3 w-3 shrink-0 text-content-tertiary" aria-hidden="true" />
                          )}
                          <button
                            type="button"
                            disabled={isLast}
                            onClick={() => void loadDir(node, crumb.path)}
                            className={cn(
                              'inline-flex items-center [@media(pointer:coarse)]:min-h-[var(--control-touch)] [@media(pointer:coarse)]:min-w-[var(--control-touch)] rounded-chip px-1 py-0.5 text-left break-all',
                              isLast
                                ? 'font-medium text-content cursor-default'
                                : 'text-content-secondary hover:bg-hover hover:text-content cursor-pointer',
                            )}
                          >
                            {crumb.label}
                          </button>
                        </Fragment>
                      )
                    })}
                  </nav>
                  {dirData && (
                    <Button
                      size="sm"
                      onClick={() => {
                        setFolderErr(null)
                        setFolderName('')
                        setPrompt({ mode: 'create', basePath: dirData.path })
                      }}
                    >
                      <FolderPlus className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>{tr('新建子目录')}</span>
                    </Button>
                  )}
                </div>

                <div className="p-2">
                  {dirLoading ? (
                    <LoadingState />
                  ) : dirErr ? (
                    <p role="alert" className="m-0 px-2 py-2 text-caption text-status-danger-fg">{dirErr}</p>
                  ) : dirData ? (
                    <div className="flex max-h-64 flex-col divide-y divide-border-subtle overflow-y-auto">
                      {dirData.folders.map((name) => {
                        const full = joinPath(dirData.path, name)
                        return (
                          <div key={name} className="group flex items-center gap-1 py-0.5">
                            <button
                              type="button"
                              onClick={() => void loadDir(node, full)}
                              className="flex min-h-[var(--control-sm)] [@media(pointer:coarse)]:min-h-[var(--control-touch)] flex-1 items-center gap-2 rounded-control border-0 bg-transparent px-2 text-left text-ui text-content hover:bg-hover cursor-pointer"
                            >
                              <Folder className="h-4 w-4 shrink-0 text-accent" aria-hidden="true" />
                              <span className="flex-1 truncate">{name}</span>
                              <ChevronRight className="h-3.5 w-3.5 text-content-tertiary" aria-hidden="true" />
                            </button>
                            <Button
                              size="icon"
                              variant="ghost"
                              aria-label={tr('重命名目录')}
                              className="text-content-tertiary hover:text-content"
                              onClick={() => {
                                setFolderErr(null)
                                setFolderName(name)
                                setPrompt({ mode: 'rename', basePath: full })
                              }}
                            >
                              <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                            </Button>
                          </div>
                        )
                      })}
                      {dirData.files.map((f) => (
                        <div key={f.name} className="flex items-center gap-2 px-2 py-1.5 text-ui text-content-secondary">
                          <FileText className="h-4 w-4 shrink-0" aria-hidden="true" />
                          <span className="flex-1 truncate">{f.name}</span>
                          <span className="text-caption tabular">{bytes(f.size)}</span>
                        </div>
                      ))}
                      {dirData.folders.length === 0 && dirData.files.length === 0 && (
                        <p className="m-0 py-4 text-center text-caption text-content-secondary">{tr('空目录')}</p>
                      )}
                    </div>
                  ) : null}
                </div>
              </section>
            )}

            {!node.online && (
              <SettingsGroup tone="danger" icon={<AlertTriangle className="h-4 w-4" />} title={tr('危险操作')}>
                <SettingRow
                  label={tr('移除离线机器')}
                  description={tr('从控制台移除此离线机器记录，并自动解除项目中的机器绑定。历史对话记录与磁盘文件不受影响。')}
                >
                  <Button
                    size="sm"
                    variant="danger"
                    onClick={() =>
                      ask(
                        buildRemoveOfflineNodeConfirm(node, state.projects, tr, () => {
                          onUpdated()
                          onClose()
                        }),
                      )
                    }
                  >
                    <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>{tr('移除离线机器')}</span>
                  </Button>
                </SettingRow>
              </SettingsGroup>
            )}
          </div>
        )}
      </Sheet>

      <SignInDialog target={signInTarget} onClose={() => setSignInTarget(null)} onDone={onUpdated} />

      <Dialog
        open={Boolean(prompt)}
        onOpenChange={(o) => { if (!o) setPrompt(null) }}
        title={prompt?.mode === 'create' ? tr('新建子目录') : tr('重命名目录')}
        error={folderErr}
        footer={
          <>
            <Button disabled={folderBusy} onClick={() => setPrompt(null)}>{tr('取消')}</Button>
            <Button variant="primary" disabled={folderBusy} onClick={() => void submitFolder()}>
              {tr('保存')}
            </Button>
          </>
        }
      >
        <Field label={tr('目录名称')}>
          <input
            value={folderName}
            onChange={(e) => setFolderName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                void submitFolder()
              }
            }}
            className={INPUT_CLS}
          />
        </Field>
      </Dialog>

      {node && (
        <FolderBrowserDialog
          open={registerBrowserOpen}
          onOpenChange={setRegisterBrowserOpen}
          node={node}
          initialPath={node.folders[0]}
          mode="register-only"
          onSelectFolder={() => { onUpdated() }}
        />
      )}

      {confirmDialog}
    </>
  )
}
