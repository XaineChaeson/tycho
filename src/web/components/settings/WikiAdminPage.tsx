import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
  ArrowUpRight, BookMarked, CloudSync, FolderGit2, Link2, Search, Shield, Trash2, Upload,
} from 'lucide-react'
import { useMemo, useState } from 'react'
import { api } from '../../lib/api.ts'
import { useLocale } from '../../lib/i18n-react.ts'
import { navigateProject } from '../../lib/router.ts'
import { useStateSnapshot } from '../../lib/store.ts'
import { DataTable, type DataColumn } from '../ui/DataTable.tsx'
import {
  Button, Checkbox, Dialog, EmptyState, ErrorState, KpiStrip, Lozenge, PageHeader, Select,
  SettingsGroup, SkeletonCard, toast, type SelectOption, type StatusTone,
} from '../ui/index.ts'
import { Callout, Field, INPUT_CLS, SimpleTable, TEXTAREA_CLS, useConfirm } from './shared.tsx'

type VaultGrant = { readPrefixes?: string[]; writePrefixes?: string[]; pinnedCommit?: string }
type Vault = {
  id: string
  name: string
  projects: string[]
  branch: string
  remote?: string
  readPrefixes?: string[]
  writePrefixes?: string[]
  pinnedCommit?: string
  grants?: Record<string, VaultGrant>
}
type LintIssueRow = {
  kind: 'broken_link' | 'overdue_review' | 'conflict_marker' | 'other'
  path: string
  message: string
  target?: string
}

function normalizeIssues(raw: unknown): LintIssueRow[] {
  if (!Array.isArray(raw)) return []
  return raw.map((item: any) => {
    if (typeof item === 'string') return { kind: 'other', path: '', message: item }
    const k = item?.kind || item?.type
    const kind: LintIssueRow['kind'] =
      k === 'broken_link' || k === 'overdue_review' || k === 'conflict_marker' ? k : 'other'
    return {
      kind,
      path: String(item?.path ?? ''),
      message: String(item?.message || item?.target || ''),
      target: item?.target ? String(item.target) : undefined,
    }
  })
}

