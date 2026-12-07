// Orthogonal Indented Delegation Hierarchy Tree:
// Project Root Controller -> Domain Leads -> Parent Works -> Child Tasks / Independent Reviews.
// Synchronized with the same Right Inspector (`selectedTaskId` / `?task=`).
import { ChevronDown, ChevronRight, GitBranch } from 'lucide-react';
import { useMemo, useState } from 'react';
import { taskStateLabel } from '@shared/labels.ts';
import { ProjectMark } from '@/components/bits';
import { useI18n } from '@/lib/i18n';
import type { Project, Task } from '@/lib/types';
import { cn } from '@/lib/utils';
import { formatElapsedCompact, V1Badge, V1Empty, V1StatusGlyph } from '../primitives.tsx';

interface TreeNode {
  task: Task;
  children: TreeNode[];
  isReview: boolean;
}

interface LeadBranch {
  id: string;
  label: string;
  isRoot: boolean;
  nodes: TreeNode[];
}

interface ProjectBranch {
  projectId: string;
  projectName: string;
  leads: LeadBranch[];
  totalCount: number;
}

function buildHierarchy(
  tasks: readonly Task[],
  projectById: ReadonlyMap<string, Project>,
  rootLabel: string,
  unassignedLabel: string,
): ProjectBranch[] {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const childrenByParent = new Map<string, Task[]>();

  // Attach child tasks via `parent_id` or independent review target via `review_of_json`.
  const attachedIds = new Set<string>();
  for (const task of tasks) {
    let parentKey: string | null = null;
    if (task.parent_id && byId.has(task.parent_id)) {
      parentKey = task.parent_id;
    } else if (task.review_of_json) {
      try {
        const parsed = JSON.parse(task.review_of_json) as { task_id?: string };
        if (parsed.task_id && byId.has(parsed.task_id)) {
          parentKey = parsed.task_id;
        }
      } catch {
        // Ignore malformed review JSON.
      }
    }
    if (parentKey) {
      attachedIds.add(task.id);
      const bucket = childrenByParent.get(parentKey);
      if (bucket) bucket.push(task);
      else childrenByParent.set(parentKey, [task]);
    }
  }

  const buildNode = (task: Task, visited: Set<string>): TreeNode => {
    const nextVisited = new Set(visited);
    nextVisited.add(task.id);
    const kids = (childrenByParent.get(task.id) ?? [])
      .filter((kid) => !nextVisited.has(kid.id))
      .map((kid) => buildNode(kid, nextVisited));
    return {
      task,
      children: kids,
      isReview: Boolean(task.review_of_json),
    };
  };

  const roots = tasks.filter((task) => !attachedIds.has(task.id));
  const byProject = new Map<string, Task[]>();
  for (const root of roots) {
    const pid = root.project_id ?? '__global__';
    const bucket = byProject.get(pid);
    if (bucket) bucket.push(root);
    else byProject.set(pid, [root]);
  }

  const out: ProjectBranch[] = [];
  for (const [pid, projRoots] of byProject) {
    const project = projectById.get(pid);
    const projectName = project?.name ?? unassignedLabel;
    const byLead = new Map<string, { label: string; isRoot: boolean; tasks: Task[] }>();
    for (const root of projRoots) {
      const lid = root.lead_id ?? '__root__';
      const label = root.lead_name || rootLabel;
      const entry = byLead.get(lid);
      if (entry) entry.tasks.push(root);
      else byLead.set(lid, { label, isRoot: lid === '__root__', tasks: [root] });
    }

    const leads: LeadBranch[] = [...byLead.entries()]
      .sort((a, b) => Number(b[1].isRoot) - Number(a[1].isRoot))
      .map(([id, info]) => ({
        id,
        label: info.label,
        isRoot: info.isRoot,
        nodes: info.tasks.map((task) => buildNode(task, new Set())),
      }));

    const countNodes = (list: readonly TreeNode[]): number =>
      list.reduce((sum, n) => sum + 1 + countNodes(n.children), 0);

    out.push({
      projectId: pid,
      projectName,
      leads,
      totalCount: leads.reduce((sum, l) => sum + countNodes(l.nodes), 0),
    });
  }

  return out;
}

