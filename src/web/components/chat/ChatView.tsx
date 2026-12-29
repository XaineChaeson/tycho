import { useQuery, useQueryClient } from '@tanstack/react-query'
import { ArchiveRestore } from 'lucide-react'
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import type {
  Control, Entry, FileRef, NativeCommand, Project, SideQuestionQuote, Topic,
} from '../../../contracts/api.ts'
import { MAX_UPLOAD } from '../../../contracts/protocol.ts'
import { api, isImeEvent, randomId, type ApiError } from '../../lib/api.ts'
import {
  applyModelChange, cleanSettings, describeThreeWayState, eligibleMachines,
  isEffortControl, isModelControl, isPermissionControl, normalizeDriverControls,
  resolveLaunchEnv, setThreeState,
} from '../../lib/capabilities.ts'
import { useLocale } from '../../lib/i18n-react.ts'
import { navigateProject, navigateSettings } from '../../lib/router.ts'
import { sessionStore, useSession } from '../../lib/store.ts'
import { Button, Lozenge, toast } from '../ui/index.ts'
import {
  buildPassthroughMeta, filterNativeCommands, findCommandTrigger,
  skillKey, textContainsToken, type AttachedSkill,
} from './CommandPopover.tsx'
import { ComposerDock } from './ComposerDock.tsx'
import { LocationSheet, type LocationDraft, type PriorHint } from './LocationSheet.tsx'
import { ModelEffortPopover } from './ModelEffortPopover.tsx'
import { PermissionPopover } from './PermissionPopover.tsx'
import { SideQuestionPanel, composeMessageWithQuote, useSideQuestion } from './SideQuestionPanel.tsx'
import { Timeline } from './Timeline.tsx'
import { extractContextUsage, pathBasename } from './timeline-model.ts'

type StoredDraft = { text: string; files: FileRef[]; clientCreateId?: string }
type QueuedMutation = { settings: Record<string, string>; confirmTurbo?: boolean }

const PAGE_LIMIT = 200
const MIME_EXT: Record<string, string> = {
  'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp', 'image/gif': '.gif',
  'application/pdf': '.pdf', 'text/plain': '.txt', 'text/markdown': '.md', 'application/json': '.json',
}

const readDraft = (key: string): StoredDraft => {
  try {
    const r = JSON.parse(sessionStorage.getItem(key) || 'null')
    if (typeof r?.text === 'string' && Array.isArray(r.files)) return r
  } catch { /* ignore */ }
  return { text: '', files: [] }
}

/** Preserve active topic session Turbo state (`mode: 'turbo'`, `turboSession: 'true'`) while stripping one-shot `confirmTurbo`. */
function cleanTopicSettings(settings?: Record<string, string>): Record<string, string> {
  const next: Record<string, string> = {}
  for (const [k, v] of Object.entries(settings || {})) {
    if (k !== 'confirmTurbo') next[k] = v
  }
  if (next.mode !== 'turbo') delete next.turboSession
  return next
}

