import { Check, CheckCircle2, Copy, RefreshCw } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { JoinAdmissionSummary, JoinInfo } from '../../../contracts/api.ts'
import { api } from '../../lib/api.ts'
import { useLocale } from '../../lib/i18n-react.ts'
import { useStateSnapshot } from '../../lib/store.ts'
import { copyText } from '../../lib/ui-helpers.ts'
import {
  Button, CodeSnippet, Collapsible, LoadingState, Lozenge, Sheet, StatusDot, cn,
} from '../ui/index.ts'
import { Callout, Field, INPUT_CLS } from './shared.tsx'

type IssuedAdmission = {
  id: string
  code: string
  expiresAt: number
  publicUrl?: string
  nodeId?: string
}

type JoinInfoReply = JoinInfo & { activeAdmissions?: JoinAdmissionSummary[] }

const fmtMmSs = (sec: number) => {
  const m = Math.floor(sec / 60)
  const s = sec % 60
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
}

const formatCodePin = (code: string) =>
  code.length === 6 ? `${code.slice(0, 3)} ${code.slice(3)}` : code

const quotePs = (v: string) => `"${v.replace(/[`"$]/g, (ch) => `\`${ch}`)}"`
const quotePosix = (v: string) => `'${v.replace(/'/g, `'\\''`)}'`

