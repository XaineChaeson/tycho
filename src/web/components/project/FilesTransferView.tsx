import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
  ArrowLeft, ArrowRight, BookmarkCheck, BookText, CornerLeftUp, Download,
  FileText, Folder, FolderGit2, GitBranch, Plus, RefreshCw, SearchCheck, Trash2, Upload,
} from 'lucide-react'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { FileRef, Project, Topic } from '../../../contracts/api.ts'
import { fileUrl } from '../../content.ts'
import { api } from '../../lib/api.ts'
import { useLocale } from '../../lib/i18n-react.ts'
import { navigateProject } from '../../lib/router.ts'
import { sessionStore, useStateSnapshot } from '../../lib/store.ts'
import { AttachmentLightbox } from '../chat/AttachmentLightbox.tsx'
import type { RemoteDirEntry, RemoteFileTarget } from '../chat/remote-file-helpers.ts'
import {
  Button, Checkbox, Collapsible, Dialog, ErrorState, IdChip, LoadingState,
  Lozenge, PageHeader, Select, SettingsGroup, cn, toast,
} from '../ui/index.ts'
import { CODE_BLOCK_CLS, Callout, INPUT_CLS, SimpleTable, bytes, useConfirm } from '../settings/shared.tsx'

type Asset = FileRef & { size: number }
type RemoteDirReply = { node: string; path: string; parent?: string; entries: RemoteDirEntry[]; truncated?: boolean }
type ActivityReply = { branch: string | null; head: string; shallow: boolean; files: Array<{ path: string; index: string; work: string }> }
type Manifest = { branch: string | null; head: string; staged: number; unstaged: number; files: string[]; bytes: number; omitted: number; index: { path: string }[]; work: { path: string }[] }
type CheckpointReply = { exists: boolean; id?: string; sourceNode?: string; sourceCwd?: string; bytes?: number; checkpointAt?: number; manifest?: Manifest }
type TransferRec = {
  id: string; project: string; topic: string; node: string; cwd: string
  state: 'unconfirmed' | 'verified' | 'failed' | 'cancelled'
  target?: string; sourceNode?: string; sourceCwd?: string; targetPath?: string
  reused?: boolean; error?: string; direction?: 'forward' | 'handback'
  createdAt?: number; updatedAt?: number
}
type TransferDialog =
  | { kind: 'tx'; topic: Topic; id: string; manifest: Manifest; useCheckpoint?: boolean; node: string; cwd: string; driver: string }
  | { kind: 'hb'; topic: Topic; rec?: TransferRec; extras: string[]; inPlace: boolean; targetFolder: string; staging: string; driver: string; switchTopic: boolean }

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-1">
      <span className="text-caption font-medium text-content-secondary">{label}</span>
      {children}
    </div>
  )
}

