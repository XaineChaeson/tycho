import { useQuery, useQueryClient } from '@tanstack/react-query'
import { CloudSync, FolderGit2, Link2, Search, Shield, Trash2, Upload } from 'lucide-react'
import { useState } from 'react'
import { api } from '../../lib/api.ts'
import { useLocale } from '../../lib/i18n-react.ts'
import { useStateSnapshot } from '../../lib/store.ts'
import { Button, Dialog, EmptyState, ErrorState, LoadingState, Lozenge, PageHeader, toast } from '../ui/index.ts'
import { CODE_BLOCK_CLS, Callout, Field, INPUT_CLS, SELECT_CLS, TEXTAREA_CLS, useConfirm } from './shared.tsx'

type VaultGrant = { readPrefixes?: string[]; writePrefixes?: string[]; pinnedCommit?: string }
type Vault = { id: string; name: string; projects: string[]; branch: string; remote?: string; readPrefixes?: string[]; writePrefixes?: string[]; pinnedCommit?: string; grants?: Record<string, VaultGrant> }

export function WikiAdminPage() {
  const { tr } = useLocale()
  const state = useStateSnapshot()
  const qc = useQueryClient()
  const { ask, dialog: confirmDialog } = useConfirm()
  const activeProjects = state.projects.filter((p) => !p.archived)
  const q = useQuery({ queryKey: ['wiki-vaults'], queryFn: () => api<{ vaults: Vault[] }>('/api/wiki') })
  const [cfg, setCfg] = useState<{ existing?: Vault; name: string; remote: string; branch: string; projects: string[] } | null>(null)
  const [grant, setGrant] = useState<{ vault: Vault; projectId: string; readText: string; writeText: string; pinnedCommit: string } | null>(null)
  const [lint, setLint] = useState<{ title: string; issues: string[] } | null>(null)
  const [busy, setBusy] = useState(false), [err, setErr] = useState<string | null>(null)

  const refresh = () => qc.invalidateQueries({ queryKey: ['wiki-vaults'] })
  const parseLines = (s: string) => s.split(/\r?\n/).map((x) => x.trim()).filter(Boolean)
  const openGrants = (v: Vault, projId?: string) => {
    const pid = projId || v.projects.find((id) => activeProjects.some((p) => p.id === id)) || activeProjects[0]?.id || ''
    const g = v.grants?.[pid] ?? { readPrefixes: v.readPrefixes, writePrefixes: v.writePrefixes, pinnedCommit: v.pinnedCommit }
    setErr(null); setGrant({ vault: v, projectId: pid, readText: (g.readPrefixes ?? []).join('\n'), writeText: (g.writePrefixes ?? []).join('\n'), pinnedCommit: g.pinnedCommit ?? '' })
  }

  const runAction = async (v: Vault, action: 'sync' | 'push' | 'lint') => {
    const project = v.projects.find((id) => activeProjects.some((p) => p.id === id)) || v.projects[0] || ''
    try {
      if (action === 'lint') {
        const r = await api<{ issues?: unknown[] }>(`/api/wiki/lint?${new URLSearchParams({ project, vault_id: v.id })}`)
        setLint({ title: `${tr('知识库巡检')} · ${v.name}`, issues: Array.isArray(r?.issues) ? r.issues.map((i: any) => typeof i === 'string' ? i : [i.kind || i.type, i.path, i.message || i.target].filter(Boolean).join(' · ')) : [] })
      } else if (action === 'sync') {
        const r = await api<{ state: string; commit: string }>('/api/wiki/sync', { project, vault_id: v.id })
        toast({ title: `${({ pushed: tr('已推送本地提交'), pulled: tr('已更新本地版本'), current: tr('与远端一致') }[r.state] ?? r.state)} · ${r.commit.slice(0, 9)}`, tone: 'success' })
      } else { await api('/api/wiki/push', { project, vault_id: v.id }); toast({ title: tr('已推送到远端'), tone: 'success' }) }
    } catch (e) { toast(e as Error) }
  }

  const vaults = q.data?.vaults ?? []
  return (
    <div className="flex flex-col gap-5">
      <PageHeader title={tr('知识库管理')} subtitle={tr('从已有仓库读取 Markdown，或在主机建立本地知识库。原生 Agent 可通过 MCP 检索和维护项目资料。')} actions={activeProjects.length > 0 && <Button size="sm" variant="primary" onClick={() => { setErr(null); setCfg({ name: '', remote: '', branch: '', projects: [activeProjects[0]!.id] }) }}><FolderGit2 className="h-3.5 w-3.5" aria-hidden="true" />{tr('连接知识库')}</Button>} />

      {q.isLoading ? <LoadingState /> : q.error ? <ErrorState message={(q.error as Error).message} onRetry={() => void q.refetch()} /> : !vaults.length ? <EmptyState title={tr('连接 Git 仓库，开始整理知识')} description={activeProjects.length ? undefined : tr('请先创建一个项目。')} /> : (
        <div className="flex flex-col gap-3">
          {vaults.map((v) => (
            <section key={v.id} className="flex flex-col gap-3 rounded-card border border-border bg-card p-4">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2"><h2 className="m-0 text-subtitle font-semibold text-content">{v.name}</h2><Lozenge tone="neutral">{v.branch}</Lozenge>{v.pinnedCommit && <Lozenge tone="warning">{tr('只读固定版本 · {0}', v.pinnedCommit.slice(0, 9))}</Lozenge>}</div>
                  <div className="mt-1 text-caption text-content-secondary">{v.remote || tr('可留空，创建主机本地仓库')}</div>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <Button size="sm" onClick={() => { setErr(null); setCfg({ existing: v, name: v.name, remote: v.remote ?? '', branch: v.branch, projects: [...v.projects] }) }}><Link2 className="h-3.5 w-3.5" aria-hidden="true" />{tr('关联项目')}</Button>
                  <Button size="sm" onClick={() => openGrants(v)}><Shield className="h-3.5 w-3.5" aria-hidden="true" />{tr('权限与前缀')}</Button>
                  <Button size="sm" onClick={() => void runAction(v, 'lint')}><Search className="h-3.5 w-3.5" aria-hidden="true" />{tr('检查问题')}</Button>
                  {v.remote && <><Button size="sm" onClick={() => void runAction(v, 'sync')}><CloudSync className="h-3.5 w-3.5" aria-hidden="true" />{tr('同步')}</Button><Button size="sm" onClick={() => void runAction(v, 'push')}><Upload className="h-3.5 w-3.5" aria-hidden="true" />{tr('推送远端')}</Button></>}
                  <Button size="sm" variant="danger" onClick={() => ask({ title: tr('确认解除知识库关联'), desc: tr('解除「{0}」在 Tycho 中的登记？本地 Git 仓库文件不会被删除。', v.name), label: tr('解除关联'), danger: true, run: async () => { await api('/api/wiki/detach', { vault_id: v.id }); await refresh() } })}><Trash2 className="h-3.5 w-3.5" aria-hidden="true" />{tr('解除关联')}</Button>
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-1.5">{v.projects.map((pid) => { const p = state.projects.find((x) => x.id === pid), g = v.grants?.[pid]; return <Lozenge key={pid} tone={g?.pinnedCommit ? 'warning' : 'info'}>{`${p?.name || tr('已归档项目')}${g?.pinnedCommit ? ` @${g.pinnedCommit.slice(0, 7)}` : ''}`}</Lozenge> })}</div>
            </section>
          ))}
        </div>
      )}

      <Dialog open={Boolean(cfg)} onOpenChange={(o) => { if (!o) setCfg(null) }} title={cfg?.existing ? tr('关联项目') : tr('连接 Git 知识库')} error={err} footer={<><Button disabled={busy} onClick={() => setCfg(null)}>{tr('取消')}</Button><Button variant="primary" disabled={busy} onClick={async () => { if (!cfg) return; if (!cfg.projects.length) { setErr(tr('请至少选择一个项目。')); return } setBusy(true); setErr(null); try { if (cfg.existing) await api('/api/wiki/projects', { vault_id: cfg.existing.id, projects: cfg.projects }); else await api('/api/wiki/register', { projects: cfg.projects, name: cfg.name.trim(), remote: cfg.remote.trim(), branch: cfg.branch.trim() }); setCfg(null); await refresh() } catch (e) { setErr((e as Error).message) } finally { setBusy(false) } }}>{cfg?.existing ? tr('保存关联') : tr('连接知识库')}</Button></>}>
        {cfg && (
          <div className="flex flex-col gap-3">
            {!cfg.existing && <><Field label={tr('知识库名称')}><input value={cfg.name} onChange={(e) => setCfg((p) => p ? { ...p, name: e.target.value } : null)} placeholder={tr('项目资料')} className={INPUT_CLS} /></Field><Field label={tr('Git 远端地址或主机上的绝对路径')}><input value={cfg.remote} onChange={(e) => setCfg((p) => p ? { ...p, remote: e.target.value } : null)} placeholder={tr('可留空，创建主机本地仓库')} className={INPUT_CLS} /></Field><Field label={tr('分支')}><input value={cfg.branch} onChange={(e) => setCfg((p) => p ? { ...p, branch: e.target.value } : null)} placeholder={tr('自动识别默认分支')} className={INPUT_CLS} /></Field></>}
            <div className="flex flex-col gap-1.5"><span className="text-caption font-medium text-content-secondary">{tr('允许使用的项目')}</span>{activeProjects.map((p) => <label key={p.id} className="inline-flex items-center gap-2 text-ui cursor-pointer"><input type="checkbox" checked={cfg.projects.includes(p.id)} onChange={(e) => setCfg((c) => c ? { ...c, projects: e.target.checked ? [...new Set([...c.projects, p.id])] : c.projects.filter((x) => x !== p.id) } : null)} /><span>{p.name}</span></label>)}</div>
          </div>
        )}
      </Dialog>

      <Dialog open={Boolean(grant)} onOpenChange={(o) => { if (!o) setGrant(null) }} title={tr('权限与前缀')} description={grant?.vault.name} error={err} footer={<><Button disabled={busy} onClick={() => setGrant(null)}>{tr('取消')}</Button><Button variant="primary" disabled={busy} onClick={async () => { if (!grant) return; setBusy(true); setErr(null); try { const rLines = parseLines(grant.readText); await api('/api/wiki/grants', { project: grant.projectId, vault_id: grant.vault.id, readPrefixes: rLines.length ? rLines : null, writePrefixes: parseLines(grant.writeText), pinnedCommit: grant.pinnedCommit.trim() || null }); toast({ title: tr('已更新知识库权限'), tone: 'success' }); setGrant(null); await refresh() } catch (e) { setErr((e as Error).message) } finally { setBusy(false) } }}>{tr('保存')}</Button></>}>
        {grant && (
          <div className="flex flex-col gap-3">
            <Field label={tr('选择项目')}><select value={grant.projectId} onChange={(e) => openGrants(grant.vault, e.target.value)} className={SELECT_CLS}>{activeProjects.filter((p) => grant.vault.projects.includes(p.id)).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select></Field>
            <Field label={tr('可读前缀（每行一个，留空表示全部）')}><textarea rows={3} value={grant.readText} onChange={(e) => setGrant((p) => p ? { ...p, readText: e.target.value } : null)} className={TEXTAREA_CLS} /></Field>
            <Field label={tr('可写前缀（每行一个，留空表示只读）')}><textarea rows={3} value={grant.writeText} onChange={(e) => setGrant((p) => p ? { ...p, writeText: e.target.value } : null)} className={TEXTAREA_CLS} /></Field>
            <Field label={tr('固定只读提交（可选 SHA）')}><input spellCheck={false} autoComplete="off" value={grant.pinnedCommit} onChange={(e) => setGrant((p) => p ? { ...p, pinnedCommit: e.target.value } : null)} className={INPUT_CLS} /></Field>
          </div>
        )}
      </Dialog>

      <Dialog open={Boolean(lint)} onOpenChange={(o) => { if (!o) setLint(null) }} title={lint?.title ?? tr('知识库巡检')} footer={<Button variant="primary" onClick={() => setLint(null)}>{tr('关闭')}</Button>}>
        {lint && (lint.issues.length ? <pre className={CODE_BLOCK_CLS}>{lint.issues.join('\n')}</pre> : <Callout tone="success"><span>{tr('未发现断链、过期页或冲突标记。')}</span></Callout>)}
      </Dialog>
      {confirmDialog}
    </div>
  )
}
