import {
  ChevronDown, ChevronUp, FileArchive, FileAudio, FileCode2, FileSpreadsheet,
  FileText, FileVideo, ImageOff, Loader2, Upload, X,
} from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { fileInlineUrl } from '../../content.ts'
import { useLocale } from '../../lib/i18n-react.ts'
import { cn } from '../ui/index.ts'
import {
  LONG_USER_MSG_CHARS, LONG_USER_MSG_LINES, extractImageName, formatFileSize,
  getFileExtension, isImageFileRef, isLongUserMessage, resolveChatImageUrl,
  type ChatFileRef, type PendingUpload,
} from './remote-file-helpers.ts'

export {
  LONG_USER_MSG_CHARS, LONG_USER_MSG_LINES, extractImageName, isImageFileRef,
  isLongUserMessage, resolveChatImageUrl, type ChatFileRef, type PendingUpload,
}

const CODE_EXTS = new Set([
  'ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'py', 'rs', 'go', 'java', 'c', 'cpp', 'h',
  'json', 'yaml', 'yml', 'toml', 'xml', 'html', 'css', 'scss', 'sql', 'sh', 'ps1',
])
const SHEET_EXTS = new Set(['csv', 'tsv', 'xls', 'xlsx', 'ods'])
const ARCHIVE_EXTS = new Set(['zip', 'tar', 'gz', 'tgz', '7z', 'rar', 'bz2', 'xz'])
const AUDIO_EXTS = new Set(['mp3', 'wav', 'm4a', 'ogg', 'flac', 'aac'])
const VIDEO_EXTS = new Set(['mp4', 'webm', 'mov', 'm4v', 'mkv'])

const HISTORY_PILL_CLS =
  'attachment inline-flex min-h-[var(--control-sm)] [@media(pointer:coarse)]:min-h-[var(--control-touch)] max-w-[240px] items-center gap-1.5 rounded-control border border-border-subtle bg-card px-2.5 py-1 text-caption text-content hover:border-accent-stroke hover:bg-hover transition-[background-color,border-color] duration-[var(--duration-fast)] ease-ui cursor-pointer'
const CHIP_REMOVE_CLS =
  'inline-flex h-4 w-4 [@media(pointer:coarse)]:min-h-[var(--control-touch)] [@media(pointer:coarse)]:min-w-[var(--control-touch)] items-center justify-center rounded-chip text-content-secondary hover:bg-hover hover:text-content cursor-pointer'

function pickFileIcon(name?: string) {
  const ext = getFileExtension(name)
  if (CODE_EXTS.has(ext)) return FileCode2
  if (SHEET_EXTS.has(ext)) return FileSpreadsheet
  if (ARCHIVE_EXTS.has(ext)) return FileArchive
  if (AUDIO_EXTS.has(ext)) return FileAudio
  if (VIDEO_EXTS.has(ext)) return FileVideo
  return FileText
}

function HistoryImageThumb({
  file, single, onOpen,
}: { file: ChatFileRef; single: boolean; onOpen: () => void }) {
  const { trLabel } = useLocale()
  const [loaded, setLoaded] = useState(false)
  const [failed, setFailed] = useState(false)
  const imgRef = useRef<HTMLImageElement>(null)
  const src = file.previewSrc || file.directSrc || fileInlineUrl(file)

  useEffect(() => {
    setFailed(false)
    const el = imgRef.current
    setLoaded(Boolean(el && el.complete && el.naturalWidth > 0))
  }, [src])

  if (failed) {
    const sizeText = formatFileSize(file.size)
    return (
      <button type="button" onClick={onOpen} title={file.name} className={HISTORY_PILL_CLS}>
        <ImageOff className="h-3.5 w-3.5 shrink-0 text-content-secondary" aria-hidden="true" />
        <span className="truncate">{file.name}</span>
        {sizeText && <span className="shrink-0 text-micro text-content-tertiary tabular">{sizeText}</span>}
      </button>
    )
  }

  return (
    <button
      type="button"
      onClick={onOpen}
      title={file.name}
      aria-label={trLabel('Preview image {0}', '预览图片 {0}').replace('{0}', file.name)}
      className={cn(
        'attachment group/thumb relative overflow-hidden rounded-card border border-border-subtle bg-rail hover:border-accent-stroke transition-[border-color] duration-[var(--duration-fast)] ease-ui cursor-pointer',
        single ? 'flex max-w-[280px] max-h-[220px] min-w-[96px] min-h-[72px] items-center justify-center' : 'block h-[132px] w-[132px]',
      )}
    >
      <img
        ref={imgRef} src={src} alt={file.name} loading="lazy" decoding="async"
        onLoad={() => setLoaded(true)} onError={() => setFailed(true)}
        className={cn(
          'block transition-opacity duration-[var(--duration-fast)] ease-enter',
          single ? 'h-auto w-auto max-h-[220px] max-w-[280px] object-contain' : 'h-full w-full object-cover',
          loaded ? 'opacity-100' : 'opacity-0',
        )}
      />
    </button>
  )
}

