import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
  Globe, KeyRound, Link2, Loader2, LogOut, Pencil, PlugZap, Plus, RefreshCw,
  SlidersHorizontal, Trash2, UserRound, X,
} from 'lucide-react'
import { useMemo, useState } from 'react'
import type { Driver, Machine, ManagedAccount, ManagedAccountTestResult } from '../../../contracts/api.ts'
import { groups, keyOf, type Catalog } from '../../../modules/identity/groups.ts'
import { api } from '../../lib/api.ts'
import { useLocale } from '../../lib/i18n-react.ts'
import { navigateSettings } from '../../lib/router.ts'
import { sessionStore, useStateSnapshot } from '../../lib/store.ts'
import { formatProjectLabel } from '../../lib/ui-helpers.ts'
import {
  Button, Checkbox, Collapsible, EmptyState, ErrorState, KpiStrip, Lozenge, PageHeader,
  SettingRow, SettingsGroup, Sheet, SkeletonCard, StatusDot, Switch, Tooltip, toast,
} from '../ui/index.ts'
import {
  ADAPTER_LABEL, AccountAddSheet, BindAccountProjectsDialog, RotateManagedKeyDialog,
} from './AccountAddSheet.tsx'
import {
  Callout, DriverAuthControl, Field, INPUT_CLS, SignInDialog, SimpleTable, loginStateText,
  useConfirm,
} from './shared.tsx'

type IdentityGroup = ReturnType<typeof groups>[number]
type PrefDraft = {
  key: string; identity: string; adapter: string; label: string; account?: string
  name: string; nodes: string[]; preferred: boolean; hasSaved: boolean; candidates: Machine[]
}

