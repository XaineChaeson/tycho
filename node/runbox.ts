// One round's files on the machine that runs it (docs/design/nodes.md §4.2, §7). Two roots,
// because a shared data directory (a cluster instance's home) is shared on purpose in one
// part and not in the other:
//
//   <数据目录>/tasks/<task>/runs/<run>/         the round's own material, shared on purpose
//     started/          the gate: whoever makes this directory owns the start, once
//     exit              the Worker's exit code
//     stdout.ndjson, stderr.log, snapshot/, artifacts/
//   <数据目录>/nodes/<机器>/runs/<task>/<run>/   what only this machine can say
//     pid, at           the watch process: its pid, and when the system says it began
//     worker-pid, worker-at   the Worker itself, so a stop still has it after the watch died
//     left              what the watch found still running when it finished
//     stop              the owner revoked this start
//
// A pid and a moment mean nothing in another machine's process namespace (§7): they never
// sit beside the round's shared material, and a machine never reads another's. The gate and
// the round markers stay shared, which is what keeps them from being started twice.
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { opendir, rm } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import type { NodeState, NotStartedPhase } from '../shared/node-protocol.ts';
import { machineId } from '../service/lock.ts';
import { artifactSubpathIsUsable } from '../service/releases.ts';
import { subtree, type HostProcesses } from './hostprocess.ts';
import { listTaskWorkspaceRecordFiles, parseTaskWorkspaceRecord, TASK_WORKSPACES_DIR, type TaskWorkspaceRecord } from './source.ts';
import { InventoryFault } from './output-inventory.ts';
import { isDesktopMetadata } from './desktop-metadata.ts';
import { taskCachePaths, verifyTaskHomeOutputs } from './task-home-retention.ts';
import { readSourceHead } from './source-head.ts';
import { linkedAdmin, threadWorkspaceKey } from './workspace-continuation.ts';
import { acquireWorkspace, inspectWorkspace, pruneStaleLeases, releaseWorkspace } from './thread-worktree.ts';

export type LeftBehind = 'none' | 'some' | 'unverified';

export interface RunBox {
  dataDir: string;
  // What the host called this round, stripped of the protocol's prefix: "tasks/<task>/runs/<run>".
  relative: string;
  // The round's own material: shared wherever the data directory is.
  runDir: string;
  // This machine's evidence about the round's processes. Never shared, never read by another.
  procDir: string;
  taskDir: string;
  taskId: string;
  runId: string;
}

// What this machine calls itself in the data directory's own tree. The same answer the
// service's lock uses (service/lock.ts): pids and evidence written here are this machine's
// and no other's, and a machine that cannot name itself gets one name to share.
export function machineScope(dataDir: string): string {
  const name = (machineId() ?? 'unnamed').replace(/[^\w.@-]/g, '_');
  return join(dataDir, 'nodes', name);
}

