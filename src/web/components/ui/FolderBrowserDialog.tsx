import {
  ArrowUp, ChevronRight, Folder, FolderCheck, FolderPlus, HardDrive, Home, Loader2, Pencil, Search, X,
} from 'lucide-react'
import { Fragment, useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import type {
  BrowseDirAnchor, BrowseDirsResult, BrowseMkdirResult, FolderOpResult, Machine,
} from '../../../contracts/api.ts'
import { api, isImeEvent } from '../../lib/api.ts'
import { useLocale } from '../../lib/i18n-react.ts'
import { sessionStore } from '../../lib/store.ts'
import { Dialog } from './overlays.tsx'
import { Button, INPUT_CLS, LoadingState, Lozenge, Switch, cn } from './primitives.tsx'
import { toast } from './Toast.tsx'

export type FolderBrowserDialogProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  node: Machine
  initialPath?: string
  mode: 'select-and-register' | 'register-only'
  onSelectFolder: (path: string) => void | Promise<void>
}

function normCompare(p: string, isWin: boolean): string {
  if (!p) return ''
  if (isWin) {
    const slash = p.replaceAll('/', '\\')
    const cleaned = /^[a-zA-Z]:\\+$/.test(slash) ? `${slash.slice(0, 2)}\\` : slash.replace(/\\+$/, '')
    return cleaned.toLowerCase()
  }
  return p === '/' ? '/' : p.replace(/\/+$/, '')
}

function splitBreadcrumbs(fullPath: string): Array<{ label: string; path: string }> {
  if (!fullPath) return []
  const isWin = fullPath.includes('\\') || /^[a-zA-Z]:/.test(fullPath)
  const sep = isWin ? '\\' : '/'
  const parts = fullPath.split(/[\\/]+/).filter(Boolean)
  if (!parts.length) return [{ label: sep, path: sep }]
  const crumbs: Array<{ label: string; path: string }> = isWin ? [] : [{ label: '/', path: '/' }]
  let acc = isWin ? '' : '/'
  parts.forEach((part, i) => {
    if (isWin && i === 0 && /^[a-zA-Z]:$/.test(part)) acc = `${part}\\`
    else acc = acc === '' ? part : acc.endsWith(sep) ? `${acc}${part}` : `${acc}${sep}${part}`
    crumbs.push({ label: part, path: acc })
  })
  return crumbs
}

function compactPath(fullPath: string, maxLen = 44): string {
  if (fullPath.length <= maxLen) return fullPath
  const sep = fullPath.includes('\\') ? '\\' : '/'
  const parts = fullPath.split(/[\\/]+/).filter(Boolean)
  if (parts.length <= 2) return fullPath
  const head = fullPath.startsWith('/') ? `/${parts[0]}` : parts[0]!
  const tail = parts.slice(-2).join(sep)
  return `${head}${sep}…${sep}${tail}`
}

function AnchorIcon({ kind }: { kind: BrowseDirAnchor['kind'] }) {
  if (kind === 'home') return <Home className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
  if (kind === 'registered') return <FolderCheck className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
  return <HardDrive className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
}

