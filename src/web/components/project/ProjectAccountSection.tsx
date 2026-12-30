import { useQuery, useQueryClient } from '@tanstack/react-query'
import { KeyRound } from 'lucide-react'
import { useEffect, useMemo, useState, type MutableRefObject } from 'react'
import type { Driver, Machine, Project } from '../../../contracts/api.ts'
import { groups, type Catalog, type ProjectLoginScope } from '../../../modules/identity/groups.ts'
import { api } from '../../lib/api.ts'
import { useLocale } from '../../lib/i18n-react.ts'
import { navigateSettings } from '../../lib/router.ts'
import { sessionStore, useStateSnapshot } from '../../lib/store.ts'
import {
  Button, Checkbox, Collapsible, ErrorState, LoadingState, Lozenge, Select, SettingsGroup,
  type SelectOption,
} from '../ui/index.ts'
import { ADAPTER_LABEL, hostOf } from '../settings/AccountAddSheet.tsx'
import { Callout } from '../settings/shared.tsx'
import { wt } from '../wiki/wiki-helpers.ts'

const toggleList = (list: string[], id: string, checked: boolean) =>
  checked ? [...new Set([...list, id])] : list.filter((x) => x !== id)

const scopeSig = (primaryChoice: string, pinnedLogin: string, allowlist: string[]) =>
  JSON.stringify([primaryChoice, pinnedLogin, [...allowlist].sort()])

export type ProjectAccountActions = {
  save: () => Promise<void>
  reset: () => void
}

