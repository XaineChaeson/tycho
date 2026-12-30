import {
  AlertTriangle, ArrowDownLeft, ArrowUpRight, Clock, FileText, Folder,
  Pencil, Sparkles, Tag, X,
} from 'lucide-react'
import type { ReactNode } from 'react'
import { useLocale } from '../../lib/i18n-react.ts'
import { Button, Lozenge, cn } from '../ui/index.ts'
import type {
  LayoutPageNode, LensAccessState, MountedProjectBadge,
} from './wiki-graph-layout.ts'

const FOLDER_DOT_CLS = ['bg-chart-1', 'bg-chart-2', 'bg-chart-3', 'bg-chart-4', 'bg-chart-5'] as const

function folderDotClass(folder: string, colorIndex: number): string {
  if (folder === '/') return 'bg-accent'
  return FOLDER_DOT_CLS[((colorIndex % 5) + 5) % 5] ?? 'bg-chart-1'
}

export function ProjectMountPill({ badge }: { badge: MountedProjectBadge }) {
  const { tr } = useLocale()
  const isWrite = badge.mode === 'write'
  return (
    <span
      title={`${badge.label} (${isWrite ? tr('读写') : tr('只读')})`}
      className={cn(
        'inline-flex max-w-[144px] items-center gap-1 rounded-lozenge border px-1.5 py-0.5 text-micro font-medium whitespace-nowrap',
        isWrite
          ? 'border-accent-stroke bg-accent-soft text-accent'
          : 'border-status-info-stroke bg-status-info-bg text-status-info-fg',
      )}
    >
      <span className="truncate">{badge.label}</span>
      <span className="shrink-0">{isWrite ? tr('读写') : tr('只读')}</span>
    </span>
  )
}

export type WikiGraphHoverTooltipProps = {
  node: LayoutPageNode
  x: number
  y: number
  containerWidth: number
  containerHeight: number
}

export function WikiGraphHoverTooltip({
  node, x, y, containerWidth, containerHeight,
}: WikiGraphHoverTooltipProps) {
  const { tr } = useLocale()
  const shownMounts = node.mountedProjects.slice(0, 2)
  const extraMounts = Math.max(0, node.mountedProjects.length - shownMounts.length)
  const tipW = 236
  const tipH = shownMounts.length > 0 ? 132 : 98
  const maxLeft = Math.max(12, containerWidth - tipW - 12)
  const preferredLeft = x + 14 <= maxLeft ? x + 14 : Math.max(12, Math.min(x - tipW - 14, maxLeft))
  const left = Math.max(12, Math.min(preferredLeft, maxLeft))
  const top = y + tipH + 22 > containerHeight ? Math.max(56, y - tipH - 12) : Math.max(56, y + 14)

  return (
    <div
      role="tooltip"
      data-testid="wiki-graph-tooltip"
      style={{ left, top }}
      className="pointer-events-none absolute z-10 w-[236px] rounded-card border border-border bg-panel px-2.5 py-2 text-content shadow-popover"
    >
      <div className="flex items-center gap-1.5 text-micro text-content-tertiary">
        <span aria-hidden="true" className={cn('h-2 w-2 shrink-0 rounded-pill', folderDotClass(node.folder, node.colorIndex))} />
        <span className="truncate">{node.folderLabel}</span>
      </div>
      <div className="mt-0.5 truncate text-caption font-semibold text-content">{node.title}</div>
      <div className="mt-1.5 flex items-center gap-3 text-micro text-content-secondary tabular">
        <span className="inline-flex items-center gap-0.5">
          <ArrowDownLeft className="h-3 w-3 text-content-tertiary" aria-hidden="true" />
          <span>{`${tr('入链')} ${node.inDeg}`}</span>
        </span>
        <span className="inline-flex items-center gap-0.5">
          <ArrowUpRight className="h-3 w-3 text-accent" aria-hidden="true" />
          <span>{`${tr('出链')} ${node.outDeg}`}</span>
        </span>
      </div>
      {shownMounts.length > 0 && (
        <div className="mt-1.5 flex flex-wrap items-center gap-1 border-t border-border-subtle pt-1.5">
          {shownMounts.map((mp) => <ProjectMountPill key={mp.projectId} badge={mp} />)}
          {extraMounts > 0 && (
            <span className="text-micro text-content-tertiary tabular">{`+${extraMounts}`}</span>
          )}
        </div>
      )}
    </div>
  )
}

