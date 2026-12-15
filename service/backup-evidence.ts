// A date, an SQLite header or a directory mark alone cannot establish ownership.
// Seal at publication, outside the copy. Never re-enrol a directory found by a scan.
import { createHash } from 'node:crypto';
import { accessSync, closeSync, constants, createReadStream, fstatSync, lstatSync, openSync,
  readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { isAlive, machineId } from './lock.ts';
import { SCHEMA_VERSION } from './db.ts';

export const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export function check(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new Error(reason);
}

export interface Entry {
  path: string;
  id: string;
  stamp: string;
  digest: string | null;
  allocated: number;
}

export interface Seal {
  scope: string;
  name: string;
  version: string | null;
  entries: Entry[];
  recovery: string;
  shared: Entry[];
  hold: string | null;
}

function identity(path: string) {
  const st = lstatSync(path, { bigint: true });
  check(st.ino && st.dev && (st.isDirectory() || (st.isFile() && st.nlink === 1n)), '链接、特殊文件或身份不明');
  check(st.uid === BigInt(process.getuid!()) && !(st.mode & 0o022n), '文件归属或写权限异常');
  return { id: st.dev + ':' + st.ino, st };
}

function descriptorMount(fd: number) {
  const id = readFileSync('/proc/self/fdinfo/' + fd, 'utf8').match(/^mnt_id:\s*(\d+)$/m)?.[1];
  check(id, '挂载身份不明');
  return id;
}

function mount(path: string) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY);
  try { return descriptorMount(fd); } finally { closeSync(fd); }
}

export function scopeOf(data: string, root: string) {
  const machine = machineId();
  check(process.platform === 'linux' && machine, '无法复核机器、挂载和文件占用，仅保留');
  const dirs = [data, root].map(path => {
    check(realpathSync.native(path) === resolve(path), '上级目录含链接');
    const { st, id } = identity(path);
    check(st.isDirectory(), '目录已变化');
    accessSync(path, constants.W_OK | constants.X_OK);
    return [resolve(path), id, String(st.mode), mount(path)];
  });
  return hash([machine, dirs, identity(join(data, 'ledger.db')).id]);
}

export function validateEntry(path: string, directory: boolean) {
  const { st, id } = identity(path);
  check(st.isDirectory() === directory, '文件类型变化');
  const stamp = hash([String(st.mode), String(st.birthtimeNs), ...(directory ? [] : [String(st.size), String(st.mtimeNs)])]);
  return { stamp, id, allocated: Number(st.blocks * 512n) };
}

// Only the external custodian can attest to both facts. Never infer either from local inactivity.
export function externalProof(dir: string, digest: string) {
  validateEntry(dir, true);
  const file = join(dir, digest + '.external.json');
  const { id, st } = identity(file);
  check(st.isFile() && (st.mode & 0o777n) === 0o600n && st.size <= 1024n, '外部回执不合规');
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = fstatSync(fd, { bigint: true });
    check(opened.dev === st.dev && opened.ino === st.ino && opened.ctimeNs === st.ctimeNs, '外部回执变化');
    const raw = readFileSync(fd, 'utf8').trim();
    const { sync, delivery, confirmedAt, validUntil } = JSON.parse(raw);
    const final = (value: unknown) => value === 'complete' || value === 'not_required';
    const start = Date.parse(confirmedAt), until = Date.parse(validUntil);
    const now = Date.now();
    check(final(sync) && final(delivery) && start <= now && until > now && until - start <= 86_400_000 &&
      new Date(start).toISOString() === confirmedAt && new Date(until).toISOString() === validUntil &&
      raw === JSON.stringify({ version: 1, digest, sync, delivery, confirmedAt, validUntil }), '外部回执缺证或过期');
    const after = identity(file).st;
    check(after.dev === st.dev && after.ino === st.ino && after.ctimeNs === st.ctimeNs, '外部回执变化');
    return hash([id, String(st.ctimeNs), raw]);
  } finally { closeSync(fd); }
}