export function MessageAttachments({
  files, onOpen,
}: { files: ChatFileRef[]; onOpen: (files: ChatFileRef[], index: number) => void }) {
  const images: Array<{ file: ChatFileRef; index: number }> = []
  const others: Array<{ file: ChatFileRef; index: number }> = []
  files.forEach((file, index) => {
    if (isImageFileRef(file)) images.push({ file, index })
    else others.push({ file, index })
  })

  return (
    <div className="flex max-w-full flex-col items-end gap-1.5">
      {images.length > 0 && (
        <div className="flex flex-wrap justify-end gap-1.5">
          {images.map(({ file, index }) => (
            <HistoryImageThumb
              key={`${file.path}-${index}`} file={file} single={images.length === 1}
              onOpen={() => onOpen(files, index)}
            />
          ))}
        </div>
      )}
      {others.length > 0 && (
        <div className="flex flex-wrap justify-end gap-1.5">
          {others.map(({ file, index }) => {
            const Icon = pickFileIcon(file.name)
            const sizeText = formatFileSize(file.size)
            return (
              <button key={`${file.path}-${index}`} type="button" onClick={() => onOpen(files, index)} title={file.name} className={HISTORY_PILL_CLS}>
                <Icon className="h-3.5 w-3.5 shrink-0 text-content-secondary" aria-hidden="true" />
                <span className="truncate">{file.name}</span>
                {sizeText && <span className="shrink-0 text-micro text-content-tertiary tabular">{sizeText}</span>}
              </button>
            )
          })}
        </div>
      )}
    </div>
  )
}

function ComposerImageTile({
  file, src, disabled, onPreview, onRemove,
}: { file: ChatFileRef; src: string; disabled: boolean; onPreview: () => void; onRemove: () => void }) {
  const { tr, trLabel } = useLocale()
  const [failed, setFailed] = useState(false)
  useEffect(() => { setFailed(false) }, [src])

  if (failed) {
    return (
      <span className="inline-flex max-w-[220px] items-center gap-1 rounded-control border border-border-subtle bg-subtle px-2 py-0.5 text-caption text-content">
        <button type="button" onClick={onPreview} className="inline-flex min-w-0 items-center gap-1 cursor-pointer">
          <ImageOff className="h-3.5 w-3.5 shrink-0 text-content-secondary" aria-hidden="true" />
          <span className="truncate">{file.name}</span>
        </button>
        <button type="button" aria-label={tr('移除 ') + file.name} disabled={disabled} onClick={onRemove} className={CHIP_REMOVE_CLS}>
          <X className="h-3 w-3" aria-hidden="true" />
        </button>
      </span>
    )
  }

  return (
    <div className="group relative h-14 w-14 shrink-0 overflow-hidden rounded-control border border-border-subtle bg-rail hover:border-accent-stroke transition-[border-color] duration-[var(--duration-fast)] ease-ui">
      <button
        type="button"
        onClick={onPreview}
        title={file.name}
        aria-label={trLabel('Preview image {0}', '预览图片 {0}').replace('{0}', file.name)}
        className="block h-full w-full cursor-pointer"
      >
        <img src={src} alt={file.name} onError={() => setFailed(true)} className="h-full w-full object-cover" />
      </button>
      <button
        type="button"
        aria-label={tr('移除 ') + file.name}
        disabled={disabled}
        onClick={(e) => { e.stopPropagation(); onRemove() }}
        className="absolute top-0.5 right-0.5 inline-flex h-4 w-4 [@media(pointer:coarse)]:h-7 [@media(pointer:coarse)]:w-7 items-center justify-center rounded-pill border border-border bg-panel/95 text-content-secondary shadow-control hover:bg-hover hover:text-content transition-[background-color,color] duration-[var(--duration-fast)] ease-ui cursor-pointer"
      >
        <X className="h-2.5 w-2.5" aria-hidden="true" />
      </button>
    </div>
  )
}