export type WikiGraphPreviewDrawerProps = {
  node: LayoutPageNode
  incoming: LayoutPageNode[]
  outgoing: LayoutPageNode[]
  showIndexEdges: boolean
  readOnly?: boolean
  lensLabel?: string
  lensState: LensAccessState
  onFocusNode: (path: string) => void
  onOpenPage: (path: string) => void
  onEditPage?: (path: string) => void
  onClose: () => void
}

export function WikiGraphPreviewDrawer(props: WikiGraphPreviewDrawerProps) {
  const {
    node, incoming, outgoing, showIndexEdges, readOnly, lensLabel, lensState,
    onFocusNode, onOpenPage, onEditPage, onClose,
  } = props
  const { tr } = useLocale()

  return (
    <aside
      aria-label={tr('节点预览')}
      data-testid="wiki-graph-preview"
      className={cn(
        'absolute right-0 top-0 bottom-0 z-10 flex w-[min(300px,100%)] flex-col border-l border-border bg-panel text-content shadow-popover',
        'transition-[opacity,translate] duration-[var(--duration-normal)] ease-enter',
      )}
    >
      <div className="flex items-start justify-between gap-2 border-b border-border-subtle px-3.5 py-3">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5 text-micro text-content-tertiary">
            <span aria-hidden="true" className={cn('h-2 w-2 shrink-0 rounded-pill', folderDotClass(node.folder, node.colorIndex))} />
            <Folder className="h-3 w-3 shrink-0" aria-hidden="true" />
            <span className="truncate">{node.folderLabel}</span>
          </div>
          <h3 className="mt-0.5 mb-0 break-words text-ui font-semibold text-content">{node.title}</h3>
          <code translate="no" className="mt-0.5 block truncate font-code text-micro text-content-secondary">{node.path}</code>
        </div>
        <Button
          size="icon" variant="ghost" aria-label={tr('关闭')} onClick={onClose}
          className="h-7 w-7 min-h-[28px] min-w-[28px]"
        >
          <X className="h-3.5 w-3.5" aria-hidden="true" />
        </Button>
      </div>

      <div className="flex flex-1 flex-col gap-3.5 overflow-y-auto overscroll-contain px-3.5 py-3">
        {(node.resident || node.stale || node.deprecated || node.brokenLinks.length > 0 || lensState !== 'none') && (
          <div className="flex flex-wrap items-center gap-1.5">
            {lensLabel && lensState !== 'none' && (
              <Lozenge tone={lensState === 'write' ? 'success' : lensState === 'read' ? 'info' : 'neutral'}>
                {`${lensLabel} · ${lensState === 'write' ? tr('可写') : lensState === 'read' ? tr('只读') : tr('目录外')}`}
              </Lozenge>
            )}
            {node.resident && (
              <Lozenge tone="info">
                <Sparkles className="h-3 w-3" aria-hidden="true" />
                <span>{tr('AI 自动加载')}</span>
              </Lozenge>
            )}
            {node.stale && (
              <Lozenge tone="warning">
                <Clock className="h-3 w-3" aria-hidden="true" />
                <span>{tr('需复核')}</span>
              </Lozenge>
            )}
            {node.deprecated && <Lozenge tone="neutral">{tr('此页已废弃')}</Lozenge>}
            {node.brokenLinks.length > 0 && (
              <Lozenge tone="danger" className="tabular">
                <AlertTriangle className="h-3 w-3" aria-hidden="true" />
                <span>{`${tr('待修复断链')} ${node.brokenLinks.length}`}</span>
              </Lozenge>
            )}
          </div>
        )}

        {node.summary && <p className="m-0 line-clamp-4 text-caption text-content-secondary">{node.summary}</p>}
        {node.isHubIndex && !showIndexEdges && (
          <div className="rounded-control border border-border-subtle bg-rail/60 px-2.5 py-1.5 text-micro text-content-secondary">
            {tr('索引扇出连线已折叠')}
          </div>
        )}

        {node.tags.length > 0 && (
          <div className="flex flex-wrap items-center gap-1">
            {node.tags.map((tag) => (
              <Lozenge key={tag} tone="neutral">
                <Tag className="h-3 w-3" aria-hidden="true" />
                <span>{tag}</span>
              </Lozenge>
            ))}
          </div>
        )}

        {node.mountedProjects.length > 0 && (
          <div className="flex flex-col gap-1.5">
            <span className="text-micro font-semibold text-content-secondary">{tr('挂载项目')}</span>
            <div className="flex flex-wrap items-center gap-1">
              {node.mountedProjects.map((mp) => <ProjectMountPill key={mp.projectId} badge={mp} />)}
            </div>
          </div>
        )}

        <LinkListSection
          title={tr('出链')}
          icon={<ArrowUpRight className="h-3 w-3 text-accent" aria-hidden="true" />}
          items={outgoing}
          emptyLabel={tr('暂无出链')}
          onSelect={onFocusNode}
        />
        <LinkListSection
          title={tr('引用此页')}
          icon={<ArrowDownLeft className="h-3 w-3 text-content-secondary" aria-hidden="true" />}
          items={incoming}
          emptyLabel={tr('暂无入链')}
          onSelect={onFocusNode}
        />

        {node.brokenLinks.length > 0 && (
          <div className="flex flex-col gap-1.5">
            <span className="text-micro font-semibold text-status-danger-fg">{tr('待修复断链')}</span>
            <div className="flex flex-wrap gap-1">
              {node.brokenLinks.map((raw) => (
                <Lozenge key={raw} tone="danger" className="max-w-full">
                  <span className="truncate font-code text-micro">{raw}</span>
                </Lozenge>
              ))}
            </div>
          </div>
        )}
      </div>

      <div className="flex items-center gap-2 border-t border-border-subtle bg-rail/60 px-3.5 py-2.5">
        <Button size="sm" variant="primary" className="flex-1" onClick={() => onOpenPage(node.path)}>
          <FileText className="h-3.5 w-3.5" aria-hidden="true" />
          <span>{tr('打开阅读')}</span>
        </Button>
        {!readOnly && onEditPage && (
          <Button size="sm" onClick={() => onEditPage(node.path)}>
            <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{tr('编辑')}</span>
          </Button>
        )}
      </div>
    </aside>
  )
}

