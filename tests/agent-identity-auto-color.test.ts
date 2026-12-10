// Guards the failures a project with no chosen look used to have: every agent drawn as the same
// gray square, a page that cannot tell a color the service derived from one the owner picked, a
// manual color (slate back included) being overridden by the derivation anyway, and a derivation
// that is not stable across reads or crashes on a name whose first grapheme the abbr rules refuse.
import './guard.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  AGENT_COLOR_IDS,
  DEFAULT_AGENT_COLOR,
  deriveAgentColor,
  effectiveProjectIdentity,
} from '../shared/agent-identity.ts';
import { consoleApp } from './console-helpers.ts';
import { fixture, USER } from './helpers.ts';

const NEVER_DERIVED = DEFAULT_AGENT_COLOR;

const json = async (response: Response): Promise<any> => response.json();

test('a derived color is stable, never the default gray, and spreads projects across the palette', () => {
  const first = deriveAgentColor('01ARZ3NDEKTSV4RRFFQ69G5FAV', '门户');
  assert.equal(first, deriveAgentColor('01ARZ3NDEKTSV4RRFFQ69G5FAV', '门户'), '同 id 同名字永远同色');
  assert.ok((AGENT_COLOR_IDS as readonly string[]).includes(first));
  assert.notEqual(first, NEVER_DERIVED, '派生配色不能是未设色默认的灰色');
  assert.notEqual(
    deriveAgentColor('01ARZ3NDEKTSV4RRFFQ69G5FAV', '门户'),
    deriveAgentColor('01ARZ3NDEKTSV4RRFFQ69G5FAW', '门户'),
    '只差一个字符的两个 id 不该总落在同一色',
  );
  const colors = new Set(Array.from({ length: 40 }, (_, i) => deriveAgentColor(`01ARZ3NDEKTSV4RRFFQ69G5F${String(i).padStart(2, '0')}`, `项目 ${i}`)));
  assert.ok(colors.size > 1, '派生配色要在调色板里散开，不能永远一个色');
  assert.ok(!colors.has(NEVER_DERIVED), '派生配色永远不碰默认灰');
});

test('a stored identity always wins, an absent one is derived with the auto mark', () => {
  const chosen = { kind: 'icon' as const, value: 'cpu', color: 'slate' as const };
  assert.deepEqual(effectiveProjectIdentity('p1', '门户', chosen), { identity: chosen, auto: false }, '手动改回 slate 也是主人的选择');
  const derived = effectiveProjectIdentity('p1', '门户', null);
  assert.equal(derived.auto, true);
  assert.notEqual(derived.identity.color, NEVER_DERIVED);
  assert.equal(derived.identity.kind, 'abbr');
  assert.equal(derived.identity.value, '门');
  // A name whose first grapheme the abbr rules refuse (a format character) still yields a valid
  // identity instead of failing the project's creation.
  const awkward = effectiveProjectIdentity('p2', '\u200d零宽', null);
  assert.equal(awkward.identity.value, '');
  assert.notEqual(awkward.identity.color, NEVER_DERIVED);
  assert.deepEqual(effectiveProjectIdentity('p2', '\u200d零宽', null).identity, awkward.identity);
});

// docs/design/console.md / project-organization: the identity settings row is the one authority;
// deriving on the read is what lets every project written by an older build stop being gray
// without a migration that would rewrite a stored row.
test('a project that stored no identity reads back with a derived non-gray one and the auto mark', async (t) => {
  const { f, get } = await consoleApp(t);
  const projectId = f.projectId;
  f.ledger.setProjectIdentity(projectId, null, USER);

  const listed = (await json(await get('/api/projects'))).projects.find((each: { id: string }) => each.id === projectId);
  assert.ok(listed, '项目要在清单里');
  assert.equal(listed.identity_auto, true, '没有存过的配色要标成自动派生');
  assert.notEqual(listed.identity.color, NEVER_DERIVED);
  assert.equal(listed.identity.kind, 'abbr');

  const one = (await json(await get(`/api/projects/${encodeURIComponent(projectId)}`))).project;
  assert.deepEqual(one.identity, listed.identity, '单读和列表读到的外观是同一个');
  assert.equal(one.identity_auto, true);

  const state = await json(await get('/api/state'));
  const fromState = state.projects.find((each: { id: string }) => each.id === projectId);
  assert.deepEqual(fromState.identity, listed.identity, '状态轮询里也是同一个外观');
  assert.equal(fromState.identity_auto, true);

  const again = (await json(await get(`/api/projects/${encodeURIComponent(projectId)}`))).project;
  assert.deepEqual(again.identity, one.identity, '再读一次还是同一个色');
});

