import { useDroppable } from '@dnd-kit/react'
import { useSortable } from '@dnd-kit/react/sortable'
import { SortableKeyboardPlugin, type SortableTransition } from '@dnd-kit/dom/sortable'
import {
  Archive, ArrowDown, ArrowUp, Check, ChevronRight, Ellipsis,
  Folder, FolderInput, FolderX, GripVertical, Pin, PinOff, Plus, Settings, SquarePen,
} from 'lucide-react'
import { createContext, useContext, type ReactNode } from 'react'
import type { Project } from '../../../contracts/api.ts'
import { useLocale } from '../../lib/i18n-react.ts'
import { navigateProject, type Route } from '../../lib/router.ts'
import { Menu, MenuItem, MenuSeparator, MenuSubmenu } from '../ui/Menu.tsx'
import { Lozenge, cn } from '../ui/primitives.tsx'
import {
  GROUPS_GROUP, PINNED_BUCKET, catBodyId, catHeaderId, childGroupFor, childTypeFor,
  groupFoldKey, groupSortableId, projectSortableId,
  type ActiveDrag, type DragTargetData, type SidebarTreeModel,
} from './sidebar-tree-model.ts'

const SORTABLE_PLUGINS = [SortableKeyboardPlugin]

const HANDLE_CLS =
  'hidden h-5 w-4 shrink-0 items-center justify-center text-content-tertiary opacity-0 transition-opacity ' +
  'duration-[var(--duration-fast)] focus-visible:opacity-100 sm:inline-flex cursor-grab'
const MENU_CLS =
  'inline-flex h-6 w-6 [@media(pointer:coarse)]:h-[var(--control-touch)] [@media(pointer:coarse)]:w-[var(--control-touch)] ' +
  'shrink-0 items-center justify-center rounded-control text-content-secondary opacity-0 transition-opacity ' +
  'duration-[var(--duration-fast)] focus-visible:opacity-100 data-[popup-open]:opacity-100 [@media(pointer:coarse)]:opacity-100 hover:bg-active hover:text-content cursor-pointer'
const ROW_HIT_CLS =
  'flex min-h-[var(--control-md)] [@media(pointer:coarse)]:min-h-[var(--control-touch)] min-w-0 flex-1 items-center gap-2 text-left cursor-pointer'
const OVERLAY_CLS =
  'flex min-h-[var(--control-md)] items-center gap-2 rounded-control border border-accent-stroke bg-panel px-2.5 py-1 ' +
  'text-ui text-content shadow-popover cursor-grabbing scale-[1.02] motion-reduce:scale-100'
const CHEVRON_CLS =
  'inline-flex h-5 w-5 [@media(pointer:coarse)]:h-[var(--control-touch)] [@media(pointer:coarse)]:w-[var(--control-touch)] ' +
  'shrink-0 items-center justify-center rounded-chip text-content-secondary hover:bg-active cursor-pointer'

export type TreeCtx = {
  projectById: Map<string, Project>
  childrenByParent: Record<string, string[]>
  route: Route
  activeProjectId?: string
  inflightProjects: Set<string>
  folds: Record<string, boolean>
  allCategories: string[]
  sortableTransition: SortableTransition | null
  isClickBlocked: () => boolean
  onToggleFold: (key: string) => void
  onCloseMobile: () => void
  onMoveGroup: (groupKey: string, delta: -1 | 1) => void
  onNewProjectInGroup: (group: string) => void
  onRenameGroup: (name: string) => void
  onDissolveGroup: (name: string) => void
  onTogglePin: (project: Project) => void
  onMoveToGroup: (project: Project, group: string) => void
  onEditProject: (project: Project) => void
  onNewSubproject: (parent: Project) => void
  onArchiveProject: (project: Project) => void
  onKeyboardNudge: (project: Project, delta: -1 | 1) => void
}

export const TreeContext = createContext<TreeCtx | null>(null)
const useTree = () => useContext(TreeContext)!

