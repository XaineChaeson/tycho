import { useQuery } from '@tanstack/react-query'
import {
  ArrowUp, BookPlus, Check, Code2, Copy, Download, ExternalLink, File, FileAudio,
  FileCode2, FileSpreadsheet, FileText, FileVideo, Folder, Globe, Image as ImageIcon,
  Maximize2, MessageCircleQuestion, Quote, RefreshCw, Search, X, ZoomIn, ZoomOut,
} from 'lucide-react'
import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { Project, SideQuestionQuote } from '../../../contracts/api.ts'
import { api } from '../../lib/api.ts'
import { useLocale } from '../../lib/i18n-react.ts'
import { copyText } from '../../lib/ui-helpers.ts'
import {
  Button, EmptyState, ErrorState, INPUT_CLS, LoadingState, Lozenge,
  SegmentedControl, Tooltip, cn,
} from '../ui/index.ts'
import { wt } from '../wiki/wiki-helpers.ts'
import { MarkdownContent } from './MarkdownContent.tsx'
import { SaveToWikiDialog } from './SaveToWikiDialog.tsx'
import {
  buildPreviewSubresourceUrl, formatFileSize, parseCsvTable, parseFileHref,
  resolveSiblingPath, type RemoteDirResponse, type RemoteFileApiResponse,
  type RemoteFileResponse, type RemoteFileTarget, type RemotePreviewKind,
} from './remote-file-helpers.ts'
import { pathBasename } from './timeline-model.ts'

const CodeViewer = lazy(() => import('../ui/CodeViewer.tsx'))

export type RemoteFilePreviewProps = {
  target: RemoteFileTarget | null; onNavigate: (next: RemoteFileTarget) => void
  onClose?: () => void; onExpandModal?: () => void
  onQuote?: (quote: SideQuestionQuote) => void; onSideQuestion?: (quote: SideQuestionQuote) => void
  project?: Project; expanded?: boolean
}

type Tf = (zh: string, en: string, ...vals: Array<string | number>) => string
type SelectionPopover = { text: string; x: number; y: number }

const TOUCH_CLS = '[@media(pointer:coarse)]:min-h-[var(--control-touch)]'
const LINK_ICON_CLS =
  `inline-flex shrink-0 items-center justify-center min-h-[var(--control-md)] min-w-[var(--control-md)] ${TOUCH_CLS} ` +
  '[@media(pointer:coarse)]:min-w-[var(--control-touch)] rounded-control border border-transparent p-1.5 ' +
  'text-content-secondary no-underline hover:bg-hover hover:text-content active:bg-active ' +
  'transition-[background-color,color] duration-[var(--duration-fast)] ease-ui'
const PRIMARY_LINK_CLS =
  `inline-flex shrink-0 items-center justify-center gap-1.5 min-h-[var(--control-md)] ${TOUCH_CLS} ` +
  'rounded-control border border-accent bg-accent px-3 py-1 text-ui font-medium text-on-accent ' +
  'no-underline hover:bg-accent-hover transition-[background-color] duration-[var(--duration-fast)] ease-ui'
const DIR_ROW_CLS =
  `flex w-full min-h-[var(--control-md)] ${TOUCH_CLS} items-center justify-between gap-3 px-3 py-2 ` +
  'text-left text-ui hover:bg-hover transition-[background-color,color] duration-[var(--duration-fast)] ease-ui cursor-pointer'
const SMALL_LINK_CLS =
  `inline-flex min-h-[var(--control-sm)] ${TOUCH_CLS} items-center gap-1 rounded-control ` +
  'border border-status-info-stroke bg-card px-2 py-1 text-caption font-medium text-content no-underline hover:bg-hover'
const SEL_BAR_CLS =
  'absolute z-[var(--z-popover)] flex -translate-x-1/2 items-center gap-0.5 rounded-pill border border-border ' +
  'bg-panel p-1 shadow-popover transition-[opacity,scale] duration-[var(--duration-fast)] ease-enter ' +
  'starting:scale-95 starting:opacity-0 motion-reduce:starting:scale-100'
