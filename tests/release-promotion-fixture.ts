// All transport and checkout calls stay inside the fixture. Only tar and unzip read synthetic bytes.
import './guard.ts';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { basename, join } from 'node:path';
import type { TestContext } from 'node:test';
import { crc32 } from 'node:zlib';
import { tempDir } from './cli-helpers.ts';
import { githubPromotion } from '../scripts/release-github.ts';
import { promote, type Options } from '../scripts/promote-release.ts';
import { assemble, product, sha } from '../scripts/release-bundle.ts';
import { hashFile } from '../scripts/release-state.ts';

const repo = 'XaineChaeson/tycho';
const tree = '014dc6bf71278f80651586c0500b16d595ec47f0';
const tool = 'b'.repeat(40);
const mac = 'Tycho-0.2.8-macos-universal.dmg';
const win = ['Tycho-0.2.8-windows-x64-portable.exe', 'Tycho-0.2.8-windows-x64-setup.exe'];
const linux = ['Tycho-0.2.8-linux-x86_64.AppImage', 'Tycho-0.2.8-linux-amd64.deb'];
const server = ['install.ps1', 'install.sh', 'tycho.tar.gz'];

// Tiny stored ZIPs exercise the actual archive reader, including hostile member names.
function zip(files: Record<string, Buffer>, names: string[]) {
  const data: Buffer[] = [], index: Buffer[] = [];
  let offset = 0;
  for (const name of names) {
    const bytes = files[name] ?? Buffer.from('extra');
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50);
    header.writeUInt16LE(20, 4);
    header.writeUInt32LE(crc32(bytes), 14);
    header.writeUInt32LE(bytes.length, 18);
    header.writeUInt32LE(bytes.length, 22);
    header.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50);
    header.copy(central, 6, 4);
    central.writeUInt32LE(offset, 42);
    index.push(central, Buffer.from(name));
    data.push(header, Buffer.from(name), bytes);
    offset += header.length + name.length + bytes.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(names.length, 8);
  end.writeUInt16LE(names.length, 10);
  end.writeUInt32LE(Buffer.concat(index).length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...data, ...index, end]);
}

