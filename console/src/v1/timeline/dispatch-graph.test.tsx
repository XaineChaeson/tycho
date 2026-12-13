// Prevent parent-child vertical drift, top-pinned root/parent regressions, uncollapsed dense batches, card-crossing SVG paths, and stale timeline zoom labels and targets.
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '@/lib/i18n';
import type { Project, Task } from '@/lib/types';
import { BATCH_COLLAPSE_THRESHOLD, dispatchForest, routeOrthogonalEdge, type NodeBox } from './dispatch-forest';
import { DispatchGraph } from './dispatch-graph';
import { V1TimelinePanel } from './index';
import zh from './zh-CN.json';
import en from './en.json';

function task(id: string, title: string, extra: Partial<Task> = {}): Task {
  return {
    id,
    project_id: 'p1',
    title,
    state: 'done',
    ...extra,
  } as Task;
}

describe('dispatchForest grid geometry and batch collapsing', () => {
  it('assigns aligned 1-based CSS Grid rowStart/rowSpan with zero overlapping cells', () => {
    const tasks = [
      task('p1', '父任务一'),
      task('c1', '合入：父任务一', { parent_id: 'p1' }),
      task('p2', '父任务二'),
      task('c2a', '子任务二 A', { parent_id: 'p2' }),
      task('c2b', '子任务二 B', { parent_id: 'p2' }),
      task('c2c', '子任务二 C', { parent_id: 'p2' }),
      task('p3', '父任务三'),
      task('c3', '合入：父任务三', { parent_id: 'p3' }),
    ];
    const graph = dispatchForest(tasks);
    const n = (id: string) => graph.byId.get(id)!;

    // 1:1 parent and child occupy the exact same CSS Grid row track.
    expect(n('p1').rowStart).toBe(n('c1').rowStart);
    expect(n('p1').rowSpan).toBe(1);
    expect(n('c1').rowSpan).toBe(1);
    expect(n('p3').rowStart).toBe(n('c3').rowStart);
    expect(n('p3').rowSpan).toBe(1);

    // Multi-child parent spans strictly from its first child row through its last child row.
    expect(n('p2').rowStart).toBe(n('c2a').rowStart);
    expect(n('p2').rowStart + n('p2').rowSpan - 1).toBe(n('c2c').rowStart);
    expect(n('p2').rowSpan).toBe(3);

    // No two nodes at the same column depth may overlap in grid rows.
    for (let i = 0; i < graph.nodes.length; i++) {
      for (let j = i + 1; j < graph.nodes.length; j++) {
        const a = graph.nodes[i]!;
        const b = graph.nodes[j]!;
        if (a.depth !== b.depth) continue;
        const aEnd = a.rowStart + a.rowSpan - 1;
        const bEnd = b.rowStart + b.rowSpan - 1;
        expect(aEnd < b.rowStart || bEnd < a.rowStart).toBe(true);
      }
    }
  });

  it('collapses >= 8 direct subtasks of a parent task by default and expands when toggled', () => {
    expect(BATCH_COLLAPSE_THRESHOLD).toBe(8);
    const parent = task('parent-16', '全站重塑总单', { state: 'running' });
    const children = Array.from({ length: 16 }, (_, i) =>
      task(`merge-${i + 1}`, `合入：子任务 ${i + 1}`, { parent_id: 'parent-16', state: i < 2 ? 'running' : 'done' }),
    );
    const smallParent = task('parent-7', '常规父任务');
    const sevenKids = Array.from({ length: 7 }, (_, i) =>
      task(`small-${i + 1}`, `常规子项 ${i + 1}`, { parent_id: 'parent-7' }),
    );
    // Owner with 10 top-level tasks must NOT collapse top-level tasks.
    const topLevels = Array.from({ length: 10 }, (_, i) => task(`top-${i + 1}`, `顶层任务 ${i + 1}`));

    const collapsed = dispatchForest([parent, ...children, smallParent, ...sevenKids, ...topLevels]);
    const batchNode = collapsed.nodes.find(node => node.batch?.parentId === 'parent-16');
    expect(batchNode).toBeDefined();
    expect(batchNode?.batch?.tasks).toHaveLength(16);
    expect(collapsed.nodes.some(node => node.id === 'merge-1')).toBe(false);
    // Parent with 7 subtasks stays expanded; 10 top-level tasks stay visible.
    expect(collapsed.nodes.some(node => node.id === 'small-7')).toBe(true);
    expect(collapsed.nodes.some(node => node.id === 'top-10')).toBe(true);
    // Collapsed parent aligns directly to the batch node on the same row.
    expect(collapsed.byId.get('parent-16')!.rowStart).toBe(batchNode!.rowStart);
    expect(collapsed.byId.get('parent-16')!.rowSpan).toBe(1);

    // Expanding the parent reveals all 16 children plus a collapse control row.
    const expanded = dispatchForest([parent, ...children], { expandedBatches: new Set(['parent-16']) });
    expect(expanded.nodes.some(node => node.batch?.expanded === true && node.batch.parentId === 'parent-16')).toBe(true);
    for (let i = 1; i <= 16; i++) {
      expect(expanded.byId.has(`merge-${i}`)).toBe(true);
    }
    expect(expanded.byId.get('parent-16')!.rowStart).toBe(expanded.byId.get('merge-1')!.rowStart);
    expect(expanded.byId.get('parent-16')!.rowSpan).toBe(16);
  });
});

