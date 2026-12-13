// Ctrl K: one box that goes to any page, any project, any active work, and any skill the host
// may dispatch.
import { useQuery } from '@tanstack/react-query';
import { FolderPlus, Gauge, GitBranch, Settings, Sparkles } from 'lucide-react';
import { Dialog as DialogPrimitive } from 'radix-ui';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router';
import { WIKI_LOADING_LABELS } from '@shared/wiki.ts';
import { taskLine, WORK_GROUPS, workGroup } from '@shared/labels.ts';
import { isTaskInReview, isTaskResumable, taskRecencyMs } from '@shared/task-semantics.ts';
import { ProjectMark, StatusDot } from '@/components/bits';
import { PLACES } from '@/components/nav';
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from '@/components/ui/command';
import { useI18n } from '@/lib/i18n';
import { activeProjects } from '@/lib/projects';
import { settingDestination, visibleSetting } from '@/lib/setting-destination';
import { projectsQuery, settingsQuery, skillsQuery, tasksQuery } from '@/lib/queries';
import type { Task } from '@/lib/types';

const MAX_QUICK_JUMP = 6;

// Priority order when the palette opens:
// 待你处理 (0) > 待验收 (1) > 进行中 (2) > 近期可续接 (3) > 其他 (4).
export function paletteTaskRank(task: Task): number {
  const group = workGroup(task);
  if (group === WORK_GROUPS.waiting) return 0;
  if (group === WORK_GROUPS.ready && !isTaskInReview(task)) return 1;
  if (group === WORK_GROUPS.moving || isTaskInReview(task)) return 2;
  if (task.state === 'done' && isTaskResumable(task)) return 3;
  return 4;
}

function comparePaletteTasks(a: Task, b: Task): number {
  const rankDiff = paletteTaskRank(a) - paletteTaskRank(b);
  if (rankDiff !== 0) return rankDiff;
  const timeDiff = taskRecencyMs(b) - taskRecencyMs(a);
  if (timeDiff !== 0) return timeDiff;
  return a.id.localeCompare(b.id);
}

function applyFrozenOrder<T>(
  items: readonly T[],
  idOf: (item: T) => string,
  frozenIds: readonly string[] | null,
): T[] {
  if (!frozenIds || frozenIds.length === 0) return [...items];
  const byId = new Map(items.map((item) => [idOf(item), item]));
  const result: T[] = [];
  const seen = new Set<string>();
  for (const id of frozenIds) {
    const found = byId.get(id);
    if (found) {
      result.push(found);
      seen.add(id);
    }
  }
  for (const item of items) {
    const id = idOf(item);
    if (!seen.has(id)) result.push(item);
  }
  return result;
}

function altDigitIndex(event: KeyboardEvent): number | null {
  if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return null;
  if (event.key >= '1' && event.key <= '6') return Number(event.key);
  if (event.code.startsWith('Digit') && event.code.length === 6) {
    const num = Number(event.code.slice(5));
    if (num >= 1 && num <= 6) return num;
  }
  return null;
}

export interface PaletteTarget { path: string; label: string }

