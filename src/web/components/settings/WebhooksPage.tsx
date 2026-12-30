import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
  ArrowRight, Check, Copy, Eye, EyeOff, KeyRound, Pencil, Play, Plus, RefreshCw, Send, Trash2, Webhook,
} from 'lucide-react'
import { useMemo, useState } from 'react'
import { api } from '../../lib/api.ts'
import { isPermissionControl, matchDriver, optionLabel } from '../../lib/capabilities.ts'
import { useLocale } from '../../lib/i18n-react.ts'
import { navigateProject } from '../../lib/router.ts'
import { sessionStore, useStateSnapshot } from '../../lib/store.ts'
import { copyText, formatProjectNameById, statusTone, useAsyncForm } from '../../lib/ui-helpers.ts'
import { DataTable, type DataColumn } from '../ui/DataTable.tsx'
import {
  Button, CodeSnippet, Collapsible, EmptyState, ErrorState, FilterBar,
  IdChip, LoadingState, Lozenge, PageHeader, Select, SettingsGroup, Sheet,
  StatusDot, Switch, Tabs, toast, type CodeSnippetTab, type StatusTone,
} from '../ui/index.ts'
import { Callout, Field, INPUT_CLS, SimpleTable, TEXTAREA_CLS, useConfirm } from './shared.tsx'
import {
  eligibleWebhookGroupBindings, formFromSource, makeInitialForm, validateWebhookForm, WebhookEditDialog,
  type ImBinding, type SourceForm, type SourceKind, type TopicMode, type WebhookSource,
} from './WebhookEditDialog.tsx'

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

