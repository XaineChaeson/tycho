// What this file guards: the owner's own `tycho wiki` command and the local administrator channel
// it uses (brief §一.3–4, §二.3–4).
//   - a running Host answers it over 127.0.0.1 with the token in its own `service.json`, and the
//     command performs the operations the console's Knowledge page performs: listing vaults and
//     their pages, reading the Audit Feed (paged, newest first, no bodies), reverting one commit
//     and pushing the vault to its remote;
//   - the Audit Feed says what a reader needs to act on — commit sha, when, who, where from, the
//     summary and the paths — and a revert records which commit it reverted (`reverts_sha`);
//   - `push` is not a success until the remote ref is verified to hold the commit, and a vault with
//     no remote is told as the configuration state it is;
//   - `migrate-v66` is offline: it refuses while a Host holds the data directory;
//   - the retired proposal lifecycle is gone from the routing and the manual: no `/api/wiki/proposals`
//     row survives anywhere, no help text offers proposals/approve/reject, and the command never
//     opens a ledger of its own;
//   - the channel is this machine's own: a wrong token is 401, a request without one is not
//     authenticated, and the same token through the outside listener (the gateway's) opens nothing.
import './guard.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { runCli } from '../cli/main.ts';
import { WIKI_HELP } from '../cli/wiki.ts';
import { SCHEMA_VERSION } from '../service/db.ts';
import { USER } from './helpers.ts';
import { SHUTDOWN_TOKEN, consoleApp } from './console-helpers.ts';
import { REPO, holdDataDir, stage, tempDir, type Stage } from './cli-helpers.ts';

const git = (...args: string[]): string => execFileSync('git', args, { encoding: 'utf8', stdio: 'pipe' }).trim();

// One page's Markdown as its owner would write it: the frontmatter the write gates ask about, and a
// body these tests tell apart from what a listing is allowed to show.
const page = (body: string): string =>
  `---\nid: global/guide\ntitle: 指南\nowner: team\nscope: shared\n---\n\n# 指南\n\n${body}\n`;

interface Host {
  app: Awaited<ReturnType<typeof consoleApp>>;
  s: Stage;
  // One command's own output, told apart from the ones before it.
  run(argv: string[]): Promise<{ code: number; out: string; err: string }>;
}

// One running Host, and this machine's command pointed at it: the pid and port in this data
// directory's `service.json` are exactly what `/api/instance` answers with (cli/service-client.ts),
// so the command goes on to the token channel instead of reading "not running".
async function host(t: TestContext): Promise<Host> {
  const app = await consoleApp(t, {
    instance: () => ({
      pid: process.pid, version: '0.2', program_dir: REPO, data_dir: 'test-host', started_at: '2026-01-01T00:00:00.000Z',
    }),
  });
  const s = stage(t);
  mkdirSync(s.dataDir, { recursive: true });
  writeFileSync(join(s.dataDir, 'service.json'), JSON.stringify({ pid: process.pid, port: app.port, token: SHUTDOWN_TOKEN }));
  return {
    app,
    s,
    async run(argv) {
      const out = s.out.length;
      const err = s.err.length;
      const code = await runCli(argv, s.cli);
      return { code, out: s.out.slice(out).join('\n'), err: s.err.slice(err).join('\n') };
    },
  };
}