const toneOf = (id: string) => {
  let h = 0
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) >>> 0
  return h % 6
}

export function ProjectBadge({ project }: { project: Project }) {
  const raw = (project.icon || Array.from(project.name)[0]?.toUpperCase() || 'T').trim()
  const t = toneOf(project.id)
  return (
    <span
      aria-hidden="true"
      data-tone={t}
      style={{
        backgroundColor: `var(--badge-${t}-bg)`,
        color: `var(--badge-${t}-fg)`,
        borderColor: `var(--badge-${t}-stroke)`,
      }}
      className="inline-flex h-5 min-w-[20px] shrink-0 items-center justify-center rounded-lozenge border px-1 text-micro font-semibold"
    >
      {raw.slice(0, 4)}
    </span>
  )
}

export function ProjectsHeaderBar({
  showPinZone,
  isMagnetic,
  headerAction,
}: {
  showPinZone: boolean
  isMagnetic: boolean
  headerAction: ReactNode
}) {
  const { tr } = useLocale()
  const { ref } = useDroppable({
    id: 'zone:pinned-header',
    type: 'pinned-zone',
    accept: ['root-project'],
    collisionPriority: 2,
    disabled: !showPinZone,
    data: { kind: 'pinned-zone' } satisfies DragTargetData,
  })
  return (
    <div className="flex h-10 shrink-0 items-center border-t border-border-subtle px-2 py-1">
      {showPinZone ? (
        <div
          ref={ref}
          data-testid="pinned-drop-header"
          className={cn(
            'flex h-full w-full items-center gap-1.5 rounded-control border border-dashed px-2.5 text-caption font-medium transition-[background-color,border-color,box-shadow,color] duration-[var(--duration-fast)] ease-ui',
            isMagnetic
              ? 'border-accent-stroke bg-accent-soft/60 text-accent ring-1 ring-accent-stroke'
              : 'border-border bg-subtle/40 text-content-secondary',
          )}
        >
          <Pin className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span className="truncate">{tr('拖入此处置顶')}</span>
        </div>
      ) : (
        <div className="flex w-full items-center justify-between px-1">
          <span className="text-ui font-semibold text-content">{tr('项目')}</span>
          {headerAction}
        </div>
      )}
    </div>
  )
}

export function DragOverlayPill({
  activeDrag,
  projectById,
  model,
}: {
  activeDrag: ActiveDrag
  projectById: Map<string, Project>
  model: SidebarTreeModel
}) {
  const { tr } = useLocale()
  if (activeDrag.kind === 'group') {
    const count = (model.groupItems[activeDrag.groupKey] ?? []).length
    return (
      <div data-testid="dnd-overlay-group" className={cn(OVERLAY_CLS, 'font-semibold')}>
        <GripVertical className="h-3.5 w-3.5 shrink-0 text-content-tertiary" aria-hidden="true" />
        <Folder className="h-3.5 w-3.5 shrink-0 text-accent" aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate">{activeDrag.groupKey || tr('未分类')}</span>
        <small className="ml-auto text-caption font-normal text-content-secondary tabular">{count}</small>
      </div>
    )
  }

  const project = projectById.get(activeDrag.projectId)
  if (!project) return null
  const childCount = activeDrag.kind === 'root-project' ? (model.childrenByParent[project.id]?.length ?? 0) : 0
  return (
    <div data-testid="dnd-overlay-project" className={cn(OVERLAY_CLS, 'font-medium')}>
      <GripVertical className="h-3.5 w-3.5 shrink-0 text-content-tertiary" aria-hidden="true" />
      {activeDrag.kind === 'root-project' ? (
        <ProjectBadge project={project} />
      ) : (
        <span className="h-1.5 w-1.5 shrink-0 rounded-pill bg-content-tertiary" />
      )}
      <span className="min-w-0 flex-1 truncate">{project.name}</span>
      {childCount > 0 && <Lozenge tone="info" className="tabular">{tr('+{0} 个分管', childCount)}</Lozenge>}
    </div>
  )
}

