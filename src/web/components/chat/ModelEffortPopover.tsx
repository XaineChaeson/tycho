import { useQuery } from '@tanstack/react-query'
import { Check, ChevronDown, KeyRound, Monitor, RefreshCw, Search, UserRound } from 'lucide-react'
import { useMemo, useState } from 'react'
import type { Control, Driver, Machine, ManagedAccount, Option } from '../../../contracts/api.ts'
import type { Catalog, ProjectLoginScope } from '../../../modules/identity/groups.ts'
import { api } from '../../lib/api.ts'
import {
  actualId, effectiveEffortControl, isEffortControl, isModelControl, optionLabel,
  resolveModelEfforts,
} from '../../lib/capabilities.ts'
import { useLocale } from '../../lib/i18n-react.ts'
import { useRoute } from '../../lib/router.ts'
import { useStateSnapshot } from '../../lib/store.ts'
import { Popover } from '../ui/overlays.tsx'
import { Button, Lozenge, cn } from '../ui/primitives.tsx'

export type ActiveAccountInfo = {
  kind: 'native' | 'managed'
  id?: string
  name: string
  adapter: string
  preview?: string
  providerUrl?: string
  models?: string[]
}

const MANAGED_SETTING_CTRL: Control = { id: 'managedAccountId', label: 'managedAccountId', options: [] }

function hostOf(url?: string): string {
  if (!url) return ''
  try {
    return new URL(url).host
  } catch {
    return url
  }
}

