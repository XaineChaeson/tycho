import { useQuery, useQueryClient } from '@tanstack/react-query'
import { RefreshCw } from 'lucide-react'
import { useState } from 'react'
import { desktopBridge } from '../../desktop.ts'
import { api } from '../../lib/api.ts'
import { useLocale } from '../../lib/i18n-react.ts'
import { Button, Dialog, ErrorState, IdChip, LoadingState, Lozenge, PageHeader, SettingRow, SettingsGroup, toast } from '../ui/index.ts'
import { Field, INPUT_CLS, SimpleTable, useConfirm } from './shared.tsx'

type Admission = { id: string; code: string; kind: 'browser' | 'node'; device?: string; nodeName?: string; state: string; expiresAt: number }
type PassStatus = { configured: boolean; updatedAt?: number }
type DesktopClient = { installId: string; name: string; platform: string; nodeId?: string; boundAt: number; revokedAt?: number }
type SessionItem = { id: string; device: string; expires: number; current: boolean }

export function SecurityPage() {
  const { tr, fmtDate } = useLocale(), qc = useQueryClient(), { ask, dialog: confirmDialog } = useConfirm()
  const [nodeIds, setNodeIds] = useState<Record<string, string>>({})
  const [pwdOpen, setPwdOpen] = useState(false), [pwd, setPwd] = useState(''), [pwdBusy, setPwdBusy] = useState(false), [pwdErr, setPwdErr] = useState<string | null>(null)
  const q = useQuery({
    queryKey: ['security'],
    queryFn: async () => {
      const [admin, admit, pass, clients, localNode] = await Promise.all([api<{ sessions: SessionItem[] }>('/api/admin'), api<Admission[] | { items?: Admission[]; admissions?: Admission[] }>('/api/admissions').catch(() => null), api<PassStatus>('/api/auth/passphrase').catch(() => null), api<DesktopClient[] | { clients?: DesktopClient[] }>('/api/desktop/clients').catch(() => null), desktopBridge.nodeStatus()])
      return { sessions: admin.sessions ?? [], admissions: admit ? (Array.isArray(admit) ? admit : admit.items || admit.admissions || []).filter((x) => x.state === 'pending') : [], pass, desktopClients: clients ? (Array.isArray(clients) ? clients : clients.clients || []) : [], localNode }
    },
  })
  const refresh = () => qc.invalidateQueries({ queryKey: ['security'] })
  const decide = async (item: Admission, decision: 'approve' | 'deny') => { try { const nid = nodeIds[item.id]?.trim(); await api('/api/admissions/decide', { id: item.id, code: item.code, decision, ...(decision === 'approve' && nid ? { nodeId: nid } : {}) }); await refresh() } catch (e) { toast(e as Error) } }
  const savePwd = async () => { if (pwd.length < 8) { setPwdErr(tr('输入新口令（至少 8 位）')); return } setPwdBusy(true); setPwdErr(null); try { await api('/api/auth/passphrase', { passphrase: pwd }); setPwd(''); setPwdOpen(false); toast({ title: tr('已更新登录口令'), tone: 'success' }); await refresh() } catch (e) { setPwdErr((e as Error).message) } finally { setPwdBusy(false) } }

  return (
    <div className="flex flex-col gap-5">
      <PageHeader title={tr('安全')} actions={<Button size="sm" onClick={() => void q.refetch()}><RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />{tr('刷新')}</Button>} />
      {q.isLoading ? <LoadingState /> : q.error ? <ErrorState message={(q.error as Error).message} onRetry={() => void q.refetch()} /> : q.data && <>
        <SettingsGroup title={tr('新设备准入（6位码）')} actions={q.data.admissions.length > 0 && <Lozenge tone="warning">{q.data.admissions.length}</Lozenge>}>
          {q.data.admissions.length === 0 ? <div className="px-4 py-4 text-caption text-content-secondary">{tr('暂无待批准的设备请求。')}</div> : q.data.admissions.map((it) => {
            const kind = it.kind === 'node' ? tr('执行节点') : tr('浏览器')
            return <SettingRow key={it.id} label={`${tr('准入码 {0}', it.code)} · ${kind}`} description={`${it.nodeName || it.device || kind} · ${tr('到期时间 ')}${fmtDate(it.expiresAt)}`}>{it.kind === 'node' && <input value={nodeIds[it.id] ?? ''} onChange={(e) => setNodeIds((p) => ({ ...p, [it.id]: e.target.value }))} aria-label={tr('节点 ID（可选，留空自动分配）')} placeholder={tr('节点编号')} className={INPUT_CLS + ' w-36'} />}<Button size="sm" variant="danger" onClick={() => void decide(it, 'deny')}>{tr('拒绝')}</Button><Button size="sm" variant="primary" onClick={() => void decide(it, 'approve')}>{tr('批准')}</Button></SettingRow>
          })}
        </SettingsGroup>
        {q.data.pass !== null && (
          <SettingsGroup title={tr('登录口令')}>
            <SettingRow label={<span className="inline-flex items-center gap-2">{tr('登录口令')}<Lozenge tone={q.data.pass.configured ? 'success' : 'neutral'}>{q.data.pass.configured ? tr('已设置登录口令') : tr('未设置登录口令')}</Lozenge></span>} description={q.data.pass.configured && q.data.pass.updatedAt ? tr('更新于 {0}', fmtDate(q.data.pass.updatedAt)) : tr('可与连接密钥并行使用，仅保存 scrypt 哈希文件，不写入数据库。')}>
              <Button size="sm" onClick={() => { setPwd(''); setPwdErr(null); setPwdOpen(true) }}>{q.data.pass.configured ? tr('修改口令') : tr('设置口令')}</Button>
              {q.data.pass.configured && <Button size="sm" variant="danger" onClick={() => ask({ title: tr('确认清除登录口令'), desc: tr('清除后仅可使用连接密钥或 6 位设备码登录。'), label: tr('清除口令'), danger: true, run: async () => { await api('/api/auth/passphrase', { clear: true }); toast({ title: tr('已清除登录口令'), tone: 'success' }); await refresh() } })}>{tr('清除口令')}</Button>}
            </SettingRow>
          </SettingsGroup>
        )}
        <SettingsGroup title={tr('已绑定桌面端')} actions={q.data.localNode?.running && <Lozenge tone="success">{tr('本机执行节点运行中')}</Lozenge>}>
          <SimpleTable flush label={tr('已绑定桌面端')} empty={tr('暂无已绑定的桌面端。')} headers={[{ label: tr('设备名称') }, { label: tr('标识') }, { label: tr('绑定时间') }, { label: tr('状态') }, { label: tr('操作'), align: 'right' }]} rows={q.data.desktopClients.map((c) => {
            const rev = Boolean(c.revokedAt)
            return { key: c.installId, cells: [<div><div className="font-medium text-content">{c.name || c.platform}</div><div className="text-caption text-content-secondary">{c.platform}</div></div>, <div className="flex flex-wrap items-center gap-1.5"><IdChip id={c.installId} prefix={tr('桌面端标识')} />{c.nodeId && <IdChip id={c.nodeId} prefix={tr('节点编号')} />}</div>, <span className="text-content-secondary">{fmtDate(c.boundAt)}</span>, <Lozenge tone={rev ? 'danger' : 'success'}>{rev ? tr('已永久吊销') : tr('已绑定')}</Lozenge>, !rev ? <Button size="sm" variant="danger" onClick={() => ask({ title: tr('确认永久吊销桌面端'), desc: tr('吊销后该桌面端标识将永久失效，无法重新绑定。确认继续？'), label: tr('永久吊销'), danger: true, run: async () => { await api('/api/desktop/revoke', { installId: c.installId }); toast({ title: tr('已永久吊销桌面端'), tone: 'success' }); await refresh() } })}>{tr('永久吊销')}</Button> : null] }
          })} />
        </SettingsGroup>
        <SettingsGroup title={tr('已登录的控制台')}>
          <SimpleTable flush label={tr('已登录的控制台')} headers={[{ label: tr('设备') }, { label: tr('标识') }, { label: tr('到期时间') }, { label: tr('状态') }, { label: tr('操作'), align: 'right' }]} rows={q.data.sessions.map((s) => ({ key: s.id, cells: [<span className="font-medium text-content">{s.device}</span>, <IdChip id={s.id} />, <span className="text-content-secondary">{fmtDate(s.expires)}</span>, <Lozenge tone={s.current ? 'info' : 'neutral'}>{s.current ? tr('当前设备') : tr('已登录')}</Lozenge>, !s.current ? <Button size="sm" variant="danger" onClick={() => ask({ title: tr('结束登录'), desc: s.device, label: tr('确认结束'), danger: true, run: async () => { await api('/api/revoke', { id: s.id }); await refresh() } })}>{tr('结束登录')}</Button> : null] }))} />
        </SettingsGroup>
      </>}
      <Dialog open={pwdOpen} onOpenChange={setPwdOpen} title={q.data?.pass?.configured ? tr('修改口令') : tr('设置口令')} error={pwdErr} footer={<><Button disabled={pwdBusy} onClick={() => setPwdOpen(false)}>{tr('取消')}</Button><Button variant="primary" disabled={pwdBusy} onClick={() => void savePwd()}>{tr('保存')}</Button></>}>
        <Field label={tr('登录口令')}><input type="password" minLength={8} autoComplete="new-password" value={pwd} onChange={(e) => setPwd(e.target.value)} placeholder={tr('输入新口令（至少 8 位）')} className={INPUT_CLS} /></Field>
      </Dialog>
      {confirmDialog}
    </div>
  )
}
