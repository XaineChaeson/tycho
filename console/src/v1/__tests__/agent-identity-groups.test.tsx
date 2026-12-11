// Guards Wave 2D Console UI behavior for Agent Identity editing and Server-Persisted Sidebar Groups:
// - Flat zero-noise sidebar when no groups/pins exist; creating groups, collapsing, renaming,
//   reordering, and safely dissolving groups (without deleting any agent) persist via Host API.
// - Agent `...` quick menu supports identity editing, pin/unpin, up/down reorder, move to group,
//   and create-and-assign group for keyboard and 390px touch parity.
// - Inline Agent Settings appearance editor updates sidebar, topbar, and settings preview together,
//   validates emojis/monograms inline, and resets cleanly to default slate monogram.
import { screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, test } from 'vitest';
import { deriveAgentColor, type AgentIdentity, type SidebarGroupsConfig } from '@shared/agent-identity.ts';
import { open, type Handler } from '@/test/harness';

interface MockAgent {
  id: string;
  name: string;
  identity: AgentIdentity | null;
  category: string | null;
  pinned: boolean;
  sort_order: number;
  paused_at: string | null;
  archived_at: string | null;
  sources: never[];
  logins: never[];
  login_mode: 'all';
  machines: never[];
  spawn_machines: false;
  moving: number;
  waiting: number;
  unfinished: number;
  leads: never[];
}

