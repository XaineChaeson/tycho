import type { Project } from '../contracts/api.ts'
import { Fault, ensure, required } from '../contracts/errors.ts'
import type { Store } from '../store/store.ts'

export const PROJECT_GROUP_ORDER_NS = 'ui'
export const PROJECT_GROUP_ORDER_KEY = 'project-group-order'
const MAX_GROUPS = 200
const MAX_GROUP_NAME_LEN = 120
const MAX_REORDER_ITEMS = 1000

export type ProjectOrderUpdate = {
  id: string
  group?: string
  order: number
  pinned?: boolean
}

export type ReorderProjectsPayload = {
  groupOrder?: string[]
  projects?: ProjectOrderUpdate[]
}

export type ReorderProjectsResult = {
  ok: true
  groupOrder: string[]
  updated: string[]
}

export type ProjectGroupMutationPayload =
  | { action: 'create'; name: string }
  | { action: 'rename'; name: string; nextName: string }
  | { action: 'dissolve'; name: string }

export type ProjectGroupMutationResult =
  | { ok: true; action: 'create'; name: string; groupOrder: string[] }
  | { ok: true; action: 'rename'; name: string; nextName: string; updatedProjects: number; groupOrder: string[] }
  | { ok: true; action: 'dissolve'; name: string; movedProjects: number; groupOrder: string[] }

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

export function normalizeGroupName(value: unknown): string {
  if (typeof value !== 'string') return ''
  return value.trim()
}

function sanitizeGroupOrder(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const entry of raw) {
    if (typeof entry !== 'string') continue
    const clean = entry.trim()
    if (clean.length > MAX_GROUP_NAME_LEN || seen.has(clean)) continue
    seen.add(clean)
    out.push(clean)
    if (out.length >= MAX_GROUPS) break
  }
  return out
}

function validateGroupOrderInput(raw: unknown): string[] {
  ensure(Array.isArray(raw) && raw.length <= MAX_GROUPS, '分类排序列表无效', 400, 'INVALID_REORDER')
  const seen = new Set<string>()
  const out: string[] = []
  for (const entry of raw) {
    ensure(typeof entry === 'string', '分类名称必须为字符串', 400, 'INVALID_GROUP_NAME')
    const clean = entry.trim()
    ensure(clean.length <= MAX_GROUP_NAME_LEN, '分类名称过长', 400, 'INVALID_GROUP_NAME')
    if (!seen.has(clean)) {
      seen.add(clean)
      out.push(clean)
    }
  }
  return out
}

function validateProjectOrderItems(raw: unknown): ProjectOrderUpdate[] {
  ensure(Array.isArray(raw) && raw.length <= MAX_REORDER_ITEMS, '项目排序列表无效', 400, 'INVALID_REORDER')
  const out: ProjectOrderUpdate[] = []
  for (const entry of raw) {
    ensure(isRecord(entry), '项目排序项格式无效', 400, 'INVALID_REORDER')
    const id = required(entry.id, '项目', 120).trim()
    const order = entry.order
    ensure(typeof order === 'number' && Number.isFinite(order), '排序序号无效', 400, 'INVALID_REORDER')
    let group: string | undefined
    if (entry.group !== undefined) {
      ensure(typeof entry.group === 'string', '分类名称必须为字符串', 400, 'INVALID_GROUP_NAME')
      group = entry.group.trim()
      ensure(group.length <= MAX_GROUP_NAME_LEN, '分类名称过长', 400, 'INVALID_GROUP_NAME')
    }
    let pinned: boolean | undefined
    if (entry.pinned !== undefined) {
      ensure(typeof entry.pinned === 'boolean', '置顶标记必须为布尔值', 400, 'INVALID_REORDER')
      pinned = entry.pinned
    }
    out.push({
      id,
      order,
      ...(group !== undefined ? { group } : {}),
      ...(pinned !== undefined ? { pinned } : {}),
    })
  }
  return out
}

function saveProjectGroupOrder(store: Store, order: string[]): string[] {
  const clean = sanitizeGroupOrder(order)
  store.putMeta(PROJECT_GROUP_ORDER_NS, PROJECT_GROUP_ORDER_KEY, clean)
  return clean
}

function collectKnownGroups(store: Store): Set<string> {
  const known = new Set<string>()
  for (const name of getProjectGroupOrder(store)) {
    if (name) known.add(name)
  }
  for (const project of store.listProjects()) {
    if (project.parent) continue
    const name = normalizeGroupName(project.group)
    if (name) known.add(name)
  }
  return known
}

/**
 * Returns the persisted independent top-level project category order.
 * Empty string `""` denotes the ungrouped (`未分类`) bucket.
 */
export function getProjectGroupOrder(store: Store): string[] {
  const raw = store.getMeta<unknown>(PROJECT_GROUP_ORDER_NS, PROJECT_GROUP_ORDER_KEY)
  return sanitizeGroupOrder(raw)
}

/**
 * Ensures `group` (or `""` for ungrouped) exists in `meta_kv['ui']['project-group-order']`.
 * New non-empty categories are inserted before trailing `""` when `""` is at the end,
 * otherwise appended to preserve explicit user placement of `未分类`.
 */
export function ensureGroupInOrder(store: Store, group: string | undefined): void {
  const name = normalizeGroupName(group)
  const order = getProjectGroupOrder(store)
  if (order.includes(name)) return
  const next = [...order]
  if (name !== '' && next.length > 0 && next[next.length - 1] === '') {
    next.splice(next.length - 1, 0, name)
  } else {
    next.push(name)
  }
  saveProjectGroupOrder(store, next)
}

