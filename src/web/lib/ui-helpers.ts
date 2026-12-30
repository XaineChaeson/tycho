import { useCallback, useState } from 'react'
import type { Project } from '../../contracts/api.ts'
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

export type ProjectLabelInput = Pick<Project, 'id' | 'name' | 'parent'>

/** Formats a project as `Parent · Lead` for child Leads and `project.name` for top-level projects. */
export function formatProjectLabel(
  project: ProjectLabelInput,
  allProjects: ReadonlyArray<ProjectLabelInput>,
): string {
  if (!project.parent) return project.name
  const parent = allProjects.find((p) => p.id === project.parent)
  return parent ? `${parent.name} · ${project.name}` : project.name
}

/** Looks up a project by ID and formats it as `Parent · Lead` (or returns fallback when missing). */
export function formatProjectNameById(
  id: string | undefined | null,
  allProjects: ReadonlyArray<ProjectLabelInput>,
  fallback?: string,
): string {
  if (!id) return fallback ?? '—'
  const project = allProjects.find((p) => p.id === id)
  if (!project) return fallback ?? translator(getLanguage())('已归档项目')
  return formatProjectLabel(project, allProjects)
}
