// End-to-end verification of built-in generic Git-backed Host Skill Sources (`skill_source`, schema v57):
// 1. Canonical repo URL matching, subpath/include_slugs normalization.
// 2. CRUD, shallow clone, fast `ls-remote` no-op, commit update + removed-skill symlink pruning.
// 3. Conflict protection: never overwrite real local skill directories or slugs owned by another source.
// 4. `include_slugs` allowlist, single-skill repo at root, disable/delete cleanup, and `pollDue` cadence.
// 5. Console HTTP `/api/skill-sources*` API and authenticated GitHub `push` webhook sync (even for repos
//    not attached to any project, while still rejecting unsigned / invalid-signature deliveries).
// 6. A slow Git child must leave the event loop free, hold the credential helper until exit,
//    redact failures and serialize deletion with checkout.
import './guard.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import {
  canonicalGitRepoKey,
  normalizeIncludeSlugs,
  normalizeSkillSubpath,
} from '../shared/skill-sources.ts';
import { GITHUB_HEADERS } from '../shared/triggers.ts';
import { consoleApp } from './console-helpers.ts';
import { fixture, USER } from './helpers.ts';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function makeSkillRepo(t: TestContext, name: string, files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), `tycho-skill-src-${name}-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  git(dir, 'init', '-b', 'main');
  git(dir, 'config', 'user.name', 'Test Owner');
  git(dir, 'config', 'user.email', 'owner@test.local');
  for (const [rel, body] of Object.entries(files)) {
    const full = join(dir, rel);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, body, 'utf8');
  }
  git(dir, 'add', '.');
  git(dir, 'commit', '-m', 'init skills');
  return dir;
}

test('canonicalGitRepoKey and normalizers handle HTTPS, SSH, bare owner/repo, and subpaths', () => {
  assert.equal(canonicalGitRepoKey('https://github.com/Owner/Personal-Skills.git'), 'github.com/owner/personal-skills');
  assert.equal(canonicalGitRepoKey('git@github.com:Owner/Personal-Skills.git'), 'github.com/owner/personal-skills');
  assert.equal(canonicalGitRepoKey('ssh://git@github.com/Owner/Personal-Skills/'), 'github.com/owner/personal-skills');
  assert.equal(canonicalGitRepoKey('Owner/Personal-Skills'), 'github.com/owner/personal-skills');
  assert.equal(canonicalGitRepoKey(''), null);

  assert.equal(normalizeSkillSubpath(undefined), 'skills');
  assert.equal(normalizeSkillSubpath(''), '');
  assert.equal(normalizeSkillSubpath('.'), '');
  assert.equal(normalizeSkillSubpath('/skills/.curated/'), 'skills/.curated');
  assert.throws(() => normalizeSkillSubpath('../escape'), /Invalid skill subpath/);

  assert.deepEqual(normalizeIncludeSlugs('alpha, beta，alpha\ngamma'), ['alpha', 'beta', 'gamma']);
  assert.deepEqual(normalizeIncludeSlugs(['docs-architect', 'docs-architect', '']), ['docs-architect']);
});

test('skill_source lifecycle: clone, fast ls-remote no-op, update + prune, conflict guards, include_slugs, disable & delete', async (t) => {
  const repoA = makeSkillRepo(t, 'a', {
    'skills/alpha/SKILL.md': '---\nname: alpha\ndescription: Alpha v1\n---\n# Alpha v1\n',
    'skills/beta/SKILL.md': '---\nname: beta\ndescription: Beta v1\n---\n# Beta v1\n',
  });
  const repoB = makeSkillRepo(t, 'b', {
    'skills/alpha/SKILL.md': '---\nname: alpha\ndescription: Conflicting Alpha\n---\n# Conflict\n',
    'skills/local-owned/SKILL.md': '---\nname: local-owned\ndescription: Upstream\n---\n# Upstream\n',
    'skills/delta/SKILL.md': '---\nname: delta\ndescription: Delta\n---\n# Delta\n',
    'skills/ignored/SKILL.md': '---\nname: ignored\ndescription: Ignored\n---\n# Ignored\n',
  });

  const f = fixture(t);
  const skillsDir = join(f.dir, 'skills');
  mkdirSync(join(skillsDir, 'local-owned'), { recursive: true });
  writeFileSync(join(skillsDir, 'local-owned', 'SKILL.md'), '# Local Custom Version\n', 'utf8');

  // 1. Create source A -> auto-sync clones and symlinks alpha & beta.
  const createdA = await f.ledger.skillSources.createSource({
    name: 'Personal Skills',
    remote_url: repoA,
    branch: 'main',
    subpath: 'skills',
    auto_sync_interval_ms: 5 * 60_000,
  }, USER);
  assert.equal(createdA.sync?.changed, true);
  assert.deepEqual(createdA.source.synced_slugs, ['alpha', 'beta']);
  assert.ok(createdA.source.published_commit);
  assert.ok(lstatSync(join(skillsDir, 'alpha')).isSymbolicLink());
  assert.ok(lstatSync(join(skillsDir, 'beta')).isSymbolicLink());
  assert.match(readFileSync(join(skillsDir, 'alpha', 'SKILL.md'), 'utf8'), /Alpha v1/);

  // Duplicate name refused.
  await assert.rejects(() => f.ledger.skillSources.createSource({
    name: 'Personal Skills',
    remote_url: repoB,
  }, USER), /同名/);

  // 2. Fast ls-remote no-op when commit unchanged and links intact.
  const noop = await f.ledger.skillSources.syncSource(createdA.source.id, USER, { force: false });
  assert.equal(noop.changed, false);
  assert.equal(noop.commit, createdA.source.published_commit);

  // 3. Push new commit in repoA: update alpha, add gamma, delete beta.
  writeFileSync(join(repoA, 'skills', 'alpha', 'SKILL.md'), '---\nname: alpha\ndescription: Alpha v2\n---\n# Alpha v2\n', 'utf8');
  mkdirSync(join(repoA, 'skills', 'gamma'), { recursive: true });
  writeFileSync(join(repoA, 'skills', 'gamma', 'SKILL.md'), '---\nname: gamma\ndescription: Gamma\n---\n# Gamma\n', 'utf8');
  rmSync(join(repoA, 'skills', 'beta'), { recursive: true, force: true });
  git(repoA, 'add', '-A');
  git(repoA, 'commit', '-m', 'update alpha, add gamma, remove beta');
  const headA2 = git(repoA, 'rev-parse', 'HEAD');

  const syncedA2 = await f.ledger.skillSources.syncSource(createdA.source.id, USER, { force: false });
  assert.equal(syncedA2.changed, true);
  assert.equal(syncedA2.commit, headA2);
  assert.deepEqual(syncedA2.synced_slugs, ['alpha', 'gamma']);
  assert.match(readFileSync(join(skillsDir, 'alpha', 'SKILL.md'), 'utf8'), /Alpha v2/);
  assert.ok(lstatSync(join(skillsDir, 'gamma')).isSymbolicLink());
  assert.equal(existsSync(join(skillsDir, 'beta')), false, 'removed upstream skill symlink must be pruned');

  // 4. Create source B with include_slugs: skips alpha (owned by A) and local-owned (real local dir), syncs delta only.
  const createdB = await f.ledger.skillSources.createSource({
    name: 'Curated Upstream',
    remote_url: repoB,
    branch: 'main',
    subpath: 'skills',
    include_slugs: ['alpha', 'local-owned', 'delta'],
    auto_sync_interval_ms: 0,
  }, USER);
  assert.deepEqual(createdB.source.synced_slugs, ['delta']);
  const skippedMap = new Map(createdB.source.skipped_slugs.map((s) => [s.slug, s.reason]));
  assert.match(skippedMap.get('alpha') ?? '', /Personal Skills/);
  assert.match(skippedMap.get('local-owned') ?? '', /非软链/);
  assert.equal(lstatSync(join(skillsDir, 'local-owned')).isSymbolicLink(), false);
  assert.match(readFileSync(join(skillsDir, 'local-owned', 'SKILL.md'), 'utf8'), /Local Custom Version/);
  assert.equal(existsSync(join(skillsDir, 'ignored')), false, 'unlisted slug must not be projected');

  // 5. pollDue respects interval_ms (source A has 5m interval and was just checked; source B is 0 -> manual only).
  const nowMs = Date.now();
  assert.deepEqual(await f.ledger.skillSources.pollDue(USER, nowMs + 60_000), []);
  const dueLater = await f.ledger.skillSources.pollDue(USER, nowMs + 6 * 60_000);
  assert.equal(dueLater.length, 1);
  assert.equal(dueLater[0]!.source.id, createdA.source.id);

  // 6. Disabling source A prunes its symlinks cleanly.
  const [resynced, { source: disabledA }] = await Promise.all([
    f.ledger.skillSources.updateSource(createdA.source.id, { sync: true }, USER),
    f.ledger.skillSources.updateSource(createdA.source.id, { enabled: false }, USER),
  ]);
  assert.ok(resynced.sync);
  assert.equal(disabledA.enabled, false);
  assert.deepEqual(disabledA.synced_slugs, []);
  assert.equal(existsSync(join(skillsDir, 'alpha')), false);
  assert.equal(existsSync(join(skillsDir, 'gamma')), false);

  // 7. Deleting source B prunes delta symlink and removes its clone directory.
  const cloneDirB = createdB.source.repo_path;
  assert.ok(existsSync(cloneDirB));
  await f.ledger.skillSources.deleteSource(createdB.source.id, USER);
  assert.equal(existsSync(join(skillsDir, 'delta')), false);
  assert.equal(existsSync(cloneDirB), false);
});

test('single-skill repo at root derives slug from include_slugs or repo leaf rather than ULID', async (t) => {
  const repoSingle = makeSkillRepo(t, 'root-skill', {
    'SKILL.md': '---\nname: root-skill\ndescription: Single root skill\n---\n# Root\n',
  });
  const f = fixture(t);
  const created = await f.ledger.skillSources.createSource({
    name: 'Root Skill Repo',
    remote_url: repoSingle,
    subpath: '',
    include_slugs: ['my-root-skill'],
  }, USER);
  assert.deepEqual(created.source.synced_slugs, ['my-root-skill']);
  assert.ok(lstatSync(join(f.dir, 'skills', 'my-root-skill')).isSymbolicLink());
});

test('a slow skill checkout yields to the host, retains its askpass helper and redacts git errors', async (t) => {
  const token = 'test-only-managed-secret';
  const f = fixture(t, { githubToken: () => token });
  const { source } = await f.ledger.skillSources.createSource({
    name: 'slow git', remote_url: 'https://github.com/acme/slow.git', auto_sync: false,
  }, USER);
  const request = Promise.withResolvers<{ askpass: string; prompt: string }>();
  const release = Promise.withResolvers<void>();
  const server = createServer(async (req, res) => {
    request.resolve({ askpass: decodeURIComponent(String(req.headers.askpass)), prompt: String(req.headers.prompt) });
    await release.promise;
    res.end();
  });
  server.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  t.after(() => { release.resolve(); server.closeAllConnections(); server.close(); });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const helper = join(f.dir, 'test-ssh.cjs');
  writeFileSync(helper, `
    const { GIT_ASKPASS: askpass, GIT_TERMINAL_PROMPT: prompt, TYCHO_GITHUB_TOKEN: token } = process.env;
    fetch('http://127.0.0.1:${address.port}', { headers: { askpass: encodeURIComponent(askpass), prompt }, signal: AbortSignal.timeout(5000) })
      .catch(() => {}).finally(() => { process.stderr.write(token, () => process.exit(1)); });
  `);
  const quotePath = (path: string) => "'" + path.replaceAll('\\', '/').replaceAll("'", "'\\''") + "'";
  const gitEnv = {
    GIT_SSH_COMMAND: [process.execPath, helper].map(quotePath).join(' '),
    GIT_SSH_VARIANT: 'ssh',
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'url.ssh://localhost/acme/slow.git.insteadOf',
    GIT_CONFIG_VALUE_0: source.remote_url,
  };
  for (const [key, value] of Object.entries(gitEnv)) {
    const before = process.env[key];
    process.env[key] = value;
    t.after(() => { if (before === undefined) delete process.env[key]; else process.env[key] = before; });
  }

  const sync = Promise.resolve(f.ledger.skillSources.syncSource(source.id, USER));
  try {
    const { askpass, prompt } = await Promise.race([request.promise, sync.then(() => {
      throw new Error('Git completed before the host could service the child request');
    })]);
    assert.equal(prompt, '0');
    assert.ok(existsSync(askpass));
    assert.ok(!readFileSync(askpass, 'utf8').includes(token));
    const deletion = f.ledger.skillSources.deleteSource(source.id, USER);
    assert.equal(f.ledger.skillSources.getSource(source.id).id, source.id);
    release.resolve();
    const result = await sync;
    assert.match(result.error ?? '', /\[REDACTED\]/);
    assert.ok(!JSON.stringify(result).includes(token));
    assert.equal(existsSync(askpass), false);
    await deletion;
    assert.deepEqual(f.ledger.skillSources.listSources(), []);
  } finally {
    release.resolve();
    await sync;
  }
});

test('HTTP /api/skill-sources CRUD and authenticated GitHub push webhook sync non-project skill repos', async (t) => {
  const repo = makeSkillRepo(t, 'http-gh', {
    'skills/web-guide/SKILL.md': '---\nname: web-guide\ndescription: v1\n---\n# v1\n',
  });
  const app = await consoleApp(t);
  const json = async (res: Response): Promise<any> => res.json();

  // Create via REST API.
  const createRes = await app.send('POST', '/api/skill-sources', {
    name: 'Web Guide',
    remote_url: repo,
    branch: 'main',
    subpath: 'skills',
    auto_sync_interval_ms: 900_000,
  });
  assert.equal(createRes.status, 201);
  const created = await json(createRes);
  assert.deepEqual(created.source.synced_slugs, ['web-guide']);

  // List via REST API.
  const listRes = await app.get('/api/skill-sources');
  assert.equal(listRes.status, 200);
  assert.equal((await json(listRes)).sources.length, 1);

  // Update via REST API with immediate sync.
  const putRes = await app.send('PUT', `/api/skill-sources/${created.source.id}`, {
    name: 'Web Guide Updated',
    sync: true,
  });
  assert.equal(putRes.status, 200);
  const updated = await json(putRes);
  assert.equal(updated.source.name, 'Web Guide Updated');
  assert.ok(updated.sync);

  // Sync-all endpoint works cleanly.
  const syncAllRes = await app.post('/api/skill-sources/sync-all', {});
  assert.equal(syncAllRes.status, 200);
  assert.equal((await json(syncAllRes)).results.length, 1);

  // Test authenticated GitHub `push` webhook end-to-end completely offline by rewriting
  // `https://github.com/acme/skill-pack.git` -> local `repo` via standard Git env config.
  const prevGitConfig = {
    count: process.env.GIT_CONFIG_COUNT,
    k0: process.env.GIT_CONFIG_KEY_0,
    v0: process.env.GIT_CONFIG_VALUE_0,
  };
  process.env.GIT_CONFIG_COUNT = '1';
  process.env.GIT_CONFIG_KEY_0 = `url.${repo.replace(/\\/g, '/')}.insteadOf`;
  process.env.GIT_CONFIG_VALUE_0 = 'https://github.com/acme/skill-pack.git';
  t.after(() => {
    if (prevGitConfig.count === undefined) delete process.env.GIT_CONFIG_COUNT; else process.env.GIT_CONFIG_COUNT = prevGitConfig.count;
    if (prevGitConfig.k0 === undefined) delete process.env.GIT_CONFIG_KEY_0; else process.env.GIT_CONFIG_KEY_0 = prevGitConfig.k0;
    if (prevGitConfig.v0 === undefined) delete process.env.GIT_CONFIG_VALUE_0; else process.env.GIT_CONFIG_VALUE_0 = prevGitConfig.v0;
  });

  const ghPackRes = await app.send('POST', '/api/skill-sources', {
    name: 'GH Pack',
    remote_url: 'https://github.com/acme/skill-pack.git',
    branch: 'main',
    subpath: 'skills',
    auto_sync: false,
  });
  assert.equal(ghPackRes.status, 201);
  const ghPack = (await json(ghPackRes)).source;

  // Create GitHub inbound source (no project owns acme/skill-pack!).
  const inboundRes = await app.send('POST', '/api/inbound', {
    name: 'GitHub Skills Hook',
    kind: 'github',
    project_ids: [app.f.projectId],
    note: 'gh',
  });
  assert.equal(inboundRes.status, 201);
  const inbound = (await json(inboundRes)).source;
  const keyRes = await app.post(`/api/inbound/${inbound.id}/key`, {});
  assert.equal(keyRes.status, 201);
  const { secret } = await json(keyRes);

  const payloadBytes = Buffer.from(JSON.stringify({
    ref: 'refs/heads/main',
    repository: { full_name: 'acme/skill-pack' },
  }));

  // Bad signature must still be refused (never triggers skill sync!).
  const badRes = await fetch(`${app.url}/inbound/${inbound.id}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      [GITHUB_HEADERS.event]: 'push',
      [GITHUB_HEADERS.delivery]: 'deliv-bad',
      [GITHUB_HEADERS.signature]: 'sha256=' + '0'.repeat(64),
    },
    body: payloadBytes,
  });
  assert.equal(badRes.status, 401);

  // Valid HMAC signature for a repo not attached to any project matches the skill_source, syncs, and responds 200 OK!
  const sig = 'sha256=' + createHmac('sha256', secret).update(payloadBytes).digest('hex');
  const goodRes = await fetch(`${app.url}/inbound/${inbound.id}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      [GITHUB_HEADERS.event]: 'push',
      [GITHUB_HEADERS.delivery]: 'deliv-good',
      [GITHUB_HEADERS.signature]: sig,
    },
    body: payloadBytes,
  });
  assert.equal(goodRes.status, 200);
  const goodBody = await json(goodRes);
  assert.equal(goodBody.accepted, true);
  assert.equal(goodBody.skill_sources.length, 1);
  assert.equal(goodBody.skill_sources[0].id, ghPack.id);
  assert.equal(goodBody.skill_sources[0].name, 'GH Pack');
  assert.equal(goodBody.skill_sources[0].changed, true);
  assert.equal(goodBody.skill_sources[0].error, null);
  assert.ok(goodBody.skill_sources[0].commit);

  // Delete both sources via REST API.
  const del1 = await app.send('DELETE', `/api/skill-sources/${created.source.id}`);
  assert.equal(del1.status, 200);
  const del2 = await app.send('DELETE', `/api/skill-sources/${ghPack.id}`);
  assert.equal(del2.status, 200);
  const emptyList = await json(await app.get('/api/skill-sources'));
  assert.deepEqual(emptyList.sources, []);
});
