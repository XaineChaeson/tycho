import { ArrowUp, ChevronRight, FileText, Folder, FolderOpen, FolderPlus, Pencil, RefreshCw } from 'lucide-react'
import { useEffect, useState } from 'react'
import type { Driver, Machine } from '../../../contracts/api.ts'
import { api } from '../../lib/api.ts'
import { useLocale } from '../../lib/i18n-react.ts'
import { sessionStore } from '../../lib/store.ts'
import { Button, Dialog, LoadingState, Lozenge, SettingRow, SettingsGroup, Sheet, toast } from '../ui/index.ts'
import { DriverAuthControl, Field, INPUT_CLS, SELECT_CLS, SignInDialog, bytes, loginStateText } from './shared.tsx'

export type NodeAccessMode = 'default_paired' | 'restricted' | 'none'
export type PairedNodeUser = { nodeId: string; user: string; platform: string; accessMode: NodeAccessMode; verifiedAt: number }
export type NodeAccessRow = { nodeId: string; currentUser?: string; currentPlatform?: string; paired: PairedNodeUser | null; matched?: boolean }
type Directory = { path: string; folders: string[]; files: { name: string; size: number }[]; parent?: string }

const basePlat = (p?: string) => (p || '').trim().toLowerCase().split(/\s+/)[0] || ''
export function accessMatched(n: Machine, row?: NodeAccessRow): boolean {
  if (!row?.paired) return true
  if (typeof row.matched === 'boolean') return row.matched
  const p1 = basePlat(row.paired.platform), p2 = basePlat(row.currentPlatform || n.platform)
  if (p1 !== p2) return false
  const u1 = row.paired.user, u2 = row.currentUser || n.user || ''
  return p2 === 'win32' ? u1.slice(u1.lastIndexOf('\\') + 1).toLowerCase() === u2.slice(u2.lastIndexOf('\\') + 1).toLowerCase() : u1 === u2
}

