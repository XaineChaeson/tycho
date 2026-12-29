import { arrayMove } from '@dnd-kit/helpers'
import type { Project } from '../../../contracts/api.ts'

export const PINNED_BUCKET = '__pinned__'
export const GROUPS_GROUP = '__groups__'

export const groupFoldKey = (grp: string) => `g:${grp || '__default'}`
export const groupSortableId = (grp: string) => `grp:${encodeURIComponent(grp)}`
export const catHeaderId = (grp: string) => `cat-hdr:${encodeURIComponent(grp)}`
export const catBodyId = (grp: string) => `cat-body:${encodeURIComponent(grp)}`
export const projectSortableId = (id: string) => `proj:${id}`
export const childTypeFor = (parentId: string) => `child-project:${parentId}`
export const childGroupFor = (parentId: string) => `parent:${parentId}`

export type ProjectOrderUpdate = {
  id: string
  group?: string
  order: number
  pinned?: boolean
}

export type SidebarTreeModel = {
  pinnedIds: string[]
  groupOrder: string[]
  groupItems: Record<string, string[]>
  childrenByParent: Record<string, string[]>
}

export type ActiveDrag =
  | { kind: 'group'; groupKey: string }
  | { kind: 'root-project'; projectId: string; originBucket: string }
  | { kind: 'child-project'; projectId: string; parentId: string }

export type DragTargetData =
  | { kind: 'group'; groupKey: string }
  | { kind: 'root-project'; projectId: string; bucket: string }
  | { kind: 'child-project'; projectId: string; parentId: string }
  | { kind: 'category-header'; groupKey: string; collapsed: boolean }
  | { kind: 'category-body'; groupKey: string }
  | { kind: 'pinned-zone' }

export type ReverseGuard = { targetId: string; direction: 'down' | 'up' }

export function buildSidebarTreeModel(visible: Project[], serverGroupOrder?: string[]): SidebarTreeModel {
  const visibleIds = new Set(visible.map((p) => p.id))
  const pinnedIds: string[] = []
  const grouped = new Map<string, string[]>()
  const childrenByParent: Record<string, string[]> = {}

  for (const p of visible) {
    if (p.parent && visibleIds.has(p.parent)) {
      ;(childrenByParent[p.parent] ??= []).push(p.id)
    } else if (p.pinned) {
      pinnedIds.push(p.id)
    } else {
      const key = (p.group ?? '').trim()
      const list = grouped.get(key) ?? []
      list.push(p.id)
      grouped.set(key, list)
    }
  }

  const order: string[] = []
  const seen = new Set<string>()
  const pushUnique = (k: string) => {
    if (!seen.has(k)) {
      seen.add(k)
      order.push(k)
    }
  }

  const rawServer = Array.isArray(serverGroupOrder) ? serverGroupOrder : []
  const hasNamed =
    rawServer.some((g) => typeof g === 'string' && g.trim().length > 0) ||
    [...grouped.keys()].some((k) => k.length > 0)

  for (const raw of rawServer) {
    if (typeof raw !== 'string') continue
    const k = raw.trim()
    if (k === '' && !grouped.has('') && !hasNamed && pinnedIds.length === 0) continue
    pushUnique(k)
  }

  const unlisted = [...grouped.keys()].filter((k) => k !== '' && !seen.has(k))
  if (unlisted.length > 0) {
    const hasTrailingEmpty = order.length > 0 && order[order.length - 1] === ''
    const tail = hasTrailingEmpty ? order.pop()! : undefined
    for (const k of unlisted) pushUnique(k)
    if (tail !== undefined) order.push(tail)
  }
  if (grouped.has('') && !seen.has('')) pushUnique('')

  const groupItems: Record<string, string[]> = {}
  for (const k of order) groupItems[k] = [...(grouped.get(k) ?? [])]
  return { pinnedIds, groupOrder: order, groupItems, childrenByParent }
}

export function findRootBucket(model: SidebarTreeModel, projectId: string): string | null {
  if (model.pinnedIds.includes(projectId)) return PINNED_BUCKET
  for (const grp of model.groupOrder) {
    if ((model.groupItems[grp] ?? []).includes(projectId)) return grp
  }
  return null
}

export function cloneModel(model: SidebarTreeModel): SidebarTreeModel {
  const groupItems: Record<string, string[]> = {}
  for (const [k, v] of Object.entries(model.groupItems)) groupItems[k] = [...v]
  const childrenByParent: Record<string, string[]> = {}
  for (const [k, v] of Object.entries(model.childrenByParent)) childrenByParent[k] = [...v]
  return {
    pinnedIds: [...model.pinnedIds],
    groupOrder: [...model.groupOrder],
    groupItems,
    childrenByParent,
  }
}

