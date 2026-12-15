import { execFile, execFileSync } from 'node:child_process';
import { readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { defaultProcInfo } from './procinfo.ts';

const ASK_MS = 10_000;
const execFileLater = promisify(execFile);

// One question to another program, answered in text. Nothing it says on the way is of any
// use here, and an answer that never comes must not hold up a start.
function say(file: string, args: string[], env: NodeJS.ProcessEnv = process.env): string {
  return execFileSync(file, args, { encoding: 'utf8', env, timeout: ASK_MS, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
}

// The same question without holding the thread, for the one caller that has to keep
// answering a host while it asks (node/hostprocess.ts).
async function sayLater(file: string, args: string[], env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const { stdout } = await execFileLater(file, args, { encoding: 'utf8', env, timeout: ASK_MS, windowsHide: true });
  return stdout.trim();
}

// A process that has ended keeps its pid until its parent collects it, and a signal to
// it still succeeds. Where the parent is busy, or never collects — a container with no
// init — such a process would count as running for good. Linux only: elsewhere no file
// says so without asking the process itself, and the pid decides.
function ended(pid: number): boolean {
  if (process.platform !== 'linux') return false;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    // After the program's name in brackets, which may hold brackets itself.
    const state = stat.charAt(stat.lastIndexOf(')') + 2);
    return state === 'Z' || state === 'X';
  } catch {
    return false;
  }
}

export function pidAlive(pid: number): boolean | undefined {
  try {
    process.kill(pid, 0);
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ESRCH' ? false : undefined;
  }
  return !ended(pid);
}

export function isAlive(pid: number): boolean {
  return pidAlive(pid) !== false;
}

// Linux answers from a file: there is no program to run.
function linuxStart(pid: number): string | undefined {
  // The second field is the program's name in brackets and may hold brackets and
  // spaces itself; the start, in clock ticks since boot, is the 22nd.
  const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
  const ticks = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
  if (!ticks) return undefined;
  let boot = '';
  try {
    boot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  } catch {
    // Keep the historical wire format. A partial value cannot prove lock ownership.
  }
  return `${boot}:${ticks}`;
}

// Where else a start is asked for: `ps`, in one language whoever asks (it prints the date in
// the caller's). On Windows the question goes to the process helper (service/procinfo.ts),
// which gives the same answer the PowerShell of old did, from one program rather than one
// per pid; Linux answers from a file.
const psQuestion = (pid: number): { file: string; args: string[]; env: NodeJS.ProcessEnv } =>
  ({ file: 'ps', args: ['-o', 'lstart=', '-p', String(pid)], env: { ...process.env, LC_ALL: 'C' } });

function askSystem(pid: number, utc = false): string | undefined {
  try {
    if (process.platform === 'linux') return linuxStart(pid);
    if (process.platform === 'win32') return defaultProcInfo().starts([pid]).get(pid);
    const { file, args, env } = psQuestion(pid);
    if (utc) env.TZ = 'UTC0';
    const start = say(file, args, env);
    if (!start) return undefined;
    return utc ? 'UTC:' + start : start;
  } catch {
    return undefined;
  }
}

async function askSystemLater(pid: number): Promise<string | undefined> {
  try {
    if (process.platform === 'linux') return linuxStart(pid);
    if (process.platform === 'win32') return (await defaultProcInfo().startsLater([pid])).get(pid);
    const { file, args, env } = psQuestion(pid);
    return (await sayLater(file, args, env)) || undefined;
  } catch {
    return undefined;
  }
}

// One question to the system, and what is kept of the answer about this process's own start.
// Another process is asked about every time: a pid comes to mean another process once the
// first is gone. This process's own start never changes, so it is kept — but an answer that
// was not read is not an answer, and the next question asks again. Two questions in the air
// at once are one question: the client asks while it polls, and each ask is a whole program.
export function startQuestions(
  askNow: (pid: number) => string | undefined,
  askLater: (pid: number) => Promise<string | undefined>,
  self: number = process.pid,
): { start(pid: number): string | undefined; startLater(pid: number): Promise<string | undefined> } {
  let own: string | undefined;
  let asking: Promise<string | undefined> | undefined;
  return {
    start(pid) {
      if (pid !== self) return askNow(pid);
      if (own === undefined) {
        const start = askNow(pid);
        if (start !== undefined) own = start;
      }
      return own;
    },
    async startLater(pid) {
      if (pid !== self) return askLater(pid);
      if (own === undefined) {
        asking ??= askLater(pid).then((start) => {
          if (start !== undefined) own = start;
          asking = undefined;
          return own;
        });
        await asking;
      }
      return own;
    },
  };
}

const own = startQuestions(askSystem, askSystemLater);

// When the operating system says a process began, as text that only ever compares with
// itself. A pid alone does not name a process: in a container every start of the service
// gets the same one, and anywhere a pid is handed out again once its process is gone.
// Undefined when the system cannot say.
export const processStart = (pid: number): string | undefined => own.start(pid);

// Only lock records carry a zone. Never reuse the Worker's cached local time.
export function lockStart(pid: number): string | undefined {
  return process.platform === 'darwin' ? askSystem(pid, true) : processStart(pid);
}

// The same answer without holding the thread while the system is asked. For the machine's
// client, which keeps its poll going while it reads its rounds' processes: on Windows that
// is one program per question, and a slow one must not hold up the next poll (nodes.md §4.4).
export const processStartLater = (pid: number): Promise<string | undefined> => own.startLater(pid);

// What the operating system keeps to name this installation for its whole life. Undefined
// when this system keeps nothing of the sort.
function askMachine(): string | undefined {
  try {
    if (process.platform === 'linux') {
      // Written at installation by the system and by every container image of it.
      for (const file of ['/etc/machine-id', '/var/lib/dbus/machine-id']) {
        try {
          const id = readFileSync(file, 'utf8').trim();
          if (id !== '') return id;
        } catch {
          // The next file, and then no answer.
        }
      }
    } else if (process.platform === 'darwin') {
      const uuid = /"IOPlatformUUID"\s*=\s*"([^"]+)"/.exec(say('ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice']))?.[1];
      if (uuid !== undefined) return uuid;
    } else if (process.platform === 'win32') {
      const reg = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'reg.exe');
      const guid = /MachineGuid\s+REG_SZ\s+(\S+)/.exec(say(reg, ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid']))?.[1];
      if (guid !== undefined) return guid;
    }
  } catch {
    // Nothing to ask, or nothing that answered.
  }
  return undefined;
}

let ownName: { id: string | undefined; host: string | undefined } | undefined;

// The hostname is for whoever has to read which machine a lock belongs to; the identity is
// what decides. A machine that can say neither records no machine at all, exactly like a
// version from before this field existed.
function ownMachine(): { id: string | undefined; host: string | undefined } {
  if (ownName === undefined) {
    let host: string | undefined;
    try {
      host = hostname() || undefined;
    } catch {
      host = undefined;
    }
    ownName = { id: askMachine() ?? host, host };
  }
  return ownName;
}

// What this machine calls itself, for a lock to record. Undefined when it cannot say.
export function machineId(): string | undefined {
  return ownMachine().id;
}

export interface Holder {
  pid: number;
  // Absent in a lock written by a version that did not record it.
  start?: string;
  // The machine that wrote the lock and its hostname for reading. Absent in a lock from a
  // version that did not record them, or from a machine that cannot name itself.
  machine?: string;
  hostname?: string;
  invalidIdentity?: true;
  legacyClaimedAt?: string;
}

// Undefined when the file is not there or names no process.
export function readHolder(file: string): Holder | undefined {
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    const { pid, process_start: local, process_start_utc: utc, machine, hostname: host } = raw;
    if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff) return undefined;
    // Keep a visible live pid for status checks. A malformed identity is never
    // evidence for taking a lock, even if the pid alone would look stale.
    const holder: Holder = { pid };
    const start = utc === undefined ? local : utc;
    if (utc !== undefined && (local !== undefined || typeof utc !== 'string' || !utc.startsWith('UTC:'))) holder.invalidIdentity = true;
    if (process.platform === 'darwin' && utc === undefined && raw.claim_id === undefined &&
        typeof raw.started_at === 'string' && typeof local === 'string' && validCalendar(local)) {
      holder.legacyClaimedAt = raw.started_at;
    }
    for (const [key, value] of [['start', start], ['machine', machine]] as const) {
      if (value === undefined) continue;
      if (typeof value === 'string' && value.trim()) holder[key] = value;
      else holder.invalidIdentity = true;
    }
    if (typeof host === 'string' && host) holder.hostname = host;
    return holder;
  } catch {
    return undefined;
  }
}

