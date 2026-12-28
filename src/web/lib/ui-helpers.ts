import { useQueryClient, type QueryKey } from '@tanstack/react-query'
import { useCallback, useRef, useState } from 'react'
import { toast } from '../components/ui/Toast.tsx'
import type { StatusTone } from '../components/ui/primitives.tsx'
import { translator } from '../i18n.ts'
import { getLanguage } from './i18n-react.ts'

const SUCCESS_STATES = new Set([
  'ok', 'done', 'completed', 'delivered', 'ack', 'online', 'connected', 'bound', 'verified',
  'enabled', 'active', 'accepted', 'sent', 'applied', 'clean', 'healthy', 'succeeded',
  'adopted', 'upgraded', 'up_to_date', 'ready', '200',
])
const INFO_STATES = new Set([
  'running', 'in_progress', 'working', 'updating', 'syncing', 'claimed', 'started',
  'session', 'resident', 'connecting', 'reconnecting', 'queued', 'enqueued', 'waiting', 'info',
])
const WARNING_STATES = new Set([
  'pending', 'waiting_idle', 'draining', 'paused', 'unconfirmed', 'missed', 'degraded',
  'stale', 'overdue', 'warn', 'warning', 'changed', 'pending_approval', 'pending_update',
  'notify', 'rotating', 'retiring', 'partial', 'behind', 'mismatch', 'quarantined',
])
const DANGER_STATES = new Set([
  'failed', 'fail', 'error', 'denied', 'rejected', 'revoked', 'expired', 'cancelled',
  'canceled', 'conflict', 'broken', 'needs_secret', 'unhealthy', 'removed', 'blocked',
  '400', '401', '403', '404', '409', '500', '502', '503', '504',
])

export function statusTone(status?: string | number | null): StatusTone {
  const key = String(status ?? '').trim().toLowerCase()
  if (!key) return 'neutral'
  if (SUCCESS_STATES.has(key)) return 'success'
  if (INFO_STATES.has(key)) return 'info'
  if (WARNING_STATES.has(key)) return 'warning'
  if (DANGER_STATES.has(key)) return 'danger'
  return 'neutral'
}

/**
 * Copies text to clipboard using the Async Clipboard API with localized toast feedback.
 * Pass `successMsg = ''` to suppress the success toast (e.g. when the caller shows inline check feedback).
 */
export async function copyText(text: string, successMsg?: string): Promise<boolean> {
  const tr = translator(getLanguage())
  try {
    await navigator.clipboard.writeText(text)
    if (successMsg !== '') toast({ title: successMsg ?? tr('已复制'), tone: 'success' })
    return true
  } catch {
    toast({ title: tr('未能复制，请选中文字后复制。'), tone: 'danger' })
    return false
  }
}

export type UseActionOptions<TResult> = {
  invalidate?: ReadonlyArray<QueryKey>
  successMessage?: string | ((result: TResult) => string | null | undefined)
  onSuccess?: (result: TResult) => void
  onError?: (error: Error) => void
  silentError?: boolean
}

/** Wraps an async mutation / api() call with consistent busy state, query invalidation, and toast reporting. */
export function useAction<TArgs extends unknown[] = [], TResult = unknown>(
  fn: (...args: TArgs) => Promise<TResult>,
  opts?: UseActionOptions<TResult>,
) {
  const qc = useQueryClient()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const latest = useRef({ fn, opts })
  latest.current = { fn, opts }

  const run = useCallback(async (...args: TArgs): Promise<TResult | undefined> => {
    setBusy(true)
    setError(null)
    try {
      const res = await latest.current.fn(...args)
      const o = latest.current.opts
      if (o?.invalidate?.length) {
        await Promise.all(o.invalidate.map((queryKey) => qc.invalidateQueries({ queryKey })))
      }
      const msg = typeof o?.successMessage === 'function' ? o.successMessage(res) : o?.successMessage
      if (msg) toast({ title: msg, tone: 'success' })
      o?.onSuccess?.(res)
      return res
    } catch (e) {
      const err = e instanceof Error ? e : new Error(String(e))
      setError(err.message)
      if (!latest.current.opts?.silentError) toast(err)
      latest.current.opts?.onError?.(err)
      return undefined
    } finally {
      setBusy(false)
    }
  }, [qc])

  const clearError = useCallback(() => setError(null), [])
  return { run, busy, error, clearError }
}

/** Consistent busy + inline error controller for Dialog and Sheet forms. */
export function useAsyncForm() {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const run = useCallback(async <T,>(fn: () => Promise<T>): Promise<T | undefined> => {
    setBusy(true)
    setError(null)
    try {
      return await fn()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
      return undefined
    } finally {
      setBusy(false)
    }
  }, [])

  const reset = useCallback(() => {
    setBusy(false)
    setError(null)
  }, [])

  return { busy, error, setError, reset, run }
}
