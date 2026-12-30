import { useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { api } from '../../lib/api.ts'
import { useLocale } from '../../lib/i18n-react.ts'
import { navigateProject } from '../../lib/router.ts'
import { useStateSnapshot } from '../../lib/store.ts'
import { formatProjectNameById } from '../../lib/ui-helpers.ts'
import {
  Button, ErrorState, KpiStrip, LoadingState, Lozenge, PageHeader,
  SettingRow, SettingsGroup, type StatusTone,
} from '../ui/index.ts'

type WorkSummary = { id: string; name: string; project: string; topic?: string; state: string }

const PAGE_STEP = 25
const workTone = (s: string): StatusTone =>
  s === 'active' ? 'info' : s === 'paused' ? 'warning' : 'neutral'

export function OverviewView() {
  const { tr, trLabel, fmtDate } = useLocale()
  const state = useStateSnapshot()
  const [visibleCount, setVisibleCount] = useState(PAGE_STEP)
  const { data, isLoading, error, refetch } = useQuery({
    queryKey: ['work', 'all'],
    queryFn: () => api<WorkSummary[]>('/api/work'),
  })

  const activeIds = new Set(state.projects.filter((p) => !p.archived).map((p) => p.id))
  const projectName = (id: string) => formatProjectNameById(id, state.projects, tr('已归档'))
  const activeWorks = (data ?? []).filter((w) => activeIds.has(w.project) && !['done', 'cancelled'].includes(w.state))
  const onlineCount = state.nodes.filter((n) => n.online).length
  const activeTopics = state.topics
    .filter((t) => !t.archived && activeIds.has(t.project))
    .sort((a, b) => b.updated - a.updated)
  const shownTopics = activeTopics.slice(0, visibleCount)
  const remaining = activeTopics.length - shownTopics.length

  return (
    <div className="mx-auto flex w-full max-w-[1040px] flex-col gap-5 px-4 py-6 sm:px-6">
      <PageHeader
        title={tr('工作概览')}
        subtitle={
          <span className="tabular">
            {tr('{0} 项未完成 · {1} 台在线 · {2} 个项目', activeWorks.length, onlineCount, activeIds.size)}
          </span>
        }
      />

      {isLoading ? (
        <LoadingState />
      ) : error ? (
        <ErrorState message={(error as Error).message} onRetry={() => void refetch()} />
      ) : (
        <>
          <KpiStrip
            items={[
              { label: tr('未完成工作'), value: activeWorks.length },
              { label: tr('在线机器'), value: `${onlineCount} / ${state.nodes.length}` },
              { label: tr('活跃项目'), value: activeIds.size },
              { label: tr('最近对话'), value: activeTopics.length },
            ]}
          />

          <SettingsGroup title={tr('工作记录')}>
            {activeWorks.length === 0 ? (
              <div className="px-4 py-4 text-caption text-content-secondary">{tr('尚无工作记录')}</div>
            ) : (
              activeWorks.map((w) => (
                <SettingRow key={w.id} label={w.name} description={projectName(w.project)}>
                  <Lozenge tone={workTone(w.state)}>
                    {w.state === 'open'
                      ? tr('未接手')
                      : w.state === 'active'
                        ? tr('进行中')
                        : w.state === 'paused'
                          ? tr('已暂停')
                          : w.state}
                  </Lozenge>
                  <Button size="sm" onClick={() => navigateProject(w.project, w.topic, 'work')}>
                    {tr('查看工作')}
                  </Button>
                </SettingRow>
              ))
            )}
          </SettingsGroup>

          <SettingsGroup
            title={tr('最近对话')}
            actions={
              activeTopics.length > PAGE_STEP ? (
                <span className="text-caption text-content-secondary tabular">
                  {`${shownTopics.length} / ${activeTopics.length}`}
                </span>
              ) : undefined
            }
            footer={
              activeTopics.length > PAGE_STEP ? (
                <div className="flex flex-wrap items-center gap-2">
                  {remaining > 0 ? (
                    <>
                      <Button size="sm" onClick={() => setVisibleCount((n) => n + PAGE_STEP)}>
                        {`${trLabel('Show more', '显示更多')} (+${Math.min(PAGE_STEP, remaining)})`}
                      </Button>
                      {remaining > PAGE_STEP && (
                        <Button size="sm" variant="ghost" onClick={() => setVisibleCount(activeTopics.length)}>
                          {`${trLabel('Show all', '显示全部')} (${activeTopics.length})`}
                        </Button>
                      )}
                    </>
                  ) : (
                    <Button size="sm" variant="ghost" onClick={() => setVisibleCount(PAGE_STEP)}>
                      {tr('收起至前 {0} 条', PAGE_STEP)}
                    </Button>
                  )}
                </div>
              ) : undefined
            }
          >
            {shownTopics.length === 0 ? (
              <div className="px-4 py-4 text-caption text-content-secondary">{tr('暂无对话')}</div>
            ) : (
              shownTopics.map((t) => (
                <SettingRow
                  key={t.id}
                  label={t.name}
                  description={
                    <span className="tabular">{`${projectName(t.project)} · ${fmtDate(t.updated)}`}</span>
                  }
                >
                  <Button size="sm" onClick={() => navigateProject(t.project, t.id, 'chat')}>
                    {tr('继续')}
                  </Button>
                </SettingRow>
              ))
            )}
          </SettingsGroup>
        </>
      )}
    </div>
  )
}