export function ProjectAccountSection({
  project,
  parent,
  activeNode,
  activeDriver,
  onDirtyChange,
  actionsRef,
}: {
  project: Project
  parent?: Project
  activeNode?: Machine
  activeDriver?: Driver
  onDirtyChange?: (dirty: boolean) => void
  actionsRef?: MutableRefObject<ProjectAccountActions | null>
}) {
  const { tr, trLabel, lang } = useLocale()
  const t = (zh: string, en: string, ...vals: Array<string | number>) => wt(trLabel, lang, zh, en, ...vals)
  const state = useStateSnapshot()
  const qc = useQueryClient()

  const [primaryChoice, setPrimaryChoice] = useState('')
  const [pinnedLogin, setPinnedLogin] = useState('')
  const [allowlist, setAllowlist] = useState<string[]>([])
  const [baseSig, setBaseSig] = useState('')
  const [dirty, setDirty] = useState(false)

  const accountsQ = useQuery({
    queryKey: ['accounts'],
    queryFn: () => api<Catalog>('/api/accounts'),
  })

  const acctChoiceQ = useQuery({
    queryKey: ['project-accounts', project.id],
    queryFn: () =>
      api<{ choice?: { node: string; driver: string; account?: string; label?: string; managedAccountId?: string } | null }>(
        `/api/accounts?project=${encodeURIComponent(project.id)}`,
      ),
  })

  const scopeQ = useQuery({
    queryKey: ['project-scope', project.id],
    queryFn: () =>
      api<ProjectLoginScope>(`/api/accounts/project-scope?project=${encodeURIComponent(project.id)}`),
  })

  const idGroups = useMemo(() => groups(state.nodes), [state.nodes])
  const managed = accountsQ.data?.managed ?? []

  const liveDraft = useMemo(() => {
    if (!scopeQ.data) return null
    const nextPinned = scopeQ.data.pinned ? `${scopeQ.data.pinned.node}::${scopeQ.data.pinned.driver}` : ''
    const nextAllow = scopeQ.data.allowlist ?? []
    const savedManagedId =
      scopeQ.data.managedAccountId ?? project.managedAccountId ?? project.settings?.managedAccountId
    let nextPrimary = ''
    if (savedManagedId === 'native' || savedManagedId === '__native__') {
      const matchedKey = nextAllow.find((k) => idGroups.some((g) => g.key === k))
      nextPrimary = matchedKey ? `native::${matchedKey}` : 'native::auto'
    } else if (savedManagedId) {
      nextPrimary = `managed::${savedManagedId}`
    } else if (nextAllow.length === 1 && idGroups.some((g) => g.key === nextAllow[0])) {
      nextPrimary = `native::${nextAllow[0]}`
    }
    return {
      primaryChoice: nextPrimary,
      pinnedLogin: nextPinned,
      allowlist: nextAllow,
      sig: scopeSig(nextPrimary, nextPinned, nextAllow),
    }
  }, [scopeQ.data, project.managedAccountId, project.settings?.managedAccountId, idGroups])

  const applyDraft = (draft: { primaryChoice: string; pinnedLogin: string; allowlist: string[]; sig: string }) => {
    setPrimaryChoice(draft.primaryChoice)
    setPinnedLogin(draft.pinnedLogin)
    setAllowlist(draft.allowlist)
    setBaseSig(draft.sig)
    setDirty(false)
  }

  useEffect(() => {
    setDirty(false)
    setBaseSig('')
  }, [project.id])

  useEffect(() => {
    if (!liveDraft) return
    if (!dirty || !baseSig) {
      if (liveDraft.sig !== baseSig) applyDraft(liveDraft)
    }
  }, [liveDraft, dirty, baseSig])

  const computedDirty = Boolean(baseSig) && scopeSig(primaryChoice, pinnedLogin, allowlist) !== baseSig

  useEffect(() => {
    setDirty(computedDirty)
    onDirtyChange?.(computedDirty)
  }, [computedDirty, onDirtyChange])

  useEffect(() => () => { onDirtyChange?.(false) }, [onDirtyChange])

  const selectedManagedId = primaryChoice.startsWith('managed::')
    ? primaryChoice.slice('managed::'.length)
    : null
  const selectedManaged = useMemo(
    () => (selectedManagedId ? managed.find((m) => m.id === selectedManagedId) : undefined),
    [managed, selectedManagedId],
  )
  const parentManaged = useMemo(
    () =>
      parent?.managedAccountId &&
      parent.managedAccountId !== 'native' &&
      parent.managedAccountId !== '__native__'
        ? managed.find((m) => m.id === parent.managedAccountId)
        : undefined,
    [managed, parent?.managedAccountId],
  )

  const primaryOptions = useMemo<SelectOption[]>(() => {
    const defaultLabel = parent
      ? parentManaged
        ? t('继承主项目（{0} · {1}）', 'Inherit parent ({0} · {1})', parent.name, parentManaged.name)
        : t('继承主项目（{0}）', 'Inherit parent ({0})', parent.name)
      : tr('跟随全局默认偏好')
    const opts: SelectOption[] = [{ value: '', label: defaultLabel }]
    for (const m of managed) {
      opts.push({
        value: `managed::${m.id}`,
        label: m.name,
        group: tr('自定义 API Key / 网关'),
        description: [ADAPTER_LABEL[m.adapter] ?? m.adapter, m.preview, hostOf(m.providerUrl)]
          .filter(Boolean)
          .join(' · '),
        badge: <Lozenge tone="info">{tr('API')}</Lozenge>,
        disabled: !m.hasSecret,
      })
    }
    for (const g of idGroups) {
      const driverLabel = g.members[0]?.driver.label ?? g.adapter
      const uniqNodes = [...new Map(g.members.map((m) => [m.node.id, m.node])).values()]
      const anyOnlineSignedIn = g.members.some((m) => m.node.online && m.driver.login === true)
      const anyOnline = g.members.some((m) => m.node.online)
      opts.push({
        value: `native::${g.key}`,
        label: `${driverLabel}${g.account ? ` · ${g.account}` : ''}`,
        group: tr('原生 CLI 账号 (OAuth)'),
        description: tr('{0} 台机器', uniqNodes.length),
        statusDot: anyOnlineSignedIn ? 'online' : anyOnline ? 'warning' : 'offline',
      })
    }
    if (
      primaryChoice === 'native::auto' ||
      (idGroups.length === 0 && (parentManaged || accountsQ.data?.preferred?.startsWith('managed:')))
    ) {
      opts.push({
        value: 'native::auto',
        label: tr('原生 CLI（自动选择）'),
        group: tr('原生 CLI 账号 (OAuth)'),
      })
    }
    return opts
  }, [managed, idGroups, parent, parentManaged, primaryChoice, accountsQ.data?.preferred, tr, trLabel, lang])

  const pinnedOptions = useMemo<SelectOption[]>(() => [
    { value: '', label: tr('不固定（按全局偏好）') },
    ...state.nodes.flatMap((n) =>
      n.drivers.map((dr) => ({
        value: `${n.id}::${dr.id}`,
        label: dr.account ? `${dr.label} (${dr.account})` : dr.label,
        group: n.name,
        statusDot: (n.online ? 'online' : 'offline') as 'online' | 'offline',
      })),
    ),
  ], [state.nodes, tr])

  const compatMismatch = useMemo(() => {
    if (!selectedManaged || !activeNode) return null
    if (selectedManaged.nodes?.length && !selectedManaged.nodes.includes(activeNode.id)) {
      return tr('未授权')
    }
    const targetAdapter = selectedManaged.adapter.toLowerCase()
    const hasAdapter = activeNode.drivers.some((dr) => (dr.adapter || dr.id).toLowerCase() === targetAdapter)
    if (!hasAdapter) return tr('工具 / Harness')
    if (activeDriver && (activeDriver.adapter || activeDriver.id).toLowerCase() !== targetAdapter) {
      return `${activeDriver.label} ≠ ${ADAPTER_LABEL[selectedManaged.adapter] ?? selectedManaged.adapter}`
    }
    return null
  }, [selectedManaged, activeNode, activeDriver, tr])

  const onPrimaryChange = (next: string) => {
    setPrimaryChoice(next)
    if (next.startsWith('native::') && next !== 'native::auto') {
      const key = next.slice('native::'.length)
      setAllowlist([key])
    } else if (next === '' || next === 'native::auto') {
      if (allowlist.length === 1 && idGroups.some((g) => g.key === allowlist[0])) {
        setAllowlist([])
      }
    }
  }

  const saveScope = async () => {
    const isNativeChoice = primaryChoice.startsWith('native::')
    const nextManagedId = selectedManagedId ?? (isNativeChoice ? 'native' : null)
    const nextAllowlist =
      isNativeChoice && primaryChoice !== 'native::auto'
        ? [primaryChoice.slice('native::'.length)]
        : allowlist
    if (nextManagedId === 'native' || (!nextManagedId && project.managedAccountId)) {
      await api('/api/project', { id: project.id, managedAccountId: nextManagedId })
    }
    await api('/api/accounts/project-scope', {
      project: project.id,
      managedAccountId: nextManagedId,
      pinned: pinnedLogin
        ? { node: pinnedLogin.split('::')[0]!, driver: pinnedLogin.split('::')[1]! }
        : null,
      allowlist: nextAllowlist,
    })
    setBaseSig(scopeSig(primaryChoice, pinnedLogin, nextAllowlist))
    setDirty(false)
    await sessionStore.refresh()
    await Promise.all([
      qc.invalidateQueries({ queryKey: ['project-scope', project.id] }),
      qc.invalidateQueries({ queryKey: ['project-accounts', project.id] }),
      qc.invalidateQueries({ queryKey: ['accounts'] }),
    ])
  }

  const resetScope = () => {
    if (liveDraft) applyDraft(liveDraft)
  }

  if (actionsRef) {
    actionsRef.current = { save: saveScope, reset: resetScope }
  }

  const isInheritingParent = Boolean(parent && !primaryChoice && !pinnedLogin && allowlist.length === 0)
  const resolvedChoice = acctChoiceQ.data?.choice
  const headerDescription = selectedManaged
    ? [ADAPTER_LABEL[selectedManaged.adapter] ?? selectedManaged.adapter, selectedManaged.preview, hostOf(selectedManaged.providerUrl)]
        .filter(Boolean)
        .join(' · ')
    : resolvedChoice
      ? `${state.nodes.find((n) => n.id === resolvedChoice.node)?.name || ''} · ${resolvedChoice.label || resolvedChoice.driver}${resolvedChoice.account ? ` (${resolvedChoice.account})` : ''}`
      : tr('按项目限定允许使用的登录账号或固定执行机器与工具。')

  return (
    <SettingsGroup
      icon={<KeyRound className="h-4 w-4" />}
      title={tr('首选账号 / 网关')}
      badge={
        selectedManaged ? (
          <>
            <Lozenge tone="info">
              {tr('API')} · {selectedManaged.name}
            </Lozenge>
            {selectedManaged.api && <Lozenge tone="neutral">{selectedManaged.api}</Lozenge>}
          </>
        ) : primaryChoice.startsWith('native::') ? (
          <Lozenge tone="neutral">{tr('原生 CLI')}</Lozenge>
        ) : isInheritingParent && parent ? (
          <Lozenge tone="info">{t('继承主项目（{0}）', 'Inherits ({0})', parent.name)}</Lozenge>
        ) : undefined
      }
      description={headerDescription}
    >
      <div className="flex flex-col gap-3.5 p-4">
        {scopeQ.isLoading ? (
          <LoadingState />
        ) : scopeQ.error ? (
          <ErrorState message={(scopeQ.error as Error).message} onRetry={() => void scopeQ.refetch()} />
        ) : (
          <>
            <div className="flex flex-col gap-1">
              <span className="text-caption font-medium text-content-secondary">
                {tr('首选账号 / 网关')}
              </span>
              <Select
                ariaLabel={tr('首选账号 / 网关')}
                value={primaryChoice}
                onValueChange={onPrimaryChange}
                options={primaryOptions}
              />
            </div>

            {selectedManaged && (
              <div className="flex items-start gap-2.5 rounded-control border border-status-info-stroke bg-status-info-bg/50 px-3 py-2 text-caption text-status-info-fg">
                <KeyRound className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>
                  {tr(
                    '新对话将通过自定义 API / 网关「{0}」执行（适配 {1}），密钥仅在回合中临时注入，不落盘节点。',
                    selectedManaged.name,
                    ADAPTER_LABEL[selectedManaged.adapter] ?? selectedManaged.adapter,
                  )}
                </span>
              </div>
            )}

            {selectedManaged && compatMismatch && (
              <Callout tone="warning">
                <span className="min-w-0 flex-1 text-caption">
                  {`${activeNode?.name ?? ''} · ${compatMismatch}`}
                </span>
                <Button size="sm" onClick={() => navigateSettings('accounts')}>
                  {tr('前往账号设置')}
                </Button>
              </Callout>
            )}

            <Collapsible variant="inline" title={tr('高级固定机器与白名单')}>
              <div className="flex flex-col gap-3.5 pt-1">
                <div className="flex flex-col gap-1">
                  <span className="text-caption font-medium text-content-secondary">
                    {tr('固定执行机器与工具')}
                  </span>
                  <Select
                    ariaLabel={tr('固定执行机器与工具')}
                    value={pinnedLogin}
                    onValueChange={setPinnedLogin}
                    options={pinnedOptions}
                  />
                </div>

                {(idGroups.length > 0 || managed.length > 0) && (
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
                      {managed.map((m) => (
                        <Checkbox
                          key={m.id}
                          label={`${m.name} (${tr('API')})`}
                          checked={allowlist.includes(m.id)}
                          onCheckedChange={(checked) => setAllowlist((p) => toggleList(p, m.id, checked))}
                        />
                      ))}
                    </div>
                  </div>
                )}
              </div>
            </Collapsible>
          </>
        )}
      </div>
    </SettingsGroup>
  )
}
