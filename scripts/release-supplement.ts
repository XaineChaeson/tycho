// Only runnerless desktop jobs may be replaced. Every attempt and every archive must agree.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import type { Authorization } from './promote-release.ts';
import { assemble, directory, git, regular, sha, type Product } from './release-bundle.ts';
import { hashFile } from './release-state.ts';

type Api = (path: string) => any;
export interface Supplement { dir: string; trust: string; sha256: string }
export interface Run {
  id: number; workflow_id: number; run_attempt: number; path: string; event: string; head_branch: string;
  head_sha: string; display_title: string; repository: { full_name: string; id: number };
  head_repository: { full_name: string; id: number }; status: string; conclusion: string | null;
}
interface Job {
  id: number; run_id: number; run_attempt: number; head_sha: string; name: string; status: string; conclusion: string;
  steps: { name: string; conclusion: string }[]; runner_id: number; runner_name: string; labels: string[];
}
interface Archive {
  name: string; id: number; expired: boolean; digest: string;
  workflow_run: { id: number; head_sha: string; head_branch: string; repository_id: number; head_repository_id: number };
}
const positive = (n: number) => Number.isSafeInteger(n) && n > 0;
const digest = (s: string) => typeof s === 'string' && /^[0-9a-f]{64}$/.test(s);
const read = (path: string) => readFileSync(regular(path));

export function trustFor(input: Supplement) {
  assert(digest(input.sha256) && !resolve(input.trust).startsWith(resolve(input.dir) + sep), 'independent trust file required');
  const bytes = read(input.trust);
  assert.equal(sha(bytes), input.sha256, 'unapproved trust file');
  const { run, runAttempt, toolCommit, builder, registration, task, attempt, recordSha256, hashes } = JSON.parse(bytes.toString());
  assert(positive(run) && positive(runAttempt) && digest(recordSha256));
  assert.match(toolCommit, /^[0-9a-f]{40}$/);
  for (const id of [builder, registration, task, attempt]) assert.match(id, /^[\w.-]{1,128}$/);
  assert(hashes && Object.values<string>(hashes).every(digest));
  return { run, runAttempt, toolCommit, builder, registration, task, attempt, recordSha256, hashes };
}

export function checkTool(auth: Authorization, tool: string, main: string) {
  assert.equal(git('rev-parse', 'HEAD').trim(), tool, 'wrong tool checkout');
  assert.equal(git('status', '--porcelain', '--untracked-files=all'), '', 'dirty tool checkout');
  assert.equal(main, tool, 'tool must be current main');
  git('merge-base', '--is-ancestor', auth.commit, tool);
  // A later main may supply the promotion fix, never newer product inputs.
  const changes = git('diff', '--no-renames', '--name-only', '-z', auth.commit, tool).split('\0').filter(Boolean);
  for (const path of changes) assert(/^(?:scripts\/(?:promote-release|release-[\w-]+)\.ts|tests\/release-[\w-]+(?:\.test)?\.ts|AGENTS\.md|README(?:\.zh-CN)?\.md|docs\/.+\.md|site\/src\/content\/docs\/.+\.md)$/.test(path),
    'product changed after freeze: ' + path);
}

function jobsFor(api: Api, run: Run, number: number, p: Product) {
  const page = api('actions/runs/' + run.id + '/attempts/' + number + '/jobs?per_page=100');
  const jobs: Job[] = page.jobs;
  assert.equal(page.total_count, jobs.length);
  const take = (name: string) => {
    const matches = jobs.filter(j => j.name === name);
    assert.equal(matches.length, 1, 'missing or duplicate job ' + name);
    const job = matches[0];
    assert(positive(job.id) && job.status === 'completed' && job.run_id === run.id && job.head_sha === run.head_sha &&
      job.run_attempt === number && Array.isArray(job.steps), 'wrong job identity or pending job ' + name);
    return job;
  };
  function success(job: Job, ...steps: string[]) {
    assert(job.conclusion === 'success' && job.steps.every(s => ['success', 'skipped'].includes(s.conclusion)), 'failed job ' + job.name);
    for (const name of steps) assert(job.steps.some(s => s.name === name && s.conclusion === 'success'), 'unproven step ' + name);
  }
  assert.equal(jobs.length, 5 + p.matrix.length, 'unexpected jobs');
  success(take('authorize'), 'Check candidate identity and mainline gates');
  success(take('Plan Unified Release'), 'Require a new shell version when the published desktop tree changes',
    'Decide whether desktop shell needs rebuild or can be carried forward');
  success(take('Test & Pack Server'), 'Pack release archive', 'Exercise fresh and previous stable installations with the frozen archive',
    'Upload staged server artifacts');
  for (const name of ['Assemble verified unified release', 'publish']) {
    const job = take(name);
    assert(job.conclusion === 'skipped' && !job.steps.length, 'unexpected assembly or publication');
  }
  const missing = p.matrix.filter(row => {
    const job = take('Build Desktop Shell (' + row.label + ')');
    assert.deepEqual(job.labels, [row.runner]);
    if (job.conclusion === 'success') {
      success(job, 'Run Rust unit tests', row.step, 'Upload desktop artifacts');
      return false;
    }
    assert(job.conclusion === 'cancelled' && job.runner_id === 0 && job.runner_name === '' && !job.steps.length,
      'desktop job is not a runnerless cancellation');
    return true;
  });
  assert(missing.length, 'no capacity gap');
  return { missing, jobs: jobs.map(j => ({ id: j.id, name: j.name, conclusion: j.conclusion })).sort((a, b) => a.id - b.id) };
}