test('tycho wiki list 与 log 走本机令牌通道：列库、按期列页、按时间倒序读变更且不输出正文', async (t) => {
  const { app, run } = await host(t);
  const wiki = app.f.ledger.wiki;
  const vault = await wiki.ensureDefaultVault();
  const first = await wiki.submitUpdate({
    vault_id: vault.id, path: 'global/guide.md', new_content: page('第一版的正文，只有 read 才该看到。'),
    project_id: null, rationale: '先写下这一页',
  }, USER);
  // A real millisecond apart: the feed is ordered by (at, commit_sha) and the newest must be first.
  await sleep(5);
  const second = await wiki.submitUpdate({
    vault_id: vault.id, path: 'global/other.md',
    new_content: '---\nid: global/other\ntitle: 另一页\nowner: team\nscope: shared\n---\n\n# 另一页\n\n别的正文。\n',
    project_id: null, rationale: '再加一页', base_commit: first.commit,
  }, USER);

  // list without a vault: the registered vaults.
  const listed = await run(['wiki', 'list']);
  assert.equal(listed.code, 0, listed.err);
  assert.ok(listed.out.includes(vault.id), listed.out);
  assert.ok(listed.out.includes(vault.name), listed.out);
  const asJson = JSON.parse((await run(['wiki', 'list', '--json'])).out) as { vaults: { id: string; published_commit: string | null }[] };
  const shown = asJson.vaults.find((each) => each.id === vault.id)!;
  assert.ok(shown.published_commit !== null, '默认库建好就有发布提交');

  // list with a vault: its pages, and only the facts that say where a page stands. The vault's own
  // seed pages (SCHEMA.md, index.md) are there too; what this asks about is the ones written here.
  const pages = await run(['wiki', 'list', vault.id, '--json']);
  assert.equal(pages.code, 0, pages.err);
  const pageList = JSON.parse(pages.out) as { pages: { path: string; title: string; commit_sha: string }[] };
  assert.deepEqual(pageList.pages.map((each) => each.path).filter((path) => path.startsWith('global/')),
    ['global/guide.md', 'global/other.md']);
  assert.ok(pageList.pages.filter((each) => each.path.startsWith('global/'))
    .every((each) => each.title !== '' && each.commit_sha !== ''), pages.out);
  assert.equal(pages.out.includes('第一版的正文'), false, '列页不输出正文');

  // By prefix: the same predicate the service asks about a path — a directory prefix (trailing `/`)
  // takes everything under it, a file prefix names that one page.
  const prefixed = JSON.parse((await run(['wiki', 'list', vault.id, '--prefix', 'global/other.md', '--json'])).out) as { pages: { path: string }[] };
  assert.deepEqual(prefixed.pages.map((each) => each.path), ['global/other.md']);
  const underGlobal = JSON.parse((await run(['wiki', 'list', vault.id, '--prefix', 'global/', '--json'])).out) as { pages: { path: string }[] };
  assert.deepEqual(underGlobal.pages.map((each) => each.path), ['global/guide.md', 'global/other.md']);
  const none = await run(['wiki', 'list', vault.id, '--prefix', 'env/']);
  assert.equal(none.code, 0);
  assert.match(none.out, /没有页面/);

  // log: newest first, no bodies, and the facts an operator acts on.
  const log = await run(['wiki', 'log', vault.id, '--json']);
  assert.equal(log.code, 0, log.err);
  const feed = JSON.parse(log.out) as { commits: { commit_sha: string; at: string; actor: string; origin: string; summary: string; paths: string[]; reverts_sha: string | null }[]; next_cursor: string | null };
  const mine = feed.commits.filter((each) => each.commit_sha === first.commit || each.commit_sha === second.commit);
  assert.deepEqual(mine.map((each) => each.commit_sha), [second.commit, first.commit], '最新的一笔在最前');
  const newest = feed.commits[0]!;
  // The commit the feed reports: the page it touched and the summary the ledger kept of it.
  assert.deepEqual(newest.paths, ['global/other.md']);
  assert.match(newest.summary, /另一页/);
  assert.equal(typeof newest.at, 'string');
  assert.equal(typeof newest.actor, 'string');
  assert.equal(typeof newest.origin, 'string');
  assert.equal(log.out.includes('别的正文'), false, '变更记录不输出正文');
  assert.equal(feed.next_cursor, null, '一页装得下');

  // One page of one commit, and the cursor that continues from it.
  const limited = JSON.parse((await run(['wiki', 'log', vault.id, '--limit', '1', '--json'])).out) as { commits: { commit_sha: string }[]; next_cursor: string | null };
  assert.deepEqual(limited.commits.map((each) => each.commit_sha), [second.commit]);
  assert.equal(typeof limited.next_cursor, 'string');
  const continued = JSON.parse((await run(['wiki', 'log', vault.id, '--limit', '1', '--cursor', limited.next_cursor!, '--json'])).out) as { commits: { commit_sha: string }[] };
  assert.deepEqual(continued.commits.map((each) => each.commit_sha), [first.commit]);

  // One page's history only.
  const onePath = JSON.parse((await run(['wiki', 'log', vault.id, '--path', 'global/guide.md', '--json'])).out) as { commits: { commit_sha: string }[] };
  assert.deepEqual(onePath.commits.map((each) => each.commit_sha), [first.commit]);

  // Said for a reader rather than for a program.
  const human = await run(['wiki', 'log', vault.id]);
  assert.equal(human.code, 0, human.err);
  assert.ok(human.out.includes(second.commit), human.out);
  assert.match(human.out, /另一页/);
});

