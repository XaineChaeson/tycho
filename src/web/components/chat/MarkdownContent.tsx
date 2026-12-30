import { useEffect, useRef } from 'react'
import { markdown, type MarkdownOptions } from '../../content.ts'
import { cn } from '../ui/primitives.tsx'

export function MarkdownContent({
  text,
  onWikiLink,
  onFileLink,
  resolveImageUrl,
  className,
}: {
  text: string
  onWikiLink?: MarkdownOptions['onWikiLink']
  onFileLink?: MarkdownOptions['onFileLink']
  resolveImageUrl?: MarkdownOptions['resolveImageUrl']
  className?: string
}) {
  const ref = useRef<HTMLDivElement>(null)
  const wikiRef = useRef(onWikiLink)
  wikiRef.current = onWikiLink
  const fileRef = useRef(onFileLink)
  fileRef.current = onFileLink
  const imgRef = useRef(resolveImageUrl)
  imgRef.current = resolveImageUrl

  const hasWiki = Boolean(onWikiLink)
  const hasFile = Boolean(onFileLink)
  const hasImg = Boolean(resolveImageUrl)

  useEffect(() => {
    const el = ref.current
    if (!el) return
    const opts: MarkdownOptions | undefined =
      hasWiki || hasFile || hasImg
        ? {
            ...(hasWiki ? { onWikiLink: (target, kind) => wikiRef.current?.(target, kind) } : {}),
            ...(hasFile ? { onFileLink: (href) => fileRef.current?.(href) } : {}),
            ...(hasImg ? { resolveImageUrl: (src) => imgRef.current?.(src) ?? '' } : {}),
          }
        : undefined
    markdown(el, text, opts)
  }, [text, hasWiki, hasFile, hasImg])

  return <div ref={ref} className={cn('markdown', className)} />
}
