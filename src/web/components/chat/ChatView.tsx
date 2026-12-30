import { useQuery, useQueryClient } from '@tanstack/react-query'
import { ArchiveRestore } from 'lucide-react'
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import type {
  Control, Entry, FileRef, NativeCommand, Project, SideQuestionQuote, Topic,
} from '../../../contracts/api.ts'
import { MAX_UPLOAD } from '../../../contracts/protocol.ts'
import { api, isImeEvent, randomId, type ApiError } from '../../lib/api.ts'
import {
  applyModelChange, describeThreeWayState, eligibleMachines, foldLiveControls,
  isEffortControl, isModelControl, isPermissionControl, mergeLiveControls, normalizeDriverControls,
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
import { parseFileHref, type RemoteFileTarget } from './remote-file-helpers.ts'
import { extractContextUsage, pathBasename } from './timeline-model.ts'

type StoredDraft = { text: string; files: FileRef[]; clientCreateId?: string }
type EntriesEnvelope = { entries: Entry[]; hasMore?: boolean; oldestSeq?: number | null }
type CachedTopicEntries = { entries: Entry[]; hasMore: boolean; oldestSeq: number | null }

const TURNS_PAGE_SIZE = 25
const LEGACY_PAGE_LIMIT = 200
const TOPIC_CACHE_MAX = 24
const topicEntriesCache = new Map<string, CachedTopicEntries>()

export function clearTopicEntriesCache(): void {
  topicEntriesCache.clear()
}
sessionStore.onDisconnect(clearTopicEntriesCache)

function readTopicCache(topicId?: string): CachedTopicEntries | undefined {
  const hit = topicId ? topicEntriesCache.get(topicId) : undefined
  if (!hit || !topicId) return undefined
  topicEntriesCache.delete(topicId); topicEntriesCache.set(topicId, hit)
  return hit
}

function writeTopicCache(topicId: string, snap: CachedTopicEntries): void {
  topicEntriesCache.delete(topicId); topicEntriesCache.set(topicId, snap)
  while (topicEntriesCache.size > TOPIC_CACHE_MAX) {
    const oldest = topicEntriesCache.keys().next().value
    if (oldest === undefined) break
    topicEntriesCache.delete(oldest)
  }
}
const MIME_EXT: Record<string, string> = {
  'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp', 'image/gif': '.gif',
  'application/pdf': '.pdf', 'text/plain': '.txt', 'text/markdown': '.md', 'application/json': '.json',
}

function parseEntriesResponse(
  raw: Entry[] | EntriesEnvelope | null | undefined,
  isLoadEarlier: boolean,
): { entries: Entry[]; hasMore: boolean; oldestSeq: number | null } {
  if (Array.isArray(raw)) {
    const oldestSeq = raw[0]?.seq ?? null
    const isFull = isLoadEarlier ? raw.length >= LEGACY_PAGE_LIMIT : raw.length === LEGACY_PAGE_LIMIT
    return { entries: raw, hasMore: isFull && (oldestSeq ?? 0) > 1, oldestSeq }
  }
  const entries = Array.isArray(raw?.entries) ? raw.entries : []
  const rawOldest = raw?.oldestSeq
  const oldestSeq = typeof rawOldest === 'number' && Number.isFinite(rawOldest) && rawOldest > 0 ? rawOldest : (entries[0]?.seq ?? null)
  return { entries, hasMore: isLoadEarlier ? Boolean(raw?.hasMore && entries.length > 0) : Boolean(raw?.hasMore), oldestSeq }
}

const readDraft = (key: string): StoredDraft => {
  try {
    const r = JSON.parse(sessionStorage.getItem(key) || 'null')
    if (typeof r?.text === 'string' && Array.isArray(r.files)) return r
  } catch { /* ignore */ }
  return { text: '', files: [] }
}

function cloneSettings(settings?: Record<string, string>): Record<string, string> {
  const next: Record<string, string> = {}
  for (const [k, v] of Object.entries(settings || {})) {
    if (k !== 'confirmTurbo' && k !== 'turboSession') next[k] = v
  }
  return next
}

export { foldLiveControls, mergeLiveControls } from '../../lib/capabilities.ts'

export function ChatView({ project, topic, onOpenFile }: { project: Project; topic?: Topic; onOpenFile?: (target: RemoteFileTarget) => void }) {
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
  const initCached = readTopicCache(topic?.id)
  const [loadedTopicId, setLoadedTopicId] = useState<string | undefined>(() => topic?.id)
  const [entries, setEntries] = useState<Entry[]>(() => initCached?.entries ?? [])
  const [hasMore, setHasMore] = useState(() => initCached?.hasMore ?? false)
  const [loadingEarlier, setLoadingEarlier] = useState(false)
  const [loadEarlierError, setLoadEarlierError] = useState<string | null>(null)
  const [prependToken, setPrependToken] = useState(0)
  const [initialLoaded, setInitialLoaded] = useState(() => !topic || Boolean(initCached))
  const [liveControls, setLiveControls] = useState<Control[]>([])
  const [liveCommands, setLiveCommands] = useState<NativeCommand[]>([])
  const [probedMap, setProbedMap] = useState<Record<string, Control[]>>({})
  const [choices, setChoices] = useState<Record<string, string>>(() =>
    topic ? cloneSettings(topic.settings) : cloneSettings(project.settings),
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
  const loadingEarlierRef = useRef(false)
  const historyGenRef = useRef(0)
  const ackRevRef = useRef(topic?.revision ?? 0)
  const mutatingRef = useRef(false)
  const draftTouchedRef = useRef(false)
  const queuedRef = useRef<Record<string, string> | null>(null)
  const probeGenRef = useRef(0)

  const eligible = useMemo(() => eligibleMachines(project, state.nodes, state.projects), [project, state.nodes, state.projects])
  const env = useMemo(
    () => resolveLaunchEnv({ project, topic, nodes: state.nodes, projects: state.projects, draftEnv, preference }),
    [project, topic, state.nodes, state.projects, draftEnv, preference],
  )
  const probeKey = env.node && env.driver ? `${env.node.id}\0${env.driver.id}\0${env.cwd || ''}` : ''
  const fallbackProbed = probeKey ? probedMap[probeKey] : undefined
  const controls = useMemo(
    () => normalizeDriverControls(
      liveControls.length
        ? mergeLiveControls(liveControls, fallbackProbed, env.driver?.controls)
        : (fallbackProbed?.length ? fallbackProbed : (env.driver?.controls ?? [])),
      env.driver,
    ),
    [liveControls, fallbackProbed, env.driver],
  )
  const openRequestIds = useMemo(
    () => (state.activity?.pendingNativeRequests ? new Set(state.activity.pendingNativeRequests.map((r) => r.id)) : null),
    [state.activity?.pendingNativeRequests],
  )
  const parentProject = useMemo(() => state.projects.find((p) => p.id === project.parent), [state.projects, project.parent])
  const isArchived = Boolean(topic?.archived || project.archived || parentProject?.archived)
  const chatDisabled = project.chat === false || parentProject?.chat === false || Boolean(env.node && !eligible.some((n) => n.id === env.node!.id))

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
    setLiveControls([]); setLiveCommands([]); setSelectedCommand(null); setAttachedSkills([]); setDismissedTrigger(null)
  }, [probeKey])

  useEffect(() => {
    const d = readDraft(draftKey)
    const cached = readTopicCache(topic?.id)
    const cachedEntries = cached?.entries ?? []
    historyGenRef.current += 1
    loadingEarlierRef.current = false
    setLoadedTopicId(topic?.id)
    setText(d.text); setFiles(d.files); createIdRef.current = d.clientCreateId || randomId(); createdRef.current = undefined
    setEntries(cachedEntries); setHasMore(cached?.hasMore ?? false); setLoadingEarlier(false); setLoadEarlierError(null)
    setPrependToken(0); setInitialLoaded(!topic || Boolean(cached))
    const initControls = cachedEntries.length ? (foldLiveControls(cachedEntries, []) ?? []) : []
    const initCmd = [...cachedEntries].reverse().find((e) => e.type === 'commands')?.commands ?? []
    setLiveControls(initControls); setLiveCommands(initCmd)
    setConflictMsg(null); setHelpError(null); setPrior(undefined); setAttachedSkills([]); setSelectedCommand(null)
    setDismissedTrigger(null); setQuote(null); setCursor(d.text.length)
    const minSeq = cachedEntries[0]?.seq ?? 0
    firstSeqRef.current = cached?.oldestSeq && (!minSeq || cached.oldestSeq < minSeq) ? cached.oldestSeq : minSeq
    lastSeqRef.current = cachedEntries.length ? cachedEntries[cachedEntries.length - 1]!.seq : 0
    ackRevRef.current = topic?.revision ?? 0
    draftTouchedRef.current = false
    setChoices(topic ? cloneSettings(topic.settings) : cloneSettings(project.settings))
    if (!topic) setDraftEnv(undefined)
  }, [draftKey])

  useEffect(() => {
    if (topic && loadedTopicId === topic.id && initialLoaded) {
      writeTopicCache(topic.id, { entries, hasMore, oldestSeq: firstSeqRef.current || null })
    }
  }, [topic?.id, loadedTopicId, entries, hasMore, initialLoaded])

  useEffect(() => {
    const liveIds = new Set(state.topics.map((t) => t.id))
    for (const id of topicEntriesCache.keys()) if (!liveIds.has(id)) topicEntriesCache.delete(id)
  }, [state.topics])

  const projectSettingsSig = JSON.stringify(project.settings ?? {})
  useEffect(() => {
    if (!topic && !createdRef.current && !draftTouchedRef.current) setChoices(cloneSettings(project.settings))
  }, [topic?.id, projectSettingsSig])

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
      setChoices(cloneSettings(liveTopic.settings))
    }
  }, [liveTopic?.id, liveTopic?.revision])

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
    const onChatQuote = (ev: Event) => {
      const detail = (ev as CustomEvent<{ projectId?: string; mode?: 'quote' | 'sideq'; quote?: SideQuestionQuote }>).detail
      if (!detail?.quote || detail.projectId !== project.id || isArchived) return
      if (detail.mode === 'sideq') sideQ.openWith({ quote: detail.quote })
      else { setQuote(detail.quote); requestAnimationFrame(() => editorRef.current?.focus()) }
    }
    window.addEventListener('tycho:chat-quote', onChatQuote)
    return () => window.removeEventListener('tycho:chat-quote', onChatQuote)
  }, [project.id, isArchived, sideQ.openWith])

  const handleOpenPath = useCallback((rawHref: string) => {
    const parsed = onOpenFile ? parseFileHref(rawHref) : null
    if (!parsed || !onOpenFile) return
    if (!env.node) { toast({ title: tr('请先选择执行机器'), tone: 'warning' }); return }
    onOpenFile({ nodeId: env.node.id, nodeName: env.node.name, cwd: env.cwd, path: parsed.path, lineStart: parsed.lineStart, lineEnd: parsed.lineEnd })
  }, [onOpenFile, env.node?.id, env.node?.name, env.cwd, tr])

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
  const needsControlProbe = !liveControls.length || !liveControls.some((c) => isModelControl(c) && c.options.length > 0)
  useEffect(() => { if (needsControlProbe) void refreshControls(false) }, [probeKey, needsControlProbe])

  const mergeEntries = useCallback((inc: Entry[], opts?: { updateMeta?: boolean; oldestSeq?: number | null }) => {
    if (opts?.updateMeta && inc.length) {
      const ordered = [...inc].sort((a, b) => a.seq - b.seq)
      if (ordered.some((e) => e.type === 'controls' && Array.isArray(e.controls))) {
        setLiveControls((prev) => foldLiveControls(ordered, prev) ?? prev)
      }
      const lcmd = [...ordered].reverse().find((e) => e.type === 'commands')
      if (lcmd?.commands) setLiveCommands(lcmd.commands)
    }
    setEntries((prev) => {
      const m = new Map(prev.map((e) => [e.seq, e]))
      for (const e of inc) m.set(e.seq, e)
      const sorted = [...m.values()].sort((a, b) => a.seq - b.seq)
      if (sorted.length) {
        const minSeq = sorted[0]!.seq
        firstSeqRef.current = opts?.oldestSeq && opts.oldestSeq < minSeq ? opts.oldestSeq : minSeq
        lastSeqRef.current = sorted[sorted.length - 1]!.seq
      } else if (opts?.oldestSeq && opts.oldestSeq > 0) {
        firstSeqRef.current = opts.oldestSeq
      }
      return sorted
    })
  }, [])

  const syncEntries = useCallback(async (initial: boolean) => {
    if (!topic) return
    const gen = historyGenRef.current
    const useInitial = initial || lastSeqRef.current === 0
    try {
      const url = useInitial
        ? `/api/entries?topic=${encodeURIComponent(topic.id)}&turns=${TURNS_PAGE_SIZE}&envelope=1`
        : `/api/entries?topic=${encodeURIComponent(topic.id)}&after=${lastSeqRef.current}`
      const raw = await api<Entry[] | EntriesEnvelope>(url)
      if (gen !== historyGenRef.current) return
      const parsed = useInitial
        ? parseEntriesResponse(raw, false)
        : { entries: Array.isArray(raw) ? raw : (raw?.entries ?? []), hasMore: false, oldestSeq: null }
      if (parsed.entries.length) mergeEntries(parsed.entries, { updateMeta: true, oldestSeq: parsed.oldestSeq })
      else if (useInitial && !parsed.hasMore) setEntries([])
      if (useInitial) { setHasMore(parsed.hasMore); setInitialLoaded(true) }
    } catch (err) {
      if (gen !== historyGenRef.current) return
      setHelpError((err as Error).message)
      if (initial) setInitialLoaded(true)
    }
  }, [topic?.id, mergeEntries])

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
      if (entry.type === 'controls' && Array.isArray(entry.controls)) {
        const next = entry.controls
        setLiveControls((prev) => (next.length === 0 ? [] : mergeLiveControls(next, prev)))
      }
      if (entry.type === 'commands') setLiveCommands(entry.commands ?? [])
      mergeEntries([entry])
    })
    const unsubR = sessionStore.subscribeReconnect(() => {
      void syncEntries(false)
      if (topic.thread && !isArchived && !chatDisabled) void api('/api/observe', { topic: topic.id }).catch(() => {})
    })
    return () => { unsubE(); unsubR() }
  }, [topic?.id])

  const pendingCache = loadedTopicId === topic?.id ? undefined : (topic ? topicEntriesCache.get(topic.id) : undefined)
  const displayEntries = loadedTopicId === topic?.id ? entries : (pendingCache?.entries ?? [])
  const displayHasMore = loadedTopicId === topic?.id ? hasMore : (pendingCache?.hasMore ?? false)
  const displayInitialLoaded = loadedTopicId === topic?.id ? initialLoaded : (!topic || Boolean(pendingCache))
  const timelineEntries = useMemo(() => displayEntries.filter((e) => e.type !== 'commands'), [displayEntries])
  const contextUsage = useMemo(() => extractContextUsage(timelineEntries), [timelineEntries])

  const loadEarlier = useCallback(async () => {
    if (!topic || !hasMore || !firstSeqRef.current || loadingEarlierRef.current) return
    const gen = historyGenRef.current
    loadingEarlierRef.current = true
    setLoadingEarlier(true); setLoadEarlierError(null)
    try {
      const url = `/api/entries?topic=${encodeURIComponent(topic.id)}&before=${firstSeqRef.current}&turns=${TURNS_PAGE_SIZE}&envelope=1`
      const raw = await api<Entry[] | EntriesEnvelope>(url)
      if (gen !== historyGenRef.current) return
      const parsed = parseEntriesResponse(raw, true)
      if (parsed.entries.length) mergeEntries(parsed.entries, { oldestSeq: parsed.oldestSeq })
      setHasMore(parsed.hasMore)
      setPrependToken((n) => n + 1)
    } catch (err) {
      if (gen !== historyGenRef.current) return
      setLoadEarlierError((err as Error).message || 'load_earlier_failed')
    } finally {
      if (gen === historyGenRef.current) { loadingEarlierRef.current = false; setLoadingEarlier(false) }
    }
  }, [topic?.id, hasMore, mergeEntries])

  const commitSettings = useCallback(async (nextSettings: Record<string, string>) => {
    const clean = cloneSettings(nextSettings)
    if (!topic) draftTouchedRef.current = true
    setChoices(clean)
    if (!topic) return
    queuedRef.current = clean
    if (mutatingRef.current) return
    mutatingRef.current = true; setSavingSettings(true)
    try {
      while (queuedRef.current) {
        const reqSettings = queuedRef.current; queuedRef.current = null
        const saved = await api<Topic>('/api/topic', {
          id: topic.id,
          revision: ackRevRef.current,
          settings: reqSettings,
        })
        ackRevRef.current = saved.revision ?? ackRevRef.current + 1
        sessionStore.upsertTopic(saved)
        if (!queuedRef.current) setChoices(cloneSettings(saved.settings))
      }
      setConflictMsg(null)
    } catch (err) {
      queuedRef.current = null
      if ((err as ApiError)?.status === 409) {
        setConflictMsg((err as Error).message); await sessionStore.refresh().catch(() => {})
      } else toast(err as Error)
    } finally { mutatingRef.current = false; setSavingSettings(false) }
  }, [topic?.id])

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

  const handleSendError = useCallback(async (err: unknown) => {
    if ((err as ApiError)?.status === 409) {
      setConflictMsg((err as Error).message); await sessionStore.refresh().catch(() => {})
    } else setHelpError((err as Error).message)
  }, [])

  const sendMessage = async (explicitTarget?: Topic) => {
    if (sending || savingSettings || isArchived || conflictMsg || uploading > 0 || !(text.trim() || files.length || quote)) return
    const btwMatch = !files.length ? /^\/btw(?:\s+([\s\S]*))?$/i.exec(text.trim()) : null
    if (btwMatch) {
      const carry = quote
      setText(''); setQuote(null); setSelectedCommand(null); setDismissedTrigger(null); setCursor(0)
      sideQ.openWith({ quote: carry, question: (btwMatch[1] ?? '').trim() || undefined })
      return
    }
    setSending(true); setHelpError(null)
    let target = explicitTarget || liveTopic
    try {
      const topicSettings = cloneSettings(choices)
      if (!target) {
        if (!env.node || !env.driver || !env.cwd) { setSending(false); setLocModal({ open: true, autoSend: true }); return }
        target = await api<Topic>('/api/topic', {
          project: project.id, node: env.node.id, driver: env.driver.id, cwd: env.cwd,
          clientCreateId: createIdRef.current, settings: topicSettings,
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
    } catch (err) { await handleSendError(err) } finally { setSending(false) }
  }

  const retryFailedMessage = useCallback(async (entry: Entry) => {
    const target = liveTopic
    const retryText = entry.text || ''
    const retryFiles = (entry.detail as { files?: FileRef[] } | undefined)?.files ?? []
    if (!target || sending || savingSettings || isArchived || conflictMsg || (!retryText.trim() && retryFiles.length === 0)) return
    setSending(true); setHelpError(null)
    try {
      const passthrough = buildPassthroughMeta(retryText, commands, [], null)
      await api('/api/send', {
        topic: target.id, id: randomId(), revision: target.revision ?? ackRevRef.current,
        text: retryText, files: retryFiles, settings: cloneSettings(choices), ...passthrough,
      })
      editorRef.current?.focus()
    } catch (err) { await handleSendError(err) } finally { setSending(false) }
  }, [liveTopic, sending, savingSettings, isArchived, conflictMsg, choices, commands, handleSendError])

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
          project={project} projectName={project.name} envLabel={emptyEnvLabel} skillTrigger={skillTrigger}
          entries={timelineEntries} openRequestIds={openRequestIds} hasMore={displayHasMore}
          loadingEarlier={loadingEarlier} loadEarlierError={loadEarlierError}
          prependToken={prependToken} initialLoaded={displayInitialLoaded}
          onLoadEarlier={() => void loadEarlier()}
          onQuote={(q) => { setQuote(q); editorRef.current?.focus() }}
          onSideQuestion={!isArchived ? (q) => sideQ.openWith({ quote: q }) : undefined}
          onBusyChange={setBusyTurn}
          onOpenLocation={!isArchived ? () => setLocModal({ open: true }) : undefined}
          onInsertTrigger={!isArchived ? insertComposerTrigger : undefined}
          onOpenSideQuestion={!isArchived ? sideQ.toggle : undefined}
          onOpenFile={onOpenFile ? handleOpenPath : undefined}
          onRetryFailed={!isArchived && liveTopic ? (entry) => void retryFailedMessage(entry) : undefined}
        />

        {!isArchived && (
          <SideQuestionPanel
            sideQ={sideQ} driverLabel={env.driver?.label}
            onQuoteBack={(q) => { setQuote(q); editorRef.current?.focus() }}
          />
        )}
      </div>

      {!isArchived && (
        <ComposerDock
          project={project} text={text} files={files} uploading={uploading} dragging={dragging}
          sending={sending} savingSettings={savingSettings} stopping={stopping} busyTurn={busyTurn}
          conflictMsg={conflictMsg} quote={quote} attachedSkills={attachedSkills}
          nodeName={env.node?.name} cwd={env.cwd} driverLabel={env.driver?.label}
          contextUsage={contextUsage} sideQuestionOpen={sideQ.open}
          composerRef={composerRef} editorRef={editorRef} pickerRef={pickerRef} composingRef={composingRef}
          listboxId={listboxId} popoverOpen={popoverOpen} activeTrigger={activeTrigger?.trigger ?? '/'}
          filteredCommands={filteredCommands} safeActiveIdx={safeActiveIdx}
          refreshingCmds={refreshingCmds} bannerSlot={bannerSlot}
          onTextChange={handleTextChange} onCursorChange={setCursor}
          onUploadFiles={(incoming) => void uploadBatch(incoming)}
          onRemoveFile={(idx) => setFiles((p) => p.filter((_, i) => i !== idx))}
          onRemoveSkill={removeAttachedSkill} onClearQuote={() => setQuote(null)}
          onOpenLocation={() => setLocModal({ open: true })} onToggleSideQuestion={sideQ.toggle}
          onStopTurn={async () => {
            if (!topic || stopping) return
            setStopping(true)
            try { await api('/api/cancel', { topic: topic.id }) } catch (e) { toast(e as Error) } finally { setStopping(false) }
          }}
          onSend={() => void sendMessage()} onCmdActiveIdxChange={setCmdActiveIdx}
          onSelectCommand={applyCommandSelection} onDismissCommands={() => setDismissedTrigger(triggerSignature)}
          onRefreshCommands={env.node?.online && env.driver?.id ? () => void refreshCommands() : undefined}
          permissionPopover={
            <PermissionPopover
              driver={env.driver} controls={controls} settings={choices} disabled={sending}
              caption={captionLabel(controls.find(isPermissionControl))}
              onChangeControl={(ctrl, val) => { void commitSettings(setThreeState(choices, ctrl.id, val)) }}
            />
          }
          modelPopover={
            <ModelEffortPopover
              node={env.node} driver={env.driver} controls={controls} settings={choices}
              isNewTopic={!topic} disabled={sending}
              caption={captionLabel(controls.find(isModelControl))}
              onSelectDriver={(driverId) => {
                if (!env.node) return
                draftTouchedRef.current = true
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
        threadId={topic?.thread} driverId={env.driver?.id}
        prefill={locModal.prefill} autoSend={locModal.autoSend}
        onApplyDraftOnly={(next) => { setDraftEnv(next); if (next.driver !== env.driver?.id) { draftTouchedRef.current = true; setChoices({}) } }}
        onBindOrCreateTopic={async ({ asNew, node, driver, cwd, thread }) => {
          if (!asNew && topic) {
            const rebound = await api<Topic>('/api/topic', { id: topic.id, revision: ackRevRef.current, node, driver, cwd, thread })
            ackRevRef.current = rebound.revision ?? ackRevRef.current + 1
            setLiveControls([]); setLiveCommands([]); setChoices(cloneSettings(rebound.settings)); setPrior(undefined)
            sessionStore.upsertTopic(rebound); await sessionStore.refresh(); return
          }
          const sameDrv = driver === (env.driver?.id || project.driver) && node === (env.node?.id || project.node)
          const created = await api<Topic>('/api/topic', {
            project: project.id, from: topic?.id, node, driver, cwd, thread: thread || undefined,
            clientCreateId: !topic ? createIdRef.current : undefined, settings: sameDrv ? cloneSettings(choices) : {},
          })
          sessionStore.upsertTopic(created)
          if (locModal.autoSend && !topic && (text.trim() || files.length)) { setLocModal({ open: false }); await sendMessage(created); return }
          await sessionStore.refresh(); navigateProject(project.id, created.id, 'chat')
        }}
      />
    </div>
  )
}
