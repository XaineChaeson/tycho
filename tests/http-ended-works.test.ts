// Guards against ended work piling up on every page read (the side column's listing and the
// overview carrying every work the ledger ever held), and against what is cut from them being
// lost: an ended work no page reaches, a page of the ended list that skips or repeats one, a
// filter by project or by words that lets the wrong work through, and a work with a child
// still going counted as ended.
import './guard.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { workSummaries } from '../service/work-summary.ts';
import { RECENT_ENDED } from '../shared/labels.ts';
import { consoleApp } from './console-helpers.ts';
import { USER } from './helpers.ts';

const json = async (response: Response): Promise<any> => response.json();
const ids = (rows: { id: string }[]): string[] => rows.map(({ id }) => id);

// `count` works ended one minute apart, the last one ended first in the returned list.
function endWorks(f: Awaited<ReturnType<typeof consoleApp>>['f'], count: number, title = (n: number) => `已结束 ${n}`): string[] {
  const ended: string[] = [];
  for (let n = 0; n < count; n += 1) {
    const task = f.ledger.createTask({ projectId: f.projectId, title: title(n), goal: '目标' }, USER);
    f.ledger.abandonTask(task.id, '不要了', USER);
    f.force('UPDATE task SET closed_at = ? WHERE id = ?', new Date(Date.UTC(2026, 10, 1, 0, n)).toISOString(), task.id);
    ended.push(task.id);
  }
  return ended.reverse();
}

test('the listing carries every open work and only the most recent ended ones; the ended list pages through all of them', async (t) => {
  const { f, get } = await consoleApp(t);
  const ended = endWorks(f, RECENT_ENDED + 3);
  const open = [f.queuedTask().id, f.queuedTask().id];

  const listing = await json(await get('/api/tasks?top=1'));
  assert.deepEqual(new Set(ids(listing.tasks)), new Set([...open, ...ended.slice(0, RECENT_ENDED)]));

  const overview = await json(await get('/api/overview'));
  assert.deepEqual(ids(overview.recent), ended.slice(0, RECENT_ENDED));
  assert.deepEqual(new Set(ids(overview.moving)), new Set(open));

  const first = await json(await get('/api/tasks/ended?limit=4'));
  assert.equal(first.total, ended.length);
  assert.deepEqual(ids(first.works), ended.slice(0, 4));
  assert.equal(first.works[0].summary.ended_at, '2026-11-01T00:10:00.000Z');
  assert.equal(first.works[0].summary.dot, 'abandoned');
  const rest = await json(await get(`/api/tasks/ended?limit=4&after=${encodeURIComponent(first.next)}`));
  const last = await json(await get(`/api/tasks/ended?limit=4&after=${encodeURIComponent(rest.next)}`));
  assert.deepEqual([...ids(first.works), ...ids(rest.works), ...ids(last.works)], ended);
  assert.equal(last.next, null);
  assert.equal((await get('/api/tasks/ended', {})).status, 401);
});

test('the ended list filters by project and by words in the title, and refuses a page it cannot read', async (t) => {
  const { f, get } = await consoleApp(t);
  const [deploy] = endWorks(f, 1, () => '部署 Deploy 脚本');
  endWorks(f, 1, () => '别的事');
  const other = f.ledger.createProject({ name: '另一个', loginMode: 'all' }, USER);
  const elsewhere = f.ledger.createTask({ projectId: other, title: '另一个项目里的', goal: '目标' }, USER);
  f.ledger.abandonTask(elsewhere.id, '不要了', USER);

  assert.deepEqual(ids((await json(await get('/api/tasks/ended?q=deploy'))).works), [deploy]);
  assert.deepEqual(ids((await json(await get(`/api/tasks/ended?q=${encodeURIComponent(deploy!)}`))).works), [deploy], '编号也能搜到');
  f.force('UPDATE task SET closed_at = ? WHERE id = ?', '2020-05-03T18:00:00Z', deploy!);
  const historical = await json(await get('/api/tasks/ended?from=2020-05-03T00:00:00Z&to=2020-05-04T00:00:00Z&limit=1'));
  assert.deepEqual([ids(historical.works), historical.total, historical.next], [[deploy], 1, null]);
  assert.deepEqual(historical.works[0].run_spans, []);
  const theirs = await json(await get(`/api/tasks/ended?project=${other}`));
  assert.deepEqual([ids(theirs.works), theirs.total], [[elsewhere.id], 1]);
  assert.equal((await json(await get(`/api/tasks/ended?project=${f.projectId}`))).total, 2);
  for (const bad of ['limit=0', 'limit=abc', 'limit=1000', 'after=nonsense', 'from=nonsense', 'to=nonsense']) assert.equal((await get(`/api/tasks/ended?${bad}`)).status, 400, bad);
});

