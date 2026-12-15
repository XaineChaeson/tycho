// A retry after publication, a concurrent invocation or a corrupted download must never launch another install.
import './guard.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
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

test('legacy and publish-only checkpoints require matching, well-formed evidence before any port runs', async t => {
  const state = tempDir(t);
  const auth = { version: '1.7.3', commit: 'e'.repeat(40), scope: 'publish-deploy', target: tempDir(t), migrate: false };
  const published = { ...auth, scope: 'publish', target: 'github' };
  const work = join(state, auth.version);
  mkdirSync(work);
  const journal = join(work, 'release.json');
  const last = join(work, 'last-result.json');
  const calls: string[] = [];
  const stop = (name: string) => async (): Promise<never> => { calls.push(name); throw Error(name); };
  const ports = { candidate: stop('candidate'), publish: stop('publish'), download: stop('download'),
    deploy: stop('deploy'), observe: stop('observe') };
  const digest = 'f'.repeat(64);
  const candidate = (id: unknown, hash: unknown) => ({ id, hashes: { 'tycho.tar.gz': hash } });
  const valid = candidate(42, digest);
  const proof = { candidate: 42, sha256: digest };
  const invalid: [unknown, object][] = [
    [undefined, {}], [null, {}], [{}, {}], [{ id: 42 }, { candidate: 42 }],
    [valid, { ...proof, commit: 'b'.repeat(40) }], [valid, { ...proof, version: '1.7.2' }],
    [undefined, proof], [valid, {}], [valid, { candidate: 42 }], [valid, { sha256: digest }],
    [valid, { ...proof, candidate: 43 }], [valid, { ...proof, sha256: 'a'.repeat(64) }],
  ];
  for (const id of [undefined, null, '', '42', 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    invalid.push([candidate(id, digest), { candidate: id, sha256: digest }]);
  }
  for (const hash of [undefined, null, '', 42, [digest], digest.slice(1), digest + 'f', 'x'.repeat(64)]) {
    invalid.push([candidate(42, hash), { candidate: 42, sha256: hash }]);
  }
  for (const original of [undefined, published, auth]) {
    for (const [held, result] of invalid) {
      const before = JSON.stringify({ commit: auth.commit, stages: [], auth: original, candidate: held });
      writeFileSync(journal, before);
      writeFileSync(last, JSON.stringify({ ...published, ...result }));
      await assert.rejects(promote(state, auth, ports), /differs from frozen candidate/);
      assert.deepEqual(calls, []);
      assert.equal(readFileSync(journal, 'utf8'), before);
    }
  }
  const complete = JSON.stringify({ ...published, ...proof });
  const legacy = JSON.stringify({ commit: auth.commit, stages: [], candidate: valid });
  for (const broken of ['', '{', 'null']) {
    for (const [source, result] of [[broken, complete], [legacy, broken]]) {
      writeFileSync(journal, source);
      writeFileSync(last, result);
      await assert.rejects(promote(state, auth, ports));
      assert.deepEqual(calls, []);
    }
  }
  writeFileSync(last, complete);
  unlinkSync(journal);
  await assert.rejects(promote(state, auth, ports), /missing journal/);
  for (const record of [
    { auth: published, candidate: valid, stages: [] },
    { auth: null, candidate: valid, stages: [] },
    { candidate: valid },
    { auth, candidate: { id: 42 }, stages: [] },
  ]) {
    writeFileSync(journal, JSON.stringify({ commit: auth.commit, ...record }));
    writeFileSync(last, JSON.stringify({ ...auth, ...proof }));
    await assert.rejects(promote(state, auth, ports));
    assert.deepEqual(calls, []);
  }
  writeFileSync(last, complete);
  for (const change of [{ target: auth.target }, { migrate: true }, { version: '1.7.2' }]) {
    writeFileSync(journal, JSON.stringify({ commit: auth.commit, stages: [], candidate: valid,
      auth: { ...published, ...change } }));
    await assert.rejects(promote(state, auth, ports), /invalid publication authorization/);
    assert.deepEqual(calls, []);
  }
});

test('a proven legacy release resumes only its authorized Host and reuses its installation receipt', async t => {
  const state = tempDir(t);
  const auth = { version: '1.7.3', commit: 'f'.repeat(40), scope: 'publish-deploy', target: tempDir(t), migrate: false };
  const work = join(state, auth.version);
  mkdirSync(work);
  const archive = join(work, 'archive');
  writeFileSync(archive, 'official bytes');
  const digest = hashFile(archive);
  writeFileSync(join(work, 'release.json'), JSON.stringify({ commit: auth.commit, stages: [],
    candidate: { id: 42, hashes: { 'tycho.tar.gz': digest } } }));
  writeFileSync(join(work, 'last-result.json'), JSON.stringify({ ...auth, candidate: 42, sha256: digest }));
  const calls: string[] = [];
  const ports: PromotionPorts = {
    async candidate() { assert.fail('must reuse the original candidate'); },
    async publish(_work, _auth, frozen) { assert.equal(frozen.id, 42); calls.push('verify'); },
    async download() { calls.push('download'); return archive; },
    async deploy() { calls.push('deploy'); return { attempt: 'original' }; },
    async observe() { calls.push('observe'); if (calls.length === 4) throw Error('observation lost'); return {}; },
  };
  await assert.rejects(promote(state, { ...auth, migrate: true }, ports), /bound/);
  await assert.rejects(promote(state, { ...auth, target: tempDir(t) }, ports), /bound/);
  writeFileSync(join(work, 'last-result.json'), JSON.stringify({ ...auth, scope: 'publish', target: 'github',
    candidate: 42, sha256: digest }));
  await assert.rejects(promote(state, auth, ports), /observation lost/);
  assert.deepEqual((await promote(state, auth, ports)).host, { attempt: 'original' });
  assert.deepEqual(calls, ['verify', 'download', 'deploy', 'observe', 'verify', 'download', 'observe']);
});
