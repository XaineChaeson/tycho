// An invisible dispatch or a dropped publication response must not build or publish twice.
import './guard.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixture } from './release-promotion-fixture.ts';

test('lost dispatch and publication acknowledgements reconcile through the original run and official assets', async t => {
  const { flags, resume, calls, writes, assets } = fixture(t, false);
  Object.assign(flags, { visible: false, corrupt: true, interrupt: true, lostPatch: true });
  await assert.rejects(resume({ verifyOnly: true }), /refusing to dispatch/);
  await assert.rejects(resume({ stageOnly: true }), /refusing to dispatch/);
  assert.deepEqual(writes, []);
  await assert.rejects(resume(), /dispatch response lost/);
  await assert.rejects(resume(), /dispatch/);
  assert.deepEqual(writes, ['dispatch']);
  flags.visible = true;
  await assert.rejects(resume(), /poll interrupted/);
  flags.visible = false;
  await assert.rejects(resume(), /publication response lost/);
  await assert.rejects(resume(), /official asset SHA-256/);
  assert(!calls.includes('deploy'));
  flags.corrupt = false;
  const result = await resume();
  await resume();
  assert.equal(assets.length, 11);
  assert.deepEqual(writes, ['dispatch', 'draft', ...assets.map(a => a.name), 'publish']);
  assert.deepEqual(calls.filter(c => !c.includes('.yml')), ['candidate', 'official', 'official', 'deploy', 'observe', 'official', 'observe']);
  t.diagnostic(JSON.stringify({ assets, digest: result.sha256, stages: result.stages }));
});

test('a recovered cloud run also binds the newer tool and requires both mainline gates', async t => {
  const { resume, flags, writes, auth } = fixture(t, false);
  flags.main = flags.checkout = 'b'.repeat(40);
  flags.failedGate = flags.main;
  await assert.rejects(resume({ verifyOnly: true }), /ci.yml/);
  flags.failedGate = '';
  const proof = await resume({ verifyOnly: true });
  assert.equal(proof.inventory.source?.toolCommit, flags.checkout);
  assert.equal(proof.inventory.source?.commit, auth.commit);
  flags.changed = 'desktop/src-tauri/tauri.conf.json';
  await assert.rejects(resume({ stageOnly: true }), /product changed/);
  assert.deepEqual(writes, []);
});
