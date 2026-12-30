import { Copy, Eye, EyeOff, LogIn, RefreshCw } from 'lucide-react'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { Driver, Machine } from '../../../contracts/api.ts'
import { api } from '../../lib/api.ts'
import { useLocale } from '../../lib/i18n-react.ts'
import { sessionStore } from '../../lib/store.ts'
import { AlertDialog, Button, Dialog, INPUT_CLS, Lozenge, Tooltip, cn, toast } from '../ui/index.ts'

export { INPUT_CLS }

export const TEXTAREA_CLS =
  'w-full rounded-control border border-border-strong bg-input p-2.5 text-ui text-content ' +
  'focus-visible:outline-2 focus-visible:outline-focus'

export const CODE_BLOCK_CLS =
  'm-0 max-h-64 overflow-auto rounded-card border border-border-subtle bg-rail p-3 ' +
  'font-code text-caption text-content whitespace-pre-wrap break-words'

export const looksOpaqueId = (v?: string) =>
  Boolean(v && v.length >= 16 && /^[A-Za-z0-9_-]+$/.test(v))

export const bytes = (s: number) =>
  s < 1024 ? `${s} B` : s < 1048576 ? `${(s / 1024).toFixed(1)} KB` : `${(s / 1048576).toFixed(1)} MB`

export const loginStateText = (d: Driver, tr: (k: any) => string) =>
  d.login === false ? tr('尚未登录') : d.login === true ? tr('已登录') : tr('由原生工具管理')

export const Field = ({
  label,
  hint,
  className,
  children,
}: {
  label: ReactNode
  hint?: ReactNode
  className?: string
  children: ReactNode
}) => (
  <label className={cn('flex flex-col gap-1 text-ui', className)}>
    <span className="text-caption font-medium text-content-secondary">{label}</span>
    {children}
    {hint && <span className="text-caption text-content-tertiary">{hint}</span>}
  </label>
)

const CALLOUT_TONE = {
  info: 'border-status-info-stroke bg-status-info-bg text-status-info-fg',
  warning: 'border-status-warning-stroke bg-status-warning-bg text-status-warning-fg',
  danger: 'border-status-danger-stroke bg-status-danger-bg text-status-danger-fg',
  success: 'border-status-success-stroke bg-status-success-bg text-status-success-fg',
} as const

export const Callout = ({
  tone = 'info',
  className,
  children,
}: {
  tone?: keyof typeof CALLOUT_TONE
  className?: string
  children: ReactNode
}) => (
  <div
    className={cn(
      'flex flex-wrap items-center justify-between gap-3 rounded-card border px-3.5 py-2.5 text-ui',
      CALLOUT_TONE[tone],
      className,
    )}
  >
    {children}
  </div>
)