function local(input: Supplement, run: Run, p: Product, missing: Product['matrix']) {
  const { builder, registration, task, attempt, recordSha256, hashes, toolCommit, runAttempt, run: id } = trustFor(input);
  assert(id === run.id && runAttempt === run.run_attempt, 'original attempt changed');
  const names = missing.flatMap(row => row.names).sort();
  directory(input.dir, ['build.json', 'build.log', ...names]);
  assert.deepEqual(Object.keys(hashes).sort(), names, 'wrong local assets');
  const record = read(join(input.dir, 'build.json'));
  assert.equal(sha(record), recordSha256, 'unapproved build record');
  const builds = missing.map(row => ({
    label: row.label, arch: row.arch, test: 'cargo test', testExit: 0,
    command: 'npx --yes @tauri-apps/cli@2.5.0 build ' + row.args, exit: 0,
  }));
  assert.deepEqual(JSON.parse(record.toString()), {
    builder, registration, task, attempt, repository: run.repository.full_name, commit: run.head_sha,
    clean: true, desktopTree: p.tree, shellVersion: p.version, version: p.tag.slice(1), builds,
    logSha256: hashFile(regular(join(input.dir, 'build.log'))), hashes,
  }, 'build evidence mismatch');
  for (const name of names) assert.equal(hashFile(regular(join(input.dir, name))), hashes[name], 'local digest mismatch ' + name);
  return { builder, registration, task, attempt, recordSha256, hashes, toolCommit, trustSha256: input.sha256 };
}

export function inspectSupplement(api: Api, input: Supplement, run: Run, p: Product) {
  assert(run.status === 'completed' && ['failure', 'cancelled'].includes(run.conclusion ?? '') &&
    positive(run.run_attempt) && positive(run.repository.id) && run.head_repository.id === run.repository.id, 'original run recovered or pending');
  const history = Array.from({ length: run.run_attempt }, (_, i) => jobsFor(api, run, i + 1, p));
  const missing = history[0].missing;
  for (const item of history) assert.deepEqual(item.missing, missing, 'inconsistent capacity gaps');
  const managed = local(input, run, p, missing);
  const groups = new Map([['tycho-server-release', p.server]]);
  for (const row of p.matrix) if (!missing.includes(row)) groups.set('desktop-' + row.label, row.names);
  const page = api('actions/runs/' + run.id + '/artifacts?per_page=100');
  const artifacts: Archive[] = page.artifacts;
  assert.equal(page.total_count, artifacts.length);
  assert.deepEqual(artifacts.map(a => a.name).sort(), [...groups.keys()].sort(), 'missing or conflicting cloud artifacts');
  assert.equal(new Set(artifacts.map(a => a.id)).size, artifacts.length, 'duplicate archive id');
  const archives = artifacts.map(a => {
    const r = a.workflow_run;
    assert(a.expired === false && positive(a.id) && /^sha256:[a-f0-9]{64}$/.test(a.digest) &&
      r.id === run.id && r.head_sha === run.head_sha && r.head_branch === 'main' &&
      r.repository_id === run.repository.id && r.head_repository_id === run.repository.id, 'wrong cloud artifact identity');
    return { id: a.id, digest: a.digest, name: a.name, files: groups.get(a.name)! };
  }).sort((a, b) => a.id - b.id);
  return { managed, archives, attempts: history.map(item => item.jobs), conclusion: run.conclusion };
}

export function combine(dir: string, input: Supplement, p: Product, proof: ReturnType<typeof inspectSupplement>,
  download: (id: number) => Buffer) {
  const assets = join(dir, 'dist-release');
  mkdirSync(assets);
  const put = (name: string, bytes: Buffer) => writeFileSync(join(assets, name), bytes, { flag: 'wx' });
  for (const [name, digest] of Object.entries(proof.managed.hashes)) {
    const bytes = read(join(input.dir, name));
    assert.equal(sha(bytes), digest);
    put(name, bytes);
  }
  for (const a of proof.archives) {
    const zip = download(a.id);
    assert.equal('sha256:' + sha(zip), a.digest, 'cloud archive digest mismatch');
    // Stream named members to stdout. No archive path or link is ever extracted to disk.
    const file = join(dir, a.id + '.zip');
    writeFileSync(file, zip, { flag: 'wx' });
    const member = (name?: string) => process.platform === 'linux'
      ? execFileSync('unzip', name ? ['-p', file, name] : ['-Z1', file], { maxBuffer: 512 * 1024 * 1024 })
      : execFileSync('tar', name ? ['-xOf', file, name] : ['-tf', file], { maxBuffer: 512 * 1024 * 1024 });
    assert.deepEqual(member().toString().replace(/\r?\n$/, '').split(/\r?\n/).sort(), [...a.files].sort(), 'unexpected archive members');
    for (const name of a.files) put(name, member(name));
    unlinkSync(file);
  }
  assemble(dir, p);
}