function TreeTaskRow({
  node,
  depth,
  selectedTaskId,
  onSelectTask,
}: {
  node: TreeNode;
  depth: number;
  selectedTaskId: string | null;
  onSelectTask: (taskId: string) => void;
}) {
  const { locale, t } = useI18n();
  const { task, children, isReview } = node;
  const selected = selectedTaskId === task.id;
  const run = task.latest_run;
  const elapsed = formatElapsedCompact(run?.started_at ?? task.created_at, run?.ended_at ?? null);
  const executor = task.assignment?.executor ?? run?.executor;
  const machine = task.assignment?.machine_name ?? run?.machine_id ?? run?.host;

  return (
    <div className="flex flex-col">
      <div className="relative flex items-center">
        {depth > 0 ? (
          <span
            aria-hidden="true"
            className="mr-1.5 h-px w-3 flex-none bg-[var(--border-subtle)]"
          />
        ) : null}
        <button
          type="button"
          onClick={() => onSelectTask(task.id)}
          aria-current={selected ? 'true' : undefined}
          className={cn(
            'flex h-8 min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-[var(--radius-v1-sm)] px-2 text-left text-[13px]',
            'transition-[background-color,color] duration-[75ms]',
            selected
              ? 'bg-[var(--bg-active)] text-[var(--fg-primary)]'
              : 'text-[var(--fg-primary)] hover:bg-[var(--bg-hover)]',
          )}
        >
          <V1StatusGlyph state={task.summary?.dot ?? task.state} />
          <span className="min-w-0 flex-1 truncate font-medium">{task.title}</span>
          {isReview ? <V1Badge tone="waiting">{t('v1.dispatch.treeReviewChild')}</V1Badge> : null}
          {executor ? (
            <span className="hidden flex-none font-mono text-[11px] text-[var(--fg-secondary)] sm:inline">{executor}</span>
          ) : null}
          {machine ? (
            <span className="hidden flex-none font-mono text-[11px] text-[var(--fg-tertiary)] wide:inline">{machine}</span>
          ) : null}
          <span className="flex-none text-[11px] text-[var(--fg-tertiary)]">{taskStateLabel(task.state, locale)}</span>
          <span className="w-12 flex-none text-right font-mono text-[11px] text-[var(--fg-tertiary)] tabular-nums">
            {elapsed}
          </span>
        </button>
      </div>

      {children.length > 0 ? (
        <div className="ml-4 flex flex-col gap-0.5 border-l border-[var(--border-subtle)] pl-2.5 pt-0.5">
          {children.map((child) => (
            <TreeTaskRow
              key={child.task.id}
              node={child}
              depth={depth + 1}
              selectedTaskId={selectedTaskId}
              onSelectTask={onSelectTask}
            />
          ))}
        </div>
      ) : null}
    </div>
  );
}

export function DelegationTree({
  tasks,
  projectById,
  selectedTaskId,
  onSelectTask,
}: {
  tasks: readonly Task[];
  projectById: ReadonlyMap<string, Project>;
  selectedTaskId: string | null;
  onSelectTask: (taskId: string) => void;
}) {
  const { t } = useI18n();
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());

  const branches = useMemo(
    () => buildHierarchy(tasks, projectById, t('v1.dispatch.treeRootLead'), t('v1.dispatch.unassignedProject')),
    [tasks, projectById, t],
  );

  function toggleGroup(key: string): void {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  if (branches.length === 0) {
    return (
      <V1Empty
        icon={<GitBranch className="size-6" strokeWidth={1.5} />}
        title={t('v1.dispatch.treeEmpty')}
        description={t('v1.dispatch.emptyDesc')}
      />
    );
  }

  return (
    <div data-slot="v1-delegation-tree" className="flex flex-col gap-3 p-4">
      {branches.map((branch) => {
        const isClosed = collapsed.has(branch.projectId);
        return (
          <section
            key={branch.projectId}
            className="rounded-[var(--radius-v1-md)] border border-[var(--border-subtle)] bg-[var(--surface-subtle)]"
          >
            <button
              type="button"
              aria-expanded={!isClosed}
              onClick={() => toggleGroup(branch.projectId)}
              className="flex h-9 w-full cursor-pointer items-center gap-2 px-3 text-left transition-[background-color] duration-[75ms] hover:bg-[var(--bg-hover)]"
            >
              {isClosed ? (
                <ChevronRight className="size-3.5 text-[var(--fg-tertiary)]" strokeWidth={1.75} aria-hidden="true" />
              ) : (
                <ChevronDown className="size-3.5 text-[var(--fg-tertiary)]" strokeWidth={1.75} aria-hidden="true" />
              )}
              <ProjectMark name={branch.projectName} className="size-4 rounded-[3px] text-[10px]" />
              <span className="min-w-0 flex-1 truncate text-xs font-semibold text-[var(--fg-primary)]">
                {branch.projectName}
              </span>
              <span className="font-mono text-[11px] text-[var(--fg-tertiary)] tabular-nums">
                {branch.totalCount}
              </span>
            </button>

            {!isClosed ? (
              <div className="flex flex-col gap-2.5 border-t border-[var(--border-subtle)] px-3 py-2.5">
                {branch.leads.map((lead) => (
                  <div key={lead.id} className="flex flex-col gap-1">
                    <div className="flex items-center gap-1.5 pl-1 text-[11px] font-medium text-[var(--fg-tertiary)]">
                      <GitBranch className="size-3" strokeWidth={1.65} aria-hidden="true" />
                      <span>{lead.isRoot ? lead.label : `${t('v1.dispatch.treeDomainLead')} · ${lead.label}`}</span>
                    </div>
                    <div className="ml-2 flex flex-col gap-0.5 border-l border-[var(--border-subtle)] pl-2.5">
                      {lead.nodes.map((node) => (
                        <TreeTaskRow
                          key={node.task.id}
                          node={node}
                          depth={1}
                          selectedTaskId={selectedTaskId}
                          onSelectTask={onSelectTask}
                        />
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            ) : null}
          </section>
        );
      })}
    </div>
  );
}
