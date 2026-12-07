// The Wiki's single-track direct write: the one path a page can land by, its four hard guardrails,
// the page-level CAS, operation-key idempotency and the Audit Feed.
//
// The failures this guards:
// - a write that queues for review, or a second commit made under an operation key that was already
//   claimed, when the owner asked for one commit per write with a one-click revert behind it;
// - a credential, a mutated human-locked block, another project's room or an external inbound turn
//   riding past the guardrails that refuse them;
// - an Audit Feed row that does not name the commit the write really made, or a page of it that
//   either repeats or drops a commit between two cursors.
import './guard.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fixture, USER } from './helpers.ts';

const git = (repo: string, ...args: string[]) => execFileSync('git',
  ['-C', repo, '-c', 'user.name=Wiki test', '-c', 'user.email=wiki@example.org', ...args],
  { encoding: 'utf8', stdio: 'pipe' }).trim();

const GLOBAL_PAGE = (title: string) => `---\nowner: team\nscope: shared\n---\n\n# ${title}\n`;

test('the one write path commits at once, and the four guardrails still hold', async (t) => {
  const f = fixture(t);
  const wiki = f.ledger.wiki;
  const vault = await wiki.ensureDefaultVault();
  const submit = (path: string, body: string, extra: Record<string, unknown> = {}) =>
    wiki.submitUpdate({ vault_id: vault.id, path, new_content: body, proposed_by: 'owner', source: 'console', ...extra }, USER);

  const landed = await submit('global/lands-at-once.md', GLOBAL_PAGE('Landed'));
  assert.equal(landed.status, 'applied');
  assert.equal(landed.commit.length, 40);
  assert.equal(existsSync(join(vault.repo_path, 'global/lands-at-once.md')), true);
  // A commit that carries who wrote it; there is no policy and no proposal to carry.
  const message = git(vault.repo_path, 'log', '-1', '--format=%B');
  assert.match(message, /Tycho-Actor: owner/);
  assert.doesNotMatch(message, /Tycho-Policy|Proposal:/);

  // The Audit Feed row is the same commit, and the row and the page index are one transaction.
  const feed = wiki.listCommits({ vaultId: vault.id });
  assert.equal(feed[0]!.commit_sha, landed.commit);
  assert.deepEqual(feed[0]!.paths, ['global/lands-at-once.md']);
  assert.equal(feed[0]!.origin, 'commit');
  assert.equal(feed[0]!.actor_ref, 'user');

  // One click takes it back without rewriting history.
  const reverted = await wiki.revertCommit(vault.id, landed.commit, USER);
  assert.equal(existsSync(join(vault.repo_path, 'global/lands-at-once.md')), false);
  assert.match(git(vault.repo_path, 'log', '-1', '--format=%B'), new RegExp('Tycho-Reverts: ' + landed.commit));
  assert.equal(reverted.commit.length, 40);
  assert.equal(wiki.listCommits({ vaultId: vault.id })[0]!.reverts_sha, landed.commit);

  // Guardrail 1: another project's room is refused outright, never narrowed to an allowed path.
  const other = f.ledger.createProject({ name: '别的项目', loginMode: 'all' }, USER);
  await assert.rejects(
    submit(`projects/${other}/mine.md`, GLOBAL_PAGE('偷写'), { project_id: f.projectId }),
    /不能写别的项目的房间/);
  assert.equal(existsSync(join(vault.repo_path, 'projects', other, 'mine.md')), false);

  // Guardrail 2: credentials never enter the Wiki.
  await assert.rejects(
    submit('global/secret.md', '---\nowner: team\nscope: shared\n---\n\n# -----BEGIN PRIVATE KEY-----\n'),
    /私钥/);

  // Guardrail 3: a human-locked section stays byte-identical.
  await submit('global/locked.md', '---\nowner: team\nscope: shared\n---\n\n# T\n\n## My Notes\nkeep me\n');
  await assert.rejects(
    submit('global/locked.md', '---\nowner: team\nscope: shared\n---\n\n# T\n\n## My Notes\nchanged\n'),
    /人类锁定区块/);

  // Guardrail 4: an external inbound turn is hard read-only.
  await assert.rejects(
    submit('global/external.md', GLOBAL_PAGE('外部'), { read_scope: 'project' }),
    /只读/);

  // Nothing landed where a guardrail refused it.
  assert.deepEqual(['secret.md', 'external.md'].map((name) => existsSync(join(vault.repo_path, 'global', name))), [false, false]);
  assert.equal(f.peek<{ body: string }>('SELECT body FROM wiki_page WHERE path = ?', 'global/locked.md')[0]!.body.includes('keep me'), true);
});