describe('routeOrthogonalEdge zero-crossing routing', () => {
  it('routes skip-column edges through free row aisles without intersecting any obstacle box', () => {
    const boxes = new Map<string, NodeBox>([
      ['a', { id: 'a', depth: 1, left: 200, right: 480, top: 20, bottom: 96, cy: 58 }],
      ['mid1', { id: 'mid1', depth: 2, left: 528, right: 808, top: 20, bottom: 96, cy: 58 }],
      ['mid2', { id: 'mid2', depth: 2, left: 528, right: 808, top: 108, bottom: 184, cy: 146 }],
      ['b', { id: 'b', depth: 3, left: 856, right: 1136, top: 20, bottom: 96, cy: 58 }],
    ]);
    const colBounds = new Map<number, { left: number; right: number }>([
      [1, { left: 200, right: 480 }],
      [2, { left: 528, right: 808 }],
      [3, { left: 856, right: 1136 }],
    ]);
    const route = routeOrthogonalEdge(boxes.get('a')!, boxes.get('b')!, [...boxes.values()], colBounds);
    expect(route.d).toContain('Q');
    // Every routed polyline vertex must stay strictly outside intermediate cards mid1 and mid2.
    for (const [x, y] of route.points) {
      for (const id of ['mid1', 'mid2']) {
        const obs = boxes.get(id)!;
        const inside = x > obs.left && x < obs.right && y > obs.top && y < obs.bottom;
        expect(inside, `vertex (${x},${y}) crossed ${id}`).toBe(false);
      }
    }
  });

  it('fans adjacent edges symmetrically upward and downward with rounded curves inside the column corridor', () => {
    const colBounds = new Map<number, { left: number; right: number }>([
      [0, { left: 24, right: 224 }],
      [1, { left: 284, right: 564 }],
    ]);
    const owner: NodeBox = { id: 'owner', depth: 0, left: 24, right: 224, top: 150, bottom: 220, cy: 185 };
    const upper: NodeBox = { id: 'up', depth: 1, left: 284, right: 564, top: 24, bottom: 94, cy: 59 };
    const middle: NodeBox = { id: 'mid', depth: 1, left: 284, right: 564, top: 150, bottom: 220, cy: 185 };
    const lower: NodeBox = { id: 'down', depth: 1, left: 284, right: 564, top: 276, bottom: 346, cy: 311 };
    const all = [owner, upper, middle, lower];

    const upRoute = routeOrthogonalEdge(owner, upper, all, colBounds);
    const midRoute = routeOrthogonalEdge(owner, middle, all, colBounds);
    const downRoute = routeOrthogonalEdge(owner, lower, all, colBounds);

    expect(upRoute.d).toContain('Q');
    expect(downRoute.d).toContain('Q');
    expect(midRoute.d).not.toContain('Q');
    // Upward branch travels strictly above owner.cy; downward branch strictly below; both use the shared midX spine.
    expect(upRoute.points[1]![0]).toBe(254);
    expect(downRoute.points[1]![0]).toBe(254);
    expect(upRoute.points.at(-1)![1]).toBeLessThan(owner.cy);
    expect(downRoute.points.at(-1)![1]).toBeGreaterThan(owner.cy);
  });
});

