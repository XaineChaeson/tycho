// The service's own default write policy, and the one batch action the console offers over the
// review queue.
//
// The failures this guards:
// - a vault created without a policy that still queues every write for review, when the owner
//   asked for writes to land with Git history and a one-click revert behind them;
// - a global resident page, a blind overwrite, a human-locked block or a credential riding that
//   default instead of meeting the same four gates as before;
// - a batch approval that reports success for a proposal the page moved under, that stops the
//   proposals beside a stale one, or that answers for a proposal it was not asked about.
import './guard.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { consoleApp } from './console-helpers.ts';
import { fixture, USER } from './helpers.ts';
import { proposeVault } from './wiki-seed.ts';

const git = (repo: string, ...args: string[]) => execFileSync('git',
  ['-C', repo, '-c', 'user.name=Wiki test', '-c', 'user.email=wiki@example.org', ...args],
  { encoding: 'utf8', stdio: 'pipe' }).trim();

test('a vault created without a policy commits at once, and the write gates still hold', async (t) => {
  const f = fixture(t);
  const wiki = f.ledger.wiki;
  const vault = await wiki.ensureDefaultVault();
  assert.equal(vault.defaultWritePolicy, 'auto_commit');
  // The own-room rule the default vault adds follows the same policy, and the default is what
  // decides every path no rule names.
  assert.deepEqual(vault.writeRules, [{ prefix: 'projects/{project_slug}/', policy: 'auto_commit' }]);

  const submit = (path: string, new_content: string) =>
    wiki.submitUpdate({ vault_id: vault.id, path, new_content, proposed_by: 'owner', source: 'console' }, USER);

  const landed = await submit('global/lands-at-once.md', '---\nowner: team\nscope: shared\n---\n# Landed\n');
  assert.equal(landed.status, 'applied');
  assert.ok(landed.applied_commit && landed.applied_commit.length === 40);
  assert.equal(existsSync(join(vault.repo_path, 'global/lands-at-once.md')), true);
  assert.equal(git(vault.repo_path, 'log', '-1', '--format=%B').includes('Tycho-Policy: auto_commit'), true);

  // Still a Git commit the owner can take back with one click.
  await wiki.revertCommit(vault.id, landed.applied_commit);
  assert.equal(existsSync(join(vault.repo_path, 'global/lands-at-once.md')), false);

  // A global resident page is the one write the default never carries: it waits for review.
  const resident = await submit('global/resident.md', '---\nloading: resident\nprojects: ["*"]\n---\n# Shared\n');
  assert.equal(resident.status, 'pending');

  // So does a blind overwrite of a page that already exists: the page is re-created first, then
  // written again with no basis at all.
  await submit('global/blind.md', '---\nowner: team\nscope: shared\n---\n# First\n');
  const blind = await submit('global/blind.md', '---\nowner: team\nscope: shared\n---\n# Blind\n');
  assert.equal(blind.status, 'pending');

  // The human-locked block and the credential scan are gates on the write itself, not on the
  // policy: they refuse before any commit is made, whatever the default is.
  const locked = await submit('global/locked.md', '---\nowner: team\nscope: shared\n---\n# T\n\n## My Notes\nkeep me\n');
  assert.equal(locked.status, 'applied');
  await assert.rejects(
    submit('global/locked.md', '---\nowner: team\nscope: shared\n---\n# T\n\n## My Notes\nchanged\n'),
    /人类锁定区块/);
  await assert.rejects(
    submit('global/secret.md', '---\nowner: team\nscope: shared\n---\n# -----BEGIN PRIVATE KEY-----\n'),
    /私钥/);
  // And a page never landed where the gates refused it.
  assert.deepEqual([existsSync(join(vault.repo_path, 'global/secret.md')),
    existsSync(join(vault.repo_path, 'global/locked.md'))], [false, true]);
});

