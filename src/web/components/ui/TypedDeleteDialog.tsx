import { useEffect, useState } from 'react'
import type { Project } from '../../../contracts/api.ts'
import { api } from '../../lib/api.ts'
import { useLocale } from '../../lib/i18n-react.ts'
import { sessionStore } from '../../lib/store.ts'
import { Dialog } from './overlays.tsx'
import { Button, INPUT_CLS, LoadingState } from './primitives.tsx'
import { toast } from './Toast.tsx'

type DeleteImpact = {
  subprojects?: Array<{ id: string; name: string }> | number
  topics?: number; files?: number; imBindings?: number; imSources?: number; webhookSources?: number; wikis?: number
  blockers?: { inflight: number; runningOperations: number; unconfirmedTransfers: number }
}

export function TypedDeleteDialog({ project, open, onOpenChange, onDeleted }: { project: Project | null; open: boolean; onOpenChange: (open: boolean) => void; onDeleted?: () => void }) {
  const { tr } = useLocale()
  const [impact, setImpact] = useState<DeleteImpact | null>(null), [loading, setLoading] = useState(false)
  const [includeSubprojects, setIncludeSubprojects] = useState(false), [cascadeIm, setCascadeIm] = useState(false)
  const [typed, setTyped] = useState(''), [busy, setBusy] = useState(false), [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!open || !project) return
    let alive = true
    setLoading(true); setError(null); setTyped(''); setIncludeSubprojects(false); setCascadeIm(false)
    api<DeleteImpact>(`/api/project/delete-impact?id=${encodeURIComponent(project.id)}`)
      .then((res) => { if (alive) setImpact(res) }).catch((err) => { if (alive) setError((err as Error).message) }).finally(() => { if (alive) setLoading(false) })
    return () => { alive = false }
  }, [open, project])

  if (!project) return null
  const subCount = Array.isArray(impact?.subprojects) ? impact.subprojects.length : (impact?.subprojects ?? 0)
  const imBindings = impact?.imBindings ?? 0, imSources = impact?.imSources ?? impact?.webhookSources ?? 0, imTotal = imBindings + imSources
  const blk = impact?.blockers, hasBlockers = Boolean(blk && (blk.inflight + blk.runningOperations + blk.unconfirmedTransfers > 0))
  const canSubmit = !loading && !busy && !hasBlockers && typed.trim() === project.name && (!subCount || includeSubprojects) && (!imTotal || cascadeIm)
  const confirmDelete = async () => {
    setBusy(true); setError(null)
    try {
      await api('/api/project/delete', { id: project.id, confirmName: typed.trim(), includeSubprojects, cascadeIm })
      toast({ title: tr('已永久删除项目「{0}」', project.name), tone: 'success' })
      onOpenChange(false); await sessionStore.refresh(); onDeleted?.()
    } catch (err) { setError((err as Error).message) } finally { setBusy(false) }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange} title={tr('永久删除项目')} description={tr('仅永久删除 Tycho 数据库记录、对话历史与已上传附件；不会删除本地代码目录、Git 知识库和原生工具本地记录。')} error={error}
      footer={<><Button disabled={busy} onClick={() => onOpenChange(false)}>{tr('取消')}</Button><Button variant="danger" disabled={!canSubmit} onClick={() => void confirmDelete()}>{tr('永久删除项目')}</Button></>}>
      {loading ? <LoadingState /> : (
        <div className="flex flex-col gap-3 text-ui">
          {impact && <div className="rounded-card border border-border-subtle bg-subtle px-3 py-2 text-caption text-content-secondary tabular">{impact.topics ?? 0} {tr('对话')} · {impact.files ?? 0} {tr('文件')} · {impact.wikis ?? 0} {tr('关联知识库（仅解除）')}</div>}
          {hasBlockers && blk && <div role="alert" className="rounded-control border border-status-danger-stroke bg-status-danger-bg px-3 py-2 text-caption text-status-danger-fg">{tr('该项目存在进行中的任务，请先停止后再删除')}（{tr('进行中回合 {0} · 跨机操作 {1} · 未确认移交 {2}', blk.inflight, blk.runningOperations, blk.unconfirmedTransfers)}）</div>}
          {subCount > 0 && <label className="flex items-center gap-2"><input type="checkbox" checked={includeSubprojects} onChange={(e) => setIncludeSubprojects(e.target.checked)} /><span>{tr('同时永久删除 {0} 个子项目及其全部数据', subCount)}</span></label>}
          {imTotal > 0 && <label className="flex items-center gap-2"><input type="checkbox" checked={cascadeIm} onChange={(e) => setCascadeIm(e.target.checked)} /><span>{tr('同时解除 {0} 条外部聊天绑定并撤销 {1} 个事件来源', imBindings, imSources)}</span></label>}
          <label className="flex flex-col gap-1"><span className="text-caption font-medium text-content-secondary">{tr('请输入项目名称「{0}」以确认永久删除', project.name)}</span>
            <input value={typed} onChange={(e) => setTyped(e.target.value)} placeholder={project.name} className={INPUT_CLS} />
          </label>
        </div>
      )}
    </Dialog>
  )
}