test('tycho wiki revert 生成反向提交并记下它回退了谁，push 核验远端 ref、无远端时明确报配置状态', async (t) => {
  const { app, run } = await host(t);
  const wiki = app.f.ledger.wiki;
  const vault = await wiki.ensureDefaultVault();
  const first = await wiki.submitUpdate({
    vault_id: vault.id, path: 'global/guide.md', new_content: page('要被回退的一版。'), project_id: null, rationale: '会被回退的一页',
  }, USER);

  // No remote configured: the command says so as a configuration state and exits 1 — it did not
  // verify anything against a remote, because there is none.
  const noRemote = await run(['wiki', 'push', vault.id, '--json']);
  assert.equal(noRemote.code, 1, noRemote.out);
  const refusal = JSON.parse(noRemote.out) as { verified: boolean; status: string; remote_url: string | null; commit: string };
  assert.deepEqual([refusal.verified, refusal.status, refusal.remote_url], [false, 'no_remote', null]);
  assert.equal(refusal.commit, first.commit);

  // A revert: a new reverse commit, reported with the commit it reverted and the push state.
  const reverted = await run(['wiki', 'revert', vault.id, first.commit, '--json']);
  assert.equal(reverted.code, 0, reverted.err);
  const receipt = JSON.parse(reverted.out) as { reverted: string; commit: string; parent_sha: string; pushed: boolean; remote_ref: string | null };
  assert.equal(receipt.reverted, first.commit);
  assert.notEqual(receipt.commit, first.commit);
  assert.equal(receipt.pushed, false, '没有远端就没有推送');
  assert.equal(receipt.remote_ref, null);
  // The ledger kept the relation rather than a rewritten history (brief §二.3).
  const feed = JSON.parse((await run(['wiki', 'log', vault.id, '--json'])).out) as { commits: { commit_sha: string; reverts_sha: string | null }[] };
  assert.equal(feed.commits.find((each) => each.commit_sha === receipt.commit)!.reverts_sha, first.commit);
  const human = await run(['wiki', 'revert', vault.id, receipt.commit]);
  assert.equal(human.code, 0, human.err);
  assert.match(human.out, /已回退/);

  // A configured remote: the push goes through, the remote ref really holds that commit, and only
  // then is the command a success.
  const bare = join(tempDir(t), 'wiki-remote.git');
  git('init', '--bare', '--initial-branch=main', bare);
  app.f.force('UPDATE wiki_vault SET remote_url = ? WHERE id = ?', bare, vault.id);
  const pushed = await run(['wiki', 'push', vault.id, '--json']);
  assert.equal(pushed.code, 0, pushed.err);
  const done = JSON.parse(pushed.out) as { commit: string; pushed: boolean; verified: boolean; remote_ref: string | null; remote_branch: string };
  assert.deepEqual([done.pushed, done.verified], [true, true]);
  // `remote_ref` is what the remote's own ref holds after the push — a proof it holds this commit,
  // not a ref name (the ref is the vault's branch).
  assert.equal(done.remote_ref, done.commit);
  assert.equal(done.remote_branch, vault.branch);
  assert.equal(git('-C', bare, 'rev-parse', 'refs/heads/' + vault.branch), done.commit, '远端真的收到了这一个提交');

  // A revert with a configured remote is pushed in the same compensation, and says so.
  const again = await run(['wiki', 'revert', vault.id, done.commit, '--json']);
  assert.equal(again.code, 0, again.err);
  const second = JSON.parse(again.out) as { commit: string; pushed: boolean };
  assert.equal(second.pushed, true);
  assert.equal(git('-C', bare, 'rev-parse', 'refs/heads/' + vault.branch), second.commit);
});

