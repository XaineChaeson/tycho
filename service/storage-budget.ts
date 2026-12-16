// One machine and one observation per calculation. A matching digest proves content only.
const destinations = {
  package: 'data', backup: 'upgrade', daily: 'daily', unpack: 'versions',
  migration: 'data', writes: 'data', verify: 'data', restore: 'data',
} as const;
type Cost = keyof typeof destinations;
const costs = Object.keys(destinations) as Cost[];
const roles = [...new Set<string>(Object.values(destinations)), 'output', 'worktree', 'cache', 'release'];
const kinds = ['ledger', 'daily', 'upgrade', 'retry', 'migration', 'release', 'cache', 'worktree', 'output', 'archive', 'objects'] as const;
type Kind = typeof kinds[number];
const holds = ['active', 'handoff', 'unuploaded', 'rollback', 'unique', 'policy', 'dependent'] as const;
type Reason = typeof holds[number] | 'linked' | 'current' | 'unverified' | 'recovery' | 'delivery_unknown';
type Coverage = 'same_disk' | 'other_volume' | 'unproven';
type Row = Record<string, unknown>;
export interface StorageVolume {
  device: string;
  roles: string[];
  total: number | null;
  reserved: number | null;
  available: number | null;
  fault?: 'permission' | 'readonly' | 'unknown' | 'changed' | 'missing';
}
export interface StorageFile {
  device: string;
  ino: string | null;
  kind: Kind;
  size: number | null;
  allocated: number | null;
  linked?: boolean;
  point?: string;
  version?: string;
}
export interface StorageSample {
  at: number;
  volumes: StorageVolume[];
  files: StorageFile[];
  incomplete?: boolean;
  truncated?: boolean;
}
function check(ok: unknown): asserts ok {
  if (!ok) throw new Error('空间样本格式不正确');
}
function record(value: unknown): Row {
  check(value && typeof value === 'object' && !Array.isArray(value));
  return value as Row;
}
function token(value: unknown) {
  check(typeof value === 'string' && /^[1-9]\d{0,19}$/.test(value));
  return value;
}
function choice<T extends string>(values: readonly T[], value: unknown): T {
  check(typeof value === 'string' && values.includes(value as T));
  return value as T;
}
function bytes(value: unknown) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}
function sum(values: (number | null)[]) {
  let total = 0;
  for (const value of values) {
    if (value === null) return null;
    total += value;
    if (!Number.isSafeInteger(total)) return null;
  }
  return total;
}
function content(row: Row) {
  const size = bytes(row.size);
  return size && typeof row.sha256 === 'string' && /^[0-9a-f]{64}$/.test(row.sha256) ? size + '/' + row.sha256 : null;
}
const isPoint = (kind: Kind) => ['daily', 'upgrade', 'retry', 'migration'].includes(kind);

function evidence(file: Row) {
  const kind = choice(kinds, file.kind);
  const reasons = new Set<Reason>();
  if (file.reasons !== undefined) {
    check(Array.isArray(file.reasons) && file.reasons.length <= holds.length);
    for (const reason of file.reasons) reasons.add(choice(holds, reason));
  }
  if (file.linked || !file.ino) reasons.add('linked');
  if (kind === 'ledger') reasons.add('current');
  if (isPoint(kind) || kind === 'objects') reasons.add('recovery');
  if (kind === 'output' || kind === 'worktree') reasons.add('delivery_unknown');
  reasons.add('unverified');
  const point = typeof file.point === 'string' && /^\d{4}-\d\d-\d\d(?:T\d\d:\d\d:\d\d\.\d{3}Z)?$/.test(file.point)
    && Number.isFinite(Date.parse(file.point)) && new Date(file.point).toISOString().startsWith(file.point) ? file.point : null;
  const version = typeof file.version === 'string' && /^\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(file.version) ? file.version : null;
  return { kind, point, version, reasons };
}
type Evidence = ReturnType<typeof evidence>;
interface Physical {
  size: number | null;
  allocated: number | null;
  digest: string | null;
  names: Evidence[];
}
function diskOf(row: Row) {
  check(Array.isArray(row.roles) && row.roles.length <= roles.length);
  const fault = row.fault === undefined ? undefined : choice(['permission', 'readonly', 'unknown', 'changed', 'missing'] as const, row.fault);
  return {
    device: token(row.device), roles: row.roles.map(role => choice(roles, role)),
    available: bytes(row.available), total: bytes(row.total), reserved: bytes(row.reserved),
    files: new Map<string, Physical>(), fault,
  };
}
type Disk = ReturnType<typeof diskOf>;

type Locations = Map<string, Map<string, Set<string>>>;
function inventory(sample: Row, disks: Map<string, Disk>) {
  const locations: Locations = new Map();
  function note(key: string | null, device: string, id: string) {
    if (!key) return;
    if (!locations.has(key)) locations.set(key, new Map());
    const copies = locations.get(key)!;
    if (!copies.has(device)) copies.set(device, new Set());
    copies.get(device)!.add(id);
  }
  check(Array.isArray(sample.files) && sample.files.length <= 2048);
  let remaining = 2048;
  for (const [i, raw] of sample.files.entries()) {
    const file = record(raw);
    const disk = disks.get(token(file.device));
    check(disk);
    const name = evidence(file);
    const id = file.ino == null ? '?' + i : token(file.ino);
    const allocated = file.ino == null ? null : bytes(file.allocated);
    const size = bytes(file.size);
    const digest = content(file);
    const prior = disk.files.get(id);
    if (prior) {
      if (prior.size !== size || prior.allocated !== allocated || prior.digest !== digest) disk.fault = 'changed';
      prior.names.push(name);
    } else disk.files.set(id, { size, allocated, digest, names: [name] });
    if (isPoint(name.kind) && file.ino != null) note(digest, disk.device, id);
    if (file.members !== undefined) {
      check(name.kind === 'archive' && Array.isArray(file.members) && (remaining -= file.members.length) >= 0);
      // Members are logical evidence, never independent allocations or verified recovery chains.
      if (file.ino != null) for (const member of file.members) note(content(record(member)), disk.device, id);
    }
  }
  return locations;
}

