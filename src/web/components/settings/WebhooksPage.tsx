import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
  ArrowRight, Bell, Check, Copy, Eye, EyeOff, FileText, Inbox, KeyRound,
  Pencil, Play, Plus, RefreshCw, Send, Shield, Sparkles, Trash2, Webhook, Zap,
} from 'lucide-react'
import { useMemo, useState, type ReactNode } from 'react'
import { api } from '../../lib/api.ts'
import { isPermissionControl, matchDriver, optionLabel } from '../../lib/capabilities.ts'
import { useLocale } from '../../lib/i18n-react.ts'
import { navigateProject } from '../../lib/router.ts'
import { sessionStore, useStateSnapshot } from '../../lib/store.ts'
import { copyText, formatProjectLabel, formatProjectNameById, statusTone, useAsyncForm } from '../../lib/ui-helpers.ts'
import { DataTable, type DataColumn } from '../ui/DataTable.tsx'
import {
  Button, Checkbox, CodeSnippet, Collapsible, EmptyState, ErrorState, FilterBar,
  IdChip, LoadingState, Lozenge, PageHeader, RadioCardGroup, SegmentedControl,
  Select, SettingsGroup, Sheet, StatusDot, Switch, Tabs, toast,
  type CodeSnippetTab, type SelectOption, type StatusTone,
} from '../ui/index.ts'
import { Callout, Field, INPUT_CLS, SimpleTable, TEXTAREA_CLS, useConfirm } from './shared.tsx'

type SourceKind = 'tycho-v1' | 'standard-webhooks' | 'github'
type SourceMode = 'session' | 'notify' | 'record' | 'external'
type TopicMode = 'new' | 'fixed'
type AuthMode = 'hmac' | 'bearer'
type LeadRoute = { project: string; topic?: string; binding?: string }
type LeadRow = { key: string; project: string; topic: string }
type WebhookSource = {
  id: string; name: string; kind: SourceKind; project: string; topic: string; topicMode: TopicMode
  mode: SourceMode; authMode: AuthMode; enabled: boolean; needsSecret: boolean; path: string
  binding?: string; instruction?: string; reply?: boolean; repo?: string; retiresAt?: number
  projects?: string[]; leadRoutes?: Record<string, LeadRoute>; broadcastGroups?: boolean
  broadcastGroupIds?: string[]; queue?: string; session?: string
}
type ImBinding = { id: string; chat: string; actor: string; group: boolean; project: string; topic: string }
type DeliveryLog = {
  fireId: string; sourceId: string; status: string; httpStatus: number
  projectId?: string; topicId?: string; eventId?: string; preview?: string; error?: string; at: number
}
type ImStatus = {
  publicUrl?: string; bindings: ImBinding[]; sources: WebhookSource[]; deliveries?: DeliveryLog[]
  events?: Array<{
    id: string; fireId?: string; source: string; sourceId?: string; at: number
    topic: string; topicId?: string; project?: string; projectId?: string
    event?: string; state: string; status?: string; preview?: string
  }>
}
type QueueItem = { id: string; source?: string; topic?: string; queue?: string; event?: string; state: string; at: number; updatedAt?: number }
type TestResult = { ok: boolean; httpStatus: number; fireId: string; status: string; projectId: string; topicId?: string; detail: string }
type SourceForm = {
  name: string; project: string; mode: SourceMode; topicMode: TopicMode; topicId: string; authMode: AuthMode
  protocol: SourceKind; repo: string; instruction: string; binding: string; broadcastGroupIds: string[]
  queueName: string; readback: boolean; enabled: boolean; leadRows: LeadRow[]
}

const makeInitialForm = (defaultProject: string): SourceForm => ({
  name: '', project: defaultProject, mode: 'session', topicMode: 'new', topicId: '', authMode: 'hmac',
  protocol: 'tycho-v1', repo: '', instruction: '', binding: '', broadcastGroupIds: [], queueName: '',
  readback: false, enabled: true, leadRows: [],
})

const PROTOCOL_LABEL: Record<SourceKind, string> = { 'tycho-v1': 'Tycho v1', 'standard-webhooks': 'Standard Webhooks', github: 'GitHub' }
const makeTabs = (curl: string, py: string, node: string): CodeSnippetTab[] => [
  { id: 'curl', label: 'cURL', language: 'bash', code: curl },
  { id: 'python', label: 'Python', language: 'python', code: py },
  { id: 'node', label: 'Node.js', language: 'javascript', code: node },
]
const pyPost = (headers: string) =>
  `req = urllib.request.Request(URL, data=BODY, method="POST", headers={${headers}})\nwith urllib.request.urlopen(req, timeout=15) as r:\n    print(r.status, r.read().decode("utf-8"))`
const nodePost = (u: string, headers: string) =>
  `const res = await fetch("${u}", { method: "POST", body, headers: { ${headers} } })\nconsole.log(res.status, await res.text())`