describe('DispatchGraph classic vertical centering and causal highlight', () => {
  it('centers root owner and multi-child parents including expanded 16-subtask batches via alignSelf center', async () => {
    const user = userEvent.setup();
    const batchParent = task('batch-parent', '批量合入总单', { state: 'running' });
    const batchChildren = Array.from({ length: 16 }, (_, i) =>
      task(`sub-${i + 1}`, `合入：子项 ${i + 1}`, { parent_id: 'batch-parent', state: i === 0 ? 'running' : 'done' }),
    );
    const peerParent = task('peer-parent', '多子分支任务');
    const peerKids = [
      task('peer-a', '分支子项 A', { parent_id: 'peer-parent' }),
      task('peer-b', '分支子项 B', { parent_id: 'peer-parent' }),
      task('peer-c', '分支子项 C', { parent_id: 'peer-parent' }),
    ];
    const agents = new Map<string, Project>([
      ['p1', { id: 'p1', name: 'tycho', sources: [], logins: [], machines: [] } as unknown as Project],
    ]);

    const { container } = render(
      <I18nProvider initialLocale="zh-CN">
        <DispatchGraph
          tasks={[batchParent, ...batchChildren, peerParent, ...peerKids]}
          agentById={agents}
          scope="global"
          selectedTaskId={null}
          onSelectTask={() => {}}
          complete
        />
      </I18nProvider>,
    );

    const ownerEl = container.querySelector<HTMLElement>('[data-node-kind="owner"]');
    expect(ownerEl).not.toBeNull();
    expect(ownerEl!.style.alignSelf).toBe('center');
    expect(ownerEl!.textContent).toContain('tycho · 主智能体');
    expect(ownerEl!.textContent).toContain('21 项任务');

    const peerEl = container.querySelector<HTMLElement>('[data-node-id="peer-parent"]');
    expect(peerEl!.style.alignSelf).toBe('center');
    expect(peerEl!.dataset.rowSpan).toBe('3');

    // Expand the 16-item batch and verify BOTH the expanded parent (rowSpan=16) and root owner stay strictly centered.
    const batchBtn = container.querySelector<HTMLElement>('[data-batch-toggle="batch-parent"]')!;
    await user.click(batchBtn);
    const expandedParent = container.querySelector<HTMLElement>('[data-node-id="batch-parent"]')!;
    expect(expandedParent.dataset.rowSpan).toBe('16');
    expect(expandedParent.style.alignSelf).toBe('center');
    expect(ownerEl!.style.alignSelf).toBe('center');

    // Hovering peer-a highlights its causal lineage (owner -> peer-parent -> peer-a) and dims unrelated siblings.
    const peerA = container.querySelector<HTMLElement>('[data-node-id="peer-a"]')!;
    const peerB = container.querySelector<HTMLElement>('[data-node-id="peer-b"]')!;
    await user.hover(peerA);
    expect(peerA.dataset.related).toBe('true');
    expect(peerEl!.dataset.related).toBe('true');
    expect(ownerEl!.dataset.related).toBe('true');
    expect(peerB.dataset.muted).toBe('true');
  });
});