export function PinnedSection({ pinnedIds, isMagnetic }: { pinnedIds: string[]; isMagnetic: boolean }) {
  const { tr } = useLocale()
  const { projectById } = useTree()
  const { ref } = useDroppable({
    id: 'zone:pinned',
    type: 'pinned-zone',
    accept: ['root-project'],
    collisionPriority: 1,
    data: { kind: 'pinned-zone' } satisfies DragTargetData,
  })
  return (
    <div
      ref={ref}
      data-testid="pinned-section"
      className={cn(
        'mb-1 rounded-control transition-[background-color,box-shadow] duration-[var(--duration-fast)] ease-ui',
        isMagnetic && 'bg-accent-soft/40 ring-1 ring-accent-stroke',
      )}
    >
      <div className="px-2 py-1 text-caption font-semibold text-content">{tr('置顶')}</div>
      {pinnedIds.map((pid, idx) => {
        const p = projectById.get(pid)
        return p ? <ProjectRowItem key={p.id} project={p} index={idx} peerCount={pinnedIds.length} bucket={PINNED_BUCKET} /> : null
      })}
    </div>
  )
}

export function FlatGroupSection({ groupKey, itemIds, isMagnetic }: { groupKey: string; itemIds: string[]; isMagnetic: boolean }) {
  const { tr } = useLocale()
  const ctx = useTree()
  const slug = groupKey || '__default'
  const { ref: bodyDropRef } = useDroppable({
    id: catBodyId(groupKey),
    type: 'category-body-zone',
    accept: ['root-project'],
    collisionPriority: 1,
    data: { kind: 'category-body', groupKey } satisfies DragTargetData,
  })
  return (
    <div
      ref={bodyDropRef}
      data-testid={`group-section-${slug}`}
      data-group-key={groupKey}
      className={cn(
        'min-h-[4px] rounded-control transition-[background-color,box-shadow] duration-[var(--duration-fast)] ease-ui',
        isMagnetic && 'bg-accent-soft/40 ring-1 ring-accent-stroke',
      )}
    >
      <div data-testid={`group-body-${slug}`}>
        {itemIds.length === 0 ? (
          <div
            data-testid={`group-empty-${slug}`}
            className="mx-1 my-1 rounded-control border border-dashed border-border px-2.5 py-1.5 text-caption text-content-tertiary"
          >
            {tr('拖入项目至此分类')}
          </div>
        ) : (
          itemIds.map((pid, idx) => {
            const p = ctx.projectById.get(pid)
            return p ? <ProjectRowItem key={p.id} project={p} index={idx} peerCount={itemIds.length} bucket={groupKey} /> : null
          })
        )}
      </div>
    </div>
  )
}