test('a batch approval answers for each proposal, and a page that moved does not stop the rest', async (t) => {
  const f = fixture(t);
  const wiki = f.ledger.wiki;
  const vault = await proposeVault(f);
  const submit = (name: string) => wiki.submitUpdate({
    vault_id: vault.id, path: `global/${name}.md`,
    new_content: `---\nowner: team\nscope: shared\n---\n# ${name}\n`,
    proposed_by: 'owner', source: 'console', base_commit: vault.published_commit, base_mutation_version: 0,
  }, USER);

  const [a, moved, c] = await Promise.all([submit('a'), submit('b'), submit('c')]);
  assert.deepEqual([a!.status, moved!.status, c!.status], ['pending', 'pending', 'pending']);

  // Someone else commits over the page `moved` was written against. That is not a rejection: the
  // page moved under the proposal, which is what `stale` says.
  writeFileSync(join(vault.repo_path, 'global', 'b.md'), '---\nowner: team\nscope: shared\n---\n# written by someone else\n');
  git(vault.repo_path, 'add', '--', 'global/b.md');
  git(vault.repo_path, 'commit', '-m', 'external edit');

  const batch = await wiki.approveProposals(vault.id, [a!.id, moved!.id, c!.id], USER);
  assert.deepEqual(batch.results.map(({ id, outcome }) => [id, outcome]),
    [[a!.id, 'approved'], [moved!.id, 'stale'], [c!.id, 'approved']]);
  const movedResult = batch.results[1]!;
  assert.match(movedResult.reason ?? '', /stale_snapshot|目标页面已改变/);
  assert.equal(movedResult.path, 'global/b.md');
  assert.ok(batch.results[0]!.commit && batch.results[0]!.commit!.length === 40);

  // The two that could land did, and only the one the page moved under is left marked stale.
  assert.equal(wiki.listProposals({ vaultId: vault.id }).filter((p) => p.status === 'applied').length, 2);
  assert.deepEqual(wiki.listProposals({ vaultId: vault.id, status: 'stale' }).map((p) => p.id), [moved!.id]);

  // A proposal that is no longer pending, and one that does not exist, each answer for themselves
  // rather than failing the whole request.
  const again = await wiki.approveProposals(vault.id, [a!.id, 'no-such-proposal'], USER);
  assert.deepEqual(again.results.map(({ outcome }) => outcome), ['failed', 'failed']);
  assert.match(again.results[0]!.reason ?? '', /无法再处理/);
  // Asking twice for something the page moved under says `stale` again, not `failed`: the ledger
  // already recorded why.
  const staleAgain = await wiki.approveProposals(vault.id, [moved!.id], USER);
  assert.deepEqual(staleAgain.results.map(({ outcome }) => outcome), ['stale']);
});

test('the console approves a queue in one request, and an empty list is refused by name', async (t) => {
  const app = await consoleApp(t);
  const f = app.f;
  const wiki = f.ledger.wiki;
  const vault = await proposeVault(f);
  const submit = (name: string) => wiki.submitUpdate({
    vault_id: vault.id, path: `global/${name}.md`,
    new_content: `---\nowner: team\nscope: shared\n---\n# ${name}\n`,
    proposed_by: 'owner', source: 'console', base_commit: vault.published_commit, base_mutation_version: 0,
  }, USER);
  const [one, two] = await Promise.all([submit('readable-one'), submit('readable-two')]);

  const response = await app.post(`/api/wiki/vaults/${vault.id}/proposals/approve`, { ids: [one!.id, two!.id] });
  assert.equal(response.status, 200);
  const body = await response.json() as { results: { outcome: string; title: string }[] };
  assert.deepEqual(body.results.map(({ outcome }) => outcome), ['approved', 'approved']);
  // Each row names the page by its readable title, which is what the console shows after a batch.
  assert.deepEqual(body.results.map(({ title }) => title), ['readable-one', 'readable-two']);

  const empty = await app.post(`/api/wiki/vaults/${vault.id}/proposals/approve`, { ids: [] });
  assert.equal(empty.status, 400);
  assert.match(await empty.text(), /修订提案编号/);
});
