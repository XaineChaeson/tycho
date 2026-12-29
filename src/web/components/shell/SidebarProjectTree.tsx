import {
  DragDropProvider, DragOverlay,
  type DragEndEvent, type DragMoveEvent, type DragOverEvent, type DragStartEvent,
} from '@dnd-kit/react'
import { Feedback, PointerActivationConstraints, PointerSensor } from '@dnd-kit/dom'
import type { SortableTransition } from '@dnd-kit/dom/sortable'
import { arrayMove } from '@dnd-kit/helpers'
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { Project } from '../../../contracts/api.ts'
import { api } from '../../lib/api.ts'
import { useLocale } from '../../lib/i18n-react.ts'
import type { Route } from '../../lib/router.ts'
import { sessionStore } from '../../lib/store.ts'
import { toast } from '../ui/Toast.tsx'
import {
  DragOverlayPill, FlatGroupSection, PinnedSection, ProjectBadge, ProjectsHeaderBar,
  SortableGroupSection, TreeContext, type TreeCtx,
} from './SidebarProjectItems.tsx'
import {
  PINNED_BUCKET, applyFinalDropTarget, buildRootDiffUpdates, buildSidebarTreeModel,
  cloneModel, computeHoverStep, findRootBucket, groupFoldKey, moveRootProjectInModel, sameList,
  type ActiveDrag, type DragTargetData, type ProjectOrderUpdate, type ReverseGuard,
  type SidebarTreeModel,
} from './sidebar-tree-model.ts'

export { ProjectBadge }

const DND_EASING = 'cubic-bezier(0.16, 1, 0.3, 1)'
const DND_DURATION = 200
const AUTO_EXPAND_MS = 450

const POINTER_SENSOR = PointerSensor.configure({
  activatorElements: (source) => [source.element ?? source.handle],
  activationConstraints: (event) =>
    event.pointerType === 'touch'
      ? [new PointerActivationConstraints.Delay({ value: 220, tolerance: 6 })]
      : [new PointerActivationConstraints.Distance({ value: 7 })],
  preventActivation: (event) => {
    const target = event.target instanceof Element ? event.target : null
    if (!target) return true
    return Boolean(target.closest('[data-dnd-no-drag="true"], input, textarea, select, [contenteditable="true"]'))
  },
})
const DND_SENSORS = (defaults: any[]) => [...defaults, POINTER_SENSOR]

function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-reduced-motion: reduce)').matches
      : false,
  )
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)')
    const onChange = () => setReduced(mq.matches)
    mq.addEventListener('change', onChange)
    return () => mq.removeEventListener('change', onChange)
  }, [])
  return reduced
}

export type SidebarProjectTreeProps = {
  visible: Project[]
  projectGroupOrder?: string[]
  route: Route
  activeProjectId?: string
  inflightProjects: Set<string>
  folds: Record<string, boolean>
  headerAction: ReactNode
  archivedSlot?: ReactNode
  onToggleFold: (key: string) => void
  onExpandFold: (key: string) => void
  onCloseMobile: () => void
  onEditProject: (project: Project) => void
  onNewSubproject: (parent: Project) => void
  onNewProjectInGroup: (group: string) => void
  onArchiveProject: (project: Project) => void
  onRenameGroup: (name: string) => void
  onDissolveGroup: (name: string) => void
}

