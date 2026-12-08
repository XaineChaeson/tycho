// Node Pools (docs/design/node-pools.md): vendor-neutral compute pool identifiers,
// labels, transport kinds, and pool-scoped logical login ids.
import { compareVersions, versionOf } from './version.ts';
import type { NodeReleaseReport } from './node-protocol.ts';
import type { Tier } from './adapter-types.ts';

export const POOL_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const POOL_LABEL_RE = /^[a-z0-9][a-z0-9._:/-]{0,47}$/;
export const POOL_LABELS_MAX = 24;
export const POOL_EXTERNAL_ID_MAX = 200;
export const POOL_NAME_MAX = 80;
export const POOL_DESC_MAX = 400;

export const NODE_TRANSPORTS = ['direct', 'ssh_bridge'] as const;
export type NodeTransport = (typeof NODE_TRANSPORTS)[number];
export const isNodeTransport = (value: unknown): value is NodeTransport =>
  typeof value === 'string' && (NODE_TRANSPORTS as readonly string[]).includes(value);

const POOL_LOGIN_PREFIX = 'pool:';

export function poolLoginId(poolId: string, executor: string): string {
  return `${POOL_LOGIN_PREFIX}${poolId}:${executor}`;
}

export function parsePoolLoginId(loginId: string): { poolId: string; executor: string } | null {
  if (!loginId.startsWith(POOL_LOGIN_PREFIX)) return null;
  const rest = loginId.slice(POOL_LOGIN_PREFIX.length);
  const sep = rest.indexOf(':');
  if (sep <= 0 || sep === rest.length - 1) return null;
  const poolId = rest.slice(0, sep);
  const executor = rest.slice(sep + 1);
  if (!POOL_ID_RE.test(poolId) || !/^[a-z0-9._-]+$/i.test(executor)) return null;
  return { poolId, executor };
}

export function isPoolLoginId(loginId: string): boolean {
  return parsePoolLoginId(loginId) !== null;
}

export function normalizePoolId(raw: string): string {
  return raw.trim().toLowerCase();
}

export function normalizeLabels(raw: readonly string[] | null | undefined): string[] {
  if (!raw || raw.length === 0) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const clean = item.trim().toLowerCase();
    if (!clean || seen.has(clean)) continue;
    if (!POOL_LABEL_RE.test(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= POOL_LABELS_MAX) break;
  }
  return out;
}

export function normalizeExternalId(raw: string | null | undefined): string | null {
  if (raw === undefined || raw === null) return null;
  const clean = raw.trim();
  if (!clean) return null;
  if (/[\u0000-\u001f\u007f]/.test(clean)) return null;
  return clean.slice(0, POOL_EXTERNAL_ID_MAX);
}

export function matchesLabels(nodeLabels: readonly string[] | undefined, required: readonly string[] | undefined): boolean {
  if (!required || required.length === 0) return true;
  if (!nodeLabels || nodeLabels.length === 0) return false;
  const have = new Set(nodeLabels.map((label) => label.toLowerCase()));
  return required.every((label) => have.has(label.toLowerCase()));
}

export interface NodePoolRecord {
  id: string;
  name: string;
  description: string | null;
  projectIds: string[] | null;
  maxNodes: number | null;
  trustLocalExecutors: string[];
  tierDefaults: Record<string, Record<string, Tier>>;
  tokenPrefix: string | null;
  tokenExpiresAt: string | null;
  hasToken: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface PoolVersionFacts {
  left_at?: string | null;
  drain_at?: string | null;
  connected: boolean;
  auto_update?: boolean | null;
  release?: NodeReleaseReport | null;
  protocol_mismatch?: boolean;
}

export type PoolVersionState =
  | 'inactive'
  | 'unreported'
  | 'synced'
  | 'check'
  | 'failed'
  | 'protocol_mismatch'
  | 'behind_compat'
  | 'waiting'
  | 'pending'
  | null;

// A checkout reports only major.minor. Its series orders against other series, but
// cannot establish patch order against a packaged build of the same series.
function behindHost(node: string, host: string): boolean {
  const series = /^(\d+\.\d+)$/;
  const shortNode = series.test(node);
  const shortHost = series.test(host);
  if (shortNode || shortHost) {
    const nodeSeries = /^(\d+\.\d+)(?:\.|$)/.exec(node)?.[1];
    const hostSeries = /^(\d+\.\d+)(?:\.|$)/.exec(host)?.[1];
    return !!nodeSeries && !!hostSeries && compareVersions(`${nodeSeries}.0`, `${hostSeries}.0`) < 0;
  }
  return versionOf(node) === node && versionOf(host) === host && compareVersions(node, host) < 0;
}

export function poolMemberVersion(node: PoolVersionFacts, host: string | null | undefined): PoolVersionState {
  if (node.left_at != null) return null;
  if (node.drain_at != null) return 'inactive';
  // A client speaking another NODE_PROTOCOL is refused with HTTP 426 before poll marks it
  // connected, so check protocol mismatch before falling back to `inactive`.
  if (node.protocol_mismatch === true) return 'protocol_mismatch';
  if (!node.connected) return 'inactive';
  const release = node.release;
  if (!release?.version) return 'unreported';
  if (host === release.version) return 'synced';
  if (!host || !behindHost(release.version, host)) return 'check';
  const progress = release.upgrade?.target === host ? release.upgrade.state : null;
  if (progress === 'failed') return 'failed';
  if (node.auto_update === false) return 'behind_compat';
  if (node.auto_update !== true) return 'check';
  return progress === 'waiting' ? 'waiting' : 'pending';
}

export const poolVersionNeedsAction = (state: PoolVersionState) =>
  state === 'failed' || state === 'protocol_mismatch';

export function poolVersionCounts(states: readonly PoolVersionState[]) {
  return {
    outdated_nodes: states.filter(poolVersionNeedsAction).length,
    unreported_nodes: states.filter(state => state === 'unreported').length,
  };
}

export const poolStatusTone = (pool: { online_nodes: number; queued_tasks: number }): 'success' | 'waiting' | 'ended' =>
  pool.online_nodes > 0 ? 'success' : pool.queued_tasks > 0 ? 'waiting' : 'ended';

export interface UnfinishedTaskRef {
  task_id: string;
  title: string;
  state: string;
  project_id: string | null;
}

// Non-ended tasks excluding actively running ones (already reflected in `active_runs`).
// Never use this for `retire_pool_node` safety gates, which must block on `running` tasks too.
export function pendingUnfinishedTasks<T extends { state: string }>(tasks: readonly T[] | null | undefined): T[] {
  if (!tasks || tasks.length === 0) return [];
  return tasks.filter((task) => task.state !== 'running');
}

export function poolIsEmpty(pool: {
  total_nodes: number;
  queued_tasks: number;
  compute?: { instances: number; destroyed: number; needs_verification: number; open_operations: number };
}): boolean {
  return pool.total_nodes === 0 && pool.queued_tasks === 0 && (!pool.compute || (
    pool.compute.instances === pool.compute.destroyed &&
    pool.compute.needs_verification === 0 && pool.compute.open_operations === 0
  ));
}