export function FilesTransferView({
  project,
  compact,
  onOpenFile,
}: {
  project: Project
  compact?: boolean
  onOpenFile?: (target: RemoteFileTarget) => void
}) {
  const { tr, trLabel, fmtDate } = useLocale()
  const state = useStateSnapshot()
  const qc = useQueryClient()
  const { ask, dialog: confirmDialog } = useConfirm()
  const fileRef = useRef<HTMLInputElement>(null)
  const topics = state.topics.filter((t) => !t.archived && t.project === project.id)

  const [fileFilter, setFileFilter] = useState('')
  const [uploadStatus, setUploadStatus] = useState('')
  const [lightboxIdx, setLightboxIdx] = useState<number | null>(null)
  const [topicId, setTopicId] = useState(topics[0]?.id ?? '')
  useEffect(() => { if (!topics.some((t) => t.id === topicId)) setTopicId(topics[0]?.id ?? '') }, [project.id, topics.length])

  const [act, setAct] = useState<ActivityReply | null>(null)
  const [actLoad, setActLoad] = useState(false)
  const [actErr, setActErr] = useState<string | null>(null)
  const [extras, setExtras] = useState<string[]>([])
  const [gitBusy, setGitBusy] = useState(false)
  const [dlg, setDlg] = useState<TransferDialog | null>(null)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const [wsOpen, setWsOpen] = useState(false)
  const [wsPath, setWsPath] = useState('')

  const filesQ = useQuery({
    queryKey: ['project-files', project.id],
    queryFn: () => api<Asset[]>(`/api/files?project=${encodeURIComponent(project.id)}`),
  })
  const transfersQ = useQuery({
    queryKey: ['transfers', project.id],
    queryFn: () => api<TransferRec[]>(`/api/transfers?project=${encodeURIComponent(project.id)}&limit=20`),
  })
  const checkpointQ = useQuery({
    queryKey: ['checkpoint', topicId],
    queryFn: () => api<CheckpointReply>(`/api/checkpoint?topic=${encodeURIComponent(topicId)}`),
    enabled: Boolean(topicId),
  })

  const activeTopic = topics.find((t) => t.id === topicId)
  const activeNode = activeTopic ? state.nodes.find((n) => n.id === activeTopic.node) : undefined
  const wsDir = wsPath || activeTopic?.cwd || ''
  useEffect(() => { setWsPath(activeTopic?.cwd ?? '') }, [activeTopic?.id, activeTopic?.cwd])
  const wsFilesQ = useQuery({
    queryKey: ['ws-files', activeTopic?.node ?? '', wsDir, activeTopic?.cwd ?? ''],
    queryFn: () => api<RemoteDirReply>(
      `/api/machines/files?${new URLSearchParams({ node: activeTopic!.node, path: wsDir, cwd: activeTopic!.cwd })}`,
    ),
    enabled: Boolean(wsOpen && activeNode?.online && activeTopic?.node && wsDir),
  })
  const openWorkspaceFile = (path: string, label?: string) => {
    if (!onOpenFile || !activeTopic?.node) return
    onOpenFile({ nodeId: activeTopic.node, nodeName: activeNode?.name, cwd: activeTopic.cwd, path, label })
  }
  const nodeName = (id?: string) => (id ? state.nodes.find((n) => n.id === id)?.name || '?' : '?')
  const changeLabel = (v: string) => ({ M: tr('修改'), A: tr('新增'), D: tr('删除'), T: tr('类型更改'), U: tr('有冲突'), '?': tr('未跟踪') }[v] ?? v)
  const eligibleNodes = (src: Topic) => {
    const par = project.parent ? state.projects.find((p) => p.id === project.parent) : undefined
    return state.nodes.filter((n) => (
      n.online
      && n.id !== src.node
      && n.folders.length > 0
      && n.drivers.length > 0
      && [project, par].every((sc) => !sc?.machines?.length || sc.machines.includes(n.id))
    ))
  }

  const uploadFiles = async (list: File[]) => {
    if (!list.length) return
    let ok = 0
    for (let i = 0; i < list.length; i++) {
      const f = list[i]!
      setUploadStatus(tr('正在上传 {0} / {1}…', i + 1, list.length))
      try {
        await api(`/api/upload?${new URLSearchParams({ project: project.id, name: f.name })}`, f)
        ok++
      } catch (e) {
        toast({ title: `${f.name}: ${(e as Error).message}`, tone: 'danger' })
      }
    }
    if (ok > 0 && ok < list.length) {
      toast({ title: tr('部分文件上传失败（成功 {0} / {1}）', ok, list.length), tone: 'warning' })
    }
    setUploadStatus('')
    await qc.invalidateQueries({ queryKey: ['project-files', project.id] })
  }

  const loadActivity = async () => {
    if (!activeTopic) return
    setActLoad(true); setActErr(null); setExtras([])
    try {
      setAct(await api<ActivityReply>(`/api/activity?topic=${encodeURIComponent(activeTopic.id)}`))
    } catch (e) {
      setActErr((e as Error).message); setAct(null)
    } finally {
      setActLoad(false)
    }
  }

  const runGitAction = async (fn: () => Promise<void>) => {
    setGitBusy(true)
    try { await fn() } catch (e) { toast(e as Error) } finally { setGitBusy(false) }
  }

  const reconcileTransfer = async (id: string, action: 'fail' | 'cancel') => {
    await api('/api/transfer/reconcile', { id, action })
    await qc.invalidateQueries({ queryKey: ['transfers', project.id] })
  }

  const openTx = (source: Topic, id: string, manifest: Manifest, useCheckpoint = false) => {
    const n = eligibleNodes(source)[0]
    setErr(null)
    setDlg({
      kind: 'tx', topic: source, id, manifest, useCheckpoint,
      node: n?.id ?? '', cwd: n?.folders[0] ?? '',
      driver: n?.drivers.some((d) => d.id === source.driver) ? source.driver : (n?.drivers[0]?.id ?? ''),
    })
  }

  const openHb = (copyTopic: Topic, rec: TransferRec | undefined, extraList: string[]) => {
    const origin = copyTopic.from ? state.topics.find((t) => t.id === copyTopic.from) : undefined
    const dest = state.nodes.find((n) => n.id === (rec?.sourceNode || origin?.node || ''))
    const originCwd = rec?.sourceCwd || origin?.cwd || dest?.folders[0] || ''
    setErr(null)
    setDlg({
      kind: 'hb', topic: copyTopic, rec, extras: extraList, inPlace: true,
      targetFolder: originCwd, staging: '', switchTopic: false,
      driver: origin?.driver || copyTopic.driver || dest?.drivers[0]?.id || '',
    })
  }

  const submitDlg = async () => {
    if (!dlg) return
    setBusy(true); setErr(null)
    try {
      if (dlg.kind === 'tx') {
        const next = await api<Topic>('/api/prepare', {
          topic: dlg.topic.id, id: dlg.id, node: dlg.node, cwd: dlg.cwd, driver: dlg.driver,
          ...(dlg.useCheckpoint ? { useCheckpoint: true, reuseCopy: false } : {}),
        })
        setDlg(null)
        await sessionStore.refresh()
        await qc.invalidateQueries({ queryKey: ['transfers', project.id] })
        navigateProject(next.project, next.id, 'chat')
      } else {
        const origin = dlg.topic.from ? state.topics.find((t) => t.id === dlg.topic.from) : undefined
        const destId = dlg.rec?.sourceNode || origin?.node || ''
        const dest = state.nodes.find((n) => n.id === destId)
        const originCwd = dlg.rec?.sourceCwd || origin?.cwd || dest?.folders[0] || ''
        const res = await api<{ topic: Topic; inPlace: boolean }>('/api/handback', {
          topic: dlg.topic.id, node: destId || undefined,
          cwd: dlg.inPlace ? originCwd : dlg.targetFolder,
          stagingCwd: dlg.inPlace && dlg.staging ? dlg.staging : undefined,
          driver: dlg.driver || undefined, switchTopic: dlg.switchTopic,
          inPlace: dlg.inPlace, files: dlg.extras.length ? dlg.extras : undefined,
        })
        setDlg(null)
        toast({ title: res.inPlace ? tr('已原位带回原工作区') : tr('已带回工作区副本'), tone: 'success' })
        await sessionStore.refresh()
        await qc.invalidateQueries({ queryKey: ['transfers', project.id] })
        navigateProject(res.topic.project, res.topic.id, 'chat')
      }
    } catch (e) {
      setErr((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  const filteredFiles = (filesQ.data ?? []).filter((f) => f.name.toLowerCase().includes(fileFilter.trim().toLowerCase()))
  const matchTx = activeTopic
    ? (transfersQ.data ?? []).find((x) => x.target === activeTopic.id && x.state === 'verified' && x.direction !== 'handback')
    : undefined
  const hbDest = dlg?.kind === 'hb'
    ? state.nodes.find((n) => n.id === (dlg.rec?.sourceNode || (dlg.topic.from ? state.topics.find((t) => t.id === dlg.topic.from)?.node : '') || ''))
    : undefined
  const dlgDisabled = busy || (dlg?.kind === 'tx' ? !dlg.node : !hbDest || !hbDest.online || !hbDest.drivers.length)

  return (
    <div className={cn('@container mx-auto w-full max-w-[1040px]', compact ? 'px-3 py-4' : 'px-4 py-6 sm:px-6')}>
      <div className="grid grid-cols-1 gap-5 @[760px]:grid-cols-2">
        <div className="flex min-w-0 flex-col gap-4">
          <PageHeader
            title={tr('项目文件')}
            subtitle={project.name}
            actions={
              <>
                <input
                  ref={fileRef}
                  type="file"
                  multiple
                  hidden
                  onChange={(e) => { const list = Array.from(e.target.files || []); e.target.value = ''; void uploadFiles(list) }}
                />
                <Button size="sm" variant="primary" disabled={Boolean(uploadStatus)} onClick={() => fileRef.current?.click()}>
                  <Upload className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>{tr('上传文件')}</span>
                </Button>
              </>
            }
          />
          <div className="flex items-center gap-2">
            <input
              value={fileFilter}
              onChange={(e) => setFileFilter(e.target.value)}
              aria-label={tr('按文件名筛选')}
              placeholder={tr('按文件名筛选')}
              className={INPUT_CLS + ' flex-1'}
            />
            <span className="shrink-0 text-caption text-content-secondary tabular">
              {uploadStatus || `${filteredFiles.length}${tr(' 个文件')}`}
            </span>
          </div>
          {filesQ.isLoading ? (
            <LoadingState />
          ) : filesQ.error ? (
            <ErrorState message={(filesQ.error as Error).message} onRetry={() => void filesQ.refetch()} />
          ) : (
            <SimpleTable
              label={tr('项目文件')}
              empty={tr('没有匹配的文件。')}
              headers={[{ label: tr('文件名') }, { label: tr('大小'), align: 'right' }, { label: tr('操作'), align: 'right' }]}
              rows={filteredFiles.map((f, idx) => ({
                key: f.path,
                cells: [
                  <span className="font-medium text-content break-all">{f.name}</span>,
                  <span className="text-caption text-content-secondary tabular">{bytes(f.size)}</span>,
                  <div className="flex items-center justify-end gap-1">
                    <Button size="sm" onClick={() => setLightboxIdx(idx)}>
                      <BookText className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>{tr('预览')}</span>
                    </Button>
                    <a
                      href={fileUrl(f)}
                      download={f.name}
                      aria-label={tr('下载')}
                      className="inline-flex min-h-[var(--control-sm)] [@media(pointer:coarse)]:min-h-[var(--control-touch)] [@media(pointer:coarse)]:min-w-[var(--control-touch)] items-center justify-center rounded-control border border-border bg-card px-2 text-caption text-content no-underline hover:bg-hover"
                    >
                      <Download className="h-3.5 w-3.5" aria-hidden="true" />
                    </a>
                    <Button
                      size="sm"
                      variant="danger"
                      aria-label={tr('删除文件')}
                      onClick={() => ask({
                        title: tr('确认删除文件'),
                        desc: tr('删除「{0}」？此操作不可撤销。', f.name),
                        label: tr('删除文件'),
                        danger: true,
                        run: async () => {
                          await api('/api/file/delete', { project: project.id, path: f.path })
                          toast({ title: tr('已删除文件'), tone: 'success' })
                          await qc.invalidateQueries({ queryKey: ['project-files', project.id] })
                        },
                      })}
                    >
                      <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                    </Button>
                  </div>,
                ],
              }))}
            />
          )}
        </div>

        <div className="flex min-w-0 flex-col gap-4">
          <SettingsGroup
            icon={<FolderGit2 className="h-4 w-4" />}
            title={tr('Git 工作区')}
            actions={
              <Button size="sm" disabled={!activeTopic || actLoad} onClick={() => void loadActivity()}>
                <RefreshCw className={actLoad ? 'h-3.5 w-3.5 animate-spin motion-reduce:animate-none' : 'h-3.5 w-3.5'} aria-hidden="true" />
                <span>{tr('查看改动')}</span>
              </Button>
            }
          >
            <div className="flex flex-col gap-3 p-4">
              {topics.length === 0 ? (
                <p className="m-0 text-caption text-content-secondary">{tr('项目话题绑定 Git 仓库后，可查看改动并传送独立副本。')}</p>
              ) : (
                <>
                  <Select
                    ariaLabel={tr('查看改动的话题')}
                    value={topicId}
                    options={topics.map((t) => ({ value: t.id, label: t.name, description: t.cwd }))}
                    onValueChange={(val) => { setTopicId(val); setAct(null); setActErr(null); setExtras([]) }}
                  />
                  {actLoad ? (
                    <LoadingState label={tr('正在读取执行机上的 Git 状态…')} />
                  ) : actErr ? (
                    <ErrorState message={actErr} onRetry={() => void loadActivity()} />
                  ) : act && activeTopic && (
                    <div className="flex flex-col gap-2.5">
                      <div className="flex flex-wrap items-center justify-between gap-2 text-ui">
                        <span className="inline-flex items-center gap-1.5 font-medium text-content">
                          <GitBranch className="h-4 w-4" aria-hidden="true" />
                          <span>{act.branch ?? tr('分离头')}</span>
                        </span>
                        <code className="font-code text-caption text-content-secondary">{act.head.slice(0, 10)}</code>
                      </div>
                      {act.files.length === 0 ? (
                        <p className="m-0 text-caption text-content-secondary">{tr('工作区与当前提交一致。')}</p>
                      ) : (
                        <div className="flex max-h-56 flex-col gap-1 overflow-y-auto">
                          {act.files.map((f) => {
                            const untracked = f.index === '?'
                            const info = untracked
                              ? tr('未跟踪')
                              : [
                                f.index !== ' ' && `${tr('暂存')}${changeLabel(f.index)}`,
                                f.work !== ' ' && `${tr('工作区')}${changeLabel(f.work)}`,
                              ].filter(Boolean).join(' · ')
                            return (
                              <div key={f.path} className="flex items-center justify-between gap-2 rounded-control px-1.5 py-1 text-caption hover:bg-hover">
                                <span className="inline-flex min-w-0 flex-1 items-center gap-2">
                                  {untracked && (
                                    <Checkbox
                                      checked={extras.includes(f.path)}
                                      ariaLabel={tr('携带 ') + f.path}
                                      onCheckedChange={(checked) => setExtras((p) => (
                                        checked ? [...p, f.path] : p.filter((x) => x !== f.path)
                                      ))}
                                    />
                                  )}
                                  {onOpenFile && activeTopic.node ? (
                                    <button
                                      type="button"
                                      title={f.path}
                                      onClick={() => openWorkspaceFile(f.path)}
                                      className="min-w-0 flex-1 truncate rounded-chip text-left font-code text-content hover:text-accent hover:underline cursor-pointer [@media(pointer:coarse)]:min-h-[var(--control-touch)]"
                                    >
                                      {f.path}
                                    </button>
                                  ) : (
                                    <code className="truncate font-code text-content">{f.path}</code>
                                  )}
                                </span>
                                <Lozenge tone={untracked ? 'info' : 'neutral'}>{info}</Lozenge>
                              </div>
                            )
                          })}
                        </div>
                      )}
                      <div className="flex flex-wrap items-center gap-2">
                        <Button
                          size="sm"
                          variant="primary"
                          disabled={act.shallow || gitBusy}
                          onClick={() => void runGitAction(async () => {
                            const snap = await api<{ id: string; manifest: Manifest }>('/api/capture', { topic: activeTopic.id, files: extras })
                            openTx(activeTopic, snap.id, snap.manifest, false)
                          })}
                        >
                          <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                          <span>{tr('生成移交清单')}</span>
                        </Button>
                        <Button
                          size="sm"
                          disabled={act.shallow || gitBusy}
                          onClick={() => void runGitAction(async () => {
                            await api('/api/checkpoint', { topic: activeTopic.id, files: extras })
                            toast({ title: tr('已创建检查点'), tone: 'success' })
                            await qc.invalidateQueries({ queryKey: ['checkpoint', activeTopic.id] })
                          })}
                        >
                          <BookmarkCheck className="h-3.5 w-3.5" aria-hidden="true" />
                          <span>{tr('创建检查点')}</span>
                        </Button>
                        {(matchTx || activeTopic.from) && (
                          <Button size="sm" onClick={() => openHb(activeTopic, matchTx, extras)}>
                            <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
                            <span>{tr('带回原工作区')}</span>
                          </Button>
                        )}
                      </div>
                    </div>
                  )}
                </>
              )}
            </div>
          </SettingsGroup>

          {activeTopic && activeNode?.online && activeTopic.cwd && (
            <Collapsible
              variant="card"
              open={wsOpen}
              onOpenChange={setWsOpen}
              title={trLabel(undefined, '工作区文件浏览')}
              description={`${activeNode.name} · ${activeTopic.cwd}`}
            >
              <div className="flex flex-col gap-2">
                <div className="flex items-center gap-1.5">
                  <Button
                    size="sm"
                    disabled={!wsFilesQ.data?.parent || wsFilesQ.isFetching}
                    aria-label={tr('上级目录')}
                    title={tr('上级目录')}
                    onClick={() => { if (wsFilesQ.data?.parent) setWsPath(wsFilesQ.data.parent) }}
                  >
                    <CornerLeftUp className="h-3.5 w-3.5" aria-hidden="true" />
                  </Button>
                  <code translate="no" className="min-w-0 flex-1 truncate font-code text-caption text-content-secondary">
                    {wsFilesQ.data?.path || wsDir}
                  </code>
                  <Button
                    size="sm"
                    disabled={wsFilesQ.isFetching}
                    aria-label={tr('刷新')}
                    title={tr('刷新')}
                    onClick={() => void wsFilesQ.refetch()}
                  >
                    <RefreshCw className={cn('h-3.5 w-3.5', wsFilesQ.isFetching && 'animate-spin motion-reduce:animate-none')} aria-hidden="true" />
                  </Button>
                </div>
                {wsFilesQ.isLoading ? (
                  <LoadingState />
                ) : wsFilesQ.error ? (
                  <ErrorState message={(wsFilesQ.error as Error).message} onRetry={() => void wsFilesQ.refetch()} />
                ) : (wsFilesQ.data?.entries.length ?? 0) === 0 ? (
                  <p className="m-0 py-2 text-caption text-content-secondary">{tr('空目录')}</p>
                ) : (
                  <div className="flex max-h-64 flex-col gap-0.5 overflow-y-auto">
                    {wsFilesQ.data!.entries.map((ent) => (
                      <button
                        key={ent.path}
                        type="button"
                        title={ent.path}
                        onClick={() => (ent.kind === 'directory' ? setWsPath(ent.path) : openWorkspaceFile(ent.path, ent.name))}
                        className="flex min-h-[var(--control-sm)] [@media(pointer:coarse)]:min-h-[var(--control-touch)] items-center justify-between gap-2 rounded-control px-2 py-1 text-left text-caption text-content hover:bg-hover transition-[background-color] duration-[var(--duration-fast)] ease-ui cursor-pointer"
                      >
                        <span className="inline-flex min-w-0 flex-1 items-center gap-2">
                          {ent.kind === 'directory' ? (
                            <Folder className="h-3.5 w-3.5 shrink-0 text-accent" aria-hidden="true" />
                          ) : (
                            <FileText className="h-3.5 w-3.5 shrink-0 text-content-secondary" aria-hidden="true" />
                          )}
                          <span translate="no" className="truncate font-code">{ent.name}</span>
                        </span>
                        {ent.kind === 'file' && (
                          <span className="shrink-0 text-micro text-content-tertiary tabular">{bytes(ent.size)}</span>
                        )}
                      </button>
                    ))}
                  </div>
                )}
                {wsFilesQ.data?.truncated && (
                  <p className="m-0 text-micro text-content-tertiary">{trLabel(undefined, '目录项过多，仅显示前 1000 项')}</p>
                )}
              </div>
            </Collapsible>
          )}

          {activeTopic && (
            <SettingsGroup title={tr('离线检查点')}>
              <div className="flex flex-col gap-2 p-4">
                {checkpointQ.isLoading ? (
                  <LoadingState />
                ) : checkpointQ.error ? (
                  <ErrorState message={(checkpointQ.error as Error).message} onRetry={() => void checkpointQ.refetch()} />
                ) : checkpointQ.data?.exists && checkpointQ.data.manifest && checkpointQ.data.id ? (
                  <>
                    <div className="flex flex-wrap items-center justify-between gap-2 text-caption text-content-secondary tabular">
                      <span>{`${checkpointQ.data.checkpointAt ? fmtDate(checkpointQ.data.checkpointAt) : ''} · ${bytes(checkpointQ.data.bytes ?? 0)}`}</span>
                      <Lozenge tone="info">{checkpointQ.data.manifest.branch ?? tr('分离头')}</Lozenge>
                    </div>
                    {checkpointQ.data.sourceCwd && (
                      <code className="truncate font-code text-caption text-content">
                        {`${nodeName(checkpointQ.data.sourceNode)}:${checkpointQ.data.sourceCwd}`}
                      </code>
                    )}
                    <div>
                      <Button size="sm" variant="primary" onClick={() => openTx(activeTopic, checkpointQ.data!.id!, checkpointQ.data!.manifest!, true)}>
                        <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>{tr('使用检查点离线移交')}</span>
                      </Button>
                    </div>
                  </>
                ) : (
                  <p className="m-0 text-caption text-content-secondary">{tr('暂无离线检查点')}</p>
                )}
              </div>
            </SettingsGroup>
          )}
        </div>

        {transfersQ.error ? (
          <div className="@[760px]:col-span-2">
            <ErrorState message={(transfersQ.error as Error).message} onRetry={() => void transfersQ.refetch()} />
          </div>
        ) : (transfersQ.data?.length ?? 0) > 0 && (
          <SettingsGroup title={tr('最近移交与副本')} className="min-w-0 @[760px]:col-span-2">
            <SimpleTable
              flush
              label={tr('最近移交与副本')}
              headers={[{ label: tr('类型') }, { label: tr('路径') }, { label: tr('状态') }, { label: tr('操作'), align: 'right' }]}
              rows={(transfersQ.data ?? []).map((rec) => {
                const copy = rec.target ? state.topics.find((t) => t.id === rec.target && !t.archived) : undefined
                const tone = rec.state === 'verified' ? 'success' : rec.state === 'unconfirmed' ? 'warning' : rec.state === 'failed' ? 'danger' : 'neutral'
                const label = rec.state === 'verified' ? tr('已校验') : rec.state === 'unconfirmed' ? tr('待确认') : rec.state === 'failed' ? tr('失败') : tr('已取消')
                return {
                  key: rec.id,
                  cells: [
                    <div className="flex flex-col gap-1">
                      <span className="font-medium text-content">{rec.direction === 'handback' ? tr('回传') : tr('副本移交')}</span>
                      <IdChip id={rec.id} />
                    </div>,
                    <div className="flex flex-col gap-0.5">
                      <code className="font-code text-caption break-all">
                        {`${nodeName(rec.sourceNode)}:${rec.sourceCwd || '?'} → ${nodeName(rec.node)}:${rec.targetPath || rec.cwd}`}
                      </code>
                      <span className="text-caption text-content-secondary tabular">
                        {[rec.updatedAt || rec.createdAt ? fmtDate((rec.updatedAt || rec.createdAt)!) : '', rec.reused ? tr('复用副本') : '', rec.error || ''].filter(Boolean).join(' · ')}
                      </span>
                    </div>,
                    <Lozenge tone={tone}>{label}</Lozenge>,
                    <div className="flex flex-wrap items-center justify-end gap-1">
                      {copy && <Button size="sm" onClick={() => navigateProject(copy.project, copy.id, 'chat')}>{tr('打开话题')}</Button>}
                      {rec.state === 'verified' && rec.direction !== 'handback' && copy && (
                        <Button size="sm" variant="primary" onClick={() => openHb(copy, rec, [])}>
                          <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
                          <span>{tr('带回原工作区')}</span>
                        </Button>
                      )}
                      {rec.state === 'unconfirmed' && (
                        <>
                          <Button
                            size="sm"
                            onClick={async () => {
                              try {
                                const r = await api<{ probe?: { error?: string; candidateFolders?: string[] } }>('/api/transfer/reconcile', { id: rec.id, action: 'check' })
                                toast(
                                  r?.probe?.error
                                  || (r?.probe?.candidateFolders?.length
                                    ? tr('目标目录发现候选副本：{0}', r.probe.candidateFolders.join(', '))
                                    : tr('已核对移交状态')),
                                )
                                await qc.invalidateQueries({ queryKey: ['transfers', project.id] })
                              } catch (e) {
                                toast(e as Error)
                              }
                            }}
                          >
                            <SearchCheck className="h-3.5 w-3.5" aria-hidden="true" />
                            <span>{tr('核对状态')}</span>
                          </Button>
                          <Button
                            size="sm"
                            variant="danger"
                            onClick={() => ask({
                              title: tr('确认标记移交失败'),
                              desc: tr('将这条未确认移交标记为失败？标记后将不再阻塞维护暂停。'),
                              label: tr('标记失败'),
                              danger: true,
                              run: () => reconcileTransfer(rec.id, 'fail'),
                            })}
                          >
                            {tr('标记失败')}
                          </Button>
                          <Button
                            size="sm"
                            onClick={() => ask({
                              title: tr('确认取消未确认移交'),
                              desc: tr('取消这条未确认移交？目标目录不会被自动删除。'),
                              label: tr('取消移交'),
                              danger: true,
                              run: () => reconcileTransfer(rec.id, 'cancel'),
                            })}
                          >
                            {tr('取消移交')}
                          </Button>
                        </>
                      )}
                    </div>,
                  ],
                }
              })}
            />
          </SettingsGroup>
        )}
      </div>

      <AttachmentLightbox
        files={filteredFiles}
        initialIndex={lightboxIdx ?? 0}
        open={lightboxIdx !== null}
        onOpenChange={(o) => { if (!o) setLightboxIdx(null) }}
      />

      <Dialog
        open={Boolean(dlg)}
        onOpenChange={(o) => { if (!o) setDlg(null) }}
        title={dlg?.kind === 'tx' ? tr('确认传送工作区') : tr('确认带回原工作区')}
        error={err}
        footer={
          <>
            <Button disabled={busy} onClick={() => setDlg(null)}>{tr('取消')}</Button>
            <Button variant="primary" disabled={dlgDisabled} onClick={() => void submitDlg()}>
              {dlg?.kind === 'tx' ? tr('确认创建独立副本') : tr('确认带回')}
            </Button>
          </>
        }
      >
        {dlg?.kind === 'tx' && (() => {
          const targets = eligibleNodes(dlg.topic)
          const sel = targets.find((n) => n.id === dlg.node)
          const m = dlg.manifest
          return (
            <div className="flex flex-col gap-3">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-medium text-content">{`${dlg.topic.name} · ${m.branch ?? tr('分离头')}`}</span>
                <code className="font-code text-caption">{m.head.slice(0, 10)}</code>
              </div>
              <p className="m-0 text-caption text-content-secondary tabular">
                {tr(
                  '包含所选提交的全部 Git 历史、{0} 项暂存和 {1} 项未暂存改动、{2} 个额外文件，共 {3} MiB。未选的 {4} 个文件不会传送。',
                  m.staged,
                  m.unstaged,
                  m.files.length,
                  (m.bytes / 1048576).toFixed(2),
                  m.omitted,
                )}
              </p>
              <Collapsible title={tr('查看本次改动和校验编号')} variant="inline">
                <div className="flex flex-col gap-2">
                  <IdChip id={dlg.id} prefix={tr('移交编号')} />
                  <pre className={CODE_BLOCK_CLS}>
                    {[
                      ...m.index.map((i) => `${tr('暂存 ')}${i.path}`),
                      ...m.work.map((i) => `${m.files.includes(i.path) ? tr('额外文件 ') : tr('工作区 ')}${i.path}`),
                    ].join('\n') || tr('工作区与当前提交一致。')}
                  </pre>
                </div>
              </Collapsible>
              {targets.length === 0 ? (
                <Callout tone="warning"><span>{tr('尚无已登记工作目录的其他在线机器。')}</span></Callout>
              ) : (
                <>
                  <Field label={tr('目标机器')}>
                    <Select
                      ariaLabel={tr('目标机器')}
                      value={dlg.node}
                      options={targets.map((n) => ({ value: n.id, label: n.name, statusDot: 'online' }))}
                      onValueChange={(val) => {
                        const n = targets.find((x) => x.id === val)
                        setDlg((p) => (p?.kind === 'tx' && n ? { ...p, node: n.id, cwd: n.folders[0] ?? '', driver: n.drivers[0]?.id ?? '' } : p))
                      }}
                    />
                  </Field>
                  <Field label={tr('目标父目录')}>
                    <Select
                      ariaLabel={tr('目标父目录')}
                      value={dlg.cwd}
                      options={(sel?.folders ?? []).map((f) => ({ value: f, label: f, mono: true }))}
                      onValueChange={(val) => setDlg((p) => (p?.kind === 'tx' ? { ...p, cwd: val } : p))}
                    />
                  </Field>
                  <Field label={tr('原生工具')}>
                    <Select
                      ariaLabel={tr('原生工具')}
                      value={dlg.driver}
                      options={(sel?.drivers ?? []).map((d) => ({ value: d.id, label: d.label }))}
                      onValueChange={(val) => setDlg((p) => (p?.kind === 'tx' ? { ...p, driver: val } : p))}
                    />
                  </Field>
                </>
              )}
            </div>
          )
        })()}

        {dlg?.kind === 'hb' && (() => {
          const origin = dlg.topic.from ? state.topics.find((t) => t.id === dlg.topic.from) : undefined
          const originCwd = dlg.rec?.sourceCwd || origin?.cwd || hbDest?.folders[0] || ''
          const folders = hbDest ? [...new Set([originCwd, ...hbDest.folders].filter(Boolean))] : originCwd ? [originCwd] : []
          return (
            <div className="flex flex-col gap-3">
              <div className="font-medium text-content">{`${dlg.topic.name} → ${hbDest?.name || '?'} · ${originCwd}`}</div>
              <Checkbox
                checked={dlg.inPlace}
                onCheckedChange={(checked) => setDlg((p) => (p?.kind === 'hb' ? { ...p, inPlace: checked } : p))}
                label={tr('原位应用回原工作目录（未改动时直接合并）')}
              />
              {!dlg.inPlace ? (
                <Field label={tr('原目标目录')}>
                  <Select
                    ariaLabel={tr('原目标目录')}
                    value={dlg.targetFolder}
                    options={folders.map((f) => ({ value: f, label: f, mono: true }))}
                    onValueChange={(val) => setDlg((p) => (p?.kind === 'hb' ? { ...p, targetFolder: val } : p))}
                  />
                </Field>
              ) : (
                <Field label={tr('暂存目录（可选，原目录有改动时使用）')}>
                  <Select
                    ariaLabel={tr('暂存目录（可选，原目录有改动时使用）')}
                    value={dlg.staging}
                    options={[{ value: '', label: tr('不指定暂存目录') }, ...folders.map((f) => ({ value: f, label: f, mono: true }))]}
                    onValueChange={(val) => setDlg((p) => (p?.kind === 'hb' ? { ...p, staging: val } : p))}
                  />
                </Field>
              )}
              {(hbDest?.drivers.length ?? 0) > 0 && (
                <Field label={tr('原生工具')}>
                  <Select
                    ariaLabel={tr('原生工具')}
                    value={dlg.driver}
                    options={hbDest!.drivers.map((d) => ({ value: d.id, label: d.label }))}
                    onValueChange={(val) => setDlg((p) => (p?.kind === 'hb' ? { ...p, driver: val } : p))}
                  />
                </Field>
              )}
              <Checkbox
                checked={dlg.switchTopic}
                onCheckedChange={(checked) => setDlg((p) => (p?.kind === 'hb' ? { ...p, switchTopic: checked } : p))}
                label={tr('带回后切换当前话题到原工作区')}
              />
              {(!hbDest || !hbDest.online || !hbDest.drivers.length) && (
                <Callout tone="warning"><span>{tr('原工作区机器离线，无法带回。')}</span></Callout>
              )}
            </div>
          )
        })()}
      </Dialog>

      {confirmDialog}
    </div>
  )
}
