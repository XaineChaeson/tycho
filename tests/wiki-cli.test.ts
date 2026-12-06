// What this file guards: the owner's own `tycho wiki` command and the local administrator channel
// it uses (brief §4).
//   - a running Host answers it over 127.0.0.1 with the token in its own `service.json`, and the
//     command performs the operations the console's Knowledge page performs: listing vaults,
//     switching a default write policy, listing proposals, approving a queue, rejecting one and
//     pushing to the remote;
//   - a batch with anything left behind is not a success: the command says which proposal it was
//     and why, and exits 1 rather than reporting a count that hides it;
//   - a Host that is not running — or one whose `service.json` names a token it does not answer
//     with — is said, not worked around, and the command opens no ledger of its own;
//   - the channel is this machine's own: a wrong token is 401, a request without one is not
//     authenticated, and the same token through the outside listener (the gateway's) opens nothing;
//   - the write gates behind it are untouched: approval still goes through the page-level CAS and
//     the ledger records this machine's own administrator as the party that decided (`cli`).
import './guard.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { runCli } from '../cli/main.ts';
import { USER } from './helpers.ts';
import { SHUTDOWN_TOKEN, consoleApp } from './console-helpers.ts';
import { REPO, holdDataDir, stage, tempDir, type Stage } from './cli-helpers.ts';
import { proposeVault } from './wiki-seed.ts';

const git = (...args: string[]): string => execFileSync('git', args, { encoding: 'utf8', stdio: 'pipe' }).trim();

// One page's Markdown as its owner would write it: the frontmatter the write gates ask about, and a
// body these tests tell apart.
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

test('tycho wiki 走本机令牌通道：list 读到的就是服务里那一份，policy 改默认写策略并以 cli 记账', async (t) => {
  const { app, run } = await host(t);
  const vault = await proposeVault(app.f);
  const wiki = app.f.ledger.wiki;

  const listed = await run(['wiki', 'list']);
  assert.equal(listed.code, 0, listed.err);
  assert.ok(listed.out.includes(vault.id), listed.out);
  assert.ok(listed.out.includes(vault.name), listed.out);
  assert.match(listed.out, /写策略：propose/);
  assert.match(listed.out, /自动推送：关/);
  assert.match(listed.out, /待审提案：0/);
  assert.equal(listed.out.includes('同步错误'), false, '没有错误就不写错误行');

  const asJson = await run(['wiki', 'list', '--json']);
  assert.equal(asJson.code, 0, asJson.err);
  const parsed = JSON.parse(asJson.out) as { vaults: { id: string; defaultWritePolicy: string; pending_proposals: number; auto_push: boolean; published_commit: string | null; last_pushed_commit: string | null }[] };
  const shown = parsed.vaults.find((each) => each.id === vault.id)!;
  assert.deepEqual(
    [shown.defaultWritePolicy, shown.auto_push, shown.pending_proposals, shown.last_pushed_commit],
    ['propose', false, 0, null],
  );
  assert.ok(shown.published_commit !== null, '默认库建好就有发布提交');

  // Without `--default` this is the read-only view; it decides nothing.
  const viewed = await run(['wiki', 'policy', vault.id]);
  assert.equal(viewed.code, 0, viewed.err);
  assert.match(viewed.out, /写策略：propose/);
  assert.equal(wiki.getVault(vault.id).defaultWritePolicy, 'propose', '只看不该改');

  // By name, as an exact name is also a way to name a vault.
  const changed = await run(['wiki', 'policy', vault.name, '--default', 'auto_commit']);
  assert.equal(changed.code, 0, changed.err);
  assert.match(changed.out, /auto_commit/);
  assert.equal(wiki.getVault(vault.id).defaultWritePolicy, 'auto_commit');
  // The write went through the running Host, and the ledger says this machine's own administrator
  // decided it — not the console, whose actor the same handler records for its own session.
  assert.deepEqual(
    app.f.peek<{ actor: string }>('SELECT actor FROM change WHERE action = ? ORDER BY seq DESC LIMIT 1', 'wiki.vault_update').map((row) => row.actor),
    ['cli'],
  );

  // A value the ledger has no policy for is a wrong command line, not a failed service call.
  const refused = await run(['wiki', 'policy', vault.id, '--default', 'commit']);
  assert.equal(refused.code, 2);
  assert.equal(refused.out, '');
  assert.match(refused.err, /tycho wiki help/);
  assert.equal(wiki.getVault(vault.id).defaultWritePolicy, 'auto_commit', '拒绝之后策略没动');

  // A flag this subcommand does not read is refused rather than silently ignored.
  const ignored = await run(['wiki', 'list', '--reason', 'x']);
  assert.equal(ignored.code, 2);
  assert.match(ignored.err, /不认识 --reason/);
});

