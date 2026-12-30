import { ChevronLeft, ChevronRight, Copy, Download, ExternalLink, ZoomIn, ZoomOut } from 'lucide-react'
import { useEffect, useState } from 'react'
import type { FileRef } from '../../../contracts/api.ts'
import { fileInlineUrl, fileUrl } from '../../content.ts'
import { useLocale } from '../../lib/i18n-react.ts'
import { Dialog } from '../ui/overlays.tsx'
import { Button, LoadingState, cn } from '../ui/primitives.tsx'
import { toast } from '../ui/Toast.tsx'
import { isImageFileRef } from './ChatAttachments.tsx'
import { MarkdownContent } from './MarkdownContent.tsx'

export type LightboxFile = FileRef & { size?: number; directSrc?: string; previewSrc?: string }

const IMG_MIMES: Record<string, string> = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp',
  gif: 'image/gif', bmp: 'image/bmp', avif: 'image/avif', svg: 'image/svg+xml',
}

export function AttachmentLightbox({
  files, initialIndex = 0, open, onOpenChange,
}: { files: LightboxFile[]; initialIndex?: number; open: boolean; onOpenChange: (open: boolean) => void }) {
  const { tr, trLabel } = useLocale()
  const [index, setIndex] = useState(initialIndex)
  const [loading, setLoading] = useState(false)
  const [zoomed, setZoomed] = useState(false)
  const [imageUrl, setImageUrl] = useState<string | null>(null)
  const [textBody, setTextBody] = useState<{ text: string; isMd: boolean; truncated: boolean } | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (open) {
      setIndex(Math.max(0, Math.min(initialIndex, Math.max(0, files.length - 1))))
      setZoomed(false)
    }
  }, [open, initialIndex, files.length])

  useEffect(() => { setZoomed(false) }, [index])

  const current = files[index]
  const ext = current?.name.split('.').pop()?.toLowerCase() || ''
  const isPdf = !current?.directSrc && ext === 'pdf'
  const directImgSrc = current?.directSrc || (current?.previewSrc && isImageFileRef(current) ? current.previewSrc : undefined)

  useEffect(() => {
    if (!open || !current) return
    setError(null); setTextBody(null); setImageUrl(null)
    if (directImgSrc) { setImageUrl(directImgSrc); setLoading(false); return }
    if (isPdf) { setLoading(false); return }
    const ctrl = new AbortController(); let objUrl = ''; setLoading(true)
    const isImg = isImageFileRef(current) || Object.hasOwn(IMG_MIMES, ext)
    fetch(fileUrl(current), { signal: ctrl.signal })
      .then((res) => { if (!res.ok) throw new Error(tr('无法读取此文件')); return res.blob() })
      .then(async (blob) => {
        if (ctrl.signal.aborted) return
        if (isImg) {
          const imgMime = IMG_MIMES[ext] || (current.mime?.startsWith('image/') ? current.mime : blob.type || 'image/png')
          objUrl = URL.createObjectURL(blob.slice(0, blob.size, imgMime))
          setImageUrl(objUrl)
          return
        }
        const raw = await blob.slice(0, 512 * 1024).text()
        if (ctrl.signal.aborted) return
        if (raw.includes('\0')) { setError(tr('请下载后使用本地应用查看。')); return }
        let formatted = raw
        if (ext === 'json') { try { formatted = JSON.stringify(JSON.parse(raw), null, 2) } catch {} }
        setTextBody({ text: formatted, isMd: ext === 'md' || ext === 'markdown', truncated: blob.size > 512 * 1024 })
      })
      .catch((err) => { if (!ctrl.signal.aborted) setError((err as Error).message) })
      .finally(() => { if (!ctrl.signal.aborted) setLoading(false) })
    return () => { ctrl.abort(); if (objUrl) URL.revokeObjectURL(objUrl) }
  }, [open, current?.path, directImgSrc, ext, isPdf])

  useEffect(() => {
    if (!open || files.length <= 1) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'ArrowLeft') { e.preventDefault(); setIndex((i) => (i - 1 + files.length) % files.length) }
      else if (e.key === 'ArrowRight') { e.preventDefault(); setIndex((i) => (i + 1) % files.length) }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, files.length])

  if (!current) return null
  const inlineSrc = current.directSrc || fileInlineUrl(current)
  const downloadHref = current.directSrc || fileUrl(current)

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title={current.name}
      size="xl"
      className="file-window"
      footer={
        <div className="flex w-full flex-wrap items-center gap-2">
          {files.length > 1 && (
            <>
              <Button size="icon" aria-label={tr('上一个附件')} onClick={() => setIndex((i) => (i - 1 + files.length) % files.length)}>
                <ChevronLeft className="h-4 w-4" aria-hidden="true" />
              </Button>
              <span className="text-caption text-content-secondary tabular">{index + 1} / {files.length}</span>
              <Button size="icon" aria-label={tr('下一个附件')} onClick={() => setIndex((i) => (i + 1) % files.length)}>
                <ChevronRight className="h-4 w-4" aria-hidden="true" />
              </Button>
            </>
          )}
          <span className="flex-1" />
          {imageUrl && (
            <Button
              aria-label={zoomed ? trLabel('Fit to view', '适应窗口') : trLabel('Zoom in', '放大查看')}
              onClick={() => setZoomed((z) => !z)}
            >
              {zoomed ? <ZoomOut className="h-3.5 w-3.5" aria-hidden="true" /> : <ZoomIn className="h-3.5 w-3.5" aria-hidden="true" />}
              {zoomed ? trLabel('Fit', '适应窗口') : trLabel('Actual size', '原始尺寸')}
            </Button>
          )}
          {isPdf && (
            <a
              href={inlineSrc}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex min-h-[var(--control-md)] [@media(pointer:coarse)]:min-h-[var(--control-touch)] items-center gap-1.5 rounded-control border border-border bg-card px-3 text-ui font-medium text-content no-underline hover:bg-hover"
            >
              <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
              {tr('在浏览器中预览 PDF')}
            </a>
          )}
          {textBody && (
            <Button
              onClick={async () => {
                try { await navigator.clipboard.writeText(textBody.text); toast(tr('已复制内容')) }
                catch { toast(tr('未能复制，请选中文字后复制。')) }
              }}
            >
              <Copy className="h-3.5 w-3.5" aria-hidden="true" />
              {tr('复制内容')}
            </Button>
          )}
          <a
            href={downloadHref}
            download={current.name || 'image'}
            className="inline-flex min-h-[var(--control-md)] [@media(pointer:coarse)]:min-h-[var(--control-touch)] items-center gap-1.5 rounded-control border border-accent bg-accent px-3 text-ui font-medium text-on-accent no-underline hover:bg-accent-hover"
          >
            <Download className="h-3.5 w-3.5" aria-hidden="true" />
            {tr('下载')}
          </a>
        </div>
      }
    >
      {loading ? (
        <LoadingState />
      ) : isPdf ? (
        <iframe title={current.name} src={inlineSrc} className="preview-pdf h-[65dvh] w-full rounded-control border border-border-subtle bg-canvas" />
      ) : imageUrl ? (
        <div className={cn('max-h-[68dvh] overflow-auto', !zoomed && 'flex items-center justify-center')}>
          <img
            src={imageUrl}
            alt={current.name}
            onClick={() => setZoomed((z) => !z)}
            onError={() => { setImageUrl(null); setError(tr('无法读取此文件')) }}
            className={cn(
              'block rounded-control',
              zoomed ? 'max-w-none w-auto max-h-none cursor-zoom-out' : 'mx-auto h-auto w-auto max-h-[65dvh] max-w-full object-contain cursor-zoom-in',
            )}
          />
        </div>
      ) : textBody ? (
        <div className="flex flex-col gap-2">
          {textBody.truncated && <small className="text-caption text-status-warning-fg">{tr('仅显示前 512 KB，可下载完整文件。')}</small>}
          {textBody.isMd ? (
            <MarkdownContent text={textBody.text} />
          ) : (
            <pre className="m-0 overflow-auto rounded-card border border-border-subtle bg-rail p-3 font-code text-caption text-content">
              {textBody.text}
            </pre>
          )}
        </div>
      ) : error ? (
        <p className="m-0 text-ui text-content-secondary">{error}</p>
      ) : null}
    </Dialog>
  )
}
