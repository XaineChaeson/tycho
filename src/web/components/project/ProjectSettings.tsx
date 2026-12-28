import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
  AlertTriangle, Archive, ArchiveRestore, ArrowRight, Cpu, FolderCog, KeyRound, Share2, Sliders,
  Sparkles, Trash2, Users, Webhook,
} from 'lucide-react'
import { useEffect, useMemo, useState, type ComponentType, type ReactNode } from 'react'
import type { Control, Driver, Machine, Project } from '../../../contracts/api.ts'
import { groups, type ProjectLoginScope } from '../../../modules/identity/groups.ts'
import { api } from '../../lib/api.ts'
import {
  applyModelChange, cleanSettings, effectiveEffortControl, eligibleMachines, isEffortControl,
  isModelControl, normalizeDriverControls, resolveModelEfforts, setThreeState,
} from '../../lib/capabilities.ts'
import { useLocale } from '../../lib/i18n-react.ts'
import {
  navigateGlobal, navigateProject, navigateSettings, type ProjectSettingsSection,
} from '../../lib/router.ts'
import { sessionStore, useStateSnapshot } from '../../lib/store.ts'
import {
  Button, Checkbox, ErrorState, LoadingState, Lozenge, PageHeader, Select, SettingRow,
  SettingsGroup, StatusDot, Switch, TypedDeleteDialog, cn, toast, type SelectOption,
} from '../ui/index.ts'
import {
  Callout, DriverAuthControl, Field, INPUT_CLS, SecretDialog, SignInDialog, SimpleTable,
  TEXTAREA_CLS, loginStateText, useConfirm,
} from '../settings/shared.tsx'

type ImSourceBrief = { id: string; name: string; project?: string; mode?: string; enabled?: boolean }
type ImStatusBrief = { sources?: ImSourceBrief[] }

const sigOf = (p: Project) =>
  JSON.stringify([
    p.name, p.icon, p.group, p.note, p.chat, p.mcp, p.node, p.driver, p.cwd, p.machines, p.contacts,
    p.settings,
  ])

const toDraft = (p: Project) => ({
  name: p.name, icon: p.icon || '', group: p.group || '', note: p.note || '',
  chat: p.chat !== false, mcp: Boolean(p.mcp), limited: Boolean(p.machines?.length),
  machines: p.machines ?? [], contacts: p.contacts ?? [],
  node: p.node || '', driver: p.driver || '', cwd: p.cwd || '', settings: cleanSettings(p.settings),
})

function SelectField({ label, children }: { label: ReactNode; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-1">
      <span className="text-caption font-medium text-content-secondary">{label}</span>
      {children}
    </div>
  )
}