test('tycho wiki proposals 与 approve：待审的整批一起过，混着一条 stale 时报出它并退出码为 1', async (t) => {
  const { app, run } = await host(t);
  const wiki = app.f.ledger.wiki;
  const vault = await proposeVault(app.f);
  const path = 'global/guide.md';

  // A page in force first, so a later revision can be aimed at what is no longer there.
  const first = await wiki.proposeUpdate({ vault_id: vault.id, path, new_content: page('原始正文。'), proposed_by: 'user', source: 'console', rationale: '先写下这一页' }, USER);
  await wiki.decideProposal(first.id, { action: 'approve' }, USER);
  const published = await wiki.readPage(vault.id, 'global/guide');
  const clean = await wiki.proposeUpdate({ vault_id: vault.id, path, new_content: page('干净的一版。'), proposed_by: 'user', source: 'console', rationale: '干净的一版', base_content_sha256: published.content_sha256 }, USER);
  const doomed = await wiki.proposeUpdate({ vault_id: vault.id, path, new_content: page('会被别人抢先的一版。'), proposed_by: 'user', source: 'console', rationale: '会被抢先', base_content_sha256: published.content_sha256 }, USER);
  // Publishing the first revision moves the page under the second: its base blob is no longer what
  // is published, which is exactly what a page-level CAS marks stale (service/wiki.ts).
  await wiki.decideProposal(clean.id, { action: 'approve' }, USER);
  const stale = wiki.listProposals({ vaultId: vault.id }).find((proposal) => proposal.id === doomed.id)!;
  assert.equal(stale.status, 'stale');
  const fresh = await wiki.proposeUpdate({
    vault_id: vault.id, path, new_content: page('跟着已发布那一版往下走。'), proposed_by: 'user', source: 'console',
    rationale: '跟着已发布那一版', base_content_sha256: (await wiki.readPage(vault.id, 'global/guide')).content_sha256,
  }, USER);

  // The pending list is what `proposals` shows by default, and a state of its own is what `--state`
  // asks for: the stale one is reachable without the applied ones coming with it.
  const pending = await run(['wiki', 'proposals', vault.id, '--json']);
  assert.equal(pending.code, 0, pending.err);
  const pendingPage = JSON.parse(pending.out) as { state: string; proposals: Record<string, unknown>[] };
  assert.equal(pendingPage.state, 'pending');
  assert.deepEqual(pendingPage.proposals.map((proposal) => proposal.id), [fresh.id]);
  const staleOnly = await run(['wiki', 'proposals', vault.id, '--state', 'stale', '--json']);
  assert.equal(staleOnly.code, 0, staleOnly.err);
  const stalePage = JSON.parse(staleOnly.out) as { proposals: Record<string, unknown>[] };
  assert.deepEqual(stalePage.proposals.map((proposal) => proposal.id), [doomed.id]);
  const all = await run(['wiki', 'proposals', vault.id, '--state', 'all', '--json']);
  assert.equal(all.code, 0, all.err);
  const allPage = JSON.parse(all.out) as { proposals: Record<string, unknown>[] };
  assert.deepEqual(allPage.proposals.map((proposal) => proposal.id).sort(),
    [first.id, clean.id, doomed.id, fresh.id].sort(), 'all 就是这一份库的全部提案');
  const shown = allPage.proposals.find((proposal) => proposal.id === doomed.id)!;
  // What a reader asks first, and what the ledger keeps inside the proposed page rather than as a
  // column, is derived by the same parser the Host indexes with — never invented.
  assert.deepEqual(
    [shown.action, shown.state, shown.project_id, shown.superseded_by, typeof shown.rationale, typeof shown.created_at],
    ['upsert', 'stale', null, null, 'string', 'string'],
  );
  // The same list, said for a reader rather than for a program.
  const human = await run(['wiki', 'proposals', vault.id, '--state', 'stale']);
  assert.equal(human.code, 0, human.err);
  assert.match(human.out, new RegExp(doomed.id));
  assert.match(human.out, /\[stale\]/);
  assert.match(human.out, /会被抢先/);

  // The whole queue in one call, all of it clean.
  const queue = await run(['wiki', 'approve', vault.id, '--all', '--json']);
  assert.equal(queue.code, 0, queue.err);
  const approved = JSON.parse(queue.out) as { results: { id: string; outcome: string }[] };
  assert.deepEqual(approved.results.map((result) => [result.id, result.outcome]), [[fresh.id, 'approved']]);
  assert.equal(wiki.listProposals({ vaultId: vault.id }).find((proposal) => proposal.id === fresh.id)!.status, 'applied');

  // One batch named proposal by proposal, with a stale one in it: the clean one lands, the stale
  // one is reported as itself with the ledger's own reason, and the command exits 1.
  const again = await wiki.proposeUpdate({
    vault_id: vault.id, path, new_content: page('整批里干净的那一条。'), proposed_by: 'user', source: 'console',
    rationale: '整批里的干净一条', base_content_sha256: (await wiki.readPage(vault.id, 'global/guide')).content_sha256,
  }, USER);
  const mixed = await run(['wiki', 'approve', vault.id, again.id, doomed.id]);
  assert.equal(mixed.code, 1, mixed.out);
  assert.match(mixed.out, new RegExp(`\\[approved\\]\\s+${again.id}`));
  assert.match(mixed.out, new RegExp(`\\[stale\\]\\s+${doomed.id}`));
  assert.match(mixed.out, /stale_snapshot/, '留下它的是哪一次比较，照服务的话说');
  assert.deepEqual(
    wiki.listProposals({ vaultId: vault.id }).filter((proposal) => proposal.id === doomed.id).map((proposal) => proposal.status),
    ['stale'],
  );
});

