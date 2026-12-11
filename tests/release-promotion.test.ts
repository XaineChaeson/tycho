// A retry after publication, a concurrent invocation or a corrupted download must never launch another install.
import './guard.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tempDir } from './cli-helpers.ts';
import { promote, type Authorization, type PromotionPorts } from '../scripts/promote-release.ts';
import { hashFile } from '../scripts/release-github.ts';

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
