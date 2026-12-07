// Batch 2 exclusive slot (`console/src/v1/work/**`): mounts real project worklist and
// dispatch topology inside V1ProjectWorkspace until replaced by Batch 2 full work view.
import { useQuery } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { WORK_GROUP_ORDER, WORK_GROUPS, workGroup } from '@shared/labels.ts';
import { Empty, Rows, SectionTitle } from '@/components/bits';
import { ProjectDispatchGraph } from '@/components/project-dispatch-graph';
import { ProjectTriggers } from '@/components/project-triggers';
import { WorkRow } from '@/components/work-row';
import { useI18n } from '@/lib/i18n';
import { tasksQuery } from '@/lib/queries';
import type { Task } from '@/lib/types';
import { useV1Project } from '../project-workspace.tsx';
import { V1Button } from '../primitives.tsx';

type WorkSubview = 'list' | 'graph' | 'triggers';

export default function V1ProjectWorkPage() {
  const { projectId, project } = useV1Project();
  const { t } = useI18n();
  const navigate = useNavigate();
  const [subview, setSubview] = useState<WorkSubview>('list');
  const { data: listing } = useQuery(tasksQuery);

  const projectTasks = useMemo(
    () => (listing?.tasks ?? []).filter((task) => task.project_id === projectId),
    [listing?.tasks, projectId],
  );
  const projectChildren = useMemo(
    () => (listing?.children ?? []).filter((task) => task.project_id === projectId),
    [listing?.children, projectId],
  );
  const childrenByParent = useMemo(() => {
    const map = new Map<string, Task[]>();
    for (const child of projectChildren) {
      if (!child.parent_id) continue;
      const list = map.get(child.parent_id);
      if (list) list.push(child);
      else map.set(child.parent_id, [child]);
    }
    return map;
  }, [projectChildren]);

  const grouped = useMemo(() => {
    const buckets = new Map<string, Task[]>();
    for (const task of projectTasks) {
      const g = workGroup(task);
      const list = buckets.get(g);
      if (list) list.push(task);
      else buckets.set(g, [task]);
    }
    return WORK_GROUP_ORDER
      .map((key) => ({ key, items: buckets.get(key) ?? [] }))
      .filter((group) => group.items.length > 0);
  }, [projectTasks]);

  const groupTitle = (key: string): string => {
    if (key === WORK_GROUPS.waiting) return t('v1.dispatch.stripAttention');
    if (key === WORK_GROUPS.ready) return t('home.readyReview');
    if (key === WORK_GROUPS.moving) return t('v1.dispatch.stripRunning');
    return t('v1.dispatch.filterAll');
  };

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-clip">
      <div className="flex h-10 flex-none items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-4">
        <div className="flex items-center gap-1">
          <V1Button size="xs" variant={subview === 'list' ? 'primary' : 'ghost'} onClick={() => setSubview('list')}>
            {t('v1.dispatch.viewList')}
          </V1Button>
          <V1Button size="xs" variant={subview === 'graph' ? 'primary' : 'ghost'} onClick={() => setSubview('graph')}>
            {t('v1.dispatch.viewTree')}
          </V1Button>
          <V1Button size="xs" variant={subview === 'triggers' ? 'primary' : 'ghost'} onClick={() => setSubview('triggers')}>
            {t('project.tabTriggers')}
          </V1Button>
        </div>
        <Link
          to={`/v1/dispatch?agent=${encodeURIComponent(projectId)}`}
          className="text-xs text-[var(--fg-secondary)] no-underline hover:text-[var(--fg-primary)]"
        >
          {t('v1.dispatch.title')}
        </Link>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto [scrollbar-gutter:stable] p-4">
        {subview === 'triggers' ? (
          <ProjectTriggers projectId={projectId} projectName={project?.name ?? t('v1.project.defaultTitle')} />
        ) : subview === 'graph' ? (
          <ProjectDispatchGraph
            project={project}
            works={projectTasks}
            children={projectChildren}
            mode="trace"
            onSelectTask={(taskId) => { void navigate(`/v1/dispatch?task=${encodeURIComponent(taskId)}`); }}
          />
        ) : grouped.length > 0 ? (
          <div className="mx-auto flex max-w-4xl flex-col gap-5">
            {grouped.map(({ key, items }) => (
              <section key={key} className="flex flex-col gap-2">
                <SectionTitle count={items.length}>{groupTitle(key)}</SectionTitle>
                <Rows>
                  {items.map((task) => (
                    <WorkRow key={task.id} task={task} children={childrenByParent.get(task.id)} />
                  ))}
                </Rows>
              </section>
            ))}
          </div>
        ) : (
          <Empty title={t('v1.dispatch.emptyTitle')}>{t('v1.dispatch.emptyDesc')}</Empty>
        )}
      </div>
    </div>
  );
}