const CLEAR_BTN_CLS =
  `absolute right-1.5 inline-flex h-5 w-5 ${TOUCH_CLS} [@media(pointer:coarse)]:min-w-[var(--control-touch)] ` +
  'items-center justify-center rounded-chip text-content-tertiary hover:bg-hover hover:text-content cursor-pointer'

const PREVIEW_ICONS: Record<RemotePreviewKind | 'directory', typeof File> = {
  directory: Folder, markdown: FileText, pdf: FileText, html: Globe, code: FileCode2,
  csv: FileSpreadsheet, image: ImageIcon, svg: ImageIcon, audio: FileAudio, video: FileVideo, binary: File,
}

const TipIconBtn = ({
  label, onClick, className, children,
}: { label: string; onClick: () => void; className?: string; children: ReactNode }) => (
  <Tooltip content={label}>
    <Button size="icon" variant="ghost" aria-label={label} onClick={onClick} className={className}>{children}</Button>
  </Tooltip>
)

const TipIconLink = ({
  label, href, download, newTab, children,
}: { label: string; href: string; download?: string; newTab?: boolean; children: ReactNode }) => (
  <Tooltip content={label}>
    <a href={href} download={download} aria-label={label} className={LINK_ICON_CLS} {...(newTab ? { target: '_blank', rel: 'noopener noreferrer' } : {})}>
      {children}
    </a>
  </Tooltip>
)

function DirectoryListing({
  data, target, onNavigate, t,
}: { data: RemoteDirResponse; target: RemoteFileTarget; onNavigate: (next: RemoteFileTarget) => void; t: Tf }) {
  const { tr } = useLocale()
  const go = (path: string) => onNavigate({ nodeId: target.nodeId, nodeName: target.nodeName, cwd: target.cwd, path })
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain p-3">
      <div className="overflow-hidden rounded-card border border-border bg-card divide-y divide-border-subtle">
        {data.parent && (
          <button type="button" onClick={() => go(data.parent!)} className={cn(DIR_ROW_CLS, 'justify-start text-content-secondary hover:text-content')}>
            <ArrowUp className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span className="font-code text-caption">..</span>
            <span className="text-caption text-content-tertiary">{tr('上级目录')}</span>
          </button>
        )}
        {data.entries.length === 0 ? (
          <div className="px-4 py-8 text-center text-caption text-content-secondary">{tr('空目录')}</div>
        ) : data.entries.map((e) => (
          <button key={e.path} type="button" onClick={() => go(e.path)} className={cn(DIR_ROW_CLS, 'text-content')}>
            <span className="flex min-w-0 flex-1 items-center gap-2.5">
              {e.kind === 'directory'
                ? <Folder className="h-4 w-4 shrink-0 text-accent" aria-hidden="true" />
                : <File className="h-4 w-4 shrink-0 text-content-secondary" aria-hidden="true" />}
              <span className={cn('truncate', e.kind === 'directory' && 'font-medium')}>{e.name}</span>
            </span>
            {e.kind !== 'directory' && <span className="shrink-0 text-caption text-content-tertiary tabular">{formatFileSize(e.size)}</span>}
          </button>
        ))}
      </div>
      {data.truncated && (
        <p className="mt-2 mb-0 px-1 text-caption text-content-tertiary">
          {t('目录条目较多，仅展示前 {0} 项。', 'Showing first {0} entries.', data.entries.length)}
        </p>
      )}
    </div>
  )
}