export function SidebarProjectTree(props: SidebarProjectTreeProps) {
  const { visible, projectGroupOrder, route, activeProjectId, inflightProjects, folds, headerAction, archivedSlot } = props
  const { onToggleFold, onExpandFold, onCloseMobile, onEditProject, onNewSubproject } = props
  const { onNewProjectInGroup, onArchiveProject, onRenameGroup, onDissolveGroup } = props
  const { tr } = useLocale()
  const reducedMotion = usePrefersReducedMotion()

  const projectById = useMemo(() => new Map(visible.map((p) => [p.id, p])), [visible])
  const serverModel = useMemo(() => buildSidebarTreeModel(visible, projectGroupOrder), [visible, projectGroupOrder])

  const [draftModel, setDraftModel] = useState<SidebarTreeModel | null>(null)
  const [pendingModel, setPendingModel] = useState<SidebarTreeModel | null>(null)
  const [activeDrag, setActiveDrag] = useState<ActiveDrag | null>(null)
  const [overBucket, setOverBucket] = useState<string | null>(null)

  const initialModelRef = useRef<SidebarTreeModel | null>(null)
  const draftModelRef = useRef<SidebarTreeModel | null>(null)
  const activeDragRef = useRef<ActiveDrag | null>(null)
  const reverseGuardRef = useRef<ReverseGuard | null>(null)
  const autoExpandTimerRef = useRef<number | null>(null)
  const autoExpandGroupRef = useRef<string | null>(null)
  const justDraggedUntilRef = useRef(0)
  const commitSeqRef = useRef(0)

  const model = draftModel ?? pendingModel ?? serverModel
  draftModelRef.current = draftModel
  activeDragRef.current = activeDrag

  const clearAutoExpand = useCallback(() => {
    if (autoExpandTimerRef.current !== null) {
      window.clearTimeout(autoExpandTimerRef.current)
      autoExpandTimerRef.current = null
    }
    autoExpandGroupRef.current = null
  }, [])
  useEffect(() => clearAutoExpand, [clearAutoExpand])

  const sortableTransition = useMemo<SortableTransition | null>(
    () => (reducedMotion ? null : { duration: DND_DURATION, easing: DND_EASING }),
    [reducedMotion],
  )
  const dropAnimation = useMemo(
    () => (reducedMotion ? null : { duration: DND_DURATION, easing: DND_EASING }),
    [reducedMotion],
  )
  const dndPlugins = useMemo(
    () => (defaults: any[]) => [...defaults, Feedback.configure({ dropAnimation })],
    [dropAnimation],
  )

  const commitReorder = useCallback(
    async (
      nextModel: SidebarTreeModel,
      payload: { groupOrder?: string[]; projects?: ProjectOrderUpdate[] },
      successToast?: string,
    ) => {
      const seq = ++commitSeqRef.current
      setPendingModel(nextModel)
      try {
        await api('/api/projects/reorder', payload)
        await sessionStore.refresh()
        if (commitSeqRef.current === seq) setPendingModel(null)
        if (successToast) toast({ title: successToast, tone: 'success' })
      } catch (err) {
        if (commitSeqRef.current === seq) setPendingModel(null)
        toast(err as Error)
      }
    },
    [],
  )

  const handleMoveGroup = useCallback(
    (groupKey: string, delta: -1 | 1) => {
      if (activeDragRef.current) return
      const idx = model.groupOrder.indexOf(groupKey)
      const nextIdx = idx + delta
      if (idx < 0 || nextIdx < 0 || nextIdx >= model.groupOrder.length) return
      const nextOrder = arrayMove(model.groupOrder, idx, nextIdx)
      void commitReorder({ ...cloneModel(model), groupOrder: nextOrder }, { groupOrder: nextOrder })
    },
    [model, commitReorder],
  )

  const handleTogglePin = useCallback(
    (project: Project) => {
      if (project.parent) return
      const dst = !project.pinned ? PINNED_BUCKET : (project.group ?? '').trim()
      const dstLen = dst === PINNED_BUCKET ? model.pinnedIds.length : (model.groupItems[dst] ?? []).length
      const nextModel = moveRootProjectInModel(model, project.id, dst, dstLen)
      const updates = buildRootDiffUpdates(model, nextModel)
      if (updates.length) void commitReorder(nextModel, { projects: updates })
    },
    [model, commitReorder],
  )

  const handleMoveProjectToGroup = useCallback(
    (project: Project, targetGroup: string) => {
      if (project.parent) return
      const clean = targetGroup.trim()
      if (!project.pinned && (project.group ?? '').trim() === clean) return
      const nextModel = moveRootProjectInModel(model, project.id, clean, (model.groupItems[clean] ?? []).length)
      const updates = buildRootDiffUpdates(model, nextModel)
      if (updates.length) {
        const label = clean || tr('未分类')
        void commitReorder(nextModel, { projects: updates }, tr('已移动「{0}」至「{1}」', project.name, label))
      }
    },
    [model, commitReorder, tr],
  )

  const handleKeyboardNudge = useCallback(
    (project: Project, delta: -1 | 1) => {
      if (activeDragRef.current) return
      if (project.parent && model.childrenByParent[project.parent]) {
        const siblings = model.childrenByParent[project.parent]!
        const idx = siblings.indexOf(project.id)
        const nextIdx = idx + delta
        if (idx < 0 || nextIdx < 0 || nextIdx >= siblings.length) return
        const reordered = arrayMove(siblings, idx, nextIdx)
        const nextModel = cloneModel(model)
        nextModel.childrenByParent[project.parent] = reordered
        void commitReorder(nextModel, { projects: reordered.map((id, order) => ({ id, order })) })
        return
      }
      const bucket = findRootBucket(model, project.id)
      if (bucket === null) return
      const list = bucket === PINNED_BUCKET ? model.pinnedIds : (model.groupItems[bucket] ?? [])
      const idx = list.indexOf(project.id)
      const nextIdx = idx + delta
      if (idx < 0 || nextIdx < 0 || nextIdx >= list.length) return
      const nextModel = moveRootProjectInModel(model, project.id, bucket, nextIdx)
      const updates = buildRootDiffUpdates(model, nextModel)
      if (updates.length) void commitReorder(nextModel, { projects: updates })
    },
    [model, commitReorder],
  )

  const scheduleAutoExpand = useCallback(
    (groupKey: string) => {
      if (autoExpandGroupRef.current === groupKey && autoExpandTimerRef.current !== null) return
      clearAutoExpand()
      autoExpandGroupRef.current = groupKey
      autoExpandTimerRef.current = window.setTimeout(() => {
        autoExpandTimerRef.current = null
        autoExpandGroupRef.current = null
        onExpandFold(groupFoldKey(groupKey))
      }, AUTO_EXPAND_MS)
    },
    [clearAutoExpand, onExpandFold],
  )

  const applyHover = useCallback(
    (event: DragOverEvent | DragMoveEvent, isMoveOnly: boolean) => {
      const drag = activeDragRef.current
      const current = draftModelRef.current
      if (!drag || !current) return
      const { target, position } = event.operation
      if (!target) {
        if (!isMoveOnly) {
          clearAutoExpand()
          setOverBucket(null)
        }
        return
      }
      const data = target.data as DragTargetData | undefined
      if (!data) return

      const step = computeHoverStep({
        drag,
        current,
        targetId: String(target.id),
        data,
        dragY: position.current.y,
        rect: target.shape?.boundingRectangle,
        guard: reverseGuardRef.current,
        isMoveOnly,
      })
      reverseGuardRef.current = step.guard
      if (step.overBucket !== undefined) setOverBucket(step.overBucket)
      if (step.expandGroup !== undefined) scheduleAutoExpand(step.expandGroup)
      else if (step.clearExpand) clearAutoExpand()
      if (step.changed) {
        draftModelRef.current = step.model
        setDraftModel(step.model)
      }
    },
    [clearAutoExpand, scheduleAutoExpand],
  )

  const handleDragStart = useCallback(
    (event: DragStartEvent) => {
      const data = event.operation.source?.data as DragTargetData | undefined
      if (!data) return
      const snap = cloneModel(model)
      initialModelRef.current = snap
      draftModelRef.current = snap
      reverseGuardRef.current = null
      clearAutoExpand()
      setDraftModel(snap)

      const drag: ActiveDrag | null =
        data.kind === 'group'
          ? { kind: 'group', groupKey: data.groupKey }
          : data.kind === 'root-project'
            ? {
                kind: 'root-project',
                projectId: data.projectId,
                originBucket: findRootBucket(snap, data.projectId) ?? data.bucket,
              }
            : data.kind === 'child-project'
              ? { kind: 'child-project', projectId: data.projectId, parentId: data.parentId }
              : null
      if (drag) {
        activeDragRef.current = drag
        setActiveDrag(drag)
      }
    },
    [model, clearAutoExpand],
  )

  const handleDragEnd = useCallback(
    (event: DragEndEvent) => {
      clearAutoExpand()
      reverseGuardRef.current = null
      justDraggedUntilRef.current = performance.now() + 80

      const drag = activeDragRef.current
      const initial = initialModelRef.current
      const draft = draftModelRef.current
      activeDragRef.current = null
      initialModelRef.current = null
      draftModelRef.current = null
      setActiveDrag(null)
      setOverBucket(null)
      setDraftModel(null)

      if (!drag || !initial || !draft || event.canceled || event.operation.canceled) return
      const targetData = event.operation.target?.data as DragTargetData | undefined
      const finalModel = applyFinalDropTarget(draft, drag, targetData)

      if (drag.kind === 'group') {
        if (!sameList(initial.groupOrder, finalModel.groupOrder)) {
          void commitReorder(finalModel, { groupOrder: finalModel.groupOrder })
        }
        return
      }
      if (drag.kind === 'child-project') {
        const before = initial.childrenByParent[drag.parentId] ?? []
        const after = finalModel.childrenByParent[drag.parentId] ?? []
        if (!sameList(before, after)) {
          void commitReorder(finalModel, { projects: after.map((id, order) => ({ id, order })) })
        }
        return
      }

      const updates = buildRootDiffUpdates(initial, finalModel)
      if (updates.length) void commitReorder(finalModel, { projects: updates })
    },
    [clearAutoExpand, commitReorder],
  )

  const isDraggingRoot = activeDrag?.kind === 'root-project'
  const showPinnedSection = model.pinnedIds.length > 0
  const showHeaderPinZone = !showPinnedSection && isDraggingRoot
  const isPinnedMagnetic = isDraggingRoot && overBucket === PINNED_BUCKET && activeDrag?.originBucket !== PINNED_BUCKET
  const displayGroupOrder = useMemo(() => {
    if (isDraggingRoot && !model.groupOrder.includes('') && model.groupOrder.length > 0) {
      return [...model.groupOrder, '']
    }
    return model.groupOrder
  }, [isDraggingRoot, model.groupOrder])

  const allCategories = useMemo(() => model.groupOrder.filter((g) => g.length > 0), [model.groupOrder])
  const isClickBlocked = useCallback(() => performance.now() < justDraggedUntilRef.current, [])

  const ctx: TreeCtx = {
    projectById,
    childrenByParent: model.childrenByParent,
    route,
    activeProjectId,
    inflightProjects,
    folds,
    allCategories,
    sortableTransition,
    isClickBlocked,
    onToggleFold,
    onCloseMobile,
    onMoveGroup: handleMoveGroup,
    onNewProjectInGroup,
    onRenameGroup,
    onDissolveGroup,
    onTogglePin: handleTogglePin,
    onMoveToGroup: handleMoveProjectToGroup,
    onEditProject,
    onNewSubproject,
    onArchiveProject,
    onKeyboardNudge: handleKeyboardNudge,
  }

  return (
    <TreeContext.Provider value={ctx}>
      <DragDropProvider
        plugins={dndPlugins}
        sensors={DND_SENSORS}
        onDragStart={handleDragStart}
        onDragOver={(e) => applyHover(e, false)}
        onDragMove={(e) => applyHover(e, true)}
        onDragEnd={handleDragEnd}
      >
        <ProjectsHeaderBar
          showPinZone={showHeaderPinZone}
          isMagnetic={isPinnedMagnetic}
          headerAction={headerAction}
        />

        <nav aria-label={tr('项目')} className="flex-1 overflow-y-auto px-2 pb-2">
          {showPinnedSection && (
            <PinnedSection pinnedIds={model.pinnedIds} isMagnetic={isPinnedMagnetic} />
          )}

          {displayGroupOrder.map((grp, groupIndex) => {
            const itemIds = model.groupItems[grp] ?? []
            const showHeader = displayGroupOrder.length > 1 || Boolean(grp) || model.pinnedIds.length > 0
            const key = groupFoldKey(grp)
            const isMagnetic = isDraggingRoot && overBucket === grp && activeDrag?.originBucket !== grp
            if (!showHeader) {
              return <FlatGroupSection key={key} groupKey={grp} itemIds={itemIds} isMagnetic={isMagnetic} />
            }
            return (
              <SortableGroupSection
                key={key}
                groupKey={grp}
                groupIndex={groupIndex}
                groupCount={displayGroupOrder.length}
                itemIds={itemIds}
                isOpen={folds[key] !== true}
                isMagnetic={isMagnetic}
              />
            )
          })}

          {archivedSlot}
        </nav>

        <DragOverlay dropAnimation={dropAnimation} style={{ height: 'auto', maxHeight: 'none' }} className="z-[var(--z-popover)]">
          {(source) => {
            const data = source.data as DragTargetData | undefined
            const overlayDrag: ActiveDrag | null =
              activeDrag ??
              (data?.kind === 'group'
                ? { kind: 'group', groupKey: data.groupKey }
                : data?.kind === 'root-project'
                  ? { kind: 'root-project', projectId: data.projectId, originBucket: data.bucket }
                  : data?.kind === 'child-project'
                    ? { kind: 'child-project', projectId: data.projectId, parentId: data.parentId }
                    : null)
            return overlayDrag ? (
              <DragOverlayPill activeDrag={overlayDrag} projectById={projectById} model={model} />
            ) : null
          }}
        </DragOverlay>
      </DragDropProvider>
    </TreeContext.Provider>
  )
}