function readClaim(file: string): Holder | undefined {
  const holder = readHolder(file);
  if (holder?.invalidIdentity) throw new Error(`锁文件 ${file} 的身份信息损坏，不能接管`);
  return holder;
}

// The machine a lock belongs to, when it is not this one. Pids mean nothing across
// machines: two of them sharing a data directory (a cluster instance's home) each see the
// other's holder holding a pid they cannot look up. A lock that names no machine is not
// another machine's: it is judged by the pid, exactly as before.
export function lockElsewhere(holder: Holder): string | undefined {
  return holder.machine !== undefined && holder.machine !== machineId() ? holder.machine : undefined;
}

// The machine a holder names, as the one who reads the report needs it to find that
// machine: its hostname, and the identity that decides when the two differ.
export function machineName({ hostname: host, machine }: Holder): string {
  if (host === undefined) return machine ?? '说不出来的机器';
  return machine === undefined || machine === host ? host : `${host}（标识 ${machine}）`;
}

// What to do about a lock another machine wrote: this one can neither see whether that
// process is still there nor wait it out, so it may not take the lock. The way through is
// to stop that service over there, or, once it is certainly gone, to delete the file. One
// text, because the service, the restore command, the CLI and the doctor all report it.
export function elsewhereText(file: string, holder: Holder): string {
  return `锁属于机器 ${machineName(holder)} 上的进程 ${holder.pid}：本机看不到那个进程，判断不了它是不是还在，不能接管。到那台机器上停掉那份服务；那台机器已经不在、或者确认它上面的服务已经不在了，就删掉 ${file}，再启动。`;
}