function makeMockBackend(initialAgents: Partial<MockAgent>[], initialGroups: SidebarGroupsConfig = { order: [], collapsed: [] }) {
  let agents: MockAgent[] = initialAgents.map((raw, idx) => ({
    id: raw.id ?? `a${idx + 1}`,
    name: raw.name ?? `Agent ${idx + 1}`,
    identity: raw.identity ?? null,
    category: raw.category ?? null,
    pinned: Boolean(raw.pinned),
    sort_order: raw.sort_order ?? idx * 10,
    paused_at: null,
    archived_at: null,
    sources: [],
    logins: [],
    login_mode: 'all',
    machines: [],
    spawn_machines: false,
    moving: raw.moving ?? 0,
    waiting: raw.waiting ?? 0,
    unfinished: 0,
    leads: [],
  }));
  let sidebarGroups: SidebarGroupsConfig = {
    order: [...initialGroups.order],
    collapsed: [...initialGroups.collapsed],
  };

  const handler: Handler = (call) => {
    if (call.path === '/api/accounts') {
      return { accounts: [], executors: ['claude'], permission_modes: {}, tier_forms: {}, credential_executors: ['claude'], account_logins: {} };
    }
    if (call.path === '/api/machines') return { machines: [], invites: [], pools: [] };
    if (call.path === '/api/quota') return { stale_ms: 60_000, logins: [] };
    if (call.path === '/api/settings') return { settings: [], deployment: [], wecom: { secret_set: false }, router: { alive: true, error: null, restarting: false, turn: null } };
    if (call.path === '/api/project-directory') return { local: null, peers: [] };
    if (call.path.includes('/file-catalog')) return { items: [], next_cursor: null };
    if (call.path === '/api/wiki') return { vaults: [], projects: [] };
    if (call.path.endsWith('/groups')) return { bindings: [], discovered: [] };

    if (call.method === 'GET' && (call.path === '/api/projects' || call.path === '/api/projects?view=sidebar')) {
      return { projects: agents.map((a) => ({ ...a })), sidebar_groups: { ...sidebarGroups } };
    }

    if (call.method === 'PUT' && call.path === '/api/projects/sidebar-groups') {
      const body = (call.body ?? {}) as Record<string, unknown>;
      if (typeof body.create === 'string' && !sidebarGroups.order.includes(body.create)) {
        sidebarGroups = { ...sidebarGroups, order: [...sidebarGroups.order, body.create] };
      }
      if (Array.isArray(body.order)) {
        sidebarGroups = { ...sidebarGroups, order: [...(body.order as string[])] };
      }
      if (body.toggle_collapse && typeof body.toggle_collapse === 'object') {
        const { category, collapsed } = body.toggle_collapse as { category: string; collapsed: boolean };
        const set = new Set(sidebarGroups.collapsed);
        if (collapsed) set.add(category);
        else set.delete(category);
        sidebarGroups = { ...sidebarGroups, collapsed: [...set] };
      }
      return { sidebar_groups: { ...sidebarGroups }, projects: agents.map((a) => ({ ...a })) };
    }

    if (call.method === 'POST' && call.path === '/api/projects/categories/rename') {
      const body = (call.body ?? {}) as { from: string; to: string | null };
      const target = body.to ? body.to.trim() : null;
      agents = agents.map((a) => (a.category === body.from ? { ...a, category: target } : a));
      const idx = sidebarGroups.order.indexOf(body.from);
      let nextOrder = sidebarGroups.order.filter((each) => each !== body.from);
      if (target) {
        if (idx >= 0) {
          nextOrder = [...sidebarGroups.order];
          nextOrder[idx] = target;
          nextOrder = [...new Set(nextOrder)];
        } else if (!nextOrder.includes(target)) {
          nextOrder.push(target);
        }
      }
      const nextCollapsed = sidebarGroups.collapsed
        .map((c) => (c === body.from ? target : c))
        .filter((c): c is string => Boolean(c));
      sidebarGroups = { order: nextOrder, collapsed: [...new Set(nextCollapsed)] };
      return { updated: 1, projects: agents.map((a) => ({ ...a })), sidebar_groups: { ...sidebarGroups } };
    }

    if (call.method === 'POST' && call.path === '/api/projects/reorder') {
      const body = (call.body ?? {}) as {
        project_ids: string[];
        move?: { id: string; category?: string | null; pinned?: boolean };
      };
      if (body.move) {
        agents = agents.map((a) => (
          a.id === body.move!.id
            ? {
                ...a,
                ...(Object.hasOwn(body.move!, 'category') ? { category: body.move!.category ?? null } : {}),
                ...(typeof body.move!.pinned === 'boolean' ? { pinned: body.move!.pinned } : {}),
              }
            : a
        ));
      }
      const ids = body.project_ids;
      const seen = new Set(ids);
      const byId = new Map(agents.map((a) => [a.id, a]));
      let cursor = 0;
      agents = agents.map((a) => (seen.has(a.id) ? byId.get(ids[cursor++]!)! : a));
      return { updated: ids.length, projects: agents.map((a) => ({ ...a })), sidebar_groups: { ...sidebarGroups } };
    }

    const putMatch = /^\/api\/projects\/([^/]+)$/.exec(call.path);
    if (call.method === 'PUT' && putMatch) {
      const id = decodeURIComponent(putMatch[1]!);
      const body = (call.body ?? {}) as Record<string, unknown>;
      agents = agents.map((a) => {
        if (a.id !== id) return a;
        const nextCategory = Object.hasOwn(body, 'category') ? (body.category as string | null) : a.category;
        if (nextCategory && !sidebarGroups.order.includes(nextCategory)) {
          sidebarGroups = { ...sidebarGroups, order: [...sidebarGroups.order, nextCategory] };
        }
        return {
          ...a,
          ...(typeof body.name === 'string' ? { name: body.name } : {}),
          ...(Object.hasOwn(body, 'identity') ? { identity: body.identity as AgentIdentity | null } : {}),
          ...(Object.hasOwn(body, 'category') ? { category: nextCategory } : {}),
          ...(typeof body.pinned === 'boolean' ? { pinned: body.pinned } : {}),
        };
      });
      const saved = agents.find((a) => a.id === id)!;
      return { project: { ...saved } };
    }

    return undefined;
  };

  return { handler, getAgents: () => agents, getGroups: () => sidebarGroups };
}

afterEach(() => {
  document.documentElement.removeAttribute('data-ui');
  document.documentElement.removeAttribute('data-theme');
  localStorage.clear();
});