export function moveRootProjectInModel(
  model: SidebarTreeModel,
  projectId: string,
  targetBucket: string,
  targetIndex: number,
): SidebarTreeModel {
  const sourceBucket = findRootBucket(model, projectId)
  if (sourceBucket === null) return model
  const next = cloneModel(model)
  const srcList = sourceBucket === PINNED_BUCKET ? next.pinnedIds : (next.groupItems[sourceBucket] ?? [])
  const fromIdx = srcList.indexOf(projectId)
  if (fromIdx < 0) return model

  if (sourceBucket === targetBucket) {
    const clamped = Math.max(0, Math.min(srcList.length - 1, targetIndex))
    if (fromIdx === clamped) return model
    const moved = arrayMove(srcList, fromIdx, clamped)
    if (sourceBucket === PINNED_BUCKET) next.pinnedIds = moved
    else next.groupItems[sourceBucket] = moved
    return next
  }

  srcList.splice(fromIdx, 1)
  if (sourceBucket !== PINNED_BUCKET) next.groupItems[sourceBucket] = srcList
  if (targetBucket === PINNED_BUCKET) {
    next.pinnedIds.splice(Math.max(0, Math.min(next.pinnedIds.length, targetIndex)), 0, projectId)
  } else {
    if (!next.groupOrder.includes(targetBucket)) {
      next.groupOrder.push(targetBucket)
      next.groupItems[targetBucket] = []
    }
    const dstList = next.groupItems[targetBucket] ?? []
    dstList.splice(Math.max(0, Math.min(dstList.length, targetIndex)), 0, projectId)
    next.groupItems[targetBucket] = dstList
  }
  return next
}

export const sameList = (a: string[], b: string[]) => a.length === b.length && a.every((v, i) => v === b[i])

export function buildRootDiffUpdates(initial: SidebarTreeModel, final: SidebarTreeModel): ProjectOrderUpdate[] {
  const updates: ProjectOrderUpdate[] = []
  if (!sameList(initial.pinnedIds, final.pinnedIds)) {
    final.pinnedIds.forEach((id, order) => updates.push({ id, order, pinned: true }))
  }
  for (const grp of new Set([...initial.groupOrder, ...final.groupOrder])) {
    const before = initial.groupItems[grp] ?? []
    const after = final.groupItems[grp] ?? []
    if (!sameList(before, after)) {
      after.forEach((id, order) => updates.push({ id, order, group: grp, pinned: false }))
    }
  }
  return updates
}

function isReverseBlocked(
  guard: ReverseGuard | null,
  targetId: string,
  movingDown: boolean,
  dragY: number,
  rect: { top: number; bottom: number } | undefined,
): boolean {
  if (!guard || guard.targetId !== targetId || !rect) return false
  const isReverse = (guard.direction === 'down' && !movingDown) || (guard.direction === 'up' && movingDown)
  if (!isReverse) return false
  return guard.direction === 'down' ? dragY > rect.top + 30 : dragY < rect.bottom - 30
}

export type HoverStepResult = {
  model: SidebarTreeModel
  changed: boolean
  guard: ReverseGuard | null
  overBucket?: string | null
  expandGroup?: string
  clearExpand?: boolean
}

