// Owner-run from a trusted checkout on the deployment machine. The CI runner never connects to it.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import { isEntry } from '../service/entry.ts';
import { compareVersions } from '../shared/version.ts';
import { githubPromotion, hashFile } from './release-github.ts';
import { deployHost, observeHost } from './release-deploy.ts';

export interface Authorization { version: string; commit: string; scope: string; target: string; migrate: boolean }
export interface Candidate { id: number; hashes: Record<string, string> }
export interface PromotionPorts {
  candidate(work: string, auth: Authorization): Promise<Candidate>;
  publish(work: string, auth: Authorization, candidate: Candidate): Promise<void>;
  download(work: string, auth: Authorization, candidate: Candidate): Promise<string>;
  observe(auth: Authorization): Promise<object>;
  deploy(work: string, auth: Authorization, archive: string, digest: string): Promise<object>;
}

export function writeRecord(path: string, value: unknown): void {
  const temp = path + '.' + process.pid + '.tmp';
  writeFileSync(temp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600, flush: true });
  renameSync(temp, path);
}

export async function exclusive<T>(dir: string, action: () => Promise<T>): Promise<T> {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // The OS releases SQLite's writer lock even on SIGKILL. Journal files are committed separately.
  const db = new DatabaseSync(join(dir, 'operation.lock.db'));
  try { db.exec('BEGIN IMMEDIATE'); return await action(); }
  finally { db.close(); }
}

export async function promote(state: string, auth: Authorization, ports: PromotionPorts) {
  assert(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(auth.version) && compareVersions(auth.version, '1.5.0') > 0, 'expected a stable version after 1.5.0');
  assert(/^[0-9a-f]{40}$/.test(auth.commit), 'full main SHA required');
  assert(auth.scope === 'publish' ? auth.target === 'github' && !auth.migrate :
    auth.scope === 'publish-deploy' && isAbsolute(auth.target) && realpathSync(auth.target) === auth.target, 'invalid scope or target');
  return exclusive(state, async () => {
    const work = join(state, auth.version);
    mkdirSync(work, { recursive: true, mode: 0o700 });
    const journal = join(work, 'release.json');
    const held: { commit: string; candidate?: Candidate; stages: { stage: string; ms: number; ok: boolean }[] } =
      existsSync(journal) ? JSON.parse(readFileSync(journal, 'utf8')) : { commit: auth.commit, stages: [] };
    assert.equal(held.commit, auth.commit, 'version already bound to another commit');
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
    held.candidate ??= await stage('candidate', () => ports.candidate(work, auth));
    writeRecord(journal, held);
    const frozen = held.candidate;
    // The remote release (including every asset) is reconciled on every invocation.
    await stage('publish', () => ports.publish(work, auth, frozen));
    const archive = await stage('download', () => ports.download(work, auth, frozen));
    const digest = frozen.hashes['tycho.tar.gz'];
    assert.equal(hashFile(archive), digest, 'official download SHA-256 mismatch');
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
    const observed = host ? await ports.observe(auth) : undefined;
    const result = { ...auth, observed, candidate: frozen.id, sha256: digest, host, stages: held.stages };
    writeRecord(join(work, 'last-result.json'), result);
    return result;
  });
}

if (isEntry(import.meta.filename)) {
  const { values } = parseArgs({ options: { version: { type: 'string' }, commit: { type: 'string' },
    scope: { type: 'string' }, target: { type: 'string' }, 'allow-ledger-migration': { type: 'boolean' } } });
  const auth = { version: values.version ?? '', commit: values.commit ?? '', scope: values.scope ?? '',
    target: values.target ?? '', migrate: values['allow-ledger-migration'] === true };
  const result = await promote(join(homedir(), '.tycho-release'), auth, { ...githubPromotion, deploy: deployHost, observe: observeHost });
  console.log(JSON.stringify(result, null, 2));
}
