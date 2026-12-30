import { Handle, Position, type Node, type NodeProps } from '@xyflow/react'
import {
  AlertTriangle, ArrowDownLeft, ArrowUpRight, BookOpen, Clock, FileText, Folder,
  Pencil, Sparkles, Tag, X,
} from 'lucide-react'
import { memo, type ReactNode } from 'react'
import { useLocale } from '../../lib/i18n-react.ts'
import { Button, Lozenge, cn } from '../ui/index.ts'
import type {
  LayoutDomainGroup, LayoutPageNode, LensAccessState, MountedProjectBadge,
} from './wiki-graph-layout.ts'

const FOLDER_DOT_CLS = ['bg-chart-1', 'bg-chart-2', 'bg-chart-3', 'bg-chart-4', 'bg-chart-5'] as const

export type DomainGroupNodeData = LayoutDomainGroup & { hasVault: boolean; dimmed: boolean }
export type WikiPageNodeData = LayoutPageNode & {
  isSelected: boolean; isActivePage: boolean; isNeighbor: boolean; isSearchMatch: boolean; dimmed: boolean
}
export type DomainGroupFlowNode = Node<DomainGroupNodeData, 'domainGroup'>
export type WikiPageFlowNode = Node<WikiPageNodeData, 'wikiPage'>
export type WikiFlowNode = DomainGroupFlowNode | WikiPageFlowNode

