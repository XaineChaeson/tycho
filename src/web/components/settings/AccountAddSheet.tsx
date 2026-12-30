import { useQueryClient } from '@tanstack/react-query'
import { Eye, EyeOff, Loader2, LogIn, PlugZap, RefreshCw } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import type {
  Driver, Machine, ManagedAccount, ManagedAccountTestResult, ManagedApiProtocol, ManagedAuthMode,
} from '../../../contracts/api.ts'
import { api } from '../../lib/api.ts'
import { useLocale } from '../../lib/i18n-react.ts'
import { navigateSettings } from '../../lib/router.ts'
import { sessionStore, useStateSnapshot } from '../../lib/store.ts'
import { formatProjectLabel } from '../../lib/ui-helpers.ts'
import {
  Button, Checkbox, Dialog, Lozenge, RadioCardGroup, SegmentedControl, Select, Sheet, StatusDot,
  Tabs, cn, toast, type RadioCardOption, type SelectOption,
} from '../ui/index.ts'
import { Callout, Field, INPUT_CLS, TEXTAREA_CLS, loginStateText } from './shared.tsx'

export type ManagedAdapter = 'codex' | 'claude' | 'dsh' | 'agy'

export const ADAPTER_LABEL: Record<string, string> = {
  codex: 'Codex / OpenAI',
  claude: 'Claude / Anthropic',
  dsh: 'DeepSeek / DSH',
  agy: 'Antigravity',
}

const ADAPTER_URL: Record<ManagedAdapter, string> = {
  codex: 'https://api.openai.com/v1',
  claude: 'https://api.anthropic.com',
  dsh: 'https://api.deepseek.com',
  agy: 'https://gateway.example.com/v1',
}

const ADAPTER_PROTOCOLS: Record<ManagedAdapter, ReadonlyArray<{ value: ManagedApiProtocol; label: string }>> = {
  codex: [
    { value: 'openai-responses', label: 'OpenAI Responses' },
    { value: 'openai-completions', label: 'OpenAI Chat Completions' },
  ],
  claude: [{ value: 'anthropic-messages', label: 'Anthropic Messages' }],
  dsh: [
    { value: 'deepseek-official', label: 'DeepSeek Official' },
    { value: 'openai-completions', label: 'OpenAI Chat Completions' },
    { value: 'openai-responses', label: 'OpenAI Responses' },
    { value: 'anthropic-messages', label: 'Anthropic Messages' },
  ],
  agy: [
    { value: 'gemini', label: 'Gemini API' },
    { value: 'agy-gateway', label: 'Antigravity Gateway' },
  ],
}

export function hostOf(url?: string): string {
  if (!url) return ''
  try { return new URL(url).host } catch { return url }
}

function defaultProtocolFor(adapter: ManagedAdapter, providerUrl?: string): ManagedApiProtocol {
  if (adapter === 'codex') return 'openai-responses'
  if (adapter === 'claude') return 'anthropic-messages'
  if (adapter === 'dsh') return providerUrl?.trim() ? 'openai-completions' : 'deepseek-official'
  return providerUrl?.trim() ? 'agy-gateway' : 'gemini'
}

function parseModelList(raw: string): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const token of raw.split(/[\s,]+/)) {
    const clean = token.trim()
    if (clean && !seen.has(clean)) { seen.add(clean); out.push(clean) }
  }
  return out
}

const isManagedAdapter = (v: string): v is ManagedAdapter =>
  v === 'codex' || v === 'claude' || v === 'dsh' || v === 'agy'

function SecretInput({
  value, placeholder, show, onChange, onToggleShow, ariaLabel,
}: {
  value: string; placeholder: string; show: boolean
  onChange: (v: string) => void; onToggleShow: () => void; ariaLabel: string
}) {
  return (
    <div className="flex items-center gap-2">
      <input
        type={show ? 'text' : 'password'}
        name="apiKey"
        autoComplete="new-password"
        spellCheck={false}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        className={cn(INPUT_CLS, 'min-w-0 flex-1 font-code text-caption')}
      />
      <Button size="icon" aria-label={ariaLabel} aria-pressed={show} onClick={onToggleShow}>
        {show ? <EyeOff className="h-4 w-4" aria-hidden="true" /> : <Eye className="h-4 w-4" aria-hidden="true" />}
      </Button>
    </div>
  )
}