describe('timeline local copy parity', () => {
  it('has matching non-empty zh-CN and en keys with identical interpolation params', () => {
    expect(Object.keys(en).sort()).toEqual(Object.keys(zh).sort());
    const params = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map(m => m[1]).sort();
    for (const key of Object.keys(zh) as Array<keyof typeof zh>) {
      expect(zh[key].trim(), key).not.toBe('');
      expect(en[key].trim(), key).not.toBe('');
      expect(params(zh[key]), key).toEqual(params(en[key]));
    }
  });
});

describe('V1TimelinePanel aria-pressed honesty', () => {
  it('never marks preset buttons pressed when a custom date range is active, and picks an honest window for older recent spans', async () => {
    const user = userEvent.setup();
    const now = Date.now();
    const threeHoursAgo = new Date(now - 3 * 3600_000).toISOString();
    const twoHoursFiftyAgo = new Date(now - (3 * 3600_000 - 10 * 60_000)).toISOString();
    const recentTask = task('t-3h', '三小时前执行的任务', {
      run_spans: [{
        id: 'r-3h',
        created_at: threeHoursAgo,
        started_at: threeHoursAgo,
        ended_at: twoHoursFiftyAgo,
        state: 'ended',
        exit_kind: 'completed',
        host: 'h1',
        login_name: null,
      }],
    });

    // 1. Custom date range: none of the 5 preset window buttons should falsely claim aria-pressed="true".
    const { rerender } = render(
      <I18nProvider initialLocale="zh-CN">
        <V1TimelinePanel
          tasks={[recentTask]}
          agentById={new Map()}
          scope="global"
          selectedTaskId={null}
          onSelectTask={() => {}}
          complete
          fromMs={now - 10 * 3600_000}
          toMs={now}
        />
      </I18nProvider>,
    );
    const buttons = screen.getByRole('group').querySelectorAll('button');
    expect(buttons.length).toBe(5);
    for (const btn of buttons) {
      expect(btn).toHaveAttribute('aria-pressed', 'false');
    }

    // 2. Without custom date range, a task from 3h ago should auto-select 6h honestly (not lying 1h).
    rerender(
      <I18nProvider initialLocale="zh-CN">
        <V1TimelinePanel
          tasks={[recentTask]}
          agentById={new Map()}
          scope="global"
          selectedTaskId={null}
          onSelectTask={() => {}}
          complete
        />
      </I18nProvider>,
    );
    expect(screen.getByRole('button', { name: '近 1h' })).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByRole('button', { name: '近 6h' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByText('三小时前执行的任务')).toBeInTheDocument();

    // Clicking the already-pressed button keeps the exact same task visible (idempotent).
    await user.click(screen.getByRole('button', { name: '近 6h' }));
    expect(screen.getByText('三小时前执行的任务')).toBeInTheDocument();
  });

  it('renders classic hierarchical swimlanes with tree indentation, causality lead-in, shared gridlines and hover lineage highlight', async () => {
    const user = userEvent.setup();
    const now = Date.now();
    const at = (minsAgo: number) => new Date(now - minsAgo * 60_000).toISOString();
    const parent = task('parent-lane', '主构建任务', {
      state: 'done',
      run_spans: [{ id: 'rp', created_at: at(40), started_at: at(39), ended_at: at(25), state: 'ended', exit_kind: 'completed', host: 'h1', login_name: null }],
    });
    const child = task('child-lane', '子验收任务', {
      parent_id: 'parent-lane',
      state: 'done',
      run_spans: [{ id: 'rc', created_at: at(24), started_at: at(23), ended_at: at(12), state: 'ended', exit_kind: 'completed', host: 'h1', login_name: null }],
    });
    const unrelated = task('other-lane', '无关巡检任务', {
      state: 'done',
      run_spans: [{ id: 'ro', created_at: at(30), started_at: at(29), ended_at: at(20), state: 'ended', exit_kind: 'completed', host: 'h1', login_name: null }],
    });

    const { container } = render(
      <I18nProvider initialLocale="zh-CN">
        <V1TimelinePanel
          tasks={[parent, unrelated, child]}
          agentById={new Map()}
          scope="agent"
          selectedTaskId={null}
          onSelectTask={() => {}}
          complete
        />
      </I18nProvider>,
    );

    // Child is grouped directly below parent with depth=1, tree branch glyph, and causality lead-in.
    const rows = [...container.querySelectorAll<HTMLElement>('.execution-lane-row')];
    expect(rows.map(r => [r.dataset.laneId, r.dataset.depth])).toEqual([
      ['parent-lane', '0'],
      ['child-lane', '1'],
      ['other-lane', '0'],
    ]);
    expect(container.querySelector('[data-lane-lead="child-lane"]')).not.toBeNull();
    expect(container.querySelectorAll('.lane-gridline').length).toBeGreaterThanOrEqual(2);
    // Accessible button name still starts with the task title despite visual prefix badges.
    expect(screen.getByRole('button', { name: /^主构建任务/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^子验收任务/ })).toBeInTheDocument();

    // Hovering child highlights its parent + self and dims unrelated lane.
    await user.hover(rows[1]!);
    expect(rows[0]!.dataset.related).toBe('true');
    expect(rows[1]!.dataset.related).toBe('true');
    expect(rows[2]!.dataset.muted).toBe('true');
  });
});

it('resizes the ruler and inline clocks without rebuilding task metadata', () => {
  const now = Date.now();
  const start = new Date(now - 3600_000).toISOString();
  const item = task('a', '测量时间', { run_spans: [{
    id: 'r', created_at: start, started_at: start, ended_at: new Date(now).toISOString(),
    state: 'ended', exit_kind: 'completed', host: 'h1', login_name: null,
  }] });
  let reads = 0;
  Object.defineProperty(item, 'assignment', { get() { reads++; } });
  const syncRead = vi.spyOn(Element.prototype, 'clientWidth', 'get');
  let resize!: (width: number) => void;
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback: (entries: unknown[]) => void) {
      resize = width => callback([{ contentRect: { width } }]);
    }
    observe() {}
    disconnect() {}
  });
  try {
    const { container } = render(<I18nProvider initialLocale="zh-CN">
      <V1TimelinePanel tasks={[item]} agentById={new Map()} scope="global" selectedTaskId={null}
        onSelectTask={() => {}} complete fromMs={now - 3600_000} toMs={now} />
    </I18nProvider>);
    expect(syncRead.mock.instances.some(el => el instanceof Element && el.matches('.execution-ruler .track'))).toBe(false);
    const before = reads;
    expect(before).toBeGreaterThan(0);
    act(() => resize(67.99));
    expect(container.querySelector('.execution-span-label')).toBeNull();
    const ticks = container.querySelectorAll('time').length;
    act(() => resize(68));
    expect(container.querySelector('.execution-span-label')).not.toBeNull();
    act(() => resize(1200));
    expect(container.querySelectorAll('time').length).toBeGreaterThan(ticks);
    const label = container.querySelector('.execution-span-label')!;
    expect(label.closest('button')!.getAttribute('aria-label')).toContain(label.textContent);
    expect(reads).toBe(before);
  } finally {
    syncRead.mockRestore();
    vi.unstubAllGlobals();
  }
});