/**
 * Atomically persists category order and/or project ordering, group assignment, and pin state.
 * Hierarchy safety: child projects (`parent` set) may ONLY update `order` within their parent.
 */
export function reorderProjects(store: Store, payload: unknown): ReorderProjectsResult {
  ensure(isRecord(payload), '排序请求格式无效', 400, 'INVALID_REORDER')
  const hasGroupOrder = payload.groupOrder !== undefined
  const hasProjects = payload.projects !== undefined
  ensure(hasGroupOrder || hasProjects, '缺少排序更新内容', 400, 'INVALID_REORDER')

  const nextGroupOrder = hasGroupOrder ? validateGroupOrderInput(payload.groupOrder) : undefined
  const projectUpdates = hasProjects ? validateProjectOrderItems(payload.projects) : undefined

  return store.write(() => {
    if (nextGroupOrder !== undefined) {
      saveProjectGroupOrder(store, nextGroupOrder)
    }

    const updated: string[] = []
    if (projectUpdates) {
      for (const item of projectUpdates) {
        const existing = store.needProject(item.id)
        const next: Project = { ...existing, order: item.order }

        if (existing.parent) {
          // Hierarchy safety: child projects can ONLY update order within their parent.
          delete next.pinned
          store.putProject(next)
          updated.push(next.id)
          continue
        }

        if (item.group !== undefined) {
          if (item.group === '') {
            delete next.group
          } else {
            next.group = item.group
          }
        }
        store.putProject(next)
        if (nextGroupOrder === undefined && item.group) {
          ensureGroupInOrder(store, next.group)
        }

        if (item.pinned === true) {
          store.putMeta('project-pinned', next.id, true)
        } else if (item.pinned === false) {
          store.removeMeta('project-pinned', next.id)
        }
        updated.push(next.id)
      }
    }

    return {
      ok: true as const,
      groupOrder: getProjectGroupOrder(store),
      updated,
    }
  })
}

/**
 * Atomically creates, renames, or dissolves a top-level project category.
 * Dissolving a category moves its projects to ungrouped (`group = undefined`) and NEVER deletes them.
 */
export function mutateProjectGroup(store: Store, payload: unknown): ProjectGroupMutationResult {
  ensure(isRecord(payload), '分类请求格式无效', 400, 'INVALID_GROUP_ACTION')
  const action = payload.action

  if (action === 'create') {
    const name = required(payload.name, '分类名称', MAX_GROUP_NAME_LEN).trim()
    ensure(name.length > 0, '分类名称不能为空', 400, 'INVALID_GROUP_NAME')
    return store.write(() => {
      const known = collectKnownGroups(store)
      ensure(!known.has(name), '分类已存在', 409, 'GROUP_EXISTS')
      ensureGroupInOrder(store, name)
      return {
        ok: true as const,
        action: 'create' as const,
        name,
        groupOrder: getProjectGroupOrder(store),
      }
    })
  }

  if (action === 'rename') {
    const name = required(payload.name, '原分类名称', MAX_GROUP_NAME_LEN).trim()
    const nextName = required(payload.nextName, '新分类名称', MAX_GROUP_NAME_LEN).trim()
    ensure(name.length > 0 && nextName.length > 0, '分类名称不能为空', 400, 'INVALID_GROUP_NAME')
    return store.write(() => {
      const known = collectKnownGroups(store)
      ensure(known.has(name), '分类不存在', 404, 'GROUP_NOT_FOUND')
      if (name === nextName) {
        return {
          ok: true as const,
          action: 'rename' as const,
          name,
          nextName,
          updatedProjects: 0,
          groupOrder: getProjectGroupOrder(store),
        }
      }
      ensure(!known.has(nextName), '目标分类已存在', 409, 'GROUP_EXISTS')

      let updatedProjects = 0
      for (const project of store.listProjects()) {
        if (project.parent) continue
        if (normalizeGroupName(project.group) === name) {
          store.putProject({ ...project, group: nextName })
          updatedProjects++
        }
      }

      const order = getProjectGroupOrder(store)
      const idx = order.indexOf(name)
      if (idx >= 0) {
        const replaced = [...order]
        replaced[idx] = nextName
        saveProjectGroupOrder(store, replaced)
      } else {
        ensureGroupInOrder(store, nextName)
      }

      return {
        ok: true as const,
        action: 'rename' as const,
        name,
        nextName,
        updatedProjects,
        groupOrder: getProjectGroupOrder(store),
      }
    })
  }

  if (action === 'dissolve') {
    const name = required(payload.name, '分类名称', MAX_GROUP_NAME_LEN).trim()
    ensure(name.length > 0, '不能解散未分类', 400, 'INVALID_GROUP_NAME')
    return store.write(() => {
      const known = collectKnownGroups(store)
      ensure(known.has(name), '分类不存在', 404, 'GROUP_NOT_FOUND')

      let movedProjects = 0
      for (const project of store.listProjects()) {
        if (project.parent) continue
        if (normalizeGroupName(project.group) === name) {
          const next: Project = { ...project }
          delete next.group
          store.putProject(next)
          movedProjects++
        }
      }

      const filtered = getProjectGroupOrder(store).filter((entry) => entry !== name)
      saveProjectGroupOrder(store, filtered)

      return {
        ok: true as const,
        action: 'dissolve' as const,
        name,
        movedProjects,
        groupOrder: getProjectGroupOrder(store),
      }
    })
  }

  throw new Fault('不支持的分类操作', 400, 'INVALID_GROUP_ACTION')
}
