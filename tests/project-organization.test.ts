// Guards Wave 2D agent identity persistence/validation and server-persisted sidebar groups:
// - Agent identity (curated Lucide icon, single emoji, or 1-2 char abbreviation + 8 OKLCH colors)
//   persists in ledger `setting` without bumping schema version 68, is projected on both full and
//   sidebar project views, rejects invalid icons/colors/emojis/abbreviations, and cleans up on delete.
// - Sidebar groups (create empty group, reorder groups, collapse/expand, rename, safe dissolve)
//   persist server-side across reloads/devices, keep schema version 68, and dissolving a group
//   ALWAYS returns its projects to uncategorized without deleting any project.
// - Atomic cross-group move + reorder updates category/pinned and sort_order in one transaction
//   while preserving unrelated bucket ordering.
import './guard.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SCHEMA_VERSION } from '../service/db.ts';
import { InputError } from '../service/errors.ts';
import { NODE_PROTOCOL } from '../shared/node-protocol.ts';
import {
  AGENT_COLOR_IDS,
  AGENT_ICON_IDS,
  isSingleEmoji,
  validateAgentIdentity,
} from '../shared/agent-identity.ts';
import { consoleApp } from './console-helpers.ts';
import { fixture, USER } from './helpers.ts';

const json = async (response: Response): Promise<any> => response.json();

test('zero-migration invariant: schema stays 68 and node protocol stays 7', () => {
  assert.equal(SCHEMA_VERSION, 68);
  assert.equal(NODE_PROTOCOL, 7);
  assert.equal(AGENT_COLOR_IDS.length, 8);
  assert.ok(AGENT_ICON_IDS.length >= 18 && AGENT_ICON_IDS.length <= 24);
});

test('agent identity validator accepts curated icons, single emojis, and 1-2 char abbrs while rejecting invalid values', () => {
  assert.deepEqual(validateAgentIdentity({ kind: 'icon', value: 'terminal', color: 'indigo' }), {
    ok: true,
    value: { kind: 'icon', value: 'terminal', color: 'indigo' },
  });
  assert.deepEqual(validateAgentIdentity({ kind: 'emoji', value: '🚀', color: 'amber' }), {
    ok: true,
    value: { kind: 'emoji', value: '🚀', color: 'amber' },
  });
  assert.deepEqual(validateAgentIdentity({ kind: 'emoji', value: '🛠️', color: 'teal' }), {
    ok: true,
    value: { kind: 'emoji', value: '🛠️', color: 'teal' },
  });
  assert.deepEqual(validateAgentIdentity({ kind: 'abbr', value: 'ai', color: 'violet' }), {
    ok: true,
    value: { kind: 'abbr', value: 'AI', color: 'violet' },
  });
  assert.deepEqual(validateAgentIdentity({ kind: 'abbr', value: '核心', color: 'emerald' }), {
    ok: true,
    value: { kind: 'abbr', value: '核心', color: 'emerald' },
  });
  // Default empty abbr + slate normalizes to null so storage stays clean.
  assert.deepEqual(validateAgentIdentity({ kind: 'abbr', value: '', color: 'slate' }), {
    ok: true,
    value: null,
  });
  assert.deepEqual(validateAgentIdentity(null), { ok: true, value: null });

  // Invalid colors, icons, emojis, abbreviations, and extra keys are rejected.
  assert.equal(validateAgentIdentity({ kind: 'icon', value: 'terminal', color: '#ff0000' }).ok, false);
  assert.equal(validateAgentIdentity({ kind: 'icon', value: 'neon-pink', color: 'indigo' }).ok, false);
  assert.equal(validateAgentIdentity({ kind: 'icon', value: '../evil', color: 'indigo' }).ok, false);
  assert.equal(validateAgentIdentity({ kind: 'emoji', value: '🚀🔥', color: 'rose' }).ok, false);
  assert.equal(validateAgentIdentity({ kind: 'emoji', value: 'AB', color: 'rose' }).ok, false);
  assert.equal(validateAgentIdentity({ kind: 'emoji', value: '', color: 'rose' }).ok, false);
  assert.equal(validateAgentIdentity({ kind: 'abbr', value: 'ABC', color: 'sky' }).ok, false);
  assert.equal(validateAgentIdentity({ kind: 'abbr', value: 'a\nb', color: 'sky' }).ok, false);
  assert.equal(validateAgentIdentity({ kind: 'image', value: 'https://x', color: 'sky' }).ok, false);
  assert.equal(validateAgentIdentity({ kind: 'icon', value: 'terminal', color: 'indigo', extra: 1 }).ok, false);
  assert.equal(isSingleEmoji('👨‍💻'), true);
  assert.equal(isSingleEmoji('<script>'), false);
});