it('keeps a selected grandchild visible and collapses its batch again on return', () => {
  const tasks = [
    task('parent', '总单'),
    ...Array.from({ length: BATCH_COLLAPSE_THRESHOLD }, (_, i) => task(String(i), '子项', { parent_id: 'parent' })),
    task('target', '复核', { parent_id: '0' }),
  ];
  const view = (id: string | null) => <I18nProvider initialLocale="zh-CN">
    <DispatchGraph tasks={tasks} agentById={new Map()} scope="global" selectedTaskId={id}
      onSelectTask={() => {}} complete />
  </I18nProvider>;
  const { container, rerender } = render(view(null));
  const target = () => container.querySelector('[data-task-open="target"]');
  expect(target()).toBeNull();
  rerender(view('target'));
  expect(target()).toHaveAttribute('aria-current', 'true');
  rerender(view('parent'));
  expect(target()).toBeNull();
  expect(container.querySelector('[data-task-open="parent"]')).toHaveAttribute('aria-current', 'true');
});

it('updates the real left tick and idle duration while keeping identical lane labels and round targets', async () => {
  const now = Date.now();
  const start = new Date(now - 20 * 60_000).toISOString();
  const item = task('a', '时间范围', { run_spans: [{
    id: 'r', created_at: start, started_at: start, ended_at: new Date(now).toISOString(),
    state: 'ended', exit_kind: 'completed', host: 'h1', login_name: null,
  }] });
  let reads = 0;
  Object.defineProperty(item, 'assignment', { get() { reads++; } });
  const user = userEvent.setup();
  const select = vi.fn();
  const { container } = render(<I18nProvider initialLocale="zh-CN">
    <V1TimelinePanel tasks={[item]} agentById={new Map()} scope="global" selectedTaskId={null}
      onSelectTask={select} complete />
  </I18nProvider>);
  const button = container.querySelector<HTMLButtonElement>('.execution-round-btn')!;
  const gap = () => container.querySelector('.lane-track > i')!.getAttribute('title');
  const tick = () => container.querySelector('time')!.textContent;
  const initial = { tick: tick(), gap: gap(), position: button.style.cssText, label: button.ariaLabel, reads };
  expect(reads).toBeGreaterThan(0);
  await user.click(screen.getByRole('button', { name: '近 6h' }));
  expect(tick()).not.toBe(initial.tick);
  expect(gap()).not.toBe(initial.gap);
  expect(container.querySelector('.execution-round-btn')).toBe(button);
  expect(button.style.cssText).toBe(initial.position);
  expect(button.ariaLabel).toBe(initial.label);
  expect(reads).toBe(initial.reads);
  act(() => button.focus());
  await user.keyboard('{Enter}');
  expect(select).toHaveBeenCalledWith('a', 'r');
});