export function NodeSheet({ node, access, onClose, onUpdated }: { node: Machine | null; access?: NodeAccessRow; onClose: () => void; onUpdated: () => void }) {
  const { tr, fmtDate } = useLocale()
  const [saving, setSaving] = useState(false), [probing, setProbing] = useState(false), [sheetErr, setSheetErr] = useState<string | null>(null)
  const [signInTarget, setSignInTarget] = useState<{ node: Machine; driver: Driver } | null>(null)
  const [browsePath, setBrowsePath] = useState<string | null>(null), [dirData, setDirData] = useState<Directory | null>(null), [dirLoading, setDirLoading] = useState(false), [dirErr, setDirErr] = useState<string | null>(null)
  const [prompt, setPrompt] = useState<{ mode: 'create' | 'rename'; basePath: string } | null>(null), [folderName, setFolderName] = useState(''), [folderBusy, setFolderBusy] = useState(false), [folderErr, setFolderErr] = useState<string | null>(null)
  useEffect(() => { setBrowsePath(null); setDirData(null); setDirErr(null); setSheetErr(null) }, [node?.id])

  const loadDir = async (n: Machine, path: string) => {
    setBrowsePath(path); setDirLoading(true); setDirErr(null)
    try { setDirData(await api<Directory>(`/api/directories?${new URLSearchParams({ node: n.id, path })}`)) }
    catch (e) { setDirErr((e as Error).message) } finally { setDirLoading(false) }
  }
  const saveAccess = async (mode: NodeAccessMode, msg: string) => {
    if (!node) return
    setSaving(true); setSheetErr(null)
    try { await api('/api/operations/node-access', { node: node.id, accessMode: mode }); toast({ title: msg, tone: 'success' }); onUpdated() }
    catch (e) { setSheetErr((e as Error).message) } finally { setSaving(false) }
  }
  const reprobe = async () => {
    if (!node) return
    setProbing(true); setSheetErr(null)
    try { await api('/api/machines/reprobe', { node: node.id }); await sessionStore.refresh(); onUpdated(); toast({ title: tr('已刷新工具版本'), tone: 'success' }) }
    catch (e) { setSheetErr((e as Error).message) } finally { setProbing(false) }
  }
  const submitFolder = async () => {
    if (!node || !prompt) return
    const cleaned = folderName.trim()
    if (!cleaned) { setFolderErr(tr('名称不能为空')); return }
    setFolderBusy(true); setFolderErr(null)
    try {
      await api(prompt.mode === 'create' ? '/api/machines/dir/create' : '/api/machines/dir/rename', prompt.mode === 'create' ? { node: node.id, parent: prompt.basePath, name: cleaned } : { node: node.id, path: prompt.basePath, newName: cleaned })
      setPrompt(null); if (dirData) await loadDir(node, dirData.path)
    } catch (e) { setFolderErr((e as Error).message) } finally { setFolderBusy(false) }
  }

  const paired = access?.paired ?? null, matched = node ? accessMatched(node, access) : true, mode: NodeAccessMode = paired?.accessMode ?? 'default_paired'
  const sep = dirData?.path.includes('\\') ? '\\' : '/'
  const joinPath = (base: string, name: string) => `${base.endsWith(sep) ? base : base + sep}${name}`

  return (
    <>
      <Sheet open={Boolean(node)} onOpenChange={(o) => { if (!o) onClose() }} title={node?.name ?? ''} description={node ? [node.platform, node.version ? tr('版本 {0}', node.version) : '', node.user].filter(Boolean).join(' · ') : undefined} error={sheetErr} widthClass="sm:w-[min(560px,94vw)]" footer={node && (<><Button size="sm" disabled={!node.online || probing} onClick={() => void reprobe()}><RefreshCw className={probing ? 'h-3.5 w-3.5 animate-spin' : 'h-3.5 w-3.5'} aria-hidden="true" />{tr('重新探测')}</Button><Button variant="primary" size="sm" onClick={onClose}>{tr('关闭')}</Button></>)}>
        {node && (
          <div className="flex flex-col gap-4">
            <SettingsGroup title={tr('跨机操作与用户指纹')}>
              <SettingRow label={tr('跨机访问策略')} description={paired?.verifiedAt ? tr('核验于 {0}', fmtDate(paired.verifiedAt)) : tr('尚未核验')}>
                <Lozenge tone={!paired ? 'neutral' : matched ? 'success' : 'warning'}>{!paired ? tr('尚未核验') : matched ? tr('已核验') : tr('指纹已变化')}</Lozenge>
              </SettingRow>
              <div className="flex flex-wrap items-center gap-2 px-4 py-3">
                <select aria-label={tr('跨机访问策略')} disabled={!node.user || saving} value={mode} onChange={(e) => void saveAccess(e.target.value as NodeAccessMode, tr('已更新机器访问策略'))} className={SELECT_CLS + ' flex-1'}>
                  <option value="default_paired">{tr('默认配对')}</option><option value="restricted">{tr('仅项目显式授权')}</option><option value="none">{tr('禁用跨机操作')}</option>
                </select>
                <Button size="sm" disabled={!node.user || saving} onClick={() => void saveAccess(mode, tr('已重新核验机器指纹'))}><RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />{tr('重新核验指纹')}</Button>
              </div>
            </SettingsGroup>
            <SettingsGroup title={tr('Harness 与账号')}>
              {node.drivers.length === 0 ? <div className="px-4 py-3 text-caption text-content-secondary">{tr('这台机器没有可用工具。')}</div> : node.drivers.map((d) => (
                <SettingRow key={d.id} label={[d.label, d.version].filter(Boolean).join(' ')} description={[d.account, loginStateText(d, tr)].filter(Boolean).join(' · ')}><DriverAuthControl node={node} driver={d} onSignIn={(n, drv) => setSignInTarget({ node: n, driver: drv })} /></SettingRow>
              ))}
            </SettingsGroup>
            <SettingsGroup title={tr('工作目录')}>
              {node.folders.length === 0 ? <div className="px-4 py-3 text-caption text-content-secondary">{tr('这台机器没有登记工作目录。')}</div> : node.folders.map((fp) => (
                <SettingRow key={fp} label={<code className="font-code text-caption text-content break-all">{fp}</code>}><Button size="sm" disabled={!node.online} onClick={() => void loadDir(node, fp)}><FolderOpen className="h-3.5 w-3.5" aria-hidden="true" />{tr('浏览')}</Button></SettingRow>
              ))}
            </SettingsGroup>
            {browsePath && (
              <section className="flex flex-col gap-2 rounded-card border border-border bg-card p-3">
                <div className="flex flex-wrap items-center gap-2">
                  {dirData?.parent && <Button size="sm" aria-label={tr('上级目录')} onClick={() => void loadDir(node, dirData.parent!)}><ArrowUp className="h-3.5 w-3.5" aria-hidden="true" /></Button>}
                  <code className="min-w-0 flex-1 truncate font-code text-caption text-content">{dirData?.path || browsePath}</code>
                  {dirData && <Button size="sm" onClick={() => { setFolderErr(null); setFolderName(''); setPrompt({ mode: 'create', basePath: dirData.path }) }}><FolderPlus className="h-3.5 w-3.5" aria-hidden="true" />{tr('新建子目录')}</Button>}
                </div>
                {dirLoading ? <LoadingState /> : dirErr ? <p role="alert" className="m-0 text-caption text-status-danger-fg">{dirErr}</p> : dirData && (
                  <div className="flex max-h-64 flex-col divide-y divide-border-subtle overflow-y-auto">
                    {dirData.folders.map((name) => {
                      const full = joinPath(dirData.path, name)
                      return <div key={name} className="flex items-center gap-1 py-1"><button type="button" onClick={() => void loadDir(node, full)} className="flex min-h-[var(--control-sm)] [@media(pointer:coarse)]:min-h-[var(--control-touch)] flex-1 items-center gap-2 rounded-control border-0 bg-transparent px-2 text-left text-ui text-content hover:bg-hover cursor-pointer"><Folder className="h-4 w-4 shrink-0 text-accent" aria-hidden="true" /><span className="flex-1 truncate">{name}</span><ChevronRight className="h-3.5 w-3.5 text-content-tertiary" aria-hidden="true" /></button><Button size="icon" variant="ghost" aria-label={tr('重命名目录')} onClick={() => { setFolderErr(null); setFolderName(name); setPrompt({ mode: 'rename', basePath: full }) }}><Pencil className="h-3.5 w-3.5" aria-hidden="true" /></Button></div>
                    })}
                    {dirData.files.map((f) => <div key={f.name} className="flex items-center gap-2 px-2 py-1.5 text-ui text-content-secondary"><FileText className="h-4 w-4 shrink-0" aria-hidden="true" /><span className="flex-1 truncate">{f.name}</span><span className="text-caption tabular">{bytes(f.size)}</span></div>)}
                    {dirData.folders.length === 0 && dirData.files.length === 0 && <p className="m-0 py-3 text-center text-caption text-content-secondary">{tr('空目录')}</p>}
                  </div>
                )}
              </section>
            )}
          </div>
        )}
      </Sheet>
      <SignInDialog target={signInTarget} onClose={() => setSignInTarget(null)} onDone={onUpdated} />
      <Dialog open={Boolean(prompt)} onOpenChange={(o) => { if (!o) setPrompt(null) }} title={prompt?.mode === 'create' ? tr('新建子目录') : tr('重命名目录')} error={folderErr} footer={<><Button disabled={folderBusy} onClick={() => setPrompt(null)}>{tr('取消')}</Button><Button variant="primary" disabled={folderBusy} onClick={() => void submitFolder()}>{tr('保存')}</Button></>}>
        <Field label={tr('目录名称')}><input value={folderName} onChange={(e) => setFolderName(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); void submitFolder() } }} className={INPUT_CLS} /></Field>
      </Dialog>
    </>
  )
}
