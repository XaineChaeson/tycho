// Transport for the one upstream Server Release workflow. No URL, repo or branch comes from a caller.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { compareVersions } from '../shared/version.ts';
import { assetHashes, git, product, verifyBundle, regular } from './release-bundle.ts';
import { checkTool, combine, inspectSupplement, trustFor, type Run } from './release-supplement.ts';
import { writeRecord } from './release-state.ts';
import type { Authorization, Candidate, Options, PromotionPorts } from './promote-release.ts';

const repo = 'XaineChaeson/tycho';
const workflow = 'server-release.yml';
const env = () => ({ ...process.env, GH_HOST: 'github.com', GH_REPO: 'github.com/' + repo, GH_PROMPT_DISABLED: '1' });
const archive = (id: number) => execFileSync('gh', ['api', '--hostname', 'github.com', 'repos/' + repo + '/actions/artifacts/' + id + '/zip'],
  { env: env(), maxBuffer: 512 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
const gh = (...args: string[]) => execFileSync('gh', args, {
  encoding: 'utf8', env: env(),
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
const title = (auth: Authorization) => 'Candidate v' + auth.version + ' ' + auth.commit;

function trusted(run: Run, auth: Authorization) {
  return run.path === '.github/workflows/' + workflow && run.repository.full_name === repo &&
    Number.isSafeInteger(run.workflow_id) && run.workflow_id > 0 && run.head_repository.full_name === repo && run.event === 'workflow_dispatch' && run.head_branch === 'main' &&
    run.head_sha === auth.commit && run.display_title === title(auth);
}

async function gates(auth: Authorization, wait = true) {
  for (const name of ['ci.yml', 'docs-pages.yml']) {
    const until = Date.now() + 90 * 60_000;
    for (;;) {
      const [run] = api('actions/workflows/' + name + '/runs?branch=main&event=push&head_sha=' + auth.commit + '&per_page=1').workflow_runs as Run[];
      if (run?.status === 'completed') {
        assert(run.conclusion === 'success' && run.head_sha === auth.commit && run.head_repository.full_name === repo &&
          run.repository.full_name === repo && run.event === 'push' && run.head_branch === 'main' &&
          run.path === '.github/workflows/' + name, name + ' did not pass for this commit');
        break;
      }
      assert(wait && Date.now() < until, 'waiting for main ' + name + ' timed out');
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

function available(auth: Authorization) {
  const tag = 'v' + auth.version;
  assert(!findRelease(tag) && !lookup('git/ref/tags/' + tag), 'release or tag already exists without a local checkpoint');
  advancing(auth);
}
function advancing(auth: Authorization) {
  const current = api('releases/latest').tag_name;
  assert(/^v\d+\.\d+\.\d+$/.test(current) && compareVersions(auth.version, current.slice(1)) > 0, 'candidate must advance latest');
}

function runs(auth: Authorization, checkVersion = false) {
  const found: Run[] = [];
  for (let page = 1; ; page++) {
    const result = api('actions/workflows/' + workflow + '/runs?event=workflow_dispatch&branch=main' +
      (checkVersion ? '' : '&head_sha=' + auth.commit) + '&per_page=100&page=' + page);
    const list = result.workflow_runs as Run[];
    if (checkVersion) for (const run of list) {
      if (run.display_title.startsWith('Candidate v' + auth.version + ' ')) assert.equal(run.status, 'completed', 'candidate in flight');
    }
    found.push(...list.filter(r => trusted(r, auth)));
    if (list.length < 100) return found;
  }
}

function dispatchRecord(work: string, auth: Authorization) {
  const file = join(work, 'dispatch.json');
  if (!existsSync(file)) return;
  const checkpoint = JSON.parse(readFileSync(regular(file), 'utf8'));
  assert.equal(checkpoint.title, title(auth), 'candidate dispatch identity changed');
  if (checkpoint.id !== undefined) assert(Number.isSafeInteger(checkpoint.id) && checkpoint.id > 0);
  return checkpoint;
}

async function source(auth: Authorization, options: Options, run: Run) {
  assert(trusted(run, auth) && run.status === 'completed' && Number.isSafeInteger(run.run_attempt) && run.run_attempt > 0,
    'untrusted or pending release run');
  const p = product(auth);
  const pin = options.supplement && trustFor(options.supplement);
  const toolCommit = pin?.toolCommit ?? git('rev-parse', 'HEAD').trim();
  if (pin || toolCommit !== auth.commit) {
    checkTool(auth, toolCommit, api('git/ref/heads/main').object.sha);
    if (toolCommit !== auth.commit) await gates({ ...auth, commit: toolCommit }, false);
  }
  const identity = { toolCommit, commit: auth.commit, version: auth.version, workflow: run.workflow_id, attempt: run.run_attempt,
    repository: repo, desktopTree: p.tree, shellVersion: p.version };
  if (!pin || !options.supplement) {
    assert.equal(run.conclusion, 'success', 'candidate gates failed; inspect and re-run failed jobs on this run');
    return { p, source: { kind: 'cloud' as const, ...identity } };
  }
  const input = options.supplement;
  assert(run.id === pin.run && run.run_attempt === pin.runAttempt, 'wrong original attempt');
  const matching = runs(auth, true);
  assert(matching.length === 1 && matching[0].id === run.id && matching[0].workflow_id === run.workflow_id &&
    matching[0].run_attempt === run.run_attempt && matching[0].conclusion === run.conclusion, 'ambiguous original run');
  const evidence = inspectSupplement(api, input, run, p);
  return { p, source: { kind: 'supplement' as const, ...identity, evidence } };
}

function unchanged(run: Run, auth: Authorization) {
  const current = api('actions/runs/' + run.id) as Run;
  assert(current.id === run.id && current.workflow_id === run.workflow_id && trusted(current, auth) &&
    current.run_attempt === run.run_attempt && current.status === 'completed' && current.conclusion === run.conclusion,
    'run changed during staging');
}

async function candidate(work: string, auth: Authorization, options: Options = {}, checkpointDir = work): Promise<Candidate> {
  available(auth);
  const readOnly = !!(options.supplement || options.verifyOnly || options.stageOnly);
  await gates(auth, !readOnly);
  const dispatch = join(work, 'dispatch.json');
  const checkpoint = dispatchRecord(checkpointDir, auth);
  const id = options.supplement ? trustFor(options.supplement).run : checkpoint?.id;
  let found = id ? [api('actions/runs/' + id) as Run] : runs(auth);
  if (!found.length) {
    assert(!readOnly, 'no existing candidate, refusing to dispatch');
    assert(!existsSync(dispatch), 'candidate dispatch unconfirmed; check the original workflow before recovery');
    assert.equal(api('git/ref/heads/main').object.sha, auth.commit, 'main moved before candidate dispatch');
    assert.equal(git('rev-parse', 'HEAD').trim(), auth.commit, 'dispatch requires the product checkout');
    writeRecord(dispatch, { title: title(auth) });
    gh('workflow', 'run', workflow, '--ref', 'main', '-f', 'version=' + auth.version, '-f', 'commit=' + auth.commit);
    for (let i = 0; i < 30 && !found.length; i++) { await sleep(2000); found = runs(auth); }
  }
  assert(found.length, 'candidate dispatch has not appeared; repeat the same authorization');
  const run = found.sort((a, b) => a.id - b.id)[0]!;
  assert(trusted(run, auth) && Number.isSafeInteger(run.id) && run.id > 0 && (!id || run.id === id) &&
    (!checkpoint?.id || (run.id === checkpoint.id && run.workflow_id === checkpoint.workflow_id)), 'candidate identity changed');
  if (!readOnly) writeRecord(dispatch, { title: title(auth), id: run.id, workflow_id: run.workflow_id });
  const deadline = Date.now() + 3 * 60 * 60_000;
  let completed = api('actions/runs/' + run.id) as Run;
  while (completed.status !== 'completed') {
    assert(!readOnly && Date.now() < deadline, 'candidate is still running; resume to observe the same workflow run');
    await sleep(15_000);
    completed = api('actions/runs/' + run.id) as Run;
  }
  assert(completed.id === run.id && completed.workflow_id === run.workflow_id, 'candidate identity changed');
  const { p, source: origin } = await source(auth, options, completed);
  const dir = join(work, 'candidate');
  const tmp = mkdtempSync(join(work, 'candidate-'));
  try {
    if (origin.kind === 'supplement') combine(tmp, options.supplement!, p, origin.evidence, archive);
    else gh('run', 'download', String(run.id), '-n', 'unified-release', '-D', tmp);
    const bundle = verifyBundle(tmp, p, !!options.supplement);
    unchanged(completed, auth);
    const priorDir = join(checkpointDir, 'candidate');
    if (existsSync(priorDir)) assert.deepEqual(verifyBundle(priorDir, p, !!options.supplement), bundle, 'candidate already differs');
    if (!existsSync(dir)) renameSync(tmp, dir);
    if (!options.verifyOnly) writeRecord(dispatch, { title: title(auth), id: run.id, workflow_id: run.workflow_id });
    return { id: run.id, source: origin, ...bundle };
  } finally { rmSync(tmp, { recursive: true, force: true }); }
}

async function recheck(work: string, auth: Authorization, frozen: Candidate, options: Options) {
  if (options.stageOnly) available(auth);
  await gates(auth, false);
  const checkpoint = dispatchRecord(work, auth);
  assert(checkpoint && checkpoint.id === frozen.id, 'missing original dispatch');
  const run = api('actions/runs/' + frozen.id) as Run;
  assert(run.id === frozen.id && run.workflow_id === checkpoint.workflow_id, 'wrong original workflow');
  const { p, source: origin } = await source(auth, options, run);
  const bundle = verifyBundle(join(work, 'candidate'), p, !!options.supplement);
  assert.deepEqual(bundle.hashes, frozen.hashes, 'archived candidate changed');
  if (frozen.source) {
    assert.deepEqual(origin, frozen.source, 'frozen source changed');
    assert.equal(bundle.bodySha256, frozen.bodySha256, 'release body changed');
  } else assert(!options.supplement, 'cannot replace legacy candidate');
  unchanged(run, auth);
}

interface Asset { name: string; digest: string; state: string }
function checkAssets(remote: Asset[], expected: Record<string, string>, partial: boolean) {
  const seen = new Set<string>();
  for (const a of remote) {
    assert(Object.hasOwn(expected, a.name) && !seen.has(a.name) && a.state === 'uploaded' && a.digest === 'sha256:' + expected[a.name], 'conflicting asset ' + a.name);
    seen.add(a.name);
  }
  if (!partial) assert.equal(seen.size, Object.keys(expected).length, 'incomplete published asset set');
  return seen;
}

async function publish(work: string, auth: Authorization, candidate: Candidate, options: Options) {
  const assets = join(work, 'candidate', 'dist-release');
  await recheck(work, auth, candidate, options);
  const tag = 'v' + auth.version;
  const key = join(work, 'release-owner');
  if (!existsSync(key)) writeFileSync(key, randomUUID(), { flag: 'wx', mode: 0o600, flush: true });
  const marker = '<!-- Tycho ' + auth.commit + ' ' + candidate.id + ' ' + readFileSync(key, 'utf8') + ' -->';
  let remote = findRelease(tag);
  let ref = lookup('git/ref/tags/' + tag);
  if (!remote || remote.draft) advancing(auth);
  const body = readFileSync(regular(join(work, 'candidate', 'RELEASE_BODY.md')), 'utf8');
  if (!remote) {
    assert(!ref, 'unowned tag exists');
    remote = api('releases', '-f', 'tag_name=' + tag, '-f', 'target_commitish=' + auth.commit,
      '-f', 'name=Tycho ' + tag, '-f', 'body=' + body + '\n' + marker, '-F', 'generate_release_notes=true', '-F', 'draft=true');
  }
  function owned(item: typeof remote) {
    assert(item.body.replaceAll('\r\n', '\n').includes(body + '\n' + marker) && item.target_commitish === auth.commit &&
      !item.prerelease && item.id === remote.id && item.tag_name === tag, 'release belongs to another promotion');
  }
  owned(remote);
  if (remote.draft) {
    assert(!ref, 'tag appeared before authorized draft publication');
    const seen = checkAssets(remote.assets, candidate.hashes, true);
    for (const name of Object.keys(candidate.hashes)) {
      if (!seen.has(name)) gh('release', 'upload', tag, join(assets, name)); // never clobber
    }
    await recheck(work, auth, candidate, options);
    const draft = api('releases/' + remote.id);
    owned(draft);
    assert(draft.draft);
    checkAssets(draft.assets, candidate.hashes, false);
    assert(!lookup('git/ref/tags/' + tag), 'tag appeared during upload');
    advancing(auth);
    api('releases/' + remote.id, '-X', 'PATCH', '-F', 'draft=false', '-f', 'make_latest=true');
  }
  ref = api('git/ref/tags/' + tag);
  const object = ref.object.type === 'tag' ? api('git/tags/' + ref.object.sha).object : ref.object;
  assert.equal(object.type, 'commit');
  assert.equal(object.sha, auth.commit);
  const published = api('releases/tags/' + tag);
  owned(published);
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

export const githubPromotion: Omit<PromotionPorts, 'deploy' | 'observe'> = { candidate, recheck, publish, download };
