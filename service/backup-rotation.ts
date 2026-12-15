// Rotation is a consequence of a successful publication only. No path supplied by
// a report, deployment attempt or preview is ever used as a deletion target.
import { randomUUID } from 'node:crypto';
import { appendFileSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync,
  rmdirSync, statfsSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { check, externalProof, hash, inventory, pending, requireIdle, scopeOf, validateEntry, type Entry, type Seal } from './backup-evidence.ts';
import { acquireLock } from './lock.ts';
import { handoffReceipt, readReleaseIntent } from './releases.ts';

export const UPGRADE_COPIES = 3;
const upgradeName = /^ledger-pre-upgrade-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z-v\d+\.\d+\.\d+\.db$/;
const staged = '.retiring';

type Policy = { kind: 'daily'; cutoff: string; next: string; keepDays: number; isDay(name: string): boolean }
  | { kind: 'upgrade'; next: null };
interface Options {
  data: string;
  root: string;
  policy: Policy;
  fresh: Seal;
  allowed(): boolean;
  log(line: string): void;
  beforeRemove?: (path: string) => Promise<void>;
  afterPark?: () => void;
}

function bytes(entries: Entry[]) {
  return entries.reduce((sum, entry) => sum + entry.allocated, 0);
}

function available(path: string) {
  const { bavail, bsize } = statfsSync(path, { bigint: true });
  return Number(bavail * bsize);
}

function real(file: string) {
  return lstatSync(file, { throwIfNoEntry: false }) !== undefined;
}

function save(file: string, value: unknown) {
  const part = file + '.' + randomUUID();
  writeFileSync(part, JSON.stringify(value), { flag: 'wx', flush: true, mode: 0o600 });
  renameSync(part, file);
}

function load<T>(file: string): T {
  validateEntry(file, false);
  return JSON.parse(readFileSync(file, 'utf8'));
}

function handoff(data: string) {
  const file = join(data, 'release-intent.json');
  if (!real(file)) return null;
  validateEntry(file, false);
  const intent = readReleaseIntent(data);
  check(intent?.handoff && intent.handoff.data_dir === resolve(data) && handoffReceipt(intent)?.ok, '升级交接尚未核清');
  return intent;
}

// A deployment can be waiting to launch before the Host handoff even exists.
// Only compare references here. Nothing in a promotion record is a path to remove.
function checkPromotion(data: string, candidate: string) {
  const parent = join(data, 'host-updates');
  const dir = join(parent, 'promotion');
  if (!real(parent)) return;
  validateEntry(parent, true);
  if (!real(dir)) return;
  validateEntry(dir, true);
  for (const file of readdirSync(dir)) {
    check(!file.endsWith('.tmp'), '发布记录正在写入');
    if (file !== 'active.json' && !file.endsWith('.attempt.json')) continue;
    const record = load<{ backup: string; auth: { target: string } }>(join(dir, file));
    check(record.auth?.target === data && typeof record.backup === 'string' && resolve(record.backup) === record.backup,
      '发布尝试归属不明');
    check(record.backup !== candidate, '发布尝试仍引用这份副本');
  }
}

function inspect(root: string, name: string, entries: Entry[]) {
  for (const entry of entries) {
    const path = join(root, name, entry.path);
    const { id, stamp } = validateEntry(path, entry.digest === null);
    check(id === entry.id && stamp === entry.stamp, '清单中的文件或权限已变');
  }
}

function sameEntries(actual: Entry[], seal: Seal, parked: boolean) {
  // An interrupted deletion only leaves a prefix, in the original traversal order.
  check(actual.length <= seal.entries.length && hash(actual) === hash(parked ? seal.entries.slice(0, actual.length) : seal.entries),
    '清单摘要、文件身份或配套内容变化');
}

export function rotationBudget(allocated: number, reclaimable: number, budget: number | null) {
  check([allocated, reclaimable, budget ?? 0].every(n => Number.isSafeInteger(n) && n >= 0) && reclaimable <= allocated, '容量读数无效');
  const retained = allocated - reclaimable;
  return { allocated, reclaimable, retained, budget, excess: budget === null ? null : Math.max(0, retained - budget) };
}

export async function rotatePublished(options: Options) {
  const { data, root, fresh, policy, allowed, log } = options;
  const daily = policy.kind === 'daily';
  const dir = join(data, 'backup-rotation');
  const scope = scopeOf(data, root);
  check(scope === fresh.scope && daily === (fresh.version === null), '机器或目录已变化');
  mkdirSync(dir, { mode: 0o700, recursive: true });
  validateEntry(dir, true);
  const unlock = acquireLock(join(dir, 'rotation.lock'), log);
  try {
    const batch = randomUUID();
    const audit = (detail: object) => {
      const file = join(dir, 'audit.jsonl');
      if (real(file)) validateEntry(file, false);
      appendFileSync(file, JSON.stringify({ at: new Date().toISOString(), batch, scope, kind: policy.kind, ...detail }) + '\n',
        { flush: true, mode: 0o600 });
    };
    const receipt = (name: string) => join(dir, hash([scope, name]) + '.json');
    const read = (name: string) => {
      check(real(receipt(name)), '没有本机发布凭据');
      const seal = load<Seal>(receipt(name));
      check(seal.scope === scope && seal.name === name && Array.isArray(seal.entries), '发布凭据不符');
      return seal;
    };
    const list = () => readdirSync(root).sort().reverse();
    let names = list();
    const valid = (name: string) => daily ? policy.isDay(name) : upgradeName.test(name);
    const formal = names.filter(valid);
    const oldName = (n: string) => n.endsWith(staged) ? n.slice(0, -staged.length) : n;
    const items = names.filter(n => valid(oldName(n)));
    const rule = daily ? { cutoff: policy.cutoff, keepDays: policy.keepDays } : { keep: UPGRADE_COPIES };
    check(valid(fresh.name), '本次发布名称无效');
    inspect(root, fresh.name, fresh.entries);
    // Shared object identities are only needed during this publication.
    const published = { ...fresh, shared: [] };
    save(receipt(fresh.name), published);

    let reason: string | null = fresh.hold;
    let pin: string | undefined;
    let intentDigest: string | undefined;
    try {
      const intent = handoff(data);
      intentDigest = hash(intent);
      const backup = intent?.handoff?.backup;
      if (backup) {
        pin = basename(backup.file);
        if (!daily) {
          check(valid(pin) && join(root, pin) === backup.file && formal.includes(pin), '交接引用无法定位');
          const proof = read(pin);
          check(proof.version === intent?.handoff?.from && proof.entries[0].digest === backup.sha256, '交接依据不符');
          sameEntries(await inventory(root, pin, false), proof, false);
          // Only a matching, successful terminal receipt can clear a publication for a future pass.
          save(receipt(pin) + '.settled', { seal: hash(proof), attempt: intent?.attempt_id });
        }
      }
      check(allowed(), '授权已变或服务暂停');
      check(formal[0] === fresh.name && !names.some(n => /\.(partial|old)$/.test(n)), '有更新的副本或备份仍在交接');
    } catch (err) { reason = String(err); }

    const held = () => real(join(data, 'backup-rotation.hold'));
    const paused = held();
    let planned = false;
    let externalUnknown = 0;
    let estimated = 0;
    const guard = (planning = false) => {
      check(allowed() && (planning || (!paused && !held())), '授权已变或服务暂停');
      check(scopeOf(data, root) === scope && hash(list()) === hash(names), '目录清单或挂载已变');
      check(hash(handoff(data)) === intentDigest && hash(read(fresh.name)) === hash(published), '交接或保留凭据已变');
      using live = new DatabaseSync(join(data, 'ledger.db'), { readOnly: true });
      const blocked = pending(live);
      check(!blocked, blocked ?? '');
      inspect(root, fresh.name, fresh.entries);
      inspect(root, 'snapshot-objects', fresh.shared);
      if (!daily) {
        for (const other of formal.slice(1, UPGRADE_COPIES)) inspect(root, other, read(other).entries);
      }
    };

    for (const item of items) {
      const name = oldName(item);
      const parked = name !== item;
      const path = join(root, name);
      const target = path + staged;
      const info = { name, retainedBy: fresh.name, rule, next: policy.next };
      const keep = (why: string) => audit({ ...info, action: 'keep', reason: why });
      if (name === fresh.name) { keep(reason ?? '最新发布'); continue; }
      if (daily ? name >= policy.cutoff : formal.filter(n => n > name).length < UPGRADE_COPIES) {
        keep(daily ? '保留期内，含边界日' : '最近三份');
        continue;
      }
      if (reason || pin === name) { keep(reason ?? '当前回退引用'); continue; }
      try {
        const seal = read(name);
        const digest = hash(seal);
        check(!seal.hold, seal.hold ?? '');
        check(seal.version === fresh.version && seal.recovery === fresh.recovery, '唯一内容、配套或原版回退点');
        const settled = receipt(name) + '.settled';
        const verifyReceipt = () => {
          check(hash(read(name)) === digest, '发布凭据变化');
          if (!daily) {
            checkPromotion(data, path);
            check(real(settled) && load<{ seal: string }>(settled).seal === digest, '缺少已完成交接的回执');
            check(!['-wal', '-shm', '-journal'].some(s => real(path + s) || real(join(root, fresh.name) + s)), '账本有旁文件');
          }
        };
        verifyReceipt();
        const journal = receipt(name) + '.intent';
        check(!parked || (!real(path) && load<{ digest: string }>(journal).digest === digest), '中断意图不符');
        check(parked || !real(target), '暂存位置被占用');
        const actual = await inventory(root, item, daily);
        sameEntries(actual, seal, parked);
        const estimate = bytes(actual);
        guard(true);
        requireIdle(actual);
        let proof: string;
        try { proof = externalProof(dir, digest); }
        catch {
          audit({ ...info, action: 'preview', digest, reason: '外部同步或交付未核实', estimate: null });
          externalUnknown++;
          continue;
        }
        const recheck = () => {
          check(allowed() && !held(), '授权已变或服务暂停');
          check(externalProof(dir, digest) === proof, '外部回执已变');
        };
        if (paused || held()) {
          audit({ ...info, action: 'preview', digest, reason: '暂停轮换', estimate });
          estimated += estimate;
          continue;
        }
        audit({ ...info, action: 'plan', digest, proof, estimate, resume: parked });
        planned = true;
        if (!parked) save(journal, { digest, batch });
        await options.beforeRemove?.(path);
        sameEntries(await inventory(root, fresh.name, daily), fresh, false);
        if (fresh.shared.length) check(hash(await inventory(root, 'snapshot-objects', true)) === hash(fresh.shared), '配套对象已变');
        check(hash(await inventory(root, item, daily)) === hash(actual), '执行前清单已变');
        guard();
        verifyReceipt();
        requireIdle(actual);
        const before = available(root);
        check(before > 0 && Number.isSafeInteger(before), '盘上没有可确认的审计空间');
        recheck();
        if (!parked) {
          renameSync(path, target);
          names = names.map(n => n === name ? name + staged : n).sort().reverse();
          options.afterPark?.();
        }
        check(hash(await inventory(root, name + staged, daily)) === hash(actual), '暂存后清单变化');
        guard();
        verifyReceipt();
        requireIdle(actual);
        recheck();
        audit({ ...info, action: 'commit', digest, estimate });
        // Never recurse through a name supplied by the filesystem after the last check.
        for (const entry of [...actual].reverse()) {
          inspect(root, name + staged, [entry]);
          const file = join(target, entry.path);
          recheck();
          if (entry.digest === null) rmdirSync(file);
          else unlinkSync(file);
        }
        names = names.filter(n => n !== name + staged);
        guard();
        check(!real(target) && !real(path), '复扫发现同名文件');
        const delta = available(root) - before;
        audit({ ...info, action: 'removed', digest, estimate, unlinked: bytes(actual), availableDelta: delta,
          difference: delta - estimate, rescan: true });
        save(receipt(name), { removed: digest, batch });
      } catch (err) {
        audit({ ...info, action: 'held', reason: String(err) });
        log('过期备份 ' + name + ' 删不掉，保留待核实：' + String(err));
        if (!real(path) || real(target)) break;
      }
    }
    const remaining = list().filter(n => valid(oldName(n)));
    let allocated: number | null = 0;
    for (const name of remaining) {
      try {
        const { entries } = read(name);
        inspect(root, name, entries);
        allocated += bytes(entries);
      } catch { allocated = null; break; }
    }
    const result = { action: 'rescan', remaining, next: policy.next, rule, externalUnknown,
      preview: !planned && (paused || externalUnknown > 0 || estimated > 0),
      capacity: allocated === null ? null : rotationBudget(allocated, estimated, null) };
    audit(result);
    save(join(dir, policy.kind + '-latest.json'), { at: new Date().toISOString(), batch, ...result });
  } finally { unlock(); }
}