test('migrate-v66 是离线的：主机还在跑就先说停服务，不该碰账本', async (t) => {
  const { run } = await host(t);
  const asked = await run(['wiki', 'migrate-v66', '--dry-run']);
  assert.equal(asked.code, 1, asked.out);
  assert.equal(asked.out, '');
  assert.match(asked.err, /先停止服务/);
  // The Host keeps the only ledger and is still answering: nothing offline happened behind it.
  const after = await run(['wiki', 'list', '--json']);
  assert.equal(after.code, 0, after.err);
  const dry = await run(['wiki', 'migrate-v66', '--json']);
  assert.equal(dry.code, 1, dry.out);
  assert.equal(dry.out, '');
  assert.match(dry.err, /先停止服务/);
});

test('migrate-v66 离线跑通：预检只列清单、不改账本；执行把 v65 账本升到 v66', async (t) => {
  // The CLI wiring around service/migrate-v66.ts: the ledger it opens is the data directory's, the
  // pre-flight leaves the version where it was, and only the execute run installs v66. The v65
  // ledger is the fixture built with the pre-v66 program, so this is the real upgrade path.
  const s = stage(t);
  mkdirSync(s.dataDir, { recursive: true });
  const ledger = join(s.dataDir, 'ledger.db');
  const conn = new DatabaseSync(ledger);
  try {
    conn.exec(readFileSync(join(REPO, 'tests', 'fixtures', 'ledger', 'schema-v65.sql'), 'utf8'));
    conn.prepare('INSERT INTO setting (id, created_at, key, value_json) VALUES (?, ?, ?, ?)')
      .run('migration-probe', '2026-01-01T00:00:00.000Z', 'schema_version', JSON.stringify(65));
  } finally {
    conn.close();
  }
  const versionOf = (): unknown => {
    const reader = new DatabaseSync(ledger, { readOnly: true });
    try {
      const row = reader.prepare("SELECT value_json FROM setting WHERE key = 'schema_version'").get() as { value_json: string };
      return JSON.parse(row.value_json) as unknown;
    } finally {
      reader.close();
    }
  };
  const run = async (...argv: string[]): Promise<{ code: number; out: string; err: string }> => {
    const out = s.out.length;
    const err = s.err.length;
    const code = await runCli(['wiki', ...argv], s.cli);
    return { code, out: s.out.slice(out).join('\n'), err: s.err.slice(err).join('\n') };
  };

  const dry = await run('migrate-v66', '--dry-run', '--json');
  assert.equal(dry.code, 0, dry.err);
  const plan = JSON.parse(dry.out) as { tool: string; version: { from: number; to: number }; dry_run: boolean; status: string; accounting: { original: number } };
  assert.equal(plan.tool, 'tycho wiki migrate-v66');
  assert.deepEqual(plan.version, { from: 65, to: 66 });
  assert.deepEqual([plan.dry_run, plan.status], [true, 'planned']);
  assert.equal(plan.accounting.original, 0, '这份 fixture 没有提案行');
  assert.equal(versionOf(), 65, '预检不改账本');

  // The same pre-flight for a reader rather than for a program: the redacted listing, no bodies.
  const text = await run('migrate-v66', '--dry-run');
  assert.equal(text.code, 0, text.err);
  assert.match(text.out, /tycho wiki migrate-v66：预检完成/);
  assert.equal(versionOf(), 65);

  const done = await run('migrate-v66');
  assert.equal(done.code, 0, done.out + '\n' + done.err);
  assert.match(done.out, new RegExp(`执行完成，账本已是 v${SCHEMA_VERSION}`));
  assert.equal(versionOf(), SCHEMA_VERSION, `执行后账本是 v${SCHEMA_VERSION}`);

  // Rerunning it is not an error and not a second migration: the ledger says so.
  const again = await run('migrate-v66', '--json');
  assert.equal(again.code, 0, again.err);
  const rerunReport = JSON.parse(again.out) as { status: string; schema_version: string };
  assert.equal(rerunReport.status, 'already_migrated');
  assert.equal(rerunReport.schema_version, String(SCHEMA_VERSION));

  // Unknown future schema version (> SCHEMA_VERSION, e.g. v69+) is refused with exit 1 and zero writes.
  const futureVersion = String(SCHEMA_VERSION + 1);
  {
    using bump = new DatabaseSync(ledger);
    bump.prepare("UPDATE setting SET value_json = ? WHERE key = 'schema_version'").run(futureVersion);
  }
  const future = await run('migrate-v66', '--json');
  assert.equal(future.code, 1, future.out);
  const futureReport = JSON.parse(future.out) as { status: string; schema_version: string };
  assert.equal(futureReport.status, 'unsupported');
  assert.equal(futureReport.schema_version, futureVersion);
  assert.equal(versionOf(), Number(futureVersion), '拒绝未来版本时不修改 schema_version');
});

