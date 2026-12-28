import { useQuery, useQueryClient } from '@tanstack/react-query'
import { KeyRound, RefreshCw, SlidersHorizontal, Trash2, UserRound } from 'lucide-react'
import { useMemo, useState } from 'react'
import type { Driver, Machine } from '../../../contracts/api.ts'
import { groups, keyOf, type Catalog } from '../../../modules/identity/groups.ts'
type IdentityGroup = ReturnType<typeof groups>[number]
import { api } from '../../lib/api.ts'
import { useLocale } from '../../lib/i18n-react.ts'
import { navigateSettings } from '../../lib/router.ts'
import { useStateSnapshot } from '../../lib/store.ts'
import {
  Button, Checkbox, Collapsible, EmptyState, ErrorState, KpiStrip, Lozenge, PageHeader,
  SettingRow, SettingsGroup, Sheet, SkeletonCard, StatusDot, Switch, toast,
} from '../ui/index.ts'
import {
  DriverAuthControl, Field, INPUT_CLS, SignInDialog, SimpleTable, loginStateText, useConfirm,
} from './shared.tsx'

type PrefDraft = {
  key: string
  identity: string
  adapter: string
  label: string
  account?: string
  name: string
  nodes: string[]
  preferred: boolean
  hasSaved: boolean
  candidates: Machine[]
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

  const { data, isLoading, error, refetch } = useQuery({
    queryKey: ['accounts'],
    queryFn: () => api<Catalog>('/api/accounts'),
  })

  const grouped = useMemo(() => groups(state.nodes), [state.nodes])
  const known = useMemo(
    () => new Map((data?.registrations ?? []).map((a) => [keyOf(a.adapter, a.identity), a])),
    [data?.registrations],
  )
  const reportedKeys = useMemo(() => new Set(grouped.map((g) => g.key)), [grouped])
  const orphanSaved = useMemo(
    () => (data?.registrations ?? []).filter((a) => !reportedKeys.has(keyOf(a.adapter, a.identity))),
    [data?.registrations, reportedKeys],
  )

  const totalInstances = useMemo(
    () => grouped.reduce((acc, g) => acc + g.members.length, 0),
    [grouped],
  )
  const signedInInstances = useMemo(
    () => grouped.reduce((acc, g) => acc + g.members.filter((m) => m.driver.login === true).length, 0),
    [grouped],
  )
  const preferredLabel = useMemo(() => {
    if (!data?.preferred) return '—'
    const saved = known.get(data.preferred)
    if (saved?.name) return saved.name
    const grp = grouped.find((g) => g.key === data.preferred)
    if (grp) return grp.account || grp.members[0]?.driver.label || grp.adapter
    return '—'
  }, [data?.preferred, known, grouped])

  const savePref = async (payload: Record<string, unknown>, key: string): Promise<boolean> => {
    setSavingKey(key)
    setSheetErr(null)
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
    } finally {
      setSavingKey(null)
    }
  }

  const openPrefSheet = (g: IdentityGroup) => {
    if (!g.identity) return
    const saved = known.get(g.key)
    const candidates = [...new Map(g.members.map((m) => [m.node.id, m.node])).values()]
    setSheetErr(null)
    setSheetDraft({
      key: g.key,
      identity: g.identity,
      adapter: g.adapter,
      label: g.members[0]?.driver.label ?? g.adapter,
      account: g.account,
      name: saved?.name ?? g.account ?? g.adapter,
      nodes: saved ? [...saved.nodes] : candidates.map((n) => n.id),
      preferred: data?.preferred === g.key,
      hasSaved: Boolean(saved),
      candidates,
    })
  }

  const managed = data?.managed ?? []
  const imported = data?.imported ?? []

  return (
    <div className="flex flex-col gap-5">
      <PageHeader
        title={tr('账号')}
        subtitle={tr('同一身份在各台机器上的登录列在一起。登录与切换对话相互独立。')}
        actions={
          <Button size="sm" onClick={() => void refetch()}>
            <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{tr('刷新')}</span>
          </Button>
        }
      />

      <KpiStrip
        columns={3}
        items={[
          { label: tr('已识别身份'), value: grouped.length, icon: <UserRound className="h-4 w-4" /> },
          {
            label: tr('已登录实例'),
            value: `${signedInInstances} / ${totalInstances}`,
            tone: signedInInstances > 0 ? 'success' : 'neutral',
          },
          { label: tr('当前默认账号'), value: preferredLabel, icon: <KeyRound className="h-4 w-4" /> },
        ]}
      />

      {error && <ErrorState message={(error as Error).message} onRetry={() => void refetch()} />}

      {grouped.length === 0 ? (
        <EmptyState
          icon={<UserRound className="h-5 w-5" />}
          title={tr('机器尚未报告可用工具。')}
          description={tr('原生工具报告账号身份后，可设置跨机器偏好。')}
          action={
            <Button size="sm" variant="primary" onClick={() => navigateSettings('nodes')}>
              {tr('前往节点与工具')}
            </Button>
          }
        />
      ) : (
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
                    {isPref && <Lozenge tone="info">{tr('默认账号')}</Lozenge>}
                  </>
                }
                description={
                  g.account && g.account !== displayName
                    ? g.account
                    : tr('{0} 台机器', uniqNodes.length)
                }
                actions={
                  g.identity ? (
                    <>
                      <Switch
                        label={tr('设为默认账号')}
                        checked={isPref}
                        disabled={busy || allowedIds.length === 0}
                        onCheckedChange={(checked) => {
                          void savePref(
                            {
                              identity: g.identity,
                              adapter: g.adapter,
                              name: displayName,
                              nodes: allowedIds,
                              preferred: checked,
                            },
                            g.key,
                          )
                        }}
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
                      badge={
                        <Lozenge tone={loginTone}>
                          {loginStateText(driver, tr)}
                        </Lozenge>
                      }
                      description={[
                        driver.version,
                        saved && !inScope ? tr('未授权') : undefined,
                      ].filter(Boolean).join(' · ') || undefined}
                    >
                      <StatusDot
                        tone={node.online ? 'online' : 'offline'}
                        label={node.online ? tr('在线') : tr('离线')}
                      />
                      <DriverAuthControl
                        node={node}
                        driver={driver}
                        onSignIn={(n, d) => setSignInTarget({ node: n, driver: d })}
                      />
                    </SettingRow>
                  )
                })}
              </SettingsGroup>
            )
          })}
        </div>
      )}

      {isLoading && <SkeletonCard rows={2} />}

      {!isLoading && data && (orphanSaved.length > 0 || managed.length > 0 || imported.length > 0) && (
        <div className="flex flex-col gap-3">
          {orphanSaved.length > 0 && (
            <Collapsible
              defaultOpen
              title={tr('失效偏好与历史迁移')}
              description={tr('当前没有机器报告此登录')}
              badge={<Lozenge tone="warning">{tr('{0} 项', orphanSaved.length)}</Lozenge>}
            >
              <div className="-mx-4 -my-3.5 divide-y divide-border-subtle">
                {orphanSaved.map((item) => {
                  const k = keyOf(item.adapter, item.identity)
                  return (
                    <SettingRow
                      key={k}
                      label={item.name}
                      badge={<Lozenge tone="neutral">{item.adapter}</Lozenge>}
                      description={tr('当前没有机器报告此登录')}
                    >
                      <Button
                        size="sm"
                        variant="danger"
                        disabled={savingKey === k}
                        onClick={() => void savePref({ adapter: item.adapter, identity: item.identity, remove: true }, k)}
                      >
                        {tr('移除偏好')}
                      </Button>
                    </SettingRow>
                  )
                })}
              </div>
            </Collapsible>
          )}

          {managed.length > 0 && (
            <Collapsible
              title={tr('托管 API 账号')}
              description={tr('已从旧版托管迁移，仅支持查看与清理')}
              badge={<Lozenge tone="neutral">{tr('{0} 项', managed.length)}</Lozenge>}
            >
              <div className="-mx-4 -my-3.5 divide-y divide-border-subtle">
                {managed.map((item) => (
                  <SettingRow
                    key={item.id}
                    label={item.name}
                    badge={<Lozenge tone="neutral">{item.adapter}</Lozenge>}
                    description={[item.preview, item.providerUrl, item.models?.join(', '), fmtDate(item.updatedAt)]
                      .filter(Boolean)
                      .join(' · ')}
                  >
                    <Button
                      size="sm"
                      variant="danger"
                      onClick={() =>
                        ask({
                          title: tr('删除托管账号'),
                          desc: tr('删除托管账号「{0}」及其密钥？', item.name),
                          label: tr('删除'),
                          danger: true,
                          run: async () => {
                            await api('/api/accounts/managed', { id: item.id, remove: true })
                            toast({ title: tr('已删除托管账号'), tone: 'success' })
                            await qc.invalidateQueries({ queryKey: ['accounts'] })
                          },
                        })
                      }
                    >
                      <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>{tr('删除')}</span>
                    </Button>
                  </SettingRow>
                ))}
              </div>
            </Collapsible>
          )}

          {imported.length > 0 && (
            <Collapsible
              title={tr('已迁移的旧版账号')}
              description={tr('来自 2.9.44 的只读账号元数据，不含明文密钥。')}
              badge={<Lozenge tone="neutral">{tr('{0} 项', imported.length)}</Lozenge>}
            >
              <div className="-mx-4 -my-3.5">
                <SimpleTable
                  flush
                  label={tr('已迁移的旧版账号')}
                  headers={[
                    { label: tr('名称') },
                    { label: tr('适配器') },
                    { label: tr('机器') },
                    { label: tr('时间') },
                  ]}
                  rows={imported.map((it) => ({
                    key: it.id,
                    cells: [
                      <span className="font-medium text-content">{it.name || it.id}</span>,
                      <Lozenge tone="neutral">{it.adapter}</Lozenge>,
                      <span className="text-content-secondary">{it.node || '—'}</span>,
                      <span className="text-content-secondary tabular">
                        {it.updated ? fmtDate(it.updated) : '—'}
                      </span>,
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
        onOpenChange={(open) => {
          if (!open) {
            setSheetDraft(null)
            setSheetErr(null)
          }
        }}
        title={sheetDraft ? `${sheetDraft.label} · ${tr('账号偏好')}` : ''}
        description={sheetDraft?.account || tr('为同一账号选择可用机器。只保存名称和选择，不复制登录凭据。')}
        error={sheetErr}
        widthClass="sm:w-[min(460px,94vw)]"
        footer={
          sheetDraft && (
            <>
              {sheetDraft.hasSaved && (
                <Button
                  size="sm"
                  variant="danger"
                  className="mr-auto"
                  disabled={savingKey === sheetDraft.key}
                  onClick={async () => {
                    const ok = await savePref(
                      { identity: sheetDraft.identity, adapter: sheetDraft.adapter, remove: true },
                      sheetDraft.key,
                    )
                    if (ok) setSheetDraft(null)
                  }}
                >
                  {tr('移除偏好')}
                </Button>
              )}
              <Button
                size="sm"
                disabled={savingKey === sheetDraft.key}
                onClick={() => setSheetDraft(null)}
              >
                {tr('取消')}
              </Button>
              <Button
                size="sm"
                variant="primary"
                disabled={
                  savingKey === sheetDraft.key ||
                  !sheetDraft.name.trim() ||
                  sheetDraft.nodes.length === 0
                }
                onClick={async () => {
                  const ok = await savePref(
                    {
                      identity: sheetDraft.identity,
                      adapter: sheetDraft.adapter,
                      name: sheetDraft.name.trim(),
                      nodes: sheetDraft.nodes,
                      preferred: sheetDraft.preferred,
                    },
                    sheetDraft.key,
                  )
                  if (ok) setSheetDraft(null)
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
              <input
                value={sheetDraft.name}
                onChange={(e) => setSheetDraft((p) => (p ? { ...p, name: e.target.value } : null))}
                className={INPUT_CLS}
              />
            </Field>

            <div className="rounded-card border border-border-subtle bg-subtle/40 px-3.5 py-3">
              <Switch
                label={tr('设为默认账号')}
                checked={sheetDraft.preferred}
                disabled={sheetDraft.nodes.length === 0}
                onCheckedChange={(preferred) =>
                  setSheetDraft((p) => (p ? { ...p, preferred } : null))
                }
              />
            </div>

            <div className="flex flex-col gap-2">
              <span className="text-caption font-medium text-content-secondary">
                {tr('允许调度此账号的机器')}
              </span>
              <div className="flex flex-col gap-2">
                {sheetDraft.candidates.map((n) => {
                  const checked = sheetDraft.nodes.includes(n.id)
                  return (
                    <div
                      key={n.id}
                      className="flex items-center justify-between gap-2 rounded-control border border-border-subtle bg-card px-3 py-2"
                    >
                      <Checkbox
                        checked={checked}
                        label={n.name}
                        onCheckedChange={(next) =>
                          setSheetDraft((p) =>
                            p
                              ? {
                                  ...p,
                                  nodes: next
                                    ? [...new Set([...p.nodes, n.id])]
                                    : p.nodes.filter((x) => x !== n.id),
                                }
                              : null,
                          )
                        }
                      />
                      <StatusDot
                        tone={n.online ? 'online' : 'offline'}
                        label={n.online ? tr('在线') : tr('离线')}
                      />
                    </div>
                  )
                })}
              </div>
            </div>
          </div>
        )}
      </Sheet>

      <SignInDialog
        target={signInTarget}
        onClose={() => setSignInTarget(null)}
        onDone={() => void qc.invalidateQueries({ queryKey: ['accounts'] })}
      />
      {confirmDialog}
    </div>
  )
}
