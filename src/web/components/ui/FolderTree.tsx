import {
  expandAllFeature,
  hotkeysCoreFeature,
  selectionFeature,
  syncDataLoaderFeature,
} from '@headless-tree/core'
import { useTree } from '@headless-tree/react'
import { ChevronRight, FileText, Folder, FolderOpen } from 'lucide-react'
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useLocale } from '../../lib/i18n-react.ts'
import { cn } from './primitives.tsx'

export type FolderTreeItem = {
  id: string
  path: string
  label: string
  badge?: ReactNode
  icon?: ReactNode
  deprecated?: boolean
  meta?: string
}

export type FolderTreeProps = {
  items: ReadonlyArray<FolderTreeItem>
  activeId?: string | null
  onSelect: (item: FolderTreeItem) => void
  query?: string
  folderLabels?: Readonly<Record<string, string>>
  pinnedPaths?: ReadonlyArray<string>
  ariaLabel?: string
  emptyText?: string
  className?: string
}

type TreeNode = {
  id: string
  name: string
  isFolder: boolean
  children: string[]
  item?: FolderTreeItem
  ancestors: string[]
}

const ROOT_ID = '__tycho_tree_root__'
const dirId = (dirPath: string) => `dir:${dirPath}`

function buildFolderTree(
  items: ReadonlyArray<FolderTreeItem>,
  query: string,
  folderLabels?: Readonly<Record<string, string>>,
  pinnedPaths?: ReadonlyArray<string>,
) {
  const q = query.trim().toLowerCase()
  const pinOrder = new Map((pinnedPaths ?? []).map((p, i) => [p.toLowerCase(), i]))
  const resolveFolderLabel = (folderPath: string, seg: string) =>
    folderLabels?.[folderPath] ?? folderLabels?.[seg] ?? seg

  const filtered = q
    ? items.filter((it) => {
        if (
          it.label.toLowerCase().includes(q) ||
          it.path.toLowerCase().includes(q) ||
          Boolean(it.meta && it.meta.toLowerCase().includes(q))
        ) return true
        if (!folderLabels) return false
        const parts = it.path.replaceAll('\\', '/').split('/').filter(Boolean)
        for (let i = 0; i < parts.length - 1; i++) {
          const fp = parts.slice(0, i + 1).join('/')
          if (resolveFolderLabel(fp, parts[i]!).toLowerCase().includes(q)) return true
        }
        return false
      })
    : items

  const nodes = new Map<string, TreeNode>()
  nodes.set(ROOT_ID, { id: ROOT_ID, name: '', isFolder: true, children: [], ancestors: [] })

  const childSets = new Map<string, Set<string>>()
  const link = (parentId: string, childId: string) => {
    let set = childSets.get(parentId)
    if (!set) {
      set = new Set()
      childSets.set(parentId, set)
    }
    set.add(childId)
  }

  const allFolderIds: string[] = []
  for (const item of filtered) {
    const cleanPath = item.path.replaceAll('\\', '/').replace(/^\/+|\/+$/g, '')
    const parts = cleanPath ? cleanPath.split('/').filter(Boolean) : [item.label || item.id]
    let parentId = ROOT_ID
    const ancestors: string[] = []
    for (let i = 0; i < parts.length - 1; i++) {
      const folderPath = parts.slice(0, i + 1).join('/')
      const fid = dirId(folderPath)
      if (!nodes.has(fid)) {
        nodes.set(fid, {
          id: fid,
          name: resolveFolderLabel(folderPath, parts[i]!),
          isFolder: true,
          children: [],
          ancestors: [...ancestors],
        })
        allFolderIds.push(fid)
      }
      link(parentId, fid)
      ancestors.push(fid)
      parentId = fid
    }
    nodes.set(item.id, {
      id: item.id,
      name: item.label || parts[parts.length - 1] || item.id,
      isFolder: false,
      children: [],
      item,
      ancestors,
    })
    link(parentId, item.id)
  }

  for (const [parentId, set] of childSets) {
    const parent = nodes.get(parentId)
    if (!parent) continue
    parent.children = [...set].sort((a, b) => {
      const na = nodes.get(a)!
      const nb = nodes.get(b)!
      const pa = !na.isFolder && na.item ? pinOrder.get(na.item.path.toLowerCase()) : undefined
      const pb = !nb.isFolder && nb.item ? pinOrder.get(nb.item.path.toLowerCase()) : undefined
      if (pa !== undefined || pb !== undefined) {
        if (pa !== undefined && pb !== undefined) return pa - pb
        return pa !== undefined ? -1 : 1
      }
      if (na.isFolder !== nb.isFolder) return na.isFolder ? -1 : 1
      return na.name.localeCompare(nb.name, undefined, { numeric: true, sensitivity: 'base' })
    })
  }

  return { nodes, allFolderIds, count: filtered.length }
}

/**
 * Strictly lazy-only `@headless-tree/react` hierarchical folder tree.
 * Import via `React.lazy(() => import('../ui/FolderTree.tsx'))`; NEVER re-export from `ui/index.ts`.
 */