test('a repeated operation_key claims the first commit, never a second', async (t) => {
  const f = fixture(t);
  const wiki = f.ledger.wiki;
  const vault = await wiki.ensureDefaultVault();
  const before = Number(git(vault.repo_path, 'rev-list', '--count', 'HEAD'));
  const submit = (body: string, operation_key: string) => wiki.submitUpdate({
    vault_id: vault.id, path: 'global/idem.md', new_content: body,
    operation_key, proposed_by: 'owner', source: 'console',
  }, USER);

  const first = await submit(GLOBAL_PAGE('One'), 'op-1');
  // A retry with a different body under the same key is still the first commit.
  const second = await submit(GLOBAL_PAGE('Two'), 'op-1');
  assert.equal(second.commit, first.commit);
  assert.equal(second.page_id, first.page_id);
  assert.equal(Number(git(vault.repo_path, 'rev-list', '--count', 'HEAD')), before + 1);
  assert.equal(f.peek<{ n: number }>('SELECT COUNT(*) AS n FROM wiki_commit WHERE operation_key = ?', 'op-1')[0]!.n, 1);
  assert.equal(f.peek<{ body: string }>('SELECT body FROM wiki_page WHERE path = ?', 'global/idem.md')[0]!.body.includes('# One'), true);

  // The crash window: a commit that landed in Git but never in the ledger is still claimed by its
  // trailer, so the retry recovers the commit instead of making a second one.
  writeFileSync(join(vault.repo_path, 'global', 'crash.md'), GLOBAL_PAGE('Crash'));
  git(vault.repo_path, 'add', '--', 'global/crash.md');
  git(vault.repo_path, 'commit', '-m', 'wiki(crash): # Crash\n\nTycho-Actor: owner\nTycho-Operation-Key: op-crash');
  const crashSha = git(vault.repo_path, 'rev-parse', 'HEAD');
  const claimed = await wiki.submitUpdate({
    vault_id: vault.id, path: 'global/crash.md', new_content: GLOBAL_PAGE('Other'),
    operation_key: 'op-crash', proposed_by: 'owner', source: 'console',
  }, USER);
  assert.equal(claimed.commit, crashSha);
  assert.equal(f.peek<{ commit_sha: string }>('SELECT commit_sha FROM wiki_commit WHERE operation_key = ?', 'op-crash')[0]!.commit_sha, crashSha);
});

test('the page-level CAS refuses a write whose page moved, and accepts the one that names the move', async (t) => {
  const f = fixture(t);
  const wiki = f.ledger.wiki;
  const vault = await wiki.ensureDefaultVault();
  const landed = await wiki.submitUpdate({
    vault_id: vault.id, path: 'global/cas.md', new_content: GLOBAL_PAGE('Cas'),
    proposed_by: 'owner', source: 'console',
  }, USER);

  // Someone else commits over the page.
  writeFileSync(join(vault.repo_path, 'global', 'cas.md'), GLOBAL_PAGE('Written elsewhere'));
  git(vault.repo_path, 'add', '--', 'global/cas.md');
  git(vault.repo_path, 'commit', '-m', 'external edit');

  await assert.rejects(
    wiki.submitUpdate({
      vault_id: vault.id, path: 'global/cas.md', new_content: GLOBAL_PAGE('Mine'),
      base_commit: landed.commit, proposed_by: 'owner', source: 'console',
    }, USER),
    /^InputError: stale_snapshot/);

  // The same write, based on what the page is now, goes through.
  await wiki.syncVault(vault.id, USER);
  const current = await wiki.readPage(vault.id, 'global/cas.md');
  const applied = await wiki.submitUpdate({
    vault_id: vault.id, path: 'global/cas.md', new_content: GLOBAL_PAGE('Mine'),
    base_content_sha256: current.content_sha256, proposed_by: 'owner', source: 'console',
  }, USER);
  assert.equal(applied.status, 'applied');
});

test('the Audit Feed lists the commits it made, filters by path and pages by cursor', async (t) => {
  const f = fixture(t);
  const wiki = f.ledger.wiki;
  const vault = await wiki.ensureDefaultVault();
  const submit = (path: string, body = GLOBAL_PAGE(path)) => wiki.submitUpdate({
    vault_id: vault.id, path, new_content: body,
    base_commit: wiki.getVault(vault.id).published_commit, proposed_by: 'owner', source: 'console',
  }, USER);

  const a1 = await submit('global/audit-a.md');
  const b = await submit('global/audit-b.md');
  const a2 = await submit('global/audit-a.md', GLOBAL_PAGE('audit-a again'));

  const all = wiki.listCommits({ vaultId: vault.id });
  assert.deepEqual(new Set(all.map((commit) => commit.commit_sha)), new Set([a1.commit, b.commit, a2.commit]));
  // Newest first: the answer's own timestamps never go up again.
  const times = all.map((commit) => commit.at);
  assert.deepEqual(times, [...times].sort().reverse());
  // No bodies, whatever the page holds.
  assert.equal(all.every((commit) => !('body' in commit) && !('new_content' in commit)), true);

  const byPath = wiki.listCommits({ vaultId: vault.id, path: 'global/audit-a.md' });
  assert.deepEqual(new Set(byPath.map((commit) => commit.commit_sha)), new Set([a1.commit, a2.commit]));

  // One row past the limit is asked for: two pages of two cover every commit exactly once.
  const first = wiki.listCommits({ vaultId: vault.id, limit: 2 });
  assert.equal(first.length, 2);
  const last = first.at(-1)!;
  const second = wiki.listCommits({ vaultId: vault.id, limit: 2, cursor: `${last.at}|${last.commit_sha}` });
  assert.deepEqual(new Set([...first, ...second].map((commit) => commit.commit_sha)), new Set([a1.commit, b.commit, a2.commit]));
  assert.equal(new Set([...first, ...second].map((commit) => commit.commit_sha)).size, 3);

  // An equivalent request is a no-op: identical bytes are not committed a second time.
  const again = await submit('global/audit-b.md');
  assert.equal(again.commit, b.commit);
  assert.equal(wiki.listCommits({ vaultId: vault.id, path: 'global/audit-b.md' }).length, 1);
});
