import {
  Activity, AlertTriangle, BookMarked, CheckCircle2, CloudSync, FolderGit2,
  Plus, RefreshCw, Save, Trash2, Upload,
} from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import type { Project } from '../../../contracts/api.ts'
import { api } from '../../lib/api.ts'
import { useLocale } from '../../lib/i18n-react.ts'
import { ProjectBadge } from '../shell/SidebarProjectItems.tsx'
import { Callout, Field, useConfirm } from '../settings/shared.tsx'
import {
  Button, Checkbox, Collapsible, Dialog, EmptyState, INPUT_CLS, Lozenge,
  SegmentedControl, Select, Sheet, Switch, cn, toast, type SelectOption,
} from '../ui/index.ts'
import {
  normalizeLintIssues, wt, type LintIssueRow, type Vault, type VaultGrant,
} from './wiki-helpers.ts'

const ICO = 'h-3.5 w-3.5'

export type WikiVaultManageSheetProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  vaults: Vault[]
  activeVaultId: string
  projects: Project[]
  suggestedFolders: string[]
  onSelectVault: (vaultId: string) => void
  onSelectPage?: (vaultId: string, path: string) => void
  onRefresh: () => Promise<void>
}

const parseFolderList = (raw: string) =>
  [...new Set(raw.split(/[,，\n]/).map((s) => s.trim().replace(/^\/+|\/+$/g, '')).filter(Boolean))]

