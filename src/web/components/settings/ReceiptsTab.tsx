import { ArrowUpRight } from 'lucide-react'
import { useMemo, useState } from 'react'
import { useLocale } from '../../lib/i18n-react.ts'
import { navigateProject } from '../../lib/router.ts'
import { useStateSnapshot } from '../../lib/store.ts'
import { formatProjectNameById } from '../../lib/ui-helpers.ts'
import { DataTable, type DataColumn } from '../ui/DataTable.tsx'
import {
  Button, FilterBar, IdChip, Lozenge, Select, type SelectOption, type StatusDotTone,
  type StatusTone,
} from '../ui/index.ts'

export type Receipt = { state: string; id: string; topic: string; at: number }

const receiptDotTone = (s: string): StatusDotTone =>
  s === 'failed'
    ? 'danger'
    : s === 'unconfirmed' || s === 'pending'
      ? 'warn'
      : ['ack', 'delivered', 'completed', 'end'].includes(s)
        ? 'ok'
        : 'muted'

const receiptLozengeTone = (s: string): StatusTone =>
  s === 'failed'
    ? 'danger'
    : s === 'unconfirmed'
      ? 'warning'
      : ['ack', 'delivered', 'completed', 'end'].includes(s)
        ? 'success'
        : 'neutral'

export function ReceiptsTab({ receipts }: { receipts: Receipt[] }) {
  const { tr, trLabel, fmtDate } = useLocale()
  const state = useStateSnapshot()
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState('')
  const [expanded, setExpanded] = useState(false)

  const stateLabels = useMemo<Record<string, string>>(
    () => ({
      pending: tr('等待投递'),
      unconfirmed: tr('尚未确认送达'),
      failed: tr('失败'),
      ack: tr('已送达'),
      delivered: tr('已投递'),
      end: tr('已结束'),
      start: tr('已开始'),
      completed: tr('已完成'),
    }),
    [tr],
  )

  const statusOptions = useMemo<SelectOption[]>(() => {
    const uniq = [...new Set(receipts.map((r) => r.state))]
    return [
      { value: '', label: tr('全部状态') },
      ...uniq.map((s) => ({
        value: s,
        label: stateLabels[s] || s,
        statusDot: receiptDotTone(s),
      })),
    ]
  }, [receipts, stateLabels, tr])

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    return receipts.filter((r) => {
      if (filter && r.state !== filter) return false
      if (!q) return true
      const topic = state.topics.find((t) => t.id === r.topic)
      const topicTitle = topic?.name ?? ''
      const projectTitle = topic ? formatProjectNameById(topic.project, state.projects, '') : ''
      return r.id.toLowerCase().includes(q)
        || topicTitle.toLowerCase().includes(q)
        || projectTitle.toLowerCase().includes(q)
    })
  }, [receipts, filter, query, state.topics, state.projects])

  const columns: DataColumn<Receipt>[] = useMemo(
    () => [
      {
        id: 'topic',
        header: tr('话题'),
        accessorFn: (r) => {
          const t = state.topics.find((x) => x.id === r.topic)
          if (!t) return tr('已关闭话题')
          return `${formatProjectNameById(t.project, state.projects, tr('已归档项目'))} · ${t.name}`
        },
        cell: ({ row }) => {
          const t = state.topics.find((x) => x.id === row.original.topic)
          if (!t) return <span className="font-medium text-content-secondary">{tr('已关闭话题')}</span>
          const projLabel = formatProjectNameById(t.project, state.projects, tr('已归档项目'))
          return (
            <div className="flex flex-col gap-0.5">
              <span className="font-medium text-content">{t.name}</span>
              <span className="text-caption text-content-secondary">{projLabel}</span>
            </div>
          )
        },
      },
      {
        id: 'at',
        header: tr('时间'),
        accessorKey: 'at',
        cell: ({ row }) => (
          <span className="text-content-secondary tabular">{fmtDate(row.original.at)}</span>
        ),
      },
      {
        id: 'id',
        header: tr('回执'),
        enableSorting: false,
        cell: ({ row }) => <IdChip id={row.original.id} prefix={tr('回执编号')} />,
      },
      {
        id: 'state',
        header: tr('状态'),
        accessorKey: 'state',
        cell: ({ row }) => {
          const s = row.original.state
          return <Lozenge tone={receiptLozengeTone(s)}>{stateLabels[s] || s}</Lozenge>
        },
      },
      {
        id: 'act',
        header: () => <span className="ml-auto">{tr('操作')}</span>,
        enableSorting: false,
        cell: ({ row }) => {
          const t = state.topics.find((x) => x.id === row.original.topic)
          return t ? (
            <div className="flex justify-end">
              <Button size="sm" variant="ghost" onClick={() => navigateProject(t.project, t.id, 'chat')}>
                <span>{tr('查看')}</span>
                <ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
              </Button>
            </div>
          ) : null
        },
      },
    ],
    [tr, fmtDate, state.topics, state.projects, stateLabels],
  )

  return (
    <div className="flex flex-col gap-3">
      <FilterBar
        search={query}
        onSearchChange={(next) => {
          setQuery(next)
          setExpanded(false)
        }}
        searchPlaceholder={tr('搜索')}
        ariaLabel={trLabel('Delivery receipts', '投递回执')}
        hasActiveFilters={Boolean(filter || query)}
        onReset={() => {
          setFilter('')
          setQuery('')
          setExpanded(false)
        }}
        end={<span>{`${tr('最近投递记录 · ')}${filtered.length}`}</span>}
      >
        <div className="w-full sm:w-[190px]">
          <Select
            size="sm"
            ariaLabel={tr('状态')}
            value={filter}
            onValueChange={(next) => {
              setFilter(next)
              setExpanded(false)
            }}
            options={statusOptions}
            searchable={false}
          />
        </div>
      </FilterBar>

      <DataTable
        data={expanded ? filtered : filtered.slice(0, 20)}
        columns={columns}
        emptyText={tr('暂无投递记录。')}
      />

      {filtered.length > 20 && (
        <div>
          <Button size="sm" onClick={() => setExpanded((v) => !v)}>
            {expanded ? tr('收起至前 {0} 条', 20) : tr('展开全部（{0}）', filtered.length)}
          </Button>
        </div>
      )}
    </div>
  )
}