export function SortableGroupSection(props: {
  groupKey: string
  groupIndex: number
  groupCount: number
  itemIds: string[]
  isOpen: boolean
  isMagnetic: boolean
}) {
  const { groupKey, groupIndex, groupCount, itemIds, isOpen, isMagnetic } = props
  const { tr } = useLocale()
  const ctx = useTree()
  const foldKey = groupFoldKey(groupKey)
  const slug = groupKey || '__default'

  const { ref: groupRef, handleRef, isDragging, isDropping, isDragSource } = useSortable({
    id: groupSortableId(groupKey),
    index: groupIndex,
    group: GROUPS_GROUP,
    type: 'group',
    accept: ['group'],
    transition: ctx.sortableTransition,
    plugins: SORTABLE_PLUGINS,
    data: { kind: 'group', groupKey } satisfies DragTargetData,
  })

  const { ref: headerDropRef } = useDroppable({
    id: catHeaderId(groupKey),
    type: 'category-header-zone',
    accept: ['root-project'],
    collisionPriority: 2,
    data: { kind: 'category-header', groupKey, collapsed: !isOpen } satisfies DragTargetData,
  })

  const { ref: bodyDropRef } = useDroppable({
    id: catBodyId(groupKey),
    type: 'category-body-zone',
    accept: ['root-project'],
    collisionPriority: 1,
    data: { kind: 'category-body', groupKey } satisfies DragTargetData,
  })

  return (
    <div
      ref={groupRef}
      data-testid={`group-section-${slug}`}
      data-group-key={groupKey}
      className={cn(
        'mt-1 rounded-control border-t border-border-subtle pt-1 transition-[background-color,box-shadow] duration-[var(--duration-fast)] ease-ui',
        isMagnetic && 'bg-accent-soft/40 ring-1 ring-accent-stroke',
        isDragSource && 'opacity-40 border border-dashed border-accent-stroke',
      )}
    >
      <div
        ref={headerDropRef}
        data-testid={`group-header-${slug}`}
        data-group-key={groupKey}
        className="group/hdr flex items-center gap-0.5 rounded-control px-1 py-0.5 text-ui font-semibold text-content hover:bg-hover transition-[background-color] duration-[var(--duration-fast)] ease-ui"
      >
        <button
          ref={handleRef}
          type="button"
          aria-label={tr('拖动分类排序')}
          onKeyDown={(e) => {
            if (e.key === 'ArrowUp' && groupIndex > 0) {
              e.preventDefault()
              ctx.onMoveGroup(groupKey, -1)
            } else if (e.key === 'ArrowDown' && groupIndex + 1 < groupCount) {
              e.preventDefault()
              ctx.onMoveGroup(groupKey, 1)
            }
          }}
          className={cn(HANDLE_CLS, 'group-hover/hdr:opacity-100')}
        >
          <GripVertical className="h-3.5 w-3.5" aria-hidden="true" />
        </button>

        <button
          type="button"
          aria-expanded={isOpen}
          onClick={() => {
            if (!ctx.isClickBlocked()) ctx.onToggleFold(foldKey)
          }}
          className="flex min-h-[var(--control-sm)] [@media(pointer:coarse)]:min-h-[var(--control-touch)] min-w-0 flex-1 items-center gap-1.5 px-1 text-left cursor-pointer"
        >
          <ChevronRight
            className={cn(
              'h-3.5 w-3.5 shrink-0 transition-transform duration-[var(--duration-fast)] ease-ui',
              isOpen && 'rotate-90',
            )}
            aria-hidden="true"
          />
          <span className="truncate">{groupKey || tr('未分类')}</span>
          <small className="ml-auto text-caption font-normal text-content-secondary tabular">{itemIds.length}</small>
        </button>

        <Menu
          align="end"
          trigger={
            <button
              type="button"
              data-dnd-no-drag="true"
              data-testid={`group-menu-${slug}`}
              aria-label={tr('分类操作')}
              title={tr('分类操作')}
              className={cn(MENU_CLS, 'group-hover/hdr:opacity-100')}
            >
              <Ellipsis className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          }
        >
          <MenuItem icon={<Plus className="h-3.5 w-3.5" />} onSelect={() => ctx.onNewProjectInGroup(groupKey)}>
            {groupKey ? tr('新建项目到此分类') : tr('新建项目')}
          </MenuItem>
          {groupKey && (
            <MenuItem icon={<SquarePen className="h-3.5 w-3.5" />} onSelect={() => ctx.onRenameGroup(groupKey)}>
              {tr('重命名分类')}
            </MenuItem>
          )}
          <MenuSeparator />
          <MenuItem icon={<ArrowUp className="h-3.5 w-3.5" />} disabled={groupIndex === 0} onSelect={() => ctx.onMoveGroup(groupKey, -1)}>
            {tr('上移')}
          </MenuItem>
          <MenuItem icon={<ArrowDown className="h-3.5 w-3.5" />} disabled={groupIndex + 1 >= groupCount} onSelect={() => ctx.onMoveGroup(groupKey, 1)}>
            {tr('下移')}
          </MenuItem>
          {groupKey && (
            <>
              <MenuSeparator />
              <MenuItem icon={<FolderX className="h-3.5 w-3.5" />} danger onSelect={() => ctx.onDissolveGroup(groupKey)}>
                {tr('解散分类')}
              </MenuItem>
            </>
          )}
        </Menu>
      </div>

      {isOpen && !(isDragging || isDropping) && (
        <div ref={bodyDropRef} data-testid={`group-body-${slug}`} className="min-h-[4px]">
          {itemIds.length === 0 ? (
            <div
              data-testid={`group-empty-${slug}`}
              className="mx-1 my-1 rounded-control border border-dashed border-border px-2.5 py-1.5 text-caption text-content-tertiary"
            >
              {tr('拖入项目至此分类')}
            </div>
          ) : (
            itemIds.map((pid, idx) => {
              const p = ctx.projectById.get(pid)
              return p ? <ProjectRowItem key={p.id} project={p} index={idx} peerCount={itemIds.length} bucket={groupKey} /> : null
            })
          )}
        </div>
      )}
    </div>
  )
}