function CsvTableView({ raw, filter, onFilterChange, t }: { raw: string; filter: string; onFilterChange: (v: string) => void; t: Tf }) {
  const { tr } = useLocale()
  const parsed = useMemo(() => parseCsvTable(raw, 500), [raw])
  const needle = filter.trim().toLowerCase()
  const rows = useMemo(() => (needle ? parsed.rows.filter((r) => r.some((c) => c.toLowerCase().includes(needle))) : parsed.rows), [parsed.rows, needle])
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border-subtle bg-rail/60 px-3 py-2">
        <div className="relative flex min-w-[160px] flex-1 max-w-xs items-center">
          <Search className="pointer-events-none absolute left-2.5 h-3.5 w-3.5 text-content-tertiary" aria-hidden="true" />
          <input
            type="search" value={filter} onChange={(e) => onFilterChange(e.target.value)}
            aria-label={t('筛选表格行', 'Filter table rows')} placeholder={t('筛选行内容…', 'Filter rows…')}
            className={cn(INPUT_CLS, 'w-full pl-8 pr-7 text-caption')}
          />
          {filter && (
            <button type="button" aria-label={tr('清空')} onClick={() => onFilterChange('')} className={CLEAR_BTN_CLS}>
              <X className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          )}
        </div>
        <span className="text-caption text-content-secondary tabular">
          {needle ? t('匹配 {0} / 共 {1} 行', '{0} matched / {1} rows', rows.length, parsed.totalRows)
            : parsed.truncated ? t('显示前 {0} / 共 {1} 行', 'First {0} of {1} rows', parsed.rows.length, parsed.totalRows)
              : t('共 {0} 行', '{0} rows', parsed.totalRows)}
        </span>
      </div>
      {parsed.headers.length === 0 ? (
        <div className="p-6 text-center text-caption text-content-secondary">{t('暂无表格内容', 'No tabular data')}</div>
      ) : (
        <div className="min-h-0 flex-1 overflow-auto overscroll-contain">
          <table className="w-full border-collapse text-left text-caption tabular">
            <thead className="sticky top-0 z-[var(--z-sticky)] bg-rail text-content-secondary">
              <tr className="border-b border-border">
                <th scope="col" className="w-10 border-r border-border-subtle px-2.5 py-2 text-right font-medium">#</th>
                {parsed.headers.map((h, i) => (
                  <th key={i} scope="col" className="border-r border-border-subtle px-2.5 py-2 font-semibold whitespace-nowrap last:border-r-0">
                    {h || `Col ${i + 1}`}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-border-subtle">
              {rows.length === 0 ? (
                <tr>
                  <td colSpan={parsed.headers.length + 1} className="px-4 py-8 text-center text-caption text-content-secondary">
                    {t('没有匹配的数据行', 'No matching rows')}
                  </td>
                </tr>
              ) : rows.map((row, ri) => (
                <tr key={ri} className="hover:bg-hover/60">
                  <td className="border-r border-border-subtle px-2.5 py-1.5 text-right text-content-tertiary">{ri + 1}</td>
                  {parsed.headers.map((_, ci) => (
                    <td key={ci} title={row[ci] ?? ''} className="max-w-[320px] truncate border-r border-border-subtle px-2.5 py-1.5 text-content last:border-r-0">
                      {row[ci] ?? ''}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}

function ImagePreviewCanvas({
  src, alt, zoom, onZoomChange, t,
}: { src: string; alt: string; zoom: 'fit' | number; onZoomChange: (v: 'fit' | number) => void; t: Tf }) {
  const numeric = zoom === 'fit' ? 100 : zoom
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border-subtle bg-rail/60 px-3 py-1.5">
        <div className="flex items-center gap-1">
          <Button size="sm" variant="ghost" active={zoom === 'fit'} onClick={() => onZoomChange('fit')}>{t('适应', 'Fit')}</Button>
          <Button size="sm" variant="ghost" active={zoom === 100} onClick={() => onZoomChange(100)}>100%</Button>
          <Button size="icon" variant="ghost" aria-label={t('缩小', 'Zoom out')} disabled={numeric <= 25} onClick={() => onZoomChange(Math.max(25, numeric - 25))}>
            <ZoomOut className="h-3.5 w-3.5" aria-hidden="true" />
          </Button>
          <Button size="icon" variant="ghost" aria-label={t('放大', 'Zoom in')} disabled={numeric >= 400} onClick={() => onZoomChange(Math.min(400, numeric + 25))}>
            <ZoomIn className="h-3.5 w-3.5" aria-hidden="true" />
          </Button>
        </div>
        <span className="text-caption text-content-tertiary tabular">{zoom === 'fit' ? t('适应窗口', 'Fit') : `${zoom}%`}</span>
      </div>
      <div className="flex min-h-[260px] flex-1 items-center justify-center overflow-auto overscroll-contain bg-code p-4">
        <img
          src={src} alt={alt} style={zoom === 'fit' ? undefined : { width: `${zoom}%`, maxWidth: 'none' }}
          className={cn('rounded-control border border-border-subtle bg-canvas shadow-control', zoom === 'fit' ? 'max-h-[66dvh] max-w-full object-contain' : 'h-auto')}
        />
      </div>
    </div>
  )
}

function BinaryMetadataCard({ data, t }: { data: RemoteFileResponse; t: Tf }) {
  const { tr, fmtDate } = useLocale()
  const metaRows: Array<[string, string, string]> = [
    [tr('路径'), data.realPath, 'break-all font-code'],
    [tr('大小'), formatFileSize(data.size), 'tabular'],
    [tr('类型'), data.mime || 'application/octet-stream', 'break-all font-code'],
    [t('修改时间', 'Modified'), fmtDate(data.mtimeMs), 'tabular'],
  ]
  return (
    <div className="flex flex-1 items-center justify-center overflow-y-auto p-6">
      <div className="flex w-full max-w-md flex-col gap-4 rounded-card border border-border bg-card p-5">
        <div className="flex items-start gap-3">
          <span aria-hidden="true" className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-panel border border-border-subtle bg-subtle text-content-secondary">
            <File className="h-5 w-5" />
          </span>
          <div className="min-w-0 flex-1">
            <div className="truncate text-subtitle font-semibold text-content" title={data.name}>{data.name}</div>
            <div className="mt-0.5 text-caption text-content-secondary">{t('该文件为二进制格式，可下载原件在本地打开。', 'Binary file — download the original to open locally.')}</div>
          </div>
        </div>
        <dl className="m-0 grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 rounded-control border border-border-subtle bg-rail/60 p-3 text-caption">
          {metaRows.map(([k, v, cls]) => (
            <div key={k} className="contents">
              <dt className="text-content-tertiary">{k}</dt>
              <dd className={cn('m-0 text-content', cls)}>{v}</dd>
            </div>
          ))}
        </dl>
        <div className="flex justify-end">
          <a href={data.downloadUrl} download={data.name} className={PRIMARY_LINK_CLS}>
            <Download className="h-4 w-4" aria-hidden="true" /><span>{t('下载原件', 'Download original')}</span>
          </a>
        </div>
      </div>
    </div>
  )
}

export function RemoteFilePreview({
  target, onNavigate, onClose, onExpandModal, onQuote, onSideQuestion, project, expanded = false,
}: RemoteFilePreviewProps) {
  const { tr, trLabel, lang } = useLocale()
  const t = useCallback<Tf>((zh, en, ...vals) => wt(trLabel, lang, zh, en, ...vals), [trLabel, lang])

  const [viewMode, setViewMode] = useState<'render' | 'source'>('render')
  const [loadFull, setLoadFull] = useState(false), [reloadTick, setReloadTick] = useState(0)
  const [jsonPretty, setJsonPretty] = useState(false), [csvFilter, setCsvFilter] = useState('')
  const [imgZoom, setImgZoom] = useState<'fit' | number>('fit')
  const [copiedPath, setCopiedPath] = useState(false), [saveWikiOpen, setSaveWikiOpen] = useState(false)
  const [selMenu, setSelMenu] = useState<SelectionPopover | null>(null)
  const mdWrapRef = useRef<HTMLDivElement>(null), mdHostRef = useRef<HTMLDivElement>(null)
  const pointerDownRef = useRef(false), copyTimerRef = useRef<number | null>(null)
  const targetKey = target ? `${target.nodeId}\0${target.path}` : ''
  useEffect(() => {
    setViewMode('render'); setLoadFull(false); setJsonPretty(false); setCsvFilter(''); setImgZoom('fit'); setSelMenu(null)
  }, [targetKey])
  useEffect(() => () => { if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current) }, [])

  const fileQ = useQuery({
    queryKey: ['remote-file', target?.nodeId ?? '', target?.path ?? '', target?.cwd ?? '', loadFull, reloadTick],
    queryFn: () => {
      const qs = new URLSearchParams({ node: target!.nodeId, path: target!.path })
      if (target!.cwd) qs.set('cwd', target!.cwd)
      if (loadFull) qs.set('full', '1')
      return api<RemoteFileApiResponse>(`/api/machines/file?${qs}`)
    },
    enabled: Boolean(target?.nodeId && target?.path), staleTime: 0, retry: false,
  })
  const data = fileQ.data, isFile = data?.kind === 'file', previewKind = isFile ? data.previewKind : undefined
  const isJson = previewKind === 'code' && isFile && data.ext.replace(/^\./, '').toLowerCase() === 'json'
  const canOpenTab = Boolean(isFile && (previewKind === 'html' || previewKind === 'pdf' || previewKind === 'image' || previewKind === 'svg'))
  const lineStart = target?.lineStart ?? (isFile ? data.lineStart : undefined)
  const lineEnd = target?.lineEnd ?? (isFile ? data.lineEnd : undefined)
  const lineRange = useMemo(
    () => (lineStart !== undefined && lineStart >= 1 ? { start: lineStart, ...(lineEnd ? { end: lineEnd } : {}) } : undefined),
    [lineStart, lineEnd],
  )
  const rawContent = isFile ? data.content ?? '' : ''
  const codeText = useMemo(() => {
    if (!isJson || !jsonPretty) return rawContent
    try { return JSON.stringify(JSON.parse(rawContent), null, 2) } catch { return rawContent }
  }, [rawContent, isJson, jsonPretty])

  const readMdSelection = useCallback(() => {
    if (pointerDownRef.current || (!onQuote && !onSideQuestion)) return
    const sel = window.getSelection(), host = mdHostRef.current, wrap = mdWrapRef.current
    const rawText = sel && !sel.isCollapsed && sel.rangeCount > 0 ? sel.toString().trim() : ''
    if (!rawText || !host || !wrap) { setSelMenu(null); return }
    const range = sel!.getRangeAt(0)
    const rect = host.contains(range.startContainer) && host.contains(range.endContainer) ? range.getBoundingClientRect() : null
    if (!rect || (rect.width === 0 && rect.height === 0)) { setSelMenu(null); return }
    const wr = wrap.getBoundingClientRect()
    const x = Math.min(Math.max(rect.left + rect.width / 2 - wr.left, 84), Math.max(84, wr.width - 84))
    const above = rect.top - wr.top - 42
    setSelMenu({ text: rawText.slice(0, 12_000), x, y: above >= 8 ? above : Math.min(wr.height - 44, rect.bottom - wr.top + 8) })
  }, [onQuote, onSideQuestion])

  useEffect(() => {
    if (previewKind !== 'markdown' || viewMode !== 'render' || (!onQuote && !onSideQuestion)) { setSelMenu(null); return }
    const evs: Array<[string, EventListener]> = [
      ['pointerdown', () => { pointerDownRef.current = true }],
      ['pointerup', () => { pointerDownRef.current = false; requestAnimationFrame(readMdSelection) }],
      ['selectionchange', () => { if (!pointerDownRef.current) readMdSelection() }],
      ['keyup', (e) => { if ((e as KeyboardEvent).key === 'Escape') setSelMenu(null); else requestAnimationFrame(readMdSelection) }],
    ]
    for (const [k, fn] of evs) document.addEventListener(k, fn)
    return () => { for (const [k, fn] of evs) document.removeEventListener(k, fn) }
  }, [previewKind, viewMode, onQuote, onSideQuestion, readMdSelection])

  if (!target) {
    return (
      <div className="flex h-full min-h-[260px] flex-1 items-center justify-center p-6">
        <EmptyState
          icon={<FileText className="h-5 w-5" aria-hidden="true" />}
          title={t('选择文件以预览', 'Select a file to preview')}
          description={t('点击对话中的文件链接，或在「文件」标签中选取要查看的远程文档。', 'Click a file link in chat or pick a remote file from Files.')}
        />
      </div>
    )
  }

  const displayName = data?.name || target.label || pathBasename(target.path)
  const displayPath = data?.realPath || target.path
  const HeaderIcon = PREVIEW_ICONS[data?.kind === 'directory' ? 'directory' : (previewKind ?? 'binary')]
  const handleCopyPath = async () => {
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current)
    if (await copyText(displayPath, '')) {
      setCopiedPath(true); copyTimerRef.current = window.setTimeout(() => setCopiedPath(false), 1500)
    }
  }
  const pickMdSelection = (action: 'quote' | 'sideq') => {
    if (!selMenu) return
    const quote: SideQuestionQuote = { text: selMenu.text }
    setSelMenu(null); window.getSelection()?.removeAllRanges()
    if (action === 'quote') onQuote?.(quote); else onSideQuestion?.(quote)
  }
  const modeOptions =
    previewKind === 'html' ? [{ value: 'render' as const, label: t('网页渲染', 'Rendered') }, { value: 'source' as const, label: tr('源码') }]
      : previewKind === 'csv' ? [{ value: 'render' as const, label: t('表格', 'Table') }, { value: 'source' as const, label: tr('源码') }]
        : previewKind === 'markdown' || previewKind === 'svg' ? [{ value: 'render' as const, label: tr('渲染') }, { value: 'source' as const, label: tr('源码') }]
          : null
  const renderSource = (textVal: string, extraActions?: ReactNode) => (isFile ? (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <Suspense fallback={<LoadingState />}>
        <CodeViewer
          value={textVal} filename={data.name} sizeBytes={data.size} truncated={data.truncated}
          highlightLines={lineRange} minHeight="320px" compactHeader extraActions={extraActions}
          className="flex min-h-0 flex-1 flex-col rounded-none border-0"
        />
      </Suspense>
    </div>
  ) : null)

  return (
    <section
      aria-label={`${t('文件预览', 'File preview')}: ${displayName}`}
      data-testid="remote-file-preview"
      className="@container flex h-full min-h-0 w-full min-w-0 flex-1 flex-col overflow-hidden bg-canvas text-content"
    >
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border-subtle bg-rail px-3 py-2">
        <div className="flex min-w-[140px] flex-1 items-center gap-2">
          <HeaderIcon className="h-4 w-4 shrink-0 text-accent" aria-hidden="true" />
          <div className="min-w-0 flex-1">
            <div className="flex min-w-0 items-center gap-1.5">
              <span className="truncate text-ui font-semibold text-content" title={displayPath}>{displayName}</span>
              {isFile && <span className="shrink-0 text-caption text-content-tertiary tabular">{formatFileSize(data.size)}</span>}
              {lineRange && (
                <Lozenge tone="info" className="tabular">
                  {lineRange.end && lineRange.end !== lineRange.start ? `L${lineRange.start}-${lineRange.end}` : `L${lineRange.start}`}
                </Lozenge>
              )}
            </div>
            <div className="truncate font-code text-micro text-content-tertiary" title={displayPath}>
              {target.nodeName ? `${target.nodeName} · ` : ''}{displayPath}
            </div>
          </div>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-0.5">
          <TipIconBtn label={tr('刷新')} onClick={() => setReloadTick((n) => n + 1)}>
            <RefreshCw className={cn('h-3.5 w-3.5', fileQ.isFetching && 'animate-spin motion-reduce:animate-none')} aria-hidden="true" />
          </TipIconBtn>
          {canOpenTab && isFile && (
            <TipIconLink label={t('新标签页打开', 'Open in new tab')} href={data.previewUrl} newTab>
              <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
            </TipIconLink>
          )}
          {isFile && (
            <TipIconLink label={tr('下载')} href={data.downloadUrl} download={data.name}>
              <Download className="h-3.5 w-3.5" aria-hidden="true" />
            </TipIconLink>
          )}
          <TipIconBtn label={copiedPath ? tr('已复制') : t('复制路径', 'Copy path')} onClick={() => void handleCopyPath()}>
            {copiedPath ? <Check className="h-3.5 w-3.5 text-status-success-fg" aria-hidden="true" /> : <Copy className="h-3.5 w-3.5" aria-hidden="true" />}
          </TipIconBtn>
          {isFile && previewKind === 'markdown' && (
            <TipIconBtn label={t('保存到知识库', 'Save to Wiki')} onClick={() => setSaveWikiOpen(true)}>
              <BookPlus className="h-3.5 w-3.5" aria-hidden="true" />
            </TipIconBtn>
          )}
          {!expanded && onExpandModal && (
            <TipIconBtn label={t('放大全屏', 'Expand')} onClick={onExpandModal} className="hidden sm:inline-flex">
              <Maximize2 className="h-3.5 w-3.5" aria-hidden="true" />
            </TipIconBtn>
          )}
          {onClose && <TipIconBtn label={tr('关闭')} onClick={onClose}><X className="h-4 w-4" aria-hidden="true" /></TipIconBtn>}
        </div>
      </header>

      {modeOptions && (
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border-subtle bg-rail/50 px-3 py-1.5">
          <SegmentedControl size="sm" ariaLabel={t('预览模式', 'Preview mode')} value={viewMode} onValueChange={setViewMode} options={modeOptions} />
          {previewKind === 'html' && viewMode === 'render' && <span className="text-micro text-content-tertiary">{t('沙箱渲染', 'Sandboxed render')}</span>}
        </div>
      )}

      {isFile && data.truncated && (
        <div role="status" className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-status-info-stroke bg-status-info-bg/80 px-3 py-2 text-caption text-status-info-fg">
          <span className="tabular">
            {t('文件较大，当前已加载 {0} / 共 {1}。', 'Large file — loaded {0} of {1}.', formatFileSize(data.loadedBytes ?? rawContent.length), formatFileSize(data.size))}
          </span>
          <div className="flex items-center gap-1.5">
            {!loadFull && <Button size="sm" onClick={() => setLoadFull(true)}>{t('加载完整内容', 'Load full content')}</Button>}
            <a href={data.downloadUrl} download={data.name} className={SMALL_LINK_CLS}>
              <Download className="h-3 w-3" aria-hidden="true" /><span>{t('下载原件', 'Download original')}</span>
            </a>
          </div>
        </div>
      )}

      {fileQ.isLoading ? (
        <div className="flex flex-1 items-center justify-center p-6"><LoadingState label={tr('正在读取…')} /></div>
      ) : fileQ.error ? (
        <div className="flex flex-1 flex-col gap-3 p-4">
          <ErrorState message={(fileQ.error as Error).message} onRetry={() => void fileQ.refetch()} />
          <div className="flex items-center gap-2">
            <Button size="sm" onClick={() => void handleCopyPath()}>
              <Copy className="h-3.5 w-3.5" aria-hidden="true" /><span>{t('复制路径', 'Copy path')}</span>
            </Button>
            <code translate="no" className="min-w-0 flex-1 truncate font-code text-caption text-content-tertiary">{displayPath}</code>
          </div>
        </div>
      ) : !data ? null : data.kind === 'directory' ? (
        <DirectoryListing data={data} target={target} onNavigate={onNavigate} t={t} />
      ) : previewKind === 'markdown' ? (
        viewMode === 'render' ? (
          <div ref={mdWrapRef} className="relative flex min-h-0 flex-1 flex-col">
            <div onScroll={() => setSelMenu(null)} className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 py-5 @[640px]:px-7">
              <div ref={mdHostRef} className="mx-auto w-full max-w-[var(--measure-read)]">
                <MarkdownContent
                  key={data.previewUrl} text={rawContent}
                  onFileLink={(href) => {
                    const parsed = parseFileHref(href)
                    onNavigate({
                      nodeId: target.nodeId, nodeName: target.nodeName, cwd: target.cwd,
                      path: resolveSiblingPath(data.realPath, href),
                      lineStart: parsed?.lineStart, lineEnd: parsed?.lineEnd,
                    })
                  }}
                  resolveImageUrl={(src) => buildPreviewSubresourceUrl(data.previewUrl, src, data.realPath)}
                />
              </div>
            </div>
            {selMenu && (
              <div role="toolbar" aria-label={tr('引用')} style={{ left: `${selMenu.x}px`, top: `${selMenu.y}px` }} onMouseDown={(e) => e.preventDefault()} className={SEL_BAR_CLS}>
                {onQuote && (
                  <Button size="sm" variant="ghost" className="rounded-pill px-2.5" onClick={() => pickMdSelection('quote')}>
                    <Quote className="h-3.5 w-3.5" aria-hidden="true" /><span>{tr('引用')}</span>
                  </Button>
                )}
                {onSideQuestion && (
                  <Button size="sm" variant="ghost" className="rounded-pill px-2.5" onClick={() => pickMdSelection('sideq')}>
                    <MessageCircleQuestion className="h-3.5 w-3.5 text-accent" aria-hidden="true" /><span>{tr('追问')}</span>
                  </Button>
                )}
              </div>
            )}
          </div>
        ) : renderSource(rawContent)
      ) : previewKind === 'html' ? (
        viewMode === 'render' ? (
          <iframe src={data.previewUrl} sandbox="allow-scripts allow-forms allow-popups allow-downloads" title={data.name} className="min-h-[62dvh] w-full flex-1 border-0 bg-canvas" />
        ) : renderSource(rawContent)
      ) : previewKind === 'csv' ? (
        viewMode === 'render'
          ? <CsvTableView raw={rawContent} filter={csvFilter} onFilterChange={setCsvFilter} t={t} />
          : renderSource(rawContent)
      ) : previewKind === 'image' || (previewKind === 'svg' && viewMode === 'render') ? (
        <ImagePreviewCanvas src={data.previewUrl} alt={data.name} zoom={imgZoom} onZoomChange={setImgZoom} t={t} />
      ) : previewKind === 'svg' || previewKind === 'code' ? (
        renderSource(codeText, isJson ? (
          <Button size="sm" variant="ghost" active={jsonPretty} aria-pressed={jsonPretty} onClick={() => setJsonPretty((v) => !v)}>
            <Code2 className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{jsonPretty ? t('原始内容', 'Raw JSON') : t('格式化', 'Format JSON')}</span>
          </Button>
        ) : undefined)
      ) : previewKind === 'pdf' ? (
        <iframe src={data.previewUrl} title={data.name} className="min-h-[65dvh] w-full flex-1 border-0 bg-canvas" />
      ) : previewKind === 'audio' ? (
        <div className="flex flex-1 items-center justify-center p-6">
          <div className="flex w-full max-w-lg flex-col gap-3 rounded-card border border-border bg-card p-5">
            <div className="flex items-center gap-2 text-ui font-medium text-content">
              <FileAudio className="h-4 w-4 shrink-0 text-accent" aria-hidden="true" /><span className="truncate">{data.name}</span>
            </div>
            <audio controls src={data.previewUrl} className="w-full" />
          </div>
        </div>
      ) : previewKind === 'video' ? (
        <div className="flex flex-1 items-center justify-center overflow-auto bg-code p-4">
          <video controls src={data.previewUrl} className="max-h-[68dvh] w-full rounded-card bg-code" />
        </div>
      ) : (
        <BinaryMetadataCard data={data} t={t} />
      )}

      {isFile && previewKind === 'markdown' && (
        <SaveToWikiDialog
          open={saveWikiOpen} onOpenChange={setSaveWikiOpen}
          filename={data.name} content={rawContent} sourcePath={data.realPath} project={project}
        />
      )}
    </section>
  )
}

export default RemoteFilePreview