test('tycho wiki reject 记下驳回理由，push 复用既有推送并如实报告没有远端的情况', async (t) => {
  const { app, run } = await host(t);
  const wiki = app.f.ledger.wiki;
  const vault = await proposeVault(app.f);
  const pending = await wiki.proposeUpdate({
    vault_id: vault.id, path: 'global/note.md', new_content: page('待驳的一条。'), proposed_by: 'user', source: 'console', rationale: '待驳的一条',
  }, USER);

  const rejected = await run(['wiki', 'reject', pending.id, '--reason', '证据不够']);
  assert.equal(rejected.code, 0, rejected.err);
  assert.match(rejected.out, /已驳回提案/);
  const decided = wiki.listProposals({ vaultId: vault.id }).find((proposal) => proposal.id === pending.id)!;
  assert.deepEqual([decided.status, decided.status_reason, decided.decided_by], ['rejected', '证据不够', 'cli']);

  // A proposal already decided cannot be decided again: the service's own words reach the command,
  // and a failed operation is exit 1, not a wrong command line.
  const twice = await run(['wiki', 'reject', pending.id]);
  assert.equal(twice.code, 1);
  assert.match(twice.err, /无法再处理/);

  // No remote configured: the service's refusal is the command's answer, and exit 1.
  const noRemote = await run(['wiki', 'push', vault.id]);
  assert.equal(noRemote.code, 1, noRemote.out);
  assert.match(noRemote.err, /未配置远端仓库地址/);

  // A configured remote: the push goes through, the receipt reaches the ledger, and the remote
  // really holds the commit.
  const bare = join(tempDir(t), 'wiki-remote.git');
  git('init', '--bare', '--initial-branch=main', bare);
  app.f.force('UPDATE wiki_vault SET remote_url = ? WHERE id = ?', bare, vault.id);
  const pushed = await run(['wiki', 'push', vault.id, '--json']);
  assert.equal(pushed.code, 0, pushed.err);
  const receipt = JSON.parse(pushed.out) as { commit: string; pushed: boolean };
  assert.equal(receipt.pushed, true);
  assert.equal(wiki.getVault(vault.id).last_pushed_commit, receipt.commit);
  assert.equal(git('-C', bare, 'rev-parse', 'refs/heads/' + vault.branch), receipt.commit, '远端真的收到了这一个提交');
});