export function ProjectSettings({
  project,
  section = 'general',
}: {
  project: Project
  section?: ProjectSettingsSection
}) {
  const { tr, trLabel } = useLocale()
  const state = useStateSnapshot()
  const qc = useQueryClient()
  const { ask, dialog: confirmDialog } = useConfirm()

  const live = state.projects.find((x) => x.id === project.id) ?? project
  const parent = live.parent ? state.projects.find((q) => q.id === live.parent) : undefined
  const allowedNodes = useMemo(
    () => eligibleMachines({ ...live, machines: undefined }, state.nodes, state.projects),
    [live.parent, state.nodes, state.projects],
  )
  const liveSig = sigOf(live)

  const [baseSig, setBaseSig] = useState(liveSig)
  const [d, setD] = useState(() => toDraft(live))
  const [dirty, setDirty] = useState(false)
  const [saving, setSaving] = useState(false)
  const [saveErr, setSaveErr] = useState<string | null>(null)
  const [signInTarget, setSignInTarget] = useState<{ node: Machine; driver: Driver } | null>(null)
  const [secretInfo, setSecretInfo] = useState<{
    title: string; command: string; envUrl: string; secretLabel: string; secret: string; note?: string
  } | null>(null)
  const [deleteOpen, setDeleteOpen] = useState(false)
  const [probed, setProbed] = useState<Control[] | null>(null)
  const [pinnedLogin, setPinnedLogin] = useState('')
  const [allowlist, setAllowlist] = useState<string[]>([])
  const [scopeBusy, setScopeBusy] = useState(false)

  const syncLive = (p: Project) => {
    setBaseSig(sigOf(p)); setD(toDraft(p)); setDirty(false); setSaveErr(null)
  }

  const patch = (next: Partial<typeof d>) => {
    setD((prev) => ({ ...prev, ...next })); setDirty(true); setSaveErr(null)
  }

  useEffect(() => { syncLive(live) }, [live.id])
  useEffect(() => { if (!dirty && liveSig !== baseSig) syncLive(live) }, [liveSig, dirty, baseSig])
  useEffect(() => {
    if (!dirty) return
    const onUnload = (e: BeforeUnloadEvent) => { e.preventDefault() }
    window.addEventListener('beforeunload', onUnload)
    return () => window.removeEventListener('beforeunload', onUnload)
  }, [dirty])

  const acctQ = useQuery({
    queryKey: ['project-accounts', live.id],
    queryFn: () =>
      api<{ choice?: { node: string; driver: string; account?: string; label?: string } | null }>(
        `/api/accounts?project=${encodeURIComponent(live.id)}`,
      ),
    enabled: section === 'execution',
  })

  const scopeQ = useQuery({
    queryKey: ['project-scope', live.id],
    queryFn: () =>
      api<ProjectLoginScope>(`/api/accounts/project-scope?project=${encodeURIComponent(live.id)}`),
    enabled: section === 'execution',
  })

  const imQ = useQuery({
    queryKey: ['im-status'],
    queryFn: () => api<ImStatusBrief>('/api/im/status').catch(() => null),
    enabled: section === 'collaboration',
  })

  useEffect(() => {
    if (!scopeQ.data) return
    setPinnedLogin(scopeQ.data.pinned ? `${scopeQ.data.pinned.node}::${scopeQ.data.pinned.driver}` : '')
    setAllowlist(scopeQ.data.allowlist ?? [])
  }, [scopeQ.data])

  const eligibleList = d.limited ? allowedNodes.filter((n) => d.machines.includes(n.id)) : allowedNodes
  const activeNode = eligibleList.find((n) => n.id === d.node)
  const activeDriver = activeNode
    ? d.driver
      ? activeNode.drivers.find((x) => x.id === d.driver)
      : activeNode.drivers.length === 1
        ? activeNode.drivers[0]
        : undefined
    : undefined

  useEffect(() => {
    setProbed(null)
    if (section !== 'execution' || !activeNode?.online || !activeDriver) return
    if (activeDriver.controls?.some(isModelControl) && !d.cwd) return
    let alive = true
    api<{ controls?: Control[] }>('/api/driver/controls', {
      node: activeNode.id,
      driver: activeDriver.id,
      cwd: d.cwd || undefined,
    })
      .then((r) => { if (alive && r?.controls?.length) setProbed(r.controls) })
      .catch(() => {})
    return () => { alive = false }
  }, [section, activeNode?.id, activeNode?.online, activeDriver?.id, d.cwd])

  const controls = useMemo(
    () => normalizeDriverControls(probed ?? activeDriver?.controls ?? [], activeDriver),
    [probed, activeDriver],
  )
  const modelCtrl = controls.find(isModelControl)
  const rawEffortCtrl = controls.find(isEffortControl)
  const resolvedEfforts = resolveModelEfforts(
    modelCtrl, rawEffortCtrl, modelCtrl ? d.settings[modelCtrl.id] : undefined,
  )
  const effortCtrl = effectiveEffortControl(
    modelCtrl, rawEffortCtrl, modelCtrl ? d.settings[modelCtrl.id] : undefined,
  )
  const displayControls = !rawEffortCtrl && effortCtrl ? [...controls, effortCtrl] : controls

  const switchSection = (next: ProjectSettingsSection) => {
    if (next === section) return
    if (!dirty) {
      navigateProject(live.id, undefined, 'settings', next)
      return
    }
    ask({
      title: tr('未保存的修改'),
      desc: tr('放弃更改'),
      label: tr('放弃更改'),
      danger: true,
      run: () => {
        syncLive(live)
        navigateProject(live.id, undefined, 'settings', next)
      },
    })
  }

  const saveProject = async () => {
    if (section === 'general' && !d.name.trim()) { setSaveErr(tr('请填写项目名称')); return }
    if (section === 'collaboration' && d.limited && d.machines.length === 0) {
      setSaveErr(tr('请勾选至少一台机器。'))
      return
    }
    setSaving(true)
    setSaveErr(null)
    const body =
      section === 'general'
        ? { id: live.id, name: d.name.trim(), icon: d.icon.trim(), ...(parent ? {} : { group: d.group.trim() }), note: d.note }
        : section === 'execution'
          ? { id: live.id, chat: d.chat, node: d.node, driver: d.driver, cwd: d.cwd, settings: cleanSettings(d.settings) }
          : { id: live.id, mcp: d.mcp, contacts: d.contacts, machines: d.limited ? d.machines : [] }
    try {
      await api('/api/project', body)
      setDirty(false)
      await sessionStore.refresh()
      toast({ title: tr('项目设置已保存'), tone: 'success' })
    } catch (e) {
      setSaveErr((e as Error).message)
    } finally {
      setSaving(false)
    }
  }

  const saveScope = async () => {
    setScopeBusy(true)
    try {
      await api('/api/accounts/project-scope', {
        project: live.id,
        pinned: pinnedLogin
          ? { node: pinnedLogin.split('::')[0]!, driver: pinnedLogin.split('::')[1]! }
          : null,
        allowlist,
      })
      toast({ title: tr('已更新项目登录范围'), tone: 'success' })
      await Promise.all([
        qc.invalidateQueries({ queryKey: ['project-scope', live.id] }),
        qc.invalidateQueries({ queryKey: ['project-accounts', live.id] }),
      ])
    } catch (e) {
      toast(e as Error)
    } finally {
      setScopeBusy(false)
    }
  }

  const leaveProject = () => {
    const next = state.projects.find((x) => !x.archived && x.id !== live.id)
    if (next) navigateProject(next.id, undefined, 'chat')
    else navigateGlobal('overview')
  }

  const sections: Array<{
    id: ProjectSettingsSection
    label: string
    icon: ComponentType<{ className?: string }>
  }> = [
    { id: 'general', label: tr('常规'), icon: Sliders },
    { id: 'execution', label: tr('执行'), icon: Cpu },
    { id: 'collaboration', label: tr('协作与访问'), icon: Share2 },
    { id: 'danger', label: tr('危险操作'), icon: AlertTriangle },
  ]

  const sectionOptions = useMemo<SelectOption<ProjectSettingsSection>[]>(
    () => sections.map((s) => {
      const Icon = s.icon
      return { value: s.id, label: s.label, icon: <Icon className="h-4 w-4" /> }
    }),
    [tr],
  )

  const toggleList = (list: string[], id: string, checked: boolean) =>
    checked ? [...new Set([...list, id])] : list.filter((x) => x !== id)

  const nodeOptions = useMemo<SelectOption[]>(() => [
    { value: '', label: tr('跟随可用机器') },
    ...eligibleList.map((n) => ({
      value: n.id, label: n.name, description: n.online ? n.platform : tr('离线'),
      statusDot: (n.online ? 'online' : 'offline') as 'online' | 'offline',
    })),
  ], [eligibleList, tr])

  const cwdOptions = useMemo<SelectOption[]>(() => [
    { value: '', label: tr('使用机器默认目录') },
    ...(activeNode?.folders ?? []).map((f) => ({ value: f, label: f, mono: true })),
  ], [activeNode?.folders, tr])

  const driverOptions = useMemo<SelectOption[]>(() => [
    { value: '', label: tr('使用机器默认工具') },
    ...(activeNode?.drivers ?? []).map((dr) => ({
      value: dr.id, label: dr.label, description: dr.account || dr.version,
    })),
  ], [activeNode?.drivers, tr])

  const pinnedOptions = useMemo<SelectOption[]>(() => [
    { value: '', label: tr('不固定（按全局偏好）') },
    ...state.nodes.flatMap((n) => n.drivers.map((dr) => ({
      value: `${n.id}::${dr.id}`,
      label: dr.account ? `${dr.label} (${dr.account})` : dr.label,
      group: n.name,
      statusDot: (n.online ? 'online' : 'offline') as 'online' | 'offline',
    }))),
  ], [state.nodes, tr])

  const projectWebhooks = useMemo(
    () => (imQ.data?.sources ?? []).filter((s) => s.project === live.id),
    [imQ.data?.sources, live.id],
  )
  const otherProjects = state.projects.filter((q) => q.id !== live.id && !q.archived)
  const childProjects = state.projects.filter((q) => q.parent === live.id && !q.archived)
  const idGroups = useMemo(() => groups(state.nodes), [state.nodes])
  const previewGlyph = (d.icon.trim() || d.name.trim() || '?').slice(0, 2)

  return (
    <div style={{ containerType: 'inline-size' }} className="flex min-h-0 flex-1 flex-col overflow-hidden bg-ground">
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex w-full max-w-[1040px] flex-col gap-5 px-4 py-6 sm:px-6 md:flex-row">
          <div className="md:hidden">
            <Select<ProjectSettingsSection>
              ariaLabel={tr('项目设置')}
              value={section}
              onValueChange={switchSection}
              options={sectionOptions}
              searchable={false}
            />
          </div>

          <nav
            aria-label={tr('项目设置')}
            className="hidden md:flex md:w-[208px] md:shrink-0 md:flex-col md:gap-0.5 md:self-start md:sticky md:top-6"
          >
            {sections.map((s) => {
              const Icon = s.icon
              const active = section === s.id
              const isDanger = s.id === 'danger'
              return (
                <button
                  key={s.id}
                  type="button"
                  aria-current={active ? 'page' : undefined}
                  onClick={() => switchSection(s.id)}
                  className={cn(
                    'relative flex min-h-[var(--control-md)] [@media(pointer:coarse)]:min-h-[var(--control-touch)] items-center gap-2.5 rounded-control px-3 py-1.5 text-left text-ui cursor-pointer transition-[background-color,color] duration-[var(--duration-fast)] ease-ui',
                    active
                      ? isDanger
                        ? 'bg-status-danger-bg font-semibold text-status-danger-fg'
                        : 'bg-selected font-semibold text-accent before:absolute before:left-0 before:top-1.5 before:bottom-1.5 before:w-[3px] before:rounded-pill before:bg-accent'
                      : isDanger
                        ? 'text-status-danger-fg hover:bg-hover'
                        : 'text-content hover:bg-hover',
                  )}
                >
                  <Icon
                    className={cn(
                      'h-4 w-4 shrink-0',
                      isDanger ? 'text-status-danger-fg' : active ? 'text-accent' : 'text-content-secondary',
                    )}
                    aria-hidden="true"
                  />
                  <span>{s.label}</span>
                </button>
              )
            })}
          </nav>

          <div className="min-w-0 flex-1 flex flex-col gap-5 pb-10">
            <PageHeader
              title={sections.find((s) => s.id === section)?.label}
              subtitle={`${tr('项目级设置 · ')}${live.name}`}
            />

            {dirty && liveSig !== baseSig && (
              <Callout tone="warning">
                <span>{tr('未保存的修改')}</span>
                <Button size="sm" onClick={() => syncLive(live)}>{tr('放弃更改')}</Button>
              </Callout>
            )}
            {saveErr && <Callout tone="danger"><span>{saveErr}</span></Callout>}

            {section === 'general' && (
              <SettingsGroup icon={<FolderCog className="h-4 w-4" />} title={tr('常规')}>
                <div className="grid grid-cols-1 gap-3.5 p-4 sm:grid-cols-2">
                  <Field label={tr('项目名称')}>
                    <input value={d.name} onChange={(e) => patch({ name: e.target.value })} className={INPUT_CLS} />
                  </Field>
                  <Field label={tr('项目图标')}>
                    <div className="flex items-center gap-2">
                      <span
                        aria-hidden="true"
                        className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-control border border-border-subtle bg-subtle text-ui font-semibold text-content"
                      >
                        {previewGlyph}
                      </span>
                      <input value={d.icon} onChange={(e) => patch({ icon: e.target.value })} className={cn(INPUT_CLS, 'flex-1')} />
                    </div>
                  </Field>
                  {!parent && (
                    <Field label={tr('项目分组')} className="sm:col-span-2">
                      <input value={d.group} onChange={(e) => patch({ group: e.target.value })} className={INPUT_CLS} />
                    </Field>
                  )}
                  <Field label={tr('项目说明')} className="sm:col-span-2">
                    <textarea rows={5} value={d.note} onChange={(e) => patch({ note: e.target.value })} className={TEXTAREA_CLS} />
                  </Field>
                </div>
              </SettingsGroup>
            )}

            {section === 'execution' && (
              <>
                <SettingsGroup>
                  <SettingRow label={tr('启用对话与定时')} description={tr('允许此项目的对话和定时规则运行。')}>
                    <Switch ariaLabel={tr('启用对话与定时')} checked={d.chat} onCheckedChange={(chat) => patch({ chat })} />
                  </SettingRow>
                </SettingsGroup>

                <SettingsGroup
                  icon={<Cpu className="h-4 w-4" />}
                  title={tr('执行与模型')}
                  description={tr('这些设置用于新对话，正在运行的回合沿用原生设置。可在对话中切换原生模型和权限。')}
                >
                  <div className="grid grid-cols-1 gap-3.5 p-4 sm:grid-cols-2">
                    <SelectField label={tr('运行位置')}>
                      <Select
                        ariaLabel={tr('运行位置')}
                        value={d.node}
                        onValueChange={(nextNode) => patch({ node: nextNode, driver: '', cwd: '', settings: {} })}
                        options={nodeOptions}
                      />
                    </SelectField>
                    <SelectField label={tr('对话工作目录')}>
                      <Select
                        ariaLabel={tr('对话工作目录')}
                        disabled={!activeNode}
                        value={d.cwd}
                        onValueChange={(cwd) => patch({ cwd })}
                        options={cwdOptions}
                      />
                    </SelectField>
                    <SelectField label={tr('Harness 与账号')}>
                      <Select
                        ariaLabel={tr('Harness 与账号')}
                        disabled={!activeNode}
                        value={d.driver}
                        onValueChange={(driver) => patch({ driver, settings: {} })}
                        options={driverOptions}
                      />
                    </SelectField>
                    {activeNode && activeDriver && (
                      <div className="flex items-end justify-between gap-2 pb-0.5">
                        <StatusDot
                          tone={activeDriver.login === true ? 'ok' : activeDriver.login === false ? 'warn' : 'muted'}
                          label={`${activeNode.name} · ${loginStateText(activeDriver, tr)}`}
                        />
                        <DriverAuthControl
                          node={activeNode}
                          driver={activeDriver}
                          onSignIn={(n, dr) => setSignInTarget({ node: n, driver: dr })}
                        />
                      </div>
                    )}
                  </div>
                </SettingsGroup>

                {displayControls.length > 0 && (
                  <SettingsGroup icon={<Sparkles className="h-4 w-4" />} title={tr('新对话默认选项')}>
                    <div className="grid grid-cols-1 gap-3.5 p-4 sm:grid-cols-2">
                      {displayControls.map((c) => {
                        const isEff = isEffortControl(c)
                        if (isEff && !resolvedEfforts.supported) return null
                        const opts = (isEff ? resolvedEfforts.options : c.options).filter(
                          (o) => !(o.id === 'turbo' && (c.requiresConfirm || o.risky)),
                        )
                        if (!opts.length) return null
                        const selVal = Object.hasOwn(d.settings, c.id)
                          ? d.settings[c.id] === '' ? '__RESET__' : d.settings[c.id]!
                          : ''
                        const ctrlLabel = trLabel(c.id, c.label)
                        const ctrlOptions: SelectOption[] = [
                          { value: '', label: tr('沿用原生会话') },
                          ...opts.map((o) => ({
                            value: o.id === '' ? '__RESET__' : o.id,
                            label: o.label,
                            description: o.description,
                          })),
                        ]
                        return (
                          <SelectField key={c.id} label={ctrlLabel}>
                            <Select
                              ariaLabel={ctrlLabel}
                              value={selVal}
                              onValueChange={(raw) => {
                                const nv = raw === '' ? undefined : raw === '__RESET__' ? '' : raw
                                patch({
                                  settings: isModelControl(c)
                                    ? applyModelChange(d.settings, c, effortCtrl, nv).next
                                    : setThreeState(d.settings, c.id, nv),
                                })
                              }}
                              options={ctrlOptions}
                            />
                          </SelectField>
                        )
                      })}
                    </div>
                  </SettingsGroup>
                )}

                <SettingsGroup
                  icon={<KeyRound className="h-4 w-4" />}
                  title={tr('新对话首选登录')}
                  description={
                    acctQ.data?.choice
                      ? `${state.nodes.find((n) => n.id === acctQ.data!.choice!.node)?.name || ''} · ${acctQ.data.choice.label || acctQ.data.choice.driver}${acctQ.data.choice.account ? ` (${acctQ.data.choice.account})` : ''}`
                      : tr('按项目限定允许使用的登录账号或固定执行机器与工具。')
                  }
                  footer={
                    !scopeQ.isLoading && !scopeQ.error ? (
                      <Button size="sm" variant="primary" disabled={scopeBusy} onClick={() => void saveScope()}>
                        {tr('保存项目范围')}
                      </Button>
                    ) : undefined
                  }
                >
                  <div className="flex flex-col gap-3.5 p-4">
                    {scopeQ.isLoading ? (
                      <LoadingState />
                    ) : scopeQ.error ? (
                      <ErrorState message={(scopeQ.error as Error).message} onRetry={() => void scopeQ.refetch()} />
                    ) : (
                      <>
                        <SelectField label={tr('固定执行机器与工具')}>
                          <Select
                            ariaLabel={tr('固定执行机器与工具')}
                            value={pinnedLogin}
                            onValueChange={setPinnedLogin}
                            options={pinnedOptions}
                          />
                        </SelectField>
                        {idGroups.length > 0 && (
                          <div className="flex flex-col gap-2">
                            <span className="text-caption font-medium text-content-secondary">
                              {tr('允许使用的登录（留空表示不限）')}
                            </span>
                            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                              {idGroups.map((g) => (
                                <Checkbox
                                  key={g.key}
                                  label={`${g.members[0]?.driver.label ?? g.adapter}${g.account ? ` · ${g.account}` : ''}`}
                                  checked={allowlist.includes(g.key)}
                                  onCheckedChange={(checked) => setAllowlist((p) => toggleList(p, g.key, checked))}
                                />
                              ))}
                            </div>
                          </div>
                        )}
                      </>
                    )}
                  </div>
                </SettingsGroup>
              </>
            )}

            {section === 'collaboration' && (
              <>
                <SettingsGroup
                  icon={<Cpu className="h-4 w-4" />}
                  title={tr('代码与机器')}
                  description={tr('取消限制后可用全部已登记机器。子项目仍需遵守主项目的范围。')}
                  actions={
                    <Button size="sm" onClick={() => navigateSettings('nodes')}>
                      <Cpu className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>{tr('前往账号与机器')}</span>
                    </Button>
                  }
                >
                  <SettingRow label={tr('仅允许已勾选的执行机器')} description={tr('限定允许运行此项目的机器范围。')}>
                    <Switch ariaLabel={tr('仅允许已勾选的执行机器')} checked={d.limited} onCheckedChange={(limited) => patch({ limited })} />
                  </SettingRow>
                  {d.limited && (
                    <div className="grid grid-cols-1 gap-2 p-4 sm:grid-cols-2">
                      {allowedNodes.map((n) => (
                        <div key={n.id} className="flex items-center justify-between gap-2 rounded-control border border-border-subtle bg-card px-3 py-2">
                          <Checkbox
                            label={n.name}
                            checked={d.machines.includes(n.id)}
                            onCheckedChange={(checked) => patch({ machines: toggleList(d.machines, n.id, checked) })}
                          />
                          <StatusDot tone={n.online ? 'online' : 'offline'} label={n.online ? tr('在线') : tr('离线')} />
                        </div>
                      ))}
                    </div>
                  )}
                </SettingsGroup>

                <SettingsGroup icon={<Users className="h-4 w-4" />} title={tr('子项目与协作')}>
                  {parent ? (
                    <SettingRow label={tr('主项目')}>
                      <Button size="sm" onClick={() => navigateProject(parent.id, undefined, 'settings')}>
                        <Users className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>{`${tr('主项目 · ')}${parent.name}`}</span>
                      </Button>
                    </SettingRow>
                  ) : childProjects.length > 0 ? (
                    <SimpleTable
                      flush
                      label={tr('子项目与协作')}
                      headers={[{ label: tr('项目') }, { label: tr('位置') }, { label: tr('操作'), align: 'right' }]}
                      rows={childProjects.map((q) => ({
                        key: q.id,
                        cells: [
                          <span className="font-medium text-content">{q.name}</span>,
                          <span className="text-content-secondary">
                            {[state.nodes.find((n) => n.id === q.node)?.name, q.driver].filter(Boolean).join(' · ') || '—'}
                          </span>,
                          <Button size="sm" onClick={() => navigateProject(q.id, undefined, 'chat')}>{tr('查看项目')}</Button>,
                        ],
                      }))}
                    />
                  ) : (
                    <div className="px-4 py-3.5 text-caption text-content-secondary">
                      {tr('在左侧项目菜单中选择「新建子项目」。')}
                    </div>
                  )}
                  {otherProjects.length > 0 && (
                    <div className="flex flex-col gap-2 p-4">
                      <span className="text-caption font-medium text-content-secondary">{tr('允许联系的项目')}</span>
                      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                        {otherProjects.map((q) => (
                          <Checkbox
                            key={q.id}
                            label={q.parent ? `${state.projects.find((x) => x.id === q.parent)?.name || tr('主项目')} · ${q.name}` : q.name}
                            checked={d.contacts.includes(q.id)}
                            onCheckedChange={(checked) => patch({ contacts: toggleList(d.contacts, q.id, checked) })}
                          />
                        ))}
                      </div>
                    </div>
                  )}
                </SettingsGroup>

                <SettingsGroup
                  icon={<Webhook className="h-4 w-4" />}
                  title={tr('外部事件 Webhooks')}
                  badge={projectWebhooks.length > 0 ? <Lozenge tone="info">{projectWebhooks.length}</Lozenge> : undefined}
                  actions={
                    <Button size="sm" onClick={() => navigateSettings('webhooks')}>
                      <span>{tr('前往管理 Webhooks')}</span>
                      <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                    </Button>
                  }
                >
                  {projectWebhooks.length === 0 ? (
                    <div className="px-4 py-3.5 text-caption text-content-secondary">{tr('暂无外部事件来源。')}</div>
                  ) : (
                    <div className="flex flex-wrap items-center gap-2 px-4 py-3.5">
                      {projectWebhooks.map((src) => (
                        <Lozenge key={src.id} tone={src.enabled === false ? 'neutral' : 'info'}>{src.name}</Lozenge>
                      ))}
                    </div>
                  )}
                </SettingsGroup>

                <SettingsGroup
                  icon={<Share2 className="h-4 w-4" />}
                  title={tr('外部客户端')}
                  description={tr('先启用项目 MCP 并保存设置，再为每个外部客户端单独生成密钥。关闭 MCP 并保存会撤销已有密钥。')}
                >
                  <SettingRow label={tr('启用项目 MCP')} description={tr('允许外部 MCP 客户端访问此项目。')}>
                    <Switch
                      ariaLabel={tr('启用项目 MCP')}
                      checked={d.mcp}
                      onCheckedChange={(v) => {
                        if (!v && live.mcp) {
                          ask({
                            title: tr('确认关闭项目 MCP'),
                            desc: tr('关闭项目 MCP 将立即撤销所有已颁发的外部客户端密钥，确定继续？'),
                            label: tr('确定'),
                            danger: true,
                            run: () => patch({ mcp: false }),
                          })
                        } else {
                          patch({ mcp: v })
                        }
                      }}
                    />
                  </SettingRow>
                  <SettingRow label={tr('外部客户端')}>
                    <Button
                      size="sm"
                      onClick={async () => {
                        try {
                          const r = await api<{ secret: string }>('/api/mcp', { project: live.id })
                          setSecretInfo({
                            title: tr('连接「{0}」', live.name),
                            command: 'tycho mcp serve --token-env TYCHO_MCP_GRANT',
                            envUrl: `TYCHO_MCP_URL = ${location.origin}`,
                            secretLabel: 'TYCHO_MCP_GRANT',
                            secret: r.secret,
                            note: tr('在外部客户端中使用以下启动命令，按名称分别设置两个环境变量。'),
                          })
                        } catch (e) {
                          toast(e as Error)
                        }
                      }}
                    >
                      {tr('生成外部连接')}
                    </Button>
                    <Button
                      size="sm"
                      variant="danger"
                      onClick={() =>
                        ask({
                          title: tr('撤销项目连接'),
                          desc: tr('所有使用本项目连接密钥的客户端都将失去访问权。'),
                          label: tr('撤销'),
                          danger: true,
                          run: async () => {
                            await api('/api/mcp', { project: live.id, revoke: true })
                            toast({ title: tr('已撤销全部项目连接。'), tone: 'success' })
                          },
                        })
                      }
                    >
                      {tr('撤销全部连接')}
                    </Button>
                  </SettingRow>
                </SettingsGroup>
              </>
            )}

            {section === 'danger' && (
              <SettingsGroup tone="danger" icon={<AlertTriangle className="h-4 w-4" />} title={tr('危险操作')}>
                <SettingRow
                  label={live.archived ? tr('取消归档') : tr('归档项目')}
                  description={live.archived ? tr('已归档，可随时恢复。') : tr('归档后项目将从侧栏隐藏，可随时恢复。')}
                >
                  {live.archived ? (
                    <Button
                      size="sm"
                      variant="primary"
                      onClick={async () => {
                        await api('/api/project', { id: live.id, archived: false })
                        await sessionStore.refresh()
                        toast({ title: tr('已恢复项目「{0}」', live.name), tone: 'success' })
                      }}
                    >
                      <ArchiveRestore className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>{tr('取消归档')}</span>
                    </Button>
                  ) : (
                    <Button
                      size="sm"
                      variant="danger"
                      onClick={() =>
                        ask({
                          title: tr('归档项目'),
                          desc: tr('确定归档「{0}」？子项目与定时规则将停止自动执行，可随时从已归档项目恢复。', live.name),
                          label: tr('归档项目'),
                          danger: true,
                          run: async () => {
                            await api('/api/project', { id: live.id, archived: true })
                            await sessionStore.refresh()
                            toast({ title: tr('已归档项目「{0}」', live.name), tone: 'success' })
                            leaveProject()
                          },
                        })
                      }
                    >
                      <Archive className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>{tr('归档项目')}</span>
                    </Button>
                  )}
                </SettingRow>
                <SettingRow
                  label={tr('永久删除项目')}
                  description={tr('永久删除此项目及其话题、消息和上传附件。不会删除本地代码目录和 Git 知识库。')}
                >
                  <Button size="sm" variant="danger" onClick={() => setDeleteOpen(true)}>
                    <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>{tr('永久删除项目')}</span>
                  </Button>
                </SettingRow>
              </SettingsGroup>
            )}
          </div>
        </div>
      </div>

      {dirty && section !== 'danger' && (
        <div className="shrink-0 border-t border-accent-stroke bg-panel px-4 py-2.5 shadow-popover">
          <div className="mx-auto flex w-full max-w-[1040px] flex-wrap items-center justify-between gap-2 sm:px-2">
            <span className="text-ui font-medium text-content">{tr('未保存的修改')}</span>
            <div className="flex items-center gap-2">
              <Button size="sm" disabled={saving} onClick={() => syncLive(live)}>{tr('取消')}</Button>
              <Button size="sm" variant="primary" disabled={saving} onClick={() => void saveProject()}>{tr('保存')}</Button>
            </div>
          </div>
        </div>
      )}

      <SignInDialog target={signInTarget} onClose={() => setSignInTarget(null)} />
      <SecretDialog info={secretInfo} onClose={() => setSecretInfo(null)} />
      <TypedDeleteDialog project={live} open={deleteOpen} onOpenChange={setDeleteOpen} onDeleted={leaveProject} />
      {confirmDialog}
    </div>
  )
}