test('本机通道的边界：错令牌 401、没带令牌不放行、经对外监听一律无效', async (t) => {
  const { app, run } = await host(t);
  const wiki = app.f.ledger.wiki;
  const vault = await wiki.ensureDefaultVault();

  const read = await fetch(`${app.url}/api/wiki`, { headers: { Authorization: `Bearer ${SHUTDOWN_TOKEN}` } });
  assert.equal(read.status, 200);
  const shown = await read.json() as { vaults: { id: string }[]; proposals?: unknown };
  assert.ok(shown.vaults.some((each) => each.id === vault.id), '本机令牌读到的是服务里那一份');
  assert.equal(Object.hasOwn(shown, 'proposals'), false, '退役的提案投影不再出现');

  const wrong = await fetch(`${app.url}/api/wiki`, { headers: { Authorization: 'Bearer wrong-token' } });
  assert.equal(wrong.status, 401);
  const anonymous = await fetch(`${app.url}/api/wiki`);
  assert.equal(anonymous.status, 401, '没带本机令牌时这不是一条给浏览器的读');

  // Writes are the same channel: a wrong token cannot revert anything, and the audit feed is untouched.
  const feedOf = async (): Promise<{ commits: { commit_sha: string }[] }> =>
    await (await fetch(`${app.url}/api/wiki/vaults/${vault.id}/commits`, { headers: { Authorization: `Bearer ${SHUTDOWN_TOKEN}` } })).json() as { commits: { commit_sha: string }[] };
  const before = await feedOf();
  const refused = await fetch(`${app.url}/api/wiki/vaults/${vault.id}/revert`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer wrong-token' },
    body: JSON.stringify({ commit: 'a'.repeat(40) }),
  });
  assert.equal(refused.status, 401);
  assert.deepEqual(await feedOf(), before);

  // The same token on the listener the gateway is on opens nothing: those rows are not there at all,
  // so what answers is the browser row, which has no session.
  const outsidePort = await app.http.outside.listen(0);
  for (const [method, path, headers] of [
    ['GET', '/api/wiki', { Authorization: `Bearer ${SHUTDOWN_TOKEN}` }],
    ['GET', `/api/wiki/vaults/${vault.id}/commits`, { Authorization: `Bearer ${SHUTDOWN_TOKEN}` }],
    ['POST', `/api/wiki/vaults/${vault.id}/push`, { Authorization: `Bearer ${SHUTDOWN_TOKEN}` }],
  ] as [string, string, Record<string, string>][]) {
    const answer = await fetch(`http://127.0.0.1:${outsidePort}${path}`, { method, headers });
    assert.equal(answer.status, 401, `${method} ${path} 经对外监听`);
  }
  assert.deepEqual(await feedOf(), before, '经对外监听的写什么也没留下');

  // The command's own reading of `service.json`: a token the Host does not answer with is not the
  // Host, and the command says so instead of reading someone else's data.
  const s2 = stage(t);
  mkdirSync(s2.dataDir, { recursive: true });
  writeFileSync(join(s2.dataDir, 'service.json'), JSON.stringify({ pid: process.pid, port: app.port, token: 'wrong-token' }));
  assert.equal(await runCli(['wiki', 'list'], s2.cli), 1);
  assert.match(s2.err.join('\n'), /服务没有在运行/);
  assert.equal(existsSync(join(s2.dataDir, 'ledger.db')), false, '命令不自己开账本');

  const listed = await run(['wiki', 'list']);
  assert.equal(listed.code, 0, listed.err);
});

