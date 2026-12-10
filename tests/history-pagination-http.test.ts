// Guards the HTTP history reads against the failure the console used to have: an endpoint that
// answers an entire table with no way to ask for the rest, a page that cannot say whether anything
// follows, a cursor that silently restarts (showing the same rows again) or silently ends (hiding
// the rest), and a nonsense `limit` being read as "all of it".
import './guard.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { HttpOptions } from '../service/http.ts';
import { consoleApp } from './console-helpers.ts';
import { fixture, USER } from './helpers.ts';

const ULID = /^[0-9A-Z]{26}$/;

test('the inbox history pages both streams and says whether more follows', async (t) => {
  const { f, get } = await consoleApp(t);
  // What the fixture already left behind (the host machine's own registration is one incident),
  // read before this test adds anything of its own.
  const before = await (await get('/api/inbox/history?limit=200')).json() as { incidents: unknown[]; outbox: unknown[] };
  assert.deepEqual(before.outbox, [], '这个用例自己造的通知是唯一一批');
  const incidentTotal = before.incidents.length + 3;
  // Three device decisions: real change rows, one incident each.
  for (const device of ['笔记本', '台式机', '平板']) {
    f.ledger.recordDeviceLoginDecision(true, { entry: 'inside', device }, USER);
  }
  // Three resolved delivery failures, the other stream of the same page.
  const failures = [0, 1, 2].map(() => f.ledger.outbox.enqueue('wecom', 'note', {}));
  for (const row of failures) {
    f.force("UPDATE outbox SET state = 'given_up', first_failed_at = created_at, error = 'offline' WHERE id = ?", row.id);
  }
  f.ledger.outbox.confirmReceivedBatch(failures.map((row) => row.id), { actor: 'console' });

  const first = await (await get('/api/inbox/history?limit=2')).json() as {
    outbox: { id: string }[]; incidents: { id: string }[]; has_more: boolean; next_cursor: string | null;
  };
  assert.equal(first.outbox.length, 2);
  assert.equal(first.incidents.length, 2);
  assert.equal(first.has_more, true);
  assert.match(first.next_cursor!, /^[0-9A-Z]{26}\|[0-9A-Z]{26}$/, '两个流的位置都要在游标里');

  const second = await (await get(`/api/inbox/history?limit=2&cursor=${encodeURIComponent(first.next_cursor!)}`)).json() as typeof first;
  assert.equal(second.outbox.length, 1, '第二页只剩一条已停止自动重试的通知');
  assert.equal(second.incidents.length, incidentTotal - 2);
  const ids = (page: typeof first) => [...page.outbox, ...page.incidents].map((row) => row.id);
  assert.equal(new Set(ids(first)).size, ids(first).length, '一页之内不重复');
  assert.deepEqual(ids(second).filter((id) => ids(first).includes(id)), [], '翻页不把上一页的行再给一次');
  assert.equal(ids(first).length + ids(second).length, 3 + incidentTotal, '两页正好读完，一条不漏');
  assert.equal(second.has_more, false);
  assert.equal(second.next_cursor, null, '读完就没有下一页');
});

test('an approval page follows the order it was asked for, ties included, without losing or repeating a row', async (t) => {
  const { f, get } = await consoleApp(t);
  const ids = ['一', '二', '三'].map((label) => f.ledger.openApproval(f.queuedTask().id, [{ question: `选 ${label}？` }], USER));
  for (const id of ids) f.ledger.answerApproval(id, ['好的'], 'router', 'router');
  // Two of them decided at the same moment: the tiebreak is the part paging can get wrong.
  const sameAt = '2026-01-01T00:00:00.000Z';
  f.force('UPDATE approval SET decided_at = ? WHERE id IN (?, ?)', sameAt, ids[0], ids[1]);

  const newest = await (await get('/api/approvals?order=desc&limit=1')).json() as { approvals: { id: string }[]; has_more: boolean; next_cursor: string | null };
  assert.equal(newest.approvals.length, 1);
  assert.equal(newest.has_more, true);
  const collected: string[] = newest.approvals.map((card) => card.id);
  let cursor: string | null = newest.next_cursor;
  for (let page = 0; page < 4 && cursor !== null; page += 1) {
    const next = await (await get(`/api/approvals?order=desc&limit=1&cursor=${encodeURIComponent(cursor)}`)).json() as typeof newest;
    collected.push(...next.approvals.map((card) => card.id));
    cursor = next.has_more ? next.next_cursor : null;
  }
  assert.deepEqual(new Set(collected), new Set(ids), '倒序翻页不漏');

  const ascending = await (await get('/api/approvals?limit=2')).json() as typeof newest;
  assert.deepEqual(ascending.approvals.map((card) => card.id), ids.slice(0, 2), '默认还是按登记顺序，每页两条');
  assert.equal(ascending.has_more, true);
  const rest = await (await get(`/api/approvals?limit=2&cursor=${encodeURIComponent(ascending.next_cursor!)}`)).json() as typeof newest;
  assert.deepEqual(rest.approvals.map((card) => card.id), [ids[2]]);
  assert.equal(rest.has_more, false);
  assert.equal(rest.next_cursor, null);
});