// Keep native start values unchanged for the runner. Only comparable lock
// evidence can prove either ownership or PID reuse.
function completeStart(start: string | undefined): boolean {
  if (!start) return false;
  if (process.platform === 'linux') {
    const parts = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}:(0|[1-9]\d{0,19})$/.exec(start);
    return !!parts && BigInt(parts[1]) < (1n << 64n);
  }
  // Both Windows providers return UTC FILETIME, 18 decimal digits on current systems.
  if (process.platform === 'win32') return /^[1-9]\d{17}$/.test(start);
  // Old macOS locks have no zone. Even valid local timestamps are incomparable.
  if (process.platform === 'darwin') {
    if (!start.startsWith('UTC:')) return false;
    start = start.slice(4);
  }
  return validCalendar(start);
}

function validCalendar(start: string): boolean {
  const date = /^(\w{3}) (\w{3}) ( [1-9]|[12]\d|3[01]) (\d\d:\d\d:\d\d) (\d{4})$/.exec(start);
  if (!date) return false;
  const [, day, month, d, time, year] = date;
  const utc = `${day}, ${d.replace(' ', '0')} ${month} ${year} ${time} GMT`;
  return new Date(utc).toUTCString() === utc;
}

// This checks the live process clock only. The old local text is never an
// instant or proof of ownership. Only the release journal can bind the instance.
export function legacyMacProcessStart(holder: Holder): number | undefined {
  if (!holder.legacyClaimedAt || holder.invalidIdentity || !holder.machine || lockElsewhere(holder) !== undefined ||
      pidAlive(holder.pid) !== true) return undefined;
  const start = lockStart(holder.pid);
  return start && completeStart(start) ? Date.parse(start.slice(4) + ' GMT') : undefined;
}