test('Host 没在跑时 tycho wiki 明确报错，不自己去开一份账本', async (t) => {
  const s = stage(t);
  const stopped = await runCli(['wiki', 'list'], s.cli);
  assert.equal(stopped, 1);
  assert.equal(s.out.join('\n'), '');
  assert.match(s.err.join('\n'), /服务没有在运行/);
  assert.equal(existsSync(join(s.dataDir, 'ledger.db')), false, '命令不自己开账本');

  // A data directory another live process holds without having announced itself is said as it is,
  // not taken for a Host that never came up.
  holdDataDir(s.dataDir);
  assert.equal(await runCli(['wiki', 'list'], s.cli), 1);
  assert.match(s.err.join('\n'), /正被进程/);
  assert.equal(existsSync(join(s.dataDir, 'ledger.db')), false);
});

test('路由表与 CLI 帮助里没有提案审批流：没有同名兼容 handler，也没有那套词汇', () => {
  // The failure this guards: a same-name compatibility handler surviving the retirement, or the
  // manual still offering `proposals`/`approve`/`reject` as a way to run the program. The routing
  // table is a list of literal paths; the check reads that table, not the prose around it.
  const http = readFileSync(join(REPO, 'service', 'http.ts'), 'utf8');
  const wikiPaths = [...http.matchAll(/path:\s*'(\/api\/wiki[^']*)'/g)].map((match) => match[1]!);
  assert.ok(wikiPaths.includes('/api/wiki/vaults/:id/commits'), 'Audit Feed 路由不在表里');
  assert.ok(wikiPaths.includes('/api/wiki/vaults/:id/pages'), '页面直写路由不在表里');
  for (const path of wikiPaths) assert.doesNotMatch(path, /proposal|approve|reject/i, path);

  // The retired service methods are reached from nowhere in the HTTP surface.
  for (const method of ['listProposals', 'reviewProposal', 'approveProposals', 'proposeUpdate', 'decideProposal']) {
    assert.equal(http.includes(`wiki.${method}(`), false, `http.ts 还在调 ${method}`);
  }

  // The local-token rows are the ones that must not be reachable through the gateway.
  const tokenRows = http.split('\n').filter((line) => line.includes('/api/wiki') && line.includes('ifShown'));
  assert.ok(tokenRows.length >= 4, '本机令牌的 Wiki 路由不在表里');
  for (const row of tokenRows) assert.doesNotMatch(row, /outside/, row);

  // What the command tells its owner to run.
  assert.doesNotMatch(WIKI_HELP, /proposals|approve|reject/i);
  assert.match(WIKI_HELP, /tycho wiki log/);
  assert.match(WIKI_HELP, /tycho wiki revert/);
  assert.match(WIKI_HELP, /tycho wiki push/);
  assert.match(WIKI_HELP, /tycho wiki migrate-v66/);
  const cli = readFileSync(join(REPO, 'cli', 'wiki.ts'), 'utf8');
  assert.doesNotMatch(cli, /wiki_proposal|can_propose|defaultWritePolicy|write_rules|auto_push/);
});