export function runOutputPath(relative: string): string {
  const path = relative.replace(/^\.tycho\//, '');
  const artifact = /^tasks\/[^/]+\/runs\/[^/]+\/artifacts\/(.*)$/su.exec(path)?.[1];
  if (/[\\\0\r\n]/.test(path) || /^[A-Za-z]:/.test(path) || path.split('/').some(part => part === '' || part === '.' || part === '..')
      || (artifact !== undefined && !artifactSubpathIsUsable(artifact))) {
    throw new Error(`路径不能用：${JSON.stringify(relative)}`);
  }
  return path;
}

export function boxOf(dataDir: string, relative: string, machine: string = machineScope(dataDir)): RunBox {
  const clean = relative.replace(/^\.tycho\//, '').replace(/\\/g, '/');
  if (clean.includes('..') || !/^tasks\/[^/]+\/runs\/[^/]+$/.test(clean)) {
    throw new Error(`这一轮的路径不对：${relative}`);
  }
  const parts = clean.split('/');
  const runDir = join(dataDir, ...parts);
  return {
    dataDir,
    relative: clean,
    runDir,
    procDir: join(machine, 'runs', ...parts.slice(1)),
    taskDir: dirname(dirname(runDir)),
    taskId: parts[1]!,
    runId: basename(runDir),
  };
}

// The environment marker every process of a round carries, and that the watch's own
// command line spells out for the Windows scan (node/hostprocess.ts).
export const markerOf = (runId: string): string => `TYCHO_RUN=${runId}`;

// A record that is there and cannot be read, or reads as nothing its writer ever writes.
// Only a file that is not there means "not recorded"; anything else is something this
// machine cannot say, and saying "nothing" for it would settle a finished round as lost.
export class Unreadable extends Error {}

const readText = (path: string): string | null => {
  try {
    return readFileSync(path, 'utf8').trim();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new Unreadable(`读不出 ${basename(path)}：${(error as Error).message}`);
  }
};

const garbled = (path: string, text: string): Unreadable =>
  new Unreadable(`${basename(path)} 的内容不对：${JSON.stringify(text.slice(0, 40))}`);

// Whole or not at all: a half-written exit code would read as another code.
function writeAtomic(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const partial = `${path}.${process.pid}.tmp`;
  writeFileSync(partial, text);
  renameSync(partial, path);
}

export const gateTaken = (box: RunBox): boolean => existsSync(join(box.runDir, 'started'));

// False when somebody else holds the gate: then this round is not this process's to start.
// One `mkdir` without `recursive`: that is the atomic step, and a directory that is
// already there is another starter's.
export function takeGate(box: RunBox): boolean {
  mkdirSync(box.runDir, { recursive: true });
  try {
    mkdirSync(join(box.runDir, 'started'));
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw err;
  }
}

export interface ProcessEvidence {
  pid?: number;
  at?: string;
}

function writeEvidence(box: RunBox, name: string, pid: number, at: string | undefined): void {
  writeAtomic(join(box.procDir, `${name}-at`), `${at ?? ''}\n`);
  writeAtomic(join(box.procDir, `${name}-pid`), `${pid}\n`);
}

function readEvidence(box: RunBox, name: string): ProcessEvidence {
  const pidPath = join(box.procDir, `${name}-pid`);
  const text = readText(pidPath);
  const pid = text === null ? undefined : Number(text);
  if (text !== null && !(Number.isInteger(pid) && pid! > 0)) throw garbled(pidPath, text);
  const at = readText(join(box.procDir, `${name}-at`));
  return { ...(pid === undefined ? {} : { pid }), ...(at ? { at } : {}) };
}

export const writeWatchEvidence = (box: RunBox, pid: number, at: string | undefined): void => writeEvidence(box, 'watch', pid, at);
export const readWatchEvidence = (box: RunBox): ProcessEvidence => readEvidence(box, 'watch');
// The Worker's own pid and moment: the watch process can die while its Worker runs on, and
// this is what still proves whose that process is (nodes.md §4.3).
export const writeWorkerEvidence = (box: RunBox, pid: number, at: string | undefined): void => writeEvidence(box, 'worker', pid, at);
export const readWorkerEvidence = (box: RunBox): ProcessEvidence => readEvidence(box, 'worker');
// Whether the watch got as far as a Worker: any trace of its evidence, readable or not.
const workerStarted = (box: RunBox): boolean =>
  existsSync(join(box.procDir, 'worker-pid')) || existsSync(join(box.procDir, 'worker-at'));

export function readExit(box: RunBox): number | null {
  const path = join(box.runDir, 'exit');
  const text = readText(path);
  if (text === null) return null;
  if (!/^-?\d+$/.test(text)) throw garbled(path, text);
  return Number(text);
}

export const writeExit = (box: RunBox, code: number): void => writeAtomic(join(box.runDir, 'exit'), `${code}\n`);

export function readLeft(box: RunBox): LeftBehind | null {
  const path = join(box.procDir, 'left');
  const text = readText(path);
  if (text === null) return null;
  // `unknown` is what a version that recorded it this way wrote; it means the same as
  // `unverified`.
  if (text === 'unknown') return 'unverified';
  if (text === 'none' || text === 'some' || text === 'unverified') return text;
  throw garbled(path, text);
}

export const writeLeft = (box: RunBox, value: LeftBehind): void => writeAtomic(join(box.procDir, 'left'), `${value}\n`);

// The exit code of a round nothing was started in (node/watch.ts).
const NOTHING_STARTED_EXIT = 2;

// The watch's own word that the Worker never ran (its code would not unpack, or the system
// would not start it), with why. Written before the exit code and never by a round that got
// as far as a Worker: it is what lets the host count the round as one that did not start,
// which an exit code of 2 alone cannot say (a Worker may exit 2 itself). The file belongs to
// the same system user as the Worker, so this guards against misreading, not against a
// Worker set on lying: the machine itself is the boundary (nodes.md §4.2).
const NOT_STARTED_CHARS = 2_000;
export function writeNotStarted(box: RunBox, reason: string, phase?: NotStartedPhase): void {
  const not_started = reason.slice(0, NOT_STARTED_CHARS);
  writeAtomic(join(box.procDir, 'not-started'), JSON.stringify({ not_started, not_started_phase: phase }));
}

export function readNotStarted(box: RunBox): Pick<NodeState, 'not_started' | 'not_started_phase'> | null {
  const text = readText(join(box.procDir, 'not-started'));
  if (!text) return null;
  if (text.startsWith('{')) {
    try {
      const evidence = JSON.parse(text);
      if (typeof evidence?.not_started === 'string' && evidence.not_started !== '') {
        return { not_started: evidence.not_started, ...(evidence.not_started_phase && { not_started_phase: evidence.not_started_phase }) };
      }
    } catch { /* Older clients wrote plain text. */ }
  }
  return { not_started: text };
}

export const stopRequested = (box: RunBox): boolean => existsSync(join(box.procDir, 'stop'));

// The revocation comes before anything is signalled: whatever the start does from here on,
// it sees it.
export function requestStop(box: RunBox): void {
  mkdirSync(box.procDir, { recursive: true });
  writeFileSync(join(box.procDir, 'stop'), '');
}

export const superseded = (box: RunBox): boolean => existsSync(join(box.procDir, 'superseded'));

export const markSuperseded = (box: RunBox): void => {
  mkdirSync(box.procDir, { recursive: true });
  writeFileSync(join(box.procDir, 'superseded'), '');
};

// The highest round marker of a Task, 0 when there is none. Markers are never removed
// while the Task has processes, so the highest is all a start or a watch reads.
export function highestRound(box: RunBox): number {
  let top = 0;
  try {
    for (const name of readdirSync(join(box.taskDir, 'rounds'))) {
      if (/^\d+$/.test(name)) top = Math.max(top, Number(name));
    }
  } catch {
    // No rounds directory yet: this round will make it.
  }
  return top;
}

// This round's own marker, then the highest: a later round starting at the same moment is
// seen by this read or, failing that, by the watch within ten seconds.
export function publishRound(box: RunBox, round: number): number {
  mkdirSync(join(box.taskDir, 'rounds'), { recursive: true });
  writeFileSync(join(box.taskDir, 'rounds', String(round)), '');
  return highestRound(box);
}

// Every round this data directory holds. `alive` is asked only where it is wanted: it
// costs a look at the process table.
export function listRuns(dataDir: string): { task_id: string; run_id: string; relative: string }[] {
  const tasks = join(dataDir, 'tasks');
  const found: { task_id: string; run_id: string; relative: string }[] = [];
  for (const taskId of safeReaddir(tasks)) {
    for (const runId of safeReaddir(join(tasks, taskId, 'runs'))) {
      found.push({ task_id: taskId, run_id: runId, relative: `tasks/${taskId}/runs/${runId}` });
    }
  }
  return found;
}

// Inventory iterates directory batches asynchronously so a large history never monopolizes
// the client event loop. Missing roots are normal; unreadable ones fail the survey closed.
export async function* scanRuns(dataDir: string, rejectLinks = false): AsyncGenerator<{ task_id: string; run_id: string; relative: string }> {
  async function* entries(dir: string): AsyncGenerator<string> {
    let opened;
    try {
      opened = await opendir(dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    for await (const entry of opened) {
      if (entry.name.startsWith('.') || isDesktopMetadata(entry)) continue;
      if (entry.isSymbolicLink() && rejectLinks) throw new InventoryFault('旧输出轮次目录含链接，需核对归属');
      if (entry.isDirectory()) yield entry.name;
    }
  }
  const tasks = join(dataDir, 'tasks');
  for await (const taskId of entries(tasks)) {
    for await (const runId of entries(join(tasks, taskId, 'runs'))) {
      yield { task_id: taskId, run_id: runId, relative: `tasks/${taskId}/runs/${runId}` };
    }
  }
}

function safeReaddir(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true }).filter(entry => !entry.name.startsWith('.') && !isDesktopMetadata(entry)).map(entry => entry.name);
  } catch {
    return [];
  }
}

// What a pid's number says about whose it is (nodes.md §4.3). A pid alone names nothing:
// once its process is gone the system hands the number to another one.
//   ours    — this machine holds it, and the moment it began is the one recorded;
//   gone    — nobody holds it, so the number has not been handed on, and what is below it
//             was this round's when it was written (that is how a Worker that outlived its
//             watch is found);
//   foreign — another process holds the number now: neither it nor its children are ours;
//   unsure  — a live process whose beginning cannot be read or was never recorded: nothing
//             about it can be proved, so nothing of it is touched.
type Holder = 'prior_boot' | 'ours' | 'gone' | 'foreign' | 'unsure';

async function holderOf(procs: HostProcesses, pid: number, at: string | undefined): Promise<Holder> {
  if (at && procs.beforeBoot?.(at)) return 'prior_boot';
  if (!procs.alive(pid)) return 'gone';
  if (at === undefined || at === '') return 'unsure';
  const began = await procs.startOf(pid);
  if (began === undefined) return 'unsure';
  return began === at ? 'ours' : 'foreign';
}

interface RoundLook {
  // The round's own processes this machine can point at now: the watch and the Worker where
  // they are proved this round's, and everything found below or carrying its marker.
  live: number[];
  // The pids that lead a process group of the round's own: the watch, which the client
  // starts in one, and the Worker, which the watch starts in one. Everything else found is
  // a single process: a group number nobody can prove is not signalled.
  roots: number[];
  // A marked process outside those trees.
  marked: number[];
  // Why nothing can be said, when nothing was found and the machine could not look whole.
  blind: string | null;
}

const BLIND_TABLE = '这台机器上读不到进程表，说不清这一轮还有没有进程';
const BLIND_PID = (pid: number): string => `记下的进程号 ${pid} 现在已经属于别的程序，说不清这一轮还有没有进程`;
const BLIND_START = (pid: number): string => `读不到进程 ${pid} 的启动时刻，说不清这一轮还有没有进程`;
const BLIND_RECORD = (why: string): string => `这一轮的记录读不出来，说不清它还有没有进程、结束了没有：${why}`;

// The processes of one round, as this machine can see them right now. Both the state answer
// and a stop read the same look: a stop must end exactly what the look found, also when the
// watch process that started it is long gone.
export async function lookAtRound(box: RunBox, procs: HostProcesses): Promise<RoundLook> {
  // A record that cannot be read points at nothing, and leaves this look blind: what it
  // would have named may still be running.
  let blind: string | null = null;
  const evidence = (read: () => ProcessEvidence): ProcessEvidence => {
    try {
      return read();
    } catch (error) {
      if (!(error instanceof Unreadable)) throw error;
      blind ??= BLIND_RECORD(error.message);
      return {};
    }
  };
  const watch = evidence(() => readWatchEvidence(box));
  const worker = evidence(() => readWorkerEvidence(box));
  const watchHolder = watch.pid === undefined ? 'gone' : await holderOf(procs, watch.pid, watch.at);
  const workerHolder = worker.pid === undefined ? 'gone' : await holderOf(procs, worker.pid, worker.at);

  // Both subtrees come from one look at the table where the machine can read it whole: one
  // look is the same answer as two, and on Windows each look is a whole enumeration.
  const previousBoot = watchHolder === 'prior_boot' && (workerHolder === 'prior_boot' || !workerStarted(box));
  if (previousBoot && blind === null) return { live: [], roots: [], marked: [], blind: null };
  const whole = procs.table === undefined ? undefined : await procs.table();

  // A pid that is ours, or one nobody holds any more, may speak for what is below it.
  const belowOf = new Set<number>();
  let readable = true;
  for (const [evidence, holder] of [[watch, watchHolder], [worker, workerHolder]] as const) {
    const pid = evidence.pid;
    if (pid === undefined || holder === 'prior_boot') continue;
    if (holder === 'foreign' || holder === 'unsure') {
      blind ??= holder === 'foreign' ? BLIND_PID(pid) : BLIND_START(pid);
      continue;
    }
    const found = whole === undefined ? await procs.descendants(pid) : subtree(whole, pid);
    if (found === undefined) {
      readable = false;
      continue;
    }
    for (const each of found) if (each !== pid) belowOf.add(each);
  }
  const tagged = await procs.tagged(markerOf(box.runId));
  if (tagged === undefined) readable = false;

  const roots: number[] = [];
  const live = new Set<number>();
  if (watchHolder === 'ours' && watch.pid !== undefined) roots.push(watch.pid);
  if (workerHolder === 'ours' && worker.pid !== undefined) roots.push(worker.pid);
  for (const pid of roots) live.add(pid);
  for (const pid of belowOf) live.add(pid);
  const marked = (tagged ?? []).filter((pid) => !live.has(pid));
  const nothing = live.size === 0 && marked.length === 0;
  return { live: [...live], roots, marked, blind: nothing ? (blind ?? (readable ? null : BLIND_TABLE)) : null };
}

const hasProcesses = (state: NodeState): boolean => state.pid_alive || state.marked;

// Whether anything of a round is still there, as one answer: true, false, or null with why
// this machine cannot tell. Every command that acts on that question reads it here.
export function aliveOf(state: NodeState): { alive: boolean | null; unknown?: string } {
  if (hasProcesses(state) || state.launcher_alive) return { alive: true };
  return state.unknown === null ? { alive: false } : { alive: null, unknown: state.unknown };
}

// §4's table as this machine answers it. The ending is read only after the process itself
// has been looked at: the watch writes the code and then leaves, and a question that read
// the files first would answer "nothing is running" for a round that has just finished.
export async function runState(box: RunBox, procs: HostProcesses): Promise<NodeState> {
  try {
    return await stateOf(box, procs);
  } catch (error) {
    if (!(error instanceof Unreadable)) throw error;
    // Neither "running" nor "over": a record that is there and cannot be read is said as
    // what it is, and the host keeps the round unknown (nodes.md §4.3).
    return { started: gateTaken(box), launcher_alive: false, pid_alive: false, marked: false, exit: null, unknown: BLIND_RECORD(error.message) };
  }
}

export const UNOWNED_RUN = '共享启动记录缺少本机启动或进程证据，归属待核实';

// Only the exact stop-only shape is a candidate. A partial launch, unreadable
// record or additional local evidence must continue through ordinary reconciliation.
export function stoppedExit(box: RunBox): boolean {
  if (!gateTaken(box) || readExit(box) === null || !stopRequested(box)) return false;
  if (!lstatSync(box.procDir).isDirectory()) return false;
  const files = readdirSync(box.procDir, { withFileTypes: true });
  return files.every(entry => isDesktopMetadata(entry) || entry.isFile() && (entry.name === 'stop' || entry.name === 'host-ended'));
}

export async function quietStoppedExit(box: RunBox, procs: HostProcesses): Promise<boolean> {
  if (!stoppedExit(box)) return false;
  const marked = await procs.tagged(markerOf(box.runId));
  return marked?.length === 0 && stoppedExit(box);
}

export async function confirmStoppedExit(box: RunBox, procs: HostProcesses): Promise<boolean> {
  if (!await quietStoppedExit(box, procs)) return false;
  writeAtomic(join(box.procDir, 'host-ended'), '1');
  return true;
}

async function stateOf(box: RunBox, procs: HostProcesses): Promise<NodeState> {
  const started = gateTaken(box);
  if (!started) return { started: false, launcher_alive: false, pid_alive: false, marked: false, exit: readExit(box), unknown: null };

  const stop = stopRequested(box);
  // What the watch wrote last — its exit code and "nothing of the round was left" — answers
  // without a scan that may be refused, which is what a finished round on a locked-down
  // machine has to have. Nothing starts after the watch took the gate, so it stands.
  // An ending that cannot be read answers nothing by itself; the processes are still looked
  // at, and only when none is found does it make the answer "cannot tell".
  type Ending = { exit: number | null; left: LeftBehind | null; unreadable: string | null };
  const ending = (): Ending => {
    try {
      return { exit: readExit(box), left: readLeft(box), unreadable: null };
    } catch (error) {
      if (!(error instanceof Unreadable)) throw error;
      return { exit: null, left: null, unreadable: BLIND_RECORD(error.message) };
    }
  };
  const settled = (held: Ending): boolean => held.exit !== null && held.left === 'none';
  // "Nothing ran" counts only for a round that ended as one (code 2) and whose watch left
  // no trace of a Worker: a Worker that ran can write that file too, and once one was
  // started, what it may have written is never taken back on its own word.
  const over = (exit: number): NodeState => {
    const never = exit === NOTHING_STARTED_EXIT && !workerStarted(box) ? readNotStarted(box) : null;
    const head = readSourceHead(box);
    return {
      started: true, launcher_alive: false, pid_alive: false, marked: false, exit, unknown: null,
      ...never,
      ...(head === null ? {} : { source_head: head }),
    };
  };
  const first = ending();
  if (settled(first)) return over(first.exit!);

  if (stop && first.exit !== null && existsSync(join(box.procDir, 'host-ended')) && stoppedExit(box)) {
    const marked = await procs.tagged(markerOf(box.runId));
    return { ...over(first.exit), marked: !!marked?.length, unknown: marked === undefined ? BLIND_TABLE : null };
  }
  const watch = readWatchEvidence(box);
  const watchHolder = watch.pid === undefined ? 'gone' : await holderOf(procs, watch.pid, watch.at);
  if (watchHolder === 'ours' || watchHolder === 'unsure') {
    // The process that owns this round is running — or one nobody can prove is somebody
    // else's holds its number. Nothing starts after the gate, so the round is not over, and
    // saying it is would be the answer that settles a live round as lost (nodes.md §4.3).
    return { started: true, launcher_alive: false, pid_alive: true, marked: false, exit: first.exit, unknown: null };
  }
  if (watch.pid === undefined && !workerStarted(box)) {
    let local: string[] | null;
    try {
      local = readdirSync(box.procDir, { withFileTypes: true }).filter(entry => !isDesktopMetadata(entry)).map(entry => entry.name);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Unreadable('无法读取本机进程证据目录');
      local = null;
    }
    const launching = local?.some(name => /^launching-\d+$/.test(name)) === true;
    // Older watches have no intent marker. Preserve their unfinished local registration window.
    const legacyWindow = local !== null && first.exit === null;
    const unknown = first.unreadable ?? (launching || legacyWindow ? null : UNOWNED_RUN);
    return { started: true, launcher_alive: !stop && unknown === null, pid_alive: false, marked: false, exit: first.exit, unknown };
  }

  // Whether anything survived the round is a question about the processes there are now, not
  // about the record the watch left: it may have been cleaned since (nodes.md §4.3). The
  // record is read again here, after the look, so that a watch which wrote its ending while
  // this question was being answered is still seen to have finished.
  const look = await lookAtRound(box, procs);
  const after = ending();
  if (settled(after)) return over(after.exit!);
  return {
    started: true,
    launcher_alive: false,
    pid_alive: look.live.length > 0,
    marked: look.marked.length > 0,
    exit: after.exit,
    unknown: look.blind ?? (look.live.length === 0 && look.marked.length === 0 ? after.unreadable : null),
  };
}

export interface Residue {
  left: LeftBehind;
  // What is still there, so that a caller that means to end the round can end exactly this.
  found: number[];
}

// What the watch found when it finished, as the record `runState` reads above. Where the
// machine cannot list processes, the round's own process group answers for the POSIX side;
// nothing answering at all is recorded as `unverified`, never as "nothing was left".
export async function residueOf(root: number, runId: string, procs: HostProcesses): Promise<Residue> {
  // Two independent questions — what is below this process, and what carries the round's
  // marker — so the round waits for the longer of the two and not for both. On Windows each
  // is a whole process-table enumeration of its own, and they do not read one another.
  const [tree, tagged] = await Promise.all([procs.descendants(root), procs.tagged(markerOf(runId))]);
  if (tree === undefined && tagged === undefined) {
    const group = procs.groupAlive?.(root);
    if (group === false) return { left: 'none', found: [] };
    if (group === true) return { left: 'some', found: [root] };
    return { left: 'unverified', found: [] };
  }
  const found = [...new Set([...(tree ?? []), ...(tagged ?? [])])].filter((pid) => pid !== root);
  return { left: found.length > 0 ? 'some' : 'none', found };
}

// Cleanup of a round the host is done with. Refused while the round still has processes:
// a half-removed round is worse than one left in place.
export async function dropRun(box: RunBox, procs: HostProcesses): Promise<void> {
  const state = await runState(box, procs);
  const { alive, unknown } = aliveOf(state);
  if (alive === true) throw new Error(`这一轮还有进程，不能清理：${box.runId}`);
  if (alive === null) throw new Error(`说不清这一轮还有没有进程，不能清理：${box.runId}（${unknown}）`);
  rmSync(join(box.runDir, 'snapshot'), { recursive: true, force: true });
}

// Where one Task's directory is, as the host names it: "tasks/<task>" and nothing else. The
// same rule a round's path follows, refused rather than cleaned up when it can only come from
// outside.
export function taskDirRelative(relative: string): string {
  const clean = relative.replace(/^\.tycho\//, '').replace(/\\/g, '/');
  if (clean.includes('..') || clean === 'tasks/.' || !/^tasks\/[^/]+$/.test(clean)) throw new Error(`这个任务的路径不对：${relative}`);
  return clean;
}

function sameCanonicalPath(a: string, b: string): boolean {
  const canonical = (value: string): string => {
    const abs = resolve(value);
    try {
      return realpathSync.native(abs);
    } catch {
      return abs;
    }
  };
  const left = canonical(a);
  const right = canonical(b);
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

// Remove this Task's code copies on this machine — legacy checkouts under
// `tasks/<task>/<binding_key>/` (plus `tasks/<task>/<source id>/` and `tasks/<task>/repo/`)
// AND managed thread worktrees registered in `tasks/<task>/.workspaces/*.json` — once the work
// it belongs to ended and its retention period passed (service/retention.ts). Refused while any
// round of the Task still has a process (or cannot be verified), while any managed worktree holds
// an active execution lease, or when a managed worktree fails identity verification. The rounds'
// own records under runs/ and the round markers under rounds/ stay: they are history and marks,
// not a copy of the code. A Task that never cloned any code has nothing to remove, which is a
// success. A folder source is not a copy of tycho's and is never under this directory: nothing
// here reaches it.
export async function dropTaskCode(dataDir: string, relative: string, procs: HostProcesses, cacheOnly = false): Promise<void> {
  const dir = taskDirRelative(relative);
  const taskId = dir.split('/')[1]!;
  const taskDir = join(dataDir, ...dir.split('/'));
  const home = join(taskDir, 'codex-home');
  const runs = join(taskDir, 'runs');
  for (const path of [join(dataDir, 'tasks'), taskDir, runs, home]) {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (stat && !stat.isDirectory()) throw new Error('任务清理目录归属无法核实');
  }
  const hasHome = lstatSync(home, { throwIfNoEntry: false }) !== undefined;
  const caches = cacheOnly && hasHome ? taskCachePaths(home) : [];
  if (cacheOnly && !caches.length) return;
  for (const entry of existsSync(runs) ? readdirSync(runs, { withFileTypes: true }) : []) {
    if (isDesktopMetadata(entry) || (entry.isFile() && entry.name.startsWith('.'))) continue;
    if (!entry.isDirectory()) throw new Error('任务轮次目录归属无法核实');
    const runId = entry.name;
    const box = boxOf(dataDir, `${dir}/runs/${runId}`);
    if (hasHome && ['stdout.ndjson', 'stderr.log'].some(name => lstatSync(join(box.runDir, name), { throwIfNoEntry: false }))) {
      throw new Error('任务仍有旧的待传输出，下次再清理');
    }
    const { alive, unknown } = aliveOf(await runState(box, procs));
    if (alive === true) throw new Error(`这个任务还有一轮有进程，不能清理：${runId}`);
    if (alive === null) throw new Error(`说不清这个任务还有没有进程，不能清理：${runId}（${unknown}）`);
  }

  if (hasHome) await verifyTaskHomeOutputs(dataDir, dir);

  // Phase 1: parse and verify EVERY managed worktree record (active lease occupancy & identity)
  // before removing anything, so a refusal never leaves a Task half-cleaned.
  const recordFiles = listTaskWorkspaceRecordFiles(taskDir);
  const verified: { file: string; record: TaskWorkspaceRecord; needsRemove: boolean }[] = [];
  for (const file of recordFiles) {
    let record: TaskWorkspaceRecord;
    try {
      record = parseTaskWorkspaceRecord(readFileSync(file, 'utf8'), taskId);
    } catch (error) {
      throw new Error(`这个任务的工作区登记读不出来，不能清理：${(error as Error).message}`);
    }
    if (record.key !== threadWorkspaceKey(taskId, record.binding_key, record.generation)
        || basename(file) !== record.key + '.json' || record.branch !== 'tycho/thread/' + record.key
        || record.worktrees_root !== join(record.repo_root, '.git', 'tycho-worktrees')
        || record.dir !== join(record.worktrees_root, record.key)) {
      throw new Error('工作区登记身份或路径不符，不能清理');
    }
    if (!existsSync(record.repo_root)) {
      verified.push({ file, record, needsRemove: false });
      continue;
    }
    let inspected = await inspectWorkspace({
      repoRoot: record.repo_root,
      key: record.key,
      worktreesRoot: record.worktrees_root,
    });
    if (inspected.lease !== null) {
      if (!inspected.lease.stale) {
        throw new Error(`这个任务的工作区 ${record.key} 仍有活跃租约占用（pid ${inspected.lease.pid}，租约 ${inspected.lease.leaseId}），不能清理`);
      }
      if (inspected.lease.expiresAt > Date.now() && procs.alive(inspected.lease.pid)) {
        const started = await procs.startOf(inspected.lease.pid);
        if (started === undefined) {
          throw new Error(`这个任务的工作区 ${record.key} 租约持有进程（pid ${inspected.lease.pid}）启动身份无法核实，不能清理`);
        }
      }
      await pruneStaleLeases(record.repo_root, { worktreesRoot: record.worktrees_root });
      inspected = await inspectWorkspace({
        repoRoot: record.repo_root,
        key: record.key,
        worktreesRoot: record.worktrees_root,
      });
      if (inspected.lease !== null) {
        throw new Error(`这个任务的工作区 ${record.key} 仍有活跃租约占用（pid ${inspected.lease.pid}），不能清理`);
      }
    }
    if (inspected.exists) {
      linkedAdmin(join(record.repo_root, '.git'), record.dir, record.key);
      if (!inspected.worktreeOfRepo) {
        throw new Error(`这个任务的工作区 ${record.key}（${inspected.dir}）不是受管仓库的 worktree，身份核验未通过，不能清理`);
      }
      if (!sameCanonicalPath(inspected.repoRoot, record.repo_root) || !sameCanonicalPath(inspected.dir, record.dir)) {
        throw new Error(`这个任务的工作区 ${record.key} 路径与登记身份不符，不能清理`);
      }
      if (inspected.actualBranch !== inspected.branch) {
        throw new Error(`这个任务的工作区 ${record.key} 当前分支（${inspected.actualBranch ?? '游离 HEAD'}）与受管分支 ${inspected.branch} 不符，不能清理`);
      }
    }
    verified.push({ file, record, needsRemove: inspected.exists });
  }

  if (cacheOnly) {
    for (const cache of taskCachePaths(home)) await rm(cache, { recursive: true, force: true });
    return;
  }
  // Phase 2: remove verified managed worktrees through `acquireWorkspace` + `releaseWorkspace(remove)`
  // so concurrent lease claims and identity/generation checks are enforced atomically.
  for (const { file, record, needsRemove } of verified) {
    if (needsRemove) {
      const held = await acquireWorkspace(
        {
          repoRoot: record.repo_root,
          key: record.key,
          generation: record.generation,
          worktreesRoot: record.worktrees_root,
        },
        { owner: `retention:${taskId}`, pid: process.pid },
      );
      try {
        await releaseWorkspace(held, { mode: 'remove', force: true });
      } catch (error) {
        await releaseWorkspace(held, { mode: 'keep' }).catch(() => {});
        throw error;
      }
    }
    rmSync(file, { force: true });
  }
  if (recordFiles.length > 0) {
    try {
      rmdirSync(join(taskDir, TASK_WORKSPACES_DIR));
    } catch {
      // Leave directory if non-empty or already removed.
    }
  }

  if (hasHome) await rm(home, { recursive: true, force: true });
  for (const name of safeReaddir(taskDir)) {
    if (name === 'runs' || name === 'rounds' || name === 'codex-home') continue;
    const at = join(taskDir, name);
    if (statSync(at, { throwIfNoEntry: false })?.isDirectory() !== true) continue;
    rmSync(at, { recursive: true, force: true });
  }
}