function preview(disk: Disk, locations: Locations, reliable: boolean, used: number | null) {
  const byKind: Partial<Record<Kind | 'shared', number | null>> = {};
  const points = [];
  const seen = new Set<string>();
  const duplicates: number[] = [];
  let complete = reliable;
  for (const physical of disk.files.values()) {
    const { names, digest, allocated, size } = physical;
    const bucket = names.length > 1 ? 'shared' : names[0]!.kind;
    byKind[bucket] = reliable ? sum([Object.hasOwn(byKind, bucket) ? byKind[bucket]! : 0, allocated]) : null;
    const reasons = new Set(names.flatMap(n => [...n.reasons]));
    if (names.length > 1) reasons.add('linked');
    let coverage: Coverage = 'unproven';
    const recovery = names.some(n => isPoint(n.kind));
    if (recovery && (!digest || allocated === null)) complete = false;
    if (reliable && digest && recovery && allocated !== null) {
      if (seen.has(digest)) duplicates.push(size!);
      seen.add(digest);
      const copies = locations.get(digest);
      if (copies && copies.size > 1) coverage = 'other_volume';
      else if (copies && (copies.get(disk.device)?.size ?? 0) > 1) coverage = 'same_disk';
    }
    for (const { kind, point, version } of names) {
      points.push({ kind, point, version, reasons: [...reasons], coverage });
    }
  }
  const allocated = reliable ? sum(Object.values(byKind)) : null;
  return {
    byKind, allocated, points, overlap: complete ? sum(duplicates) : null,
    unattributed: used !== null && allocated !== null && used >= allocated ? used - allocated : null,
    reclaimable: null, nextCleanup: null,
  };
}

export function storageBudget(input: unknown, estimates: unknown, now: number) {
  const sample = record(input);
  const plan = record(estimates);
  check(Array.isArray(sample.volumes) && sample.volumes.length > 0 && sample.volumes.length <= 16);
  const disks = new Map<string, Disk>();
  const assigned = new Set<string>();
  for (const raw of sample.volumes) {
    const disk = diskOf(record(raw));
    check(!disks.has(disk.device));
    disks.set(disk.device, disk);
    for (const role of disk.roles) {
      check(!assigned.has(role));
      assigned.add(role);
    }
  }
  const locations = inventory(sample, disks);
  const at = bytes(sample.at);
  const stale = at === null || at > now || now - at > 120_000;
  const incomplete = sample.incomplete !== undefined && sample.incomplete !== false;
  const truncated = sample.truncated !== undefined && sample.truncated !== false;
  const target = (key: Cost) => key === 'package' && assigned.has('release') ? 'release' : destinations[key];
  const missing = costs.filter(key => bytes(plan[key]) === null || (plan[key] !== 0 && !assigned.has(target(key))));
  const readings = [...disks.values()].map(disk => {
    const free = sum([disk.available, disk.reserved]);
    const used = disk.total && free !== null && disk.total >= free ? disk.total - free : null;
    const known = sum([...disk.files.values()].map(f => f.allocated ?? 0));
    if (used === null || known === null || known > used) disk.fault ??= 'changed';
    return { disk, used };
  });
  const reliable = !stale && !incomplete && readings.every(({ disk }) => !disk.fault);
  const volumes = readings.map(({ disk, used }) => {
    const { roles, fault, total, reserved, available } = disk;
    const readable = !stale && !incomplete && !fault;
    const cost = (key: Cost) => roles.includes(target(key)) ? bytes(plan[key]) : 0;
    const upgrade = sum([cost('package'), cost('backup'), cost('daily'), cost('writes'), cost('unpack'), cost('migration')]);
    const verification = sum([upgrade, cost('verify')]);
    const rollback = sum([upgrade, cost('restore')]);
    const peak = !missing.length && verification !== null && rollback !== null ? Math.max(verification, rollback) : null;
    const shortfall = readable && !truncated && peak !== null ? Math.max(0, peak - available!) : null;
    return {
      roles, fault, total, reserved: readable ? reserved : null, available: readable ? available : null,
      used: readable ? used : null, upgrade, verification, rollback, peak, shortfall,
      ...preview(disk, locations, reliable && !truncated, used),
    };
  });
  const status = volumes.some(v => v.shortfall) ? 'short' : volumes.some(v => v.shortfall === null) ? 'unknown' : 'estimated';
  const advice = status === 'short' ? '先给有缺口的盘扩容，或调整备份位置后重新核对。保留原回退链。'
    : status === 'unknown' ? '核对目录权限、盘点时间和缺少的预算项，再重新估算。' : '安装前重新核对可用空间。估算不预留空间。';
  return { at, stale, incomplete, truncated, missing, status, advice, volumes };
}
