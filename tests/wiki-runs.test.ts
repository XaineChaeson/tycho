// Guards against attributing another turn's commit, replaying today's rules over yesterday's
// evidence, losing failed/no-op runs, and exposing prompts or raw exceptions through history.
import './guard.ts';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import type { WikiRun, WikiRunPage } from '../shared/wiki-runs.ts';
import { ulid } from '../service/ids.ts';
import { consoleApp } from './console-helpers.ts';
import { createSettings } from '../service/settings.ts';
import { fixture, USER } from './helpers.ts';

test('patrol history freezes scope and revision, preserves legacy gaps and never commits', async (t) => {
  const { f, get } = await consoleApp(t);
  const wiki = f.ledger.wiki;
  const v = await wiki.ensureDefaultVault();
  const head = () => execFileSync('git', ['-C', v.repo_path, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const before = head();
  await wiki.patrolVault(v.id, USER, { syncRemote: false });
  using db = new DatabaseSync(join(f.dir, 'ledger.db'));
  db.prepare("UPDATE change SET detail_json=? WHERE action='wiki.patrol'").run(
    JSON.stringify({ vault_id: v.id, issues: 0 }),
  );
  const report = await wiki.patrolVault(v.id, { actor: 'timer' }, { syncRemote: false });
  assert.equal(head(), before);
  const response = await get('/api/wiki/vaults/' + v.id + '/runs');
  assert.equal(response.status, 200);
  const { runs } = (await response.json()) as WikiRunPage;
  assert.equal(runs[0].source, 'timer');
  assert.equal(runs[0].snapshot, before);
  assert.equal(runs[0].checked, report.checked_pages);
  assert.equal(runs[0].sync, false);
  assert.equal(runs[1].rule, null);
  assert.equal(runs[1].checked, null);
});

test('a scheduled turn binds writes only by call, checks its project and reads back the inverse', async (t) => {
  const { f, get, send } = await consoleApp(t);
  const { ledger, projectId } = f;
  const vault = await ledger.wiki.ensureDefaultVault();
  const other = ledger.createProject({ name: '另一个', loginMode: 'all' }, USER);
  const now = Date.now();
  const hidden = 'sensitive-sentinel';
  const rule = ledger.createTrigger(
    projectId,
    {
      name: '周报',
      instruction: hidden,
      schedule: { kind: 'every', every_ms: 3600000, anchor: new Date(now + 60000).toISOString() },
    },
    USER,
  );
  ledger.fireDue(new Date(now + 61000));
  const message = ledger.takeNextTurn(projectId)!.message;
  const fire = ledger.triggerFireOfMessage(message.id)!;
  ledger.updateTrigger(rule.id, { instruction: '改过的规则' }, USER);
  const path = 'projects/' + projectId + '/shift.md';
  const write = async (page: string, body: string, base = vault.published_commit) => {
    const id = ulid();
    ledger.startRouterCall({
      id,
      projectId,
      messageId: message.id,
      messageIds: [message.id],
      contextId: null,
      name: 'write_wiki',
      request: hidden,
    });
    try {
      const result = await ledger.wiki.submitUpdate(
        {
          vault_id: vault.id,
          project_id: projectId,
          path: page,
          new_content: body,
          base_commit: base,
          source: 'router',
        },
        { actor: 'router', toolCallId: id, messageId: message.id },
      );
      ledger.finishRouterCall(id, 'returned', hidden);
      return result.commit;
    } catch (e) {
      ledger.finishRouterCall(id, 'refused', null);
      throw e;
    }
  };
  const commit = await write(path, '# 交接记录\n\n检查排班');
  await write(path, '# 交接记录\n\n检查排班', commit);
  await assert.rejects(write(path, '# 旧版本'), /stale_snapshot/);
  await assert.rejects(write('projects/' + other + '/bad.md', '# ' + hidden), /房间/);
  await assert.rejects(write(path, '# -----BEGIN PRIVATE KEY-----', commit), /私钥/);
  const locked = 'projects/' + projectId + '/notes.md';
  const protectedSha = await ledger.wiki.submitUpdate(
    { vault_id: vault.id, path: locked, new_content: '# A\n\n## My Notes\n永远保留' },
    USER,
  );
  await assert.rejects(write(locked, '# B', protectedSha.commit), /锁定/);
  const url = '/api/projects/' + projectId + '/wiki-runs/' + fire.id;
  const res = await get(url);
  assert.equal(res.status, 200);
  const run = (await res.json()) as WikiRun;
  assert.doesNotMatch(JSON.stringify(run), /sensitive-sentinel|改过的规则|PRIVATE KEY|shift.md|永远保留/);
  assert.equal(run.rule, 1);
  assert.deepEqual(
    run.operations.map((o) => o.status),
    ['committed', 'unchanged', 'conflict', 'denied', 'secret', 'locked'],
  );
  assert.deepEqual(
    run.operations.filter((o) => o.commit).map((o) => o.commit),
    [commit],
  );
  assert.equal((await get(url.replace(projectId, other))).ok, false);
  const prefix = '/api/wiki/vaults/' + vault.id;
  const diff = prefix + '/run-diff?commit=' + commit + '&project_id=';
  assert.match(await (await get(diff + projectId)).text(), /检查排班/);
  assert.equal((await get(diff + other)).ok, false);
  const newer = await ledger.wiki.submitUpdate(
    { vault_id: vault.id, path, new_content: '# 新版本', base_commit: commit },
    USER,
  );
  const refused = await send('POST', prefix + '/revert', { commit });
  assert.equal(refused.ok, false);
  assert.equal(((await (await get(url)).json()) as WikiRun).operations[0].revert_issue, 'conflict');
  await ledger.wiki.revertCommit(vault.id, newer.commit, USER);
  const undo = await send('POST', prefix + '/revert', { commit });
  assert.equal(undo.status, 200);
  const inverse = ((await undo.json()) as {commit:string}).commit;
  assert.deepEqual(((await (await get(url)).json()) as WikiRun).operations[0].reversals, [inverse]);
  assert.equal(execFileSync('git', ['-C', vault.repo_path, 'ls-tree', 'HEAD', '--', path], { encoding: 'utf8' }), '');
});

test('a real process exit after Git publication preserves the original run and permits one recovery', async (t) => {
  const f = fixture(t);
  const vault = await f.ledger.wiki.ensureDefaultVault();
  const settings = createSettings({ ledger: f.ledger });
  settings.set('wiki.consolidationEnabled', true, USER);
  const d = f.ledger.openProjectDecision(f.projectId, { title: '交接', questions: [{ question: '检查什么？' }] }, USER);
  f.ledger.answerApproval(d.id, ['核对排班。'], 'user', 'console');
  f.ledger.close();
  const exit = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
    import './tests/guard.ts';
    import {openLedger} from './service/ledger.ts';
    const ledger = openLedger(process.argv[1], {consolidationTestHooks:{afterWikiCommit(){ process.exit(73); }}});
    await ledger.consolidation.runNightly({limit:8});
  `,
      f.path,
    ],
    { encoding: 'utf8' },
  );
  assert.equal(exit.status, 73, exit.stderr);
  const ledger = f.open();
  const interrupted = ledger.wiki.runs.history(vault.id).runs[0]!;
  assert.equal(interrupted.status, 'unknown');
  assert.equal(interrupted.limit, 8);
  const head = () => execFileSync('git', ['-C', vault.repo_path, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const commit = head();
  assert.equal(interrupted.operations[0]?.commit, commit);
  const undo = await ledger.wiki.revertCommit(vault.id, commit, USER);
  assert.equal(f.peek("SELECT 1 FROM setting WHERE key LIKE 'consolidation.reverted:%'").length, 1);
  await ledger.consolidation.runNightly({ limit: 3 });
  assert.equal(head(), undo.commit);
  const history = ledger.wiki.runs.history(vault.id);
  assert.deepEqual(
    history.runs.map((r) => r.limit),
    [3, 8],
  );
  assert.equal(history.runs[0]?.operations[0]?.status, 'skipped_reverted');
  assert.deepEqual(history.runs[1]!.operations[0]?.reversals, [undo.commit]);
});

test('a missing publication is unknown, never proof of an identical write', async (t) => {
  const f = fixture(t);
  const v = await f.ledger.wiki.ensureDefaultVault();
  createSettings({ ledger: f.ledger }).set('wiki.consolidationEnabled', true, USER);
  const d = f.ledger.openProjectDecision(f.projectId, { title: '交接', questions: [{ question: '内容？' }] }, USER);
  f.ledger.answerApproval(d.id, ['检查排班。'], 'user', 'console');
  await f.ledger.consolidation.runNightly({ limit: 8 });
  f.force('DELETE FROM wiki_commit WHERE vault_id=?', v.id);
  const op = f.ledger.wiki.runs.history(v.id).runs[0]!.operations[0]!;
  assert.equal(op.status, 'unknown');
  assert.equal(op.commit, undefined);
});

test('a bounded page keeps its position when another patrol completes and does not expose errors', async (t) => {
  const f = fixture(t);
  const { wiki } = f.ledger;
  const v = await wiki.ensureDefaultVault();
  for (let i = 0; i < 11; i++) {
    f.force(
      "INSERT INTO change(id,created_at,at,actor,action,detail_json) VALUES(?,datetime('now'),datetime('now'),'timer','wiki.patrol_lagging',?)",
      ulid(),
      JSON.stringify({ vault_id: v.id, error: 'private diagnostic' }),
    );
  }
  const first = wiki.runs.history(v.id);
  assert.equal(first.runs.length, 10);
  assert.equal(first.runs[0]?.status, 'failed');
  assert.doesNotMatch(JSON.stringify(first), /private diagnostic/);
  await wiki.patrolVault(v.id, USER, { syncRemote: false });
  const older = wiki.runs.history(v.id, first.next_cursor);
  assert.equal(older.runs.length, 1);
  assert.equal(older.next_cursor, null);
  assert.ok(!first.runs.some((r) => r.id === older.runs[0]!.id));
  assert.throws(() => wiki.runs.history(v.id, 'bad cursor'), /位置/);
});

test('a merged turn reports the batch and cannot expose request fields or an unrelated call', async (t) => {
  const { ledger, projectId } = fixture(t);
  const now = Date.now();
  const clock = (ms: number) => new Date(now + ms);
  const rule = ledger.createTrigger(
    projectId,
    {
      name: '交接',
      instruction: '记录',
      schedule: { kind: 'every', every_ms: 3600000, anchor: clock(60000).toISOString() },
    },
    USER,
  );
  ledger.fireDue(clock(61000));
  ledger.fireDue(clock(3661000));
  const fires = ledger.listTriggerFires({ projectId, triggerId: rule.id, limit: 10 });
  assert.equal(fires.length, 2);
  const messageId = fires[0]!.message_id!;
  const another = ledger.receiveMessage({
    projectId,
    channel: 'console',
    actor: 'console',
    externalId: 'other',
    text: 'other',
  }).id;
  for (const [name, ids] of [
    ['read_wiki', [another, messageId]],
    ['write_wiki', [another]],
  ] as const) {
    const id = ulid();
    ledger.startRouterCall({
      id,
      name,
      projectId,
      messageId: another,
      messageIds: [...ids],
      request: 'hidden',
      contextId: null,
    });
    ledger.finishRouterCall(id, 'returned', 'hidden');
  }
  for (const fire of fires) {
    const trace = ledger.wiki.runs.scheduled(projectId, fire.id);
    assert.equal(trace.shared, true);
    assert.deepEqual(trace.operations, [{ status: 'read' }]);
    assert.doesNotMatch(JSON.stringify(trace), /hidden/);
  }
});

test('pinned grants forbid cross-revision comparisons and credential-like data is never echoed', async (t) => {
  const { ledger, projectId } = fixture(t);
  const vault = await ledger.wiki.ensureDefaultVault();
  const target = await ledger.wiki.submitUpdate(
    {
      vault_id: vault.id,
      path: 'projects/' + projectId + '/test.md',
      new_content: '# 检查\n\npassword=sample-value-for-test',
    },
    USER,
  );
  const diff = await ledger.wiki.runs.diff(vault.id, target.commit, projectId);
  assert.doesNotMatch(JSON.stringify(diff), /sample-value-for-test/);
  await ledger.wiki.grantProject(
    vault.id,
    { project_id: projectId, pinned_commit: target.commit, path_prefixes: [] },
    USER,
  );
  await assert.rejects(ledger.wiki.runs.diff(vault.id, target.commit, projectId), /授权/);
  await assert.rejects(ledger.wiki.runs.diff(vault.id, 'HEAD', projectId), /不可读/);
});