test('ledger persists project identity, validates strictly, audits changes, and cleans up on project delete', (t) => {
  const f = fixture(t);
  const p2 = f.ledger.createProject({ name: '算力调度' }, USER);

  // A project that chose no look still gets one of its own, derived from its id and name in the
  // transaction that creates it (shared/agent-identity.ts): every agent stops being the same gray
  // square without any stored row being rewritten. Stored, so a page reads it exactly as an edit.
  const derived = f.ledger.projectIdentity(p2);
  assert.equal(derived?.kind, 'abbr');
  assert.notEqual(derived?.color, 'slate', '派生配色不能是未设色默认的灰色');

  const saved = f.ledger.setProjectIdentity(p2, { kind: 'icon', value: 'cpu', color: 'indigo' }, USER);
  assert.deepEqual(saved, { kind: 'icon', value: 'cpu', color: 'indigo' });
  assert.deepEqual(f.ledger.projectIdentity(p2), { kind: 'icon', value: 'cpu', color: 'indigo' });

  // Invalid icon or color throws InputError without mutating stored value.
  assert.throws(() => f.ledger.setProjectIdentity(p2, { kind: 'icon', value: 'not-a-real-icon', color: 'indigo' }, USER), InputError);
  assert.throws(() => f.ledger.setProjectIdentity(p2, { kind: 'icon', value: 'cpu', color: 'rainbow' as any }, USER), InputError);
  assert.deepEqual(f.ledger.projectIdentity(p2), { kind: 'icon', value: 'cpu', color: 'indigo' });

  // Resetting to null clears the entry cleanly.
  assert.equal(f.ledger.setProjectIdentity(p2, null, USER), null);
  assert.equal(f.ledger.projectIdentity(p2), null);

  // Re-set then delete project: identity entry is cleaned up in the same transaction.
  f.ledger.setProjectIdentity(p2, { kind: 'emoji', value: '🚀', color: 'rose' }, USER);
  f.ledger.deleteProject(p2, '算力调度', USER);
  assert.equal(f.ledger.projectIdentities()[p2], undefined);
  assert.ok(f.peek(`SELECT 1 FROM change WHERE action = 'project.identity'`).length >= 2);
});

test('ledger persists sidebar groups (create empty, reorder, collapse, rename, safe dissolve without deleting projects)', (t) => {
  const f = fixture(t);
  const p1 = f.ledger.createProject({ name: '研发核心' }, USER);
  const p2 = f.ledger.createProject({ name: '日常助手' }, USER);

  // Empty by default: zero noise.
  assert.deepEqual(f.ledger.sidebarGroups(), { order: [], collapsed: [] });

  // Create two empty groups before assigning any project.
  f.ledger.updateSidebarGroups({ create: '工程' }, USER);
  f.ledger.updateSidebarGroups({ create: '生活' }, USER);
  assert.deepEqual(f.ledger.sidebarGroups(), { order: ['工程', '生活'], collapsed: [] });

  // Reorder groups and collapse one.
  f.ledger.updateSidebarGroups({ order: ['生活', '工程'] }, USER);
  f.ledger.updateSidebarGroups({ toggle_collapse: { category: '生活', collapsed: true } }, USER);
  assert.deepEqual(f.ledger.sidebarGroups(), { order: ['生活', '工程'], collapsed: ['生活'] });

  // Assign projects into groups; assigning a brand-new category automatically tracks it in order.
  f.ledger.setProjectCategory(p1, '工程', USER);
  f.ledger.setProjectCategory(p2, '生活', USER);
  assert.deepEqual(f.ledger.sidebarGroups().order, ['生活', '工程']);

  // Rename preserves both group order slot and collapsed state.
  assert.equal(f.ledger.renameProjectCategory('生活', '个人生活', USER), 1);
  assert.equal(f.ledger.getProject(p2).category, '个人生活');
  assert.deepEqual(f.ledger.sidebarGroups(), { order: ['个人生活', '工程'], collapsed: ['个人生活'] });

  // Renaming an empty group works even with 0 projects inside.
  f.ledger.updateSidebarGroups({ create: '空组' }, USER);
  f.ledger.renameProjectCategory('空组', '待定组', USER);
  assert.deepEqual(f.ledger.sidebarGroups().order, ['个人生活', '工程', '待定组']);

  // Dissolving a group clears matching projects back to uncategorized and NEVER deletes projects.
  const countBefore = f.ledger.listProjects().length;
  assert.equal(f.ledger.renameProjectCategory('工程', null, USER), 1);
  assert.equal(f.ledger.listProjects().length, countBefore, '解散分组绝不删除任何项目');
  assert.equal(f.ledger.getProject(p1).category, null);
  assert.deepEqual(f.ledger.sidebarGroups().order, ['个人生活', '待定组']);

  // Dissolving a collapsed group also clears its collapsed entry.
  assert.equal(f.ledger.renameProjectCategory('个人生活', null, USER), 1);
  assert.equal(f.ledger.getProject(p2).category, null);
  assert.deepEqual(f.ledger.sidebarGroups().collapsed, []);
});