function ownership(holder: Holder, startOf: typeof processStart): 'same' | 'gone' | 'unknown' {
  if (holder.invalidIdentity || lockElsewhere(holder) !== undefined) return 'unknown';
  const alive = pidAlive(holder.pid);
  if (alive === false) return 'gone';
  if (!alive || !completeStart(holder.start)) return 'unknown';
  try {
    const now = startOf(holder.pid);
    if (!completeStart(now)) return 'unknown';
    return now === holder.start ? 'same' : 'gone';
  } catch {
    return 'unknown';
  }
}

// Unknown blocks takeover but cannot authorize local join or release handoff.
export function holderAlive(holder: Holder): boolean {
  return ownership(holder, lockStart) !== 'gone';
}

export function heldBy(holder: Holder, pid: number, startOf: typeof processStart = lockStart): boolean {
  return holder.pid === pid && ownership(holder, startOf) === 'same';
}

// Only the live owner of this exact acquisition can release it. A pending second
// cleanup (even in the same process) must leave its successor alone.
function release(file: string, body: string): void {
  try {
    if (readFileSync(file, 'utf8') === body) unlinkSync(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
}

// Keep the inode stable: unlinking a guard could give two openers independent
// locks. No tables or commits. The OS drops the reservation on process death.
function reserveReclaim(file: string) {
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
  let db;
  try {
    db = new DatabaseSync(file + '.reclaim');
    db.exec('BEGIN IMMEDIATE');
    return db;
  } catch (err) {
    db?.close();
    if ((err as { errcode?: number }).errcode === 5) throw new Error(`另一个进程正在接管锁文件 ${file}，请稍后再试`);
    throw new Error(`无法保护锁文件 ${file} 的接管，保留原锁：${String(err)}`, { cause: err });
  }
}

// Only the acquiring process has the cleanup closure. The sequence also
// separates acquisitions in the same clock tick. This is not a credential.
let sequence = 0;

export function tryLock(file: string, log: (line: string) => void): Holder | (() => void) {
  const { id: machine, host } = ownMachine();
  const start = lockStart(process.pid);
  const body = JSON.stringify({
    pid: process.pid,
    // Old macOS readers compare process_start with local ps text and would
    // evict a live installer on seeing a UTC prefix. No field means PID-only.
    ...(process.platform === 'darwin' ? { process_start_utc: start } : { process_start: start }),
    ...(machine === undefined ? {} : { machine }),
    ...(host === undefined ? {} : { hostname: host }),
    started_at: new Date().toISOString(),
    claim_id: `${process.hrtime.bigint()}-${++sequence}`,
  });
  const create = () => {
    writeFileSync(file, body, { flag: 'wx' });
    return () => release(file, body);
  };
  try {
    return create();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
  }
  // Whoever is creating it this instant has made the file and not yet written into it.
  let holder = readClaim(file);
  for (let attempt = 0; !holder && attempt < 3; attempt += 1) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    holder = readClaim(file);
  }
  if (!holder) throw new Error(`锁文件 ${file} 读不出 pid 或身份信息；确认持有它的进程已经不在之后删掉它`);
  if (holderAlive(holder)) return holder;
  const guard = reserveReclaim(file);
  try {
    // The first observation may already be obsolete. Only this one authorizes removal.
    const current = readClaim(file);
    if (!current) throw new Error(`锁文件 ${file} 已变化或读不出 pid，不能接管`);
    if (holderAlive(current)) return current;
    log(`锁文件的进程 ${current.pid} 已不在，覆盖`);
    unlinkSync(file);
    // A fresh starter may win the gap. Never replace its file.
    return create();
  } finally {
    guard.close();
  }
}

// For callers that leave the file behind on exit.
export function claimLock(file: string, log: (line: string) => void): Holder | null {
  const result = tryLock(file, log);
  return typeof result === 'function' ? null : result;
}

// §11: everything after this, down to the first cleanup, assumes no other service
// shares the data directory. A second one must leave without touching anything.
export function acquireLock(file: string, log: (line: string) => void): () => void {
  const holder = tryLock(file, log);
  if (typeof holder === 'function') return holder;
  if (lockElsewhere(holder) !== undefined) throw new Error(elsewhereText(file, holder));
  throw new Error(`另一份服务（${holder.pid}）正在运行`);
}
