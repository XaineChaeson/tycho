// Never turn failed builds, unknown provenance or conflicting bytes into a capacity exception.
import './guard.ts';
import assert from 'node:assert/strict';
import { linkSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fixture } from './release-promotion-fixture.ts';
import { sha } from '../scripts/release-bundle.ts';

test('two capacity gaps, three cloud archives and one managed original yield the same eleven assets as cloud', async t => {
  const f = fixture(t);
  const { supplement, resume, state, writes, auth, run, calls, files, flags, assets } = f;
  await assert.rejects(resume({ verifyOnly: true }), /candidate gates failed/);
  const verify = await resume({ verifyOnly: true, supplement });
  assert.deepEqual(readdirSync(state), []);
  const work = join(state, auth.version);
  mkdirSync(work);
  writeFileSync(join(work, 'dispatch.json'), JSON.stringify({ id: run.id, title: run.display_title, workflow_id: run.workflow_id }));
  writeFileSync(join(work, 'release.json'), JSON.stringify({ commit: auth.commit, auth, stages: [{ stage: 'candidate', ok: false, ms: 1 }] }));
  const stage = () => resume({ stageOnly: true, supplement });
  const staged = await stage();
  assert.equal(staged.frozenSha256, verify.frozenSha256);
  assert.equal((await stage()).frozenSha256, verify.frozenSha256);
  const { hashes, source } = staged.inventory;
  assert.equal(source?.kind, 'supplement');
  assert.equal(Object.keys(hashes).length, 11);
  for (const [name, bytes] of Object.entries(files)) assert.equal(hashes[name], sha(bytes));
  for (const head of [auth.commit, flags.main]) for (const gate of ['ci.yml', 'docs-pages.yml']) assert(calls.includes(gate + '/' + head));
  await assert.rejects(resume(), /source changed/);
  await assert.rejects(resume({ supplement }), /fingerprint/);
  await assert.rejects(resume({ supplement, frozenSha256: 'a'.repeat(64) }), /fingerprint/);
  const publish = () => resume({ supplement, frozenSha256: staged.frozenSha256 });
  run.conclusion = 'success';
  await assert.rejects(publish(), /recovered/);
  run.conclusion = 'failure';
  f.artifacts[0].id += 50;
  await assert.rejects(publish(), /source changed/);
  f.artifacts[0].id -= 50;
  for (const name of ['RELEASE_BODY.md', 'dist-release/desktop-manifest.json', 'dist-release/SHA256SUMS',
    'dist-release/SHA256SUMS.txt', 'dist-release/install.sh', 'dist-release/tycho.tar.gz', 'dist-release/' + f.mac]) {
    const file = join(work, 'candidate', name);
    const bytes = readFileSync(file);
    writeFileSync(file, name.endsWith('.json') ? '{}' : 'tampered');
    await assert.rejects(publish());
    writeFileSync(file, bytes);
  }
  const journal = join(work, 'release.json');
  const original = readFileSync(journal, 'utf8');
  const altered = JSON.parse(original);
  altered.candidate.hashes['install.sh'] = '0'.repeat(64);
  writeFileSync(journal, JSON.stringify(altered));
  await assert.rejects(publish(), /frozen inventory changed/);
  writeFileSync(journal, original);
  assert.deepEqual(writes, []);
  flags.lostUpload = flags.lostPatch = true;
  await assert.rejects(publish(), /upload response lost/);
  const first = assets[0].digest;
  assets[0].digest = 'sha256:' + '0'.repeat(64);
  await assert.rejects(publish(), /conflicting asset/);
  assert.equal(writes.length, 2);
  assets[0].digest = first;
  await assert.rejects(publish(), /publication response lost/);
  await publish();
  await publish();
  assert.deepEqual(writes, ['draft', ...Object.keys(hashes), 'publish']);
  assert.deepEqual(assets.map(a => a.digest), Object.values(hashes).map(h => 'sha256:' + h));
  assert.equal(calls.filter(c => c === 'official').length, 2);
  const cloud = fixture(t, false);
  cloud.files['tycho.tar.gz'] = files['tycho.tar.gz'];
  const unified = await cloud.resume({ verifyOnly: true });
  assert.equal(unified.inventory.source?.kind, 'cloud');
  assert.deepEqual(unified.inventory.hashes, hashes);
  assert.equal(unified.inventory.bodySha256, staged.inventory.bodySha256);
  assert.notEqual(unified.frozenSha256, staged.frozenSha256);
  t.diagnostic(JSON.stringify({ inventory: staged.inventory, cloud: unified.inventory, writes }));
});