const PROTOCOL_LABEL: Record<SourceKind, string> = { 'tycho-v1': 'Tycho v1', 'standard-webhooks': 'Standard Webhooks', github: 'GitHub' }
const makeTabs = (curl: string, py: string, node: string): CodeSnippetTab[] => [
  { id: 'curl', label: 'cURL', language: 'bash', code: curl },
  { id: 'python', label: 'Python', language: 'python', code: py },
  { id: 'node', label: 'Node.js', language: 'javascript', code: node },
]
const pyPost = (headers: string) =>
  `req = urllib.request.Request(URL, data=BODY, method="POST", headers={${headers}})\n`
  + 'with urllib.request.urlopen(req, timeout=15) as r:\n    print(r.status, r.read().decode("utf-8"))'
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
    const c = `URL="${u}"; SECRET="<WEBHOOK_SECRET>"; BODY='${body}'\n`
      + 'SIG=$(printf "%s" "$BODY" | openssl dgst -sha256 -hmac "$SECRET" -hex | awk \'{print $NF}\')\n'
      + 'curl -sS -X POST "$URL" -H "Content-Type: application/json" \\\n  -H "x-hub-signature-256: sha256=$SIG" --data-raw "$BODY"'
    const p = `import hashlib, hmac, json, urllib.request\nURL, SECRET = "${u}", "<WEBHOOK_SECRET>"\n${pyBody}\n`
      + `SIG = "sha256=" + hmac.new(SECRET.encode(), BODY, hashlib.sha256).hexdigest()\n${pyPost('"Content-Type": "application/json", "x-hub-signature-256": SIG')}`
    const n = `import { createHmac } from "node:crypto"\n${jsBody}\n`
      + `const sig = "sha256=" + createHmac("sha256", "<WEBHOOK_SECRET>").update(body).digest("hex")\n${nodePost(u, '"Content-Type": "application/json", "x-hub-signature-256": sig')}`
    return makeTabs(c, p, n)
  }
  if (source.kind === 'standard-webhooks') {
    const hPy = '"Content-Type": "application/json", "webhook-id": EID, "webhook-timestamp": TS, "webhook-signature": f"v1,{SIG}"'
    const hJs = '"Content-Type": "application/json", "webhook-id": eid, "webhook-timestamp": ts, "webhook-signature": `v1,${sig}`'
    const c = `URL="${u}"; SECRET="<WEBHOOK_SECRET>" # whsec_...\nEVENT_ID="msg_$(date +%s)"; TS=$(date +%s); BODY='${body}'\n`
      + 'KEY_HEX=$(printf "%s" "${SECRET#whsec_}" | base64 -d | od -An -tx1 | tr -d " \\n")\n'
      + 'SIG=$(printf "%s.%s.%s" "$EVENT_ID" "$TS" "$BODY" | openssl dgst -sha256 -mac HMAC -macopt "hexkey:$KEY_HEX" -binary | base64)\n'
      + 'curl -sS -X POST "$URL" -H "Content-Type: application/json" \\\n  -H "webhook-id: $EVENT_ID" -H "webhook-timestamp: $TS" -H "webhook-signature: v1,$SIG" --data-raw "$BODY"'
    const p = `import base64, hashlib, hmac, json, time, urllib.request, uuid\nURL, SECRET = "${u}", "<WEBHOOK_SECRET>"\n`
      + `RAW = base64.b64decode(SECRET.removeprefix("whsec_"))\nEID, TS = f"msg_{uuid.uuid4().hex[:12]}", str(int(time.time()))\n${pyBody}\n`
      + `SIG = base64.b64encode(hmac.new(RAW, f"{EID}.{TS}.".encode() + BODY, hashlib.sha256).digest()).decode()\n${pyPost(hPy)}`
    const n = 'import { createHmac, randomUUID } from "node:crypto"\n'
      + 'const raw = Buffer.from("<WEBHOOK_SECRET>".replace(/^whsec_/, ""), "base64")\n'
      + `const eid = \`msg_\${randomUUID().slice(0, 12)}\`, ts = String(Math.floor(Date.now() / 1000))\n${jsBody}\n`
      + `const sig = createHmac("sha256", raw).update(\`\${eid}.\${ts}.\${body}\`).digest("base64")\n${nodePost(u, hJs)}`
    return makeTabs(c, p, n)
  }
  const hPy = '"Content-Type": "application/json", "x-tycho-timestamp": TS, "x-tycho-event-id": EID, "x-tycho-project": PROJ, "x-tycho-signature": SIG'
  const hJs = '"Content-Type": "application/json", "x-tycho-timestamp": ts, "x-tycho-event-id": eid, "x-tycho-project": proj, "x-tycho-signature": sig'
  const c = `URL="${u}"; SECRET="<WEBHOOK_SECRET>"\nTS=$(date +%s); EVENT_ID="evt-$TS-001"; PROJECT=""; BODY='${body}'\n`
    + 'SIG=$(printf "v1\\n%s\\n%s\\n%s\\n%s" "$TS" "$EVENT_ID" "$PROJECT" "$BODY" | openssl dgst -sha256 -hmac "$SECRET" -hex | awk \'{print $NF}\')\n'
    + 'curl -sS -X POST "$URL" -H "Content-Type: application/json" \\\n  -H "x-tycho-timestamp: $TS" -H "x-tycho-event-id: $EVENT_ID" \\\n  -H "x-tycho-project: $PROJECT" -H "x-tycho-signature: $SIG" --data-raw "$BODY"'
  const p = `import hashlib, hmac, json, time, urllib.request, uuid\nURL, SECRET = "${u}", "<WEBHOOK_SECRET>"\n`
    + `TS, EID, PROJ = str(int(time.time())), f"evt-{uuid.uuid4().hex[:12]}", ""\n${pyBody}\n`
    + `SIG = hmac.new(SECRET.encode(), f"v1\\n{TS}\\n{EID}\\n{PROJ}\\n".encode() + BODY, hashlib.sha256).hexdigest()\n${pyPost(hPy)}`
  const n = 'import { createHmac, randomUUID } from "node:crypto"\n'
    + `const ts = String(Math.floor(Date.now() / 1000)), eid = \`evt-\${randomUUID().slice(0, 12)}\`, proj = ""\n${jsBody}\n`
    + `const sig = createHmac("sha256", "<WEBHOOK_SECRET>").update(\`v1\\n\${ts}\\n\${eid}\\n\${proj}\\n\${body}\`).digest("hex")\n${nodePost(u, hJs)}`
  return makeTabs(c, p, n)
}