test('本机通道的边界：错令牌 401、没带令牌不放行、经对外监听一律无效', async (t) => {
  const { app, run } = await host(t);
  const vault = await proposeVault(app.f);
  const wiki = app.f.ledger.wiki;

  const read = await fetch(`${app.url}/api/wiki`, { headers: { Authorization: `Bearer ${SHUTDOWN_TOKEN}` } });
  assert.equal(read.status, 200);
  const page = await read.json() as { vaults: { id: string }[] };
  assert.ok(page.vaults.some((each) => each.id === vault.id), '本机令牌读到的是服务里那一份');

  const wrong = await fetch(`${app.url}/api/wiki`, { headers: { Authorization: 'Bearer wrong-token' } });
  assert.equal(wrong.status, 401);
  const anonymous = await fetch(`${app.url}/api/wiki`);
  assert.equal(anonymous.status, 401, '没带本机令牌时这不是一条给浏览器的读');

  // Writes are the same channel: a wrong token cannot change a policy, and nothing is left behind.
  const before = wiki.getVault(vault.id).defaultWritePolicy;
  const refusedWrite = await fetch(`${app.url}/api/wiki/vaults/${vault.id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer wrong-token' },
    body: JSON.stringify({ defaultWritePolicy: 'auto_commit' }),
  });
  assert.equal(refusedWrite.status, 401);
  assert.equal(wiki.getVault(vault.id).defaultWritePolicy, before);

  // The same token on the listener the gateway is on opens nothing: those rows are not there at all,
  // so what answers is the browser row, which has no session.
  const outsidePort = await app.http.outside.listen(0);
  for (const [method, path, headers] of [
    ['GET', '/api/wiki', { Authorization: `Bearer ${SHUTDOWN_TOKEN}` }],
    ['POST', `/api/wiki/vaults/${vault.id}/push`, { Authorization: `Bearer ${SHUTDOWN_TOKEN}` }],
    ['POST', `/api/wiki/proposals/${vault.id}/decide`, { Authorization: `Bearer ${SHUTDOWN_TOKEN}`, 'Content-Type': 'application/json' }],
  ] as [string, string, Record<string, string>][]) {
    const answer = await fetch(`http://127.0.0.1:${outsidePort}${path}`, { method, headers });
    assert.equal(answer.status, 401, `${method} ${path} 经对外监听`);
  }
  assert.equal(wiki.getVault(vault.id).defaultWritePolicy, before);
  assert.deepEqual(wiki.listProposals({ vaultId: vault.id }), [], '经对外监听的写什么也没留下');

  // The command's own reading of `service.json`: a token the Host does not answer with is not the
  // Host, and the command says so instead of reading someone else's data.
  const s2 = stage(t);
  mkdirSync(s2.dataDir, { recursive: true });
  writeFileSync(join(s2.dataDir, 'service.json'), JSON.stringify({ pid: process.pid, port: app.port, token: 'wrong-token' }));
  assert.equal(await runCli(['wiki', 'list'], s2.cli), 1);
  assert.match(s2.err.join('\n'), /服务没有在运行/);

  // Nothing of this test opened a ledger of the command's own: the Host keeps the only one, and the
  // data directory the command reads holds just the file that names it.
  assert.equal(existsSync(join(s2.dataDir, 'ledger.db')), false);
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