export function JoinNodeSheet({
  open,
  onOpenChange,
  onOpenJoinedNode,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  onOpenJoinedNode: (nodeId: string) => void
}) {
  const { tr } = useLocale()
  const state = useStateSnapshot()

  const [publicUrl, setPublicUrl] = useState('')
  const [admission, setAdmission] = useState<IssuedAdmission | null>(null)
  const [issuing, setIssuing] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [nowMs, setNowMs] = useState(() => Date.now())
  const [copiedCode, setCopiedCode] = useState(false)
  const [nodeName, setNodeName] = useState('')
  const [initialFolder, setInitialFolder] = useState('')

  const initialNodeIdsRef = useRef<Set<string>>(new Set())
  const copyTimerRef = useRef<number | null>(null)

  const issueFreshCode = useCallback(async (customName?: string) => {
    setIssuing(true)
    setError(null)
    try {
      const created = await api<{
        id: string
        code: string
        expiresAt: number
        publicUrl?: string
      }>('/api/admissions', {
        kind: 'node',
        device: 'console-join-sheet',
        ...(customName?.trim() ? { nodeName: customName.trim() } : {}),
      })
      if (created.publicUrl) setPublicUrl(created.publicUrl.replace(/\/+$/, ''))
      setAdmission({
        id: created.id,
        code: created.code,
        expiresAt: created.expiresAt,
        publicUrl: created.publicUrl,
      })
      setNowMs(Date.now())
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setIssuing(false)
    }
  }, [])

  useEffect(() => {
    if (!open) return
    initialNodeIdsRef.current = new Set(state.nodes.map((n) => n.id))
    setError(null)
    setNodeName('')
    setInitialFolder('')
    setCopiedCode(false)
    let alive = true
    setIssuing(true)
    api<JoinInfoReply>('/api/machines/join-info')
      .then(async (info) => {
        if (!alive) return
        const resolvedUrl = (info.publicUrl || location.origin).replace(/\/+$/, '')
        setPublicUrl(resolvedUrl)
        const now = Date.now()
        const reusable = (info.pendingAdmissions ?? []).find(
          (a) => a.kind === 'node' && a.code && a.expiresAt && a.expiresAt > now + 60_000,
        )
        if (reusable?.code && reusable.expiresAt) {
          setAdmission({
            id: reusable.id,
            code: reusable.code,
            expiresAt: reusable.expiresAt,
            publicUrl: resolvedUrl,
            nodeId: reusable.nodeId,
          })
          setNowMs(now)
          setIssuing(false)
          return
        }
        await issueFreshCode()
      })
      .catch((err) => {
        if (!alive) return
        setPublicUrl(location.origin.replace(/\/+$/, ''))
        setError((err as Error).message)
        setIssuing(false)
      })
    return () => {
      alive = false
    }
  }, [open])

  useEffect(() => {
    if (!open || !admission) return
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [open, admission?.id, admission?.expiresAt])

  useEffect(
    () => () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current)
    },
    [],
  )

  const joinedNode = useMemo(() => {
    if (!open) return undefined
    if (admission?.nodeId) {
      const byId = state.nodes.find((n) => n.id === admission.nodeId && n.online)
      if (byId) return byId
    }
    return state.nodes.find((n) => n.online && !initialNodeIdsRef.current.has(n.id))
  }, [open, state.nodes, admission?.nodeId])

  const remainingSec = admission ? Math.max(0, Math.ceil((admission.expiresAt - nowMs) / 1000)) : 0
  const expired = Boolean(admission && remainingSec === 0)
  const hostUrl = (publicUrl || admission?.publicUrl || location.origin).replace(/\/+$/, '')

  const defaultOsTab = useMemo(() => {
    const ua = typeof navigator !== 'undefined' ? navigator.userAgent.toLowerCase() : ''
    return ua.includes('win') ? 'windows' : 'unix'
  }, [])

  const snippetTabs = useMemo(() => {
    const code = admission?.code || '<6-digit-code>'
    const cleanName = nodeName.trim()
    const cleanFolder = initialFolder.trim()
    const psParts = [`tycho node join ${quotePs(hostUrl)} --code ${code}`]
    if (cleanName) psParts.push(`--name ${quotePs(cleanName)}`)
    if (cleanFolder) psParts.push(`--folder ${quotePs(cleanFolder)}`)
    const unixParts = [`tycho node join ${quotePosix(hostUrl)} --code ${code}`]
    if (cleanName) unixParts.push(`--name ${quotePosix(cleanName)}`)
    if (cleanFolder) unixParts.push(`--folder ${quotePosix(cleanFolder)}`)
    return [
      { id: 'windows', label: 'Windows PowerShell', language: 'powershell', code: psParts.join(' ') },
      { id: 'unix', label: 'macOS / Linux', language: 'bash', code: unixParts.join(' ') },
    ]
  }, [hostUrl, admission?.code, nodeName, initialFolder])

  const copyPin = async () => {
    if (!admission?.code) return
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current)
    if (await copyText(admission.code, tr('已复制'))) {
      setCopiedCode(true)
      copyTimerRef.current = window.setTimeout(() => setCopiedCode(false), 1800)
    }
  }

  return (
    <Sheet
      open={open}
      onOpenChange={onOpenChange}
      title={tr('接入新机器')}
      description={tr('在目标机器终端执行以下单行命令，自动完成 6 位准入码配对并写入节点配置。')}
      error={error}
      widthClass="sm:w-[min(580px,94vw)]"
      footer={
        <Button variant={joinedNode ? 'primary' : 'secondary'} size="sm" onClick={() => onOpenChange(false)}>
          {tr('关闭')}
        </Button>
      }
    >
      <div className="flex flex-col gap-4">
        {joinedNode && (
          <Callout tone="success">
            <span className="inline-flex items-center gap-2 font-medium">
              <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden="true" />
              <span>{tr('新机器「{0}」已成功接入！', joinedNode.name)}</span>
            </span>
            <Button size="sm" variant="primary" onClick={() => onOpenJoinedNode(joinedNode.id)}>
              {tr('查看节点详情')}
            </Button>
          </Callout>
        )}

        {issuing && !admission ? (
          <LoadingState />
        ) : admission ? (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-card border border-border bg-subtle/40 px-4 py-3.5">
            <div className="flex flex-col gap-1">
              <span className="text-caption font-medium text-content-secondary">{tr('6 位准入码')}</span>
              <div className="flex items-center gap-2">
                <code
                  translate="no"
                  className="font-code text-dialog font-semibold tracking-[var(--tracking-pin)] text-content tabular"
                >
                  {formatCodePin(admission.code)}
                </code>
                <Button
                  size="icon"
                  variant="ghost"
                  aria-label={tr('复制验证码')}
                  onClick={() => void copyPin()}
                >
                  {copiedCode ? (
                    <Check className="h-4 w-4 text-status-success-fg" aria-hidden="true" />
                  ) : (
                    <Copy className="h-4 w-4" aria-hidden="true" />
                  )}
                </Button>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Lozenge tone={expired ? 'danger' : remainingSec <= 30 ? 'warning' : 'info'}>
                <span className="tabular">
                  {expired ? tr('已过期') : tr('剩余 {0}', fmtMmSs(remainingSec))}
                </span>
              </Lozenge>
              <Button size="sm" disabled={issuing} onClick={() => void issueFreshCode(nodeName)}>
                <RefreshCw className={cn('h-3.5 w-3.5', issuing && 'animate-spin motion-reduce:animate-none')} aria-hidden="true" />
                <span>{tr('重新生成')}</span>
              </Button>
            </div>
          </div>
        ) : null}

        {expired && (
          <Callout tone="warning">
            <span className="min-w-0 flex-1 text-caption">
              {tr('当前准入码已过期，请点击「重新生成」获取新的接入命令。')}
            </span>
            <Button size="sm" variant="primary" disabled={issuing} onClick={() => void issueFreshCode(nodeName)}>
              {tr('重新生成')}
            </Button>
          </Callout>
        )}

        <div className="flex flex-col gap-2">
          <CodeSnippet tabs={snippetTabs} defaultTabId={defaultOsTab} />
          <p className="m-0 text-caption text-content-secondary">
            {tr('配对完成后，执行 tycho node ~/.tycho/node.json 启动节点，或使用 tycho service install --role node 注册为后台服务。')}
          </p>
        </div>

        <Collapsible variant="inline" title={tr('自定义节点名称或初始目录（可选）')}>
          <div className="grid grid-cols-1 gap-3 pt-1 sm:grid-cols-2">
            <Field label={tr('节点名称（可选）')}>
              <input
                value={nodeName}
                spellCheck={false}
                onChange={(e) => setNodeName(e.target.value)}
                placeholder="my-workstation"
                className={INPUT_CLS}
              />
            </Field>
            <Field label={tr('初始工作目录（可选）')}>
              <input
                value={initialFolder}
                spellCheck={false}
                onChange={(e) => setInitialFolder(e.target.value)}
                placeholder={defaultOsTab === 'windows' ? 'D:\\code' : '/home/user/code'}
                className={cn(INPUT_CLS, 'font-code text-caption')}
              />
            </Field>
          </div>
        </Collapsible>

        {!joinedNode && admission && !expired && (
          <div className="flex items-center gap-2 pt-1">
            <StatusDot tone="info" label={tr('等待新机器执行命令并接入…')} />
          </div>
        )}
      </div>
    </Sheet>
  )
}