export function SimpleTable({
  headers,
  rows,
  empty,
  label,
  flush,
  onRowClick,
}: {
  headers: Array<{ label: ReactNode; align?: 'left' | 'right' }>
  rows: Array<{ key: string; cells: ReactNode[] }>
  empty?: string
  label: string
  flush?: boolean
  onRowClick?: (index: number) => void
}) {
  return (
    <div
      className={cn('table-wrap', !flush && 'rounded-card border border-border bg-card')}
      tabIndex={0}
      role="region"
      aria-label={label}
    >
      <table className="w-full border-collapse text-left text-ui tabular">
        <thead className="sticky top-0 z-[var(--z-sticky)] bg-rail text-caption font-semibold text-content-secondary">
          <tr className="border-b border-border-subtle">
            {headers.map((h, i) => (
              <th
                key={i}
                scope="col"
                className={cn('px-3 py-2 whitespace-nowrap', h.align === 'right' && 'text-right')}
              >
                {h.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-border-subtle">
          {rows.length === 0 ? (
            <tr>
              <td
                colSpan={headers.length}
                className="px-3 py-5 text-center text-caption text-content-secondary"
              >
                {empty || '—'}
              </td>
            </tr>
          ) : (
            rows.map((r, ri) => (
              <tr
                key={r.key}
                tabIndex={onRowClick ? 0 : undefined}
                onClick={onRowClick ? () => onRowClick(ri) : undefined}
                onKeyDown={
                  onRowClick
                    ? (e) => {
                        if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
                          e.preventDefault()
                          onRowClick(ri)
                        }
                      }
                    : undefined
                }
                className={cn(
                  'hover:bg-hover transition-[background-color] duration-[var(--duration-fast)] ease-ui',
                  onRowClick && 'cursor-pointer',
                )}
              >
                {r.cells.map((c, ci) => (
                  <td
                    key={ci}
                    className={cn(
                      'px-3 py-2 align-middle',
                      headers[ci]?.align === 'right' && 'text-right',
                    )}
                  >
                    {c}
                  </td>
                ))}
              </tr>
            ))
          )}
        </tbody>
      </table>
    </div>
  )
}

export type ConfirmSpec = {
  title: string
  desc: string
  label: string
  danger?: boolean
  run: () => Promise<void> | void
}

export function useConfirm() {
  const [spec, setSpec] = useState<ConfirmSpec | null>(null)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)

  const ask = (next: ConfirmSpec) => {
    setErr(null)
    setSpec(next)
  }

  const dialog = (
    <AlertDialog
      open={Boolean(spec)}
      onOpenChange={(o) => {
        if (!o) {
          setSpec(null)
          setErr(null)
        }
      }}
      title={spec?.title ?? ''}
      description={spec?.desc ?? ''}
      confirmLabel={spec?.label ?? ''}
      danger={spec?.danger}
      busy={busy}
      error={err}
      onConfirm={async () => {
        if (!spec) return
        setBusy(true)
        setErr(null)
        try {
          await spec.run()
          setSpec(null)
        } catch (e) {
          setErr((e as Error).message)
        } finally {
          setBusy(false)
        }
      }}
    />
  )
  return { ask, dialog }
}

export type DiffEntry = {
  path: string
  op: 'add' | 'remove' | 'replace'
  before?: unknown
  after?: unknown
}

export const DiffView = ({
  diff,
  fallback,
}: {
  diff?: DiffEntry[]
  fallback?: Record<string, unknown>
}) =>
  !diff?.length ? (
    <pre className={CODE_BLOCK_CLS}>{JSON.stringify(fallback ?? {}, null, 2)}</pre>
  ) : (
    <div className="max-h-56 overflow-auto rounded-card border border-border-subtle bg-rail p-2.5 font-code text-caption">
      {diff.map((d, i) => (
        <div
          key={i}
          className={
            d.op === 'add'
              ? 'text-status-success-fg'
              : d.op === 'remove'
                ? 'text-status-danger-fg'
                : 'text-status-info-fg'
          }
        >
          {d.op === 'replace'
            ? `~ ${d.path}: ${JSON.stringify(d.before)} → ${JSON.stringify(d.after)}`
            : `${d.op === 'add' ? '+' : '-'} ${d.path}: ${JSON.stringify(d.op === 'add' ? d.after : d.before)}`}
        </div>
      ))}
    </div>
  )

export function SignInDialog({
  target,
  onClose,
  onDone,
}: {
  target: { node: Machine; driver: Driver } | null
  onClose: () => void
  onDone?: () => void
}) {
  const { tr } = useLocale()
  const [status, setStatus] = useState('')
  const [phase, setPhase] = useState<'waiting' | 'done' | 'error'>('waiting')
  const [authUrl, setAuthUrl] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)
  const ref = useRef({ id: '', settled: false })

  useEffect(() => {
    if (!target) return
    let alive = true
    let timer = 0
    ref.current = { id: '', settled: false }
    setStatus(tr('正在打开原生登录…'))
    setPhase('waiting')
    setAuthUrl(null)

    const cancelRemote = () => {
      if (ref.current.settled || !ref.current.id) return
      const id = ref.current.id
      ref.current = { id: '', settled: true }
      void api('/api/sign-in/cancel', { id }).catch(() => {})
    }

    const poll = async (id: string) => {
      if (!alive || ref.current.settled) return
      try {
        const r = await api<{ state: string; text: string; url?: string }>(
          `/api/sign-in?id=${encodeURIComponent(id)}`,
        )
        if (!alive || ref.current.settled) return
        setStatus(r.text || tr('请在执行机上完成原生验证。'))
        if (r.state === 'completed') {
          ref.current.settled = true
          setPhase('done')
          await sessionStore.refresh()
          onDone?.()
        } else if (r.state === 'cancelled') {
          ref.current.settled = true
          setStatus(r.text || tr('已取消登录'))
          setPhase('done')
        } else if (r.state === 'waiting') {
          setAuthUrl(r.url && /^https:\/\//i.test(r.url) ? r.url : null)
          timer = window.setTimeout(() => void poll(id), 1600)
        } else {
          ref.current.settled = true
          setStatus(r.text || tr('原生登录未完成。'))
          setPhase('error')
        }
      } catch (e) {
        if (alive) {
          ref.current.settled = true
          setStatus((e as Error).message)
          setPhase('error')
        }
      }
    }

    api<{ id: string }>('/api/sign-in', { node: target.node.id, driver: target.driver.id }).then(
      (r) => {
        if (!alive) {
          void api('/api/sign-in/cancel', { id: r.id }).catch(() => {})
          return
        }
        ref.current.id = r.id
        void poll(r.id)
      },
      (e) => {
        if (alive) {
          ref.current.settled = true
          setStatus((e as Error).message)
          setPhase('error')
        }
      },
    )

    return () => {
      alive = false
      clearTimeout(timer)
      cancelRemote()
    }
  }, [target?.node.id, target?.driver.id, attempt])

  return (
    <Dialog
      open={Boolean(target)}
      onOpenChange={(o) => {
        if (!o) onClose()
      }}
      title={target ? `${tr('登录 ')}${target.driver.label}` : ''}
      description={target?.node.name}
      footer={
        <>
          {phase === 'waiting' && authUrl && (
            <a
              href={authUrl}
              target="_blank"
              rel="noopener noreferrer"
              className={cn(
                'inline-flex min-h-[var(--control-md)] items-center justify-center rounded-control',
                '[@media(pointer:coarse)]:min-h-[var(--control-touch)] [@media(pointer:coarse)]:min-w-[var(--control-touch)]',
                'border border-accent bg-accent px-3 text-ui font-medium text-on-accent no-underline hover:bg-accent-hover',
              )}
            >
              {tr('打开登录页面')}
            </a>
          )}
          {phase === 'error' && (
            <Button variant="primary" onClick={() => setAttempt((a) => a + 1)}>
              <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
              {tr('重试')}
            </Button>
          )}
          <Button variant={phase === 'done' ? 'primary' : 'secondary'} onClick={onClose}>
            {phase === 'done' ? tr('完成') : tr('取消')}
          </Button>
        </>
      }
    >
      <p className={cn('m-0 text-ui', phase === 'error' ? 'text-status-danger-fg' : 'text-content-secondary')}>
        {status}
      </p>
    </Dialog>
  )
}

export function DriverAuthControl({
  node,
  driver,
  onSignIn,
}: {
  node: Machine
  driver: Driver
  onSignIn: (n: Machine, d: Driver) => void
}) {
  const { tr } = useLocale()
  if (driver.canSignIn === false) {
    return (
      <Tooltip content={driver.note || tr('该工具需在执行机的原生客户端登录')}>
        <span className="inline-flex">
          <Lozenge tone="neutral">{driver.gateway ? tr('网关配置') : tr('客户端登录')}</Lozenge>
        </span>
      </Tooltip>
    )
  }
  return (
    <Button
      size="sm"
      disabled={!node.online}
      title={!node.online ? tr('执行机上线后可登录') : `${driver.label} · ${node.name}`}
      onClick={() => onSignIn(node, driver)}
    >
      <LogIn className="h-3.5 w-3.5" aria-hidden="true" />
      {driver.login === true ? tr('重新登录') : tr('登录')}
    </Button>
  )
}

export function SecretDialog({
  info,
  onClose,
}: {
  info: {
    title: string
    url?: string
    command?: string
    envUrl?: string
    secretLabel?: string
    secret: string
    note?: string
  } | null
  onClose: () => void
}) {
  const { tr } = useLocale()
  const [reveal, setReveal] = useState(false)

  useEffect(() => {
    if (!info) setReveal(false)
  }, [info])

  const copy = async (val: string) => {
    try {
      await navigator.clipboard.writeText(val)
      toast(tr('已复制'))
    } catch {
      toast(tr('未能复制，请选中文字后复制。'))
    }
  }

  return (
    <Dialog
      open={Boolean(info)}
      onOpenChange={(o) => {
        if (!o) onClose()
      }}
      title={info?.title ?? ''}
      footer={
        <>
          {info?.url && (
            <Button onClick={() => void copy(info.url!)}>
              <Copy className="h-3.5 w-3.5" aria-hidden="true" />
              {tr('复制')}
            </Button>
          )}
          {info && (
            <Button onClick={() => void copy(info.secret)}>
              <Copy className="h-3.5 w-3.5" aria-hidden="true" />
              {tr('复制密钥')}
            </Button>
          )}
          <Button variant="primary" onClick={onClose}>
            {tr('关闭')}
          </Button>
        </>
      }
    >
      {info && (
        <div className="flex flex-col gap-3">
          {info.command && (
            <div className="flex flex-col gap-1.5">
              <code className="block rounded-control border border-border-subtle bg-rail px-2.5 py-1.5 font-code text-caption text-content">
                {info.command}
              </code>
              {info.envUrl && (
                <code className="block rounded-control border border-border-subtle bg-rail px-2.5 py-1.5 font-code text-caption text-content">
                  {info.envUrl}
                </code>
              )}
            </div>
          )}
          {info.url && (
            <Field label={tr('回调地址')}>
              <input readOnly value={info.url} className={cn(INPUT_CLS, 'font-code text-caption')} />
            </Field>
          )}
          <Field label={info.secretLabel || tr('签名密钥')}>
            <div className="flex items-center gap-2">
              <input
                readOnly
                type={reveal ? 'text' : 'password'}
                value={info.secret}
                autoComplete="off"
                className={cn(INPUT_CLS, 'font-code text-caption')}
              />
              <Button
                size="icon"
                aria-label={tr('显示或隐藏')}
                onClick={() => setReveal((r) => !r)}
              >
                {reveal ? (
                  <EyeOff className="h-4 w-4" aria-hidden="true" />
                ) : (
                  <Eye className="h-4 w-4" aria-hidden="true" />
                )}
              </Button>
            </div>
          </Field>
          {info.note && (
            <Callout tone="info">
              <span>{info.note}</span>
            </Callout>
          )}
          <p className="m-0 text-caption text-content-secondary">
            {tr('密钥仅显示这一次。请妥善保存，部署于代理后请使用实际公网地址。')}
          </p>
        </div>
      )}
    </Dialog>
  )
}