function buildSnippets(source: WebhookSource, url: string): CodeSnippetTab[] {
  const sample: Record<string, unknown> = {
    event: 'alert.triggered', title: 'Health alert', message: 'Please summarize this webhook event.',
    ...(source.kind === 'github' && source.repo ? { repository: { full_name: source.repo } } : {}),
  }
  const body = JSON.stringify(sample), u = url.replace(/"/g, '\\"')
  const pyBody = `BODY = json.dumps(${body}, ensure_ascii=False).encode("utf-8")`
  const jsBody = `const body = JSON.stringify(${body})`

  if (source.authMode === 'bearer') {
    const hPy = '"Authorization": f"Bearer {SECRET}", "Content-Type": "application/json"'
    const hJs = 'Authorization: "Bearer <WEBHOOK_SECRET>", "Content-Type": "application/json"'
    return makeTabs(
      `curl -sS -X POST "${u}" \\\n  -H "Authorization: Bearer <WEBHOOK_SECRET>" \\\n  -H "Content-Type: application/json" \\\n  -d '${body}'`,
      `import json, urllib.request\nURL, SECRET = "${u}", "<WEBHOOK_SECRET>"\n${pyBody}\n${pyPost(hPy)}`,
      `${jsBody}\n${nodePost(u, hJs)}`,
    )
  }
  if (source.kind === 'github') {
    const c = `URL="${u}"; SECRET="<WEBHOOK_SECRET>"; BODY='${body}'\nSIG=$(printf "%s" "$BODY" | openssl dgst -sha256 -hmac "$SECRET" -hex | awk '{print $NF}')\ncurl -sS -X POST "$URL" -H "Content-Type: application/json" \\\n  -H "x-hub-signature-256: sha256=$SIG" --data-raw "$BODY"`
    const p = `import hashlib, hmac, json, urllib.request\nURL, SECRET = "${u}", "<WEBHOOK_SECRET>"\n${pyBody}\nSIG = "sha256=" + hmac.new(SECRET.encode(), BODY, hashlib.sha256).hexdigest()\n${pyPost('"Content-Type": "application/json", "x-hub-signature-256": SIG')}`
    const n = `import { createHmac } from "node:crypto"\n${jsBody}\nconst sig = "sha256=" + createHmac("sha256", "<WEBHOOK_SECRET>").update(body).digest("hex")\n${nodePost(u, '"Content-Type": "application/json", "x-hub-signature-256": sig')}`
    return makeTabs(c, p, n)
  }
  if (source.kind === 'standard-webhooks') {
    const hPy = '"Content-Type": "application/json", "webhook-id": EID, "webhook-timestamp": TS, "webhook-signature": f"v1,{SIG}"'
    const hJs = '"Content-Type": "application/json", "webhook-id": eid, "webhook-timestamp": ts, "webhook-signature": `v1,${sig}`'
    const c = `URL="${u}"; SECRET="<WEBHOOK_SECRET>" # whsec_...\nEVENT_ID="msg_$(date +%s)"; TS=$(date +%s); BODY='${body}'\nKEY_HEX=$(printf "%s" "\${SECRET#whsec_}" | base64 -d | od -An -tx1 | tr -d " \\n")\nSIG=$(printf "%s.%s.%s" "$EVENT_ID" "$TS" "$BODY" | openssl dgst -sha256 -mac HMAC -macopt "hexkey:$KEY_HEX" -binary | base64)\ncurl -sS -X POST "$URL" -H "Content-Type: application/json" \\\n  -H "webhook-id: $EVENT_ID" -H "webhook-timestamp: $TS" -H "webhook-signature: v1,$SIG" --data-raw "$BODY"`
    const p = `import base64, hashlib, hmac, json, time, urllib.request, uuid\nURL, SECRET = "${u}", "<WEBHOOK_SECRET>"\nRAW = base64.b64decode(SECRET.removeprefix("whsec_"))\nEID, TS = f"msg_{uuid.uuid4().hex[:12]}", str(int(time.time()))\n${pyBody}\nSIG = base64.b64encode(hmac.new(RAW, f"{EID}.{TS}.".encode() + BODY, hashlib.sha256).digest()).decode()\n${pyPost(hPy)}`
    const n = `import { createHmac, randomUUID } from "node:crypto"\nconst raw = Buffer.from("<WEBHOOK_SECRET>".replace(/^whsec_/, ""), "base64")\nconst eid = \`msg_\${randomUUID().slice(0, 12)}\`, ts = String(Math.floor(Date.now() / 1000))\n${jsBody}\nconst sig = createHmac("sha256", raw).update(\`\${eid}.\${ts}.\${body}\`).digest("base64")\n${nodePost(u, hJs)}`
    return makeTabs(c, p, n)
  }
  const hPy = '"Content-Type": "application/json", "x-tycho-timestamp": TS, "x-tycho-event-id": EID, "x-tycho-project": PROJ, "x-tycho-signature": SIG'
  const hJs = '"Content-Type": "application/json", "x-tycho-timestamp": ts, "x-tycho-event-id": eid, "x-tycho-project": proj, "x-tycho-signature": sig'
  const c = `URL="${u}"; SECRET="<WEBHOOK_SECRET>"\nTS=$(date +%s); EVENT_ID="evt-$TS-001"; PROJECT=""; BODY='${body}'\nSIG=$(printf "v1\\n%s\\n%s\\n%s\\n%s" "$TS" "$EVENT_ID" "$PROJECT" "$BODY" | openssl dgst -sha256 -hmac "$SECRET" -hex | awk '{print $NF}')\ncurl -sS -X POST "$URL" -H "Content-Type: application/json" \\\n  -H "x-tycho-timestamp: $TS" -H "x-tycho-event-id: $EVENT_ID" \\\n  -H "x-tycho-project: $PROJECT" -H "x-tycho-signature: $SIG" --data-raw "$BODY"`
  const p = `import hashlib, hmac, json, time, urllib.request, uuid\nURL, SECRET = "${u}", "<WEBHOOK_SECRET>"\nTS, EID, PROJ = str(int(time.time())), f"evt-{uuid.uuid4().hex[:12]}", ""\n${pyBody}\nSIG = hmac.new(SECRET.encode(), f"v1\\n{TS}\\n{EID}\\n{PROJ}\\n".encode() + BODY, hashlib.sha256).hexdigest()\n${pyPost(hPy)}`
  const n = `import { createHmac, randomUUID } from "node:crypto"\nconst ts = String(Math.floor(Date.now() / 1000)), eid = \`evt-\${randomUUID().slice(0, 12)}\`, proj = ""\n${jsBody}\nconst sig = createHmac("sha256", "<WEBHOOK_SECRET>").update(\`v1\\n\${ts}\\n\${eid}\\n\${proj}\\n\${body}\`).digest("hex")\n${nodePost(u, hJs)}`
  return makeTabs(c, p, n)
}

function headerRefLines(s: WebhookSource): string[] {
  if (s.authMode === 'bearer') return ['Authorization: Bearer <WEBHOOK_SECRET>', 'x-tycho-event-id / idempotency-key']
  if (s.kind === 'github') return ['x-hub-signature-256: sha256=<HMAC-SHA256(secret, raw_body)>', ...(s.repo ? [`repository.full_name === "${s.repo}"`] : [])]
  if (s.kind === 'standard-webhooks') return ['webhook-id · webhook-timestamp (±300s)', 'webhook-signature: v1,<base64(HMAC-SHA256(raw_key, id.ts.body))>']
  return ['x-tycho-timestamp (±300s) · x-tycho-event-id · x-tycho-project', 'x-tycho-signature: hex(HMAC-SHA256(secret, "v1\\nts\\nevent_id\\nproject\\nbody"))']
}

const FieldBlock = ({ label, hint, children }: { label: ReactNode; hint?: ReactNode; children: ReactNode }) => (
  <div className="flex flex-col gap-1">
    <span className="text-caption font-medium text-content-secondary">{label}</span>
    {children}
    {hint && <span className="text-caption text-content-tertiary">{hint}</span>}
  </div>
)

const DeliveryBadges = ({ httpStatus, status }: { httpStatus: number; status: string }) => (
  <>
    <Lozenge tone={httpStatus >= 400 ? 'danger' : 'success'}>HTTP {httpStatus}</Lozenge>
    <Lozenge tone={statusTone(httpStatus >= 400 ? httpStatus : status)}>{status}</Lozenge>
  </>
)

function CopyUrlButton({ url, ariaLabel }: { url: string; ariaLabel: string }) {
  const { tr } = useLocale()
  const [copied, setCopied] = useState(false)
  const handleCopy = async (e: React.MouseEvent) => {
    e.stopPropagation()
    if (await copyText(url, tr('已复制'))) { setCopied(true); window.setTimeout(() => setCopied(false), 1600) }
  }
  return (
    <Button size="sm" variant="ghost" aria-label={ariaLabel} title={url} onClick={handleCopy}>
      {copied ? <Check className="h-3.5 w-3.5 text-status-success-fg" aria-hidden="true" /> : <Copy className="h-3.5 w-3.5" aria-hidden="true" />}
      {copied ? tr('已复制') : tr('复制')}
    </Button>
  )
}

export function WebhooksPage() {
  const { lang, tr, trLabel, fmtDate } = useLocale()
  const state = useStateSnapshot()
  const qc = useQueryClient()
  const { ask, dialog: confirmDialog } = useConfirm()

  const [tab, setTab] = useState<'sources' | 'deliveries' | 'queue'>('sources')
  const [editorOpen, setEditorOpen] = useState(false), [editingId, setEditingId] = useState<string | null>(null)
  const [inspectId, setInspectId] = useState<string | null>(null)
  const [oneTimeSecret, setOneTimeSecret] = useState<{ sourceId: string; secret: string; retiresAt?: number } | null>(null)
  const [revealSecret, setRevealSecret] = useState(false), [testInput, setTestInput] = useState('')
  const [testBusy, setTestBusy] = useState(false), [testErr, setTestErr] = useState<string | null>(null)
  const [testResult, setTestResult] = useState<TestResult | null>(null)
  const [logSearch, setLogSearch] = useState(''), [logSourceFilter, setLogSourceFilter] = useState(''), [logStatusFilter, setLogStatusFilter] = useState('')

  const activeProjects = useMemo(() => state.projects.filter((p) => !p.archived), [state.projects])
  const activeTopics = useMemo(() => state.topics.filter((t) => !t.archived), [state.topics])
  const [form, setForm] = useState<SourceForm>(() => makeInitialForm(''))
  const formCtrl = useAsyncForm()

  const statusQ = useQuery({ queryKey: ['im-status'], queryFn: () => api<ImStatus>('/api/im/status?limit=50') })
  const queueQ = useQuery({
    queryKey: ['im-ext-queue'],
    queryFn: () => api<{ items?: QueueItem[] }>('/api/im/external-queue?limit=30'),
    enabled: tab === 'queue',
  })

  const refresh = () => Promise.all([qc.invalidateQueries({ queryKey: ['im-status'] }), qc.invalidateQueries({ queryKey: ['im-ext-queue'] })])
  const baseOrigin = useMemo(
    () => (statusQ.data?.publicUrl || (typeof location !== 'undefined' ? location.origin : '')).replace(/\/+$/, ''),
    [statusQ.data?.publicUrl],
  )
  const fullUrlOf = (s: Pick<WebhookSource, 'id' | 'path'>) => {
    const p = s.path || `/inbound/${s.id}`
    return baseOrigin ? `${baseOrigin}${p.startsWith('/') ? p : `/${p}`}` : p
  }
  const projectName = (id?: string) => formatProjectNameById(id, state.projects, id ? tr('已归档项目') : '—')
  const topicOnlyName = (id?: string) => (id ? (state.topics.find((t) => t.id === id)?.name ?? tr('已关闭话题')) : '—')
  const topicFullName = (projectId?: string, topicId?: string) => {
    const p = projectName(projectId || state.topics.find((t) => t.id === topicId)?.project)
    return topicId ? `${p} · ${topicOnlyName(topicId)}` : p
  }
  const modeMeta = (mode: SourceMode): { label: string; tone: StatusTone } => (
    mode === 'session' ? { label: tr('触发 Agent 会话'), tone: 'info' }
      : mode === 'notify' ? { label: tr('企微播报'), tone: 'warning' }
        : mode === 'external' ? { label: tr('外部模式'), tone: 'neutral' } : { label: tr('仅记录'), tone: 'neutral' }
  )
  const effectivePerm = (projectId: string, topicId?: string, topicMode?: TopicMode): { text: string; risky: boolean } => {
    const proj = state.projects.find((p) => p.id === projectId)
    const parent = proj?.parent ? state.projects.find((p) => p.id === proj.parent) : undefined
    const topic = topicMode === 'fixed' && topicId ? state.topics.find((t) => t.id === topicId) : undefined
    const keys = ['mode', 'permissions', 'permission', 'approvalPolicy'] as const
    const settings: Record<string, string | undefined> = { ...(parent?.settings ?? {}), ...(proj?.settings ?? {}), ...(topic?.settings ?? {}) }
    const node = state.nodes.find((n) => n.id === (topic?.node ?? proj?.node ?? parent?.node))
    const controls = matchDriver(node, topic?.driver ?? proj?.driver ?? parent?.driver)?.controls ?? []
    const permCtrls = controls.filter(isPermissionControl)
    const parts: string[] = []
    let risky = false
    for (const key of keys) {
      const val = settings[key]
      if (!val) continue
      const ctrl = permCtrls.find((c) => c.id === key)
      const opt = ctrl?.options.find((o) => o.id === val)
      parts.push(ctrl ? (optionLabel(ctrl, val, controls) || val) : (val === 'turbo' ? 'Turbo' : val))
      if (opt?.risky || val === 'turbo' || val === 'bypassPermissions' || val === 'never' || /danger|full[-_]?access/i.test(val)) risky = true
    }
    if (!parts.length) return { text: lang === 'en' ? 'Effective permissions: inherits native default' : '生效权限：沿用原生默认', risky: false }
    const joined = parts.join(' · ')
    const fromTopic = Boolean(topic && keys.some((k) => Boolean(topic.settings?.[k])))
    const fromProj = !fromTopic && Boolean(proj && keys.some((k) => Boolean(proj.settings?.[k])))
    const scope = fromTopic
      ? (lang === 'en' ? 'target topic' : '目标话题')
      : fromProj ? (lang === 'en' ? 'target project' : '目标项目') : (lang === 'en' ? 'parent project' : '主项目')
    return {
      text: lang === 'en' ? `Effective permissions: inherits ${scope} (${joined})` : `生效权限：沿用${scope}（${joined}）`,
      risky,
    }
  }

  const sources = statusQ.data?.sources ?? []
  const bindings = statusQ.data?.bindings ?? []
  const deliveries: DeliveryLog[] = useMemo(() => {
    const d = statusQ.data
    if (!d) return []
    if (Array.isArray(d.deliveries)) return d.deliveries
    return (d.events ?? []).map((e) => ({
      fireId: e.fireId || e.id, sourceId: e.sourceId || e.source, status: e.status || e.state, httpStatus: 200,
      projectId: e.projectId || e.project, topicId: e.topicId || e.topic || undefined, eventId: e.event, preview: e.preview, at: e.at,
    }))
  }, [statusQ.data])

  const inspectedSource = useMemo(() => (inspectId ? sources.find((s) => s.id === inspectId) ?? null : null), [inspectId, sources])

  const openCreate = () => { formCtrl.reset(); setEditingId(null); setForm(makeInitialForm(activeProjects[0]?.id ?? '')); setEditorOpen(true) }
  const openEdit = (s: WebhookSource) => {
    formCtrl.reset(); setInspectId(null); setEditingId(s.id)
    setForm({
      name: s.name, project: s.project, mode: s.mode, topicMode: s.topicMode ?? (s.topic ? 'fixed' : 'new'),
      topicId: s.topic || '', authMode: s.authMode ?? 'hmac', protocol: s.kind, repo: s.repo ?? '',
      instruction: s.instruction ?? '', binding: s.binding ?? '', broadcastGroupIds: s.broadcastGroupIds ?? [],
      queueName: s.queue ?? '', readback: Boolean(s.reply), enabled: s.enabled !== false,
      leadRows: Object.entries(s.leadRoutes ?? {}).map(([key, r]) => ({ key, project: r.project, topic: r.topic ?? '' })),
    })
    setEditorOpen(true)
  }
  const openInspect = (sourceId: string) => {
    setInspectId(sourceId); setTestErr(null); setTestResult(null); setTestInput(''); setRevealSecret(false)
  }
  const updateLeadRow = (idx: number, patch: Partial<LeadRow>) => setForm((p) => ({
    ...p, leadRows: p.leadRows.map((r, i) => (i === idx ? { ...r, ...patch } : r)),
  }))

  const projectTopics = useMemo(() => activeTopics.filter((t) => t.project === form.project), [activeTopics, form.project])
  const projectBindings = useMemo(() => bindings.filter((b) => b.project === form.project), [bindings, form.project])
  const projectGroupBindings = useMemo(() => {
    const allowed = new Set<string>([form.project, ...form.leadRows.map((r) => r.project).filter(Boolean)])
    return bindings.filter((b) => b.group && allowed.has(b.project))
  }, [bindings, form.project, form.leadRows])

  const submitForm = async () => {
    if (!form.name.trim()) { formCtrl.setError(tr('请填写来源名称')); return }
    if (!form.project) { formCtrl.setError(tr('请先创建至少一个项目。')); return }
    if (form.mode === 'session' && !form.instruction.trim()) { formCtrl.setError(tr('请回答「{0}」', tr('固定处理指令'))); return }
    if (form.mode !== 'external' && form.topicMode === 'fixed' && !form.topicId) {
      formCtrl.setError(tr('此项目暂无话题，可先新建对话或改选「每次新建对话」。')); return
    }
    if (form.authMode === 'hmac' && form.protocol === 'github' && !form.repo.trim()) {
      formCtrl.setError(tr('请回答「{0}」', tr('GitHub 仓库'))); return
    }
    const leadRoutes: Record<string, LeadRoute> = {}
    for (const row of form.leadRows) {
      if (row.key.trim() && row.project) leadRoutes[row.key.trim()] = { project: row.project, ...(row.topic ? { topic: row.topic } : {}) }
    }
    const validGroupSet = new Set(projectGroupBindings.map((b) => b.id))
    const chosenGroups = form.broadcastGroupIds.filter((gid) => validGroupSet.has(gid))
    const payload: Record<string, unknown> = {
      name: form.name.trim(), project: form.project, mode: form.mode,
      topicMode: form.mode === 'external' ? 'fixed' : form.topicMode,
      topic: form.mode === 'external' ? (form.topicId || '') : (form.topicMode === 'new' ? '' : form.topicId),
      authMode: form.authMode, instruction: form.instruction.trim() || '',
      reply: (form.mode === 'session' || form.mode === 'external') && form.protocol === 'tycho-v1' && form.readback,
      enabled: form.enabled, broadcastGroupIds: form.mode === 'session' || form.mode === 'notify' ? chosenGroups : [],
      binding: form.mode === 'notify' ? (form.binding || null) : null, leadRoutes,
      ...(form.protocol === 'github' ? { repo: form.repo.trim() } : {}),
      ...(form.mode === 'external' ? { queue: form.queueName.trim() || '' } : {}),
    }
    await formCtrl.run(async () => {
      if (editingId) {
        await api<WebhookSource>('/api/im/source/update', { id: editingId, ...payload })
        setEditorOpen(false); toast({ title: tr('已更新事件来源'), tone: 'success' }); await refresh(); openInspect(editingId)
      } else {
        const res = await api<{ id: string; secret: string }>('/api/im/source', { ...payload, kind: form.protocol })
        setEditorOpen(false); setOneTimeSecret({ sourceId: res.id, secret: res.secret }); setRevealSecret(false)
        await refresh(); openInspect(res.id)
      }
    })
  }

  const rotateSecret = (source: WebhookSource) => ask({
    title: tr('确认轮换密钥'),
    desc: tr('生成新的签名密钥？旧密钥将在宽限期（24 小时）内继续有效。'),
    label: tr('轮换密钥'),
    run: async () => {
      const res = await api<{ id: string; secret: string; retiresAt?: number }>('/api/im/rotate-source', { id: source.id })
      setOneTimeSecret({ sourceId: source.id, secret: res.secret, retiresAt: res.retiresAt })
      setRevealSecret(false); await refresh(); setInspectId(source.id)
    },
  })

  const runSelfTest = async (source: WebhookSource) => {
    setTestBusy(true); setTestErr(null); setTestResult(null)
    try {
      const trimmed = testInput.trim(), body: Record<string, unknown> = { id: source.id }
      if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
        try { body.payload = JSON.parse(trimmed) } catch { throw new Error(tr('JSON 格式无效')) }
      } else if (trimmed) body.message = trimmed
      const res = await api<TestResult>('/api/im/source/test', body)
      setTestResult(res); toast({ title: tr('测试事件已发送'), tone: 'success' })
      await Promise.all([refresh(), sessionStore.refresh()])
    } catch (err) { setTestErr((err as Error).message) } finally { setTestBusy(false) }
  }

  const sourceCols: DataColumn<WebhookSource>[] = useMemo(() => [
    {
      id: 'name', header: tr('来源'), accessorKey: 'name',
      cell: ({ row }) => {
        const s = row.original
        const target = s.topicMode === 'new'
          ? `${projectName(s.project)} · ${tr('每次新建对话')}`
          : s.topic ? `${projectName(s.project)} · ${topicOnlyName(s.topic)}` : projectName(s.project)
        const perm = effectivePerm(s.project, s.topic, s.topicMode)
        const groups = s.broadcastGroupIds?.length ?? 0, routes = Object.keys(s.leadRoutes ?? {}).length
        return (
          <div className="flex min-w-[180px] flex-col gap-0.5">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="font-medium text-content">{s.name}</span>
              <Lozenge tone="neutral">{PROTOCOL_LABEL[s.kind] ?? s.kind}</Lozenge>
            </div>
            <div className="flex flex-wrap items-center gap-1.5 text-caption text-content-secondary">
              <span className="truncate">{target}</span>
              <span data-testid={`webhook-perm-${s.id}`}><Lozenge tone={perm.risky ? 'warning' : 'neutral'}>{perm.text}</Lozenge></span>
              {groups > 0 && <Lozenge tone="neutral">+{groups} {tr('企微播报')}</Lozenge>}
              {routes > 0 && <Lozenge tone="neutral">+{routes} {tr('多项目与子项目路由')}</Lozenge>}
            </div>
          </div>
        )
      },
    },
    {
      id: 'mode', header: tr('触发模式'), accessorKey: 'mode',
      cell: ({ row }) => { const m = modeMeta(row.original.mode); return <Lozenge tone={m.tone}>{m.label}</Lozenge> },
    },
    {
      id: 'auth', header: tr('鉴权方式'), accessorKey: 'authMode',
      cell: ({ row }) => (
        <Lozenge tone={row.original.authMode === 'bearer' ? 'info' : 'neutral'}>
          {row.original.authMode === 'bearer' ? tr('Bearer 令牌') : tr('HMAC 签名')}
        </Lozenge>
      ),
    },
    {
      id: 'url', header: tr('回调地址'), enableSorting: false,
      cell: ({ row }) => {
        const url = fullUrlOf(row.original)
        return (
          <div className="inline-flex max-w-[260px] items-center gap-1">
            <code
              translate="no" title={url}
              className="truncate rounded-lozenge border border-border-subtle bg-subtle px-2 py-0.5 font-code text-caption text-content"
            >{url}</code>
            <CopyUrlButton url={url} ariaLabel={tr('复制完整 URL')} />
          </div>
        )
      },
    },
    {
      id: 'status', header: tr('状态'), enableSorting: false,
      cell: ({ row }) => {
        const s = row.original
        if (s.needsSecret) return <StatusDot tone="danger" label={tr('待配置密钥')} />
        if (!s.enabled) return <StatusDot tone="muted" label={tr('已停用')} />
        if (s.retiresAt && s.retiresAt > Date.now()) return <StatusDot tone="warning" label={tr('宽限轮换中')} />
        return <StatusDot tone="online" label={tr('已启用')} />
      },
    },
    {
      id: 'actions', header: tr('操作'), enableSorting: false,
      cell: ({ row }) => {
        const s = row.original
        return (
          <div className="flex items-center justify-end gap-1.5" onClick={(e) => e.stopPropagation()}>
            <Button size="sm" onClick={() => openInspect(s.id)}><Play className="h-3.5 w-3.5" aria-hidden="true" />{tr('详情与测试')}</Button>
            <Button size="sm" variant="ghost" aria-label={tr('编辑')} onClick={() => openEdit(s)}>
              <Pencil className="h-3.5 w-3.5" aria-hidden="true" />{tr('编辑')}
            </Button>
            <Button
              size="sm" variant="danger" aria-label={tr('撤销来源')}
              onClick={() => ask({
                title: tr('撤销来源'), desc: tr('撤销后此签名密钥会失效。确认撤销？'), label: tr('撤销'), danger: true,
                run: async () => { await api('/api/im/remove-source', { id: s.id }); if (inspectId === s.id) setInspectId(null); await refresh() },
              })}
            >
              <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />{tr('撤销')}
            </Button>
          </div>
        )
      },
    },
  ], [lang, tr, state.projects, state.topics, state.nodes, baseOrigin, inspectId])

  const filteredDeliveries = useMemo(() => {
    const q = logSearch.trim().toLowerCase()
    return deliveries.filter((d) => {
      if (logSourceFilter && d.sourceId !== logSourceFilter) return false
      if (logStatusFilter === 'rejected' && d.httpStatus < 400) return false
      if (logStatusFilter && logStatusFilter !== 'rejected' && d.status !== logStatusFilter) return false
      if (!q) return true
      const srcName = sources.find((s) => s.id === d.sourceId)?.name ?? ''
      return [srcName, d.fireId, d.eventId, d.preview, d.error, String(d.httpStatus)].filter(Boolean).join(' ').toLowerCase().includes(q)
    })
  }, [deliveries, logSearch, logSourceFilter, logStatusFilter, sources])

  const deliveryCols: DataColumn<DeliveryLog>[] = useMemo(() => [
    {
      id: 'source', header: tr('来源'),
      accessorFn: (d) => sources.find((s) => s.id === d.sourceId)?.name ?? tr('已撤销来源'),
      cell: ({ row }) => (
        <div className="flex flex-col gap-0.5">
          <span className="font-medium text-content">{sources.find((s) => s.id === row.original.sourceId)?.name ?? tr('已撤销来源')}</span>
          {row.original.projectId && <span className="text-caption text-content-secondary">{topicFullName(row.original.projectId, row.original.topicId)}</span>}
        </div>
      ),
    },
    {
      id: 'status', header: tr('状态'), accessorKey: 'status',
      cell: ({ row }) => (
        <div className="flex flex-wrap items-center gap-1.5">
          <DeliveryBadges httpStatus={row.original.httpStatus} status={row.original.status} />
        </div>
      ),
    },
    {
      id: 'preview', header: tr('事件 ID / 负载预览'), enableSorting: false,
      cell: ({ row }) => {
        const d = row.original
        return (
          <div className="flex max-w-[360px] flex-col gap-1">
            {d.error && <span className="text-caption font-medium text-status-danger-fg break-words">{d.error}</span>}
            {d.preview && <span className="truncate text-caption text-content">{d.preview}</span>}
            {d.eventId && <IdChip id={d.eventId} />}
            {!d.error && !d.preview && !d.eventId && <span className="text-caption text-content-tertiary">—</span>}
          </div>
        )
      },
    },
    {
      id: 'at', header: tr('时间'), accessorKey: 'at',
      cell: ({ row }) => <span className="whitespace-nowrap text-caption text-content-secondary tabular">{fmtDate(row.original.at)}</span>,
    },
    {
      id: 'open', header: tr('操作'), enableSorting: false,
      cell: ({ row }) => (row.original.projectId && row.original.topicId ? (
        <div className="flex justify-end">
          <Button size="sm" onClick={() => navigateProject(row.original.projectId!, row.original.topicId!, 'chat')}>
            {tr('打开对话')}<ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
          </Button>
        </div>
      ) : <span className="text-caption text-content-tertiary">—</span>),
    },
  ], [tr, fmtDate, sources, state.projects, state.topics])

  const projectOptions: SelectOption[] = useMemo(() => activeProjects.map((p) => ({ value: p.id, label: formatProjectLabel(p, state.projects) })), [activeProjects, state.projects])
  const topicOptions: SelectOption[] = useMemo(() => projectTopics.map((t) => ({ value: t.id, label: t.name })), [projectTopics])
  const externalTopicOptions: SelectOption[] = useMemo(() => [{ value: '', label: tr('暂不关联') }, ...topicOptions], [topicOptions, tr])
  const bindingOptions: SelectOption[] = useMemo(() => [
    { value: '', label: tr('暂不关联') },
    ...projectBindings.map((b) => ({ value: b.id, label: `${b.group ? tr('群聊') : tr('私聊')} · ${b.chat}`, description: topicOnlyName(b.topic) })),
  ], [projectBindings, tr, state.topics])
  const inspectedSnippets = useMemo(() => (inspectedSource ? buildSnippets(inspectedSource, fullUrlOf(inspectedSource)) : []), [inspectedSource, baseOrigin])
  const inspectedDeliveries = useMemo(() => (inspectedSource ? deliveries.filter((d) => d.sourceId === inspectedSource.id).slice(0, 10) : []), [inspectedSource, deliveries])
  const activeSecretBanner = inspectedSource && oneTimeSecret?.sourceId === inspectedSource.id ? oneTimeSecret : null

  return (
    <div className="flex flex-col gap-5">
      <PageHeader
        title={tr('Webhooks')}
        actions={
          <>
            <Button size="sm" onClick={() => void refresh()}><RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />{tr('刷新')}</Button>
            <Button size="sm" variant="primary" onClick={openCreate}><Plus className="h-3.5 w-3.5" aria-hidden="true" />{tr('添加事件来源')}</Button>
          </>
        }
      />

      <Tabs
        value={tab} onValueChange={(v) => setTab(v as typeof tab)}
        items={[
          { value: 'sources', label: tr('事件来源'), badge: <Lozenge tone="neutral" className="tabular">{sources.length}</Lozenge> },
          { value: 'deliveries', label: tr('投递日志'), badge: <Lozenge tone="neutral" className="tabular">{deliveries.length}</Lozenge> },
          { value: 'queue', label: tr('外部队列') },
        ]}
      />

      {statusQ.isLoading ? (
        <LoadingState />
      ) : statusQ.error ? (
        <ErrorState message={(statusQ.error as Error).message} onRetry={() => void statusQ.refetch()} />
      ) : tab === 'sources' ? (
        sources.length === 0 ? (
          <EmptyState
            icon={<Webhook className="h-5 w-5" />} title={tr('暂无外部事件来源。')}
            description={tr('HMAC 签名适合自定义或标准 Webhook；Bearer 令牌适合单行 cURL 与监控工具。')}
            action={<Button variant="primary" onClick={openCreate}><Plus className="h-3.5 w-3.5" aria-hidden="true" />{tr('添加事件来源')}</Button>}
          />
        ) : <DataTable data={sources} columns={sourceCols} emptyText={tr('暂无外部事件来源。')} onRowClick={(s) => openInspect(s.id)} />
      ) : tab === 'deliveries' ? (
        <div className="flex flex-col gap-3">
          <FilterBar
            search={logSearch} onSearchChange={setLogSearch} searchPlaceholder={tr('搜索')}
            hasActiveFilters={Boolean(logSourceFilter || logStatusFilter)}
            onReset={() => { setLogSearch(''); setLogSourceFilter(''); setLogStatusFilter('') }}
          >
            <Select
              size="sm" className="w-44" ariaLabel={tr('来源')} value={logSourceFilter} onValueChange={setLogSourceFilter}
              options={[{ value: '', label: tr('全部来源') }, ...sources.map((s) => ({ value: s.id, label: s.name }))]}
            />
            <Select
              size="sm" className="w-36" ariaLabel={tr('状态')} value={logStatusFilter} onValueChange={setLogStatusFilter}
              options={[
                { value: '', label: tr('全部状态') }, { value: 'completed', label: tr('已完成'), statusDot: 'online' },
                { value: 'recorded', label: tr('已记录'), statusDot: 'online' }, { value: 'queued', label: tr('已排队'), statusDot: 'info' },
                { value: 'rejected', label: 'HTTP 401 / 403', statusDot: 'danger' },
              ]}
            />
          </FilterBar>
          <DataTable data={filteredDeliveries} columns={deliveryCols} emptyText={tr('暂无投递记录。')} />
        </div>
      ) : queueQ.isLoading ? (
        <LoadingState />
      ) : queueQ.error ? (
        <ErrorState message={(queueQ.error as Error).message} onRetry={() => void queueQ.refetch()} />
      ) : (
        <SimpleTable
          label={tr('外部队列')} empty={tr('暂无外部队列消息。')}
          headers={[{ label: tr('队列') }, { label: tr('来源') }, { label: tr('目标话题') }, { label: tr('时间') }, { label: tr('状态') }]}
          rows={(queueQ.data?.items ?? []).map((it) => ({
            key: it.id,
            cells: [
              <span className="inline-flex items-center gap-1.5"><span>{it.queue || tr('外部队列')}</span><IdChip id={it.id} /></span>,
              sources.find((s) => s.id === it.source)?.name || it.event || '—',
              topicFullName(undefined, it.topic),
              <span className="text-content-secondary tabular">{fmtDate(it.updatedAt || it.at)}</span>,
              <Lozenge tone={statusTone(it.state)}>{it.state}</Lozenge>,
            ],
          }))}
        />
      )}

      <Sheet
        open={editorOpen} onOpenChange={setEditorOpen} widthClass="sm:w-[min(580px,94vw)]"
        title={editingId ? tr('编辑事件来源') : tr('添加事件来源')} error={formCtrl.error}
        footer={
          <>
            <Button disabled={formCtrl.busy} onClick={() => setEditorOpen(false)}>{tr('取消')}</Button>
            <Button variant="primary" disabled={formCtrl.busy || activeProjects.length === 0} onClick={() => void submitForm()}>
              {editingId ? tr('保存') : tr('创建并显示密钥')}
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-4">
          {activeProjects.length === 0 && <Callout tone="warning"><span>{tr('请先创建至少一个项目。')}</span></Callout>}
          <Field label={tr('来源名称')}>
            <input value={form.name} placeholder={tr('例如每日运行检查')} className={INPUT_CLS} onChange={(e) => setForm((p) => ({ ...p, name: e.target.value }))} />
          </Field>
          <FieldBlock label={tr('目标项目')}>
            <Select
              ariaLabel={tr('目标项目')} value={form.project} disabled={activeProjects.length === 0} options={projectOptions} placeholder={tr('选择项目')}
              onValueChange={(nextProj) => {
                const nextTopics = activeTopics.filter((t) => t.project === nextProj)
                setForm((p) => ({ ...p, project: nextProj, topicId: nextTopics[0]?.id ?? '', binding: '', broadcastGroupIds: [] }))
              }}
            />
          </FieldBlock>
          {form.project && (() => {
            const ep = effectivePerm(form.project, form.topicId || undefined, form.mode === 'external' ? 'fixed' : form.topicMode)
            return (
              <Callout tone={ep.risky ? 'warning' : 'info'}>
                <span data-testid="webhook-editor-permission" className="inline-flex items-center gap-1.5 text-caption">
                  {ep.risky ? <Zap className="h-3.5 w-3.5 shrink-0" aria-hidden="true" /> : <Shield className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />}
                  <span>{ep.text}</span>
                </span>
              </Callout>
            )
          })()}
          <fieldset className="m-0 flex flex-col gap-1.5 border-0 p-0">
            <legend className="mb-1 text-caption font-medium text-content-secondary">{tr('触发模式')}</legend>
            <RadioCardGroup<SourceMode>
              ariaLabel={tr('触发模式')} columns={2} value={form.mode} onValueChange={(mode) => setForm((p) => ({ ...p, mode }))}
              options={[
                { value: 'session', label: tr('触发 Agent 会话'), description: tr('自动唤醒项目绑定的原生 Agent 按指令处理'), icon: <Sparkles className="h-4 w-4" /> },
                { value: 'notify', label: tr('企微/微信播报'), description: tr('推送到绑定群或私聊，支持编号回复'), icon: <Bell className="h-4 w-4" /> },
                { value: 'record', label: tr('仅记录到时间线'), description: tr('写入对话留痕，不唤醒 Agent'), icon: <FileText className="h-4 w-4" /> },
                { value: 'external', label: tr('写入外部队列'), description: tr('供外部 Worker 轮询处理'), icon: <Inbox className="h-4 w-4" /> },
              ]}
            />
          </fieldset>

          {form.mode !== 'external' ? (
            <div className="flex flex-col gap-2.5">
              <FieldBlock label={tr('会话策略')}>
                <SegmentedControl<TopicMode>
                  fullWidth ariaLabel={tr('会话策略')} value={form.topicMode}
                  onValueChange={(topicMode) => setForm((p) => ({
                    ...p, topicMode, topicId: topicMode === 'fixed' ? (p.topicId || projectTopics[0]?.id || '') : '',
                  }))}
                  options={[{ value: 'new', label: tr('每次新建对话') }, { value: 'fixed', label: tr('固定话题') }]}
                />
              </FieldBlock>
              {form.topicMode === 'fixed' && (
                projectTopics.length > 0 ? (
                  <FieldBlock label={tr('目标话题')}>
                    <Select
                      ariaLabel={tr('目标话题')} value={form.topicId || projectTopics[0]!.id}
                      options={topicOptions} onValueChange={(topicId) => setForm((p) => ({ ...p, topicId }))}
                    />
                  </FieldBlock>
                ) : <Callout tone="warning"><span>{tr('此项目暂无话题，可先新建对话或改选「每次新建对话」。')}</span></Callout>
              )}
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <FieldBlock label={tr('目标话题')}>
                <Select
                  ariaLabel={tr('目标话题')} value={form.topicId}
                  options={externalTopicOptions} onValueChange={(topicId) => setForm((p) => ({ ...p, topicId }))}
                />
              </FieldBlock>
              <Field label={tr('外部队列名称（可选）')}>
                <input value={form.queueName} onChange={(e) => setForm((p) => ({ ...p, queueName: e.target.value }))} className={INPUT_CLS} />
              </Field>
            </div>
          )}

          {(form.mode === 'session' || form.mode === 'external') && (
            <Field label={<span>{tr('固定处理指令')}{form.mode === 'session' && <span className="ml-1 text-status-danger-fg" aria-hidden="true">*</span>}</span>}>
              <textarea
                rows={3} required={form.mode === 'session'} value={form.instruction} className={TEXTAREA_CLS}
                onChange={(e) => setForm((p) => ({ ...p, instruction: e.target.value }))}
                placeholder={tr('例如：汇总告警根因、排查日志并给出修复建议')}
              />
            </Field>
          )}

          <div className="flex flex-col gap-2.5">
            <FieldBlock label={tr('鉴权方式')} hint={tr('HMAC 签名适合自定义或标准 Webhook；Bearer 令牌适合单行 cURL 与监控工具。')}>
              <SegmentedControl<AuthMode>
                fullWidth ariaLabel={tr('鉴权方式')} value={form.authMode}
                onValueChange={(authMode) => setForm((p) => ({
                  ...p, authMode, ...(!editingId && authMode === 'bearer' ? { protocol: 'tycho-v1', repo: '' } : {}),
                }))}
                options={[{ value: 'hmac', label: tr('HMAC 签名') }, { value: 'bearer', label: tr('Bearer 令牌') }]}
              />
            </FieldBlock>
            {form.authMode === 'hmac' && (
              <div className="flex flex-col gap-2.5">
                <FieldBlock label={tr('签名协议')}>
                  <SegmentedControl<SourceKind>
                    fullWidth disabled={Boolean(editingId)} ariaLabel={tr('签名协议')} value={form.protocol}
                    onValueChange={(protocol) => setForm((p) => ({ ...p, protocol }))}
                    options={[{ value: 'tycho-v1', label: 'Tycho v1' }, { value: 'standard-webhooks', label: 'Standard' }, { value: 'github', label: 'GitHub' }]}
                  />
                </FieldBlock>
                {form.protocol === 'github' && (
                  <Field label={tr('GitHub 仓库')}>
                    <input
                      value={form.repo} placeholder={tr('组织名/仓库名')} className={INPUT_CLS}
                      onChange={(e) => setForm((p) => ({ ...p, repo: e.target.value }))}
                    />
                  </Field>
                )}
              </div>
            )}
          </div>

          {form.mode === 'notify' && projectBindings.length > 0 && (
            <FieldBlock label={tr('绑定目标')}>
              <Select ariaLabel={tr('绑定目标')} value={form.binding} options={bindingOptions} onValueChange={(binding) => setForm((p) => ({ ...p, binding }))} />
            </FieldBlock>
          )}

          {(form.mode === 'session' || form.mode === 'notify') && projectGroupBindings.length > 0 && (
            <div className="flex flex-col gap-1.5 rounded-card border border-border-subtle bg-subtle/40 p-3">
              <span className="text-caption font-medium text-content-secondary">{tr('企微群同步播报')}</span>
              {projectGroupBindings.map((gb) => (
                <Checkbox
                  key={gb.id} checked={form.broadcastGroupIds.includes(gb.id)}
                  onCheckedChange={(checked) => setForm((p) => ({
                    ...p, broadcastGroupIds: checked ? [...new Set([...p.broadcastGroupIds, gb.id])] : p.broadcastGroupIds.filter((x) => x !== gb.id),
                  }))}
                  label={`${tr('群聊')} · ${gb.chat}`} description={topicFullName(gb.project, gb.topic)}
                />
              ))}
            </div>
          )}

          <Collapsible title={tr('高级路由与回读')} variant="card">
            <div className="flex flex-col gap-3.5">
              <Switch checked={form.enabled} onCheckedChange={(enabled) => setForm((p) => ({ ...p, enabled }))} label={tr('启用此事件来源')} />
              {(form.mode === 'session' || form.mode === 'external') && form.protocol === 'tycho-v1' && (
                <Checkbox checked={form.readback} onCheckedChange={(readback) => setForm((p) => ({ ...p, readback }))} label={tr('允许来源回读带本次编号的公开答复')} />
              )}
              <div className="flex flex-col gap-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-caption font-medium text-content-secondary">{tr('多项目与子项目路由')}</span>
                  <Button
                    size="sm"
                    onClick={() => setForm((p) => ({ ...p, leadRows: [...p.leadRows, { key: '', project: activeProjects[0]?.id ?? '', topic: '' }] }))}
                  >
                    <Plus className="h-3.5 w-3.5" aria-hidden="true" />{tr('新建')}
                  </Button>
                </div>
                <p className="m-0 text-caption text-content-tertiary">
                  {trLabel('Matches header x-tycho-lead / x-tycho-route or JSON body lead / route field', '按请求头 x-tycho-lead / x-tycho-route 或 JSON 请求体中的 lead / route 字段匹配')}
                </p>
                {form.leadRows.map((row, idx) => {
                  const rowTopics = activeTopics.filter((t) => t.project === row.project)
                  return (
                    <div key={idx} className="grid grid-cols-1 gap-2 rounded-control border border-border-subtle bg-subtle/40 p-2 sm:grid-cols-[1fr_1fr_1fr_auto]">
                      <input
                        value={row.key} aria-label={trLabel('Route key', '路由键')} placeholder="x-tycho-lead / lead" className={INPUT_CLS}
                        onChange={(e) => updateLeadRow(idx, { key: e.target.value })}
                      />
                      <Select
                        size="sm" ariaLabel={tr('目标项目')} value={row.project} options={projectOptions}
                        onValueChange={(val) => updateLeadRow(idx, { project: val, topic: '' })}
                      />
                      <Select
                        size="sm" ariaLabel={tr('目标话题')} value={row.topic}
                        options={[{ value: '', label: tr('每次新建对话') }, ...rowTopics.map((t) => ({ value: t.id, label: t.name }))]}
                        onValueChange={(val) => updateLeadRow(idx, { topic: val })}
                      />
                      <Button
                        size="icon" variant="ghost" aria-label={tr('删除')}
                        onClick={() => setForm((p) => ({ ...p, leadRows: p.leadRows.filter((_, i) => i !== idx) }))}
                      >
                        <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                      </Button>
                    </div>
                  )
                })}
              </div>
            </div>
          </Collapsible>
        </div>
      </Sheet>

      <Sheet
        open={Boolean(inspectedSource)}
        onOpenChange={(open) => { if (!open) { setInspectId(null); setTestResult(null); setTestErr(null) } }}
        widthClass="sm:w-[min(660px,95vw)]" title={inspectedSource?.name ?? ''}
        description={inspectedSource ? (
          <span className="inline-flex flex-wrap items-center gap-1.5">
            <Lozenge tone={modeMeta(inspectedSource.mode).tone}>{modeMeta(inspectedSource.mode).label}</Lozenge>
            <Lozenge tone={inspectedSource.authMode === 'bearer' ? 'info' : 'neutral'}>
              {inspectedSource.authMode === 'bearer' ? tr('Bearer 令牌') : `${tr('HMAC 签名')} · ${PROTOCOL_LABEL[inspectedSource.kind]}`}
            </Lozenge>
            <span>
              {inspectedSource.topicMode === 'new'
                ? `${projectName(inspectedSource.project)} · ${tr('每次新建对话')}`
                : topicFullName(inspectedSource.project, inspectedSource.topic)}
            </span>
            {(() => {
              const p = effectivePerm(inspectedSource.project, inspectedSource.topic, inspectedSource.topicMode)
              return <Lozenge tone={p.risky ? 'warning' : 'neutral'}>{p.text}</Lozenge>
            })()}
          </span>
        ) : undefined}
        footer={inspectedSource && (
          <>
            <Button onClick={() => openEdit(inspectedSource)}><Pencil className="h-3.5 w-3.5" aria-hidden="true" />{tr('编辑')}</Button>
            <Button onClick={() => rotateSecret(inspectedSource)}><KeyRound className="h-3.5 w-3.5" aria-hidden="true" />{tr('轮换密钥 (24h 宽限)')}</Button>
            <Button variant="primary" onClick={() => setInspectId(null)}>{tr('关闭')}</Button>
          </>
        )}
      >
        {inspectedSource && (
          <div className="flex flex-col gap-4">
            {activeSecretBanner && (
              <Callout tone="warning" className="flex-col items-stretch gap-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-semibold">{tr('签名密钥')}</span>
                  {activeSecretBanner.retiresAt && <Lozenge tone="warning" className="tabular">{tr('旧密钥将于 {0} 失效', fmtDate(activeSecretBanner.retiresAt))}</Lozenge>}
                </div>
                <div className="flex items-center gap-2">
                  <input
                    readOnly type={revealSecret ? 'text' : 'password'} value={activeSecretBanner.secret}
                    autoComplete="off" aria-label={tr('签名密钥')} className={`${INPUT_CLS} min-w-0 flex-1 font-code text-caption`}
                  />
                  <Button size="icon" aria-label={tr('显示或隐藏')} aria-pressed={revealSecret} onClick={() => setRevealSecret((v) => !v)}>
                    {revealSecret ? <EyeOff className="h-4 w-4" aria-hidden="true" /> : <Eye className="h-4 w-4" aria-hidden="true" />}
                  </Button>
                  <Button onClick={() => void copyText(activeSecretBanner.secret, tr('已复制'))}>
                    <Copy className="h-3.5 w-3.5" aria-hidden="true" />{tr('复制密钥')}
                  </Button>
                </div>
                <p className="m-0 text-caption">{tr('密钥仅显示这一次。请妥善保存，部署于代理后请使用实际公网地址。')}</p>
              </Callout>
            )}

            {inspectedSource.needsSecret && (
              <Callout tone="danger">
                <span>{tr('待配置密钥')}</span>
                <Button size="sm" onClick={() => rotateSecret(inspectedSource)}><KeyRound className="h-3.5 w-3.5" aria-hidden="true" />{tr('轮换密钥')}</Button>
              </Callout>
            )}
            {!inspectedSource.needsSecret && inspectedSource.retiresAt && inspectedSource.retiresAt > Date.now() && (
              <Callout tone="warning"><span className="tabular">{tr('旧密钥将于 {0} 失效', fmtDate(inspectedSource.retiresAt))}</span></Callout>
            )}

            <CodeSnippet title={tr('回调地址')} code={fullUrlOf(inspectedSource)} maxHeightClass="max-h-24" />
            {inspectedSource.instruction && (
              <div className="rounded-card border border-border-subtle bg-subtle/40 px-3.5 py-2.5 text-caption">
                <div className="font-medium text-content-secondary">{tr('固定处理指令')}</div>
                <p className="mt-1 mb-0 whitespace-pre-wrap text-ui text-content">{inspectedSource.instruction}</p>
              </div>
            )}

            <div className="flex flex-col gap-2">
              <div className="text-subtitle font-semibold text-content">{tr('接入信息与示例')}</div>
              <CodeSnippet tabs={inspectedSnippets} defaultTabId="curl" maxHeightClass="max-h-64" />
              <Collapsible title={tr('请求头与验签说明')} variant="inline">
                <div className="flex flex-col gap-1.5 text-caption text-content-secondary">
                  {headerRefLines(inspectedSource).map((line) => <code key={line} translate="no" className="font-code text-content">{line}</code>)}
                </div>
              </Collapsible>
            </div>

            <SettingsGroup
              icon={<Send className="h-4 w-4" />} title={tr('发送测试事件')}
              action={
                <Button
                  size="sm" variant="primary"
                  disabled={testBusy || inspectedSource.needsSecret || !inspectedSource.enabled}
                  onClick={() => void runSelfTest(inspectedSource)}
                >
                  <Play className="h-3.5 w-3.5" aria-hidden="true" />{tr('发送测试事件')}
                </Button>
              }
            >
              <div className="flex flex-col gap-3 p-4">
                <Field label={tr('测试 JSON 负载')}>
                  <textarea
                    rows={2} value={testInput} onChange={(e) => setTestInput(e.target.value)}
                    placeholder='{"event":"tycho.webhook.test","message":"请确认收到测试事件"}'
                    className={`${TEXTAREA_CLS} font-code text-caption`}
                  />
                </Field>
                {testErr && <Callout tone="danger"><span>{testErr}</span></Callout>}
                {testResult && (
                  <div className="flex flex-col gap-2 rounded-card border border-status-success-stroke bg-status-success-bg/50 p-3 text-caption">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <DeliveryBadges httpStatus={testResult.httpStatus} status={testResult.status} />
                        {testResult.fireId && <IdChip id={testResult.fireId} />}
                      </div>
                      {testResult.projectId && testResult.topicId && (
                        <Button
                          size="sm" variant="primary"
                          onClick={() => { setInspectId(null); navigateProject(testResult.projectId, testResult.topicId!, 'chat') }}
                        >
                          {tr('前往对话')}<ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                        </Button>
                      )}
                    </div>
                    <div className="text-content">{testResult.detail}</div>
                  </div>
                )}
              </div>
            </SettingsGroup>

            <SettingsGroup title={tr('近期投递')}>
              {inspectedDeliveries.length === 0 ? (
                <div className="px-4 py-4 text-caption text-content-secondary">{tr('暂无投递记录。')}</div>
              ) : inspectedDeliveries.map((d) => (
                <div key={d.fireId} className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 text-caption">
                  <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <DeliveryBadges httpStatus={d.httpStatus} status={d.status} />
                      <span className="text-content-secondary tabular">{fmtDate(d.at)}</span>
                    </div>
                    {(d.error || d.preview) && (
                      <span className={`truncate ${d.error ? 'text-status-danger-fg' : 'text-content'}`}>{d.error || d.preview}</span>
                    )}
                  </div>
                  {d.projectId && d.topicId && (
                    <Button size="sm" variant="ghost" onClick={() => { setInspectId(null); navigateProject(d.projectId!, d.topicId!, 'chat') }}>
                      {tr('前往对话')}<ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                    </Button>
                  )}
                </div>
              ))}
            </SettingsGroup>
          </div>
        )}
      </Sheet>

      {confirmDialog}
    </div>
  )
}
