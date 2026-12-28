import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Diff, Plus, RefreshCw, RotateCcw, Settings2, Trash2, UploadCloud } from 'lucide-react'
import { useState } from 'react'
import { api } from '../../lib/api.ts'
import { useLocale } from '../../lib/i18n-react.ts'
import { useStateSnapshot } from '../../lib/store.ts'
import { Button, Dialog, EmptyState, ErrorState, IdChip, LoadingState, Lozenge, PageHeader, Sheet, toast } from '../ui/index.ts'
import { Callout, Field, INPUT_CLS, SimpleTable, useConfirm } from './shared.tsx'

type Skill = { slug: string; name: string; description: string; bytes: number; files: number; revision: string }
type Source = { id: string; name: string; remote: string; branch: string; subpath: string; commit: string; updated: number; skills: Skill[] }
type SkillDiff = { added: string[]; removed: string[]; modified: string[]; bytesDelta: number }
type Grant = { source: string; slug: string; revision: string; machines: string[]; pendingRevision?: string; removedUpstream?: boolean; pendingDiff?: SkillDiff; previousRevision?: string }
type LegacySkill = { slug: string; source: string; machines: string[]; enabled?: boolean; quarantined?: boolean; loading?: string }
type Registry = { sources: Source[]; grants: Grant[]; legacySkills?: LegacySkill[] }
type ModalState = { kind: 'reg'; name: string; remote: string; branch: string; subpath: string } | { kind: 'grant'; source: Source; skill: Skill; machines: string[] } | { kind: 'adopt'; source: Source; skill: Skill; grant: Grant }