export function FolderTree({
  items,
  activeId,
  onSelect,
  query = '',
  folderLabels,
  pinnedPaths,
  ariaLabel,
  emptyText,
  className,
}: FolderTreeProps) {
  const { tr } = useLocale()
  const graph = useMemo(
    () => buildFolderTree(items, query, folderLabels, pinnedPaths),
    [items, query, folderLabels, pinnedPaths],
  )
  const graphRef = useRef(graph)
  graphRef.current = graph
  const selectRef = useRef(onSelect)
  selectRef.current = onSelect

  const [expandedItems, setExpandedItems] = useState<string[]>(() => {
    const active = activeId ? graph.nodes.get(activeId) : undefined
    return active ? active.ancestors : graph.allFolderIds.slice(0, 6)
  })
  const [focusedItem, setFocusedItem] = useState<string | null>(activeId ?? null)

  // Auto-expand matching folders during search, or ancestor folders when active item changes.
  useEffect(() => {
    if (query.trim()) {
      setExpandedItems(graph.allFolderIds)
      return
    }
    if (!activeId) return
    const node = graph.nodes.get(activeId)
    if (!node?.ancestors.length) return
    setExpandedItems((prev) => {
      const next = new Set(prev)
      let changed = false
      for (const anc of node.ancestors) {
        if (!next.has(anc)) {
          next.add(anc)
          changed = true
        }
      }
      return changed ? [...next] : prev
    })
  }, [activeId, query, graph])

  const tree = useTree<TreeNode>({
    rootItemId: ROOT_ID,
    state: {
      expandedItems,
      focusedItem,
      selectedItems: activeId ? [activeId] : [],
    },
    setExpandedItems,
    setFocusedItem,
    getItemName: (item) => item.getItemData()?.name ?? '',
    isItemFolder: (item) => Boolean(item.getItemData()?.isFolder),
    dataLoader: {
      getItem: (id) =>
        graphRef.current.nodes.get(id) ?? { id, name: '', isFolder: false, children: [], ancestors: [] },
      getChildren: (id) => graphRef.current.nodes.get(id)?.children ?? [],
    },
    onPrimaryAction: (item) => {
      const data = item.getItemData()
      if (!data || data.isFolder || !data.item) return
      selectRef.current(data.item)
    },
    hotkeys: {
      customActivateEnter: {
        hotkey: 'Enter',
        preventDefault: true,
        handler: (_e, treeInst) => {
          const item = treeInst.getFocusedItem()
          if (!item) return
          if (item.isFolder()) {
            if (item.isExpanded()) item.collapse()
            else item.expand()
          } else {
            item.primaryAction()
          }
        },
      },
      customActivateSpace: {
        hotkey: 'Space',
        preventDefault: true,
        handler: (_e, treeInst) => {
          const item = treeInst.getFocusedItem()
          if (!item) return
          if (item.isFolder()) {
            if (item.isExpanded()) item.collapse()
            else item.expand()
          } else {
            item.primaryAction()
          }
        },
      },
    },
    features: [syncDataLoaderFeature, selectionFeature, hotkeysCoreFeature, expandAllFeature],
  })

  useEffect(() => {
    tree.rebuildTree()
  }, [tree, graph, expandedItems])

  if (graph.count === 0) {
    return (
      <div className={cn('px-3 py-6 text-center text-caption text-content-secondary', className)}>
        {emptyText || tr('没有匹配结果')}
      </div>
    )
  }

  const rendered = tree.getItems()

  return (
    <div
      {...tree.getContainerProps(ariaLabel || tr('目录树'))}
      className={cn('flex flex-col gap-0.5 outline-none', className)}
    >
      {rendered.map((item) => {
        const data = item.getItemData()
        if (!data) return null
        const level = item.getItemMeta().level
        const expanded = item.isExpanded()
        const isActive = !data.isFolder && activeId === data.id
        const itemProps = item.getProps()

        return (
          <div
            {...itemProps}
            key={item.getKey()}
            title={data.isFolder ? data.name : (data.item?.meta || data.item?.path || data.name)}
            style={{ paddingInlineStart: `${level * 14 + 8}px` }}
            className={cn(
              'group flex min-h-[var(--control-sm)] [@media(pointer:coarse)]:min-h-[var(--control-touch)] items-center gap-1.5 rounded-control pr-2 py-1 text-ui cursor-pointer select-none transition-[background-color,color] duration-[var(--duration-fast)] ease-ui outline-none focus-visible:outline-2 focus-visible:outline-focus focus-visible:-outline-offset-2',
              isActive
                ? 'bg-selected text-accent font-medium'
                : 'text-content hover:bg-hover',
            )}
          >
            {data.isFolder ? (
              <>
                <ChevronRight
                  aria-hidden="true"
                  className={cn(
                    'h-3.5 w-3.5 shrink-0 text-content-tertiary transition-transform duration-[var(--duration-fast)] ease-ui',
                    expanded && 'rotate-90',
                  )}
                />
                {expanded
                  ? <FolderOpen className="h-3.5 w-3.5 shrink-0 text-content-secondary" aria-hidden="true" />
                  : <Folder className="h-3.5 w-3.5 shrink-0 text-content-secondary" aria-hidden="true" />}
                <span className="min-w-0 flex-1 truncate text-caption font-semibold text-content">{data.name}</span>
                <span className="shrink-0 text-micro text-content-tertiary tabular">{data.children.length}</span>
              </>
            ) : (
              <>
                <span className="w-3.5 shrink-0" aria-hidden="true" />
                {data.item?.icon
                  ? <span aria-hidden="true" className="shrink-0 text-content-secondary">{data.item.icon}</span>
                  : <FileText className={cn('h-3.5 w-3.5 shrink-0', isActive ? 'text-accent' : 'text-content-tertiary')} aria-hidden="true" />}
                <span className={cn('min-w-0 flex-1 truncate', data.item?.deprecated && 'line-through text-content-tertiary')}>
                  {data.name}
                </span>
                {data.item?.badge && <span className="shrink-0">{data.item.badge}</span>}
              </>
            )}
          </div>
        )
      })}
    </div>
  )
}

export default FolderTree
