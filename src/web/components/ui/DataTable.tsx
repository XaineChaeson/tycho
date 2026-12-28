import { columnFilteringFeature, createFilteredRowModel, createSortedRowModel, filterFns, flexRender, rowSortingFeature, sortFns, tableFeatures, useTable, type ColumnDef, type RowData, type SortingState } from '@tanstack/react-table'
import { ArrowDown, ArrowUp, ArrowUpDown } from 'lucide-react'
import { useState } from 'react'
import { cn } from './primitives.tsx'

const features = tableFeatures({ columnFilteringFeature, rowSortingFeature, filteredRowModel: createFilteredRowModel(), sortedRowModel: createSortedRowModel(), filterFns, sortFns })
export type DataTableFeatures = typeof features
export type DataColumn<TData extends RowData> = ColumnDef<DataTableFeatures, TData, unknown>

export function DataTable<TData extends RowData>({ data, columns, emptyText, onRowClick, className }: {
  data: TData[]; columns: DataColumn<TData>[]; emptyText?: string; onRowClick?: (row: TData) => void; className?: string
}) {
  const [sorting, setSorting] = useState<SortingState>([])
  const table = useTable<DataTableFeatures, TData>({ features, data, columns, state: { sorting }, onSortingChange: setSorting })
  const rows = table.getRowModel().rows
  return (
    <div className={cn('table-wrap rounded-card border border-border bg-card', className)}>
      <table className="w-full border-collapse text-left text-ui tabular">
        <thead className="sticky top-0 z-[var(--z-sticky)] bg-rail text-caption font-semibold text-content-secondary">
          {table.getHeaderGroups().map((hg) => (
            <tr key={hg.id} className="border-b border-border-subtle">
              {hg.headers.map((header) => {
                const canSort = header.column.getCanSort(), sorted = header.column.getIsSorted()
                return (
                  <th key={header.id} className="px-3 py-2 whitespace-nowrap">
                    {header.isPlaceholder ? null : canSort ? (
                      <button type="button" onClick={header.column.getToggleSortingHandler()} className="inline-flex [@media(pointer:coarse)]:min-h-[var(--control-touch)] [@media(pointer:coarse)]:min-w-[var(--control-touch)] items-center gap-1 font-semibold text-content-secondary hover:text-content cursor-pointer">
                        {flexRender(header.column.columnDef.header, header.getContext())}
                        {sorted === 'asc' ? <ArrowUp className="h-3.5 w-3.5" aria-hidden="true" /> : sorted === 'desc' ? <ArrowDown className="h-3.5 w-3.5" aria-hidden="true" /> : <ArrowUpDown className="h-3 w-3 opacity-50" aria-hidden="true" />}
                      </button>
                    ) : flexRender(header.column.columnDef.header, header.getContext())}
                  </th>
                )
              })}
            </tr>
          ))}
        </thead>
        <tbody className="divide-y divide-border-subtle">
          {rows.length === 0 ? <tr><td colSpan={columns.length} className="px-3 py-6 text-center text-caption text-content-secondary">{emptyText || '—'}</td></tr>
            : rows.map((row) => (
              <tr key={row.id} tabIndex={onRowClick ? 0 : undefined} onClick={onRowClick ? () => onRowClick(row.original) : undefined} onKeyDown={onRowClick ? (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onRowClick(row.original) } } : undefined} className={cn('min-h-[40px] hover:bg-hover transition-[background-color] duration-[var(--duration-fast)] ease-ui', onRowClick && 'cursor-pointer')}>
                {row.getAllCells().map((cell) => <td key={cell.id} className="px-3 py-2 align-middle">{flexRender(cell.column.columnDef.cell, cell.getContext())}</td>)}
              </tr>
            ))}
        </tbody>
      </table>
    </div>
  )
}