export function FolderBrowserDialog({
  open, onOpenChange, node, initialPath, mode, onSelectFolder,
}: FolderBrowserDialogProps) {
  const { tr } = useLocale()
  const [data, setData] = useState<BrowseDirsResult | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [showHidden, setShowHidden] = useState(false)
  const [filter, setFilter] = useState('')
  const [selectedPath, setSelectedPath] = useState<string | null>(null)
  const [editingPath, setEditingPath] = useState(false)
  const [pathDraft, setPathDraft] = useState('')
  const [creatingDir, setCreatingDir] = useState(false)
  const [newDirName, setNewDirName] = useState('')
  const [mkdirBusy, setMkdirBusy] = useState(false)
  const [mkdirErr, setMkdirErr] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)

  const reqSeqRef = useRef(0)
  const abortRef = useRef<AbortController | null>(null)
  const pathInputRef = useRef<HTMLInputElement | null>(null)
  const mkdirInputRef = useRef<HTMLInputElement | null>(null)
  const isWin = (data?.platform || node.platform || '').toLowerCase().startsWith('win')

  const loadDir = async (targetPath: string | undefined, hiddenFlag: boolean, fallbackOnFail = false) => {
    abortRef.current?.abort()
    const ctrl = new AbortController()
    abortRef.current = ctrl
    const seq = ++reqSeqRef.current
    setLoading(true)
    setError(null)
    try {
      const params = new URLSearchParams({ node: node.id })
      if (targetPath) params.set('path', targetPath)
      if (hiddenFlag) params.set('showHidden', '1')
      const res = await api<BrowseDirsResult>(`/api/machines/browse?${params}`, undefined, { signal: ctrl.signal })
      if (reqSeqRef.current !== seq) return
      setData(res)
      setSelectedPath(null)
      setFilter('')
      setEditingPath(false)
      setPathDraft(res.path)
    } catch (err) {
      if (ctrl.signal.aborted || reqSeqRef.current !== seq) return
      if (fallbackOnFail && targetPath) {
        await loadDir(undefined, hiddenFlag, false)
        return
      }
      setError((err as Error).message)
    } finally {
      if (reqSeqRef.current === seq) setLoading(false)
    }
  }

  useEffect(() => {
    if (!open) { abortRef.current?.abort(); return }
    setData(null); setError(null); setShowHidden(false); setFilter(''); setSelectedPath(null)
    setEditingPath(false); setCreatingDir(false); setNewDirName(''); setMkdirErr(null)
    void loadDir(initialPath?.trim() || undefined, false, Boolean(initialPath?.trim()))
    return () => { abortRef.current?.abort() }
  }, [open, node.id, initialPath])

  useEffect(() => { if (editingPath) pathInputRef.current?.focus() }, [editingPath])
  useEffect(() => { if (creatingDir) mkdirInputRef.current?.focus() }, [creatingDir])

  const registeredFolders = useMemo(() => {
    const map = new Map<string, string>()
    for (const f of node.folders) map.set(normCompare(f, isWin), f)
    return map
  }, [node.folders, isWin])

  const filteredDirs = useMemo(() => {
    const dirs = data?.dirs ?? []
    const q = filter.trim().toLowerCase()
    return q ? dirs.filter((d) => d.name.toLowerCase().includes(q)) : dirs
  }, [data?.dirs, filter])

  const selectedEntry = useMemo(
    () => (selectedPath ? data?.dirs.find((d) => d.path === selectedPath) ?? null : null),
    [data?.dirs, selectedPath],
  )

  const targetPath = selectedEntry?.path ?? data?.path ?? ''
  const matchedRegistered = targetPath ? registeredFolders.get(normCompare(targetPath, isWin)) : undefined
  const targetRegistered = Boolean(matchedRegistered || (selectedEntry ? selectedEntry.registered : data?.registered))
  const breadcrumbs = useMemo(() => splitBreadcrumbs(data?.path || ''), [data?.path])

  const handleToggleHidden = (next: boolean) => {
    setShowHidden(next)
    if (data?.path) void loadDir(data.path, next)
  }

  const handleJumpPath = (e: FormEvent) => {
    e.preventDefault()
    const clean = pathDraft.trim()
    if (clean) void loadDir(clean, showHidden)
  }

  const handleCreateDir = async (e: FormEvent) => {
    e.preventDefault()
    if (!data?.path) return
    const clean = newDirName.trim()
    if (!clean) { setMkdirErr(tr('名称不能为空')); return }
    setMkdirBusy(true)
    setMkdirErr(null)
    try {
      const created = await api<BrowseMkdirResult>('/api/machines/browse/mkdir', {
        node: node.id, parent: data.path, name: clean,
      })
      setCreatingDir(false)
      setNewDirName('')
      toast({ title: tr('已创建文件夹「{0}」', created.name), tone: 'success' })
      await loadDir(created.path, showHidden)
    } catch (err) {
      setMkdirErr((err as Error).message)
    } finally {
      setMkdirBusy(false)
    }
  }

  const handleConfirm = async () => {
    if (!targetPath || submitting || (targetRegistered && mode === 'register-only')) return
    setSubmitting(true)
    setError(null)
    try {
      if (targetRegistered) {
        await onSelectFolder(matchedRegistered ?? targetPath)
      } else {
        const res = await api<FolderOpResult>('/api/machines/folders', {
          node: node.id, action: 'add', path: targetPath,
        })
        const registeredPath = res.path || targetPath
        await sessionStore.refresh()
        await onSelectFolder(registeredPath)
        const folderLabel = registeredPath.split(/[\\/]+/).filter(Boolean).pop() || registeredPath
        toast({ title: tr('已登记工作目录「{0}」', folderLabel), tone: 'success' })
      }
      onOpenChange(false)
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setSubmitting(false)
    }
  }

  const primaryDisabled = loading || submitting || !targetPath || (targetRegistered && mode === 'register-only')
  const primaryLabel = !targetRegistered
    ? tr('选择并登记此目录')
    : mode === 'register-only'
      ? tr('已登记')
      : tr('选择此目录')

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      size="lg"
      title={mode === 'register-only' ? tr('浏览并登记工作目录') : tr('选择工作目录')}
      description={tr('浏览「{0}」上的目录，选择或登记为工作目录', node.name)}
      error={error}
      footer={
        <>
          <div className="flex min-w-0 flex-1 items-center gap-2">
            {targetPath && (
              <code
                translate="no"
                title={targetPath}
                className="min-w-0 truncate rounded-lozenge border border-border-subtle bg-subtle px-2 py-1 font-code text-caption text-content"
              >
                {compactPath(targetPath)}
              </code>
            )}
            {targetPath && targetRegistered && <Lozenge tone="success">{tr('已登记')}</Lozenge>}
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <Button disabled={submitting} onClick={() => onOpenChange(false)}>{tr('取消')}</Button>
            <Button variant="primary" disabled={primaryDisabled} onClick={() => void handleConfirm()}>
              {submitting && <Loader2 className="h-3.5 w-3.5 animate-spin motion-reduce:animate-none" aria-hidden="true" />}
              <span>{primaryLabel}</span>
            </Button>
          </div>
        </>
      }
    >
      <div className="flex flex-col gap-3">
        {data && data.anchors.length > 0 && (
          <div role="group" aria-label={tr('已登记目录')} className="flex flex-wrap items-center gap-1.5">
            {data.anchors.map((anchor) => {
              const active = normCompare(data.path, isWin) === normCompare(anchor.path, isWin)
              const chipLabel = anchor.kind === 'home' ? tr('主目录 ~') : anchor.label
              return (
                <button
                  key={`${anchor.kind}:${anchor.path}`}
                  type="button"
                  title={anchor.path}
                  aria-pressed={active}
                  disabled={loading}
                  onClick={() => void loadDir(anchor.path, showHidden)}
                  className={cn(
                    'inline-flex min-h-[var(--control-sm)] [@media(pointer:coarse)]:min-h-[var(--control-touch)] max-w-[200px] items-center gap-1.5 rounded-control border px-2.5 py-1 text-caption font-medium cursor-pointer transition-[background-color,border-color,color] duration-[var(--duration-fast)] ease-ui',
                    active
                      ? 'border-accent-stroke bg-selected text-accent font-semibold'
                      : 'border-border bg-card text-content-secondary hover:bg-hover hover:text-content',
                  )}
                >
                  <AnchorIcon kind={anchor.kind} />
                  <span className={cn('truncate', anchor.kind !== 'home' && 'font-code')}>{chipLabel}</span>
                </button>
              )
            })}
          </div>
        )}

        <div className="flex items-center gap-1.5 rounded-card border border-border bg-rail/60 px-2 py-1.5">
          <Button
            size="icon" variant="ghost" aria-label={tr('上级目录')}
            disabled={!data?.parent || loading}
            onClick={() => data?.parent && void loadDir(data.parent, showHidden)}
          >
            <ArrowUp className="h-3.5 w-3.5" aria-hidden="true" />
          </Button>
          {editingPath ? (
            <form onSubmit={handleJumpPath} className="flex min-w-0 flex-1 items-center gap-1.5">
              <input
                ref={pathInputRef} value={pathDraft} spellCheck={false} autoComplete="off"
                aria-label={tr('当前路径')} placeholder={tr('输入绝对路径后按回车跳转')}
                onChange={(e) => setPathDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Escape' && !isImeEvent(e)) {
                    e.preventDefault(); e.stopPropagation(); setEditingPath(false); setPathDraft(data?.path || '')
                  }
                }}
                className={cn(INPUT_CLS, 'min-w-0 flex-1 font-code text-caption')}
              />
              <Button type="submit" size="sm" variant="primary" disabled={loading || !pathDraft.trim()}>{tr('跳转')}</Button>
              <Button size="icon" variant="ghost" aria-label={tr('取消')} onClick={() => { setEditingPath(false); setPathDraft(data?.path || '') }}>
                <X className="h-3.5 w-3.5" aria-hidden="true" />
              </Button>
            </form>
          ) : (
            <>
              <nav aria-label={tr('当前路径')} className="flex min-w-0 flex-1 flex-nowrap overflow-x-auto sm:flex-wrap items-center gap-0.5 font-code text-caption">
                {breadcrumbs.map((crumb, idx) => {
                  const isLast = idx === breadcrumbs.length - 1
                  return (
                    <Fragment key={`${crumb.path}-${idx}`}>
                      {idx > 0 && <ChevronRight className="h-3 w-3 shrink-0 text-content-tertiary" aria-hidden="true" />}
                      <button
                        type="button" disabled={isLast || loading}
                        onClick={() => void loadDir(crumb.path, showHidden)}
                        className={cn(
                          'inline-flex shrink-0 items-center justify-center min-h-[24px] [@media(pointer:coarse)]:min-h-[var(--control-touch)] [@media(pointer:coarse)]:min-w-[var(--control-touch)] rounded-chip px-1.5 py-0.5 text-left whitespace-nowrap sm:whitespace-normal sm:break-all transition-[background-color,color] duration-[var(--duration-fast)] ease-ui',
                          isLast ? 'font-medium text-content cursor-default' : 'text-content-secondary hover:bg-hover hover:text-content cursor-pointer',
                        )}
                      >
                        {crumb.label}
                      </button>
                    </Fragment>
                  )
                })}
              </nav>
              <Button
                size="icon" variant="ghost" aria-label={tr('手动输入路径')} title={tr('手动输入路径')}
                disabled={loading} onClick={() => { setPathDraft(data?.path || ''); setEditingPath(true) }}
              >
                <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
              </Button>
            </>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="relative flex min-w-[160px] flex-1 items-center">
            <Search className="pointer-events-none absolute left-2.5 h-3.5 w-3.5 text-content-tertiary" aria-hidden="true" />
            <input
              type="search" value={filter} aria-label={tr('筛选当前目录…')} placeholder={tr('筛选当前目录…')}
              onChange={(e) => setFilter(e.target.value)}
              className={cn(INPUT_CLS, 'w-full pl-8 pr-7')}
            />
            {filter && (
              <button
                type="button" aria-label={tr('清空')} onClick={() => setFilter('')}
                className="absolute right-1.5 inline-flex min-h-[24px] min-w-[24px] [@media(pointer:coarse)]:min-h-[var(--control-touch)] [@media(pointer:coarse)]:min-w-[var(--control-touch)] items-center justify-center rounded-chip text-content-tertiary hover:bg-hover hover:text-content cursor-pointer"
              >
                <X className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            )}
          </div>
          <Switch checked={showHidden} onCheckedChange={handleToggleHidden} label={tr('显示隐藏目录')} disabled={loading} />
          <Button
            size="sm" active={creatingDir} disabled={!data?.path || loading}
            onClick={() => { setMkdirErr(null); setNewDirName(''); setCreatingDir((v) => !v) }}
          >
            <FolderPlus className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{tr('新建文件夹')}</span>
          </Button>
        </div>

        {creatingDir && (
          <form onSubmit={(e) => void handleCreateDir(e)} className="flex flex-col gap-1.5 rounded-card border border-border bg-rail/50 p-2.5">
            <div className="flex flex-wrap items-center gap-2">
              <input
                ref={mkdirInputRef} value={newDirName} spellCheck={false} autoComplete="off" disabled={mkdirBusy}
                aria-label={tr('新建文件夹')} placeholder={tr('输入新文件夹名称')}
                onChange={(e) => { setNewDirName(e.target.value); if (mkdirErr) setMkdirErr(null) }}
                onKeyDown={(e) => {
                  if (e.key === 'Escape' && !isImeEvent(e)) {
                    e.preventDefault(); e.stopPropagation(); setCreatingDir(false); setMkdirErr(null)
                  }
                }}
                className={cn(INPUT_CLS, 'min-w-[160px] flex-1')}
              />
              <Button type="submit" size="sm" variant="primary" disabled={mkdirBusy || !newDirName.trim()}>
                {mkdirBusy && <Loader2 className="h-3.5 w-3.5 animate-spin motion-reduce:animate-none" aria-hidden="true" />}
                <span>{tr('创建')}</span>
              </Button>
              <Button size="sm" disabled={mkdirBusy} onClick={() => { setCreatingDir(false); setMkdirErr(null) }}>
                {tr('取消')}
              </Button>
            </div>
            {mkdirErr && <p role="alert" className="m-0 text-caption text-status-danger-fg">{mkdirErr}</p>}
          </form>
        )}

        <div className="max-h-[320px] min-h-[180px] overflow-y-auto overscroll-contain rounded-card border border-border bg-card">
          {loading ? (
            <LoadingState />
          ) : !data ? (
            <div className="flex flex-col items-center justify-center gap-2 px-4 py-12 text-caption text-content-secondary">
              <span>{error ? tr('无法读取此目录') : tr('此目录下没有子目录')}</span>
              {error && <Button size="sm" onClick={() => void loadDir(initialPath?.trim() || undefined, showHidden)}>{tr('重试')}</Button>}
            </div>
          ) : filteredDirs.length === 0 ? (
            <div className="flex items-center justify-center px-4 py-12 text-caption text-content-secondary">
              {data.dirs.length === 0 ? tr('此目录下没有子目录') : tr('没有匹配的子目录')}
            </div>
          ) : (
            <ul aria-label={tr('子目录列表')} className="m-0 list-none divide-y divide-border-subtle p-1">
              {filteredDirs.map((entry) => {
                const isSelected = selectedPath === entry.path
                const isReg = entry.registered || registeredFolders.has(normCompare(entry.path, isWin))
                return (
                  <li key={entry.path} className="flex items-center gap-1">
                    <button
                      type="button" aria-pressed={isSelected}
                      onClick={() => setSelectedPath((cur) => (cur === entry.path ? null : entry.path))}
                      onDoubleClick={() => void loadDir(entry.path, showHidden)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && !isImeEvent(e)) { e.preventDefault(); void loadDir(entry.path, showHidden) }
                      }}
                      className={cn(
                        'flex min-h-[var(--control-md)] [@media(pointer:coarse)]:min-h-[var(--control-touch)] min-w-0 flex-1 items-center gap-2 rounded-control px-2.5 py-1.5 text-left text-ui cursor-pointer transition-[background-color,color] duration-[var(--duration-fast)] ease-ui',
                        isSelected ? 'bg-selected text-accent font-medium' : 'text-content hover:bg-hover',
                      )}
                    >
                      <Folder className={cn('h-4 w-4 shrink-0', isSelected || isReg ? 'text-accent' : 'text-content-secondary')} aria-hidden="true" />
                      <span className={cn('min-w-0 flex-1 truncate', entry.hidden && !isSelected && 'text-content-secondary')}>
                        {entry.name}
                      </span>
                      {isReg && <Lozenge tone="success">{tr('已登记')}</Lozenge>}
                    </button>
                    <Button
                      size="icon" variant="ghost" aria-label={tr('进入目录 {0}', entry.name)} title={tr('进入目录 {0}', entry.name)}
                      onClick={() => void loadDir(entry.path, showHidden)}
                    >
                      <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
                    </Button>
                  </li>
                )
              })}
            </ul>
          )}
          {data?.truncated && (
            <div className="border-t border-border-subtle bg-rail/60 px-3 py-2 text-caption text-content-secondary">
              {tr('目录项过多，仅显示前 500 个子目录，可手动输入路径进入')}
            </div>
          )}
        </div>
      </div>
    </Dialog>
  )
}