test('the history reads refuse a nonsense limit or cursor instead of reading everything', async (t) => {
  const { f, get } = await consoleApp(t);
  for (const query of ['limit=0', 'limit=-3', 'limit=abc', 'limit=1.5']) {
    const response = await get(`/api/inbox/history?${query}`);
    assert.equal(response.status, 400, `/api/inbox/history?${query}`);
    assert.equal((await get(`/api/approvals?${query}`)).status, 400, `/api/approvals?${query}`);
  }
  assert.equal((await get('/api/inbox/history?cursor=not-a-ulid')).status, 400);
  assert.equal((await get('/api/approvals?cursor=not-a-ulid')).status, 400);
  assert.equal((await get(`/api/tasks/${encodeURIComponent(f.queuedTask().id)}/facts?limit=0`)).status, 400);

  const capped = await (await get('/api/inbox/history?limit=9999')).json() as { has_more: boolean };
  assert.equal(capped.has_more, false, '超过上限只截到上限，不报错');
});

test('a page asks for no more than the ceiling even when the caller asks for more', async (t) => {
  const { f, get } = await consoleApp(t);
  for (let i = 0; i < 4; i += 1) f.ledger.openApproval(f.queuedTask().id, [{ question: `问 ${i}？` }], USER);
  const page = await (await get('/api/approvals?limit=200')).json() as { approvals: unknown[]; has_more: boolean };
  assert.equal(page.approvals.length, 4, '少于上限就全给');
  assert.equal(page.has_more, false);
  const capped = await (await get('/api/approvals?limit=9999')).json() as { approvals: unknown[]; has_more: boolean };
  assert.equal(capped.approvals.length, 4, '上限以外的数只截到上限');
  assert.equal(capped.has_more, false);
});

test('the proposals page carries a total for the status it filtered on', async (t) => {
  const rows = [
    { id: 'p1', status: 'pending', summary: '一' },
    { id: 'p2', status: 'pending', summary: '二' },
    { id: 'p3', status: 'applied', summary: '三' },
  ];
  const asked: unknown[] = [];
  const configProposals = {
    list: (opts?: { status?: string }) => {
      asked.push(opts);
      return rows.filter((row) => (opts?.status === undefined ? true : row.status === opts.status));
    },
  } as unknown as NonNullable<HttpOptions['configProposals']>;
  const { get } = await consoleApp(t, { configProposals });
  const page = await (await get('/api/config-proposals?status=pending&limit=1')).json() as {
    proposals: typeof rows; total: number; has_more: boolean; agent_auto_apply: boolean;
  };
  assert.deepEqual(asked, [{ status: 'pending' }]);
  assert.deepEqual(page.proposals.map((row) => row.id), ['p1']);
  assert.equal(page.total, 2, 'total 是过滤后的条数，不是这一页的条数');
  assert.equal(page.has_more, true);
  assert.equal(typeof page.agent_auto_apply, 'boolean');

  const all = await (await get('/api/config-proposals')).json() as { proposals: typeof rows; total: number };
  assert.equal(all.total, 3);
  assert.equal(all.proposals.length, 3, '没有 status 就是全部');
});

test('an unparameterised request gets the default page, not the whole table', async (t) => {
  // What the console gets when it asks for nothing in particular: one bounded page plus the
  // cursor for the rest, rather than every row the tables hold.
  const { f, get } = await consoleApp(t);
  const before = await (await get('/api/inbox/history?limit=200')).json() as { incidents: unknown[] };
  for (let i = 0; i < 60; i += 1) f.ledger.recordDeviceLoginDecision(true, { entry: 'inside', device: `设备 ${i}` }, USER);
  const total = before.incidents.length + 60;
  const page = await (await get('/api/inbox/history')).json() as { incidents: unknown[]; has_more: boolean; next_cursor: string | null };
  assert.equal(page.incidents.length, Math.min(50, total), '默认一页 50 条');
  assert.equal(page.has_more, total > 50);
  assert.ok(page.next_cursor);
  const rest = await (await get(`/api/inbox/history?cursor=${encodeURIComponent(page.next_cursor!)}`)).json() as typeof page;
  assert.equal(rest.incidents.length, Math.max(0, total - 50), '第二页正好读完剩下的');
  assert.equal(rest.has_more, false);
  assert.ok(ULID.test(page.next_cursor!.split('|')[1]!), '游标是登记号，不是页码');
});