function ProjectMountRow(props: {
  vault: Vault; project: Project; grant?: VaultGrant; connected: boolean
  suggestedFolders: string[]; onRefresh: () => Promise<void>
}) {
  const { vault, project, grant, connected, suggestedFolders, onRefresh } = props
  const { tr, trLabel, lang } = useLocale()
  const t = (zh: string, en: string, ...vals: Array<string | number>) => wt(trLabel, lang, zh, en, ...vals)

  const initReadAll = !grant?.readPrefixes || grant.readPrefixes.length === 0
  const initReadText = (grant?.readPrefixes ?? []).join(', ')
  const initWriteText = (grant?.writePrefixes ?? []).join(', ')
  const initPinned = grant?.pinnedCommit ?? ''

  const [readMode, setReadMode] = useState<'all' | 'scoped'>(initReadAll ? 'all' : 'scoped')
  const [readText, setReadText] = useState(initReadText)
  const [writeText, setWriteText] = useState(initWriteText)
  const [pinned, setPinned] = useState(initPinned)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    setReadMode(!grant?.readPrefixes || grant.readPrefixes.length === 0 ? 'all' : 'scoped')
    setReadText((grant?.readPrefixes ?? []).join(', '))
    setWriteText((grant?.writePrefixes ?? []).join(', '))
    setPinned(grant?.pinnedCommit ?? '')
  }, [vault.id, project.id, grant?.readPrefixes, grant?.writePrefixes, grant?.pinnedCommit])

  const dirty = connected && (
    (readMode === 'all') !== initReadAll ||
    (readMode === 'scoped' && readText.trim() !== initReadText.trim()) ||
    writeText.trim() !== initWriteText.trim() ||
    pinned.trim() !== initPinned.trim()
  )

  const toggleProject = async (nextChecked: boolean) => {
    setBusy(true)
    try {
      if (nextChecked) {
        const guess = suggestedFolders.find((f) => f.toLowerCase() === project.name.toLowerCase())
        await api('/api/wiki/grants', {
          vault_id: vault.id, project: project.id,
          readPrefixes: null, writePrefixes: guess ? [guess] : [`projects/${project.id}`], pinnedCommit: null,
        })
        toast({ title: t('已接入项目「{0}」', 'Connected project “{0}”', project.name), tone: 'success' })
      } else {
        await api('/api/wiki/detach', { vault_id: vault.id, project: project.id })
        toast({ title: t('已断开项目「{0}」', 'Disconnected project “{0}”', project.name), tone: 'success' })
      }
      await onRefresh()
    } catch (err) { toast(err as Error) } finally { setBusy(false) }
  }

  const saveMount = async () => {
    setBusy(true)
    try {
      const readList = readMode === 'all' ? null : parseFolderList(readText)
      await api('/api/wiki/grants', {
        vault_id: vault.id, project: project.id,
        readPrefixes: readList?.length ? readList : null,
        writePrefixes: parseFolderList(writeText),
        pinnedCommit: pinned.trim() || null,
      })
      toast({ title: tr('已更新知识库权限'), tone: 'success' })
      await onRefresh()
    } catch (err) { toast(err as Error) } finally { setBusy(false) }
  }

  const appendWriteFolder = (dir: string) => {
    const list = parseFolderList(writeText)
    if (!list.includes(dir)) setWriteText([...list, dir].join(', '))
  }

  return (
    <div className="flex flex-col gap-3 rounded-card border border-border-subtle bg-card p-3.5">
      <div className="flex items-center justify-between gap-3">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <ProjectBadge project={project} />
          <span className="truncate text-ui font-medium text-content">{project.name}</span>
          {connected && (
            initPinned ? <Lozenge tone="warning">{t('固定只读', 'Pinned read-only')}</Lozenge>
              : !initWriteText ? <Lozenge tone="neutral">{tr('只读权限')}</Lozenge>
                : <Lozenge tone="success">{t('可读写', 'Read & write')}</Lozenge>
          )}
        </div>
        <Switch
          checked={connected} disabled={busy}
          onCheckedChange={(v) => void toggleProject(v)}
          ariaLabel={t('接入项目 {0}', 'Connect {0}', project.name)}
        />
      </div>

      {connected && (
        <div className="flex flex-col gap-2.5 border-t border-border-subtle pt-2.5">
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
            <Field label={t('负责目录（可读写）', 'Writable folders')}>
              <input
                value={writeText} onChange={(e) => setWriteText(e.target.value)}
                placeholder={t('留空表示只读，多个目录用逗号分隔', 'Leave blank for read-only; comma-separated')}
                className={cn(INPUT_CLS, 'font-code text-caption')}
              />
            </Field>
            <div className="flex flex-col gap-1">
              <span className="text-caption font-medium text-content-secondary">{tr('可读范围')}</span>
              <SegmentedControl<'all' | 'scoped'>
                size="sm" fullWidth ariaLabel={tr('可读范围')} value={readMode} onValueChange={setReadMode}
                options={[
                  { value: 'all', label: t('读取全库', 'Entire vault') },
                  { value: 'scoped', label: t('仅限指定目录', 'Specific folders') },
                ]}
              />
            </div>
          </div>

          {suggestedFolders.length > 0 && (
            <div className="flex flex-wrap items-center gap-1 text-micro text-content-tertiary">
              <span>{t('快速填入目录：', 'Quick add:')}</span>
              {suggestedFolders.slice(0, 6).map((dir) => (
                <button
                  key={dir} type="button" onClick={() => appendWriteFolder(dir)}
                  className="rounded-lozenge border border-border-subtle bg-subtle px-1.5 py-0.5 font-code text-content-secondary hover:border-border-strong hover:text-content cursor-pointer"
                >
                  {dir}
                </button>
              ))}
            </div>
          )}

          {readMode === 'scoped' && (
            <Field label={t('允许读取的目录', 'Readable folders')}>
              <input
                value={readText} onChange={(e) => setReadText(e.target.value)}
                placeholder={t('例如：general, domains', 'e.g. general, domains')}
                className={cn(INPUT_CLS, 'font-code text-caption')}
              />
            </Field>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2">
            <Collapsible
              variant="inline" className="flex-1"
              title={t('高级选项（固定只读提交）', 'Advanced (pinned commit)')}
              badge={pinned.trim() ? <Lozenge tone="warning">{`@${pinned.trim().slice(0, 7)}`}</Lozenge> : undefined}
            >
              <Field label={tr('固定只读提交（可选 SHA）')}>
                <input
                  spellCheck={false} autoComplete="off" value={pinned} onChange={(e) => setPinned(e.target.value)}
                  placeholder={t('留空则始终跟随最新分支', 'Leave blank to track branch HEAD')}
                  className={cn(INPUT_CLS, 'font-code text-caption')}
                />
              </Field>
            </Collapsible>
            {dirty && (
              <Button size="sm" variant="primary" disabled={busy} onClick={() => void saveMount()}>
                <Save className={ICO} aria-hidden="true" />
                <span>{t('保存授权', 'Save access')}</span>
              </Button>
            )}
          </div>
        </div>
      )}
    </div>
  )
}

export function WikiVaultManageSheet(props: WikiVaultManageSheetProps) {
  const { open, onOpenChange, vaults, activeVaultId, projects, suggestedFolders, onSelectVault, onSelectPage, onRefresh } = props
  const { tr, trLabel, lang } = useLocale()
  const t = (zh: string, en: string, ...vals: Array<string | number>) => wt(trLabel, lang, zh, en, ...vals)
  const { ask, dialog: confirmDialog } = useConfirm()

  const activeProjects = useMemo(() => projects.filter((p) => !p.archived), [projects])
  const [selectedId, setSelectedId] = useState(activeVaultId)
  const [actionBusy, setActionBusy] = useState<'sync' | 'push' | 'lint' | 'default' | null>(null)
  const [lintIssues, setLintIssues] = useState<LintIssueRow[] | null>(null)
  const [reg, setReg] = useState<{
    name: string; remote: string; branch: string; projects: string[]; busy: boolean; err: string | null
  } | null>(null)

  useEffect(() => {
    if (!open) return
    setSelectedId(vaults.some((v) => v.id === activeVaultId) ? activeVaultId : (vaults[0]?.id ?? ''))
    setLintIssues(null)
  }, [open, activeVaultId, vaults])

  const vault = vaults.find((v) => v.id === selectedId) ?? vaults[0]
  const vaultOptions = useMemo<SelectOption[]>(
    () => vaults.map((v) => ({ value: v.id, label: v.name, description: v.remote || tr('主机本地知识库') })),
    [vaults, tr],
  )

  const openRegister = () =>
    setReg({ name: '', remote: '', branch: '', projects: activeProjects.length ? [activeProjects[0]!.id] : [], busy: false, err: null })

  const runVaultOp = async (kind: 'sync' | 'push' | 'lint' | 'default') => {
    setActionBusy(kind)
    try {
      if (kind === 'default') {
        const created = await api<Vault>('/api/wiki/default', {})
        toast({ title: t('已创建默认知识库', 'Default vault created'), tone: 'success' })
        await onRefresh()
        if (created?.id) onSelectVault(created.id)
      } else if (vault && kind === 'sync') {
        const r = await api<{ state?: string; status?: string; commit?: string }>('/api/wiki/sync', { vault_id: vault.id })
        const st = r.state ?? r.status ?? 'current'
        const msg = st === 'pushed' ? tr('已推送本地提交') : st === 'pulled' ? tr('已更新本地版本') : tr('与远端一致')
        toast({ title: r.commit ? `${msg} · ${r.commit.slice(0, 9)}` : msg, tone: 'success' })
        await onRefresh()
      } else if (vault && kind === 'push') {
        await api('/api/wiki/push', { vault_id: vault.id })
        toast({ title: tr('已推送到远端'), tone: 'success' })
      } else if (vault && kind === 'lint') {
        const r = await api<{ issues?: unknown[] }>(`/api/wiki/lint?${new URLSearchParams({ vault_id: vault.id })}`)
        setLintIssues(normalizeLintIssues(r?.issues))
      }
    } catch (err) { toast(err as Error) } finally { setActionBusy(null) }
  }

  const submitRegister = async () => {
    if (!reg) return
    if (!reg.name.trim()) { setReg((p) => (p ? { ...p, err: t('请填写知识库名称', 'Enter a vault name') } : null)); return }
    if (!reg.projects.length) { setReg((p) => (p ? { ...p, err: tr('请至少选择一个项目。') } : null)); return }
    setReg((p) => (p ? { ...p, busy: true, err: null } : null))
    try {
      const created = await api<Vault>('/api/wiki/register', {
        name: reg.name.trim(), remote: reg.remote.trim(), branch: reg.branch.trim(), projects: reg.projects,
      })
      setReg(null)
      toast({ title: t('已连接知识库「{0}」', 'Connected vault “{0}”', created.name), tone: 'success' })
      await onRefresh()
      if (created?.id) { setSelectedId(created.id); onSelectVault(created.id) }
    } catch (err) { setReg((p) => (p ? { ...p, busy: false, err: (err as Error).message } : null)) }
  }

  return (
    <>
      <Sheet
        open={open} onOpenChange={onOpenChange} widthClass="sm:w-[min(740px,96vw)]"
        title={t('知识库设置', 'Vault settings')}
        description={t('管理 Git 同步、健康巡检与各项目的目录读写范围。', 'Manage Git sync, health checks, and project folder access.')}
      >
        <div className="flex flex-col gap-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            {vaults.length > 1 ? (
              <div className="w-[min(280px,100%)]">
                <Select
                  size="sm" ariaLabel={tr('选择知识库')} value={vault?.id ?? ''} options={vaultOptions}
                  onValueChange={(nextId) => { setSelectedId(nextId); setLintIssues(null); onSelectVault(nextId) }}
                />
              </div>
            ) : (
              <div className="flex items-center gap-2 text-subtitle font-semibold text-content">
                <BookMarked className="h-4 w-4 text-accent" aria-hidden="true" />
                <span>{vault?.name || t('尚未连接知识库', 'No vaults connected')}</span>
              </div>
            )}
            <Button size="sm" variant="primary" onClick={openRegister} disabled={!activeProjects.length}>
              <Plus className={ICO} aria-hidden="true" />
              <span>{t('连接 / 新建知识库', 'Connect / New vault')}</span>
            </Button>
          </div>

          {!vault ? (
            <EmptyState
              icon={<FolderGit2 className="h-5 w-5" aria-hidden="true" />}
              title={tr('连接 Git 仓库，开始整理知识')}
              description={t('可以立即创建一个主机本地知识库，或连接已有 Git 仓库。', 'Create a local Host vault right away or connect an existing Git repo.')}
              action={
                <div className="flex flex-wrap items-center justify-center gap-2">
                  <Button size="sm" variant="primary" disabled={actionBusy === 'default'} onClick={() => void runVaultOp('default')}>
                    {t('创建默认本地知识库', 'Create default local vault')}
                  </Button>
                  {activeProjects.length > 0 && <Button size="sm" onClick={openRegister}>{tr('连接知识库')}</Button>}
                </div>
              }
            />
          ) : (
            <>
              <section className="flex flex-col gap-3 rounded-card border border-border bg-rail/50 p-4">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-subtitle font-semibold text-content">{vault.name}</span>
                    <Lozenge tone="neutral">{vault.branch}</Lozenge>
                  </div>
                  <p className="mt-1 mb-0 break-all text-caption text-content-secondary">{vault.remote || tr('主机本地知识库')}</p>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  {vault.remote && (
                    <>
                      <Button size="sm" disabled={actionBusy !== null} onClick={() => void runVaultOp('sync')}>
                        <CloudSync className={cn(ICO, actionBusy === 'sync' && 'animate-spin motion-reduce:animate-none')} aria-hidden="true" />
                        <span>{t('同步远端', 'Sync remote')}</span>
                      </Button>
                      <Button size="sm" disabled={actionBusy !== null} onClick={() => void runVaultOp('push')}>
                        <Upload className={ICO} aria-hidden="true" />
                        <span>{tr('推送远端')}</span>
                      </Button>
                    </>
                  )}
                  <Button size="sm" disabled={actionBusy !== null} onClick={() => void runVaultOp('lint')}>
                    <Activity className={cn(ICO, actionBusy === 'lint' && 'animate-spin motion-reduce:animate-none')} aria-hidden="true" />
                    <span>{t('健康巡检', 'Health check')}</span>
                  </Button>
                  <Button
                    size="sm" variant="danger"
                    onClick={() =>
                      ask({
                        title: tr('确认解除知识库关联'),
                        desc: tr('解除「{0}」在 Tycho 中的登记？本地 Git 仓库文件不会被删除。', vault.name),
                        label: tr('解除关联'), danger: true,
                        run: async () => {
                          await api('/api/wiki/detach', { vault_id: vault.id })
                          toast({ title: t('已解除知识库登记', 'Vault detached'), tone: 'success' })
                          await onRefresh()
                        },
                      })
                    }
                  >
                    <Trash2 className={ICO} aria-hidden="true" />
                    <span>{tr('解除关联')}</span>
                  </Button>
                </div>

                {lintIssues !== null && (
                  lintIssues.length === 0 ? (
                    <Callout tone="success">
                      <span className="inline-flex items-center gap-1.5 text-caption">
                        <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden="true" />
                        <span>{tr('未发现断链、过期页或冲突标记。')}</span>
                      </span>
                    </Callout>
                  ) : (
                    <div className="flex max-h-[200px] flex-col gap-1.5 overflow-y-auto rounded-control border border-border-subtle bg-card p-2.5">
                      <div className="text-caption font-medium text-content-secondary tabular">
                        {t('发现 {0} 项待处理问题（点击直达页面）', '{0} issue(s) found (click to open page)', lintIssues.length)}
                      </div>
                      {lintIssues.map((issue, idx) => (
                        <button
                          key={`${issue.path}-${idx}`} type="button" disabled={!issue.path || !onSelectPage}
                          onClick={() => { if (issue.path && onSelectPage) { onSelectPage(vault.id, issue.path); onOpenChange(false) } }}
                          className="flex min-h-[var(--control-sm)] [@media(pointer:coarse)]:min-h-[var(--control-touch)] items-start gap-2 rounded-control px-2 py-1.5 text-left hover:bg-hover cursor-pointer"
                        >
                          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-status-warning-fg" aria-hidden="true" />
                          <span className="min-w-0 flex-1">
                            <span className="block truncate font-code text-caption text-content">{issue.path || '—'}</span>
                            <span className="block text-micro text-content-secondary">{issue.message}</span>
                          </span>
                        </button>
                      ))}
                    </div>
                  )
                )}
              </section>

              <section className="flex flex-col gap-3">
                <div>
                  <h2 className="m-0 text-subtitle font-semibold text-content">{t('项目目录授权', 'Project folder access')}</h2>
                  <p className="mt-0.5 mb-0 text-caption text-content-secondary">
                    {t('开启后，项目内的 AI 对话与工作流可按目录范围读写此知识库。', 'Enable a project to let its AI chats read and write configured folders in this vault.')}
                  </p>
                </div>
                {activeProjects.length === 0 ? (
                  <p className="m-0 text-caption text-content-secondary">{tr('请先创建至少一个项目。')}</p>
                ) : (
                  <div className="flex flex-col gap-2.5">
                    {activeProjects.map((p) => (
                      <ProjectMountRow
                        key={p.id} vault={vault} project={p} grant={vault.grants?.[p.id]}
                        connected={vault.projects.includes(p.id) || Boolean(vault.grants?.[p.id])}
                        suggestedFolders={suggestedFolders} onRefresh={onRefresh}
                      />
                    ))}
                  </div>
                )}
              </section>
            </>
          )}
        </div>
      </Sheet>

      <Dialog
        open={Boolean(reg)} onOpenChange={(o) => { if (!o) setReg(null) }}
        title={tr('连接 Git 知识库')} error={reg?.err}
        footer={
          <>
            <Button disabled={reg?.busy} onClick={() => setReg(null)}>{tr('取消')}</Button>
            <Button variant="primary" disabled={reg?.busy} onClick={() => void submitRegister()}>
              {reg?.busy && <RefreshCw className={`${ICO} animate-spin motion-reduce:animate-none`} aria-hidden="true" />}
              <span>{tr('连接知识库')}</span>
            </Button>
          </>
        }
      >
        {reg && (
          <div className="flex flex-col gap-3">
            <Field label={tr('知识库名称')}>
              <input value={reg.name} onChange={(e) => setReg((p) => (p ? { ...p, name: e.target.value } : null))} placeholder={tr('项目资料')} className={INPUT_CLS} />
            </Field>
            <Field label={tr('Git 远端地址或主机上的绝对路径')}>
              <input value={reg.remote} onChange={(e) => setReg((p) => (p ? { ...p, remote: e.target.value } : null))} placeholder={tr('可留空，创建主机本地仓库')} className={INPUT_CLS} />
            </Field>
            <Field label={tr('分支')}>
              <input value={reg.branch} onChange={(e) => setReg((p) => (p ? { ...p, branch: e.target.value } : null))} placeholder={tr('自动识别默认分支')} className={INPUT_CLS} />
            </Field>
            <div className="flex flex-col gap-2">
              <span className="text-caption font-medium text-content-secondary">{tr('允许使用的项目')}</span>
              <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                {activeProjects.map((p) => (
                  <Checkbox
                    key={p.id} label={p.name} checked={reg.projects.includes(p.id)}
                    onCheckedChange={(checked) =>
                      setReg((prev) => prev ? { ...prev, projects: checked ? [...new Set([...prev.projects, p.id])] : prev.projects.filter((id) => id !== p.id) } : null)
                    }
                  />
                ))}
              </div>
            </div>
          </div>
        )}
      </Dialog>

      {confirmDialog}
    </>
  )
}
