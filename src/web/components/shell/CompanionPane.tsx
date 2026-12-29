import { Tabs as BaseTabs } from '@base-ui/react'
import { X } from 'lucide-react'
import { useEffect, useState, type ReactNode } from 'react'
import { useLocale } from '../../lib/i18n-react.ts'
import { Button } from '../ui/primitives.tsx'

export type CompanionTab = 'work' | 'files' | 'wiki'

const MIN_WIDTH = 320

function maxCompanionWidth(): number {
  const byViewport = typeof window !== 'undefined' ? Math.max(MIN_WIDTH, window.innerWidth - 260 - 360) : 640
  return Math.min(640, byViewport)
}

function clampWidth(raw: number): number {
  return Math.max(MIN_WIDTH, Math.min(maxCompanionWidth(), Math.round(raw)))
}

export function CompanionPane({ tab, onTabChange, onClose, children }: {
  tab: CompanionTab; onTabChange: (tab: CompanionTab) => void; onClose: () => void; children: ReactNode
}) {
  const { tr } = useLocale()
  const [width, setWidth] = useState(() => clampWidth(Number(localStorage.getItem('tycho.companion.width')) || 400))
  useEffect(() => {
    const onResize = () => setWidth((w) => clampWidth(w))
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])
  const apply = (next: number) => {
    const c = clampWidth(next)
    setWidth(c)
    try { localStorage.setItem('tycho.companion.width', String(c)) } catch {}
  }
  const tabs: Array<[CompanionTab, string]> = [['work', tr('工作')], ['files', tr('文件')], ['wiki', tr('项目知识')]]
  const maxWidth = maxCompanionWidth()

  return (
    <aside
      style={{ width: `${width}px` }}
      className="relative hidden h-full shrink-0 flex-col border-l border-border bg-canvas transition-[opacity,translate] duration-[var(--duration-normal)] ease-enter starting:translate-x-4 starting:opacity-0 motion-reduce:starting:translate-x-0 xl:flex"
    >
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label={tr('调整分屏宽度')}
        aria-valuemin={MIN_WIDTH}
        aria-valuemax={maxWidth}
        aria-valuenow={width}
        tabIndex={0}
        onPointerDown={(e) => {
          if (e.button !== 0) return
          e.preventDefault()
          const target = e.currentTarget, startX = e.clientX, startW = width
          target.setPointerCapture(e.pointerId)
          const onMove = (ev: PointerEvent) => apply(startW + (startX - ev.clientX))
          const onDone = () => {
            target.removeEventListener('pointermove', onMove)
            target.removeEventListener('pointerup', onDone)
            target.removeEventListener('pointercancel', onDone)
          }
          target.addEventListener('pointermove', onMove)
          target.addEventListener('pointerup', onDone)
          target.addEventListener('pointercancel', onDone)
        }}
        onKeyDown={(e) => {
          if (e.key === 'ArrowLeft') { e.preventDefault(); apply(width + 24) }
          else if (e.key === 'ArrowRight') { e.preventDefault(); apply(width - 24) }
        }}
        className="absolute inset-y-0 -left-1 z-10 w-2 touch-none cursor-col-resize hover:bg-accent/25"
      />
      <div className="flex h-10 shrink-0 items-center gap-1 border-b border-border-subtle px-2">
        <BaseTabs.Root value={tab} onValueChange={(v) => onTabChange(v as CompanionTab)} className="min-w-0">
          <BaseTabs.List
            aria-label={tr('分屏侧栏')}
            className="inline-flex items-center gap-0.5 rounded-control border border-border-subtle bg-subtle p-0.5"
          >
            {tabs.map(([id, lbl]) => (
              <BaseTabs.Tab
                key={id}
                value={id}
                className="inline-flex min-h-[24px] [@media(pointer:coarse)]:min-h-[var(--control-touch)] items-center justify-center rounded-lozenge border border-transparent px-2.5 text-caption font-medium text-content-secondary hover:text-content data-[active]:border-accent-stroke data-[active]:bg-accent-soft data-[active]:text-accent data-[active]:font-semibold data-[active]:shadow-control transition-[background-color,color,border-color,box-shadow] duration-[var(--duration-fast)] ease-ui cursor-pointer"
              >
                {lbl}
              </BaseTabs.Tab>
            ))}
          </BaseTabs.List>
        </BaseTabs.Root>
        <span className="flex-1" />
        <Button
          variant="ghost"
          size="icon"
          aria-label={tr('关闭分屏')}
          onClick={onClose}
          className="[@media(pointer:fine)]:h-7 [@media(pointer:fine)]:min-h-[28px] [@media(pointer:fine)]:w-7 [@media(pointer:fine)]:min-w-[28px]"
        >
          <X className="h-3.5 w-3.5" aria-hidden="true" />
        </Button>
      </div>
      <div style={{ containerType: 'inline-size' }} className="min-h-0 flex-1 overflow-y-auto p-3">{children}</div>
    </aside>
  )
}