export function ProjectRowItem({
  project: p,
  index,
  peerCount,
  bucket,
  parentId,
}: {
  project: Project
  index: number
  peerCount: number
  bucket: string
  parentId?: string
}) {
  const { tr } = useLocale()
  const ctx = useTree()
  const isChild = Boolean(parentId)
  const childIds = isChild ? [] : (ctx.childrenByParent[p.id] ?? [])
  const isCur = ctx.route.kind === 'project' && ctx.activeProjectId === p.id
  const expanded = ctx.folds[p.id] !== true
  const hasInflight = ctx.inflightProjects.has(p.id) || childIds.some((cid) => ctx.inflightProjects.has(cid))
  const currentGroup = (p.group ?? '').trim()

  const sortableType = parentId ? childTypeFor(parentId) : 'root-project'
  const sortableGroup = parentId ? childGroupFor(parentId) : bucket === PINNED_BUCKET ? PINNED_BUCKET : `cat:${bucket}`
  const data: DragTargetData = parentId
    ? { kind: 'child-project', projectId: p.id, parentId }
    : { kind: 'root-project', projectId: p.id, bucket }

  const { ref, handleRef, isDragging, isDropping, isDragSource } = useSortable({
    id: projectSortableId(p.id),
    index,
    group: sortableGroup,
    type: sortableType,
    accept: [sortableType],
    transition: ctx.sortableTransition,
    plugins: SORTABLE_PLUGINS,
    data,
  })

  return (
    <div ref={ref}>
      <div
        data-testid={`project-row-${p.id}`}
        data-project-id={p.id}
        className={cn(
          'group flex items-center gap-1 rounded-control px-1.5 py-0.5 text-ui transition-[background-color,color,opacity] duration-[var(--duration-fast)] ease-ui',
          isChild && 'pl-5',
          isCur ? 'bg-selected text-accent font-semibold' : 'text-content hover:bg-hover',
          isDragSource && 'opacity-40 border border-dashed border-accent-stroke',
        )}
      >
        <button
          ref={handleRef}
          type="button"
          aria-label={tr('拖动排序')}
          onKeyDown={(e) => {
            if (e.key === 'ArrowUp' && index > 0) {
              e.preventDefault()
              ctx.onKeyboardNudge(p, -1)
            } else if (e.key === 'ArrowDown' && index + 1 < peerCount) {
              e.preventDefault()
              ctx.onKeyboardNudge(p, 1)
            }
          }}
          className={cn(HANDLE_CLS, 'group-hover:opacity-100')}
        >
          <GripVertical className="h-3.5 w-3.5" aria-hidden="true" />
        </button>

        {childIds.length > 0 && (
          <button
            type="button"
            data-dnd-no-drag="true"
            aria-expanded={expanded}
            aria-label={expanded ? tr('折叠子项目') : tr('展开子项目')}
            onClick={() => ctx.onToggleFold(p.id)}
            className={CHEVRON_CLS}
          >
            <ChevronRight
              className={cn(
                'h-3.5 w-3.5 transition-transform duration-[var(--duration-fast)] ease-ui',
                expanded && 'rotate-90',
              )}
              aria-hidden="true"
            />
          </button>
        )}

        <button
          type="button"
          aria-current={isCur ? 'page' : undefined}
          onClick={() => {
            if (ctx.isClickBlocked()) return
            navigateProject(p.id)
            ctx.onCloseMobile()
          }}
          className={ROW_HIT_CLS}
        >
          {isChild ? <span className="h-1.5 w-1.5 shrink-0 rounded-pill bg-content-tertiary" /> : <ProjectBadge project={p} />}
          <span className="truncate">{p.name}</span>
          {!isChild && p.pinned && <Pin className="h-3 w-3 shrink-0 text-content-tertiary" aria-hidden="true" />}
          {hasInflight && <span title={tr('正在处理…')} className="ml-auto h-2 w-2 shrink-0 rounded-pill bg-accent" />}
        </button>

        <Menu
          align="end"
          trigger={
            <button type="button" data-dnd-no-drag="true" aria-label={p.name + tr(' 的操作')} className={cn(MENU_CLS, 'group-hover:opacity-100')}>
              <Ellipsis className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          }
        >
          {!isChild && (
            <>
              <MenuItem icon={p.pinned ? <PinOff className="h-3.5 w-3.5" /> : <Pin className="h-3.5 w-3.5" />} onSelect={() => ctx.onTogglePin(p)}>
                {p.pinned ? tr('取消置顶') : tr('置顶')}
              </MenuItem>
              <MenuSubmenu icon={<FolderInput className="h-3.5 w-3.5" />} label={tr('移动到分类')}>
                {ctx.allCategories.map((cat) => {
                  const isCurrent = !p.pinned && currentGroup === cat
                  return (
                    <MenuItem
                      key={cat}
                      disabled={isCurrent}
                      trailing={isCurrent ? <Check className="h-3.5 w-3.5 text-accent" /> : undefined}
                      onSelect={() => ctx.onMoveToGroup(p, cat)}
                    >
                      {cat}
                    </MenuItem>
                  )
                })}
                {ctx.allCategories.length > 0 && <MenuSeparator />}
                <MenuItem
                  disabled={!p.pinned && currentGroup === ''}
                  trailing={!p.pinned && currentGroup === '' ? <Check className="h-3.5 w-3.5 text-accent" /> : undefined}
                  onSelect={() => ctx.onMoveToGroup(p, '')}
                >
                  {tr('未分类')}
                </MenuItem>
              </MenuSubmenu>
              <MenuSeparator />
            </>
          )}
          <MenuItem icon={<SquarePen className="h-3.5 w-3.5" />} onSelect={() => ctx.onEditProject(p)}>
            {tr('编辑项目')}
          </MenuItem>
          {!isChild && (
            <MenuItem icon={<Plus className="h-3.5 w-3.5" />} onSelect={() => ctx.onNewSubproject(p)}>
              {tr('新建子项目')}
            </MenuItem>
          )}
          <MenuItem
            icon={<Settings className="h-3.5 w-3.5" />}
            onSelect={() => {
              navigateProject(p.id, undefined, 'settings')
              ctx.onCloseMobile()
            }}
          >
            {tr('项目设置')}
          </MenuItem>
          <MenuSeparator />
          <MenuItem icon={<Archive className="h-3.5 w-3.5" />} danger onSelect={() => ctx.onArchiveProject(p)}>
            {tr('归档项目')}
          </MenuItem>
        </Menu>
      </div>

      {childIds.length > 0 && expanded && !(isDragging || isDropping) && (
        <div>
          {childIds.map((cid, cIdx) => {
            const child = ctx.projectById.get(cid)
            return child ? (
              <ProjectRowItem key={child.id} project={child} index={cIdx} peerCount={childIds.length} bucket={bucket} parentId={p.id} />
            ) : null
          })}
        </div>
      )}
    </div>
  )
}