export function AccountsPage() {
  const { tr, fmtDate } = useLocale()
  const state = useStateSnapshot()
  const qc = useQueryClient()
  const { ask, dialog: confirmDialog } = useConfirm()

  const [signInTarget, setSignInTarget] = useState<{ node: Machine; driver: Driver } | null>(null)
  const [savingKey, setSavingKey] = useState<string | null>(null)
  const [sheetDraft, setSheetDraft] = useState<PrefDraft | null>(null)
  const [sheetErr, setSheetErr] = useState<string | null>(null)

  const [addSheetOpen, setAddSheetOpen] = useState(false)
  const [addInitialMode, setAddInitialMode] = useState<'oauth' | 'managed'>('oauth')
  const [editingManaged, setEditingManaged] = useState<ManagedAccount | null>(null)
  const [rotateTarget, setRotateTarget] = useState<ManagedAccount | null>(null)
  const [bindTarget, setBindTarget] = useState<ManagedAccount | null>(null)
  const [testingId, setTestingId] = useState<string | null>(null)
  const [cardTests, setCardTests] = useState<Record<string, ManagedAccountTestResult>>({})

  const { data, isLoading, error, refetch } = useQuery({
    queryKey: ['accounts'],
    queryFn: () => api<Catalog>('/api/accounts'),
  })

  const grouped = useMemo(() => groups(state.nodes), [state.nodes])
  const managed = data?.managed ?? []
  const imported = data?.imported ?? []

  const known = useMemo(
    () => new Map((data?.registrations ?? []).map((a) => [keyOf(a.adapter, a.identity), a])),
    [data?.registrations],
  )
  const reportedKeys = useMemo(() => new Set(grouped.map((g) => g.key)), [grouped])
  const orphanSaved = useMemo(
    () => (data?.registrations ?? []).filter((a) => !reportedKeys.has(keyOf(a.adapter, a.identity))),
    [data?.registrations, reportedKeys],
  )

  const boundProjectsMap = useMemo(() => {
    const map = new Map<string, Array<{ id: string; name: string }>>()
    for (const p of state.projects) {
      if (p.archived || !p.managedAccountId) continue
      const list = map.get(p.managedAccountId) ?? []
      list.push({ id: p.id, name: formatProjectLabel(p, state.projects) })
      map.set(p.managedAccountId, list)
    }
    return map
  }, [state.projects])

  const boundTopicsCountMap = useMemo(() => {
    const map = new Map<string, number>()
    for (const t of state.topics) {
      if (t.archived) continue
      const id = t.managedAccountId ?? t.settings?.managedAccountId
      if (id && id.startsWith('ma_')) map.set(id, (map.get(id) ?? 0) + 1)
    }
    return map
  }, [state.topics])

  const totalInstances = useMemo(() => grouped.reduce((acc, g) => acc + g.members.length, 0), [grouped])
  const signedInInstances = useMemo(
    () => grouped.reduce((acc, g) => acc + g.members.filter((m) => m.driver.login === true).length, 0),
    [grouped],
  )

  const preferredLabel = useMemo(() => {
    const pref = data?.preferred
    if (!pref) return '—'
    if (pref.startsWith('managed:')) {
      const hit = managed.find((m) => m.id === pref.slice('managed:'.length))
      return hit ? `${hit.name} · ${tr('API')}` : '—'
    }
    const saved = known.get(pref)
    if (saved?.name) return saved.name
    const grp = grouped.find((g) => g.key === pref)
    return grp ? grp.account || grp.members[0]?.driver.label || grp.adapter : '—'
  }, [data?.preferred, managed, known, grouped, tr])

  const openAddSheet = (mode: 'oauth' | 'managed') => {
    setEditingManaged(null); setAddInitialMode(mode); setAddSheetOpen(true)
  }

  const openEditManaged = (item: ManagedAccount) => {
    setEditingManaged(item); setAddInitialMode('managed'); setAddSheetOpen(true)
  }

  const savePref = async (payload: Record<string, unknown>, key: string): Promise<boolean> => {
    setSavingKey(key); setSheetErr(null)
    try {
      await api('/api/accounts', payload)
      toast({ title: tr('已更新账号偏好'), tone: 'success' })
      await qc.invalidateQueries({ queryKey: ['accounts'] })
      return true
    } catch (err) {
      const msg = (err as Error).message
      if (sheetDraft?.key === key) setSheetErr(msg)
      else toast(err as Error)
      return false
    } finally { setSavingKey(null) }
  }

  const toggleManagedDefault = async (item: ManagedAccount, checked: boolean) => {
    setSavingKey(`managed:${item.id}`)
    try {
      await api('/api/accounts/managed', { id: item.id, preferred: checked })
      toast({ title: tr('已更新账号偏好'), tone: 'success' })
      await qc.invalidateQueries({ queryKey: ['accounts'] })
    } catch (err) { toast(err as Error) } finally { setSavingKey(null) }
  }

  const testManaged = async (item: ManagedAccount) => {
    setTestingId(item.id)
    try {
      const res = await api<ManagedAccountTestResult>('/api/accounts/managed/test', { id: item.id })
      setCardTests((prev) => ({ ...prev, [item.id]: res }))
      await qc.invalidateQueries({ queryKey: ['accounts'] })
    } catch (err) {
      const msg = (err as Error).message
      setCardTests((prev) => ({
        ...prev,
        [item.id]: { ok: false, httpStatus: 0, status: 0, latencyMs: 0, models: [], message: msg, error: msg },
      }))
    } finally { setTestingId(null) }
  }

  const confirmSignOut = (node: Machine, driver: Driver) => {
    ask({
      title: tr('退出原生 CLI 登录'),
      desc: tr('确认退出机器「{0}」上的 {1}（{2}）原生登录？正在运行或排队的对话可能中断。', node.name, driver.label, driver.account || driver.id),
      label: tr('退出登录'),
      danger: true,
      run: async () => {
        await api('/api/sign-out', { node: node.id, driver: driver.id })
        await sessionStore.refresh()
        await qc.invalidateQueries({ queryKey: ['accounts'] })
        toast({ title: tr('已退出登录'), tone: 'success' })
      },
    })
  }

  const confirmDeleteManaged = (item: ManagedAccount) => {
    const bound = boundProjectsMap.get(item.id) ?? []
    const topicCount = boundTopicsCountMap.get(item.id) ?? 0
    const names = bound.slice(0, 4).map((p) => p.name).join('、') + (bound.length > 4 ? '…' : '')
    const desc = bound.length > 0
      ? tr('当前有 {0} 个项目绑定此账号（{1}），删除后这些项目将回退至全局默认账号。确认删除「{2}」及其加密密钥？', bound.length, topicCount > 0 ? `${names} · ${topicCount} ${tr('话题')}` : names, item.name)
      : tr('删除托管账号「{0}」及其密钥？', item.name)
    ask({
      title: tr('删除托管账号'), desc, label: tr('删除'), danger: true,
      run: async () => {
        await api('/api/accounts/managed', { id: item.id, remove: true })
        toast({ title: tr('已删除托管账号'), tone: 'success' })
        await sessionStore.refresh()
        await qc.invalidateQueries({ queryKey: ['accounts'] })
      },
    })
  }

  const openPrefSheet = (g: IdentityGroup) => {
    if (!g.identity) return
    const saved = known.get(g.key)
    const candidates = [...new Map(g.members.map((m) => [m.node.id, m.node])).values()]
    setSheetErr(null)
    setSheetDraft({
      key: g.key, identity: g.identity, adapter: g.adapter,
      label: g.members[0]?.driver.label ?? g.adapter, account: g.account,
      name: saved?.name ?? g.account ?? g.adapter,
      nodes: saved ? [...saved.nodes] : candidates.map((n) => n.id),
      preferred: data?.preferred === g.key, hasSaved: Boolean(saved), candidates,
    })
  }

  return (
    <div className="flex flex-col gap-5">
      <PageHeader
        title={tr('账号')}
        subtitle={tr('统一管理原生 CLI 登录身份与自定义 API Key / 网关账号。')}
        actions={
          <>
            <Button size="sm" onClick={() => void refetch()}>
              <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{tr('刷新')}</span>
            </Button>
            <Button size="sm" variant="primary" onClick={() => openAddSheet('oauth')}>
              <Plus className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{tr('添加账号')}</span>
            </Button>
          </>
        }
      />

      <KpiStrip
        columns={4}
        items={[
          { label: tr('原生 CLI 身份'), value: grouped.length, icon: <UserRound className="h-4 w-4" /> },
          { label: tr('API Key / 网关'), value: managed.length, icon: <KeyRound className="h-4 w-4" /> },
          { label: tr('已登录实例'), value: `${signedInInstances} / ${totalInstances}`, tone: signedInInstances > 0 ? 'success' : 'neutral' },
          { label: tr('当前默认账号'), value: preferredLabel, icon: <KeyRound className="h-4 w-4" /> },
        ]}
      />

      {error && <ErrorState message={(error as Error).message} onRetry={() => void refetch()} />}

      {!isLoading && grouped.length === 0 && managed.length === 0 ? (
        <EmptyState
          icon={<UserRound className="h-5 w-5" />}
          title={tr('尚无可用账号')}
          description={tr('可登录执行机上的原生 CLI 账号，或添加自定义 API Key / 网关账号立即开始使用。')}
          action={
            <div className="flex flex-wrap items-center justify-center gap-2">
              <Button size="sm" variant="primary" onClick={() => openAddSheet('managed')}>
                <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{tr('添加账号')}</span>
              </Button>
              <Button size="sm" onClick={() => navigateSettings('nodes')}>{tr('前往节点与工具')}</Button>
            </div>
          }
        />
      ) : (
        <>
          {grouped.length > 0 && (
            <div className="flex flex-col gap-3.5">
              {grouped.map((g) => {
                const saved = known.get(g.key)
                const driverLabel = g.members[0]!.driver.label
                const displayName = saved?.name || g.account || driverLabel
                const uniqNodes = [...new Map(g.members.map((m) => [m.node.id, m.node])).values()]
                const allowedIds = saved ? saved.nodes : uniqNodes.map((n) => n.id)
                const isPref = Boolean(g.identity && data?.preferred === g.key)
                const busy = savingKey === g.key

                return (
                  <SettingsGroup
                    key={g.key}
                    icon={<UserRound className="h-4 w-4" />}
                    title={displayName}
                    badge={
                      <>
                        <Lozenge tone="neutral">{driverLabel}</Lozenge>
                        <Lozenge tone="neutral">{tr('原生 CLI')}</Lozenge>
                        {isPref && <Lozenge tone="info">{tr('默认账号')}</Lozenge>}
                      </>
                    }
                    description={g.account && g.account !== displayName ? g.account : tr('{0} 台机器', uniqNodes.length)}
                    actions={
                      g.identity ? (
                        <>
                          <Switch
                            label={tr('设为默认账号')} checked={isPref} disabled={busy || allowedIds.length === 0}
                            onCheckedChange={(checked) =>
                              void savePref({ identity: g.identity, adapter: g.adapter, name: displayName, nodes: allowedIds, preferred: checked }, g.key)
                            }
                          />
                          <Button size="sm" onClick={() => openPrefSheet(g)}>
                            <SlidersHorizontal className="h-3.5 w-3.5" aria-hidden="true" />
                            <span>{tr('配置偏好')}</span>
                          </Button>
                        </>
                      ) : undefined
                    }
                  >
                    {g.members.map(({ node, driver }) => {
                      const inScope = !saved || saved.nodes.includes(node.id)
                      const loginTone = driver.login === true ? 'success' : driver.login === false ? 'warning' : 'neutral'
                      return (
                        <SettingRow
                          key={`${node.id}:${driver.id}`}
                          label={node.name}
                          badge={<Lozenge tone={loginTone}>{loginStateText(driver, tr)}</Lozenge>}
                          description={[driver.version, saved && !inScope ? tr('未授权') : undefined].filter(Boolean).join(' · ') || undefined}
                        >
                          <StatusDot tone={node.online ? 'online' : 'offline'} label={node.online ? tr('在线') : tr('离线')} />
                          <DriverAuthControl node={node} driver={driver} onSignIn={(n, d) => setSignInTarget({ node: n, driver: d })} />
                          {driver.canSignOut === true && driver.login === true && (
                            <Button size="sm" variant="ghost" disabled={!node.online} className="hover:text-status-danger-fg" onClick={() => confirmSignOut(node, driver)}>
                              <LogOut className="h-3.5 w-3.5" aria-hidden="true" />
                              <span>{tr('退出登录')}</span>
                            </Button>
                          )}
                        </SettingRow>
                      )
                    })}
                  </SettingsGroup>
                )
              })}
            </div>
          )}

          <section className="flex flex-col gap-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <h2 className="m-0 text-subtitle font-semibold text-content">{tr('自定义 API Key / 网关账号')}</h2>
                <Lozenge tone="neutral" className="tabular">{managed.length}</Lozenge>
              </div>
              <Button size="sm" variant="ghost" onClick={() => openAddSheet('managed')}>
                <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{tr('添加 API / 网关')}</span>
              </Button>
            </div>

            {isLoading ? (
              <SkeletonCard rows={2} />
            ) : managed.length === 0 ? (
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-card border border-dashed border-border bg-card/60 px-4 py-3.5 text-caption text-content-secondary">
                <span>{tr('可登录执行机上的原生 CLI 账号，或添加自定义 API Key / 网关账号立即开始使用。')}</span>
                <Button size="sm" onClick={() => openAddSheet('managed')}>
                  <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>{tr('添加 API / 网关')}</span>
                </Button>
              </div>
            ) : (
              <div className="flex flex-col gap-3.5">
                {managed.map((item) => {
                  const isPref = data?.preferred === `managed:${item.id}`
                  const busy = savingKey === `managed:${item.id}`
                  const cardTest = cardTests[item.id]
                  const boundProjects = boundProjectsMap.get(item.id) ?? []
                  const shownModels = (item.models ?? []).slice(0, 6)
                  const extraModels = (item.models ?? []).slice(6)

                  return (
                    <SettingsGroup
                      key={item.id}
                      icon={item.providerUrl ? <Globe className="h-4 w-4" /> : <KeyRound className="h-4 w-4" />}
                      title={item.name}
                      badge={
                        <>
                          <Lozenge tone="neutral">{ADAPTER_LABEL[item.adapter] ?? item.adapter}</Lozenge>
                          <Lozenge tone="info">{item.providerUrl ? tr('自定义网关') : tr('API / 网关')}</Lozenge>
                          {item.api && <Lozenge tone="neutral">{item.api}</Lozenge>}
                          {isPref && <Lozenge tone="info">{tr('默认账号')}</Lozenge>}
                          {!item.hasSecret && <Lozenge tone="danger">{tr('缺少密钥')}</Lozenge>}
                          {cardTest ? (
                            <Lozenge tone={cardTest.ok ? 'success' : 'danger'} className="tabular">
                              {cardTest.ok ? tr('连通正常 · {0}ms', cardTest.latencyMs) : tr('连通失败')}
                            </Lozenge>
                          ) : item.lastTestOk !== undefined ? (
                            <Lozenge tone={item.lastTestOk ? 'success' : 'danger'}>
                              {item.lastTestOk ? tr('正常') : tr('连通失败')}
                            </Lozenge>
                          ) : null}
                        </>
                      }
                      description={
                        <span className="inline-flex flex-wrap items-center gap-x-2 gap-y-0.5 tabular">
                          <code translate="no" className="font-code text-content">{item.preview || '••••'}</code>
                          <span>·</span>
                          <span>{item.providerUrl || tr('官方默认端点')}</span>
                          <span>·</span>
                          <span className="tabular">{tr('更新于 {0}', fmtDate(item.updatedAt))}</span>
                        </span>
                      }
                      actions={
                        <Switch
                          label={tr('设为默认账号')}
                          checked={isPref}
                          disabled={busy || !item.hasSecret}
                          onCheckedChange={(c) => void toggleManagedDefault(item, c)}
                        />
                      }
                      footer={
                        <div className="flex w-full flex-wrap items-center gap-2">
                          <Button size="sm" disabled={testingId === item.id || !item.hasSecret} onClick={() => void testManaged(item)}>
                            {testingId === item.id ? <Loader2 className="h-3.5 w-3.5 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : <PlugZap className="h-3.5 w-3.5" aria-hidden="true" />}
                            <span>{tr('测试连通')}</span>
                          </Button>
                          <Button size="sm" onClick={() => openEditManaged(item)}>
                            <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                            <span>{tr('编辑')}</span>
                          </Button>
                          <Button size="sm" onClick={() => setRotateTarget(item)}>
                            <KeyRound className="h-3.5 w-3.5" aria-hidden="true" />
                            <span>{tr('轮换密钥')}</span>
                          </Button>
                          <Button size="sm" onClick={() => setBindTarget(item)}>
                            <Link2 className="h-3.5 w-3.5" aria-hidden="true" />
                            <span>{tr('绑定项目')}</span>
                          </Button>
                          <Button size="sm" variant="danger" className="ml-auto" onClick={() => confirmDeleteManaged(item)}>
                            <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                            <span>{tr('删除')}</span>
                          </Button>
                        </div>
                      }
                    >
                      <SettingRow label={tr('自定义模型')}>
                        {shownModels.length > 0 ? (
                          <div className="flex flex-wrap items-center gap-1.5">
                            {shownModels.map((m) => (
                              <Lozenge key={m} tone="neutral"><code translate="no" className="font-code">{m}</code></Lozenge>
                            ))}
                            {extraModels.length > 0 && (
                              <Tooltip content={extraModels.join(', ')}>
                                <button
                                  type="button"
                                  className="inline-flex [@media(pointer:coarse)]:min-h-[var(--control-touch)] [@media(pointer:coarse)]:min-w-[var(--control-touch)] items-center justify-center rounded-lozenge focus-visible:outline-2 focus-visible:outline-focus cursor-pointer"
                                >
                                  <Lozenge tone="neutral" className="tabular">+{extraModels.length}</Lozenge>
                                </button>
                              </Tooltip>
                            )}
                          </div>
                        ) : (
                          <span className="text-caption text-content-tertiary">{tr('沿用适配器默认模型')}</span>
                        )}
                      </SettingRow>

                      <SettingRow label={tr('授权机器与项目')}>
                        <div className="flex flex-wrap items-center gap-2">
                          {item.nodes?.length ? (
                            item.nodes.map((nid) => {
                              const m = state.nodes.find((x) => x.id === nid)
                              return <StatusDot key={nid} tone={m?.online ? 'online' : 'offline'} label={m?.name ?? nid} />
                            })
                          ) : (
                            <Lozenge tone="neutral">{tr('全部已接入机器')}</Lozenge>
                          )}
                          {boundProjects.length > 0 && (
                            <Tooltip content={boundProjects.map((p) => p.name).join('、')}>
                              <span className="inline-flex">
                                <Lozenge tone="info" className="tabular">{tr('已绑定 {0} 个项目', boundProjects.length)}</Lozenge>
                              </span>
                            </Tooltip>
                          )}
                        </div>
                      </SettingRow>

                      {cardTest && (
                        <div className="px-4 py-3">
                          <Callout tone={cardTest.ok ? 'success' : 'danger'}>
                            <span className="min-w-0 flex-1 text-caption">
                              {cardTest.ok
                                ? [
                                    tr('连通正常 · HTTP {0} · {1}ms', cardTest.httpStatus, cardTest.latencyMs),
                                    (cardTest.detectedModels ?? cardTest.models).length > 0
                                      ? tr('检测到 {0} 个模型', (cardTest.detectedModels ?? cardTest.models).length)
                                      : '',
                                  ].filter(Boolean).join(' · ')
                                : cardTest.error || cardTest.message || tr('连通失败')}
                            </span>
                            <Button
                              size="icon" variant="ghost" aria-label={tr('关闭')}
                              onClick={() => setCardTests((prev) => { const n = { ...prev }; delete n[item.id]; return n })}
                            >
                              <X className="h-3.5 w-3.5" aria-hidden="true" />
                            </Button>
                          </Callout>
                        </div>
                      )}
                    </SettingsGroup>
                  )
                })}
              </div>
            )}
          </section>
        </>
      )}

      {!isLoading && data && (orphanSaved.length > 0 || imported.length > 0) && (
        <div className="flex flex-col gap-3">
          {orphanSaved.length > 0 && (
            <Collapsible
              defaultOpen title={tr('失效偏好与历史迁移')} description={tr('当前没有机器报告此登录')}
              badge={<Lozenge tone="warning" className="tabular">{tr('{0} 项', orphanSaved.length)}</Lozenge>}
            >
              <div className="-mx-4 -my-3.5 divide-y divide-border-subtle">
                {orphanSaved.map((item) => {
                  const k = keyOf(item.adapter, item.identity)
                  return (
                    <SettingRow key={k} label={item.name} badge={<Lozenge tone="neutral">{item.adapter}</Lozenge>} description={tr('当前没有机器报告此登录')}>
                      <Button size="sm" variant="danger" disabled={savingKey === k} onClick={() => void savePref({ adapter: item.adapter, identity: item.identity, remove: true }, k)}>
                        {tr('移除偏好')}
                      </Button>
                    </SettingRow>
                  )
                })}
              </div>
            </Collapsible>
          )}

          {imported.length > 0 && (
            <Collapsible
              title={tr('已迁移的旧版账号')} description={tr('来自 2.9.44 的只读账号元数据，不含明文密钥。')}
              badge={<Lozenge tone="neutral" className="tabular">{tr('{0} 项', imported.length)}</Lozenge>}
            >
              <div className="-mx-4 -my-3.5">
                <SimpleTable
                  flush label={tr('已迁移的旧版账号')}
                  headers={[{ label: tr('名称') }, { label: tr('适配器') }, { label: tr('机器') }, { label: tr('时间') }]}
                  rows={imported.map((it) => ({
                    key: it.id,
                    cells: [
                      <span className="font-medium text-content">{it.name || it.id}</span>,
                      <Lozenge tone="neutral">{it.adapter}</Lozenge>,
                      <span className="text-content-secondary">{it.node || '—'}</span>,
                      <span className="text-content-secondary tabular">{it.updated ? fmtDate(it.updated) : '—'}</span>,
                    ],
                  }))}
                />
              </div>
            </Collapsible>
          )}
        </div>
      )}

      <Sheet
        open={Boolean(sheetDraft)}
        onOpenChange={(open) => { if (!open) { setSheetDraft(null); setSheetErr(null) } }}
        title={sheetDraft ? `${sheetDraft.label} · ${tr('账号偏好')}` : ''}
        description={sheetDraft?.account || tr('为同一账号选择可用机器。只保存名称和选择，不复制登录凭据。')}
        error={sheetErr} widthClass="sm:w-[min(460px,94vw)]"
        footer={
          sheetDraft && (
            <>
              {sheetDraft.hasSaved && (
                <Button
                  size="sm" variant="danger" className="mr-auto" disabled={savingKey === sheetDraft.key}
                  onClick={async () => {
                    if (await savePref({ identity: sheetDraft.identity, adapter: sheetDraft.adapter, remove: true }, sheetDraft.key)) setSheetDraft(null)
                  }}
                >
                  {tr('移除偏好')}
                </Button>
              )}
              <Button size="sm" disabled={savingKey === sheetDraft.key} onClick={() => setSheetDraft(null)}>{tr('取消')}</Button>
              <Button
                size="sm" variant="primary"
                disabled={savingKey === sheetDraft.key || !sheetDraft.name.trim() || sheetDraft.nodes.length === 0}
                onClick={async () => {
                  if (await savePref({ identity: sheetDraft.identity, adapter: sheetDraft.adapter, name: sheetDraft.name.trim(), nodes: sheetDraft.nodes, preferred: sheetDraft.preferred }, sheetDraft.key)) {
                    setSheetDraft(null)
                  }
                }}
              >
                {tr('保存偏好')}
              </Button>
            </>
          )
        }
      >
        {sheetDraft && (
          <div className="flex flex-col gap-4">
            <Field label={tr('显示名称')}>
              <input value={sheetDraft.name} onChange={(e) => setSheetDraft((p) => (p ? { ...p, name: e.target.value } : null))} className={INPUT_CLS} />
            </Field>
            <div className="rounded-card border border-border-subtle bg-subtle/40 px-3.5 py-3">
              <Switch label={tr('设为默认账号')} checked={sheetDraft.preferred} disabled={sheetDraft.nodes.length === 0} onCheckedChange={(preferred) => setSheetDraft((p) => (p ? { ...p, preferred } : null))} />
            </div>
            <div className="flex flex-col gap-2">
              <span className="text-caption font-medium text-content-secondary">{tr('允许调度此账号的机器')}</span>
              <div className="flex flex-col gap-2">
                {sheetDraft.candidates.map((n) => (
                  <div key={n.id} className="flex items-center justify-between gap-2 rounded-control border border-border-subtle bg-card px-3 py-2">
                    <Checkbox
                      checked={sheetDraft.nodes.includes(n.id)} label={n.name}
                      onCheckedChange={(next) =>
                        setSheetDraft((p) => p ? { ...p, nodes: next ? [...new Set([...p.nodes, n.id])] : p.nodes.filter((x) => x !== n.id) } : null)
                      }
                    />
                    <StatusDot tone={n.online ? 'online' : 'offline'} label={n.online ? tr('在线') : tr('离线')} />
                  </div>
                ))}
              </div>
            </div>
          </div>
        )}
      </Sheet>

      <AccountAddSheet open={addSheetOpen} initialMode={addInitialMode} editingManaged={editingManaged} onOpenChange={setAddSheetOpen} onStartSignIn={(n, d) => setSignInTarget({ node: n, driver: d })} />
      <RotateManagedKeyDialog account={rotateTarget} onClose={() => setRotateTarget(null)} />
      <BindAccountProjectsDialog account={bindTarget} onClose={() => setBindTarget(null)} />
      <SignInDialog target={signInTarget} onClose={() => setSignInTarget(null)} onDone={() => void qc.invalidateQueries({ queryKey: ['accounts'] })} />
      {confirmDialog}
    </div>
  )
}
