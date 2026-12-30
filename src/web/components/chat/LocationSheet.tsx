import { Check, Copy, Monitor, RefreshCw, Terminal } from 'lucide-react'
import { useEffect, useState } from 'react'
import type { Machine, Project, ThreadPreview, ThreadSummary, Topic } from '../../../contracts/api.ts'
import { api } from '../../lib/api.ts'
import { matchDriver } from '../../lib/capabilities.ts'
import { useLocale } from '../../lib/i18n-react.ts'
import { navigateSettings } from '../../lib/router.ts'
import { copyText } from '../../lib/ui-helpers.ts'
import { Button, FolderPickerField, INPUT_CLS, Lozenge, Select, Sheet, cn } from '../ui/index.ts'
import { buildNativeTakeoverInfo } from './remote-file-helpers.ts'

export type LocationDraft = { node: string; driver: string; cwd: string }
export type PriorHint = { ref?: string; node?: string; cwd?: string; driver?: string }

export function LocationSheet({
  open, onOpenChange, project, topic, eligibleNodes, initialEnv, prefill, autoSend,
  threadId: propThreadId, driverId: propDriverId,
  onApplyDraftOnly, onBindOrCreateTopic,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  project: Project
  topic?: Topic
  eligibleNodes: Machine[]
  initialEnv: { node?: Machine; driver?: { id: string }; cwd?: string }
  prefill?: PriorHint
  autoSend?: boolean
  threadId?: string
  driverId?: string
  onApplyDraftOnly: (env: LocationDraft) => void
  onBindOrCreateTopic: (opts: { asNew: boolean; node: string; driver: string; cwd: string; thread: string }) => Promise<void>
}) {
  const { tr, trLabel, fmtDate } = useLocale()
  const [nodeId, setNodeId] = useState('')
  const [driverId, setDriverId] = useState('')
  const [cwd, setCwd] = useState('')
  const [threadId, setThreadId] = useState('')
  const [threads, setThreads] = useState<ThreadSummary[]>([])
  const [loadingThreads, setLoadingThreads] = useState(false)
  const [preview, setPreview] = useState<ThreadPreview | null>(null)
  const [loadingPreview, setLoadingPreview] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [copiedCmd, setCopiedCmd] = useState<'main' | 'alt' | null>(null)

  useEffect(() => {
    if (!open) return
    const pickNode = eligibleNodes.find((n) => n.id === (prefill?.node || topic?.node || initialEnv.node?.id || project.node)) ?? eligibleNodes[0]
    const pickDrv = matchDriver(pickNode, prefill?.driver || topic?.driver || initialEnv.driver?.id || project.driver) ?? pickNode?.drivers[0]
    const wantedCwd = prefill?.cwd || topic?.cwd || initialEnv.cwd || project.cwd
    setNodeId(pickNode?.id ?? '')
    setDriverId(pickDrv?.id ?? '')
    setCwd(pickNode?.folders.find((f) => f === wantedCwd || f.toLowerCase() === (wantedCwd || '').toLowerCase()) ?? pickNode?.folders[0] ?? '')
    setThreadId(prefill?.ref || '')
    setPreview(null)
    setError(null)
  }, [open, project.id, topic?.id, prefill?.ref])

  const machine = eligibleNodes.find((n) => n.id === nodeId)
  const driver = machine?.drivers.find((d) => d.id === driverId)
  const fallbackThread = (propThreadId || topic?.thread || '').trim()
  const usingTopicThread = !threadId.trim() && Boolean(fallbackThread)
  const takeoverThread = threadId.trim() || fallbackThread
  const takeoverDriver = usingTopicThread
    ? (topic?.driver || propDriverId || driverId || '')
    : (driverId || propDriverId || '')
  const takeoverMachine = usingTopicThread && topic?.node
    ? (eligibleNodes.find((n) => n.id === topic.node) ?? machine)
    : machine
  const takeoverDriverObj = takeoverMachine?.drivers.find((d) => d.id === takeoverDriver)
  const takeoverInfo = takeoverThread && takeoverDriver
    ? buildNativeTakeoverInfo(takeoverDriverObj?.adapter || takeoverDriver, takeoverThread, takeoverMachine?.name)
    : null

  const copyTakeover = async (cmd: string, which: 'main' | 'alt') => {
    if (await copyText(cmd, '')) {
      setCopiedCmd(which)
      window.setTimeout(() => setCopiedCmd((cur) => (cur === which ? null : cur)), 1500)
    }
  }

  const loadThreads = async (m: Machine | undefined, dId: string, dir: string) => {
    if (!m?.online || !dId) { setThreads([]); return }
    setLoadingThreads(true)
    try {
      const res = await api<{ threads: ThreadSummary[] }>('/api/threads', {
        node: m.id,
        driver: dId,
        cwd: dir || undefined,
        limit: 20,
      })
      setThreads(res.threads ?? [])
    } catch {
      setThreads([])
    } finally {
      setLoadingThreads(false)
    }
  }

  const loadPreview = async (tid: string) => {
    const clean = tid.trim()
    if (!clean || !machine?.online || !driverId) { setPreview(null); return }
    setLoadingPreview(true)
    try {
      const res = await api<{ preview: ThreadPreview | null }>('/api/thread/preview', {
        node: machine.id,
        driver: driverId,
        threadId: clean,
        cwd: cwd || undefined,
        limit: 6,
      })
      setPreview(res.preview ?? null)
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setLoadingPreview(false)
    }
  }

  useEffect(() => {
    if (open && machine && driverId) {
      void loadThreads(machine, driverId, cwd)
      if (prefill?.ref) void loadPreview(prefill.ref)
    }
  }, [open, nodeId, driverId, cwd, prefill?.ref])

  const submit = async (asNew: boolean) => {
    if (!machine || !driver || !cwd) return
    setError(null)
    const cleanThread = threadId.trim()
    if (!topic && !cleanThread && !autoSend) {
      onApplyDraftOnly({ node: machine.id, driver: driver.id, cwd })
      onOpenChange(false)
      return
    }
    setSaving(true)
    try {
      await onBindOrCreateTopic({ asNew, node: machine.id, driver: driver.id, cwd, thread: cleanThread })
      onOpenChange(false)
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setSaving(false)
    }
  }

  const warnText = !eligibleNodes.length
    ? tr('还没有执行机器。')
    : !driver
      ? tr('这台机器没有可用工具。')
      : !cwd
        ? tr('这台机器没有登记工作目录。')
        : driver.login === false
          ? tr('请先在该机器上登录。')
          : !machine?.online
            ? tr('该机器当前离线，新消息将排队。')
            : ''

  return (
    <Sheet
      open={open}
      onOpenChange={onOpenChange}
      title={tr('选择执行环境')}
      description={tr('可接续本机已有的原生线程。当前对话与草稿将保留，运行中的回合不受影响。')}
      error={error}
      footer={
        <>
          <Button variant="ghost" onClick={() => { onOpenChange(false); navigateSettings('nodes') }}>
            <Monitor className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{driver?.login === false ? tr('前往登录') : tr('节点与工具')}</span>
          </Button>
          <span className="flex-1" />
          <Button disabled={saving} onClick={() => onOpenChange(false)}>{tr('取消')}</Button>
          {topic && (
            <Button disabled={saving || !driver || !cwd} onClick={() => void submit(true)}>
              {tr('打开新对话')}
            </Button>
          )}
          <Button variant="primary" disabled={saving || !driver || !cwd} onClick={() => void submit(!topic)}>
            {topic ? tr('重新绑定当前话题') : tr('确定')}
          </Button>
        </>
      }
    >
      {!eligibleNodes.length ? (
        <div className="flex flex-col gap-3 text-ui text-content-secondary">
          <p className="m-0">{tr('还没有执行机器。')}</p>
          <Button variant="primary" onClick={() => { onOpenChange(false); navigateSettings('nodes') }}>
            {tr('接入机器')}
          </Button>
        </div>
      ) : (
        <div className="flex flex-col gap-3 text-ui">
          <div className="flex flex-col gap-1">
            <span className="text-caption font-medium text-content-secondary">{tr('执行机器')}</span>
            <Select
              ariaLabel={tr('执行机器')}
              value={nodeId}
              options={eligibleNodes.map((n) => ({
                value: n.id,
                label: n.name,
                description: n.online ? undefined : tr('离线'),
                statusDot: n.online ? 'online' : 'offline',
              }))}
              onValueChange={(nextId) => {
                const nextM = eligibleNodes.find((n) => n.id === nextId)
                setNodeId(nextId)
                setDriverId((matchDriver(nextM, driverId) ?? nextM?.drivers[0])?.id ?? '')
                setCwd(nextM?.folders[0] ?? '')
                setThreadId('')
                setPreview(null)
              }}
            />
          </div>

          <div className="flex flex-col gap-1">
            <span className="text-caption font-medium text-content-secondary">{tr('Harness 与账号')}</span>
            <Select
              ariaLabel={tr('Harness 与账号')}
              value={driverId}
              disabled={!machine?.drivers.length}
              options={(machine?.drivers ?? []).map((d) => ({
                value: d.id,
                label: d.label,
                description: d.account || undefined,
                statusDot: d.login === false ? 'warning' : d.login === true ? 'online' : undefined,
              }))}
              onValueChange={setDriverId}
            />
          </div>

          <div className="flex flex-col gap-1">
            <span className="text-caption font-medium text-content-secondary">{tr('工作目录')}</span>
            <FolderPickerField
              node={machine}
              value={cwd}
              onChange={setCwd}
              ariaLabel={tr('工作目录')}
            />
          </div>

          <div className="flex flex-col gap-1">
            <span className="text-caption font-medium text-content-secondary">{tr('原生线程编号（可选）')}</span>
            <div className="flex items-center gap-1.5">
              <input
                name="threadId"
                spellCheck={false}
                value={threadId}
                autoComplete="off"
                aria-label={tr('原生线程编号（可选）')}
                placeholder={tr('留空会新建原生会话')}
                onChange={(e) => setThreadId(e.target.value)}
                className={cn(INPUT_CLS, 'min-w-0 flex-1')}
              />
              <Button disabled={!machine?.online || !driverId || !threadId.trim() || loadingPreview} onClick={() => void loadPreview(threadId)}>
                {tr('预览线程')}
              </Button>
              <Button
                size="icon"
                aria-label={tr('读取原线程')}
                disabled={!machine?.online || !driverId || loadingThreads}
                onClick={() => void loadThreads(machine, driverId, cwd)}
              >
                <RefreshCw className={cn('h-3.5 w-3.5', loadingThreads && 'animate-spin motion-reduce:animate-none')} aria-hidden="true" />
              </Button>
            </div>
          </div>

          {warnText && (
            <p className="m-0 rounded-control border border-status-warning-stroke bg-status-warning-bg px-3 py-2 text-caption text-status-warning-fg">{warnText}</p>
          )}

          {takeoverInfo && (
            <section
              aria-label={trLabel(undefined, '原生端接管')}
              className="flex flex-col gap-2 rounded-card border border-border-subtle bg-rail p-3"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 text-caption font-semibold text-content">
                  <Terminal className="h-3.5 w-3.5 shrink-0 text-content-secondary" aria-hidden="true" />
                  <span>{trLabel(undefined, '原生端接管')}</span>
                </span>
                {takeoverMachine?.name && (
                  <span className="truncate text-micro text-content-tertiary">{takeoverMachine.name}</span>
                )}
              </div>
              <div className="flex items-center gap-1.5">
                <code
                  translate="no"
                  className="min-w-0 flex-1 overflow-x-auto whitespace-nowrap rounded-control border border-border-subtle bg-code px-2.5 py-1.5 font-code text-caption text-content"
                >
                  {takeoverInfo.command}
                </code>
                <Button size="sm" onClick={() => void copyTakeover(takeoverInfo.command, 'main')}>
                  {copiedCmd === 'main' ? (
                    <Check className="h-3.5 w-3.5 text-status-success-fg" aria-hidden="true" />
                  ) : (
                    <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                  )}
                  <span>{copiedCmd === 'main' ? tr('已复制') : tr('复制')}</span>
                </Button>
              </div>
              {takeoverInfo.altCommand && (
                <div className="flex flex-wrap items-center gap-1.5">
                  <Button size="sm" variant="ghost" onClick={() => void copyTakeover(takeoverInfo.altCommand!, 'alt')}>
                    {copiedCmd === 'alt' ? (
                      <Check className="h-3.5 w-3.5 text-status-success-fg" aria-hidden="true" />
                    ) : (
                      <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                    )}
                    <code translate="no" className="font-code text-caption">{takeoverInfo.altCommand}</code>
                  </Button>
                </div>
              )}
              {takeoverInfo.note && (
                <p className="m-0 text-caption text-content-secondary">{trLabel(undefined, takeoverInfo.note)}</p>
              )}
            </section>
          )}

          {threads.length > 0 && (
            <div className="flex max-h-44 flex-col gap-1 overflow-y-auto rounded-card border border-border-subtle bg-rail p-1.5">
              {threads.map((t) => (
                <button
                  key={t.id}
                  type="button"
                  aria-pressed={threadId.trim() === t.id}
                  onClick={() => { setThreadId(t.id); void loadPreview(t.id) }}
                  className={cn(
                    'flex [@media(pointer:coarse)]:min-h-[var(--control-touch)] flex-col items-start gap-0.5 rounded-control px-2.5 py-1.5 text-left cursor-pointer hover:bg-hover',
                    threadId.trim() === t.id && 'bg-selected text-accent',
                  )}
                >
                  <span className="w-full truncate font-medium text-content">{t.title || t.id}</span>
                  <span className="text-caption text-content-secondary tabular">
                    {[
                      t.active ? tr('运行中') : '',
                      t.turnCount != null ? tr('{0} 轮', t.turnCount) : '',
                      t.updatedAt ? fmtDate(t.updatedAt) : '',
                    ].filter(Boolean).join(' · ') || t.id}
                  </span>
                </button>
              ))}
            </div>
          )}

          {preview && (
            <div className="flex flex-col gap-1.5 rounded-card border border-border bg-card p-3">
              <div className="flex items-center justify-between gap-2">
                <b className="truncate text-ui">{preview.title || preview.id}</b>
                <Lozenge tone={preview.active ? 'info' : 'neutral'} className="tabular">
                  {preview.active ? tr('运行中') : tr('空闲')} · {tr('{0} 轮', preview.totalTurns ?? preview.turns.length)}
                </Lozenge>
              </div>
              {preview.turns.map((turn) => (
                <div key={turn.id} className="rounded-control bg-subtle px-2.5 py-1.5 text-caption">
                  <div className="font-medium text-content-secondary">
                    {turn.role === 'user' ? tr('用户') : tr('助手')}
                  </div>
                  <div className="mt-0.5 whitespace-pre-wrap text-content">{turn.text.slice(0, 260)}</div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </Sheet>
  )
}