function headerRefLines(s: WebhookSource): string[] {
  if (s.authMode === 'bearer') return ['Authorization: Bearer <WEBHOOK_SECRET>', 'x-tycho-event-id / idempotency-key']
  if (s.kind === 'github') return ['x-hub-signature-256: sha256=<HMAC-SHA256(secret, raw_body)>', ...(s.repo ? [`repository.full_name === "${s.repo}"`] : [])]
  if (s.kind === 'standard-webhooks') return ['webhook-id · webhook-timestamp (±300s)', 'webhook-signature: v1,<base64(HMAC-SHA256(raw_key, id.ts.body))>']
  return ['x-tycho-timestamp (±300s) · x-tycho-event-id · x-tycho-project', 'x-tycho-signature: hex(HMAC-SHA256(secret, "v1\\nts\\nevent_id\\nproject\\nbody"))']
}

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
  const [focusBroadcast, setFocusBroadcast] = useState(false), [inspectId, setInspectId] = useState<string | null>(null)
  const [toggleBusyId, setToggleBusyId] = useState<string | null>(null)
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
  const sourceModeBadge = (s: WebhookSource): { label: string; tone: StatusTone } => {
    const n = s.broadcastGroupIds?.length ?? 0
    if (s.mode === 'session') {
      return s.pushFinal && n > 0
        ? { label: trLabel(`AI · Push to ${n} ${n === 1 ? 'group' : 'groups'}`, `AI 处理 · 推送至 ${n} 个群`), tone: 'info' }
        : { label: trLabel('AI · Chat only', 'AI 处理 · 仅会话内'), tone: 'neutral' }
    }
    if (s.mode === 'notify') {
      return {
        label: n > 0 ? trLabel(`Forward only · ${n} ${n === 1 ? 'group' : 'groups'}`, `仅转发通知 · ${n} 个群`) : trLabel('Forward only', '仅转发通知'),
        tone: 'warning',
      }
    }
    return { label: s.mode === 'external' ? tr('外部模式') : tr('仅记录'), tone: 'neutral' }
  }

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
    if (!parts.length) {
      return { text: lang === 'en' ? 'Effective permissions: inherits native default' : '生效权限：沿用原生默认', risky: false }
    }
    const fromTopic = Boolean(topic && keys.some((k) => Boolean(topic.settings?.[k])))
    const fromProj = !fromTopic && Boolean(proj && keys.some((k) => Boolean(proj.settings?.[k])))
    const scope = fromTopic
      ? (lang === 'en' ? 'target topic' : '目标话题')
      : fromProj ? (lang === 'en' ? 'target project' : '目标项目') : (lang === 'en' ? 'parent project' : '主项目')
    return {
      text: lang === 'en' ? `Effective permissions: inherits ${scope} (${parts.join(' · ')})` : `生效权限：沿用${scope}（${parts.join(' · ')}）`,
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

  const openCreate = () => { formCtrl.reset(); setEditingId(null); setFocusBroadcast(false); setForm(makeInitialForm(activeProjects[0]?.id ?? '')); setEditorOpen(true) }
  const openEdit = (s: WebhookSource, opts?: { enablePushFinal?: boolean; focusBroadcast?: boolean }) => {
    formCtrl.reset(); setInspectId(null); setEditingId(s.id); setFocusBroadcast(Boolean(opts?.focusBroadcast))
    setForm(formFromSource(s, opts)); setEditorOpen(true)
  }
  const openInspect = (sourceId: string) => { setInspectId(sourceId); setTestErr(null); setTestResult(null); setTestInput(''); setRevealSecret(false) }

  const submitForm = async () => {
    const resolvedForm = (form.mode === 'session' || form.mode === 'record') && form.topicMode === 'fixed' && !form.topicId
      ? { ...form, topicId: activeTopics.find((t) => t.project === form.project)?.id ?? '' }
      : form
    const checked = validateWebhookForm(resolvedForm, state.projects, bindings, tr, trLabel)
    if (checked.error || !checked.payload) { formCtrl.setError(checked.error ?? ''); return }
    const payload = checked.payload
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

  const togglePushFinal = async (s: WebhookSource, next: boolean) => {
    const eligible = eligibleWebhookGroupBindings(
      s.project, state.projects, bindings, Object.values(s.leadRoutes ?? {}).map((r) => r.project),
    )
    const validIds = new Set(eligible.map((b) => b.id))
    const currentGroups = (s.broadcastGroupIds ?? []).filter((id) => validIds.has(id))
    let nextGroups: string[] | undefined
    if (next && currentGroups.length === 0) {
      if (eligible.length === 1) nextGroups = [eligible[0]!.id]
      else { openEdit(s, { enablePushFinal: true, focusBroadcast: true }); return }
    }
    setToggleBusyId(s.id)
    try {
      await api<WebhookSource>('/api/im/source/update', {
        id: s.id, pushFinal: next, ...(nextGroups !== undefined ? { broadcastGroupIds: nextGroups } : {}),
      })
      toast({
        title: next
          ? nextGroups
            ? trLabel('Group push enabled and linked to the project group', '已开启群聊推送并自动关联群聊')
            : trLabel('Group push enabled', '已开启 AI 结果推送至群聊')
          : trLabel('Group push disabled — AI now stays inside Tycho chat only', '已关闭群聊推送，AI 结果将仅保留在会话内'),
        tone: 'success',
      })
      await refresh()
    } catch (err) { toast(err as Error) } finally { setToggleBusyId(null) }
  }

  const rotateSecret = (source: WebhookSource) => ask({
    title: tr('确认轮换密钥'), desc: tr('生成新的签名密钥？旧密钥将在宽限期（24 小时）内继续有效。'), label: tr('轮换密钥'),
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
      cell: ({ row }) => <div className="flex flex-wrap items-center gap-1.5"><DeliveryBadges httpStatus={row.original.httpStatus} status={row.original.status} /></div>,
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
        ) : (
          <div className="flex flex-col gap-3">
            {sources.map((s) => {
              const badge = sourceModeBadge(s), url = fullUrlOf(s)
              const perm = effectivePerm(s.project, s.topic, s.topicMode)
              const routes = Object.keys(s.leadRoutes ?? {}).length
              const pushActive = s.mode === 'session' && Boolean(s.pushFinal && (s.broadcastGroupIds?.length ?? 0) > 0)
              const targetText = s.mode === 'notify'
                ? projectName(s.project)
                : s.topicMode === 'new'
                  ? `${projectName(s.project)} · ${trLabel('New isolated chat', '每次新建独立会话')}`
                  : s.topic ? `${projectName(s.project)} · ${topicOnlyName(s.topic)}` : projectName(s.project)
              return (
                <article
                  key={s.id}
                  className="overflow-hidden rounded-card border border-border bg-card transition-[border-color] duration-[var(--duration-fast)] ease-ui hover:border-border-strong"
                >
                  <div className="flex flex-col gap-2.5 px-4 py-3.5">
                    <div className="flex flex-wrap items-start justify-between gap-2.5">
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <button
                            type="button" onClick={() => openInspect(s.id)}
                            className="inline-flex min-h-[28px] [@media(pointer:coarse)]:min-h-[var(--control-touch)] items-center text-left text-subtitle font-semibold text-content hover:text-accent cursor-pointer"
                          >{s.name}</button>
                          <Lozenge tone={badge.tone}>{badge.label}</Lozenge>
                          <Lozenge tone={s.authMode === 'bearer' ? 'info' : 'neutral'}>{s.authMode === 'bearer' ? tr('Bearer 令牌') : PROTOCOL_LABEL[s.kind]}</Lozenge>
                        </div>
                        <div className="mt-1 flex flex-wrap items-center gap-1.5 text-caption text-content-secondary">
                          <span className="truncate">{targetText}</span>
                          {s.mode !== 'notify' && (
                            <span data-testid={`webhook-perm-${s.id}`}><Lozenge tone={perm.risky ? 'warning' : 'neutral'}>{perm.text}</Lozenge></span>
                          )}
                          {routes > 0 && <Lozenge tone="neutral">+{routes} {tr('多项目与子项目路由')}</Lozenge>}
                        </div>
                      </div>
                      <div className="shrink-0 pt-0.5">
                        {s.needsSecret ? <StatusDot tone="danger" label={tr('待配置密钥')} />
                          : !s.enabled ? <StatusDot tone="muted" label={tr('已停用')} />
                            : s.retiresAt && s.retiresAt > Date.now() ? <StatusDot tone="warning" label={tr('宽限轮换中')} />
                              : <StatusDot tone="online" label={tr('已启用')} />}
                      </div>
                    </div>
                    {s.instruction && <p className="m-0 line-clamp-2 text-caption text-content-secondary">{s.instruction}</p>}
                    <div className="flex flex-wrap items-center gap-1.5">
                      <code translate="no" title={url} className="min-w-0 max-w-full truncate rounded-lozenge border border-border-subtle bg-subtle px-2 py-0.5 font-code text-caption text-content">{url}</code>
                      <CopyUrlButton url={url} ariaLabel={tr('复制完整 URL')} />
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-2.5 border-t border-border-subtle bg-rail/60 px-4 py-2.5">
                    <div className="flex flex-wrap items-center gap-2">
                      {s.mode === 'session' ? (
                        <Switch
                          checked={pushActive} disabled={toggleBusyId === s.id}
                          label={trLabel('Push AI result to groups', '推送 AI 结果至群聊')}
                          ariaLabel={`${s.name} · ${trLabel('Push AI result to groups', '推送 AI 结果至群聊')}`}
                          onCheckedChange={(checked) => void togglePushFinal(s, checked)}
                        />
                      ) : (
                        <span className="text-caption text-content-tertiary">
                          {s.mode === 'notify' ? trLabel('Direct IM forward without AI session', '直接转发至群聊，不触发 AI 会话') : badge.label}
                        </span>
                      )}
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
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
                  </div>
                </article>
              )
            })}
          </div>
        )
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

      <WebhookEditDialog
        open={editorOpen} onOpenChange={(o) => { setEditorOpen(o); if (!o) setFocusBroadcast(false) }}
        editingId={editingId} form={form} setForm={setForm} busy={formCtrl.busy} error={formCtrl.error}
        focusBroadcast={focusBroadcast} projects={state.projects} activeProjects={activeProjects}
        activeTopics={activeTopics} bindings={bindings} effectivePerm={effectivePerm}
        topicFullName={topicFullName} topicOnlyName={topicOnlyName} onSubmit={submitForm}
      />

      <Sheet
        open={Boolean(inspectedSource)}
        onOpenChange={(open) => { if (!open) { setInspectId(null); setTestResult(null); setTestErr(null) } }}
        widthClass="sm:w-[min(660px,95vw)]" title={inspectedSource?.name ?? ''}
        description={inspectedSource ? (
          <span className="inline-flex flex-wrap items-center gap-1.5">
            <Lozenge tone={sourceModeBadge(inspectedSource).tone}>{sourceModeBadge(inspectedSource).label}</Lozenge>
            <Lozenge tone={inspectedSource.authMode === 'bearer' ? 'info' : 'neutral'}>
              {inspectedSource.authMode === 'bearer' ? tr('Bearer 令牌') : `${tr('HMAC 签名')} · ${PROTOCOL_LABEL[inspectedSource.kind]}`}
            </Lozenge>
            <span>
              {inspectedSource.mode === 'notify'
                ? projectName(inspectedSource.project)
                : inspectedSource.topicMode === 'new'
                  ? `${projectName(inspectedSource.project)} · ${trLabel('New isolated chat', '每次新建独立会话')}`
                  : topicFullName(inspectedSource.project, inspectedSource.topic)}
            </span>
            {inspectedSource.mode !== 'notify' && (() => {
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
                  <Button onClick={() => void copyText(activeSecretBanner.secret, tr('已复制'))}><Copy className="h-3.5 w-3.5" aria-hidden="true" />{tr('复制密钥')}</Button>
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
                <div className="font-medium text-content-secondary">{trLabel('Trigger Prompt', '触发处理 Prompt')}</div>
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
                <Button size="sm" variant="primary" disabled={testBusy || inspectedSource.needsSecret || !inspectedSource.enabled} onClick={() => void runSelfTest(inspectedSource)}>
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
                        <Button size="sm" variant="primary" onClick={() => { setInspectId(null); navigateProject(testResult.projectId, testResult.topicId!, 'chat') }}>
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
                    {(d.error || d.preview) && <span className={`truncate ${d.error ? 'text-status-danger-fg' : 'text-content'}`}>{d.error || d.preview}</span>}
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