export function SkillsPage() {
  const { tr, fmtDate, lang } = useLocale()
  const state = useStateSnapshot()
  const qc = useQueryClient()
  const { ask, dialog: confirmDialog } = useConfirm()
  const fmtNum = new Intl.NumberFormat(lang)
  const q = useQuery({ queryKey: ['skills'], queryFn: () => api<Registry>('/api/skill-sources') })

  const [selectedId, setSelectedId] = useState<string | null>(null), [filter, setFilter] = useState('')
  const [modal, setModal] = useState<ModalState | null>(null), [busy, setBusy] = useState(false), [err, setErr] = useState<string | null>(null)
  const refresh = () => qc.invalidateQueries({ queryKey: ['skills'] })
  const sources = q.data?.sources ?? [], grants = q.data?.grants ?? [], selected = selectedId ? sources.find((s) => s.id === selectedId) ?? null : null

  const syncMachines = async (ids: string[]) => {
    const online = ids.filter((id) => state.nodes.some((n) => n.id === id && n.online))
    if (!online.length) { toast(tr('在线机器为空，无法执行此操作。')); return }
    let inst = 0, upd = 0, pres = 0
    for (const node of online) { const r = await api<{ installed?: string[]; updated?: string[]; preservedPersonal?: string[] }>('/api/skills/sync', { node }); inst += r?.installed?.length ?? 0; upd += r?.updated?.length ?? 0; pres += r?.preservedPersonal?.length ?? 0 }
    toast({ title: tr('已同步技能（安装 {0} · 更新 {1} · 保留个人 {2}）', inst, upd, pres), tone: 'success' })
  }

  const submitModal = async () => {
    if (!modal) return
    setBusy(true); setErr(null)
    try {
      if (modal.kind === 'reg') await api('/api/skill-sources', { action: 'register', name: modal.name, remote: modal.remote, branch: modal.branch, subpath: modal.subpath })
      else if (modal.kind === 'grant') await api('/api/skills', { source: modal.source.id, slug: modal.skill.slug, revision: modal.skill.revision, machines: modal.machines })
      else { await api('/api/skills/adopt', { source: modal.source.id, slug: modal.skill.slug }); toast({ title: tr('已采纳新版本，可立即同步到机器'), tone: 'success' }) }
      setModal(null); await refresh()
    } catch (e) { setErr((e as Error).message) } finally { setBusy(false) }
  }

  const sourceIds = new Set(sources.map((s) => s.id)), legacy: LegacySkill[] = [...(q.data?.legacySkills ?? [])], seen = new Set(legacy.map((x) => `${x.source}:${x.slug}`))
  for (const g of grants) if (!sourceIds.has(g.source) && !seen.has(`${g.source}:${g.slug}`)) { seen.add(`${g.source}:${g.slug}`); legacy.push({ slug: g.slug, source: g.source, machines: g.machines, enabled: true }) }
  const filteredSkills = selected ? selected.skills.filter((s) => !filter.trim() || `${s.name} ${s.slug} ${s.description}`.toLowerCase().includes(filter.trim().toLowerCase())) : []

  return (
    <div className="flex flex-col gap-5">
      <PageHeader title={tr('个人技能')} subtitle={tr('仅在登记和手动更新时从 Git 读取。内容有变化时，请重新选择可用机器。')} actions={<Button size="sm" variant="primary" onClick={() => { setErr(null); setModal({ kind: 'reg', name: '', remote: '', branch: 'main', subpath: '' }) }}><Plus className="h-3.5 w-3.5" aria-hidden="true" />{tr('登记技能源')}</Button>} />
      {q.isLoading ? <LoadingState /> : q.error ? <ErrorState message={(q.error as Error).message} onRetry={() => void q.refetch()} /> : !sources.length && !legacy.length ? <EmptyState title={tr('还没有登记个人技能源。')} /> : (
        <div className="flex flex-col gap-3">
          {sources.map((src) => {
            const pendingCount = src.skills.filter((sk) => { const g = grants.find((x) => x.source === src.id && x.slug === sk.slug); return Boolean(g && (g.pendingRevision || g.removedUpstream || (g.revision && g.revision !== sk.revision))) }).length
            return (
              <section key={src.id} className="flex flex-wrap items-center justify-between gap-3 rounded-card border border-border bg-card p-4">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2"><h2 className="m-0 text-subtitle font-semibold text-content">{src.name}</h2><Lozenge tone="neutral">{tr('{0} 项', src.skills.length)}</Lozenge>{src.skills.some((sk) => sk.files === 0 && sk.bytes === 0) && <Lozenge tone="warning">{tr('尚未拉取远端，点击刷新同步')}</Lozenge>}{pendingCount > 0 && <Lozenge tone="warning">{`${tr('有新版本待确认')} (${pendingCount})`}</Lozenge>}</div>
                  <div className="mt-1 flex flex-wrap items-center gap-2 text-caption text-content-secondary tabular"><span className="truncate">{`${src.remote} · ${src.branch} · ${src.subpath || tr('根目录')}`}</span><IdChip id={src.commit} label={src.commit.slice(0, 12)} /><span>{fmtDate(src.updated)}</span></div>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <Button size="sm" variant="primary" onClick={() => { setFilter(''); setSelectedId(src.id) }}><Settings2 className="h-3.5 w-3.5" aria-hidden="true" />{tr('管理技能')}</Button>
                  <Button size="sm" onClick={async () => { try { await api('/api/skill-sources', { action: 'refresh', id: src.id, commit: src.commit }); toast({ title: tr('已更新技能源'), tone: 'success' }); await refresh() } catch (e) { toast(e as Error) } }}><RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />{tr('手动更新')}</Button>
                  <Button size="sm" variant="danger" aria-label={tr('移除 ') + src.name} onClick={() => ask({ title: tr('移除技能源'), desc: tr('将移除「{0}」的索引并撤销全部授权。原始 Git 仓库不变。', src.name), label: tr('确认移除'), danger: true, run: async () => { await api('/api/skill-sources', { action: 'remove', id: src.id, commit: src.commit }); if (selectedId === src.id) setSelectedId(null); await refresh() } })}><Trash2 className="h-3.5 w-3.5" aria-hidden="true" /></Button>
                </div>
              </section>
            )
          })}
          {legacy.length > 0 && (
            <details open className="rounded-card border border-border bg-card p-4">
              <summary className="flex cursor-pointer list-none items-center gap-2 text-ui font-semibold text-content"><span>{tr('已迁移的本地技能')}</span><Lozenge tone="neutral">{tr('{0} 项', legacy.length)}</Lozenge></summary>
              <p className="mt-2 mb-3 text-caption text-content-secondary">{tr('来自旧版迁移的本地或非 Git 技能授权记录。')}</p>
              <SimpleTable flush label={tr('已迁移的本地技能')} headers={[{ label: tr('技能') }, { label: tr('状态') }, { label: tr('来源') }, { label: tr('授权机器') }]} rows={legacy.map((it) => ({ key: `${it.source}:${it.slug}`, cells: [<span className="font-medium text-content">{it.slug}</span>, <Lozenge tone={it.quarantined ? 'warning' : it.enabled === false ? 'neutral' : 'success'}>{it.quarantined ? tr('已隔离') : it.enabled === false ? tr('已停用') : tr('已启用')}</Lozenge>, <span className="text-content-secondary">{[it.source, it.loading].filter(Boolean).join(' · ') || '—'}</span>, <span className="text-content-secondary">{it.machines.map((id) => state.nodes.find((n) => n.id === id)?.name || id).join(', ') || tr('未授权机器')}</span>] }))} />
            </details>
          )}
        </div>
      )}

      <Sheet open={Boolean(selected)} onOpenChange={(o) => { if (!o) setSelectedId(null) }} title={selected?.name ?? ''} description={selected ? `${selected.remote} · ${selected.branch}` : undefined} widthClass="sm:w-[min(700px,95vw)]">
        {selected && <div className="flex flex-col gap-3">
          {selected.skills.length > 3 && <input value={filter} onChange={(e) => setFilter(e.target.value)} aria-label={tr('按技能名筛选')} placeholder={tr('按技能名筛选')} className={INPUT_CLS} />}
          <SimpleTable label={selected.name} empty={selected.skills.length ? tr('无匹配技能。') : tr('没有找到 SKILL.md。请核对分支和技能目录。')} headers={[{ label: tr('技能') }, { label: tr('状态') }, { label: tr('授权机器') }, { label: tr('操作'), align: 'right' }]} rows={filteredSkills.map((sk) => {
            const g = grants.find((x) => x.source === selected.id && x.slug === sk.slug), pending = Boolean(g && (g.pendingRevision || g.removedUpstream || (g.revision && g.revision !== sk.revision))), online = (g?.machines ?? []).filter((id) => state.nodes.some((n) => n.id === id && n.online))
            return {
              key: sk.slug,
              cells: [
                <div><div className="font-medium text-content">{sk.name}</div>{sk.description && <div className="text-caption text-content-secondary">{sk.description}</div>}<div className="text-caption text-content-tertiary">{tr('{0} 个文件 · {1} 字节', sk.files, fmtNum.format(sk.bytes))}</div></div>,
                <Lozenge tone={pending ? 'warning' : g?.machines.length ? 'success' : 'neutral'}>{pending ? tr('有新版本待确认') : g?.machines.length ? tr('已启用') : tr('未授权机器')}</Lozenge>,
                <Button size="sm" onClick={() => { setErr(null); setModal({ kind: 'grant', source: selected, skill: sk, machines: [...(g?.machines ?? [])] }) }}>{g ? tr('{0} 台机器', g.machines.length) : tr('选择机器')}</Button>,
                <div className="flex flex-wrap items-center justify-end gap-1.5">
                  {g && pending && <Button size="sm" variant="primary" onClick={() => { setErr(null); setModal({ kind: 'adopt', source: selected, skill: sk, grant: g }) }}><Diff className="h-3.5 w-3.5" aria-hidden="true" />{tr('查看变更并采纳')}</Button>}
                  {g?.previousRevision && <Button size="sm" onClick={() => ask({ title: tr('回滚授权版本'), desc: tr('将主机授权「{0}」回滚到上一已采纳版本？', sk.name), label: tr('回滚授权版本'), run: async () => { await api('/api/skills/rollback', { source: selected.id, slug: sk.slug }); toast({ title: tr('已回滚主机授权版本'), tone: 'success' }); await refresh() } })}><RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />{tr('回滚授权版本')}</Button>}
                  {(g?.machines.length ?? 0) > 0 && <><Button size="sm" disabled={!online.length} onClick={() => void syncMachines(g!.machines)}><UploadCloud className="h-3.5 w-3.5" aria-hidden="true" />{tr('同步到机器')}</Button><Button size="sm" disabled={!online.length} onClick={() => ask({ title: tr('确认回滚技能'), desc: tr('在已授权在线机器上将「{0}」回滚到上一镜像版本？', sk.name), label: tr('回滚版本'), run: async () => { for (const node of online) await api('/api/skills/rollback', { node, slug: sk.slug }); toast({ title: tr('已回滚技能版本'), tone: 'success' }); await refresh() } })}><RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />{tr('回滚版本')}</Button></>}
                </div>,
              ],
            }
          })} />
        </div>}
      </Sheet>

      <Dialog open={Boolean(modal)} onOpenChange={(o) => { if (!o) setModal(null) }} title={modal?.kind === 'reg' ? tr('登记个人技能源') : modal?.kind === 'grant' ? modal.skill.name : modal ? `${tr('技能变更预览')} · ${modal.skill.name}` : ''} description={modal?.kind === 'grant' ? tr('选择允许读取此版本的机器。取消所有选择将撤销授权。') : undefined} size={modal?.kind === 'adopt' ? 'lg' : 'md'} error={err} footer={<><Button disabled={busy} onClick={() => setModal(null)}>{tr('取消')}</Button><Button variant="primary" disabled={busy} onClick={() => void submitModal()}>{modal?.kind === 'reg' ? tr('登记并读取') : modal?.kind === 'grant' ? tr('保存范围') : tr('采纳更新')}</Button></>}>
        {modal?.kind === 'reg' && <div className="flex flex-col gap-3"><Field label={tr('名称')}><input value={modal.name} onChange={(e) => setModal((p) => p?.kind === 'reg' ? { ...p, name: e.target.value } : p)} placeholder={tr('个人技能库')} className={INPUT_CLS} /></Field><Field label={tr('Git 仓库')}><input value={modal.remote} onChange={(e) => setModal((p) => p?.kind === 'reg' ? { ...p, remote: e.target.value } : p)} placeholder={tr('HTTPS、SSH 或主机上的绝对路径')} className={INPUT_CLS} /></Field><Field label={tr('分支')}><input value={modal.branch} onChange={(e) => setModal((p) => p?.kind === 'reg' ? { ...p, branch: e.target.value } : p)} className={INPUT_CLS} /></Field><Field label={tr('技能子目录')} hint={tr('请使用主机已有的 Git 登录。只读取已提交的文件。')}><input value={modal.subpath} onChange={(e) => setModal((p) => p?.kind === 'reg' ? { ...p, subpath: e.target.value } : p)} placeholder={tr('留空使用仓库根目录')} className={INPUT_CLS} /></Field></div>}
        {modal?.kind === 'grant' && <div className="flex flex-col gap-2.5"><IdChip id={modal.skill.revision} />{state.nodes.map((n) => <label key={n.id} className="flex items-center gap-2 text-ui cursor-pointer"><input type="checkbox" checked={modal.machines.includes(n.id)} onChange={(e) => setModal((p) => p?.kind === 'grant' ? { ...p, machines: e.target.checked ? [...new Set([...p.machines, n.id])] : p.machines.filter((x) => x !== n.id) } : p)} /><span className="flex-1">{n.name}</span><Lozenge tone={n.online ? 'success' : 'neutral'}>{n.online ? tr('在线') : tr('离线')}</Lozenge></label>)}</div>}
        {modal?.kind === 'adopt' && (
          <div className="flex flex-col gap-3">
            <div className="flex flex-wrap items-center gap-2"><IdChip id={modal.grant.revision} />{modal.grant.pendingRevision && <><span className="text-content-secondary">→</span><IdChip id={modal.grant.pendingRevision} /></>}</div>
            {modal.grant.removedUpstream && <Callout tone="warning"><span>{tr('上游已移除此技能')}</span></Callout>}
            {modal.grant.pendingDiff ? <div className="flex flex-col gap-2">
              <div className="flex flex-wrap items-center gap-2 text-caption tabular">{modal.grant.pendingDiff.added.length > 0 && <Lozenge tone="success">{`${tr('新增文件')} ${modal.grant.pendingDiff.added.length}`}</Lozenge>}{modal.grant.pendingDiff.modified.length > 0 && <Lozenge tone="info">{`${tr('修改文件')} ${modal.grant.pendingDiff.modified.length}`}</Lozenge>}{modal.grant.pendingDiff.removed.length > 0 && <Lozenge tone="danger">{`${tr('删除文件列表')} ${modal.grant.pendingDiff.removed.length}`}</Lozenge>}<span>{tr('大小变化：{0} 字节', `${modal.grant.pendingDiff.bytesDelta > 0 ? '+' : ''}${fmtNum.format(modal.grant.pendingDiff.bytesDelta)}`)}</span></div>
              <div className="max-h-56 overflow-auto rounded-card border border-border-subtle bg-rail p-2.5 font-code text-caption">{modal.grant.pendingDiff.added.map((f) => <div key={`a:${f}`} className="text-status-success-fg">{`+ ${f}`}</div>)}{modal.grant.pendingDiff.modified.map((f) => <div key={`m:${f}`} className="text-status-info-fg">{`~ ${f}`}</div>)}{modal.grant.pendingDiff.removed.map((f) => <div key={`r:${f}`} className="text-status-danger-fg">{`- ${f}`}</div>)}</div>
            </div> : <p className="m-0 text-caption text-content-secondary">{tr('无详细文件差异记录。')}</p>}
          </div>
        )}
      </Dialog>
      {confirmDialog}
    </div>
  )
}