test('a work is ended only when everything under it has ended, at the time its last part did', async (t) => {
  const { f, get } = await consoleApp(t);
  const work = f.ledger.createTask({ projectId: f.projectId, title: '有子任务的工作', goal: '目标' }, USER);
  const child = f.ledger.createTask({ projectId: f.projectId, parentId: work.id, title: '子任务', goal: '目标', acceptance: '测试通过' }, USER);
  f.ledger.queueTask(child.id, USER);
  assert.equal((await json(await get('/api/tasks/ended'))).total, 0);
  const listing = await json(await get('/api/tasks?top=1'));
  assert.deepEqual([ids(listing.tasks), ids(listing.children)], [[work.id], [child.id]]);

  f.ledger.abandonTask(child.id, '不要了', USER);
  f.force('UPDATE task SET closed_at = ? WHERE id = ?', '2026-11-02T03:04:05.000Z', child.id);
  const ended = await json(await get('/api/tasks/ended'));
  assert.deepEqual(ids(ended.works), [work.id]);
  assert.equal(ended.works[0].summary.ended_at, '2026-11-02T03:04:05.000Z');
  assert.deepEqual(ids(ended.children), [child.id], '列表上能画出它的子任务');
});

// Each change alone: together, one newer and one fewer cancel out and an offset reads right.
for (const [change, alter] of [
  ['a newer work ends', (f: Awaited<ReturnType<typeof consoleApp>>['f']) => {
    endWorks(f, 1, () => '刚结束的');
    f.force("UPDATE task SET closed_at = '2026-11-05T00:00:00.000Z' WHERE title = '刚结束的'");
  }],
  ['the first work read reopens', (f: Awaited<ReturnType<typeof consoleApp>>['f'], first: string) => {
    f.ledger.queueTask(f.ledger.createTask({ projectId: f.projectId, parentId: first, title: '子任务', goal: '目标', acceptance: '测试通过' }, USER).id, USER);
  }],
] as const) {
  test(`${change} between two pages: the next page starts after the last work read, with nothing repeated or missed`, async (t) => {
    const { f, get } = await consoleApp(t);
    const [a, b, c] = endWorks(f, 3);
    const first = await json(await get('/api/tasks/ended?limit=2'));
    assert.deepEqual(ids(first.works), [a, b]);
    alter(f, a!);
    const second = await json(await get(`/api/tasks/ended?limit=2&after=${encodeURIComponent(first.next)}`));
    assert.deepEqual([ids(second.works), second.next], [[c], null]);
  });
}

test('summaries of a work with many tasks under it are computed in time that grows with the tasks, not their square', () => {
  const wide = (n: number) => [{ id: 'w', parent_id: null, state: 'draft' }, ...Array.from({ length: n }, (_, i) => ({ id: `c${i}`, parent_id: 'w', state: 'done' }))];
  const time = (n: number): number => {
    const tasks = wide(n);
    const start = performance.now();
    for (let i = 0; i < 5; i += 1) workSummaries(tasks, [])('w');
    return performance.now() - start;
  };
  time(1000);
  const small = time(20_000);
  const large = time(80_000);
  assert.equal(workSummaries(wide(3), [])('w').dot, 'done');
  assert.ok(large < small * 10, `四倍的任务用了 ${(large / small).toFixed(1)} 倍的时间`);
});