export async function inventory(root: string, name: string, daily: boolean) {
  const entries: Entry[] = [];
  const start = join(root, name);
  const volume = mount(root);
  const device = identity(root).st.dev;
  async function visit(path: string, depth: number) {
    check(depth <= 32 && entries.length < 16384, '超过清单上限');
    const file = join(start, path);
    const { st } = identity(file);
    check(st.dev === device && (path || st.isDirectory() === daily), '跨卷或类型变化');
    const meta = validateEntry(file, st.isDirectory());
    if (st.isDirectory()) {
      check(mount(file) === volume, '包含其他挂载点');
      entries.push({ path, ...meta, digest: null });
      for (const child of readdirSync(file).sort()) await visit(path ? join(path, child) : child, depth + 1);
    } else {
      const fd = openSync(file, constants.O_NOFOLLOW | constants.O_RDONLY | constants.O_NONBLOCK);
      try {
        const opened = fstatSync(fd, { bigint: true });
        check(descriptorMount(fd) === volume, '文件挂载已变');
        check(opened.ino === st.ino && opened.dev === device && opened.isFile(), '读取时文件被替换');
        const digest = createHash('sha256');
        for await (const chunk of createReadStream(file, { fd, autoClose: false })) digest.update(chunk);
        entries.push({ path, ...meta, digest: digest.digest('hex') });
      } finally { closeSync(fd); }
    }
    const after = lstatSync(file, { bigint: true });
    check(after.ino === st.ino && after.ctimeNs === st.ctimeNs, '盘点期间内容变化');
  }
  await visit('', 0);
  return entries;
}

export function pending(db: DatabaseSync): string | null {
  if (db.prepare("SELECT 1 FROM setting WHERE key='restore'").get()) return '恢复待确认';
  if (db.prepare("SELECT 1 FROM outbox WHERE state != 'sent'").get()) return '未交付或投递未知';
  if (db.prepare("SELECT 1 FROM message WHERE state IN ('processing','unverified')").get()) return '消息仍待核实';
  if (db.prepare(`SELECT 1 FROM run WHERE state != 'ended' OR exit_kind='lost'
    OR (capture_result_json IS NULL AND (NOT json_valid(snapshot_json)
      OR json_type(snapshot_json, '$.output_capture') IS NOT NULL))
    OR (capture_result_json IS NOT NULL AND (NOT json_valid(capture_result_json)
      OR coalesce(json_extract(capture_result_json, '$.disposition'),'') NOT IN ('adopted','not_adopted')))`).get()) {
    return '执行在途或输出未确认';
  }
  return null;
}

export async function sealCopy(data: string, root: string, name: string, version: string | null): Promise<Seal> {
  const scope = scopeOf(data, root);
  const daily = version === null;
  const entries = await inventory(root, name, daily);
  const path = join(root, name);
  if (daily) {
    const report = JSON.parse(readFileSync(join(path, 'backup.json'), 'utf8'));
    check(report.tool === 'backup' && report.runs_incomplete.length === 0 &&
      report.runs_files === entries.filter(e => e.digest && e.path.startsWith('runs/')).length &&
      report.ledger_bytes === statSync(join(path, 'ledger.db')).size, '日备清单不全');
    check(entries.every(e => !e.path || ['.tycho-backup', 'backup.json', 'ledger.db', 'runs', 'snapshot-objects', 'wikis']
      .includes(e.path.split('/')[0])), '夹带未知文件');
  }
  const url = pathToFileURL(daily ? join(path, 'ledger.db') : path);
  url.searchParams.set('immutable', '1');
  using db = new DatabaseSync(url, { readOnly: true });
  check(Number(db.prepare("SELECT value_json FROM setting WHERE key='schema_version'").get()?.value_json) === SCHEMA_VERSION,
    '旧版账本不轮换');
  // The publisher already validated SQLite integrity, Git refs and every frozen object.
  const payload = entries.filter(e => e.path !== 'backup.json' && e.path !== '.tycho-backup');
  const shared = daily || !lstatSync(join(root, 'snapshot-objects'), { throwIfNoEntry: false })
    ? [] : await inventory(root, 'snapshot-objects', true);
  check(shared.slice(1).every(e => e.path === e.digest), '升级副本配套对象损坏');
  for (const e of entries) {
    if (e.path.startsWith('snapshot-objects/')) check(e.digest === e.path.slice('snapshot-objects/'.length), '日备对象损坏');
  }
  const recovery = hash([version, payload.map(e => [e.path, e.digest])]);
  return { scope, name, version, entries, recovery, shared, hold: pending(db) };
}

// Check open files of the local service user, including readers outside the Host.
// An uninspectable process owned by this user prevents removal.
export function requireIdle(entries: Entry[]) {
  const ids = new Set(entries.map(e => e.id));
  for (const pid of readdirSync('/proc').filter(n => /^\d+$/.test(n))) {
    const dir = join('/proc', pid, 'fd');
    try {
      if (statSync(join('/proc', pid)).uid !== process.getuid!() || !isAlive(Number(pid))) continue;
      for (const fd of readdirSync(dir)) {
        const st = statSync(join(dir, fd), { bigint: true, throwIfNoEntry: false });
        if (st) check(!ids.has(st.dev + ':' + st.ino), '副本正在使用');
      }
    } catch (err) {
      // A zombie may still have an entry in /proc but has already released every fd.
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT' && isAlive(Number(pid))) throw err;
    }
  }
}