test('sidebar stays zero-noise when ungrouped, then supports creating, collapsing, renaming, reordering, and safely dissolving groups', async () => {
  const backend = makeMockBackend([
    { id: 'a1', name: '核心平台', waiting: 2 },
    { id: 'a2', name: '运维值守', moving: 1 },
    { id: 'a3', name: '研究助手' },
  ]);

  const { user, calls } = open('#/dispatch', backend.handler);
  await screen.findByRole('heading', { level: 1, name: '派发态势' });

  const agentNav = screen.getByRole('navigation', { name: '智能体' });
  // Zero visual noise: no "未分组" header when no groups or pins exist.
  expect(within(agentNav).queryByText('未分组')).toBeNull();

  for (const link of await within(agentNav).findAllByRole('link')) {
    expect(link).toHaveAttribute('draggable', 'false');
  }

  // Create empty group via sidebar header button.
  await user.click(within(agentNav).getByRole('button', { name: '新建分组' }));
  const groupDialog = await screen.findByRole('dialog');
  await user.type(within(groupDialog).getByLabelText('分组名称'), '基础设施');
  await user.click(within(groupDialog).getByRole('button', { name: '创建分组' }));

  await waitFor(() => expect(within(agentNav).getByRole('button', { name: '折叠分组「基础设施」' })).toBeInTheDocument());
  expect(within(agentNav).getByText('拖入智能体或从菜单移入')).toBeVisible();

  // Move agent a1 into '基础设施' via its `...` menu.
  await user.click(within(agentNav).getByRole('button', { name: '核心平台 快捷操作' }));
  await user.click(await screen.findByRole('menuitem', { name: '基础设施' }));
  await waitFor(() => expect(backend.getAgents().find((a) => a.id === 'a1')?.category).toBe('基础设施'));

  // Collapse '基础设施' and verify server persistence + collapsed waiting badge.
  await user.click(within(agentNav).getByRole('button', { name: '折叠分组「基础设施」' }));
  await waitFor(() => expect(backend.getGroups().collapsed).toContain('基础设施'));
  expect(within(agentNav).getByRole('button', { name: '展开分组「基础设施」' })).toHaveAttribute('aria-expanded', 'false');

  // Create second group '研究' and reorder '研究' above '基础设施' via group menu.
  await user.click(within(agentNav).getByRole('button', { name: '新建分组' }));
  const secondDialog = await screen.findByRole('dialog');
  await user.type(within(secondDialog).getByLabelText('分组名称'), '研究');
  await user.click(within(secondDialog).getByRole('button', { name: '创建分组' }));
  await waitFor(() => expect(backend.getGroups().order).toEqual(['基础设施', '研究']));

  await user.click(within(agentNav).getByRole('button', { name: '分组「研究」操作' }));
  await user.click(await screen.findByRole('menuitem', { name: '上移分组' }));
  await waitFor(() => expect(backend.getGroups().order).toEqual(['研究', '基础设施']));

  // Rename '基础设施' to '云平台'.
  await user.click(within(agentNav).getByRole('button', { name: '分组「基础设施」操作' }));
  await user.click(await screen.findByRole('menuitem', { name: '重命名分组' }));
  const renameDialog = await screen.findByRole('dialog');
  const renameInput = within(renameDialog).getByLabelText('分组名称');
  await user.clear(renameInput);
  await user.type(renameInput, '云平台');
  await user.click(within(renameDialog).getByRole('button', { name: '保存' }));
  await waitFor(() => expect(backend.getGroups().order).toEqual(['研究', '云平台']));
  expect(backend.getAgents().find((a) => a.id === 'a1')?.category).toBe('云平台');

  // Safely dissolve '云平台': dialog explains no agent is deleted, and a1 moves back to uncategorized.
  await user.click(within(agentNav).getByRole('button', { name: '分组「云平台」操作' }));
  await user.click(await screen.findByRole('menuitem', { name: '删除分组' }));
  const confirmDialog = await screen.findByRole('dialog');
  expect(within(confirmDialog).getByText(/绝不会删除任何智能体/)).toBeVisible();
  await user.click(within(confirmDialog).getByRole('button', { name: '确认解散分组' }));

  await waitFor(() => expect(backend.getGroups().order).toEqual(['研究']));
  expect(backend.getAgents()).toHaveLength(3);
  expect(backend.getAgents().find((a) => a.id === 'a1')?.category).toBeNull();
  expect(calls.some((w) => w.path === '/api/projects/categories/rename')).toBe(true);
});