test('a manual color is stored and read back as chosen, slate included, and never re-derived', async (t) => {
  const { f, get, send } = await consoleApp(t);
  const path = `/api/projects/${encodeURIComponent(f.projectId)}`;
  f.ledger.setProjectIdentity(f.projectId, null, USER);
  assert.equal((await json(await get(path))).project.identity_auto, true);

  const slate = await send('PUT', path, { identity: { kind: 'icon', value: 'cpu', color: 'slate' } });
  assert.equal(slate.status, 200);
  const saved = (await json(slate)).project;
  assert.deepEqual(saved.identity, { kind: 'icon', value: 'cpu', color: 'slate' });
  assert.equal(saved.identity_auto, false, '存过的外观不再算自动派生');
  assert.deepEqual((await json(await get(path))).project.identity, saved.identity, '持久覆盖，不被派生盖掉');
  assert.equal(f.ledger.projectIdentities()[f.projectId]!.color, 'slate');

  const coloured = await send('PUT', path, { identity: { kind: 'emoji', value: '🚀', color: 'violet' } });
  assert.deepEqual((await json(coloured)).project.identity, { kind: 'emoji', value: '🚀', color: 'violet' });
  const cleared = await send('PUT', path, { identity: null });
  assert.equal((await json(cleared)).project.identity_auto, true, '清掉之后回到自动派生');
});

test('a project created without a chosen look stores a derived non-gray identity in the same step', async (t) => {
  const { f, post } = await consoleApp(t);
  const made = await post('/api/projects', { name: '新智能体' });
  assert.equal(made.status, 201);
  const created = (await json(made)).project;
  assert.equal(created.identity_auto, false, '建项目时就把配色落盘，所以读回不是自动标记');
  assert.notEqual(created.identity.color, NEVER_DERIVED);
  assert.equal(created.identity.value, '新');
  assert.deepEqual(f.ledger.projectIdentities()[created.id], created.identity, '同一事务里写进了 identity 设置');
  const changes = f.peek<{ detail_json: string }>(
    "SELECT detail_json FROM change WHERE action = 'project.identity' AND json_extract(detail_json, '$.project_id') = ?", created.id);
  assert.equal(changes.length, 1, '落盘配色记一条审计');

  const explicit = await post('/api/projects', { name: '选了色的', identity: { kind: 'icon', value: 'bot', color: 'emerald' } });
  assert.deepEqual((await json(explicit)).project.identity, { kind: 'icon', value: 'bot', color: 'emerald' }, '调用方显式传的配色优先');
});

test('a stored identity survives a reopen; a project from an older build has none and still reads colored', async (t) => {
  const f = fixture(t);
  const projectId = f.projectId;
  f.ledger.setProjectIdentity(projectId, { kind: 'emoji', value: '🛰️', color: 'teal' }, USER);
  const reopened = f.open({});
  assert.deepEqual(reopened.projectIdentities()[projectId], { kind: 'emoji', value: '🛰️', color: 'teal' });
  const kept = effectiveProjectIdentity(projectId, reopened.getProject(projectId).name, reopened.projectIdentities()[projectId]!);
  assert.equal(kept.auto, false);

  // What an older build left: no identity row at all. Nothing is rewritten, and the read still
  // answers a non-gray look — the zero-migration promise.
  reopened.setProjectIdentity(projectId, null, USER);
  const older = reopened.projectIdentities()[projectId];
  assert.equal(older, undefined);
  const derived = effectiveProjectIdentity(projectId, reopened.getProject(projectId).name, older);
  assert.equal(derived.auto, true);
  assert.notEqual(derived.identity.color, NEVER_DERIVED);
});