export function Palette({ open, onOpenChange, onNewProject, recent, onVisit, onDismiss, container }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onNewProject: () => void;
  recent: readonly PaletteTarget[];
  onVisit: (target: PaletteTarget) => void;
  onDismiss: () => void;
  container?: HTMLElement | null;
}) {
  const picked = useRef(false);
  const { t } = useI18n();
  const navigate = useNavigate();
  const [search, setSearch] = useState('');
  const searching = search.trim() !== '';
  const { data: projects } = useQuery({ ...projectsQuery, enabled: open && searching });
  const shown = activeProjects(projects ?? []);
  const { data: listing } = useQuery({ ...tasksQuery, enabled: open });
  const { data: skills } = useQuery({ ...skillsQuery, enabled: open && searching, retry: false });
  const { data: configuration } = useQuery({ ...settingsQuery, enabled: open && searching, refetchInterval: false });
  const [frozenTaskIds, setFrozenTaskIds] = useState<string[] | null>(null);
  const [frozenChildIds, setFrozenChildIds] = useState<string[] | null>(null);

  const rankedTasks = useMemo(
    () => [...(listing?.tasks ?? [])].sort(comparePaletteTasks),
    [listing?.tasks],
  );

  const rankedChildren = useMemo(() => {
    const tasks = listing?.tasks ?? [];
    const children = listing?.children ?? [];
    if (children.length === 0) return [];
    const topById = new Map(tasks.map((task) => [task.id, task]));
    return children
      .filter((child) => !topById.has(child.id))
      .sort(comparePaletteTasks)
      .map((child) => ({
        task: child,
        parentTitle: child.parent_id ? (topById.get(child.parent_id)?.title ?? '') : '',
      }));
  }, [listing]);

  // Freeze ranked order on open so SSE updates never jump rows under the user's cursor.
  useEffect(() => {
    if (!open) {
      setFrozenTaskIds(null);
      setFrozenChildIds(null);
      setSearch('');
      return;
    }
    if (frozenTaskIds === null && rankedTasks.length > 0) {
      setFrozenTaskIds(rankedTasks.map((task) => task.id));
    }
    if (frozenChildIds === null && rankedChildren.length > 0) {
      setFrozenChildIds(rankedChildren.map((entry) => entry.task.id));
    }
  }, [open, frozenTaskIds, frozenChildIds, rankedTasks, rankedChildren]);

  const orderedTasks = useMemo(
    () => applyFrozenOrder(rankedTasks, (task) => task.id, frozenTaskIds),
    [rankedTasks, frozenTaskIds],
  );

  const orderedChildren = useMemo(
    () => applyFrozenOrder(rankedChildren, (entry) => entry.task.id, frozenChildIds),
    [rankedChildren, frozenChildIds],
  );

  const quickJumpTasks = useMemo(
    () => orderedTasks.filter((task) => task.state !== 'abandoned').slice(0, MAX_QUICK_JUMP),
    [orderedTasks],
  );

  const quickIndexById = useMemo(() => {
    const map = new Map<string, number>();
    if (search.trim() !== '') return map;
    quickJumpTasks.forEach((task, idx) => { map.set(task.id, idx + 1); });
    return map;
  }, [quickJumpTasks, search]);

  useEffect(() => {
    if (!open) return undefined;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (search.trim() !== '') return;
      const digit = altDigitIndex(event);
      if (digit === null) return;
      const target = quickJumpTasks[digit - 1];
      if (!target) return;
      event.preventDefault();
      picked.current = true;
      onVisit({ path: `/dispatch?task=${encodeURIComponent(target.id)}`, label: target.title });
      onOpenChange(false);
      void navigate(`/dispatch?task=${encodeURIComponent(target.id)}`);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, search, quickJumpTasks, onOpenChange, onVisit, navigate]);

  const skillItems = useMemo(() => {
    if (!skills) return [];
    const kwSkill = t('core.palette.kwSkill');
    return skills.skills
      .filter((skill) => skill.binding.enabled)
      .map((skill) => ({
        id: skill.id,
        slug: skill.slug,
        title: skill.name,
        hint: skill.description,
        meta: `${WIKI_LOADING_LABELS[skill.binding.loading]} · host:${skill.slug}`,
        search: `${kwSkill} ${skill.name} ${skill.description} ${skill.slug} ${skill.id}`,
      }));
  }, [skills, t]);

  const leadItems = useMemo(() => {
    const kwLead = t('core.palette.kwLead');
    return shown.flatMap((project) => (project.leads ?? []).map((lead) => ({
      id: lead.id,
      projectId: project.id,
      projectName: project.name,
      name: lead.name,
      state: lead.state,
      activeTasks: lead.active_tasks,
      search: `${kwLead} ${lead.name} ${project.name} ${lead.id}`,
    })));
  }, [shown, t]);

  const visibleTasks = searching ? orderedTasks : quickJumpTasks.filter(task =>
    !recent.some(item => item.path === `/dispatch?task=${encodeURIComponent(task.id)}`));
  const go = (to: string, label: string) => () => {
    picked.current = true;
    onVisit({ path: to, label });
    onOpenChange(false);
    void navigate(to);
  };

  return (
    <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
      <DialogPrimitive.Portal container={container}>
        <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-overlay data-[state=open]:animate-fade-in" />
        <DialogPrimitive.Content
          // Focus can arrive before the layer owns Escape. Let the focused palette
          // handle it once, even if the underlying sheet prevented its own dismissal.
          onEscapeKeyDown={event => event.preventDefault()}
          onKeyDown={event => {
            if (event.key !== 'Escape') return;
            event.preventDefault();
            if (!event.nativeEvent.isComposing) onOpenChange(false);
          }}
          onCloseAutoFocus={event => {
            event.preventDefault();
            if (!picked.current) onDismiss();
          }}
          aria-describedby={undefined}
          className="fixed top-[14vh] left-1/2 z-50 w-[calc(100%-2rem)] max-w-[560px] -translate-x-1/2 overflow-hidden rounded-xl bg-raised shadow-dialog data-[state=open]:animate-fade-in"
        >
          <DialogPrimitive.Title className="sr-only">{t('nav.searchOrJump')}</DialogPrimitive.Title>
          <Command label={t('nav.searchOrJump')}>
            <CommandInput
              aria-label={t('nav.searchOrJump')}
              value={search}
              onValueChange={setSearch}
              placeholder={t('core.palette.placeholder')}
              wrapperClassName="min-h-12 border-b border-border px-4"
            />
            <CommandList className="p-1">
              <CommandEmpty>{t('core.palette.empty')}</CommandEmpty>
              <CommandGroup heading={t('core.palette.actionsGroup')}>
                <CommandItem value={t('core.palette.kwActionAccounts')} onSelect={go('/compute', t('core.palette.viewAccountsQuota'))}>
                  <Gauge aria-hidden="true" />
                  {t('core.palette.viewAccountsQuota')}
                </CommandItem>
                <CommandItem value={t('core.palette.kwActionNewProject')} onSelect={() => { picked.current = true; onOpenChange(false); onNewProject(); }}>
                  <FolderPlus aria-hidden="true" />
                  {t('v1.shell.newAgent')}
                </CommandItem>
              </CommandGroup>
              {!searching && recent.length > 0 && <CommandGroup heading={t('core.palette.recentTargets')}>
                {recent.map(item => <CommandItem key={item.path} value={item.path} onSelect={go(item.path, item.label)}>
                  {item.label}
                </CommandItem>)}
              </CommandGroup>}
              {visibleTasks.length ? (
                <CommandGroup heading={t('nav.work')}>
                  {visibleTasks.map((task) => {
                    const quickIndex = quickIndexById.get(task.id);
                    return (
                      <CommandItem key={task.id} value={`${t('core.palette.kwWork')} ${task.title} ${task.id}`} onSelect={go(`/dispatch?task=${encodeURIComponent(task.id)}`, task.title)}>
                        <StatusDot state={task.summary?.dot ?? task.state} />
                        <span className="min-w-0 flex-1 truncate">{task.title}</span>
                        <span className="max-w-[38%] flex-none truncate text-xs text-faint">{taskLine(task)}</span>
                        {quickIndex !== undefined ? (
                          <kbd
                            aria-hidden="true"
                            title={t('core.palette.quickJumpHint', { index: quickIndex })}
                            className="inline-flex min-w-4 flex-none items-center justify-center rounded-xs border border-border bg-muted/70 px-1 font-mono text-2xs leading-4 text-faint tabular-nums"
                          >
                            {quickIndex}
                          </kbd>
                        ) : null}
                      </CommandItem>
                    );
                  })}
                </CommandGroup>
              ) : null}
              {searching && orderedChildren.length ? (
                <CommandGroup heading={t('core.palette.subtasksGroup')}>
                  {orderedChildren.map(({ task, parentTitle }) => (
                    <CommandItem key={task.id} value={`${t('core.palette.kwSubtask')} ${task.title} ${parentTitle} ${task.id}`} onSelect={go(`/dispatch?task=${encodeURIComponent(task.id)}`, task.title)}>
                      <StatusDot state={task.summary?.dot ?? task.state} />
                      <span className="min-w-0 flex-1 truncate">{task.title}</span>
                      <span className="max-w-[40%] flex-none truncate text-xs text-faint">
                        {parentTitle ? `${parentTitle} · ${taskLine(task)}` : taskLine(task)}
                      </span>
                    </CommandItem>
                  ))}
                </CommandGroup>
              ) : null}
              {searching && shown.length ? (
                <CommandGroup heading={t('v1.shell.sectionProjects')}>
                  {shown.map((project) => (
                    <CommandItem key={project.id} value={`${t('core.palette.kwProject')} ${project.name} ${project.category ?? ''} ${project.id}`} onSelect={go(`/agents/${encodeURIComponent(project.id)}/chat`, project.name)}>
                      <ProjectMark id={project.id} name={project.name} identity={project.identity} className="size-4 rounded-[4px] text-[10px]" />
                      <span className="min-w-0 flex-1 truncate">{project.name}</span>
                      {project.category ? (
                        <span className="max-w-[28%] flex-none truncate rounded bg-muted px-1.5 py-0.5 text-2xs text-muted-foreground">{project.category}</span>
                      ) : null}
                      <span className="text-xs text-faint">{t('nav.projectState', { paused: '', moving: project.moving, waiting: project.waiting })}</span>
                    </CommandItem>
                  ))}
                </CommandGroup>
              ) : null}
              {searching && leadItems.length ? (
                <CommandGroup heading={t('core.palette.leadsGroup')}>
                  {leadItems.map((lead) => (
                    <CommandItem
                      key={lead.id}
                      value={lead.search}
                      onSelect={go(`/agents/${encodeURIComponent(lead.projectId)}/chat?lead=${encodeURIComponent(lead.id)}`, lead.name)}
                    >
                      <GitBranch aria-hidden="true" className="text-primary" />
                      <span className="min-w-0 flex-1 truncate">{lead.name}</span>
                      <span className="max-w-[42%] flex-none truncate text-xs text-faint">
                        {lead.projectName}
                        {lead.state === 'dormant' ? ` · ${t('proj.leads.stateDormant')}` : lead.activeTasks > 0 ? ` · ${lead.activeTasks}` : ''}
                      </span>
                    </CommandItem>
                  ))}
                </CommandGroup>
              ) : null}
              <CommandGroup heading={t('core.palette.pagesGroup')}>
                {PLACES.map(({ to, titleKey, icon: Icon }) => {
                  const label = t(titleKey);
                  const extra = to === '/schedule' ? ' ' + t('v1.shell.scheduleSearch') : to.startsWith('/work') ? ` ${t('core.palette.kwEndedWork')}` : '';
                  return (
                    <CommandItem key={to} value={`${t('core.palette.kwPage')} ${label}${extra}`} onSelect={go(to, label)}><Icon aria-hidden="true" />{label}</CommandItem>
                  );
                })}
              </CommandGroup>
              {search.trim() && configuration?.settings?.length ? (
                <CommandGroup heading={t('v1b3.system.tabSettings')}>
                  {configuration.settings.filter(visibleSetting).map((setting) => (
                    <CommandItem key={setting.key} value={`${setting.key} ${setting.title} ${setting.help}`} onSelect={go(settingDestination(setting.key), setting.title)}>
                      <Settings aria-hidden="true" />{setting.title}
                    </CommandItem>
                  ))}
                </CommandGroup>
              ) : null}
              {searching && skillItems.length ? (
                <CommandGroup heading={t('core.palette.skillsGroup')}>
                  {skillItems.map((item) => (
                    <CommandItem
                      key={item.id}
                      value={item.search}
                      onSelect={go(`/skills?skill=${encodeURIComponent(item.slug)}`, item.title)}
                    >
                      <Sparkles aria-hidden="true" />
                      <span className="min-w-0 flex-1 truncate">{item.title}</span>
                      <span className="max-w-[42%] flex-none truncate text-xs text-faint">{item.meta}</span>
                    </CommandItem>
                  ))}
                </CommandGroup>
              ) : null}

            </CommandList>
          </Command>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