type Fixture = ReturnType<typeof fixture>;
const refused: Record<string, (f: Fixture) => void> = {
  'foreign head': f => { f.run.head_repository.full_name = 'fork/project'; },
  'foreign workflow': f => { f.run.path = 'other.yml'; },
  'wrong SHA': f => { f.run.head_sha = 'd'.repeat(40); },
  'wrong title': f => { f.run.display_title += 'x'; },
  'ambiguous dispatch': f => { f.flags.duplicate = true; },
  'another attempt queued': f => { f.run.run_attempt++; f.run.status = 'queued'; },
  'new attempt completed': f => { f.run.run_attempt++; },
  'pending original': f => { f.run.status = 'in_progress'; },
  'product gate': f => { f.flags.failedGate = f.auth.commit; },
  'tool gate': f => { f.flags.failedGate = f.flags.main; },
  'main advanced': f => { f.flags.main = 'c'.repeat(40); },
  'dirty tool': f => { f.flags.dirty = true; },
  'unrelated old product': f => { f.flags.changed = 'service/main.ts'; },
  'failed Rust tests on first attempt': f => { f.jobs[0][3].steps[0].conclusion = 'failure'; },
  'actual compile failure': f => { f.jobs[1][5].conclusion = 'failure'; },
  'runner assigned': f => { f.jobs[1][5].runner_id = 42; },
  'started then cancelled': f => { f.jobs[0][5].steps.push({ name: 'test', conclusion: 'cancelled' }); },
  'missing server install check': f => { f.jobs[0][2].steps.splice(1, 1); },
  'assembly pending': f => { f.jobs[1][6].status = 'queued'; },
  'missing plan': f => { f.jobs[0].splice(1, 1); },
  'duplicate artifact': f => { f.artifacts.push(f.artifacts[0]); },
  'foreign archive': f => { f.artifacts[2].workflow_run.id++; },
  'missing split': f => { f.artifacts.pop(); },
  'archive tampered': f => { f.archives[0][0]++; },
  'mixed archive version': f => f.replaceZip(1, ['Tycho-0.2.7-windows-x64-portable.exe', 'Tycho-0.2.8-windows-x64-setup.exe']),
  'expired artifact': f => { f.artifacts[0].expired = true; },
  'same name new script': f => {
    f.files['install.ps1'] = Buffer.from('changed');
    f.replaceZip(0, ['install.ps1', 'install.sh', 'tycho.tar.gz']);
  },
  'path traversal': f => f.replaceZip(1, ['../installer.exe']),
  'missing installer': f => f.replaceZip(2, []),
  'untrusted builder': f => { f.record.builder = 'stranger'; f.pin(); },
  'dirty build': f => { f.record.clean = false; f.pin(); },
  'wrong tree': f => { f.record.desktopTree = '1'.repeat(40); f.pin(); },
  'mixed version': f => { f.record.shellVersion = '0.2.7'; f.pin(); },
  'wrong architecture': f => { f.record.builds[0].arch.pop(); f.pin(); },
  'wrong command': f => { f.record.builds[0].command = 'true'; f.pin(); },
  'failed local test': f => { f.record.builds[0].testExit++; f.pin(); },
  'self-reported digest': f => { f.supplement.sha256 = '0'.repeat(64); },
  'modified build log': f => writeFileSync(join(f.supplement.dir, 'build.log'), 'changed'),
  'modified receipt': f => writeFileSync(join(f.supplement.dir, 'build.json'), '{}'),
  'wrong local digest': f => writeFileSync(join(f.supplement.dir, f.mac), 'wrong'),
  'extra installer': f => writeFileSync(join(f.supplement.dir, 'extra'), 'wrong'),
  'hardlinked original': f => {
    const file = join(f.supplement.dir, f.mac);
    unlinkSync(file);
    linkSync(f.supplement.trust, file);
  },
  'existing same version': f => { f.remote.body = 'foreign'; },
  'latest advanced': f => { f.flags.latest = f.auth.version; },
};
for (const [name, change] of Object.entries(refused)) test('refuses before writes: ' + name, async t => {
  const f = fixture(t);
  change(f);
  await assert.rejects(f.resume({ stageOnly: true, supplement: f.supplement }));
  assert.deepEqual(f.writes, []);
});