test('agent menu supports up/down reordering and identity editing (icon, emoji, monogram) synced to sidebar and topbar', async () => {
  const backend = makeMockBackend([
    { id: 'a1', name: '算力调度' },
    { id: 'a2', name: '个人生活' },
  ]);

  const { user } = open('#/agents/a1/settings', backend.handler);
  await screen.findByRole('heading', { level: 1, name: '算力调度' });

  const agentNav = screen.getByRole('navigation', { name: '智能体' });

  // Move '个人生活' up via sidebar `...` menu.
  await user.click(within(agentNav).getByRole('button', { name: '个人生活 快捷操作' }));
  await user.click(await screen.findByRole('menuitem', { name: '上移一位' }));
  await waitFor(() => expect(backend.getAgents().map((a) => a.id)).toEqual(['a2', 'a1']));

  // Open identity editor via sidebar `...` menu on a2, pick Emoji 🚀 + amber color.
  await user.click(within(agentNav).getByRole('button', { name: '个人生活 快捷操作' }));
  await user.click(await screen.findByRole('menuitem', { name: '外观与图标' }));
  const dialog = await screen.findByRole('dialog');
  await user.click(within(dialog).getByRole('tab', { name: 'Emoji' }));
  // Verify invalid emoji shows validation error and disables save.
  const emojiInput = within(dialog).getByLabelText('自定义单个 Emoji');
  await user.clear(emojiInput);
  await user.type(emojiInput, 'AB');
  expect(within(dialog).getByRole('alert')).toBeVisible();
  expect(within(dialog).getByRole('button', { name: '保存外观' })).toBeDisabled();
  // Pick valid quick emoji + color.
  await user.click(within(dialog).getByRole('button', { name: '🏠' }));
  await user.click(within(dialog).getByRole('radio', { name: '琥珀' }));
  await user.click(within(dialog).getByRole('button', { name: '保存外观' }));

  await waitFor(() => expect(backend.getAgents().find((a) => a.id === 'a2')?.identity).toEqual({
    kind: 'emoji',
    value: '🏠',
    color: 'amber',
  }));
  const a2Mark = within(agentNav).getByRole('link', { name: /个人生活/ }).querySelector('.project-mark');
  expect(a2Mark).toHaveAttribute('data-agent-color', 'amber');
  expect(a2Mark).toHaveAttribute('data-agent-identity-kind', 'emoji');

  // Edit a1 identity inline in Agent Settings page and verify topbar + sidebar sync together.
  const settings = document.querySelector('[data-slot="v1-agent-settings"]') as HTMLElement;
  await user.click(within(settings).getByRole('button', { name: '更换外观' }));
  const editor = settings.querySelector('[data-slot="v1-agent-identity-editor"]') as HTMLElement;
  await user.click(within(editor).getByRole('tab', { name: '图标' }));
  await user.click(within(editor).getByRole('button', { name: '火箭' }));
  await user.click(within(editor).getByRole('radio', { name: '翠绿' }));
  await user.click(within(editor).getByRole('button', { name: '保存外观' }));

  await waitFor(() => expect(backend.getAgents().find((a) => a.id === 'a1')?.identity).toEqual({
    kind: 'icon',
    value: 'rocket',
    color: 'emerald',
  }));
  const topbar = document.querySelector('[data-slot="v1-topbar"]') as HTMLElement;
  expect(topbar.querySelector('.project-mark')).toHaveAttribute('data-agent-color', 'emerald');
  expect(topbar.querySelector('.project-mark')).toHaveAttribute('data-agent-identity-kind', 'icon');
  const a1SidebarMark = within(agentNav).getByRole('link', { name: /算力调度/ }).querySelector('.project-mark');
  expect(a1SidebarMark).toHaveAttribute('data-agent-color', 'emerald');

  // Reset a1 identity back to deterministic non-gray auto color.
  await user.click(within(settings).getByRole('button', { name: '更换外观' }));
  const resetEditor = settings.querySelector('[data-slot="v1-agent-identity-editor"]') as HTMLElement;
  await user.click(within(resetEditor).getByRole('button', { name: '恢复默认' }));
  await waitFor(() => expect(backend.getAgents().find((a) => a.id === 'a1')?.identity).toBeNull());
  expect(topbar.querySelector('.project-mark')).toHaveAttribute('data-agent-color', deriveAgentColor('a1', '算力调度'));
  expect(topbar.querySelector('.project-mark')).not.toHaveAttribute('data-agent-color', 'slate');
});

test('command palette displays custom agent identity mark when searching', async () => {
  const backend = makeMockBackend([
    { id: 'a1', name: '天体力学', identity: { kind: 'icon', value: 'sparkles', color: 'violet' }, category: '研究' },
  ], { order: ['研究'], collapsed: [] });

  const { user } = open('#/dispatch', backend.handler);
  await screen.findByRole('heading', { level: 1, name: '派发态势' });

  await user.click(screen.getByRole('button', { name: '命令面板' }));
  const dialog = await screen.findByRole('dialog');
  const input = within(dialog).getByRole('combobox');
  await user.type(input, '天体');

  const option = await within(dialog).findByRole('option', { name: /天体力学/ });
  const mark = option.querySelector('.project-mark');
  expect(mark).toHaveAttribute('data-agent-color', 'violet');
  expect(mark).toHaveAttribute('data-agent-identity-kind', 'icon');
});