test('overview counts real 7d and total ended works, while /api/tasks?top=1 retains recent ended works per project with true ended_counts', async (t) => {
  const { f, get } = await consoleApp(t);
  const quietProject = f.ledger.createProject({ name: '安静项目', loginMode: 'all' }, USER);
  const now = Date.now();
  const recentIso = (minutesAgo: number) => new Date(now - minutesAgo * 60_000).toISOString();
  const oldIso = new Date(now - 14 * 24 * 60 * 60 * 1000).toISOString();

  // 3 recently ended works in quietProject (older than busy project's 10 works, but within 7d).
  const quietIds: string[] = [];
  for (let i = 0; i < 3; i += 1) {
    const task = f.ledger.createTask({ projectId: quietProject, title: `安静已结束 ${i}`, goal: '目标' }, USER);
    f.ledger.abandonTask(task.id, '不要了', USER);
    f.force('UPDATE task SET closed_at = ? WHERE id = ?', recentIso(300 + i), task.id);
    quietIds.push(task.id);
  }

  // 10 works ended within 7d + 2 works ended 14d ago in the busy default project.
  for (let i = 0; i < 10; i += 1) {
    const task = f.ledger.createTask({ projectId: f.projectId, title: `忙碌近7天 ${i}`, goal: '目标' }, USER);
    f.ledger.abandonTask(task.id, '不要了', USER);
    f.force('UPDATE task SET closed_at = ? WHERE id = ?', recentIso(10 + i), task.id);
  }
  for (let i = 0; i < 2; i += 1) {
    const task = f.ledger.createTask({ projectId: f.projectId, title: `忙碌14天前 ${i}`, goal: '目标' }, USER);
    f.ledger.abandonTask(task.id, '不要了', USER);
    f.force('UPDATE task SET closed_at = ? WHERE id = ?', oldIso, task.id);
  }

  const overview = await json(await get('/api/overview'));
  assert.equal(overview.recent.length, RECENT_ENDED);
  assert.equal(overview.counts.ended_7d, 13, '近 7 天完成数应为真实总数（10 + 3），不受 RECENT_ENDED=8 封顶');
  assert.equal(overview.counts.ended_total, 15, '累计完成数应为全部 15 项');
  assert.equal(overview.daily_ended_7d.length, 7, '返回 7 天每日完成趋势序列');
  assert.equal(
    overview.daily_ended_7d.reduce((sum: number, item: { count: number }) => sum + item.count, 0),
    13,
    '7 天趋势总和应覆盖近 7 天内完成的 13 项工作（排除 14 天前的 2 项）',
  );

  const listing = await json(await get('/api/tasks?top=1'));
  const returnedIds = new Set(ids(listing.tasks));
  for (const id of quietIds) {
    assert.ok(returnedIds.has(id), '其他项目的活跃任务不能把安静项目的已结束工作挤出 /api/tasks?top=1');
  }
  assert.equal(listing.ended_counts[f.projectId], 12);
  assert.equal(listing.ended_counts[quietProject], 3);
  const busyReturned = listing.tasks.filter((task: { project_id: string }) => task.project_id === f.projectId);
  assert.equal(busyReturned.length, RECENT_ENDED, '单项目仍按 RECENT_ENDED 截断以控制体积');
});

test('/api/messages supports before cursor pagination with true total and has_more, and conversation reports true legacy count', async (t) => {
  const { f, get } = await consoleApp(t);
  const idsCreated: string[] = [];
  for (let i = 0; i < 5; i += 1) {
    const msg = f.ledger.receiveMessage({
      text: `旧消息 ${i}`,
      channel: 'console',
      actor: 'console',
      externalId: `legacy-msg-${i}`,
      projectId: f.projectId,
    });
    f.force("UPDATE message SET basis = 'legacy', segment_id = NULL WHERE id = ?", msg.id);
    idsCreated.push(msg.id);
  }

  const page1 = await json(await get(`/api/messages?legacy=1&project=${encodeURIComponent(f.projectId)}&limit=2`));
  assert.equal(page1.total, 5);
  assert.equal(page1.has_more, true);
  assert.deepEqual(ids(page1.messages), idsCreated.slice(3, 5));

  const page2 = await json(await get(`/api/messages?legacy=1&project=${encodeURIComponent(f.projectId)}&limit=2&before=${encodeURIComponent(page1.messages[0].id)}`));
  assert.equal(page2.total, 5);
  assert.equal(page2.has_more, true);
  assert.deepEqual(ids(page2.messages), idsCreated.slice(1, 3));

  const page3 = await json(await get(`/api/messages?legacy=1&project=${encodeURIComponent(f.projectId)}&limit=2&before=${encodeURIComponent(page2.messages[0].id)}`));
  assert.equal(page3.total, 5);
  assert.equal(page3.has_more, false);
  assert.deepEqual(ids(page3.messages), idsCreated.slice(0, 1));

  const conv = await json(await get(`/api/projects/${encodeURIComponent(f.projectId)}/conversation`));
  assert.equal(conv.legacy, 5);
  assert.equal(conv.messages_total, 0);
  assert.equal(conv.messages_truncated, false);
});

