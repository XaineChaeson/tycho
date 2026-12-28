import { useQuery, useQueryClient } from '@tanstack/react-query'
import { KeyRound, Plus, RefreshCw, Trash2 } from 'lucide-react'
import { useMemo, useState } from 'react'
import { api } from '../../lib/api.ts'
import { useLocale } from '../../lib/i18n-react.ts'
import { useStateSnapshot } from '../../lib/store.ts'
import { DataTable, type DataColumn } from '../ui/DataTable.tsx'
import { Button, ErrorState, IdChip, LoadingState, Lozenge, PageHeader, Sheet, Tabs, type StatusTone } from '../ui/index.ts'
import { Field, INPUT_CLS, SELECT_CLS, SecretDialog, SimpleTable, TEXTAREA_CLS, useConfirm } from './shared.tsx'

type Source = { id: string; name: string; kind: string; topic: string; mode: string; retiresAt?: number }
type ImStatus = { bindings: { id: string; topic: string }[]; sources: Source[]; events: { id: string; source: string; at: number; topic: string; state: string }[]; outgoing: { id: string; at: number; binding: string; state: string }[] }
type QueueItem = { id: string; source?: string; topic?: string; queue?: string; event?: string; state: string; at: number; updatedAt?: number }

const toneOf = (s: string): StatusTone => ['ready', 'sent', 'completed', 'delivered', 'recorded', 'ack'].includes(s) ? 'success' : ['connecting', 'start', 'pending', 'queued', 'claimed'].includes(s) ? 'info' : ['unconfirmed', 'expired'].includes(s) ? 'warning' : ['failed', 'rejected', 'withdrawn'].includes(s) ? 'danger' : 'neutral'
const INIT_FORM = { name: '', protocol: 'tycho-v1' as 'tycho-v1' | 'standard-webhooks' | 'github', repo: '', topicId: '', mode: 'record' as 'record' | 'session' | 'external', queueName: '', instruction: '', readback: false }

