// Only the watch can attest which runtime, snapshot and lease it actually opened.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { readManifest } from '../cli/manifest.ts';
import { isVersion, layoutOf, nodeIsEnough, prefixOf, readCurrent, releaseVersion, requiredNode } from '../cli/paths.ts';
import { readRecord, slotOf } from '../cli/record.ts';
import { holderAlive, machineId, type Holder } from '../service/lock.ts';
import type { OutputPool } from '../shared/node-output.ts';
import { NODE_PROTOCOL } from '../shared/node-protocol.ts';
import { outputMetadata } from './capture.ts';
import type { HostProcesses } from './hostprocess.ts';
import { readWatchEvidence, readWorkerEvidence, boxOf, stopRequested, type RunBox } from './runbox.ts';
import { surveyLocalRuns } from './run-survey.ts';
import { readRunWorkspaceRef } from './source.ts';
import { inspectWorkspace } from './thread-worktree.ts';

const hash = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex');
const pinDir = (prefix: string) => join(prefix, 'watch-pins');
const pinFile = (prefix: string, source: string) => join(pinDir(prefix), source);
const root = join(import.meta.dirname, '..');

function snapshot(box: RunBox) {
  return ['brief.md', 'output.json', 'source.json', 'workspace.json'].map(name => {
    const file = join(box.runDir, 'snapshot', name);
    return name.endsWith('json') && !existsSync(file) ? null : hash(file);
  });
}

interface Pin {
  version: string;
  watch: Holder;
  worker: Holder;
  run: string;
  node: string;
  engine: string;
  manifest: string;
  snapshot: (string | null)[];
  workspace?: string;
}

export function recordWatchRuntime(box: RunBox, source?: string, workspace?: string): void {
  const prefix = prefixOf(root), machine = machineId();
  if (!prefix || !machine || process.platform !== 'darwin' || !source || !/^[a-f0-9]{64}$/.test(source)) return;
  try {
    const version = releaseVersion(root), watch = readWatchEvidence(box), worker = readWorkerEvidence(box);
    if (!version || watch.pid !== process.pid || !watch.at || !worker.pid || !worker.at) return;
    const pin: Pin = {
      version, run: box.relative, node: process.execPath, engine: process.version, workspace,
      manifest: hash(join(root, 'release.json')), snapshot: snapshot(box),
      watch: { pid: watch.pid, start: watch.at, machine }, worker: { pid: worker.pid, start: worker.at, machine },
    };
    mkdirSync(pinDir(prefix), { recursive: true, mode: 0o700 });
    const file = pinFile(prefix, source), tmp = file + '.' + process.pid + '.tmp';
    writeFileSync(tmp, JSON.stringify(pin), { mode: 0o600, flush: true });
    renameSync(tmp, file);
  } catch {
    // A watch without durable evidence keeps the original drain requirement.
  }
}

// Reap only under install.lock. Foreign or unverifiable processes keep their versions.
export function pinnedVersions(prefix: string, reap = false): Set<string> {
  const keep = new Set<string>();
  if (!existsSync(pinDir(prefix))) return keep;
  for (const name of readdirSync(pinDir(prefix))) {
    if (name.endsWith('.tmp')) continue;
    const file = pinFile(prefix, name);
    const { version, watch, worker, node } = JSON.parse(readFileSync(file, 'utf8')) as Pin;
    if (!isVersion(version) || ![watch, worker].every(h => h && Number.isSafeInteger(h.pid) && h.pid > 0 && typeof h.start === 'string' && h.start)) {
      throw new Error('旧版运行记录不完整，请核实后再清理');
    }
    if (!watch.machine || !worker.machine || holderAlive(watch) || holderAlive(worker)) {
      keep.add(version);
      const engineVersion = node && relative(layoutOf(prefix).versions, node).split(sep)[0];
      if (engineVersion && isVersion(engineVersion)) keep.add(engineVersion);
    } else if (reap) rmSync(file);
  }
  return keep;
}