export function AccountAddSheet({
  open, initialMode, editingManaged, onOpenChange, onStartSignIn,
}: {
  open: boolean; initialMode: 'oauth' | 'managed'; editingManaged: ManagedAccount | null
  onOpenChange: (open: boolean) => void; onStartSignIn: (node: Machine, driver: Driver) => void
}) {
  const { tr } = useLocale()
  const state = useStateSnapshot()
  const qc = useQueryClient()

  const [mode, setMode] = useState<'oauth' | 'managed'>(initialMode)
  const [nodeId, setNodeId] = useState('')
  const [driverId, setDriverId] = useState('')
  const [reprobing, setReprobing] = useState(false)
  const [reprobeMsg, setReprobeMsg] = useState<string | null>(null)

  const [name, setName] = useState('')
  const [adapter, setAdapter] = useState<ManagedAdapter>('codex')
  const [protocol, setProtocol] = useState<ManagedApiProtocol>('openai-responses')
  const [authMode, setAuthMode] = useState<ManagedAuthMode>('bearer')
  const [providerUrl, setProviderUrl] = useState('')
  const [apiKey, setApiKey] = useState('')
  const [showKey, setShowKey] = useState(false)
  const [modelsRaw, setModelsRaw] = useState('')
  const [allowedNodes, setAllowedNodes] = useState<string[]>([])
  const [testing, setTesting] = useState(false)
  const [testRes, setTestRes] = useState<ManagedAccountTestResult | null>(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const onlineNodes = useMemo(() => state.nodes.filter((n) => n.online), [state.nodes])

  useEffect(() => {
    if (!open) return
    setError(null); setTestRes(null); setReprobeMsg(null); setShowKey(false)
    if (editingManaged) {
      const nextA: ManagedAdapter = isManagedAdapter(editingManaged.adapter) ? editingManaged.adapter : 'codex'
      setMode('managed'); setName(editingManaged.name); setAdapter(nextA)
      setProtocol(editingManaged.api ?? defaultProtocolFor(nextA, editingManaged.providerUrl))
      setAuthMode(editingManaged.authMode ?? (nextA === 'claude' ? 'api-key' : 'bearer'))
      setProviderUrl(editingManaged.providerUrl ?? ''); setApiKey('')
      setModelsRaw((editingManaged.models ?? []).join(', '))
      setAllowedNodes(editingManaged.nodes ? [...editingManaged.nodes] : [])
    } else {
      setMode(initialMode)
      const first = onlineNodes[0]
      setNodeId(first?.id ?? ''); setDriverId(first?.drivers[0]?.id ?? '')
      setName(''); setAdapter('codex'); setProtocol('openai-responses'); setAuthMode('bearer')
      setProviderUrl(''); setApiKey(''); setModelsRaw(''); setAllowedNodes([])
    }
  }, [open, initialMode, editingManaged?.id])

  const selectedMachine = useMemo(
    () => state.nodes.find((n) => n.id === nodeId) ?? onlineNodes[0],
    [state.nodes, nodeId, onlineNodes],
  )
  const selectedDriver = useMemo(
    () => selectedMachine?.drivers.find((d) => d.id === driverId) ?? selectedMachine?.drivers[0],
    [selectedMachine, driverId],
  )
  const parsedModels = useMemo(() => parseModelList(modelsRaw), [modelsRaw])

  const machineOptions = useMemo<SelectOption[]>(() => state.nodes.map((n) => ({
    value: n.id, label: n.name, description: n.online ? n.platform : tr('离线'),
    statusDot: (n.online ? 'online' : 'offline') as 'online' | 'offline', disabled: !n.online,
  })), [state.nodes, tr])

  const driverOptions = useMemo<SelectOption[]>(() => (selectedMachine?.drivers ?? []).map((d) => ({
    value: d.id, label: d.label, description: [d.account, loginStateText(d, tr)].filter(Boolean).join(' · '),
    statusDot: (d.login === true ? 'online' : d.login === false ? 'warning' : 'muted') as 'online' | 'warning' | 'muted',
    badge: d.canSignIn === false
      ? <Lozenge tone="neutral">{d.gateway ? tr('网关配置') : tr('客户端登录')}</Lozenge>
      : undefined,
  })), [selectedMachine?.drivers, tr])

  const adapterOptions = useMemo<RadioCardOption<ManagedAdapter>[]>(() => [
    { value: 'codex', label: 'Codex / OpenAI', description: tr('OpenAI Responses / 兼容网关') },
    { value: 'claude', label: 'Claude / Anthropic', description: tr('Anthropic Messages API') },
    { value: 'dsh', label: 'DeepSeek / DSH', description: tr('DeepSeek / DSH 兼容接口') },
    { value: 'agy', label: 'Antigravity', description: tr('Antigravity 网关接入') },
  ], [tr])

  const protocolOptions = useMemo<SelectOption<ManagedApiProtocol>[]>(
    () => ADAPTER_PROTOCOLS[adapter].map((p) => ({ value: p.value, label: p.label })),
    [adapter],
  )

  const onAdapterChange = (next: ManagedAdapter) => {
    setAdapter(next)
    setProtocol(defaultProtocolFor(next, providerUrl))
    setAuthMode(next === 'claude' ? 'api-key' : 'bearer')
    setTestRes(null)
  }

  const runReprobe = async () => {
    if (!selectedMachine) return
    setReprobing(true); setError(null); setReprobeMsg(null)
    try {
      await api('/api/machines/reprobe', { node: selectedMachine.id })
      await sessionStore.refresh()
      await qc.invalidateQueries({ queryKey: ['accounts'] })
      setReprobeMsg(tr('已刷新工具版本'))
    } catch (err) { setError((err as Error).message) } finally { setReprobing(false) }
  }

  const runTest = async () => {
    setTesting(true); setError(null); setTestRes(null)
    try {
      const res = await api<ManagedAccountTestResult>('/api/accounts/managed/test', {
        ...(editingManaged ? { id: editingManaged.id } : {}),
        adapter, api: protocol, authMode,
        providerUrl: providerUrl.trim() || undefined,
        ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
      })
      setTestRes(res)
    } catch (err) { setError((err as Error).message) } finally { setTesting(false) }
  }

  const submitManaged = async () => {
    const cleanName = name.trim()
    if (!cleanName) { setError(tr('名称不能为空')); return }
    if (!editingManaged && !apiKey.trim()) { setError(tr('缺少密钥')); return }
    setSaving(true); setError(null)
    try {
      await api('/api/accounts/managed', {
        ...(editingManaged ? { id: editingManaged.id } : {}),
        name: cleanName, adapter, api: protocol, authMode,
        providerUrl: providerUrl.trim(),
        ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
        models: parsedModels, nodes: allowedNodes,
      })
      toast({ title: tr('已更新账号偏好'), tone: 'success' })
      await qc.invalidateQueries({ queryKey: ['accounts'] })
      onOpenChange(false)
    } catch (err) { setError((err as Error).message) } finally { setSaving(false) }
  }

  const isOauth = !editingManaged && mode === 'oauth'
  const detected = testRes?.detectedModels ?? testRes?.models ?? []

  const footer = isOauth ? (
    selectedDriver?.canSignIn === false ? (
      <>
        <Button size="sm" disabled={!selectedMachine || reprobing} onClick={() => void runReprobe()}>
          <RefreshCw className={cn('h-3.5 w-3.5', reprobing && 'animate-spin motion-reduce:animate-none')} aria-hidden="true" />
          <span>{tr('重新探测')}</span>
        </Button>
        <Button size="sm" variant="primary" onClick={() => onOpenChange(false)}>{tr('关闭')}</Button>
      </>
    ) : (
      <>
        <Button size="sm" onClick={() => onOpenChange(false)}>{tr('取消')}</Button>
        <Button
          size="sm" variant="primary" disabled={!selectedMachine?.online || !selectedDriver}
          onClick={() => {
            if (!selectedMachine || !selectedDriver) return
            onOpenChange(false)
            onStartSignIn(selectedMachine, selectedDriver)
          }}
        >
          <LogIn className="h-3.5 w-3.5" aria-hidden="true" />
          <span>{selectedDriver?.login === true ? tr('重新登录') : tr('开始登录')}</span>
        </Button>
      </>
    )
  ) : (
    <>
      <Button size="sm" className="mr-auto" disabled={testing || (!editingManaged && !apiKey.trim())} onClick={() => void runTest()}>
        {testing ? <Loader2 className="h-3.5 w-3.5 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : <PlugZap className="h-3.5 w-3.5" aria-hidden="true" />}
        <span>{tr('测试连通性')}</span>
      </Button>
      <Button size="sm" disabled={saving} onClick={() => onOpenChange(false)}>{tr('取消')}</Button>
      <Button size="sm" variant="primary" disabled={saving || !name.trim() || (!editingManaged && !apiKey.trim())} onClick={() => void submitManaged()}>
        {editingManaged ? tr('保存修改') : tr('保存账号')}
      </Button>
    </>
  )

  return (
    <Sheet
      open={open} onOpenChange={onOpenChange}
      title={editingManaged ? tr('编辑自定义账号') : tr('添加账号')}
      description={editingManaged ? [editingManaged.name, editingManaged.preview].filter(Boolean).join(' · ') : tr('统一管理原生 CLI 登录身份与自定义 API Key / 网关账号。')}
      error={error} widthClass="sm:w-[min(560px,94vw)]" footer={footer}
    >
      <div className="flex flex-col gap-4">
        {!editingManaged && (
          <Tabs
            value={mode}
            onValueChange={(next) => { setMode(next === 'managed' ? 'managed' : 'oauth'); setError(null) }}
            items={[
              { value: 'oauth', label: tr('登录原生 CLI (OAuth)') },
              { value: 'managed', label: tr('自定义 API Key / 网关') },
            ]}
          />
        )}

        {isOauth ? (
          onlineNodes.length === 0 ? (
            <Callout tone="warning">
              <span>{tr('当前没有在线的执行机器，请先启动或接入机器。')}</span>
              <Button size="sm" onClick={() => { onOpenChange(false); navigateSettings('nodes') }}>
                {tr('前往节点与工具')}
              </Button>
            </Callout>
          ) : (
            <div className="flex flex-col gap-3.5">
              <div className="flex flex-col gap-1">
                <span className="text-caption font-medium text-content-secondary">{tr('执行机器')}</span>
                <Select
                  ariaLabel={tr('执行机器')} value={selectedMachine?.id ?? ''} options={machineOptions}
                  onValueChange={(nextId) => {
                    setNodeId(nextId)
                    setDriverId(state.nodes.find((x) => x.id === nextId)?.drivers[0]?.id ?? '')
                    setReprobeMsg(null)
                  }}
                />
              </div>

              <div className="flex flex-col gap-1">
                <span className="text-caption font-medium text-content-secondary">{tr('工具 / Harness')}</span>
                <Select
                  ariaLabel={tr('工具 / Harness')} value={selectedDriver?.id ?? ''}
                  disabled={!selectedMachine?.drivers.length} options={driverOptions}
                  onValueChange={(v) => { setDriverId(v); setReprobeMsg(null) }}
                />
              </div>

              {selectedDriver && selectedMachine && (
                selectedDriver.canSignIn === false ? (
                  <Callout tone="info" className="flex-col items-start gap-1.5">
                    <div className="font-semibold">{tr('需在执行机原生客户端完成登录')}</div>
                    <p className="m-0 text-caption">
                      {selectedDriver.note || tr('该工具不支持控制台远程 OAuth 登录。请在「{0}」本地客户端或终端完成登录后，点击下方重新探测同步状态。', selectedMachine.name)}
                    </p>
                  </Callout>
                ) : (
                  <div className="flex flex-col gap-1.5 rounded-card border border-border-subtle bg-subtle/40 px-3.5 py-3">
                    <div className="flex flex-wrap items-center justify-between gap-2 text-ui font-medium text-content">
                      <span>{[selectedMachine.name, selectedDriver.label, selectedDriver.version].filter(Boolean).join(' · ')}</span>
                      <Lozenge tone={selectedDriver.login === true ? 'success' : 'warning'}>
                        {selectedDriver.account || loginStateText(selectedDriver, tr)}
                      </Lozenge>
                    </div>
                    <p className="m-0 text-caption text-content-secondary">
                      {tr('将在目标机器上拉起原生 CLI 登录流程，凭据仅保存在该机器本地。')}
                    </p>
                  </div>
                )
              )}

              {reprobeMsg && <Callout tone="success"><span>{reprobeMsg}</span></Callout>}
            </div>
          )
        ) : (
          <form onSubmit={(e) => { e.preventDefault(); void submitManaged() }} className="flex flex-col gap-3.5">
            <Field label={tr('账号名称')}>
              <input name="name" required value={name} onChange={(e) => setName(e.target.value)} placeholder={tr('例如：公司 OpenAI 网关')} className={INPUT_CLS} />
            </Field>

            <div className="flex flex-col gap-1.5">
              <span className="text-caption font-medium text-content-secondary">{tr('目标工具 / 适配器')}</span>
              <RadioCardGroup<ManagedAdapter> columns={2} ariaLabel={tr('目标工具 / 适配器')} value={adapter} onValueChange={onAdapterChange} options={adapterOptions} />
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="flex flex-col gap-1">
                <span className="text-caption font-medium text-content-secondary">{tr('协议')}</span>
                <Select<ManagedApiProtocol> ariaLabel={tr('协议')} value={protocol} onValueChange={setProtocol} options={protocolOptions} searchable={false} />
              </div>
              <div className="flex flex-col gap-1">
                <span className="text-caption font-medium text-content-secondary">{tr('鉴权方式')}</span>
                <SegmentedControl<ManagedAuthMode>
                  fullWidth ariaLabel={tr('鉴权方式')} value={authMode} onValueChange={setAuthMode}
                  options={[{ value: 'bearer', label: 'Bearer' }, { value: 'api-key', label: 'API Key' }]}
                />
              </div>
            </div>

            <Field label={tr('接口地址 (Base URL)')} hint={tr('留空使用官方默认端点，或填写 https:// 自定义兼容网关地址。')}>
              <input
                type="url" name="providerUrl" spellCheck={false} autoComplete="off" value={providerUrl}
                onChange={(e) => { setProviderUrl(e.target.value); setTestRes(null) }}
                placeholder={ADAPTER_URL[adapter]} className={cn(INPUT_CLS, 'font-code text-caption')}
              />
            </Field>

            <Field label={tr('API Key')}>
              <SecretInput
                value={apiKey} show={showKey} ariaLabel={tr('显示或隐藏')}
                placeholder={editingManaged ? tr('留空保留当前密钥（{0}）', editingManaged.preview || '••••') : 'sk-…'}
                onChange={(v) => { setApiKey(v); setTestRes(null) }} onToggleShow={() => setShowKey((v) => !v)}
              />
            </Field>

            <Field label={tr('自定义模型列表（可选）')} hint={tr('每行或用逗号分隔模型 ID；留空则沿用适配器默认模型。')}>
              <textarea
                rows={2} name="models" spellCheck={false} value={modelsRaw}
                onChange={(e) => setModelsRaw(e.target.value)} placeholder="gpt-5.4, o3-pro"
                className={cn(TEXTAREA_CLS, 'font-code text-caption')}
              />
              {parsedModels.length > 0 && (
                <div className="mt-1 flex flex-wrap gap-1.5">
                  {parsedModels.slice(0, 12).map((m) => (
                    <Lozenge key={m} tone="neutral"><code translate="no" className="font-code">{m}</code></Lozenge>
                  ))}
                  {parsedModels.length > 12 && <Lozenge tone="neutral">+{parsedModels.length - 12}</Lozenge>}
                </div>
              )}
            </Field>

            <div className="flex flex-col gap-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-caption font-medium text-content-secondary">{tr('允许调度此账号的机器')}</span>
                {state.nodes.length > 0 && (
                  <div className="flex items-center gap-1">
                    <Button size="sm" variant="ghost" onClick={() => setAllowedNodes(state.nodes.map((n) => n.id))}>{tr('全选')}</Button>
                    <Button size="sm" variant="ghost" onClick={() => setAllowedNodes([])}>{tr('不限')}</Button>
                  </div>
                )}
              </div>
              {state.nodes.length > 0 && (
                <div className="flex flex-col gap-1.5">
                  {state.nodes.map((n) => (
                    <div key={n.id} className="flex items-center justify-between gap-2 rounded-control border border-border-subtle bg-card px-3 py-2">
                      <Checkbox
                        checked={allowedNodes.includes(n.id)} label={n.name}
                        onCheckedChange={(next) =>
                          setAllowedNodes((prev) => next ? [...new Set([...prev, n.id])] : prev.filter((x) => x !== n.id))
                        }
                      />
                      <StatusDot tone={n.online ? 'online' : 'offline'} label={n.online ? tr('在线') : tr('离线')} />
                    </div>
                  ))}
                </div>
              )}
              <span className="text-caption text-content-tertiary">{tr('不勾选任何机器时默认允许全部已接入机器使用此账号。')}</span>
            </div>

            {testRes && (
              <Callout tone={testRes.ok ? 'success' : 'danger'}>
                <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span className="font-medium">
                    {testRes.ok ? tr('连通正常 · HTTP {0} · {1}ms', testRes.httpStatus, testRes.latencyMs) : testRes.error || testRes.message || tr('连通失败')}
                  </span>
                  {testRes.ok && detected.length > 0 && (
                    <span className="text-caption">{tr('检测到 {0} 个模型', detected.length)}</span>
                  )}
                </div>
                {testRes.ok && detected.length > 0 && (
                  <Button size="sm" variant="ghost" onClick={() => setModelsRaw([...new Set([...parsedModels, ...detected])].join(', '))}>
                    {tr('填入模型列表')}
                  </Button>
                )}
              </Callout>
            )}
          </form>
        )}
      </div>
    </Sheet>
  )
}

export function RotateManagedKeyDialog({ account, onClose }: { account: ManagedAccount | null; onClose: () => void }) {
  const { tr } = useLocale()
  const qc = useQueryClient()
  const [nextKey, setNextKey] = useState('')
  const [show, setShow] = useState(false)
  const [testing, setTesting] = useState(false)
  const [saving, setSaving] = useState(false)
  const [testRes, setTestRes] = useState<ManagedAccountTestResult | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!account) return
    setNextKey(''); setShow(false); setTestRes(null); setError(null)
  }, [account?.id])

  const testNewKey = async () => {
    if (!account || !nextKey.trim()) return
    setTesting(true); setError(null); setTestRes(null)
    try {
      setTestRes(await api<ManagedAccountTestResult>('/api/accounts/managed/test', { id: account.id, apiKey: nextKey.trim() }))
    } catch (err) { setError((err as Error).message) } finally { setTesting(false) }
  }

  const saveNewKey = async () => {
    if (!account || !nextKey.trim()) return
    setSaving(true); setError(null)
    try {
      await api('/api/accounts/managed', { id: account.id, apiKey: nextKey.trim() })
      toast({ title: tr('已更新账号偏好'), tone: 'success' })
      await qc.invalidateQueries({ queryKey: ['accounts'] })
      onClose()
    } catch (err) { setError((err as Error).message) } finally { setSaving(false) }
  }

  return (
    <Dialog
      open={Boolean(account)} onOpenChange={(o) => { if (!o) onClose() }} size="sm"
      title={tr('轮换 API Key')} description={account ? [account.name, account.preview].filter(Boolean).join(' · ') : undefined}
      error={error}
      footer={
        <>
          <Button size="sm" className="mr-auto" disabled={testing || !nextKey.trim()} onClick={() => void testNewKey()}>
            {testing ? <Loader2 className="h-3.5 w-3.5 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : <PlugZap className="h-3.5 w-3.5" aria-hidden="true" />}
            <span>{tr('测试新密钥')}</span>
          </Button>
          <Button size="sm" disabled={saving} onClick={onClose}>{tr('取消')}</Button>
          <Button size="sm" variant="primary" disabled={saving || !nextKey.trim()} onClick={() => void saveNewKey()}>
            {tr('保存新密钥')}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3">
        <Field label={tr('新 API Key')}>
          <SecretInput
            value={nextKey} show={show} placeholder="sk-…" ariaLabel={tr('显示或隐藏')}
            onChange={(v) => { setNextKey(v); setTestRes(null) }} onToggleShow={() => setShow((v) => !v)}
          />
        </Field>
        {testRes && (
          <Callout tone={testRes.ok ? 'success' : 'danger'}>
            <span>
              {testRes.ok ? tr('连通正常 · HTTP {0} · {1}ms', testRes.httpStatus, testRes.latencyMs) : testRes.error || testRes.message || tr('连通失败')}
            </span>
          </Callout>
        )}
      </div>
    </Dialog>
  )
}

export function BindAccountProjectsDialog({ account, onClose }: { account: ManagedAccount | null; onClose: () => void }) {
  const { tr } = useLocale()
  const state = useStateSnapshot()
  const qc = useQueryClient()
  const activeProjects = useMemo(() => state.projects.filter((p) => !p.archived), [state.projects])
  const [selected, setSelected] = useState<string[]>([])
  const [initial, setInitial] = useState<string[]>([])
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!account) return
    const bound = activeProjects.filter((p) => p.managedAccountId === account.id).map((p) => p.id)
    setSelected(bound); setInitial(bound); setError(null)
  }, [account?.id])

  const saveBindings = async () => {
    if (!account) return
    setSaving(true); setError(null)
    try {
      for (const id of selected.filter((x) => !initial.includes(x))) {
        await api('/api/accounts/project-scope', { project: id, managedAccountId: account.id })
      }
      for (const id of initial.filter((x) => !selected.includes(x))) {
        await api('/api/project', { id, managedAccountId: null })
      }
      await sessionStore.refresh()
      await qc.invalidateQueries({ queryKey: ['accounts'] })
      toast({ title: tr('已更新项目绑定'), tone: 'success' })
      onClose()
    } catch (err) { setError((err as Error).message) } finally { setSaving(false) }
  }

  return (
    <Dialog
      open={Boolean(account)} onOpenChange={(o) => { if (!o) onClose() }} size="md"
      title={account ? tr('绑定项目到「{0}」', account.name) : ''}
      description={tr('选中项目的新对话将默认使用此 API / 网关账号。')}
      error={error}
      footer={
        <>
          <Button size="sm" disabled={saving} onClick={onClose}>{tr('取消')}</Button>
          <Button size="sm" variant="primary" disabled={saving} onClick={() => void saveBindings()}>
            {tr('保存绑定')}
          </Button>
        </>
      }
    >
      {activeProjects.length === 0 ? (
        <p className="m-0 text-ui text-content-secondary">{tr('请先创建一个项目。')}</p>
      ) : (
        <div className="flex flex-col gap-2">
          {activeProjects.map((p) => {
            const parent = p.parent ? state.projects.find((x) => x.id === p.parent) : undefined
            const effNodeId = p.node || parent?.node
            const effDriver = p.driver || parent?.driver
            const nodeName = state.nodes.find((n) => n.id === effNodeId)?.name
            const outsideScope = Boolean(account?.nodes?.length && effNodeId && !account.nodes.includes(effNodeId))
            return (
              <div key={p.id} className="flex items-center justify-between gap-2 rounded-control border border-border-subtle bg-card px-3 py-2">
                <Checkbox
                  checked={selected.includes(p.id)} label={formatProjectLabel(p, state.projects)}
                  description={[nodeName, effDriver].filter(Boolean).join(' · ') || undefined}
                  onCheckedChange={(checked) =>
                    setSelected((prev) => checked ? [...new Set([...prev, p.id])] : prev.filter((x) => x !== p.id))
                  }
                />
                {outsideScope && <Lozenge tone="warning">{tr('未授权')}</Lozenge>}
              </div>
            )
          })}
        </div>
      )}
    </Dialog>
  )
}
