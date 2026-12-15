// Transport for the one upstream Server Release workflow. No URL, repo or branch comes from a caller.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { compareVersions } from '../shared/version.ts';
import { hashFile, writeRecord } from './release-state.ts';
import type { Authorization, Candidate, PromotionPorts } from './promote-release.ts';

const repo = 'XaineChaeson/tycho';
const workflow = 'server-release.yml';
const gh = (...args: string[]) => execFileSync('gh', args, {
  encoding: 'utf8', env: { ...process.env, GH_HOST: 'github.com', GH_REPO: 'github.com/' + repo, GH_PROMPT_DISABLED: '1' },
  stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 8 * 1024 * 1024,
}).trim();
function api(path: string, ...args: string[]) { return JSON.parse(gh('api', '--hostname', 'github.com', 'repos/' + repo + '/' + path, ...args)); }
function lookup(path: string) {
  try { return api(path); }
  catch (err) {
    if (String((err as { stderr?: string }).stderr).includes('(HTTP 404)')) return null;
    throw err;
  }
}
const assetHashes = (dir: string) => Object.fromEntries(readdirSync(dir).sort().map(name => {
  assert(/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name), 'unexpected asset name');
  return [name, hashFile(join(dir, name))];
}));
interface Run { id: number; event: string; head_branch: string; head_sha: string; display_title: string;
  head_repository: { full_name: string }; status: string; conclusion: string | null; workflow_id: number }
const title = (auth: Authorization) => 'Candidate v' + auth.version + ' ' + auth.commit;

function trusted(run: Run, auth: Authorization) {
  return run.head_repository.full_name === repo && run.event === 'workflow_dispatch' && run.head_branch === 'main' &&
    run.head_sha === auth.commit && run.display_title === title(auth);
}

async function gates(auth: Authorization) {
  for (const name of ['ci.yml', 'docs-pages.yml']) {
    const until = Date.now() + 90 * 60_000;
    for (;;) {
      const [run] = api('actions/workflows/' + name + '/runs?branch=main&event=push&head_sha=' + auth.commit + '&per_page=1').workflow_runs as Run[];
      if (run?.status === 'completed') {
        assert(run.conclusion === 'success' && run.head_sha === auth.commit && run.head_repository.full_name === repo, name + ' did not pass for this commit');
        break;
      }
      assert(Date.now() < until, 'waiting for main ' + name + ' timed out');
      await sleep(10_000);
    }
  }
}

function findRelease(tag: string) {
  const published = lookup('releases/tags/' + tag);
  if (published) return published;
  for (let page = 1; ; page++) {
    const list = api('releases?per_page=100&page=' + page) as { tag_name: string }[];
    const draft = list.find(item => item.tag_name === tag);
    if (draft) return draft;
    if (list.length < 100) return null;
  }
}

async function candidate(work: string, auth: Authorization): Promise<Candidate> {
  const tag = 'v' + auth.version;
  assert(!findRelease(tag) && !lookup('git/ref/tags/' + tag), 'release or tag already exists without a local checkpoint');
  const current = api('releases/latest').tag_name;
  assert(/^v\d+\.\d+\.\d+$/.test(current) && compareVersions(auth.version, current.slice(1)) > 0, 'candidate must advance latest');
  await gates(auth);
  const runs = () => {
    const found: Run[] = [];
    for (let page = 1; ; page++) {
      const list = api('actions/workflows/' + workflow + '/runs?event=workflow_dispatch&branch=main&head_sha=' +
        auth.commit + '&per_page=100&page=' + page).workflow_runs as Run[];
      found.push(...list.filter(r => trusted(r, auth)));
      if (list.length < 100) return found;
    }
  };
  const dispatch = join(work, 'dispatch.json');
  const checkpoint = existsSync(dispatch) ? JSON.parse(readFileSync(dispatch, 'utf8')) : null;
  if (checkpoint) {
    assert.equal(checkpoint.title, title(auth), 'candidate dispatch identity changed');
    if (checkpoint.id !== undefined) assert(Number.isSafeInteger(checkpoint.id) && checkpoint.id > 0);
  }
  let found = checkpoint?.id ? [api('actions/runs/' + checkpoint.id) as Run] : runs();
  if (!found.length) {
    assert(!existsSync(dispatch), 'candidate dispatch unconfirmed; check the original workflow before recovery');
    assert.equal(api('git/ref/heads/main').object.sha, auth.commit, 'main moved before candidate dispatch');
    writeRecord(dispatch, { title: title(auth) });
    gh('workflow', 'run', workflow, '--ref', 'main', '-f', 'version=' + auth.version, '-f', 'commit=' + auth.commit);
    for (let i = 0; i < 30 && !found.length; i++) { await sleep(2000); found = runs(); }
  }
  assert(found.length, 'candidate dispatch has not appeared; repeat the same authorization');
  const run = found.sort((a, b) => a.id - b.id)[0]!;
  assert(trusted(run, auth) && (!checkpoint?.id || (run.id === checkpoint.id && run.workflow_id === checkpoint.workflow_id)), 'candidate identity changed');
  writeRecord(dispatch, { title: title(auth), id: run.id, workflow_id: run.workflow_id });
  const deadline = Date.now() + 3 * 60 * 60_000;
  let completed = api('actions/runs/' + run.id) as Run;
  while (completed.status !== 'completed') {
    assert(Date.now() < deadline, 'candidate is still running; resume to observe the same workflow run');
    await sleep(15_000);
    completed = api('actions/runs/' + run.id) as Run;
  }
  assert(completed.id === run.id && trusted(completed, auth) && completed.workflow_id === run.workflow_id && completed.conclusion === 'success', 'candidate gates failed; inspect and re-run failed jobs on this run');
  const dir = join(work, 'candidate');
  if (!existsSync(dir)) {
    const tmp = mkdtempSync(join(work, 'candidate-'));
    try { gh('run', 'download', String(run.id), '-n', 'unified-release', '-D', tmp); renameSync(tmp, dir); }
    finally { rmSync(tmp, { recursive: true, force: true }); }
  }
  const assets = join(dir, 'dist-release');
  const hashes = assetHashes(assets);
  const sums = readFileSync(join(assets, 'SHA256SUMS'), 'utf8').trim().split('\n');
  const listed = new Set<string>();
  for (const line of sums) {
    const match = /^([a-f0-9]{64})  ([A-Za-z0-9._-]+)$/.exec(line);
    assert(match && hashes[match[2]!] === match[1] && !listed.has(match[2]!), 'invalid frozen checksum entry');
    listed.add(match[2]!);
  }
  assert.equal(sums.length, Object.keys(hashes).length - 2, 'checksum inventory differs from staged files');
  assert.equal(hashes.SHA256SUMS, hashes['SHA256SUMS.txt']);
  for (const name of ['tycho.tar.gz', 'desktop-manifest.json', 'install.sh', 'install.ps1']) assert(hashes[name]);
  return { id: run.id, hashes };
}