export function ChatView({ project, topic }: { project: Project; topic?: Topic }) {
  const { tr } = useLocale()
  const { state, streamOnline } = useSession()
  const qc = useQueryClient()
  const listboxId = useId()
  const draftKey = `tycho.draft.${project.id}.${topic?.id || 'new'}`

  const [text, setText] = useState(() => readDraft(draftKey).text)
  const [files, setFiles] = useState<FileRef[]>(() => readDraft(draftKey).files)
  const [uploading, setUploading] = useState(0)
  const [dragging, setDragging] = useState(false)
  const [sending, setSending] = useState(false)
  const [stopping, setStopping] = useState(false)
  const [busyTurn, setBusyTurn] = useState(false)
  const [entries, setEntries] = useState<Entry[]>([])
  const [hasMore, setHasMore] = useState(false)
  const [loadingEarlier, setLoadingEarlier] = useState(false)
  const [liveControls, setLiveControls] = useState<Control[]>([])
  const [liveCommands, setLiveCommands] = useState<NativeCommand[]>([])
  const [probedMap, setProbedMap] = useState<Record<string, Control[]>>({})
  const [choices, setChoices] = useState<Record<string, string>>(() =>
    topic ? cleanTopicSettings(topic.settings) : cleanSettings(project.settings),
  )
  const [draftEnv, setDraftEnv] = useState<LocationDraft | undefined>(undefined)
  const [preference, setPreference] = useState<{ node: string; driver: string } | undefined>(undefined)
  const [prior, setPrior] = useState<PriorHint | undefined>(undefined)
  const [locModal, setLocModal] = useState<{ open: boolean; prefill?: PriorHint; autoSend?: boolean }>({ open: false })
  const [savingSettings, setSavingSettings] = useState(false)
  const [conflictMsg, setConflictMsg] = useState<string | null>(null)
  const [helpError, setHelpError] = useState<string | null>(null)
  const [cursor, setCursor] = useState(0)
  const [cmdActiveIdx, setCmdActiveIdx] = useState(0)
  const [dismissedTrigger, setDismissedTrigger] = useState<string | null>(null)
  const [attachedSkills, setAttachedSkills] = useState<AttachedSkill[]>([])
  const [selectedCommand, setSelectedCommand] = useState<NativeCommand | null>(null)
  const [refreshingCmds, setRefreshingCmds] = useState(false)
  const [quote, setQuote] = useState<SideQuestionQuote | null>(null)

  const composerRef = useRef<HTMLDivElement>(null)
  const editorRef = useRef<HTMLTextAreaElement>(null)
  const pickerRef = useRef<HTMLInputElement>(null)
  const composingRef = useRef(false)
  const createIdRef = useRef(randomId())
  const createdRef = useRef<Topic | undefined>(undefined)
  const lastSeqRef = useRef(0)
  const firstSeqRef = useRef(0)
  const ackRevRef = useRef(topic?.revision ?? 0)
  const mutatingRef = useRef(false)
  const queuedRef = useRef<QueuedMutation | null>(null)
  const probeGenRef = useRef(0)

  const eligible = useMemo(() => eligibleMachines(project, state.nodes, state.projects), [project, state.nodes, state.projects])
  const env = useMemo(
    () => resolveLaunchEnv({ project, topic, nodes: state.nodes, projects: state.projects, draftEnv, preference }),
    [project, topic, state.nodes, state.projects, draftEnv, preference],
  )
  const probeKey = env.node && env.driver ? `${env.node.id}\0${env.driver.id}\0${env.cwd || ''}` : ''
  const controls = useMemo(
    () => normalizeDriverControls(
      liveControls.length ? liveControls : (probeKey && probedMap[probeKey]?.length ? probedMap[probeKey]! : (env.driver?.controls ?? [])),
      env.driver,
    ),
    [liveControls, probeKey, probedMap, env.driver],
  )
  const openRequestIds = useMemo(
    () => (state.activity?.pendingNativeRequests ? new Set(state.activity.pendingNativeRequests.map((r) => r.id)) : null),
    [state.activity?.pendingNativeRequests],
  )
  const parentProject = useMemo(() => state.projects.find((p) => p.id === project.parent), [state.projects, project.parent])
  const isArchived = Boolean(topic?.archived || project.archived || parentProject?.archived)
  const chatDisabled = project.chat === false || parentProject?.chat === false || Boolean(env.node && !eligible.some((n) => n.id === env.node!.id))

  const modeCtrl = useMemo(() => controls.find((c) => c.id === 'mode'), [controls])
  const turboActive = Boolean(env.node?.online && choices.mode === 'turbo' && choices.turboSession === 'true')

  const cmdQueryKey = useMemo(
    () => ['driver-commands', env.node?.id ?? '', env.driver?.id ?? '', env.cwd ?? ''] as const,
    [env.node?.id, env.driver?.id, env.cwd],
  )
  const commandsQ = useQuery({
    queryKey: cmdQueryKey,
    queryFn: () => api<{ commands?: NativeCommand[]; cached?: boolean }>('/api/driver/commands', {
      node: env.node!.id, driver: env.driver!.id, ...(env.cwd ? { cwd: env.cwd } : {}),
    }),
    enabled: Boolean(env.node?.online && env.driver?.id && !isArchived),
    staleTime: 30_000,
  })
  const commands = useMemo<NativeCommand[]>(() => {
    const base = liveCommands.length
      ? liveCommands
      : (commandsQ.data?.commands?.length ? commandsQ.data.commands : (env.driver?.commands ?? []))
    if (base.some((c) => c.trigger === '/' && c.name === 'btw')) return base
    return [
      ...base,
      {
        id: 'tycho:local:btw', name: 'btw', trigger: '/', kind: 'command',
        description: tr('侧边追问（不污染主对话）'), argumentHint: '<question>', scope: 'builtin', acceptsArgs: true,
      },
    ]
  }, [liveCommands, commandsQ.data?.commands, env.driver?.commands, tr])

  const skillTrigger = useMemo<'/' | '$'>(
    () => (commands.some((c) => c.kind === 'skill' && c.trigger === '$') ? '$' : '/'),
    [commands],
  )

  const refreshCommands = useCallback(async () => {
    if (!env.node?.online || !env.driver?.id) return
    setRefreshingCmds(true)
    try {
      const res = await api<{ commands?: NativeCommand[]; cached?: boolean }>('/api/driver/commands', {
        node: env.node.id, driver: env.driver.id, ...(env.cwd ? { cwd: env.cwd } : {}), forceReload: true,
      })
      qc.setQueryData(cmdQueryKey, res)
      if (Array.isArray(res.commands)) setLiveCommands(res.commands)
    } catch { /* ignore */ } finally {
      setRefreshingCmds(false)
    }
  }, [env.node?.id, env.node?.online, env.driver?.id, env.cwd, qc, cmdQueryKey])

  useEffect(() => {
    setLiveCommands([]); setSelectedCommand(null); setAttachedSkills([]); setDismissedTrigger(null)
  }, [probeKey])

  useEffect(() => {
    const d = readDraft(draftKey)
    setText(d.text); setFiles(d.files); createIdRef.current = d.clientCreateId || randomId(); createdRef.current = undefined
    setEntries([]); setHasMore(false); setLiveControls([]); setLiveCommands([])
    setConflictMsg(null); setHelpError(null); setPrior(undefined); setAttachedSkills([]); setSelectedCommand(null)
    setDismissedTrigger(null); setQuote(null); setCursor(d.text.length)
    lastSeqRef.current = firstSeqRef.current = 0; ackRevRef.current = topic?.revision ?? 0
    setChoices(topic ? cleanTopicSettings(topic.settings) : cleanSettings(project.settings))
    if (!topic) setDraftEnv(undefined)
  }, [draftKey])

  const liveTopic = topic ?? (createdRef.current ? (state.topics.find((t) => t.id === createdRef.current!.id) ?? createdRef.current) : undefined)
  const activeModel = useMemo(() => { const mc = controls.find(isModelControl); return mc ? choices[mc.id] : undefined }, [controls, choices])
  const activeEffort = useMemo(() => { const ec = controls.find(isEffortControl); return ec ? choices[ec.id] : undefined }, [controls, choices])
  const sideQ = useSideQuestion({
    projectId: project.id, topicId: liveTopic?.id, nodeId: env.node?.id, driverId: env.driver?.id,
    cwd: env.cwd, model: activeModel, effort: activeEffort, resetKey: draftKey,
  })

  useEffect(() => {
    if (isArchived) return
    const onShortcut = (e: KeyboardEvent) => {
      if (isImeEvent(e)) return
      const isAltB = e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && e.key.toLowerCase() === 'b'
      const isModShiftB = (e.ctrlKey || e.metaKey) && e.shiftKey && !e.altKey && e.key.toLowerCase() === 'b'
      if (isAltB || isModShiftB) { e.preventDefault(); sideQ.toggle() }
    }
    window.addEventListener('keydown', onShortcut)
    return () => window.removeEventListener('keydown', onShortcut)
  }, [isArchived, sideQ.toggle])

  useEffect(() => {
    if (liveTopic && (liveTopic.revision ?? 0) > ackRevRef.current && !mutatingRef.current) {
      ackRevRef.current = liveTopic.revision ?? 0
      setChoices(cleanTopicSettings(liveTopic.settings))
    }
  }, [liveTopic?.id, liveTopic?.revision])

  // Auto-disarm Turbo locally if target node goes offline
  useEffect(() => {
    if (!env.node?.online) {
      setChoices((prev) => (prev.mode === 'turbo' || prev.turboSession ? cleanSettings(prev) : prev))
    }
  }, [env.node?.online])

  useEffect(() => {
    try {
      if (!text && !files.length) sessionStorage.removeItem(draftKey)
      else sessionStorage.setItem(draftKey, JSON.stringify({ text, files, clientCreateId: createIdRef.current }))
    } catch { /* ignore */ }
  }, [draftKey, text, files])

  useEffect(() => {
    const onF = () => editorRef.current?.focus(), onU = () => pickerRef.current?.click()
    window.addEventListener('tycho:focus-composer', onF); window.addEventListener('tycho:upload-composer', onU)
    return () => { window.removeEventListener('tycho:focus-composer', onF); window.removeEventListener('tycho:upload-composer', onU) }
  }, [])

  useEffect(() => {
    if (topic || project.driver || project.node) return
    let alive = true
    api<{ choice?: { node: string; driver: string } }>(`/api/accounts?project=${encodeURIComponent(project.id)}`)
      .then((res) => {
        if (alive && res.choice && eligible.some((n) => n.id === res.choice!.node && n.online && n.drivers.some((d) => d.id === res.choice!.driver))) {
          setPreference(res.choice)
        }
      }).catch(() => {})
    return () => { alive = false }
  }, [project.id, topic?.id, project.driver, project.node])

  const refreshControls = useCallback(async (force = false) => {
    if (!env.node?.online || !env.driver) return
    const key = `${env.node.id}\0${env.driver.id}\0${env.cwd || ''}`
    if (!force && (probedMap[key]?.length || (env.driver.controls?.length && (!env.cwd || env.cwd === env.node.folders[0])))) return
    const ticket = ++probeGenRef.current
    try {
      const res = await api<{ controls?: Control[] }>('/api/driver/controls', {
        node: env.node.id, driver: env.driver.id, ...(env.cwd ? { cwd: env.cwd } : {}),
      })
      if (ticket === probeGenRef.current && Array.isArray(res.controls)) setProbedMap((p) => ({ ...p, [key]: res.controls! }))
    } catch { /* ignore */ }
  }, [env.node?.id, env.node?.online, env.driver?.id, env.cwd, probedMap])
  useEffect(() => { if (!liveControls.length) void refreshControls(false) }, [probeKey, liveControls.length])

  const mergeEntries = (inc: Entry[], updateMeta = false) => {
    setEntries((prev) => {
      const m = new Map(prev.map((e) => [e.seq, e]))
      for (const e of inc) m.set(e.seq, e)
      const sorted = [...m.values()].sort((a, b) => a.seq - b.seq)
      if (sorted.length) { firstSeqRef.current = sorted[0]!.seq; lastSeqRef.current = sorted[sorted.length - 1]!.seq }
      if (updateMeta) {
        const lc = [...sorted].reverse().find((e) => e.type === 'controls')
        if (lc?.controls) setLiveControls(lc.controls)
        const lcmd = [...sorted].reverse().find((e) => e.type === 'commands')
        if (lcmd?.commands) setLiveCommands(lcmd.commands)
      }
      return sorted
    })
  }

  const syncEntries = useCallback(async (initial: boolean) => {
    if (!topic) return
    try {
      const url = initial
        ? `/api/entries?topic=${encodeURIComponent(topic.id)}&limit=${PAGE_LIMIT}`
        : `/api/entries?topic=${encodeURIComponent(topic.id)}&after=${lastSeqRef.current}`
      const inc = await api<Entry[]>(url)
      if (inc.length || initial) mergeEntries(inc, true)
      if (initial && inc.length >= PAGE_LIMIT && (inc[0]?.seq ?? 0) > 1) setHasMore(true)
    } catch (err) { setHelpError((err as Error).message) }
  }, [topic?.id])

  useEffect(() => {
    if (!topic) return
    void syncEntries(true)
    if (topic.thread && !isArchived && !chatDisabled && env.node?.online) void api('/api/observe', { topic: topic.id }).catch(() => {})
    if (!topic.node || !topic.thread) {
      api<{ prior: PriorHint | null }>(`/api/topic/prior?topic=${encodeURIComponent(topic.id)}`)
        .then((r) => { if (r.prior && (r.prior.ref || r.prior.node || r.prior.driver)) setPrior(r.prior) }).catch(() => {})
    }
    const unsubE = sessionStore.subscribeEntries(topic.id, (entry) => {
      if (entry.seq <= lastSeqRef.current) return
      if (entry.type === 'controls') setLiveControls(entry.controls ?? [])
      if (entry.type === 'commands') setLiveCommands(entry.commands ?? [])
      mergeEntries([entry])
    })
    const unsubR = sessionStore.subscribeReconnect(() => {
      void syncEntries(false)
      if (topic.thread && !isArchived && !chatDisabled) void api('/api/observe', { topic: topic.id }).catch(() => {})
    })
    return () => { unsubE(); unsubR() }
  }, [topic?.id])

  const timelineEntries = useMemo(() => entries.filter((e) => e.type !== 'commands'), [entries])
  const contextUsage = useMemo(() => extractContextUsage(timelineEntries), [timelineEntries])

  const loadEarlier = async () => {
    if (!topic || !hasMore || !firstSeqRef.current || loadingEarlier) return
    setLoadingEarlier(true)
    try {
      const older = await api<Entry[]>(`/api/entries?topic=${encodeURIComponent(topic.id)}&before=${firstSeqRef.current}&limit=${PAGE_LIMIT}`)
      mergeEntries(older); setHasMore(older.length >= PAGE_LIMIT && (older[0]?.seq ?? 0) > 1)
    } catch (err) { toast(err as Error) } finally { setLoadingEarlier(false) }
  }

  const commitSettings = useCallback(async (nextSettings: Record<string, string>, opts?: { confirmTurbo?: boolean }) => {
    const clean = cleanTopicSettings(nextSettings)
    setChoices(clean)
    if (!topic) return
    queuedRef.current = { settings: clean, confirmTurbo: opts?.confirmTurbo }
    if (mutatingRef.current) return
    mutatingRef.current = true; setSavingSettings(true)
    try {
      while (queuedRef.current) {
        const req = queuedRef.current; queuedRef.current = null
        const saved = await api<Topic>('/api/topic', {
          id: topic.id,
          revision: ackRevRef.current,
          settings: req.settings,
          ...(req.confirmTurbo ? { confirmTurbo: true } : {}),
        })
        ackRevRef.current = saved.revision ?? ackRevRef.current + 1
        sessionStore.upsertTopic(saved)
        if (!queuedRef.current) setChoices(cleanTopicSettings(saved.settings))
      }
      setConflictMsg(null)
    } catch (err) {
      queuedRef.current = null
      if ((err as ApiError)?.status === 409) {
        setConflictMsg((err as Error).message); await sessionStore.refresh().catch(() => {})
      } else toast(err as Error)
    } finally { mutatingRef.current = false; setSavingSettings(false) }
  }, [topic?.id])

  const enableTurbo = useCallback(() => {
    if (!env.node?.online) {
      toast({ title: tr('节点离线时禁止开启 Turbo 模式'), tone: 'danger' })
      return
    }
    const next: Record<string, string> = {
      ...cleanTopicSettings(choices),
      mode: 'turbo',
      turboSession: 'true',
    }
    void commitSettings(next, { confirmTurbo: true })
  }, [env.node?.online, choices, commitSettings, tr])

  const exitTurbo = useCallback(() => {
    const defaultOpt = modeCtrl?.options.some((o) => o.id === 'default') ? 'default' : undefined
    const next = setThreeState(cleanTopicSettings(choices), 'mode', defaultOpt)
    delete next.turboSession
    void commitSettings(next)
    toast({ title: tr('已退出 Turbo，已切回 Default 模式'), tone: 'success' })
  }, [modeCtrl, choices, commitSettings, tr])

  const uploadBatch = async (incoming: File[]) => {
    if (sending || isArchived || !incoming.length) return
    if (incoming.length + uploading + files.length > 12) { toast(tr('最多添加 12 个附件')); return }
    const limitMb = Math.round(MAX_UPLOAD / (1024 * 1024)), accepted: File[] = []
    for (const raw of incoming) {
      if (raw.size > MAX_UPLOAD) { toast(tr('文件过大，单文件上限 {0} MB', limitMb)); continue }
      accepted.push(raw.name?.trim() ? raw : new File([raw], `paste-${Date.now()}${MIME_EXT[raw.type.toLowerCase()] || '.bin'}`, { type: raw.type || 'application/octet-stream' }))
    }
    if (!accepted.length) return
    setUploading((u) => u + accepted.length)
    for (const file of accepted) {
      try { const f = await api<FileRef>(`/api/upload?${new URLSearchParams({ project: project.id, name: file.name })}`, file); setFiles((p) => [...p, f]) }
      catch (err) { toast(err as Error) } finally { setUploading((u) => Math.max(0, u - 1)) }
    }
  }

  const activeTrigger = useMemo(
    () => (sending || isArchived ? null : findCommandTrigger(text, cursor, commands)),
    [sending, isArchived, text, cursor, commands],
  )
  const triggerSignature = activeTrigger ? `${activeTrigger.trigger}:${activeTrigger.start}:${activeTrigger.query}` : null
  const filteredCommands = useMemo(
    () => (activeTrigger ? filterNativeCommands(commands, activeTrigger.trigger, activeTrigger.query) : []),
    [activeTrigger, commands],
  )
  const popoverOpen = Boolean(activeTrigger && triggerSignature !== dismissedTrigger && !composingRef.current)
  const safeActiveIdx = filteredCommands.length ? Math.min(cmdActiveIdx, filteredCommands.length - 1) : 0
  useEffect(() => { setCmdActiveIdx(0) }, [triggerSignature])

  const handleTextChange = (nextText: string, nextCursor: number) => {
    setText(nextText); setCursor(nextCursor); setDismissedTrigger(null)
    setAttachedSkills((prev) => prev.filter((s) => textContainsToken(nextText, s.trigger, s.name)))
    if (selectedCommand && !nextText.trimStart().startsWith(`/${selectedCommand.name}`)) setSelectedCommand(null)
  }

  const insertComposerTrigger = useCallback((trigger: '/' | '$') => {
    setText(trigger); setCursor(trigger.length); setDismissedTrigger(null)
    requestAnimationFrame(() => {
      const el = editorRef.current
      if (el) { el.focus(); el.setSelectionRange(trigger.length, trigger.length) }
    })
  }, [])

  const applyCommandSelection = (cmd: NativeCommand) => {
    if (!activeTrigger) return
    const suffix = cmd.kind === 'skill' || cmd.acceptsArgs !== false ? ' ' : ''
    const inserted = `${cmd.trigger}${cmd.name}${suffix}`
    const nextText = `${text.slice(0, activeTrigger.start)}${inserted}${text.slice(activeTrigger.end)}`
    const nextPos = activeTrigger.start + inserted.length
    setText(nextText); setCursor(nextPos)
    setDismissedTrigger(suffix ? null : `${cmd.trigger}:${activeTrigger.start}:${cmd.name}`)
    if (cmd.kind === 'skill') {
      const ref: AttachedSkill = {
        id: cmd.id, name: cmd.name, trigger: cmd.trigger,
        path: typeof cmd.meta?.path === 'string' ? cmd.meta.path : undefined,
      }
      setAttachedSkills((prev) => (prev.some((x) => skillKey(x) === skillKey(ref)) ? prev : [...prev, ref]))
    } else setSelectedCommand(cmd)
    requestAnimationFrame(() => {
      const el = editorRef.current
      if (el) { el.focus(); if (el.value === nextText) el.setSelectionRange(nextPos, nextPos) }
    })
  }

  const removeAttachedSkill = (skill: AttachedSkill) => {
    setAttachedSkills((prev) => prev.filter((x) => skillKey(x) !== skillKey(skill)))
    const esc = skill.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const re = skill.trigger === '$' ? new RegExp(`(^|\\s)\\$${esc}(?=\\s|$)\\s?`) : new RegExp(`(^|\\s)/${esc}(?=\\s|$)\\s?`)
    setText((prev) => prev.replace(re, '$1').replace(/^\s+/, ''))
  }

  const sendMessage = async (explicitTarget?: Topic) => {
    if (sending || savingSettings || isArchived || conflictMsg || uploading > 0 || !(text.trim() || files.length || quote)) return
    const btwMatch = !files.length ? /^\/btw(?:\s+([\s\S]*))?$/i.exec(text.trim()) : null
    if (btwMatch) {
      const carry = quote
      setText(''); setQuote(null); setSelectedCommand(null); setDismissedTrigger(null); setCursor(0)
      sideQ.openWith({ quote: carry, question: (btwMatch[1] ?? '').trim() || undefined })
      return
    }
    if (choices.mode === 'turbo' && !env.node?.online) {
      toast({ title: tr('节点离线时禁止排队 Turbo 消息'), tone: 'danger' })
      return
    }
    setSending(true); setHelpError(null)
    let target = explicitTarget || liveTopic
    try {
      const topicSettings = turboActive
        ? { ...cleanTopicSettings(choices), mode: 'turbo', turboSession: 'true' }
        : cleanSettings(choices)
      if (!target) {
        if (!env.node || !env.driver || !env.cwd) { setSending(false); setLocModal({ open: true, autoSend: true }); return }
        target = await api<Topic>('/api/topic', {
          project: project.id, node: env.node.id, driver: env.driver.id, cwd: env.cwd,
          clientCreateId: createIdRef.current, settings: topicSettings,
          ...(turboActive ? { confirmTurbo: true } : {}),
        })
        createdRef.current = target; ackRevRef.current = target.revision ?? 0; sessionStore.upsertTopic(target)
      }
      const finalText = composeMessageWithQuote(text, quote)
      const passthrough = buildPassthroughMeta(finalText, commands, attachedSkills, selectedCommand)
      await api('/api/send', {
        topic: target.id, id: randomId(), revision: target.revision ?? ackRevRef.current,
        text: finalText, files, settings: topicSettings, ...passthrough,
      })
      setText(''); setFiles([]); setQuote(null); setAttachedSkills([]); setSelectedCommand(null)
      setDismissedTrigger(null); setCursor(0); createIdRef.current = randomId(); createdRef.current = undefined
      sessionStorage.removeItem(draftKey)
      if (!topic) { await sessionStore.refresh(); navigateProject(project.id, target.id, 'chat') }
      else editorRef.current?.focus()
    } catch (err) {
      if ((err as ApiError)?.status === 409) {
        setConflictMsg((err as Error).message); await sessionStore.refresh().catch(() => {})
      } else setHelpError((err as Error).message)
    } finally { setSending(false) }
  }

  const captionLabel = (c: Control | undefined): string | null => {
    if (!c) return null
    const code = describeThreeWayState({
      control: c, desired: choices[c.id], acked: topic?.settings?.[c.id], saving: savingSettings, hostOffline: !streamOnline,
    })
    return code === 'saving' ? tr('正在保存') : code === 'next_turn' ? tr('下条生效')
      : code === 'next_launch' ? tr('下次启动生效') : code === 'unverified' ? tr('尚未确认')
        : code === 'offline' ? tr('未保存 · 主机离线') : null
  }

  const emptyEnvLabel = useMemo(
    () => [env.node?.name, env.cwd ? pathBasename(env.cwd) : '', env.driver?.label].filter(Boolean).join(' · ') || undefined,
    [env.node?.name, env.cwd, env.driver?.label],
  )

  const bannerSlot = (
    <>
      {prior && topic && (!topic.node || !topic.thread) && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-card border border-border bg-rail px-3 py-2 text-caption">
          <span className="truncate"><b>{tr('原线程提示')}</b> · {[prior.ref, prior.driver, prior.cwd].filter(Boolean).join(' · ')}</span>
          <Button size="sm" onClick={() => setLocModal({ open: true, prefill: prior })}>{tr('预览并绑定原线程')}</Button>
        </div>
      )}

      {conflictMsg && (
        <div role="alert" className="flex flex-wrap items-center justify-between gap-2 rounded-card border border-status-warning-stroke bg-status-warning-bg px-3 py-2 text-caption text-status-warning-fg">
          <span>{conflictMsg}</span><Button size="sm" onClick={() => setConflictMsg(null)}>{tr('确定')}</Button>
        </div>
      )}

      {(helpError || chatDisabled || !env.node || !env.driver || !env.cwd || env.driver?.login === false || !env.node?.online) && (
        <div role="status" className="flex flex-wrap items-center gap-2 px-1 text-caption">
          {helpError && <span className="text-status-danger-fg">{helpError}</span>}
          {chatDisabled ? (
            <Button variant="ghost" size="sm" onClick={() => navigateProject((parentProject?.chat === false ? parentProject : project).id, undefined, 'settings')}>
              {tr('检查项目对话与机器设置')}
            </Button>
          ) : !env.node || !env.driver || !env.cwd ? (
            <Button variant="ghost" size="sm" onClick={() => setLocModal({ open: true })}>{tr('选择执行环境')}</Button>
          ) : env.driver.login === false ? (
            <Button variant="ghost" size="sm" onClick={() => navigateSettings('accounts')}>{tr('在「{0}」上登录', env.node.name)}</Button>
          ) : !env.node.online ? (
            <span className="text-content-secondary">{tr('执行机器已离线，新消息将排队。')}</span>
          ) : null}
        </div>
      )}
    </>
  )

  return (
    <div
      onDragOver={(e) => { if (!isArchived && e.dataTransfer?.types.includes('Files')) { e.preventDefault(); setDragging(true) } }}
      onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false) }}
      onDrop={(e) => { setDragging(false); if (!isArchived && e.dataTransfer?.files.length) { e.preventDefault(); void uploadBatch([...e.dataTransfer.files]) } }}
      className="relative flex min-h-0 min-w-0 flex-1 flex-col bg-canvas"
    >
      {isArchived && topic?.archived && (
        <div role="status" className="flex flex-wrap items-center justify-between gap-2 border-b border-border-subtle bg-rail px-4 py-2 text-caption text-content-secondary">
          <div className="flex items-center gap-2"><Lozenge tone="neutral">{tr('已归档只读查看')}</Lozenge><span>{topic.name}</span></div>
          <Button size="sm" onClick={async () => {
            try { await api('/api/topic', { id: topic.id, archived: false }); toast({ title: tr('已恢复对话'), tone: 'success' }); await sessionStore.refresh() }
            catch (e) { toast(e as Error) }
          }}>
            <ArchiveRestore className="h-3.5 w-3.5" aria-hidden="true" /><span>{tr('恢复对话')}</span>
          </Button>
        </div>
      )}

      <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
        <Timeline
          scrollKey={`tycho.position.${project.id}.${topic?.id || 'new'}`}
          project={project}
          projectName={project.name}
          envLabel={emptyEnvLabel}
          skillTrigger={skillTrigger}
          entries={timelineEntries}
          openRequestIds={openRequestIds}
          hasMore={hasMore}
          loadingEarlier={loadingEarlier}
          onLoadEarlier={() => void loadEarlier()}
          onQuote={(q) => { setQuote(q); editorRef.current?.focus() }}
          onSideQuestion={!isArchived ? (q) => sideQ.openWith({ quote: q }) : undefined}
          onBusyChange={setBusyTurn}
          onOpenLocation={!isArchived ? () => setLocModal({ open: true }) : undefined}
          onInsertTrigger={!isArchived ? insertComposerTrigger : undefined}
          onOpenSideQuestion={!isArchived ? sideQ.toggle : undefined}
        />

        {!isArchived && (
          <SideQuestionPanel
            sideQ={sideQ}
            driverLabel={env.driver?.label}
            onQuoteBack={(q) => { setQuote(q); editorRef.current?.focus() }}
          />
        )}
      </div>

      {!isArchived && (
        <ComposerDock
          project={project}
          text={text}
          files={files}
          uploading={uploading}
          dragging={dragging}
          sending={sending}
          savingSettings={savingSettings}
          stopping={stopping}
          busyTurn={busyTurn}
          conflictMsg={conflictMsg}
          quote={quote}
          attachedSkills={attachedSkills}
          nodeName={env.node?.name}
          cwd={env.cwd}
          driverLabel={env.driver?.label}
          contextUsage={contextUsage}
          sideQuestionOpen={sideQ.open}
          composerRef={composerRef}
          editorRef={editorRef}
          pickerRef={pickerRef}
          composingRef={composingRef}
          listboxId={listboxId}
          popoverOpen={popoverOpen}
          activeTrigger={activeTrigger?.trigger ?? '/'}
          filteredCommands={filteredCommands}
          safeActiveIdx={safeActiveIdx}
          refreshingCmds={refreshingCmds}
          bannerSlot={bannerSlot}
          onTextChange={handleTextChange}
          onCursorChange={setCursor}
          onUploadFiles={(incoming) => void uploadBatch(incoming)}
          onRemoveFile={(idx) => setFiles((p) => p.filter((_, i) => i !== idx))}
          onRemoveSkill={removeAttachedSkill}
          onClearQuote={() => setQuote(null)}
          onOpenLocation={() => setLocModal({ open: true })}
          onToggleSideQuestion={sideQ.toggle}
          onStopTurn={async () => {
            if (!topic || stopping) return
            setStopping(true)
            try { await api('/api/cancel', { topic: topic.id }) } catch (e) { toast(e as Error) } finally { setStopping(false) }
          }}
          onSend={() => void sendMessage()}
          onCmdActiveIdxChange={setCmdActiveIdx}
          onSelectCommand={applyCommandSelection}
          onDismissCommands={() => setDismissedTrigger(triggerSignature)}
          onRefreshCommands={env.node?.online && env.driver?.id ? () => void refreshCommands() : undefined}
          permissionPopover={
            <PermissionPopover
              driver={env.driver}
              controls={controls}
              settings={choices}
              turboActive={turboActive}
              nodeOnline={Boolean(env.node?.online)}
              disabled={sending}
              caption={captionLabel(controls.find(isPermissionControl))}
              onChangeControl={(ctrl, val) => {
                const next = setThreeState(choices, ctrl.id, val)
                if (ctrl.id === 'mode' && val !== 'turbo') delete next.turboSession
                void commitSettings(next)
              }}
              onEnableTurbo={enableTurbo}
              onExitTurbo={exitTurbo}
            />
          }
          modelPopover={
            <ModelEffortPopover
              node={env.node}
              driver={env.driver}
              controls={controls}
              settings={choices}
              isNewTopic={!topic}
              disabled={sending}
              caption={captionLabel(controls.find(isModelControl))}
              onSelectDriver={(driverId) => {
                if (!env.node) return
                setDraftEnv({ node: env.node.id, driver: driverId, cwd: env.cwd || env.node.folders[0] || '' })
                setChoices({})
              }}
              onSelectModel={(mCtrl, eCtrl, nextModelId) => {
                const { next, clearedEffort } = applyModelChange(choices, mCtrl, eCtrl, nextModelId)
                if (clearedEffort) toast(tr('已清除不兼容的推理强度设置'))
                void commitSettings(next)
              }}
              onSelectEffort={(eCtrl, nextEffortId) => { void commitSettings(setThreeState(choices, eCtrl.id, nextEffortId)) }}
              onReprobe={() => void refreshControls(true)}
              onOpenLocation={() => setLocModal({ open: true })}
            />
          }
        />
      )}

      <LocationSheet
        open={locModal.open} onOpenChange={(o) => setLocModal((p) => ({ ...p, open: o }))}
        project={project} topic={topic} eligibleNodes={eligible} initialEnv={env}
        prefill={locModal.prefill} autoSend={locModal.autoSend}
        onApplyDraftOnly={(next) => { setDraftEnv(next); if (next.driver !== env.driver?.id) setChoices({}) }}
        onBindOrCreateTopic={async ({ asNew, node, driver, cwd, thread }) => {
          if (!asNew && topic) {
            const rebound = await api<Topic>('/api/topic', { id: topic.id, revision: ackRevRef.current, node, driver, cwd, thread })
            ackRevRef.current = rebound.revision ?? ackRevRef.current + 1
            setLiveControls([]); setLiveCommands([]); setChoices(cleanTopicSettings(rebound.settings)); setPrior(undefined)
            sessionStore.upsertTopic(rebound); await sessionStore.refresh(); return
          }
          const sameDrv = driver === (env.driver?.id || project.driver) && node === (env.node?.id || project.node)
          const created = await api<Topic>('/api/topic', {
            project: project.id, from: topic?.id, node, driver, cwd, thread: thread || undefined,
            clientCreateId: !topic ? createIdRef.current : undefined, settings: sameDrv ? cleanSettings(choices) : {},
          })
          sessionStore.upsertTopic(created)
          if (locModal.autoSend && !topic && (text.trim() || files.length)) { setLocModal({ open: false }); await sendMessage(created); return }
          await sessionStore.refresh(); navigateProject(project.id, created.id, 'chat')
        }}
      />
    </div>
  )
}
