import { useQuery, useQueryClient } from '@tanstack/react-query'
import { RefreshCw, Trash2, UserRound } from 'lucide-react'
import { useState } from 'react'
import type { Driver, Machine } from '../../../contracts/api.ts'
import { groups, keyOf, type Catalog } from '../../../modules/identity/groups.ts'
import { api } from '../../lib/api.ts'
import { useLocale } from '../../lib/i18n-react.ts'
import { useStateSnapshot } from '../../lib/store.ts'
import { Button, EmptyState, ErrorState, LoadingState, Lozenge, PageHeader, SettingRow, SettingsGroup, Switch, toast } from '../ui/index.ts'
import { DriverAuthControl, INPUT_CLS, SignInDialog, SimpleTable, loginStateText, useConfirm } from './shared.tsx'

export function AccountsPage() {
  const { tr, fmtDate } = useLocale()
  const state = useStateSnapshot()
  const qc = useQueryClient()
  const { ask, dialog: confirmDialog } = useConfirm()
  const [signInTarget, setSignInTarget] = useState<{ node: Machine; driver: Driver } | null>(null)
  const [draftNames, setDraftNames] = useState<Record<string, string>>({})
  const [draftNodes, setDraftNodes] = useState<Record<string, string[]>>({})
  const [savingKey, setSavingKey] = useState<string | null>(null)
  const { data, isLoading, error, refetch } = useQuery({ queryKey: ['accounts'], queryFn: () => api<Catalog>('/api/accounts') })

  const grouped = groups(state.nodes), identified = grouped.filter((g) => g.identity)
  const known = new Map((data?.registrations ?? []).map((a) => [keyOf(a.adapter, a.identity), a]))
  const savePref = async (payload: Record<string, unknown>, key: string) => {
    setSavingKey(key)
    try { await api('/api/accounts', payload); toast({ title: tr('已更新账号偏好'), tone: 'success' }); await qc.invalidateQueries({ queryKey: ['accounts'] }) }
    catch (err) { toast(err as Error) } finally { setSavingKey(null) }
  }

  return (
    <div className="flex flex-col gap-5">
      <PageHeader title={tr('账号')} subtitle={tr('同一身份在各台机器上的登录列在一起。登录与切换对话相互独立。')} actions={<Button size="sm" onClick={() => void refetch()}><RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />{tr('刷新')}</Button>} />

      {grouped.length === 0 ? <EmptyState title={tr('机器尚未报告可用工具。')} /> : (
        <div className="flex flex-col gap-3">
          {grouped.map((g) => (
            <SettingsGroup key={g.key} title={<span className="inline-flex items-center gap-2"><UserRound className="h-4 w-4 text-content-secondary" aria-hidden="true" />{[g.members[0]!.driver.label, g.account].filter(Boolean).join(' · ')}</span>}>
              {g.members.map(({ node, driver }) => (
                <SettingRow key={`${node.id}:${driver.id}`} label={node.name} description={[driver.version, loginStateText(driver, tr)].filter(Boolean).join(' · ')}>
                  <Lozenge tone={node.online ? 'success' : 'neutral'}>{node.online ? tr('在线') : tr('离线')}</Lozenge>
                  <DriverAuthControl node={node} driver={driver} onSignIn={(n, d) => setSignInTarget({ node: n, driver: d })} />
                </SettingRow>
              ))}
            </SettingsGroup>
          ))}
        </div>
      )}

      {isLoading ? <LoadingState /> : error ? <ErrorState message={(error as Error).message} onRetry={() => void refetch()} /> : data && (
        <>
          <SettingsGroup title={tr('账号偏好')} description={tr('为同一账号选择可用机器。只保存名称和选择，不复制登录凭据。')}>
            {identified.length === 0 && known.size === 0 ? <div className="px-4 py-4 text-caption text-content-secondary">{tr('原生工具报告账号身份后，可设置跨机器偏好。')}</div> : <>
              {identified.map(({ key, account, identity, adapter, members }) => {
                const saved = known.get(key); known.delete(key)
                const uniqNodes = [...new Map(members.map((m) => [m.node.id, m.node])).values()]
                const nameVal = draftNames[key] ?? saved?.name ?? account ?? adapter
                const nodeIds = draftNodes[key] ?? (saved ? saved.nodes : uniqNodes.map((n) => n.id))
                const isPref = data.preferred === key, busy = savingKey === key
                return (
                  <div key={key} className="flex flex-col gap-3 px-4 py-3.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2"><span className="font-medium text-content">{`${members[0]!.driver.label} · ${saved?.name || account || adapter}`}</span>{isPref && <Lozenge tone="info">{tr('默认账号')}</Lozenge>}<Lozenge tone="neutral">{tr('{0} 台机器', uniqNodes.length)}</Lozenge></div>
                      <Switch label={tr('设为默认账号')} checked={isPref} disabled={busy || nodeIds.length === 0} onCheckedChange={(checked) => void savePref({ identity, adapter, name: nameVal.trim() || account || adapter, nodes: nodeIds, preferred: checked }, key)} />
                    </div>
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                      <label className="flex flex-col gap-1"><span className="text-caption text-content-secondary">{tr('名称')}</span><input value={nameVal} onChange={(e) => setDraftNames((p) => ({ ...p, [key]: e.target.value }))} className={INPUT_CLS} /></label>
                      <div className="flex flex-col gap-1"><span className="text-caption text-content-secondary">{tr('授权机器')}</span><div className="flex flex-wrap items-center gap-3 pt-1">{uniqNodes.map((n) => <label key={n.id} className="inline-flex items-center gap-1.5 text-ui cursor-pointer"><input type="checkbox" checked={nodeIds.includes(n.id)} onChange={(e) => setDraftNodes((p) => ({ ...p, [key]: e.target.checked ? [...new Set([...nodeIds, n.id])] : nodeIds.filter((x) => x !== n.id) }))} /><span>{n.name}</span></label>)}</div></div>
                    </div>
                    <div className="flex justify-end gap-2">
                      {saved && <Button size="sm" variant="danger" disabled={busy} onClick={() => void savePref({ identity, adapter, remove: true }, key)}>{tr('移除偏好')}</Button>}
                      <Button size="sm" variant="primary" disabled={busy || !nameVal.trim() || nodeIds.length === 0} onClick={() => void savePref({ identity, adapter, name: nameVal.trim(), nodes: nodeIds, preferred: isPref }, key)}>{tr('保存')}</Button>
                    </div>
                  </div>
                )
              })}
              {[...known.values()].map((item) => {
                const k = keyOf(item.adapter, item.identity)
                return <SettingRow key={k} label={item.name} description={tr('当前没有机器报告此登录')}><Lozenge tone="neutral">{item.adapter}</Lozenge><Button size="sm" variant="danger" disabled={savingKey === k} onClick={() => void savePref({ adapter: item.adapter, identity: item.identity, remove: true }, k)}>{tr('移除偏好')}</Button></SettingRow>
              })}
            </>}
          </SettingsGroup>

          {(data.managed?.length ?? 0) > 0 && (
            <SettingsGroup title={tr('托管 API 账号')} description={tr('已从旧版托管迁移，仅支持查看与清理')}>
              {data.managed!.map((item) => (
                <SettingRow key={item.id} label={<span className="inline-flex items-center gap-2">{item.name}<Lozenge tone="neutral">{item.adapter}</Lozenge></span>} description={[item.preview, item.providerUrl, item.models?.join(', '), fmtDate(item.updatedAt)].filter(Boolean).join(' · ')}>
                  <Button size="sm" variant="danger" onClick={() => ask({ title: tr('删除托管账号'), desc: tr('删除托管账号「{0}」及其密钥？', item.name), label: tr('删除'), danger: true, run: async () => { await api('/api/accounts/managed', { id: item.id, remove: true }); toast({ title: tr('已删除托管账号'), tone: 'success' }); await qc.invalidateQueries({ queryKey: ['accounts'] }) } })}><Trash2 className="h-3.5 w-3.5" aria-hidden="true" />{tr('删除')}</Button>
                </SettingRow>
              ))}
            </SettingsGroup>
          )}

          {(data.imported?.length ?? 0) > 0 && (
            <SettingsGroup title={tr('已迁移的旧版账号')} description={tr('来自 2.9.44 的只读账号元数据，不含明文密钥。')}>
              <SimpleTable flush label={tr('已迁移的旧版账号')} headers={[{ label: tr('名称') }, { label: tr('适配器') }, { label: tr('机器') }, { label: tr('时间') }]} rows={data.imported.map((it) => ({ key: it.id, cells: [<span className="font-medium text-content">{it.name || it.id}</span>, <Lozenge tone="neutral">{it.adapter}</Lozenge>, <span className="text-content-secondary">{it.node || '—'}</span>, <span className="text-content-secondary">{it.updated ? fmtDate(it.updated) : '—'}</span>] }))} />
            </SettingsGroup>
          )}
        </>
      )}

      <SignInDialog target={signInTarget} onClose={() => setSignInTarget(null)} onDone={() => void qc.invalidateQueries({ queryKey: ['accounts'] })} />
      {confirmDialog}
    </div>
  )
}