test('HTTP API persists agent identity, sidebar groups, and atomic cross-group move + reorder across full and sidebar views', async (t) => {
  const { f, get, post, send } = await consoleApp(t);
  const a1 = (await json(await post('/api/projects', { name: 'Alpha' }))).project.id as string;
  const a2 = (await json(await post('/api/projects', { name: 'Beta' }))).project.id as string;
  const a3 = (await json(await post('/api/projects', { name: 'Gamma' }))).project.id as string;

  // Update identity via PUT /api/projects/:id.
  const idRes = await send('PUT', `/api/projects/${encodeURIComponent(a1)}`, {
    identity: { kind: 'icon', value: 'rocket', color: 'emerald' },
  });
  assert.equal(idRes.status, 200);
  assert.deepEqual((await json(idRes)).project.identity, { kind: 'icon', value: 'rocket', color: 'emerald' });

  // Invalid identity is rejected with 400.
  const badColor = await send('PUT', `/api/projects/${encodeURIComponent(a1)}`, {
    identity: { kind: 'icon', value: 'rocket', color: 'hotpink' },
  });
  assert.equal(badColor.status, 400);
  const badIcon = await send('PUT', `/api/projects/${encodeURIComponent(a1)}`, {
    identity: { kind: 'icon', value: 'unknown-icon', color: 'indigo' },
  });
  assert.equal(badIcon.status, 400);

  // Create groups, reorder groups, and collapse via PUT /api/projects/sidebar-groups.
  const g1 = await send('PUT', '/api/projects/sidebar-groups', { create: '平台' });
  assert.equal(g1.status, 200);
  const g2 = await send('PUT', '/api/projects/sidebar-groups', { create: '研究' });
  assert.equal(g2.status, 200);
  const gOrder = await send('PUT', '/api/projects/sidebar-groups', {
    order: ['研究', '平台'],
    toggle_collapse: { category: '研究', collapsed: true },
  });
  assert.equal(gOrder.status, 200);
  const gOrderBody = await json(gOrder);
  assert.deepEqual(gOrderBody.sidebar_groups, { order: ['研究', '平台'], collapsed: ['研究'] });

  // Atomic move + reorder via POST /api/projects/reorder: move a2 into '平台', then move a1 into '平台' before a2.
  assert.equal((await send('PUT', `/api/projects/${encodeURIComponent(a2)}`, { category: '平台' })).status, 200);
  const crossMove = await post('/api/projects/reorder', {
    project_ids: [a1, a2],
    move: { id: a1, category: '平台', pinned: false },
  });
  assert.equal(crossMove.status, 200);

  // Verify both GET /api/projects and GET /api/projects?view=sidebar reflect identical identity, groups, and order.
  const full = await json(await get('/api/projects'));
  const sidebar = await json(await get('/api/projects?view=sidebar'));
  assert.deepEqual(sidebar.sidebar_groups, { order: ['研究', '平台'], collapsed: ['研究'] });
  assert.deepEqual(full.sidebar_groups, sidebar.sidebar_groups);

  const sidebarA1 = sidebar.projects.find((p: any) => p.id === a1);
  const fullA1 = full.projects.find((p: any) => p.id === a1);
  assert.deepEqual(sidebarA1.identity, { kind: 'icon', value: 'rocket', color: 'emerald' });
  assert.deepEqual(fullA1.identity, sidebarA1.identity);
  assert.equal(sidebarA1.category, '平台');

  const platformIds = sidebar.projects.filter((p: any) => p.category === '平台').map((p: any) => p.id);
  assert.deepEqual(platformIds, [a1, a2]);

  // Dissolve '平台' safely: a1 and a2 return to uncategorized and remain intact.
  const dissolve = await post('/api/projects/categories/rename', { from: '平台', to: null });
  assert.equal(dissolve.status, 200);
  const after = await json(await get('/api/projects?view=sidebar'));
  assert.deepEqual(after.sidebar_groups.order, ['研究']);
  assert.equal(after.projects.find((p: any) => p.id === a1)?.category, null);
  assert.equal(after.projects.find((p: any) => p.id === a2)?.category, null);
  assert.equal(after.projects.find((p: any) => p.id === a3)?.name, 'Gamma');
  assert.equal(after.projects.length, f.ledger.listProjects().length);
});