export function ModelEffortPopover({
  node,
  driver,
  controls,
  settings,
  isNewTopic,
  disabled,
  caption,
  activeAccount: explicitAccount,
  compatibleManaged: explicitCompatible,
  onSelectManagedAccount,
  onSelectDriver,
  onSelectModel,
  onSelectEffort,
  onReprobe,
  onOpenLocation,
}: {
  node?: Machine
  driver?: Driver
  controls: Control[]
  settings: Record<string, string>
  isNewTopic: boolean
  disabled?: boolean
  caption?: string | null
  activeAccount?: ActiveAccountInfo
  compatibleManaged?: ManagedAccount[]
  onSelectManagedAccount?: (id: string | null) => void
  onSelectDriver: (driverId: string) => void
  onSelectModel: (m: Control, e: Control | undefined, id: string | undefined) => void
  onSelectEffort: (e: Control, id: string | undefined) => void
  onReprobe?: () => void
  onOpenLocation: () => void
}) {
  const { tr } = useLocale()
  const route = useRoute()
  const state = useStateSnapshot()
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')

  const projectId = route.kind === 'project' ? route.projectId : undefined
  const topicId = route.kind === 'project' && route.topicId && route.topicId !== 'new' ? route.topicId : undefined
  const activeProject = useMemo(
    () => (projectId ? state.projects.find((p) => p.id === projectId) : undefined),
    [state.projects, projectId],
  )
  const activeTopic = useMemo(
    () => (topicId ? state.topics.find((t) => t.id === topicId) : undefined),
    [state.topics, topicId],
  )

  const accountsQ = useQuery({
    queryKey: ['accounts'],
    queryFn: () => api<Catalog>('/api/accounts'),
    staleTime: 30_000,
    enabled: !explicitAccount || !explicitCompatible,
  })

  const scopeQ = useQuery({
    queryKey: ['project-scope', projectId],
    queryFn: () =>
      api<ProjectLoginScope>(`/api/accounts/project-scope?project=${encodeURIComponent(projectId!)}`),
    staleTime: 30_000,
    enabled: Boolean(projectId) && !explicitAccount,
  })

  const adapter = (driver?.adapter || driver?.id || '').toLowerCase()
  const allManaged = accountsQ.data?.managed ?? []

  const compatibleManaged = useMemo(() => {
    if (explicitCompatible) return explicitCompatible
    if (!adapter) return [] as ManagedAccount[]
    return allManaged.filter(
      (m) =>
        m.hasSecret &&
        m.adapter.toLowerCase() === adapter &&
        (!node || !m.nodes?.length || m.nodes.includes(node.id)),
    )
  }, [explicitCompatible, allManaged, adapter, node])

  const activeAccount = useMemo<ActiveAccountInfo | undefined>(() => {
    if (explicitAccount) return explicitAccount
    const settingVal = settings.managedAccountId ?? settings.accountId
    if (settingVal === 'native' || settingVal === '__native__') {
      return driver
        ? { kind: 'native', name: driver.account || driver.label, adapter }
        : undefined
    }
    const candidateId =
      (settingVal && settingVal.startsWith('ma_') ? settingVal : undefined) ??
      activeTopic?.managedAccountId ??
      activeProject?.managedAccountId ??
      scopeQ.data?.managedAccountId ??
      (accountsQ.data?.preferred?.startsWith('managed:')
        ? accountsQ.data.preferred.slice('managed:'.length)
        : undefined)
    if (candidateId) {
      const hit = compatibleManaged.find((m) => m.id === candidateId) ?? allManaged.find((m) => m.id === candidateId)
      if (hit && (!adapter || hit.adapter.toLowerCase() === adapter)) {
        return {
          kind: 'managed',
          id: hit.id,
          name: hit.name,
          adapter: hit.adapter,
          preview: hit.preview,
          providerUrl: hit.providerUrl,
          models: hit.models,
        }
      }
    }
    return driver
      ? { kind: 'native', name: driver.account || driver.label, adapter }
      : undefined
  }, [
    explicitAccount, settings.managedAccountId, settings.accountId, activeTopic?.managedAccountId,
    activeProject?.managedAccountId, scopeQ.data?.managedAccountId, accountsQ.data?.preferred,
    compatibleManaged, allManaged, adapter, driver,
  ])

  const baseModelCtrl = controls.find(isModelControl)
  const customModels = activeAccount?.kind === 'managed' ? (activeAccount.models ?? []) : []

  const modelCtrl = useMemo<Control | undefined>(() => {
    if (!customModels.length) return baseModelCtrl
    const existingIds = new Set((baseModelCtrl?.options ?? []).map((o) => o.id))
    const customOpts: Option[] = customModels
      .filter((id) => !existingIds.has(id))
      .map((id) => ({ id, label: id, meta: { family: tr('自定义模型') } }))
    if (baseModelCtrl) {
      return customOpts.length
        ? { ...baseModelCtrl, options: [...customOpts, ...baseModelCtrl.options] }
        : baseModelCtrl
    }
    return { id: 'model', label: tr('模型'), category: 'model', options: customOpts }
  }, [baseModelCtrl, customModels, tr])

  const rawEffortCtrl = controls.find(isEffortControl)
  const selectedModelId = modelCtrl ? settings[modelCtrl.id] : undefined
  const activeModelId = selectedModelId ?? (modelCtrl ? actualId(modelCtrl) : undefined)
  const effortInfo = useMemo(
    () => resolveModelEfforts(modelCtrl, rawEffortCtrl, selectedModelId),
    [modelCtrl, rawEffortCtrl, selectedModelId],
  )
  const effortCtrl = useMemo(
    () => effectiveEffortControl(modelCtrl, rawEffortCtrl, selectedModelId),
    [modelCtrl, rawEffortCtrl, selectedModelId],
  )
  const selectedEffortId = effortCtrl ? settings[effortCtrl.id] : undefined
  const activeEffortId =
    selectedEffortId === ''
      ? undefined
      : (selectedEffortId ?? (effortCtrl ? actualId(effortCtrl) : undefined))

  const driverLabel = driver?.label || tr('选择工具')
  const modelLabel = modelCtrl ? optionLabel(modelCtrl, activeModelId, controls) : undefined
  const effortLabel = effortInfo.supported && effortCtrl ? optionLabel(effortCtrl, activeEffortId, controls) : undefined
  const triggerText = [driverLabel, modelLabel, effortLabel].filter(Boolean).join(' · ')
  const isManaged = activeAccount?.kind === 'managed'
  const triggerAria = [
    driverLabel,
    isManaged ? `${tr('API 网关')} ${activeAccount.name}` : undefined,
    modelLabel,
    effortLabel ? `${tr('推理强度')} ${effortLabel}` : undefined,
  ]
    .filter(Boolean)
    .join(' · ')

  const grouped = useMemo(() => {
    if (!modelCtrl) return [] as Array<{ family: string; items: Option[] }>
    const q = query.trim().toLowerCase()
    const map = new Map<string, Option[]>()
    for (const o of modelCtrl.options) {
      if (
        q &&
        !o.label.toLowerCase().includes(q) &&
        !o.id.toLowerCase().includes(q) &&
        !(o.meta?.family || '').toLowerCase().includes(q)
      ) {
        continue
      }
      const fam = o.meta?.family || ''
      const list = map.get(fam) ?? []
      list.push(o)
      map.set(fam, list)
    }
    return [...map.entries()].map(([family, items]) => ({ family, items }))
  }, [modelCtrl, query])

  const selectAccountSource = (managedId: string | null) => {
    if (onSelectManagedAccount) {
      onSelectManagedAccount(managedId)
      return
    }
    onSelectEffort(MANAGED_SETTING_CTRL, managedId ?? 'native')
  }

  const isCoarse = typeof matchMedia === 'function' && matchMedia('(pointer:coarse)').matches

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next)
        if (!next) setQuery('')
      }}
      align="end"
      side="top"
      className="w-[min(92vw,360px)] p-0"
      trigger={
        <Button
          variant="ghost"
          size="sm"
          disabled={disabled}
          aria-label={triggerAria}
          title={triggerAria}
          className={cn(
            'control model border border-transparent hover:border-border text-content',
            isManaged ? 'max-w-[220px] xl:max-w-[300px]' : 'max-w-[180px] xl:max-w-[260px]',
          )}
        >
          {isManaged && (
            <span className="inline-flex shrink-0 items-center gap-1 rounded-lozenge border border-status-info-stroke bg-status-info-bg px-1.5 py-0 text-micro font-semibold text-status-info-fg">
              <KeyRound className="h-2.5 w-2.5" aria-hidden="true" />
              <span>{tr('API')}</span>
            </span>
          )}
          <span className="truncate">{triggerText}</span>
          <ChevronDown
            className={cn(
              'h-3.5 w-3.5 shrink-0 text-content-secondary transition-transform duration-[var(--duration-fast)] ease-ui',
              open && 'rotate-180',
            )}
            aria-hidden="true"
          />
        </Button>
      }
    >
      <div className="flex flex-col divide-y divide-border-subtle">
        {activeAccount && (
          <div
            className={cn(
              'flex items-center justify-between gap-2 px-2.5 py-2 text-caption',
              isManaged ? 'bg-status-info-bg/45' : 'bg-subtle/40',
            )}
          >
            <div className="flex min-w-0 flex-1 items-center gap-1.5">
              {isManaged ? (
                <KeyRound className="h-3.5 w-3.5 shrink-0 text-status-info-fg" aria-hidden="true" />
              ) : (
                <UserRound className="h-3.5 w-3.5 shrink-0 text-content-secondary" aria-hidden="true" />
              )}
              <span className="truncate font-medium text-content">{activeAccount.name}</span>
              {isManaged && (activeAccount.preview || activeAccount.providerUrl) && (
                <code translate="no" className="shrink-0 font-code text-content-secondary">
                  {activeAccount.preview || hostOf(activeAccount.providerUrl)}
                </code>
              )}
            </div>
            <Lozenge tone={isManaged ? 'info' : 'neutral'}>
              {isManaged ? tr('自定义网关') : 'OAuth'}
            </Lozenge>
          </div>
        )}

        {isNewTopic && node && node.drivers.length > 0 && (
          <div className="flex flex-col gap-1.5 p-2.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-caption font-medium text-content-secondary">{tr('工具 / Harness')}</span>
              {driver?.probeStatus === 'provisional' && (
                <Lozenge tone="warning">{tr('临时目录探测结果')}</Lozenge>
              )}
            </div>
            <div className="flex flex-wrap gap-1" role="tablist" aria-label={tr('工具 / Harness')}>
              {node.drivers.map((d) => (
                <button
                  key={d.id}
                  type="button"
                  role="tab"
                  aria-selected={d.id === driver?.id}
                  onClick={() => onSelectDriver(d.id)}
                  className={cn(
                    'inline-flex min-h-[var(--control-sm)] [@media(pointer:coarse)]:min-h-[var(--control-touch)] [@media(pointer:coarse)]:min-w-[var(--control-touch)] items-center justify-center gap-1 rounded-control border px-2 py-0.5 text-caption font-medium cursor-pointer',
                    d.id === driver?.id
                      ? 'border-accent-stroke bg-selected text-accent font-semibold'
                      : 'border-border-subtle bg-card text-content-secondary hover:bg-hover hover:text-content',
                  )}
                >
                  <span>{d.label}</span>
                  {d.login === false && <span className="h-1.5 w-1.5 rounded-pill bg-status-warning-fg" />}
                </button>
              ))}
            </div>
          </div>
        )}

        {isNewTopic && compatibleManaged.length > 0 && (
          <div className="flex flex-col gap-1.5 p-2.5">
            <span className="text-caption font-medium text-content-secondary">{tr('认证账号')}</span>
            <div className="flex flex-wrap gap-1" role="radiogroup" aria-label={tr('认证账号')}>
              <button
                type="button"
                role="radio"
                aria-checked={!isManaged}
                onClick={() => selectAccountSource(null)}
                className={cn(
                  'inline-flex min-h-[var(--control-sm)] [@media(pointer:coarse)]:min-h-[var(--control-touch)] items-center justify-center gap-1 rounded-control border px-2 py-0.5 text-caption font-medium cursor-pointer',
                  !isManaged
                    ? 'border-accent-stroke bg-selected text-accent font-semibold'
                    : 'border-border-subtle bg-card text-content-secondary hover:bg-hover hover:text-content',
                )}
              >
                <span>{tr('原生 CLI')}</span>
              </button>
              {compatibleManaged.map((m) => {
                const picked = isManaged && activeAccount?.id === m.id
                return (
                  <button
                    key={m.id}
                    type="button"
                    role="radio"
                    aria-checked={picked}
                    onClick={() => selectAccountSource(m.id)}
                    className={cn(
                      'inline-flex max-w-[180px] min-h-[var(--control-sm)] [@media(pointer:coarse)]:min-h-[var(--control-touch)] items-center justify-center gap-1 rounded-control border px-2 py-0.5 text-caption font-medium cursor-pointer',
                      picked
                        ? 'border-accent-stroke bg-selected text-accent font-semibold'
                        : 'border-border-subtle bg-card text-content-secondary hover:bg-hover hover:text-content',
                    )}
                  >
                    <KeyRound className="h-3 w-3 shrink-0" aria-hidden="true" />
                    <span className="truncate">{m.name}</span>
                  </button>
                )
              })}
            </div>
          </div>
        )}

        {driver?.probeStatus === 'failed' && (
          <div className="flex items-center justify-between gap-2 bg-status-warning-bg px-3 py-2 text-caption text-status-warning-fg">
            <span className="min-w-0 flex-1 truncate">{driver.probeError || tr('工具能力探测失败')}</span>
            {onReprobe && (
              <Button size="sm" variant="ghost" onClick={onReprobe}>
                <RefreshCw className="h-3 w-3" aria-hidden="true" />
                {tr('重新探测')}
              </Button>
            )}
          </div>
        )}

        {modelCtrl ? (
          <div className="flex flex-col gap-1.5 p-2">
            {modelCtrl.options.length > 5 && (
              <div className="relative flex items-center">
                <Search className="pointer-events-none absolute left-2.5 h-3.5 w-3.5 text-content-tertiary" aria-hidden="true" />
                <input
                  value={query}
                  autoFocus={!isCoarse}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder={tr('搜索模型…')}
                  aria-label={tr('搜索模型…')}
                  className="min-h-[var(--control-md)] [@media(pointer:coarse)]:min-h-[var(--control-touch)] w-full rounded-control border border-border-strong bg-input pl-8 pr-2.5 text-caption text-content"
                />
              </div>
            )}
            <div role="listbox" aria-label={tr('模型')} className="flex max-h-[240px] flex-col gap-0.5 overflow-y-auto">
              <button
                type="button"
                role="option"
                aria-selected={selectedModelId === undefined}
                onClick={() => {
                  onSelectModel(modelCtrl, effortCtrl, undefined)
                  setOpen(false)
                }}
                className={cn(
                  'flex min-h-[var(--control-md)] [@media(pointer:coarse)]:min-h-[var(--control-touch)] items-center justify-between gap-2 rounded-control px-2.5 py-1.5 text-left text-ui cursor-pointer hover:bg-hover',
                  selectedModelId === undefined && 'bg-selected text-accent font-medium',
                )}
              >
                <span className="truncate">{tr('自动 / 沿用原生')}</span>
                {selectedModelId === undefined && <Check className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />}
              </button>
              {grouped.map((grp) => (
                <div key={grp.family || '__flat'} className="flex flex-col gap-0.5">
                  {grp.family && (
                    <div className="px-2.5 pt-1.5 pb-0.5 text-caption font-semibold text-content-tertiary">
                      {grp.family}
                    </div>
                  )}
                  {grp.items.map((opt) => {
                    const isPicked = selectedModelId === opt.id
                    const isLive = selectedModelId === undefined && actualId(modelCtrl) === opt.id
                    const desc = opt.meta?.description || opt.description
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        role="option"
                        aria-selected={isPicked}
                        onClick={() => {
                          onSelectModel(modelCtrl, effortCtrl, opt.id)
                          setOpen(false)
                        }}
                        className={cn(
                          'flex min-h-[var(--control-md)] [@media(pointer:coarse)]:min-h-[var(--control-touch)] items-start justify-between gap-2 rounded-control px-2.5 py-1.5 text-left text-ui cursor-pointer hover:bg-hover',
                          isPicked && 'bg-selected text-accent font-medium',
                        )}
                      >
                        <span className="min-w-0 flex-1">
                          <span className="block truncate">{opt.label}</span>
                          {desc && <span className="block truncate text-caption text-content-secondary">{desc}</span>}
                        </span>
                        <span className="flex shrink-0 items-center gap-1 pt-0.5">
                          {isLive && <Lozenge tone="neutral">{tr('当前')}</Lozenge>}
                          {isPicked && <Check className="h-3.5 w-3.5" aria-hidden="true" />}
                        </span>
                      </button>
                    )
                  })}
                </div>
              ))}
              {grouped.length === 0 && (
                <div className="px-2.5 py-4 text-center text-caption text-content-secondary">
                  {tr('没有匹配结果')}
                </div>
              )}
            </div>
          </div>
        ) : (
          <div className="px-3 py-3 text-caption text-content-secondary">
            {tr('当前原生会话尚未提供可切换选项。')}
          </div>
        )}

        {effortInfo.supported && effortCtrl && (
          <div className="flex flex-col gap-1.5 p-2.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-caption font-medium text-content-secondary">{tr('推理强度')}</span>
              {caption && <span className="text-caption text-content-tertiary">{caption}</span>}
            </div>
            <div className="flex flex-wrap gap-1" role="group" aria-label={tr('推理强度')}>
              <button
                type="button"
                aria-pressed={selectedEffortId === undefined}
                onClick={() => onSelectEffort(effortCtrl, undefined)}
                className={cn(
                  'inline-flex min-h-[var(--control-sm)] [@media(pointer:coarse)]:min-h-[var(--control-touch)] [@media(pointer:coarse)]:min-w-[var(--control-touch)] items-center justify-center rounded-control border px-2 py-0.5 text-caption cursor-pointer',
                  selectedEffortId === undefined
                    ? 'border-accent-stroke bg-selected text-accent font-semibold'
                    : 'border-border-subtle bg-card text-content-secondary hover:bg-hover hover:text-content',
                )}
              >
                {tr('沿用原生会话')}
              </button>
              {effortInfo.options.map((opt) => (
                <button
                  key={opt.id || '__reset'}
                  type="button"
                  aria-pressed={selectedEffortId === opt.id}
                  onClick={() => onSelectEffort(effortCtrl, opt.id)}
                  className={cn(
                    'inline-flex min-h-[var(--control-sm)] [@media(pointer:coarse)]:min-h-[var(--control-touch)] [@media(pointer:coarse)]:min-w-[var(--control-touch)] items-center justify-center rounded-control border px-2.5 py-0.5 text-caption cursor-pointer',
                    selectedEffortId === opt.id
                      ? 'border-accent-stroke bg-selected text-accent font-semibold'
                      : 'border-border-subtle bg-card text-content hover:bg-hover',
                  )}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>
        )}

        <div className="px-2.5 py-1.5">
          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
              setOpen(false)
              onOpenLocation()
            }}
          >
            <Monitor className="h-3.5 w-3.5" aria-hidden="true" />
            {isNewTopic ? tr('切换机器、目录或绑定原生会话') : tr('切换 Harness、账号或机器')}
          </Button>
        </div>
      </div>
    </Popover>
  )
}