export function WikiAdminPage() {
  const { tr } = useLocale()
  const state = useStateSnapshot()
  const qc = useQueryClient()
  const { ask, dialog: confirmDialog } = useConfirm()

  const activeProjects = useMemo(() => state.projects.filter((p) => !p.archived), [state.projects])
  const q = useQuery({
    queryKey: ['wiki-vaults'],
    queryFn: () => api<{ vaults: Vault[] }>('/api/wiki'),
  })

  const [cfg, setCfg] = useState<{
    existing?: Vault
    name: string
    remote: string
    branch: string
    projects: string[]
  } | null>(null)
  const [grant, setGrant] = useState<{
    vault: Vault
    projectId: string
    readText: string
    writeText: string
    pinnedCommit: string
  } | null>(null)
  const [lint, setLint] = useState<{ title: string; projectId: string; issues: LintIssueRow[] } | null>(null)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)

  const refresh = () => qc.invalidateQueries({ queryKey: ['wiki-vaults'] })
  const parseLines = (s: string) => s.split(/\r?\n/).map((x) => x.trim()).filter(Boolean)

  const firstProjectForVault = (v: Vault) =>
    v.projects.find((id) => activeProjects.some((p) => p.id === id)) || v.projects[0] || ''

  const openGrants = (v: Vault, projId?: string) => {
    const pid = projId || firstProjectForVault(v) || activeProjects[0]?.id || ''
    const g = v.grants?.[pid] ?? {
      readPrefixes: v.readPrefixes,
      writePrefixes: v.writePrefixes,
      pinnedCommit: v.pinnedCommit,
    }
    setErr(null)
    setGrant({
      vault: v,
      projectId: pid,
      readText: (g.readPrefixes ?? []).join('\n'),
      writeText: (g.writePrefixes ?? []).join('\n'),
      pinnedCommit: g.pinnedCommit ?? '',
    })
  }

  const runAction = async (v: Vault, action: 'sync' | 'push' | 'lint') => {
    const project = firstProjectForVault(v)
    try {
      if (action === 'lint') {
        const r = await api<{ issues?: unknown[] }>(
          `/api/wiki/lint?${new URLSearchParams({ project, vault_id: v.id })}`,
        )
        setLint({
          title: `${tr('知识库巡检')} · ${v.name}`,
          projectId: project,
          issues: normalizeIssues(r?.issues),
        })
      } else if (action === 'sync') {
        const r = await api<{ state: string; commit: string }>('/api/wiki/sync', {
          project,
          vault_id: v.id,
        })
        const labels: Record<string, string> = {
          pushed: tr('已推送本地提交'),
          pulled: tr('已更新本地版本'),
          current: tr('与远端一致'),
        }
        toast({ title: `${labels[r.state] ?? r.state} · ${r.commit.slice(0, 9)}`, tone: 'success' })
      } else {
        await api('/api/wiki/push', { project, vault_id: v.id })
        toast({ title: tr('已推送到远端'), tone: 'success' })
      }
    } catch (e) {
      toast(e as Error)
    }
  }

  const vaults = q.data?.vaults ?? []

  const kpis = useMemo(() => {
    const linkedSet = new Set<string>()
    let remoteCount = 0
    let pinnedCount = 0
    for (const v of vaults) {
      if (v.remote) remoteCount++
      const hasPinned =
        Boolean(v.pinnedCommit) ||
        Object.values(v.grants ?? {}).some((g) => Boolean(g?.pinnedCommit))
      if (hasPinned) pinnedCount++
      for (const pid of v.projects) linkedSet.add(pid)
    }
    return { total: vaults.length, linked: linkedSet.size, remoteCount, pinnedCount }
  }, [vaults])

  const grantProjectOptions = useMemo<SelectOption[]>(() => {
    if (!grant) return []
    return activeProjects
      .filter((p) => grant.vault.projects.includes(p.id))
      .map((p) => ({ value: p.id, label: p.name }))
  }, [grant, activeProjects])

  const lintColumns: DataColumn<LintIssueRow>[] = useMemo(() => {
    const kindMeta = (k: LintIssueRow['kind']): { label: string; tone: StatusTone } => {
      if (k === 'broken_link') return { label: tr('断链'), tone: 'danger' }
      if (k === 'overdue_review') return { label: tr('复核过期'), tone: 'warning' }
      if (k === 'conflict_marker') return { label: tr('冲突标记'), tone: 'danger' }
      return { label: tr('检查问题'), tone: 'neutral' }
    }
    return [
      {
        id: 'kind',
        header: tr('类型'),
        accessorKey: 'kind',
        cell: ({ row }) => {
          const m = kindMeta(row.original.kind)
          return <Lozenge tone={m.tone}>{m.label}</Lozenge>
        },
      },
      {
        id: 'path',
        header: tr('路径'),
        accessorKey: 'path',
        cell: ({ row }) => (
          <code translate="no" className="font-code text-caption text-content break-all">
            {row.original.path || '—'}
          </code>
        ),
      },
      {
        id: 'message',
        header: tr('说明'),
        accessorKey: 'message',
        cell: ({ row }) => (
          <span className="text-caption text-content-secondary">{row.original.message || '—'}</span>
        ),
      },
      {
        id: 'action',
        header: () => <span className="ml-auto">{tr('操作')}</span>,
        enableSorting: false,
        cell: () =>
          lint?.projectId ? (
            <div className="flex justify-end">
              <Button
                size="sm"
                variant="ghost"
                onClick={() => {
                  const pid = lint.projectId
                  setLint(null)
                  navigateProject(pid, undefined, 'wiki')
                }}
              >
                <span>{tr('前往修复')}</span>
                <ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
              </Button>
            </div>
          ) : null,
      },
    ]
  }, [tr, lint?.projectId])

  const lintCounts = useMemo(() => {
    const issues = lint?.issues ?? []
    return {
      broken: issues.filter((i) => i.kind === 'broken_link').length,
      overdue: issues.filter((i) => i.kind === 'overdue_review').length,
      conflict: issues.filter((i) => i.kind === 'conflict_marker').length,
    }
  }, [lint?.issues])

  return (
    <div className="flex flex-col gap-5">
      <PageHeader
        title={tr('知识库管理')}
        subtitle={tr('从已有仓库读取 Markdown，或在主机建立本地知识库。原生 Agent 可通过 MCP 检索和维护项目资料。')}
        actions={
          activeProjects.length > 0 && (
            <Button
              size="sm"
              variant="primary"
              onClick={() => {
                setErr(null)
                setCfg({ name: '', remote: '', branch: '', projects: [activeProjects[0]!.id] })
              }}
            >
              <FolderGit2 className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{tr('连接知识库')}</span>
            </Button>
          )
        }
      />

      {!q.isLoading && !q.error && (
        <KpiStrip
          columns={4}
          items={[
            { label: tr('已连接知识库'), value: kpis.total, icon: <BookMarked className="h-4 w-4" /> },
            { label: tr('关联项目覆盖'), value: kpis.linked, icon: <Link2 className="h-4 w-4" /> },
            { label: tr('远端同步仓库'), value: kpis.remoteCount, icon: <CloudSync className="h-4 w-4" /> },
            {
              label: tr('只读固定版本'),
              value: kpis.pinnedCount,
              tone: kpis.pinnedCount > 0 ? 'warning' : 'neutral',
              icon: <Shield className="h-4 w-4" />,
            },
          ]}
        />
      )}

      {q.isLoading ? (
        <SkeletonCard rows={3} />
      ) : q.error ? (
        <ErrorState message={(q.error as Error).message} onRetry={() => void q.refetch()} />
      ) : !vaults.length ? (
        <EmptyState
          icon={<BookMarked className="h-5 w-5" />}
          title={tr('连接 Git 仓库，开始整理知识')}
          description={activeProjects.length ? undefined : tr('请先创建一个项目。')}
        />
      ) : (
        <div className="flex flex-col gap-4">
          {vaults.map((v) => {
            const openPid = firstProjectForVault(v)
            return (
              <SettingsGroup
                key={v.id}
                icon={<BookMarked className="h-4 w-4" />}
                title={v.name}
                description={v.remote || tr('主机本地知识库')}
                badge={
                  <>
                    <Lozenge tone="neutral">{v.branch}</Lozenge>
                    {v.pinnedCommit && (
                      <Lozenge tone="warning">{tr('只读固定版本 · {0}', v.pinnedCommit.slice(0, 9))}</Lozenge>
                    )}
                  </>
                }
                actions={
                  <>
                    {openPid && (
                      <Button size="sm" variant="primary" onClick={() => navigateProject(openPid, undefined, 'wiki')}>
                        <span>{tr('打开浏览')}</span>
                        <ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
                      </Button>
                    )}
                    <Button size="sm" onClick={() => void runAction(v, 'lint')}>
                      <Search className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>{tr('检查问题')}</span>
                    </Button>
                    {v.remote && (
                      <>
                        <Button size="sm" onClick={() => void runAction(v, 'sync')}>
                          <CloudSync className="h-3.5 w-3.5" aria-hidden="true" />
                          <span>{tr('同步')}</span>
                        </Button>
                        <Button size="sm" onClick={() => void runAction(v, 'push')}>
                          <Upload className="h-3.5 w-3.5" aria-hidden="true" />
                          <span>{tr('推送远端')}</span>
                        </Button>
                      </>
                    )}
                    <Button
                      size="sm"
                      onClick={() => {
                        setErr(null)
                        setCfg({
                          existing: v,
                          name: v.name,
                          remote: v.remote ?? '',
                          branch: v.branch,
                          projects: [...v.projects],
                        })
                      }}
                    >
                      <Link2 className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>{tr('管理关联')}</span>
                    </Button>
                    <Button
                      size="sm"
                      variant="danger"
                      onClick={() =>
                        ask({
                          title: tr('确认解除知识库关联'),
                          desc: tr('解除「{0}」在 Tycho 中的登记？本地 Git 仓库文件不会被删除。', v.name),
                          label: tr('解除关联'),
                          danger: true,
                          run: async () => {
                            await api('/api/wiki/detach', { vault_id: v.id })
                            await refresh()
                          },
                        })
                      }
                    >
                      <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>{tr('解除关联')}</span>
                    </Button>
                  </>
                }
              >
                <SimpleTable
                  flush
                  label={`${v.name} · ${tr('权限与前缀')}`}
                  headers={[
                    { label: tr('项目') },
                    { label: tr('可读范围') },
                    { label: tr('可写范围') },
                    { label: tr('固定版本') },
                    { label: tr('操作'), align: 'right' },
                  ]}
                  rows={v.projects.map((pid) => {
                    const p = state.projects.find((x) => x.id === pid)
                    const g = v.grants?.[pid]
                    const rPref = g?.readPrefixes ?? v.readPrefixes
                    const wPref = g?.writePrefixes ?? v.writePrefixes
                    const pin = g?.pinnedCommit ?? v.pinnedCommit
                    return {
                      key: pid,
                      cells: [
                        <span className="font-medium text-content">
                          {p?.name || tr('已归档项目')}
                        </span>,
                        rPref && rPref.length > 0 ? (
                          <code translate="no" className="font-code text-caption text-content-secondary">
                            {rPref.join(', ')}
                          </code>
                        ) : (
                          <span className="text-caption text-content-secondary">{tr('全部')}</span>
                        ),
                        wPref && wPref.length > 0 ? (
                          <code translate="no" className="font-code text-caption text-content-secondary">
                            {wPref.join(', ')}
                          </code>
                        ) : (
                          <Lozenge tone="neutral">{tr('只读权限')}</Lozenge>
                        ),
                        pin ? (
                          <Lozenge tone="warning">{`@${pin.slice(0, 7)}`}</Lozenge>
                        ) : (
                          <span className="text-caption text-content-secondary">{tr('最新分支')}</span>
                        ),
                        <div className="flex items-center justify-end gap-1.5">
                          <Button size="sm" variant="ghost" onClick={() => openGrants(v, pid)}>
                            <Shield className="h-3.5 w-3.5" aria-hidden="true" />
                            <span>{tr('权限与前缀')}</span>
                          </Button>
                          {p && !p.archived && (
                            <Button
                              size="sm"
                              variant="ghost"
                              onClick={() => navigateProject(pid, undefined, 'wiki')}
                            >
                              <span>{tr('打开浏览')}</span>
                              <ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
                            </Button>
                          )}
                        </div>,
                      ],
                    }
                  })}
                />
              </SettingsGroup>
            )
          })}
        </div>
      )}

      <Dialog
        open={Boolean(cfg)}
        onOpenChange={(o) => { if (!o) setCfg(null) }}
        title={cfg?.existing ? tr('关联项目') : tr('连接 Git 知识库')}
        error={err}
        footer={
          <>
            <Button disabled={busy} onClick={() => setCfg(null)}>{tr('取消')}</Button>
            <Button
              variant="primary"
              disabled={busy}
              onClick={async () => {
                if (!cfg) return
                if (!cfg.projects.length) {
                  setErr(tr('请至少选择一个项目。'))
                  return
                }
                setBusy(true)
                setErr(null)
                try {
                  if (cfg.existing) {
                    await api('/api/wiki/projects', { vault_id: cfg.existing.id, projects: cfg.projects })
                  } else {
                    await api('/api/wiki/register', {
                      projects: cfg.projects,
                      name: cfg.name.trim(),
                      remote: cfg.remote.trim(),
                      branch: cfg.branch.trim(),
                    })
                  }
                  setCfg(null)
                  await refresh()
                } catch (e) {
                  setErr((e as Error).message)
                } finally {
                  setBusy(false)
                }
              }}
            >
              {cfg?.existing ? tr('保存关联') : tr('连接知识库')}
            </Button>
          </>
        }
      >
        {cfg && (
          <div className="flex flex-col gap-3">
            {!cfg.existing && (
              <>
                <Field label={tr('知识库名称')}>
                  <input
                    value={cfg.name}
                    onChange={(e) => setCfg((p) => (p ? { ...p, name: e.target.value } : null))}
                    placeholder={tr('项目资料')}
                    className={INPUT_CLS}
                  />
                </Field>
                <Field label={tr('Git 远端地址或主机上的绝对路径')}>
                  <input
                    value={cfg.remote}
                    onChange={(e) => setCfg((p) => (p ? { ...p, remote: e.target.value } : null))}
                    placeholder={tr('可留空，创建主机本地仓库')}
                    className={INPUT_CLS}
                  />
                </Field>
                <Field label={tr('分支')}>
                  <input
                    value={cfg.branch}
                    onChange={(e) => setCfg((p) => (p ? { ...p, branch: e.target.value } : null))}
                    placeholder={tr('自动识别默认分支')}
                    className={INPUT_CLS}
                  />
                </Field>
              </>
            )}
            <div className="flex flex-col gap-2">
              <span className="text-caption font-medium text-content-secondary">
                {tr('允许使用的项目')}
              </span>
              <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                {activeProjects.map((p) => (
                  <Checkbox
                    key={p.id}
                    label={p.name}
                    checked={cfg.projects.includes(p.id)}
                    onCheckedChange={(checked) =>
                      setCfg((c) =>
                        c
                          ? {
                              ...c,
                              projects: checked
                                ? [...new Set([...c.projects, p.id])]
                                : c.projects.filter((x) => x !== p.id),
                            }
                          : null,
                      )
                    }
                  />
                ))}
              </div>
            </div>
          </div>
        )}
      </Dialog>

      <Dialog
        open={Boolean(grant)}
        onOpenChange={(o) => { if (!o) setGrant(null) }}
        title={tr('权限与前缀')}
        description={grant?.vault.name}
        error={err}
        footer={
          <>
            <Button disabled={busy} onClick={() => setGrant(null)}>{tr('取消')}</Button>
            <Button
              variant="primary"
              disabled={busy}
              onClick={async () => {
                if (!grant) return
                setBusy(true)
                setErr(null)
                try {
                  const rLines = parseLines(grant.readText)
                  await api('/api/wiki/grants', {
                    project: grant.projectId,
                    vault_id: grant.vault.id,
                    readPrefixes: rLines.length ? rLines : null,
                    writePrefixes: parseLines(grant.writeText),
                    pinnedCommit: grant.pinnedCommit.trim() || null,
                  })
                  toast({ title: tr('已更新知识库权限'), tone: 'success' })
                  setGrant(null)
                  await refresh()
                } catch (e) {
                  setErr((e as Error).message)
                } finally {
                  setBusy(false)
                }
              }}
            >
              {tr('保存')}
            </Button>
          </>
        }
      >
        {grant && (
          <div className="flex flex-col gap-3">
            <div className="flex flex-col gap-1">
              <span className="text-caption font-medium text-content-secondary">{tr('选择项目')}</span>
              <Select
                ariaLabel={tr('选择项目')}
                value={grant.projectId}
                onValueChange={(nextPid) => openGrants(grant.vault, nextPid)}
                options={grantProjectOptions}
              />
            </div>
            <Field label={tr('可读前缀（每行一个，留空表示全部）')}>
              <textarea
                rows={3}
                value={grant.readText}
                onChange={(e) => setGrant((p) => (p ? { ...p, readText: e.target.value } : null))}
                className={TEXTAREA_CLS}
              />
            </Field>
            <Field label={tr('可写前缀（每行一个，留空表示只读）')}>
              <textarea
                rows={3}
                value={grant.writeText}
                onChange={(e) => setGrant((p) => (p ? { ...p, writeText: e.target.value } : null))}
                className={TEXTAREA_CLS}
              />
            </Field>
            <Field label={tr('固定只读提交（可选 SHA）')}>
              <input
                spellCheck={false}
                autoComplete="off"
                value={grant.pinnedCommit}
                onChange={(e) => setGrant((p) => (p ? { ...p, pinnedCommit: e.target.value } : null))}
                className={INPUT_CLS}
              />
            </Field>
          </div>
        )}
      </Dialog>

      <Dialog
        open={Boolean(lint)}
        onOpenChange={(o) => { if (!o) setLint(null) }}
        title={lint?.title ?? tr('知识库巡检')}
        size="xl"
        footer={<Button variant="primary" onClick={() => setLint(null)}>{tr('关闭')}</Button>}
      >
        {lint && (
          lint.issues.length === 0 ? (
            <Callout tone="success">
              <span>{tr('未发现断链、过期页或冲突标记。')}</span>
            </Callout>
          ) : (
            <div className="flex flex-col gap-3">
              <div className="flex flex-wrap items-center gap-2">
                <Lozenge tone={lintCounts.broken > 0 ? 'danger' : 'neutral'}>
                  {`${tr('断链')} ${lintCounts.broken}`}
                </Lozenge>
                <Lozenge tone={lintCounts.overdue > 0 ? 'warning' : 'neutral'}>
                  {`${tr('复核过期')} ${lintCounts.overdue}`}
                </Lozenge>
                <Lozenge tone={lintCounts.conflict > 0 ? 'danger' : 'neutral'}>
                  {`${tr('冲突标记')} ${lintCounts.conflict}`}
                </Lozenge>
              </div>
              <DataTable data={lint.issues} columns={lintColumns} />
            </div>
          )
        )}
      </Dialog>

      {confirmDialog}
    </div>
  )
}