function LinkListSection({
  title, icon, items, emptyLabel, onSelect,
}: {
  title: string
  icon: ReactNode
  items: LayoutPageNode[]
  emptyLabel: string
  onSelect: (path: string) => void
}) {
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center justify-between text-micro font-semibold text-content-secondary tabular">
        <span className="inline-flex items-center gap-1">{icon}<span>{title}</span></span>
        <span className="text-content-tertiary">{items.length}</span>
      </div>
      {items.length === 0 ? (
        <span className="text-micro text-content-tertiary">{emptyLabel}</span>
      ) : (
        <div className="flex flex-col gap-1">
          {items.slice(0, 12).map((item) => (
            <button
              key={item.path}
              type="button"
              onClick={() => onSelect(item.path)}
              className={cn(
                'flex min-h-[28px] [@media(pointer:coarse)]:min-h-[var(--control-touch)] items-center justify-between gap-2 rounded-control border border-border-subtle bg-card px-2 py-1 text-left text-caption text-content cursor-pointer',
                'transition-[border-color,background-color] duration-[var(--duration-fast)] ease-ui hover:border-border-strong hover:bg-hover/60',
              )}
            >
              <span className="min-w-0 flex-1 truncate font-medium">{item.title}</span>
              <span className="shrink-0 text-micro text-content-tertiary">{item.folderLabel}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  )
}
