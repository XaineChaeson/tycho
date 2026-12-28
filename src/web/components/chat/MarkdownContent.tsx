import { useEffect, useRef } from 'react'
import { markdown, type MarkdownOptions } from '../../content.ts'
import { cn } from '../ui/primitives.tsx'

export function MarkdownContent({
  text,
  onWikiLink,
  className,
}: {
  text: string
  onWikiLink?: MarkdownOptions['onWikiLink']
  className?: string
}) {
  const ref = useRef<HTMLDivElement>(null)
  const linkRef = useRef(onWikiLink)
  linkRef.current = onWikiLink

  useEffect(() => {
    const el = ref.current
    if (!el) return
    markdown(
      el,
      text,
      linkRef.current ? { onWikiLink: (target, kind) => linkRef.current?.(target, kind) } : undefined,
    )
  }, [text])

  return <div ref={ref} className={cn('markdown', className)} />
}