test('top listings probe only warm candidates in batches and never hide work on a failed read', async (t) => {
  const { f, get } = await consoleApp(t);
  const { ledger } = f;
  const finish = (ageHours: number, session = true) => {
    const { task, run } = f.runningRun();
    ledger.settleRun(run.id, 0, { status: 'done', summary: '已核对' }, session ? { sessionRef: 'session-' + task.id } : {});
    ledger.acceptTask(task.id, '通过', USER, { withoutReview: true });
    f.force('UPDATE task SET closed_at = ? WHERE id = ?', new Date(Date.now() - ageHours * 3600_000).toISOString(), task.id);
    return task.id;
  };
  const warm = finish(2);
  const unavailable = finish(2, false);
  const cold = finish(96);
  const pinned = finish(96);
  ledger.setTaskThreadState(pinned, { pinned: true }, USER);
  const archived = finish(2);
  ledger.setTaskThreadState(archived, { archived: true }, USER);
  const recent = endWorks(f, RECENT_ENDED + 32);
  for (const [i, id] of recent.entries()) {
    f.force('UPDATE task SET closed_at = ? WHERE id = ?', new Date(Date.now() - i * 1000).toISOString(), id);
  }

  const single = t.mock.method(ledger, 'isTaskResumable');
  const batch = t.mock.method(ledger, 'resumableTaskIds');
  const full = '/api/tasks?top=1';
  const summary = full + '&view=summary';
  for (const path of [full, summary]) {
    const listing = await json(await get(path));
    assert.deepEqual(new Set(ids(listing.tasks)), new Set([warm, pinned, ...recent.slice(0, RECENT_ENDED)]));
    assert.equal(listing.ended_counts[f.projectId], recent.length + 5);
    assert.equal(single.mock.callCount(), 0);
    assert.deepEqual(new Set(batch.mock.calls[0]!.arguments[0]), new Set([warm, unavailable]));
    assert.equal(batch.mock.callCount(), path === full ? 2 : 1);
    batch.mock.resetCalls();
  }
  const history = await json(await get('/api/tasks/ended?limit=100'));
  for (const id of [archived, cold, unavailable]) assert.ok(ids(history.works).includes(id));
  const before = ids((await json(await get(summary))).tasks);
  const logged = t.mock.method(console, 'error', () => {});
  batch.mock.mockImplementationOnce(() => { throw new Error('synthetic read failure'); });
  const failed = await get(summary);
  logged.mock.restore();
  assert.ok(failed.status >= 500);
  assert.doesNotMatch(await failed.text(), /synthetic read failure/);
  assert.deepEqual(ids((await json(await get(summary))).tasks), before);
  ledger.setTaskThreadState(warm, { archived: true }, USER);
  assert.deepEqual(ids((await json(await get(summary))).tasks), before.filter(id => id !== warm));
});

// The tree can still be moving after the parent was accepted and explicitly archived.
test('an archived parent retains its own finished run alongside a live descendant across leads', async t => {
  const { f, get } = await consoleApp(t);
  const { ledger, projectId } = f;
  const { task, run } = f.runningRun();
  ledger.settleRun(run.id, 0, { status: 'done', summary: '已核对' }, { sessionRef: 'parent' });
  ledger.acceptTask(task.id, '通过', USER, { withoutReview: true });
  ledger.setTaskThreadState(task.id, { archived: true }, USER);
  const lead = ledger.createLead(projectId, { name: '审校', charter: '核对文字' }, USER);
  const sub = ledger.createTask({ projectId, leadId: lead.id, parentId: task.id, title: '分组', goal: '核对' }, USER);
  const child = ledger.createTask({ projectId, parentId: sub.id, title: '校字', goal: '核对', acceptance: '一致' }, USER);
  ledger.queueTask(child.id, USER);
  const listing = async () => json(await get('/api/tasks?top=1'));
  const active = await listing();
  assert.deepEqual(active.tasks.map((row: any) => [row.state, row.thread_lifecycle, row.summary.dot, row.run_spans.at(-1).state]),
    [['done', 'archived', 'running', 'ended']]);
  assert.deepEqual(new Set(ids(active.children)), new Set([sub.id, child.id]));
  assert.equal(active.children.find((row: any) => row.id === child.id).lead_id, lead.id);
  ledger.holdTask(child.id, '暂缓', USER);
  const stopped = await listing();
  const detail = await json(await get('/api/tasks/' + task.id));
  for (const row of [stopped.tasks[0], detail.task]) {
    assert.deepEqual([row.state, row.summary.leaf, row.summary.dot, row.attention_owner], ['done', false, 'held', 'none']);
  }
  assert.equal((await json(await get('/api/tasks/ended'))).total, 0);
  ledger.setTaskThreadState(task.id, { archived: false }, USER);
  const restored = (await listing()).tasks[0];
  assert.deepEqual([restored.state, restored.thread_archived_at, restored.summary.dot], ['done', null, 'held']);
  ledger.abandonTask(child.id, '完成核对', USER);
  assert.deepEqual(ids((await json(await get('/api/tasks/ended'))).works), [task.id]);
});
