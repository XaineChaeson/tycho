// A retry after publication, a concurrent invocation or a corrupted download must never launch another install.
import './guard.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tempDir } from './cli-helpers.ts';
import { promote, type Authorization, type PromotionPorts } from '../scripts/promote-release.ts';
import { hashFile } from '../scripts/release-state.ts';

test('authorization, interrupted publication, same-target exclusion, corrupt download, durable result', async t => {
  const state = tempDir(t);
  const target = join(state, 'host');
  mkdirSync(target);
  const auth: Authorization = { commit: 'a'.repeat(40), version: '1.6.1', scope: 'publish-deploy', target, migrate: false };
  const file = join(state, 'archive');
  writeFileSync(file, 'validated bytes');
  const digest = hashFile(file);
  let builds = 0, writes = 0, deploys = 0, corrupt = true;
  const started = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  const ports: PromotionPorts = {
    async candidate() { builds++; return { id: 123, hashes: { 'tycho.tar.gz': digest } }; },
    async publish() { if (!writes) writes++; },
    async download() {
      started.resolve();
      await resume.promise;
      if (corrupt) writeFileSync(file, 'wrong bytes');
      return file;
    },
    async observe() { return {}; },
    async deploy() { deploys++; return { healthy: true }; },
  };
  const active = promote(state, auth, ports);
  await started.promise;
  await assert.rejects(promote(state, auth, ports), /locked|busy/i);
  resume.resolve();
  await assert.rejects(active, /SHA-256/);
  assert.equal(deploys, 0);
  corrupt = false;
  writeFileSync(file, 'validated bytes');
  await promote(state, auth, ports);
  await promote(state, auth, ports);
  assert.deepEqual([builds, writes, deploys], [1, 1, 1]);
});

test('publication interrupted before Host attempt binds the original target and migration decision', async t => {
  const state = tempDir(t);
  const target = tempDir(t);
  const auth = { version: '1.7.2', commit: 'b'.repeat(40), scope: 'publish-deploy', target, migrate: false };
  const archive = join(state, 'archive');
  writeFileSync(archive, 'bytes');
  const events: string[] = [];
  const ports: PromotionPorts = {
    async candidate() { events.push('build'); return { id: 41, hashes: { 'tycho.tar.gz': hashFile(archive) } }; },
    async publish() { events.push('publish'); if (events.length === 2) throw Error('lost response'); },
    async download() { events.push('download'); return archive; },
    async deploy() { events.push('deploy'); return { healthy: true }; },
    async observe() { events.push('observe'); return {}; },
  };
  await assert.rejects(promote(state, auth, ports), /lost response/);
  for (const change of [{ target: tempDir(t) }, { scope: 'publish', target: 'github' }, { migrate: true }, { commit: 'c'.repeat(40) }]) {
    await assert.rejects(promote(state, { ...auth, ...change }, ports), /bound/);
  }
  assert.deepEqual(events, ['build', 'publish']);
  await promote(state, auth, ports);
  assert.deepEqual(events, ['build', 'publish', 'publish', 'download', 'deploy', 'observe']);
});

test('a later local deployment authorization can use a completed publish checkpoint', async t => {
  const state = tempDir(t);
  const auth = { version: '1.7.2', commit: 'd'.repeat(40), scope: 'publish', target: 'github', migrate: false };
  const archive = join(state, 'archive');
  writeFileSync(archive, 'bytes');
  let builds = 0, deployments = 0;
  const ports: PromotionPorts = {
    async candidate() { builds++; return { id: 11, hashes: { 'tycho.tar.gz': hashFile(archive) } }; },
    async publish() {}, async download() { return archive; },
    async deploy() { deployments++; return {}; }, async observe() { return {}; },
  };
  await promote(state, auth, ports);
  assert.equal(deployments, 0);
  await promote(state, { ...auth, scope: 'publish-deploy', target: tempDir(t) }, ports);
  assert.deepEqual([builds, deployments], [1, 1]);
});

test('a legacy journal cannot supply a missing deployment authorization', async t => {
  const state = tempDir(t);
  const auth = { version: '1.7.2', commit: 'd'.repeat(40), scope: 'publish-deploy', target: tempDir(t), migrate: false };
  const work = join(state, auth.version);
  mkdirSync(work);
  writeFileSync(join(work, 'release.json'), JSON.stringify({ commit: auth.commit, stages: [] }));
  const unexpected = async () => assert.fail('no side effects without a bound target');
  await assert.rejects(promote(state, auth, {
    candidate: unexpected, download: unexpected, publish: unexpected, deploy: unexpected, observe: unexpected,
  }), /no completed authorization/);
});