export function computeHoverStep(params: {
  drag: ActiveDrag
  current: SidebarTreeModel
  targetId: string
  data: DragTargetData
  dragY: number
  rect?: { top: number; bottom: number; height: number }
  guard: ReverseGuard | null
  isMoveOnly: boolean
}): HoverStepResult {
  const { drag, current, targetId, data, dragY, rect, guard, isMoveOnly } = params

  if (drag.kind === 'group') {
    if (data.kind !== 'group' || data.groupKey === drag.groupKey) {
      return { model: current, changed: false, guard }
    }
    const fromIdx = current.groupOrder.indexOf(drag.groupKey)
    const toIdx = current.groupOrder.indexOf(data.groupKey)
    if (fromIdx < 0 || toIdx < 0 || fromIdx === toIdx) return { model: current, changed: false, guard }
    const movingDown = fromIdx < toIdx
    if (isReverseBlocked(guard, targetId, movingDown, dragY, rect)) {
      return { model: current, changed: false, guard }
    }
    return {
      model: { ...cloneModel(current), groupOrder: arrayMove(current.groupOrder, fromIdx, toIdx) },
      changed: true,
      guard: { targetId, direction: movingDown ? 'down' : 'up' },
    }
  }

  if (drag.kind === 'child-project') {
    if (data.kind !== 'child-project' || data.parentId !== drag.parentId || data.projectId === drag.projectId) {
      return { model: current, changed: false, guard }
    }
    const siblings = current.childrenByParent[drag.parentId] ?? []
    const fromIdx = siblings.indexOf(drag.projectId)
    const toIdx = siblings.indexOf(data.projectId)
    if (fromIdx < 0 || toIdx < 0 || fromIdx === toIdx) return { model: current, changed: false, guard }
    const next = cloneModel(current)
    next.childrenByParent[drag.parentId] = arrayMove(siblings, fromIdx, toIdx)
    return { model: next, changed: true, guard }
  }

  if (data.kind === 'category-header') {
    if (data.collapsed) {
      return { model: current, changed: false, guard, overBucket: data.groupKey, expandGroup: data.groupKey }
    }
    if (isMoveOnly || findRootBucket(current, drag.projectId) === data.groupKey) {
      return { model: current, changed: false, guard, overBucket: data.groupKey, clearExpand: true }
    }
    const next = moveRootProjectInModel(current, drag.projectId, data.groupKey, 0)
    return { model: next, changed: next !== current, guard, overBucket: data.groupKey, clearExpand: true }
  }

  if (data.kind === 'category-body' || data.kind === 'pinned-zone') {
    const dst = data.kind === 'pinned-zone' ? PINNED_BUCKET : data.groupKey
    if (isMoveOnly || findRootBucket(current, drag.projectId) === dst) {
      return { model: current, changed: false, guard, overBucket: dst, clearExpand: true }
    }
    const dstLen = dst === PINNED_BUCKET ? current.pinnedIds.length : (current.groupItems[dst] ?? []).length
    const next = moveRootProjectInModel(current, drag.projectId, dst, dstLen)
    return { model: next, changed: next !== current, guard, overBucket: dst, clearExpand: true }
  }

  if (data.kind === 'root-project') {
    if (data.projectId === drag.projectId) {
      return { model: current, changed: false, guard, overBucket: data.bucket, clearExpand: true }
    }
    const srcBucket = findRootBucket(current, drag.projectId)
    const dstList = data.bucket === PINNED_BUCKET ? current.pinnedIds : (current.groupItems[data.bucket] ?? [])
    const toIdx = dstList.indexOf(data.projectId)
    if (srcBucket === null || toIdx < 0) {
      return { model: current, changed: false, guard, overBucket: data.bucket, clearExpand: true }
    }
    if (srcBucket === data.bucket) {
      const fromIdx = dstList.indexOf(drag.projectId)
      if (fromIdx < 0 || fromIdx === toIdx) {
        return { model: current, changed: false, guard, overBucket: data.bucket, clearExpand: true }
      }
      const movingDown = fromIdx < toIdx
      if (isReverseBlocked(guard, targetId, movingDown, dragY, rect)) {
        return { model: current, changed: false, guard, overBucket: data.bucket, clearExpand: true }
      }
      const next = moveRootProjectInModel(current, drag.projectId, data.bucket, toIdx)
      return {
        model: next,
        changed: next !== current,
        guard: next !== current ? { targetId, direction: movingDown ? 'down' : 'up' } : guard,
        overBucket: data.bucket,
        clearExpand: true,
      }
    }
    if (isMoveOnly) {
      return { model: current, changed: false, guard, overBucket: data.bucket, clearExpand: true }
    }
    const belowCenter = rect ? dragY > rect.top + rect.height / 2 : false
    const next = moveRootProjectInModel(current, drag.projectId, data.bucket, toIdx + (belowCenter ? 1 : 0))
    return { model: next, changed: next !== current, guard: null, overBucket: data.bucket, clearExpand: true }
  }

  return { model: current, changed: false, guard, clearExpand: true }
}

export function applyFinalDropTarget(
  model: SidebarTreeModel,
  drag: ActiveDrag,
  targetData: DragTargetData | undefined,
): SidebarTreeModel {
  if (drag.kind !== 'root-project' || !targetData) return model
  const cur = findRootBucket(model, drag.projectId)
  if (targetData.kind === 'category-header' && cur !== targetData.groupKey) {
    return moveRootProjectInModel(model, drag.projectId, targetData.groupKey, 0)
  }
  if (targetData.kind === 'category-body' && cur !== targetData.groupKey) {
    const len = (model.groupItems[targetData.groupKey] ?? []).length
    return moveRootProjectInModel(model, drag.projectId, targetData.groupKey, len)
  }
  if (targetData.kind === 'pinned-zone' && cur !== PINNED_BUCKET) {
    return moveRootProjectInModel(model, drag.projectId, PINNED_BUCKET, model.pinnedIds.length)
  }
  return model
}