// A release number does not establish wire or spool compatibility. Compare the actual
// client, reader and adapter bytes in both installations. Either package can opt out.
export function compatibleWatchRuntime(before: string, after: string): boolean {
  try {
    if (NODE_PROTOCOL !== 7 || !nodeIsEnough(process.version, requiredNode(after))) return false;
    const signature = (dir: string) => {
      const files = readManifest(dir);
      if (!files) throw new Error();
      const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
      if (pkg.tycho?.node_watch_handoff !== 1 || files['package.json'] !== hash(join(dir, 'package.json'))) throw new Error();
      const names = Object.keys(files).filter(name => /^(node|adapters|runner|cli|shared)\//.test(name)).sort();
      for (const required of ['cli/main.ts', 'node/watch.ts', 'node/client.ts', 'node/capture.ts', 'shared/node-protocol.ts']) {
        if (!names.includes(required)) throw new Error();
      }
      return names.map(name => {
        if (name.includes('..') || name.includes('\\') || files[name] !== hash(join(dir, name))) throw new Error();
        return name + '=' + files[name];
      }).join('\n');
    };
    return signature(before) === signature(after);
  } catch { return false; }
}

export async function canCarryWorkers(dataDir: string, procs: HostProcesses, pool: OutputPool, target: string, count: number): Promise<boolean> {
  const prefix = prefixOf(root), machine = machineId();
  if (process.platform !== 'darwin' || !prefix || !machine || !procs.beforeBoot || !isVersion(target)) return false;
  try {
    const record = readRecord(prefix);
    if (!record || slotOf(record, 'node') || existsSync(layoutOf(prefix).lock)) return false;
    const next = join(prefix, 'versions', target);
    if (readCurrent(prefix) !== target || releaseVersion(next) !== target) return false;
    const survey = await surveyLocalRuns(dataDir, procs);
    if (!count || survey.workers !== count || survey.unknown || survey.unowned) return false;
    const verified = new Set<string>();
    for (const run of survey.runs.filter(r => r.alive)) {
      const box = boxOf(dataDir, 'tasks/' + run.task_id + '/runs/' + run.run_id);
      const spec = outputMetadata(dataDir, box.relative)?.capture;
      if (!spec || stopRequested(box) || existsSync(join(box.runDir, 'handover.json'))) return false;
      const pin = JSON.parse(readFileSync(pinFile(prefix, spec.source), 'utf8')) as Pin;
      if (!isVersion(pin.version) || pin.run !== box.relative || pin.node !== process.execPath || pin.engine !== process.version ||
          !existsSync(pin.node) || JSON.stringify(pin.snapshot) !== JSON.stringify(snapshot(box))) return false;
      const old = join(prefix, 'versions', pin.version);
      if (releaseVersion(old) !== pin.version || hash(join(old, 'release.json')) !== pin.manifest) return false;
      if (!verified.has(old) && !compatibleWatchRuntime(old, next)) return false;
      verified.add(old);
      const reservation = await pool.lease(spec.source, box.relative);
      if (!reservation || reservation.raw_bytes !== spec.raw_bytes || reservation.result_bytes !== spec.result_bytes) return false;
      if (pin.workspace || existsSync(join(box.runDir, 'snapshot/workspace.json'))) {
        const ref = readRunWorkspaceRef(box);
        if (!ref || !pin.workspace) return false;
        const held = await inspectWorkspace({ repoRoot: ref.repo_root, key: ref.key, worktreesRoot: ref.worktrees_root });
        const lease = held.lease;
        if (!held.worktreeOfRepo || held.dir !== ref.dir || held.actualBranch !== ref.branch || !lease || lease.stale ||
            lease.leaseId !== pin.workspace || lease.generation !== ref.generation || lease.pid !== pin.watch.pid ||
            lease.owner !== box.taskId + '/' + box.runId) return false;
      }
      for (const [holder, evidence] of [[pin.watch, readWatchEvidence(box)], [pin.worker, readWorkerEvidence(box)]] as const) {
        if (holder.machine !== machine || !evidence.pid || holder.pid !== evidence.pid || !evidence.at || holder.start !== evidence.at ||
            procs.beforeBoot(evidence.at) || !procs.alive(evidence.pid) || await procs.startOf(evidence.pid) !== evidence.at) return false;
      }
    }
    return verified.size > 0 && readCurrent(prefix) === target && !existsSync(layoutOf(prefix).lock);
  } catch { return false; }
}