it('restores a queue outside the previous window and preserves one target per run', async () => {
  const now = Date.now();
  const at = (minutes: number) => new Date(now - minutes * 60_000).toISOString();
  const item = task('a', '队列与执行', { run_spans: [{
    id: 'r', created_at: at(120), started_at: at(90), ended_at: at(20),
    state: 'ended', exit_kind: 'completed', host: 'h1', login_name: null,
  }] });
  const user = userEvent.setup();
  const { container } = render(<I18nProvider initialLocale="zh-CN">
    <V1TimelinePanel tasks={[item]} agentById={new Map()} scope="global" selectedTaskId={null}
      onSelectTask={() => {}} complete />
  </I18nProvider>);
  const bar = container.querySelector<HTMLButtonElement>('.execution-round-btn')!;
  const first = bar.ariaLabel;
  expect(bar.querySelector('[data-phase="queue"]')).toBeNull();
  expect(bar.querySelector('[data-phase="run"]')).toHaveAttribute('data-clipped-left');
  await user.click(screen.getByRole('button', { name: '近 6h' }));
  expect(container.querySelectorAll('.execution-round-btn')).toHaveLength(1);
  expect(bar.querySelector('[data-phase="queue"]')).not.toBeNull();
  expect(bar.querySelector('[data-phase="run"]')).not.toHaveAttribute('data-clipped-left');
  expect(bar.ariaLabel).not.toBe(first);
  await user.click(screen.getByRole('button', { name: '近 1h' }));
  expect(bar.ariaLabel).toBe(first);
});
