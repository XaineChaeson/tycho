// Owner-run from a trusted checkout on the deployment machine. The CI runner never connects to it.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { isEntry } from '../service/entry.ts';
import { compareVersions } from '../shared/version.ts';
import { exclusive, hashFile, writeRecord } from './release-state.ts';
import type { Supplement } from './release-supplement.ts';
import { sha } from './release-bundle.ts';
import { githubPromotion } from './release-github.ts';
import { deployHost, observeHost } from './release-deploy.ts';

export interface Authorization { version: string; commit: string; scope: string; target: string; migrate: boolean }
export interface Candidate {
  id: number; hashes: Record<string, string>; bodySha256?: string;
  source?: { kind: 'cloud' | 'supplement'; commit: string; version: string; workflow: number; attempt: number;
    repository: string; toolCommit: string; desktopTree: string; shellVersion: string; evidence?: object };
}
export interface Options { verifyOnly?: boolean; stageOnly?: boolean; supplement?: Supplement; frozenSha256?: string }
export const fingerprint = (candidate: Candidate) => sha(JSON.stringify(candidate));
export interface PromotionPorts {
  candidate(work: string, auth: Authorization, options?: Options, checkpointDir?: string): Promise<Candidate>;
  recheck?(work: string, auth: Authorization, candidate: Candidate, options: Options): Promise<void>;
  publish(work: string, auth: Authorization, candidate: Candidate, options: Options): Promise<void>;
  download(work: string, auth: Authorization, candidate: Candidate): Promise<string>;
  observe(auth: Authorization): Promise<object>;
  deploy(work: string, auth: Authorization, archive: string, digest: string): Promise<object>;
}

function validProof(id: unknown, digest: unknown) {
  return typeof id === 'number' && Number.isSafeInteger(id) && id > 0 &&
    typeof digest === 'string' && /^[0-9a-f]{64}$/.test(digest);
}