export function fixture(t: TestContext, mixed = true) {
  const state = tempDir(t), published = tempDir(t), scratch = tempDir(t);
  const auth = { version: '1.7.4', commit: '675e8d9f4f9ad91f773f7144ed24f9c03d3e6808', scope: mixed ? 'publish' : 'publish-deploy',
    target: mixed ? 'github' : tempDir(t), migrate: false };
  const run = { id: 49862126240, workflow_id: 431477910, run_attempt: 2, path: '.github/workflows/server-release.yml',
    repository: { full_name: repo, id: 1 }, head_repository: { full_name: repo, id: 1 }, head_sha: auth.commit,
    head_branch: 'main', display_title: 'Candidate v' + auth.version + ' ' + auth.commit,
    status: 'completed', conclusion: mixed ? 'failure' : 'success', event: 'workflow_dispatch' };
  const assets: { name: string; digest: string; state: string }[] = [];
  const remote = { id: 71, draft: true, tag_name: 'v' + auth.version, body: '', target_commitish: auth.commit, assets };
  const calls: string[] = [], writes: string[] = [];
  const flags = { visible: true, corrupt: false, interrupt: false, lostPatch: false, lostUpload: false, dirty: false,
    changed: ['scripts/release-github.ts', 'tests/release-promotion-fixture.ts', 'tests/release-supplement.test.ts',
      'tests/release-promotion-github.test.ts', 'site/src/content/docs/en/how/operate-host.md'].join('\0'),
    checkout: mixed ? tool : auth.commit, main: mixed ? tool : auth.commit, latest: 'v1.7.3', failedGate: '', duplicate: false };
  const pkg = { name: 'fixture', version: '1.7' };
  const json = JSON.stringify({ ...pkg, version: auth.version });
  writeFileSync(join(scratch, 'package.json'), json);
  writeFileSync(join(scratch, 'release.json'), JSON.stringify({ files: { 'package.json': sha(json) } }));
  childProcess.execFileSync('tar', ['-czf', join(scratch, 'test.tar.gz'), '-C', scratch, 'package.json', 'release.json']);
  const files: Record<string, Buffer> = Object.fromEntries([...server, mac, ...win, ...linux].map(name => [name, Buffer.from('fixture ' + name)]));
  files['tycho.tar.gz'] = readFileSync(join(scratch, 'test.tar.gz'));
  const jobs = [1, 2].map(run_attempt => {
    let id = run_attempt * 10;
    function job(name: string, labels: string[], steps: string[], conclusion = 'success') {
      return { name, id: ++id, run_attempt, run_id: run.id, head_sha: auth.commit, status: 'completed', labels,
        conclusion, steps: steps.map(name => ({ name, conclusion: 'success' })), runner_id: steps.length ? 1 : 0, runner_name: steps.length ? 'runner' : '' };
    }
    return [
      job('authorize', [], ['Check candidate identity and mainline gates']),
      job('Plan Unified Release', [], ['Require a new shell version when the published desktop tree changes',
        'Decide whether desktop shell needs rebuild or can be carried forward']),
      job('Test & Pack Server', [], ['Pack release archive', 'Exercise fresh and previous stable installations with the frozen archive', 'Upload staged server artifacts']),
      job('Build Desktop Shell (windows-x64)', ['windows-latest'], ['Run Rust unit tests', 'Build Windows portable & NSIS installer', 'Upload desktop artifacts']),
      job('Build Desktop Shell (linux-x64)', ['ubuntu-22.04'], ['Run Rust unit tests', 'Build Linux AppImage & deb', 'Upload desktop artifacts']),
      job('Build Desktop Shell (macos-universal)', ['macos-latest'], [], 'cancelled'),
      job('Assemble verified unified release', [], [], 'skipped'), job('publish', [], [], 'skipped'),
    ];
  });
  const archives = [server, win, linux].map(names => zip(files, names));
  const artifacts = ['tycho-server-release', 'desktop-windows-x64', 'desktop-linux-x64'].map((name, i) => ({
    name, id: i + 1, expired: false, digest: 'sha256:' + sha(archives[i]),
    workflow_run: { id: run.id, head_sha: auth.commit, head_branch: 'main', repository_id: 1, head_repository_id: 1 },
  }));
  const dir = tempDir(t), trust = join(scratch, 'trust.json');
  const identity = { builder: 'trusted', registration: 'node-1', task: 'task-1', attempt: 'receipt-1' };
  const hashes = { [mac]: sha(files[mac]) };
  const record = { ...identity, commit: auth.commit, clean: true, repository: repo, desktopTree: tree, version: auth.version,
    shellVersion: '0.2.8', hashes, logSha256: sha('log'), builds: [{ label: 'macos-universal', arch: ['arm64', 'x86_64'],
      test: 'cargo test', testExit: 0, command: 'npx --yes @tauri-apps/cli@2.5.0 build --target universal-apple-darwin --bundles dmg', exit: 0 }] };
  const supplement = { dir, trust, sha256: '' };
  const pin = () => {
    writeFileSync(join(dir, 'build.json'), JSON.stringify(record));
    writeFileSync(trust, JSON.stringify({ ...identity, run: run.id, runAttempt: 2, toolCommit: tool,
      recordSha256: hashFile(join(dir, 'build.json')), hashes }));
    supplement.sha256 = hashFile(trust);
  };
  pin();
  writeFileSync(join(dir, 'build.log'), 'log');
  writeFileSync(join(dir, mac), files[mac]);
  const original = childProcess.execFileSync;
  function gh(file: string, args: string[], opts: object) {
    if (file === 'tar' || file === 'unzip') return original(file, args, opts);
    const dest = args.at(-1)!;
    if (file === 'git') {
      switch (args[1]) {
        case 'status': return flags.dirty ? ' M scripts/release-github.ts' : '';
        case 'rev-parse': return dest === 'HEAD' ? flags.checkout : tree;
        case 'merge-base': assert.deepEqual(args.slice(-2), [auth.commit, flags.checkout]); return '';
        case 'diff': return flags.changed + '\0';
        case 'show':
          assert(dest.startsWith(auth.commit + ':'));
          if (dest.endsWith('tauri.conf.json')) return '{"version":"0.2.8"}';
          if (dest.endsWith('package.json')) return JSON.stringify(pkg);
          return 'fixture ' + basename(dest);
      }
    }
    assert.equal(file, 'gh');
    if (args[0] === 'workflow') {
      writes.push('dispatch');
      assert.deepEqual(args, ['workflow', 'run', 'server-release.yml', '--ref', 'main', '-f', 'version=' + auth.version, '-f', 'commit=' + auth.commit]);
      throw Error('dispatch response lost');
    }
    if (args[0] === 'run') {
      assert.deepEqual(args.slice(0, 6), ['run', 'download', String(run.id), '-n', 'unified-release', '-D']);
      calls.push('candidate');
      mkdirSync(join(dest, 'dist-release'));
      for (const [name, bytes] of Object.entries(files)) writeFileSync(join(dest, 'dist-release', name), bytes);
      assemble(dest, product(auth));
      return '';
    }
    if (args[0] === 'release') {
      assert.equal(args[2], 'v' + auth.version);
      if (args[1] === 'upload') {
        const name = basename(dest);
        writes.push(name);
        copyFileSync(dest, join(published, name));
        assets.push({ name, digest: 'sha256:' + hashFile(dest), state: 'uploaded' });
        if (flags.lostUpload) { flags.lostUpload = false; throw Error('upload response lost'); }
      } else {
        assert.equal(args[1], 'download');
        calls.push('official');
        for (const { name } of assets) copyFileSync(join(published, name), join(dest, name));
        if (flags.corrupt) writeFileSync(join(dest, 'install.sh'), 'changed');
      }
      return '';
    }
    assert.deepEqual(args.slice(0, 3), ['api', '--hostname', 'github.com']);
    assert(args[3].startsWith('repos/' + repo + '/'));
    const path = args[3].slice(('repos/' + repo + '/').length);
    if (path.startsWith('git/ref/tags/') || path.startsWith('releases/tags/')) {
      if (remote.draft) throw Object.assign(Error('missing'), { stderr: '(HTTP 404)' });
      return JSON.stringify(path.startsWith('git/') ? { object: { sha: auth.commit, type: 'commit' } } : remote);
    }
    if (path.startsWith('releases?')) return JSON.stringify(remote.body ? [remote] : []);
    if (path === 'releases/latest') return JSON.stringify({ tag_name: flags.latest });
    if (path === 'git/ref/heads/main') return JSON.stringify({ object: { sha: flags.main } });
    if (path.startsWith('actions/workflows/')) {
      const name = path.split('/')[2], head_sha = path.includes(tool) ? tool : auth.commit;
      calls.push(name + '/' + head_sha);
      return JSON.stringify({ workflow_runs: name === 'server-release.yml'
        ? (!flags.visible ? [] : flags.duplicate ? [run, { ...run, id: 1 }] : [run])
        : [{ ...run, event: 'push', head_sha, path: '.github/workflows/' + name, conclusion: flags.failedGate === head_sha ? 'failure' : 'success' }] });
    }
    if (path === 'actions/runs/' + run.id) {
      if (flags.interrupt) { flags.interrupt = false; throw Error('poll interrupted'); }
      return JSON.stringify(run);
    }
    if (path.includes('/attempts/')) return JSON.stringify({ total_count: 8, jobs: jobs[Number(path.split('/')[4]) - 1] });
    if (path.includes('/artifacts?')) return JSON.stringify({ total_count: artifacts.length, artifacts });
    if (path.startsWith('actions/artifacts/')) return archives[Number(path.split('/')[2]) - 1];
    if (path === 'releases') {
      writes.push('draft');
      assert(args.includes('target_commitish=' + auth.commit));
      remote.body = args.find(s => s.startsWith('body='))!.slice(5);
    } else {
      assert.equal(path, 'releases/71');
      if (args.includes('PATCH')) {
        writes.push('publish');
        remote.draft = false;
        if (flags.lostPatch) throw Error('publication response lost');
      }
    }
    return JSON.stringify(remote);
  }
  const mock = t.mock.method(childProcess, 'execFileSync', gh);
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  const resume = (options: Options = {}) => promote(state, auth, {
    ...githubPromotion,
    async deploy(_dir, _auth, file, digest) {
      assert.equal(hashFile(file), digest);
      calls.push('deploy');
      return { healthy: true };
    },
    async observe() { calls.push('observe'); return {}; },
  }, options);
  return { resume, run, flags, assets, calls, writes, files, state, auth, jobs, artifacts, archives, supplement, record, pin, mac, remote,
    replaceZip(index: number, names: string[]) {
      archives[index] = zip(files, names);
      artifacts[index].digest = 'sha256:' + sha(archives[index]);
    } };
}