function ProjectMountPill({ badge }: { badge: MountedProjectBadge }) {
  const { tr } = useLocale()
  const isWrite = badge.mode === 'write'
  return (
    <span
      title={`${badge.label} (${isWrite ? tr('读写') : tr('只读')})`}
      className={cn(
        'inline-flex max-w-[132px] items-center gap-1 rounded-lozenge border px-1.5 py-0.5 text-micro font-medium whitespace-nowrap',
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

export const DomainGroupNode = memo(function DomainGroupNode({ data }: NodeProps<DomainGroupFlowNode>) {
  const { tr } = useLocale()
  const isRoot = data.folder === '/'
  const shownBadges = data.mountedProjects.slice(0, 2)
  const hiddenCount = Math.max(0, data.mountedProjects.length - shownBadges.length)
  const frameCls =
    data.lensState === 'write' ? 'border-accent bg-accent-soft/25'
      : data.lensState === 'read' ? 'border-dashed border-status-info-fg bg-status-info-bg/20'
        : 'border-border bg-rail/60'

  return (
    <div
      className={cn(
        'h-full w-full overflow-hidden rounded-panel border transition-[border-color,background-color] duration-[var(--duration-fast)] ease-ui',
        frameCls,
        data.dimmed && 'tycho-flow-dimmed',
      )}
    >
      <div className="flex h-[46px] items-center justify-between gap-2 border-b border-border-subtle bg-card/75 px-3">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <span aria-hidden="true" className={cn('h-2.5 w-2.5 shrink-0 rounded-pill', FOLDER_DOT_CLS[data.colorIndex] ?? 'bg-chart-1')} />
          {isRoot
            ? <BookOpen className="h-3.5 w-3.5 shrink-0 text-content-secondary" aria-hidden="true" />
            : <Folder className="h-3.5 w-3.5 shrink-0 text-content-secondary" aria-hidden="true" />}
          <span className="truncate text-caption font-semibold text-content" title={data.label}>{data.label}</span>
          <span className="shrink-0 rounded-lozenge border border-border-subtle bg-subtle px-1.5 py-0.5 text-micro font-medium text-content-secondary tabular">
            {tr('{0} 页', data.pageCount)}
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {data.lensState === 'write' ? (
            <Lozenge tone="info" className="border-accent-stroke bg-accent-soft text-accent text-micro px-1.5 py-0">
              {tr('可写')}
            </Lozenge>
          ) : data.lensState === 'read' ? (
            <Lozenge tone="info" className="text-micro px-1.5 py-0">{tr('只读')}</Lozenge>
          ) : shownBadges.length > 0 ? (
            <>
              {shownBadges.map((b) => <ProjectMountPill key={b.projectId} badge={b} />)}
              {hiddenCount > 0 && (
                <span
                  title={data.mountedProjects.slice(2).map((b) => b.label).join(', ')}
                  className="rounded-lozenge border border-border-subtle bg-subtle px-1.5 py-0.5 text-micro text-content-secondary tabular"
                >
                  {`+${hiddenCount}`}
                </span>
              )}
            </>
          ) : data.hasVault ? (
            <span className="rounded-lozenge border border-border-subtle bg-subtle px-1.5 py-0.5 text-micro text-content-tertiary whitespace-nowrap">
              {tr('未挂载')}
            </span>
          ) : null}
        </div>
      </div>
    </div>
  )
})

function pageCardBorderClass(data: WikiPageNodeData): string {
  if (data.isSelected) return 'border-accent bg-selected ring-1 ring-accent shadow-control'
  if (data.isSearchMatch) return 'border-accent bg-accent-soft/60 ring-1 ring-accent shadow-control'
  if (data.lensState === 'write') return 'border-accent bg-accent-soft/35 ring-1 ring-accent-stroke'
  if (data.lensState === 'read') return 'border-dashed border-status-info-fg bg-status-info-bg/35'
  if (data.isActivePage || data.isNeighbor) return 'border-accent-stroke bg-card shadow-control'
  if (data.brokenLinks.length > 0) return 'border-status-danger-stroke bg-card hover:border-status-danger-fg'
  if (data.stale) return 'border-status-warning-stroke bg-card hover:border-status-warning-fg'
  return 'border-border bg-card hover:border-border-strong hover:bg-hover/40'
}

export const WikiPageNode = memo(function WikiPageNode({ data }: NodeProps<WikiPageFlowNode>) {
  const { tr } = useLocale()
  const showSubtitle = data.subtitle && data.subtitle.toLowerCase() !== data.title.toLowerCase()

  return (
    <div
      data-page-path={data.path}
      data-lens-state={data.lensState}
      className={cn(
        'relative flex h-full w-full flex-col justify-between rounded-card border px-2.5 py-2 text-left',
        'transition-[border-color,background-color,box-shadow] duration-[var(--duration-fast)] ease-ui',
        pageCardBorderClass(data),
        data.deprecated && !data.dimmed && 'tycho-flow-deprecated',
        data.dimmed && 'tycho-flow-dimmed',
      )}
    >
      <Handle id="tgt-t" type="target" position={Position.Top} isConnectable={false} />
      <Handle id="tgt-r" type="target" position={Position.Right} isConnectable={false} />
      <Handle id="tgt-b" type="target" position={Position.Bottom} isConnectable={false} />
      <Handle id="tgt-l" type="target" position={Position.Left} isConnectable={false} />
      <Handle id="src-t" type="source" position={Position.Top} isConnectable={false} />
      <Handle id="src-r" type="source" position={Position.Right} isConnectable={false} />
      <Handle id="src-b" type="source" position={Position.Bottom} isConnectable={false} />
      <Handle id="src-l" type="source" position={Position.Left} isConnectable={false} />

      <div className="flex min-w-0 items-start justify-between gap-1.5">
        <span
          title={data.title}
          className={cn(
            'min-w-0 flex-1 truncate text-caption font-semibold leading-[var(--leading-caption)]',
            data.deprecated ? 'line-through text-content-secondary' : 'text-content',
          )}
        >
          {data.title}
        </span>

        <div className="flex shrink-0 items-center gap-1 pt-0.5">
          {data.resident && (
            <span
              title={tr('AI 自动加载')}
              aria-label={tr('AI 自动加载')}
              className={cn(
                'inline-flex items-center justify-center rounded-chip',
                data.lensResident ? 'bg-status-info-bg px-1 py-0.5 text-status-info-fg ring-1 ring-status-info-stroke' : 'text-status-info-fg',
              )}
            >
              <Sparkles className="h-3 w-3" aria-hidden="true" />
            </span>
          )}
          {data.stale && (
            <span title={tr('需复核')} aria-label={tr('需复核')} className="inline-flex text-status-warning-fg">
              <Clock className="h-3 w-3" aria-hidden="true" />
            </span>
          )}
          {data.brokenLinks.length > 0 && (
            <span title={`${tr('待修复断链')} (${data.brokenLinks.length})`} aria-label={tr('待修复断链')} className="inline-flex text-status-danger-fg">
              <AlertTriangle className="h-3 w-3" aria-hidden="true" />
            </span>
          )}
        </div>
      </div>

      <div className="flex min-w-0 items-center justify-between gap-1.5">
        <span title={data.path} className="min-w-0 flex-1 truncate font-code text-micro text-content-tertiary">
          {showSubtitle ? data.subtitle : data.path}
        </span>

        <div className="flex shrink-0 items-center gap-1 text-micro tabular">
          {data.lensState === 'write' && (
            <span className="rounded-chip border border-accent-stroke bg-accent-soft px-1 font-medium text-accent">{tr('可写')}</span>
          )}
          {data.lensState === 'read' && (
            <span className="rounded-chip border border-status-info-stroke bg-status-info-bg px-1 font-medium text-status-info-fg">{tr('只读')}</span>
          )}
          {(data.inDeg > 0 || data.outDeg > 0) && (
            <span
              title={`${tr('入链')} ${data.inDeg} · ${tr('出链')} ${data.outDeg}`}
              className="inline-flex items-center gap-1 rounded-chip border border-border-subtle bg-subtle px-1 py-0.25 text-content-secondary"
            >
              <span className="inline-flex items-center gap-0.5">
                <ArrowDownLeft className="h-2.5 w-2.5 text-content-tertiary" aria-hidden="true" />
                {data.inDeg}
              </span>
              <span className="inline-flex items-center gap-0.5">
                <ArrowUpRight className="h-2.5 w-2.5 text-content-tertiary" aria-hidden="true" />
                {data.outDeg}
              </span>
            </span>
          )}
        </div>
      </div>
    </div>
  )
})

export const WIKI_NODE_TYPES = { domainGroup: DomainGroupNode, wikiPage: WikiPageNode }

export type WikiGraphPreviewDrawerProps = {
  node: LayoutPageNode; incoming: LayoutPageNode[]; outgoing: LayoutPageNode[]
  showIndexEdges: boolean; readOnly?: boolean; lensLabel?: string; lensState: LensAccessState
  onFocusNode: (path: string) => void; onOpenPage: (path: string) => void
  onEditPage?: (path: string) => void; onClose: () => void
}

export function WikiGraphPreviewDrawer(props: WikiGraphPreviewDrawerProps) {
  const { node, incoming, outgoing, showIndexEdges, readOnly, lensLabel, lensState, onFocusNode, onOpenPage, onEditPage, onClose } = props
  const { tr } = useLocale()

  return (
    <aside
      aria-label={tr('节点预览')}
      data-testid="wiki-graph-preview"
      className={cn(
        'absolute right-0 top-0 bottom-0 z-10 flex w-[min(320px,100%)] flex-col border-l border-border bg-panel text-content shadow-popover',
        'sm:static sm:w-[304px] sm:shrink-0 sm:shadow-none',
      )}
    >
      <div className="flex items-start justify-between gap-2 border-b border-border-subtle px-3.5 py-3">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5 text-micro text-content-tertiary">
            <Folder className="h-3 w-3 shrink-0" aria-hidden="true" />
            <span className="truncate">{node.folderLabel}</span>
          </div>
          <h3 className="mt-0.5 mb-0 break-words text-ui font-semibold text-content">{node.title}</h3>
          <code translate="no" className="mt-0.5 block truncate font-code text-micro text-content-secondary">{node.path}</code>
        </div>
        <Button size="icon" variant="ghost" aria-label={tr('关闭')} onClick={onClose} className="h-7 w-7 min-h-[28px] min-w-[28px]">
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
            {node.resident && <Lozenge tone="info"><Sparkles className="h-3 w-3" aria-hidden="true" /><span>{tr('AI 自动加载')}</span></Lozenge>}
            {node.stale && <Lozenge tone="warning"><Clock className="h-3 w-3" aria-hidden="true" /><span>{tr('需复核')}</span></Lozenge>}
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
              <Lozenge key={tag} tone="neutral"><Tag className="h-3 w-3" aria-hidden="true" /><span>{tag}</span></Lozenge>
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

function LinkListSection({ title, icon, items, emptyLabel, onSelect }: {
  title: string; icon: ReactNode; items: LayoutPageNode[]; emptyLabel: string; onSelect: (path: string) => void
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