export async function promote(state: string, auth: Authorization, ports: PromotionPorts, options: Options = {}) {
  assert(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(auth.version) && compareVersions(auth.version, '1.5.0') > 0, 'expected a stable version after 1.5.0');
  assert(/^[0-9a-f]{40}$/.test(auth.commit), 'full main SHA required');
  assert(auth.scope === 'publish' ? auth.target === 'github' && !auth.migrate :
    auth.scope === 'publish-deploy' && isAbsolute(auth.target) && realpathSync(auth.target) === auth.target, 'invalid scope or target');
  assert(!(options.verifyOnly && options.stageOnly), 'choose verify or stage');
  const preview = options.verifyOnly || options.stageOnly;
  if (options.supplement && !preview) assert(options.frozenSha256, 'publish requires the staged fingerprint');
  const execute = async () => {
    const work = join(state, auth.version);
    if (!options.verifyOnly) mkdirSync(work, { recursive: true, mode: 0o700 });
    const journal = join(work, 'release.json');
    const last = join(work, 'last-result.json');
    const resume = existsSync(journal);
    const completed = existsSync(last);
    assert(resume || !completed, 'missing journal for completed result');
    const held: { commit: string; auth?: Authorization; candidate?: Candidate; frozenSha256?: string; stages: { stage: string; ms: number; ok: boolean }[] } =
      resume ? JSON.parse(readFileSync(journal, 'utf8')) : { commit: auth.commit, auth, stages: [] };
    assert.equal(held.commit, auth.commit, 'version already bound to another commit');
    assert(Array.isArray(held.stages), 'missing stage history');
    const candidate = held.candidate;
    if (candidate?.source || held.frozenSha256 !== undefined) {
      assert(candidate?.source && fingerprint(candidate) === held.frozenSha256, 'frozen inventory changed');
      assert.equal(candidate.source.kind, options.supplement ? 'supplement' : 'cloud', 'source changed');
    }
    if (options.frozenSha256 !== undefined) assert(candidate && held.frozenSha256 === options.frozenSha256, 'staged fingerprint differs');
    const frozenDigest = candidate?.hashes?.['tycho.tar.gz'];
    // Old journals only bound the commit. Require a completed result to recover their scope.
    const bind = held.auth === undefined || (held.auth?.scope === 'publish' && auth.scope === 'publish-deploy');
    if (bind || completed) {
      assert(completed, 'no completed authorization with a bound target; reconcile the original operation');
      const prior = JSON.parse(readFileSync(last, 'utf8'));
      assert(candidate && validProof(candidate.id, frozenDigest) && validProof(prior?.candidate, prior?.sha256) &&
        prior.commit === auth.commit && prior.version === auth.version &&
        prior.candidate === candidate.id && prior.sha256 === frozenDigest && prior.frozenSha256 === held.frozenSha256,
        'last result differs from frozen candidate');
      if (held.frozenSha256) assert.deepEqual(prior.inventory, candidate, 'completed inventory changed');
      if (held.auth?.scope === 'publish') {
        assert.deepEqual(held.auth, { ...auth, scope: 'publish', target: 'github', migrate: false },
          'invalid publication authorization');
        assert.equal(prior.scope, 'publish', 'conflicting publication result');
      }
      if (prior.scope === 'publish' && prior.target === 'github' && prior.migrate === false) {
        if (bind) {
          assert(!held.stages.some(s => s.stage === 'deploy'), 'legacy deployment requires reconciliation');
          held.auth = auth;
        }
      } else {
        const previous = { commit: prior.commit, version: prior.version, scope: prior.scope, target: prior.target, migrate: prior.migrate };
        assert.deepEqual(previous, auth, 'result bound to another authorization');
        if (bind) held.auth = previous;
      }
    } else if (candidate !== undefined) {
      assert(candidate && validProof(candidate.id, frozenDigest), 'invalid frozen candidate');
    }
    assert.deepEqual(held.auth, auth, 'version already bound to another authorization');
    const summary = (item: Candidate) => ({ ...auth, host: undefined, observed: undefined, mode: options.verifyOnly ? 'verify' : 'stage',
      candidate: item.id, sha256: item.hashes['tycho.tar.gz'], frozenSha256: fingerprint(item), inventory: item, stages: held.stages });
    if (options.verifyOnly) {
      const temp = realpathSync(mkdtempSync(join(tmpdir(), 'tycho-verify-')));
      try {
        const fresh = await ports.candidate(temp, auth, { ...options, verifyOnly: true }, work);
        if (candidate) assert.deepEqual(fresh, candidate, 'differs from staged candidate');
        return summary(fresh);
      } finally { rmSync(temp, { recursive: true, force: true }); }
    }
    writeRecord(journal, held);
    async function stage<T>(name: string, fn: () => Promise<T>) {
      const start = performance.now();
      let ok = false;
      try {
        const result = await fn();
        ok = true;
        return result;
      } finally { held.stages.push({ stage: name, ok, ms: Math.round(performance.now() - start) }); writeRecord(journal, held); }
    }
    if (!candidate) {
      await stage('candidate', async () => {
        const item = await ports.candidate(work, auth, options);
        if (item.source) held.frozenSha256 = fingerprint(item);
        held.candidate = item;
      });
    }
    writeRecord(journal, held);
    const frozen = held.candidate!;
    if (options.stageOnly) {
      if (candidate) {
        assert(ports.recheck, 'staging requires source reconciliation');
        await ports.recheck(work, auth, frozen, options);
      }
      return summary(frozen);
    }
    // The remote release (including every asset) is reconciled on every invocation.
    await stage('publish', () => ports.publish(work, auth, frozen, options));
    const digest = frozen.hashes['tycho.tar.gz'];
    const archive = await stage('download', async () => {
      const file = await ports.download(work, auth, frozen);
      assert.equal(hashFile(file), digest, 'official download SHA-256 mismatch');
      return file;
    });
    let host: object | undefined;
    if (auth.scope === 'publish-deploy') {
      const dir = join(auth.target, 'host-updates', 'promotion');
      host = await exclusive(dir, async () => {
        const receipt = join(dir, auth.version + '.json');
        if (existsSync(receipt)) {
          const saved = JSON.parse(readFileSync(receipt, 'utf8'));
          assert.deepEqual(saved.auth, auth);
          assert.equal(saved.digest, digest);
          return saved.host;
        }
        const result = await stage('deploy', () => ports.deploy(dir, auth, archive, digest));
        writeRecord(receipt, { auth, digest, host: result });
        return result;
      });
    }
    const observed = host ? await stage('observe', () => ports.observe(auth)) : undefined;
    const result = { ...auth, observed, inventory: frozen, frozenSha256: held.frozenSha256, candidate: frozen.id, sha256: digest, host, stages: held.stages };
    writeRecord(last, result);
    return result;
  };
  return options.verifyOnly ? execute() : exclusive(state, execute);
}

if (isEntry(import.meta.filename)) {
  const { values } = parseArgs({ options: { version: { type: 'string' }, commit: { type: 'string' },
    'verify-only': { type: 'boolean' }, 'stage-only': { type: 'boolean' }, supplement: { type: 'string' },
    trust: { type: 'string' }, 'trust-sha256': { type: 'string' }, 'frozen-sha256': { type: 'string' },
    scope: { type: 'string' }, target: { type: 'string' }, 'allow-ledger-migration': { type: 'boolean' } } });
  const auth = { version: values.version ?? '', commit: values.commit ?? '', scope: values.scope ?? '',
    target: values.target ?? '', migrate: values['allow-ledger-migration'] === true };
  const options: Options = { verifyOnly: values['verify-only'], stageOnly: values['stage-only'], frozenSha256: values['frozen-sha256'] };
  if ([values.supplement, values.trust, values['trust-sha256']].some(v => v !== undefined)) {
    assert(values.supplement && values.trust && values['trust-sha256'], 'provide supplement, trust and trust-sha256 together');
    options.supplement = { dir: resolve(values.supplement), trust: resolve(values.trust), sha256: values['trust-sha256'] };
  }
  const result = await promote(join(homedir(), '.tycho-release'), auth,
    { ...githubPromotion, deploy: deployHost, observe: observeHost }, options);
  console.log(JSON.stringify(result, null, 2));
}