export function ComposerAttachments({
  files, pendingUploads, previewUrls, sending, onRemoveFile, onPreviewFile,
}: {
  files: ChatFileRef[]; pendingUploads: PendingUpload[]; previewUrls?: ReadonlyMap<string, string>
  sending: boolean; onRemoveFile: (index: number) => void; onPreviewFile: (index: number) => void
}) {
  const { tr } = useLocale()
  return (
    <>
      {files.map((f, i) => {
        if (isImageFileRef(f)) {
          return (
            <ComposerImageTile
              key={`${f.path}-${i}`} file={f}
              src={previewUrls?.get(f.path) || f.previewSrc || fileInlineUrl(f)}
              disabled={sending} onPreview={() => onPreviewFile(i)} onRemove={() => onRemoveFile(i)}
            />
          )
        }
        const Icon = pickFileIcon(f.name)
        const sizeText = formatFileSize(f.size)
        return (
          <span key={`${f.path}-${i}`} className="inline-flex max-w-[240px] items-center gap-1 rounded-control border border-border-subtle bg-subtle px-2 py-0.5 text-caption text-content">
            <button
              type="button" onClick={() => onPreviewFile(i)} title={f.name}
              className="inline-flex min-w-0 items-center gap-1 cursor-pointer hover:text-accent transition-colors duration-[var(--duration-fast)] ease-ui"
            >
              <Icon className="h-3.5 w-3.5 shrink-0 text-content-secondary" aria-hidden="true" />
              <span className="truncate">{f.name}</span>
              {sizeText && <span className="shrink-0 text-micro text-content-tertiary tabular">{sizeText}</span>}
            </button>
            <button type="button" aria-label={tr('移除 ') + f.name} disabled={sending} onClick={() => onRemoveFile(i)} className={CHIP_REMOVE_CLS}>
              <X className="h-3 w-3" aria-hidden="true" />
            </button>
          </span>
        )
      })}
      {pendingUploads.map((p) =>
        p.isImage ? (
          <div
            key={p.tempId} role="status" aria-label={`${tr('正在上传…')} ${p.name}`}
            className="relative h-14 w-14 shrink-0 overflow-hidden rounded-control border border-border-subtle bg-rail"
          >
            {p.previewUrl && <img src={p.previewUrl} alt={p.name} className="h-full w-full scale-105 object-cover blur-[1.5px]" />}
            <span aria-hidden="true" className="absolute inset-0 bg-canvas/55" />
            <span className="absolute inset-0 flex items-center justify-center">
              <Loader2 className="h-4 w-4 animate-spin motion-reduce:animate-none text-accent" aria-hidden="true" />
            </span>
          </div>
        ) : (
          <span key={p.tempId} role="status" className="inline-flex max-w-[220px] items-center gap-1.5 rounded-control border border-border-subtle bg-subtle px-2 py-0.5 text-caption text-content-secondary">
            <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin motion-reduce:animate-none text-accent" aria-hidden="true" />
            <span className="truncate">{p.name}</span>
          </span>
        ),
      )}
    </>
  )
}

export function ChatDragOverlay() {
  const { trLabel } = useLocale()
  return (
    <div
      role="status"
      aria-live="polite"
      data-testid="chat-drag-overlay"
      className="pointer-events-none absolute inset-3 z-[var(--z-popover)] flex flex-col items-center justify-center gap-2 rounded-panel border-2 border-dashed border-accent bg-panel/85 p-6 text-center shadow-popover backdrop-blur-xs transition-opacity duration-[var(--duration-fast)] ease-enter starting:opacity-0"
    >
      <div className="flex h-11 w-11 items-center justify-center rounded-panel border border-accent-stroke bg-accent-soft text-accent">
        <Upload className="h-5 w-5" aria-hidden="true" />
      </div>
      <div className="text-subtitle font-semibold text-content">
        {trLabel('Drop files to upload', '松开鼠标上传附件')}
      </div>
      <div className="text-caption text-content-secondary">
        {trLabel('Images, documents, and code files (up to 12)', '支持图片、文档与代码文件（最多 12 个）')}
      </div>
    </div>
  )
}

export function CollapsibleUserText({ text }: { text: string }) {
  const { tr, trLabel } = useLocale()
  const [expanded, setExpanded] = useState(false)
  const collapsible = isLongUserMessage(text)
  return (
    <>
      <div className={cn(collapsible && !expanded && 'relative max-h-[210px] overflow-hidden')}>
        <div className="whitespace-pre-wrap break-words">{text}</div>
        {collapsible && !expanded && (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-x-0 bottom-0 h-12 bg-gradient-to-t from-user-bubble via-user-bubble/85 to-transparent"
          />
        )}
      </div>
      {collapsible && (
        <button
          type="button"
          data-testid="user-msg-collapse-toggle"
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
          className="mt-1.5 inline-flex min-h-[26px] [@media(pointer:coarse)]:min-h-[var(--control-touch)] items-center gap-1 rounded-control px-1.5 py-0.5 text-caption font-medium text-accent hover:bg-hover transition-[background-color,color] duration-[var(--duration-fast)] ease-ui cursor-pointer"
        >
          {expanded ? (
            <><ChevronUp className="h-3.5 w-3.5" aria-hidden="true" /><span>{tr('收起')}</span></>
          ) : (
            <><ChevronDown className="h-3.5 w-3.5" aria-hidden="true" /><span>{trLabel('Show all', '展开全部')}</span></>
          )}
        </button>
      )}
    </>
  )
}