export function WebhooksPage() {
  const { tr, fmtDate } = useLocale()
  const state = useStateSnapshot()
  const qc = useQueryClient()
  const { ask, dialog: confirmDialog } = useConfirm()
  const [tab, setTab] = useState<'sources' | 'queue'>('sources'), [sheetOpen, setSheetOpen] = useState(false), [form, setForm] = useState(INIT_FORM)
  const [busy, setBusy] = useState(false), [sheetErr, setSheetErr] = useState<string | null>(null)
  const [secretInfo, setSecretInfo] = useState<{ title: string; url: string; secret: string; note?: string } | null>(null)

  const statusQ = useQuery({ queryKey: ['im-status'], queryFn: () => api<ImStatus>('/api/im/status') })
  const queueQ = useQuery({ queryKey: ['im-ext-queue'], queryFn: () => api<{ items?: QueueItem[] }>('/api/im/external-queue?limit=30'), enabled: tab === 'queue' })
  const activeTopics = state.topics.filter((t) => !t.archived)
  const topicName = (id?: string) => { if (!id) return '—'; const t = state.topics.find((x) => x.id === id); return `${state.projects.find((p) => p.id === t?.project)?.name ?? tr('已归档项目')} · ${t?.name ?? tr('已关闭话题')}` }
  const refresh = () => Promise.all([qc.invalidateQueries({ queryKey: ['im-status'] }), qc.invalidateQueries({ queryKey: ['im-ext-queue'] })])

  const createSource = async () => {
    if (!form.name.trim()) { setSheetErr(tr('名称不能为空')); return }
    const target = form.topicId || activeTopics[0]?.id
    if (!target) { setSheetErr(tr('先创建话题，再设置外部事件来源。')); return }
    setBusy(true); setSheetErr(null)
    try {
      const r = await api<{ secret: string; path: string }>('/api/im/source', {
        name: form.name.trim(), kind: form.protocol, repo: form.protocol === 'github' ? form.repo.trim() : undefined,
        mode: form.mode, topic: target, project: state.topics.find((t) => t.id === target)?.project,
        queue: form.mode === 'external' && form.queueName.trim() ? form.queueName.trim() : undefined,
        instruction: form.instruction.trim() || undefined, reply: form.readback,
      })
      setSheetOpen(false); setForm(INIT_FORM)
      setSecretInfo({ title: tr('保存接入信息'), url: new URL(r.path, location.origin).href, secret: r.secret })
      await refresh()
    } catch (e) { setSheetErr((e as Error).message) } finally { setBusy(false) }
  }

  const sourceCols: DataColumn<Source>[] = useMemo(() => [
    { id: 'name', header: tr('来源'), accessorKey: 'name', cell: ({ row }) => <span className="inline-flex items-center gap-1.5 font-medium text-content">{row.original.name}{row.original.mode === 'external' && <Lozenge tone="info">{tr('外部模式')}</Lozenge>}</span> },
    { id: 'kind', header: tr('协议'), accessorKey: 'kind', cell: ({ getValue }) => <Lozenge tone="neutral">{String(getValue())}</Lozenge> },
    { id: 'topic', header: tr('目标话题'), accessorFn: (s) => topicName(s.topic) },
    { id: 'path', header: tr('回调路径'), enableSorting: false, cell: ({ row }) => <IdChip id={`/inbound/${row.original.id}`} /> },
    { id: 'status', header: tr('状态'), enableSorting: false, cell: ({ row }) => row.original.retiresAt ? <Lozenge tone="warning">{tr('旧密钥将于 {0} 失效', fmtDate(row.original.retiresAt))}</Lozenge> : <Lozenge tone="success">{tr('已启用')}</Lozenge> },
    {
      id: 'actions', header: tr('操作'), enableSorting: false,
      cell: ({ row }) => (
        <div className="flex items-center justify-end gap-1.5">
          <Button size="sm" onClick={() => ask({ title: tr('确认轮换密钥'), desc: tr('生成新的签名密钥？旧密钥将在宽限期（24 小时）内继续有效。'), label: tr('轮换密钥'), run: async () => { const r = await api<{ secret: string; path: string; retiresAt?: number }>('/api/im/rotate-source', { id: row.original.id }); setSecretInfo({ title: tr('保存接入信息'), url: new URL(r.path, location.origin).href, secret: r.secret, note: r.retiresAt ? tr('旧密钥将于 {0} 失效', fmtDate(r.retiresAt)) : undefined }); await refresh() } })}><KeyRound className="h-3.5 w-3.5" aria-hidden="true" />{tr('轮换密钥')}</Button>
          <Button size="sm" variant="danger" onClick={() => ask({ title: tr('撤销来源'), desc: tr('撤销后此签名密钥会失效。确认撤销？'), label: tr('撤销'), danger: true, run: async () => { await api('/api/im/remove-source', { id: row.original.id }); await refresh() } })}><Trash2 className="h-3.5 w-3.5" aria-hidden="true" />{tr('撤销来源')}</Button>
        </div>
      ),
    },
  ], [tr, fmtDate, state.topics, state.projects])

  const logs = useMemo(() => {
    const d = statusQ.data
    if (!d) return []
    return [
      ...d.events.map((e) => ({ id: `ev-${e.id}`, kind: tr('外部事件'), label: `${d.sources.find((s) => s.id === e.source)?.name ?? tr('已撤销来源')} · ${topicName(e.topic)}`, at: e.at, state: e.state })),
      ...d.outgoing.map((o) => { const b = d.bindings.find((x) => x.id === o.binding); return { id: `out-${o.id}`, kind: tr('最近发送'), label: b ? topicName(b.topic) : o.binding ? tr('已解除绑定') : tr('微信菜单'), at: o.at, state: o.state } }),
    ].sort((a, b) => b.at - a.at).slice(0, 30)
  }, [statusQ.data, tr, state.topics, state.projects])

  return (
    <div className="flex flex-col gap-5">
      <PageHeader title={tr('Webhooks')} actions={<><Button size="sm" onClick={() => void refresh()}><RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />{tr('刷新')}</Button>{activeTopics.length > 0 && <Button size="sm" variant="primary" onClick={() => { setSheetErr(null); setSheetOpen(true) }}><Plus className="h-3.5 w-3.5" aria-hidden="true" />{tr('添加事件来源')}</Button>}</>} />
      <Tabs value={tab} onValueChange={(v) => setTab(v as 'sources' | 'queue')} items={[{ value: 'sources', label: tr('事件来源'), badge: <Lozenge tone="neutral">{statusQ.data?.sources.length ?? 0}</Lozenge> }, { value: 'queue', label: tr('外部队列与日志') }]} />

      {statusQ.isLoading ? <LoadingState /> : statusQ.error ? <ErrorState message={(statusQ.error as Error).message} onRetry={() => void statusQ.refetch()} /> : tab === 'sources' ? (
        <DataTable data={statusQ.data?.sources ?? []} columns={sourceCols} emptyText={tr('暂无外部事件来源。')} />
      ) : (
        <div className="flex flex-col gap-4">
          <h2 className="m-0 text-subtitle font-semibold text-content">{tr('外部队列')}</h2>
          {queueQ.isLoading ? <LoadingState /> : queueQ.error ? <ErrorState message={(queueQ.error as Error).message} onRetry={() => void queueQ.refetch()} /> : (
            <SimpleTable label={tr('外部队列')} empty={tr('暂无外部队列消息。')} headers={[{ label: tr('队列') }, { label: tr('来源') }, { label: tr('目标话题') }, { label: tr('时间') }, { label: tr('状态') }]} rows={(queueQ.data?.items ?? []).map((it) => ({
              key: it.id,
              cells: [<span className="inline-flex items-center gap-1.5">{it.queue || tr('外部队列')}<IdChip id={it.id} /></span>, statusQ.data?.sources.find((s) => s.id === it.source)?.name || it.event || '—', topicName(it.topic), <span className="text-content-secondary">{fmtDate(it.updatedAt || it.at)}</span>, <Lozenge tone={toneOf(it.state)}>{it.state}</Lozenge>],
            }))} />
          )}
          {logs.length > 0 && <>
            <h2 className="m-0 text-subtitle font-semibold text-content">{tr('最近事件')}</h2>
            <SimpleTable label={tr('最近事件')} headers={[{ label: tr('类型') }, { label: tr('目标话题') }, { label: tr('时间') }, { label: tr('状态') }]} rows={logs.map((r) => ({ key: r.id, cells: [<Lozenge tone="neutral">{r.kind}</Lozenge>, r.label, <span className="text-content-secondary">{fmtDate(r.at)}</span>, <Lozenge tone={toneOf(r.state)}>{r.state}</Lozenge>] }))} />
          </>}
        </div>
      )}

      <Sheet open={sheetOpen} onOpenChange={setSheetOpen} title={tr('添加事件来源')} error={sheetErr} footer={<><Button disabled={busy} onClick={() => setSheetOpen(false)}>{tr('取消')}</Button><Button variant="primary" disabled={busy} onClick={() => void createSource()}>{tr('创建并显示密钥')}</Button></>}>
        <div className="flex flex-col gap-3">
          <Field label={tr('来源名称')}><input value={form.name} onChange={(e) => setForm((p) => ({ ...p, name: e.target.value }))} placeholder={tr('例如每日运行检查')} className={INPUT_CLS} /></Field>
          <Field label={tr('签名协议')}><select value={form.protocol} onChange={(e) => setForm((p) => ({ ...p, protocol: e.target.value as typeof form.protocol }))} className={SELECT_CLS}><option value="tycho-v1">Tycho v1</option><option value="standard-webhooks">Standard Webhooks</option><option value="github">GitHub</option></select></Field>
          {form.protocol === 'github' && <Field label={tr('GitHub 仓库')}><input value={form.repo} onChange={(e) => setForm((p) => ({ ...p, repo: e.target.value }))} placeholder={tr('组织名/仓库名')} className={INPUT_CLS} /></Field>}
          <Field label={tr('接收话题')}><select value={form.topicId || activeTopics[0]?.id || ''} onChange={(e) => setForm((p) => ({ ...p, topicId: e.target.value }))} className={SELECT_CLS}>{activeTopics.map((t) => <option key={t.id} value={t.id}>{topicName(t.id)}</option>)}</select></Field>
          <Field label={tr('处理方式')}><select value={form.mode} onChange={(e) => setForm((p) => ({ ...p, mode: e.target.value as typeof form.mode }))} className={SELECT_CLS}><option value="record">{tr('只记录')}</option><option value="session">{tr('发到原生会话')}</option><option value="external">{tr('外部模式')}</option></select></Field>
          {form.mode === 'external' && <Field label={tr('外部队列名称（可选）')}><input value={form.queueName} onChange={(e) => setForm((p) => ({ ...p, queueName: e.target.value }))} className={INPUT_CLS} /></Field>}
          {(form.mode === 'session' || form.mode === 'external') && <Field label={tr('固定处理要求')}><textarea rows={3} value={form.instruction} onChange={(e) => setForm((p) => ({ ...p, instruction: e.target.value }))} className={TEXTAREA_CLS} /></Field>}
          {(form.mode === 'session' || form.mode === 'external') && form.protocol === 'tycho-v1' && <label className="inline-flex items-center gap-2 text-ui cursor-pointer"><input type="checkbox" checked={form.readback} onChange={(e) => setForm((p) => ({ ...p, readback: e.target.checked }))} /><span>{tr('允许来源回读带本次编号的公开答复')}</span></label>}
        </div>
      </Sheet>
      <SecretDialog info={secretInfo} onClose={() => setSecretInfo(null)} />
      {confirmDialog}
    </div>
  )
}