interface Asset { name: string; digest: string; state: string }
function checkAssets(remote: Asset[], expected: Record<string, string>, partial: boolean) {
  const seen = new Set<string>();
  for (const a of remote) {
    assert(!seen.has(a.name) && a.state === 'uploaded' && a.digest === 'sha256:' + expected[a.name], 'conflicting asset ' + a.name);
    seen.add(a.name);
  }
  if (!partial) assert.equal(seen.size, Object.keys(expected).length, 'incomplete published asset set');
  return seen;
}

async function publish(work: string, auth: Authorization, candidate: Candidate) {
  const assets = join(work, 'candidate', 'dist-release');
  assert.deepEqual(assetHashes(assets), candidate.hashes, 'archived candidate changed');
  const tag = 'v' + auth.version;
  const key = join(work, 'release-owner');
  if (!existsSync(key)) writeFileSync(key, randomUUID(), { flag: 'wx', mode: 0o600, flush: true });
  const marker = '<!-- Tycho ' + auth.commit + ' ' + candidate.id + ' ' + readFileSync(key, 'utf8') + ' -->';
  let remote = findRelease(tag);
  let ref = lookup('git/ref/tags/' + tag);
  if (!remote) {
    assert(!ref, 'unowned tag exists');
    const body = readFileSync(join(work, 'candidate', 'RELEASE_BODY.md'), 'utf8');
    remote = api('releases', '-f', 'tag_name=' + tag, '-f', 'target_commitish=' + auth.commit,
      '-f', 'name=Tycho ' + tag, '-f', 'body=' + body + '\n' + marker, '-F', 'generate_release_notes=true', '-F', 'draft=true');
  }
  assert(remote.body.includes(marker) && remote.target_commitish === auth.commit && !remote.prerelease, 'release belongs to another promotion');
  if (remote.draft) {
    assert(!ref, 'tag appeared before authorized draft publication');
    const seen = checkAssets(remote.assets, candidate.hashes, true);
    for (const name of Object.keys(candidate.hashes)) {
      if (!seen.has(name)) gh('release', 'upload', tag, join(assets, name)); // never clobber
    }
    checkAssets(api('releases/' + remote.id).assets, candidate.hashes, false);
    await gates(auth);
    assert(!lookup('git/ref/tags/' + tag), 'tag appeared during upload');
    const latest = api('releases/latest').tag_name;
    assert(compareVersions(auth.version, latest.slice(1)) > 0, 'a newer version was released during staging');
    api('releases/' + remote.id, '-X', 'PATCH', '-F', 'draft=false', '-f', 'make_latest=true');
  }
  ref = api('git/ref/tags/' + tag);
  const object = ref.object.type === 'tag' ? api('git/tags/' + ref.object.sha).object : ref.object;
  assert.equal(object.type, 'commit');
  assert.equal(object.sha, auth.commit);
  const published = api('releases/tags/' + tag);
  assert(!published.draft && published.id === remote.id, 'release has not been published');
  checkAssets(published.assets, candidate.hashes, false);
}

async function download(work: string, auth: Authorization, candidate: Candidate) {
  const temp = mkdtempSync(join(work, 'official-'));
  try {
    gh('release', 'download', 'v' + auth.version, '-D', temp);
    assert.deepEqual(assetHashes(temp), candidate.hashes, 'official asset SHA-256 mismatch');
    const archive = join(work, 'official.tar.gz');
    renameSync(join(temp, 'tycho.tar.gz'), archive);
    return archive;
  } finally { rmSync(temp, { recursive: true, force: true }); }
}

export const githubPromotion: Omit<PromotionPorts, 'deploy' | 'observe'> = { candidate, publish, download };
