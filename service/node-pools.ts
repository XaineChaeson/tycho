import { isTierId, type ResolvedLoginTiers } from '../shared/tiers.ts';
// Node Pools ledger operations (docs/design/node-pools.md):
// CRUD for vendor-neutral compute pools, rotatable scoped enrollment tokens,
// synthesized pool-local logins (zero per-pod machine_login sprawl), and
// objective node activity / unfinished-task observation for safe explicit retirement.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Tier } from '../adapters/types.ts';
import type { Login } from '../runner/snapshot.ts';
import type { ProviderBinding } from '../shared/compute-provider.ts';
import { isComputePoolError } from '../shared/compute-provider.ts';
import {
  POOL_DESC_MAX,
  POOL_ID_RE,
  POOL_NAME_MAX,
  normalizePoolId,
  poolLoginId,
  type NodePoolRecord,
  type UnfinishedTaskRef,
} from '../shared/node-pools.ts';
import { parseProviderBinding, serializeProviderBinding } from './compute-provider-factory.ts';
import { describeBinding } from './compute-providers.ts';
import type { Ctx, Db } from './db.ts';
import { nowIso, writeChange } from './db.ts';
import { InputError } from './errors.ts';
import { ulid } from './ids.ts';
import { MACHINE_POOL_RETIRED_ACTION } from './machine-retention.ts';

interface NodePoolRow {
  id: string;
  created_at: string;
  updated_at: string;
  name: string;
  description: string | null;
  project_ids_json: string | null;
  max_nodes: number | null;
  trust_local_executors_json: string | null;
  tier_defaults_json: string | null;
  token_hash: string | null;
  token_prefix: string | null;
  token_expires_at: string | null;
  provider_binding_json: string | null;
}

export type PoolTierDefaultsPatch = Record<string, Record<string, Tier | null>> | null;

export interface CreateNodePoolInput {
  id: string;
  name: string;
  description?: string | null;
  project_ids?: readonly string[] | null;
  max_nodes?: number | null;
  trust_local_executors?: readonly string[] | null;
  tier_defaults?: PoolTierDefaultsPatch;
  token_ttl_ms?: number | null;
  provider_binding?: ProviderBinding | null;
}

export interface UpdateNodePoolInput {
  name?: string;
  description?: string | null;
  project_ids?: readonly string[] | null;
  max_nodes?: number | null;
  trust_local_executors?: readonly string[] | null;
  tier_defaults?: PoolTierDefaultsPatch;
  provider_binding?: ProviderBinding | null;
}

const TOKEN_PREFIX = 'typ_';
const hashToken = (token: string): string => createHash('sha256').update(token).digest('hex');

export function mintPoolToken(): { token: string; hash: string; prefix: string } {
  const token = `${TOKEN_PREFIX}${randomBytes(24).toString('hex')}`;
  return { token, hash: hashToken(token), prefix: token.slice(0, 12) };
}

export function verifyPoolTokenHash(token: string, expectedHash: string | null): boolean {
  if (!expectedHash) return false;
  const actual = Buffer.from(hashToken(token), 'hex');
  const expected = Buffer.from(expectedHash, 'hex');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function parseStringArray(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
  } catch {
    return [];
  }
}

function parseTierDefaults(raw: string | null): Record<string, Record<string, Tier>> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, Record<string, Tier>>;
    }
  } catch {
    // malformed fallback
  }
  return {};
}

function mergePoolDefaults(
  input: PoolTierDefaultsPatch | undefined,
  row?: NodePoolRow,
  checkTier?: (executor: string, tier: Tier) => string | undefined,
): string | null {
  if (input === null) return null;
  const defaults = parseTierDefaults(row?.tier_defaults_json ?? null);
  if (input !== undefined && (!input || typeof input !== 'object' || Array.isArray(input))) {
    throw new InputError('池默认档位须为对象或 null');
  }
  for (const [executor, tiers] of Object.entries(input ?? {})) {
    if (!/^[a-z][a-z0-9_-]*$/.test(executor) || executor === 'constructor') {
      throw new InputError('池默认档位的执行器或字典无效');
    }
    if (!tiers || typeof tiers !== 'object' || Array.isArray(tiers)) {
      throw new InputError('池默认档位的执行器或字典无效');
    }
    const branch: Record<string, Tier> = Object.hasOwn(defaults, executor) ? { ...defaults[executor]! } : {};
    for (const [tier, value] of Object.entries(tiers)) {
      if (!isTierId(tier)) throw new InputError('池默认档位须为有效的内容档位');
      if (value === null) {
        delete branch[tier];
        continue;
      }
      if (value?.kind !== 'content' || typeof value.text !== 'string') {
        throw new InputError('池默认档位须为有效的内容档位');
      }
      const held: Tier = { kind: 'content', text: value.text };
      const why = checkTier?.(executor, held);
      if (why) throw new InputError(`档位 ${tier}：${why}`);
      branch[tier] = held;
    }
    if (Object.keys(branch).length === 0) delete defaults[executor];
    else defaults[executor] = branch;
  }
  return Object.keys(defaults).length ? JSON.stringify(defaults) : null;
}

function poolOf(row: NodePoolRow): NodePoolRecord {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    projectIds: row.project_ids_json === null ? null : parseStringArray(row.project_ids_json),
    maxNodes: row.max_nodes,
    trustLocalExecutors: parseStringArray(row.trust_local_executors_json),
    tierDefaults: parseTierDefaults(row.tier_defaults_json),
    tokenPrefix: row.token_prefix,
    tokenExpiresAt: row.token_expires_at,
    hasToken: row.token_hash !== null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function checkPoolId(raw: unknown): string {
  if (typeof raw !== 'string') throw new InputError('算力池 ID 不能为空');
  const id = normalizePoolId(raw);
  if (!POOL_ID_RE.test(id)) {
    throw new InputError('算力池 ID 须由小写字母或数字开头，长度 1-64，仅含小写字母、数字、点、下划线和连字符');
  }
  return id;
}

function checkPoolName(raw: unknown): string {
  if (typeof raw !== 'string' || raw.trim() === '') throw new InputError('算力池名称不能为空');
  const name = raw.trim();
  if (name.length > POOL_NAME_MAX) throw new InputError(`算力池名称不能超过 ${POOL_NAME_MAX} 个字`);
  return name;
}

function checkDescription(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string') throw new InputError('算力池说明须为文字');
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  if (trimmed.length > POOL_DESC_MAX) throw new InputError(`算力池说明不能超过 ${POOL_DESC_MAX} 个字`);
  return trimmed;
}

function checkMaxNodes(raw: unknown): number | null {
  if (raw === undefined || raw === null || raw === '') return null;
  const num = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isInteger(num) || num < 1) throw new InputError('节点上限须为正整数，或留空表示不限');
  return num;
}

function checkStringList(raw: unknown, label: string): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new InputError(`${label}须为字符串数组`);
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') throw new InputError(`${label}须为字符串数组`);
    const clean = item.trim();
    if (clean && !out.includes(clean)) out.push(clean);
  }
  return out;
}

function checkProjectIds(db: Db, raw: unknown): string[] | null {
  if (raw === undefined || raw === null) return null;
  const ids = checkStringList(raw, '允许的项目列表');
  if (ids.length === 0) {
    throw new InputError('指定项目时请至少选择一个项目；如允许全部项目请传 null');
  }
  for (const pid of ids) {
    if (!db.get('SELECT 1 FROM project WHERE id = ?', pid)) {
      throw new InputError(`项目不存在：${pid}`);
    }
  }
  return ids;
}

function checkExecutors(raw: unknown, knownExecutors?: readonly string[]): string[] {
  const list = checkStringList(raw, '受信任的本地执行器列表').map((each) => each.toLowerCase());
  if (knownExecutors && knownExecutors.length > 0) {
    const allowed = new Set(knownExecutors.map((each) => each.toLowerCase()));
    const bad = list.filter((each) => !allowed.has(each));
    if (bad.length > 0) throw new InputError(`不认识的执行器：${bad.join('、')}（可选：${knownExecutors.join('、')}）`);
  }
  return list;
}

function checkTokenExpires(ttlMs: unknown, at: string): string | null {
  if (ttlMs === undefined || ttlMs === null || ttlMs === '') return null;
  const num = typeof ttlMs === 'number' ? ttlMs : Number(ttlMs);
  if (!Number.isFinite(num) || num <= 0) throw new InputError('接入凭据有效期须为正数毫秒，或留空表示长期有效');
  return new Date(Date.parse(at) + num).toISOString();
}

function checkProviderBinding(raw: unknown): { json: string | null; binding: ProviderBinding | null } {
  if (raw === undefined || raw === null) return { json: null, binding: null };
  try {
    const binding = parseProviderBinding(raw);
    return { json: serializeProviderBinding(binding), binding };
  } catch (error) {
    if (isComputePoolError(error)) {
      // Never echo raw `secretRef` or full input text into error messages.
      throw new InputError(`算力池提供方绑定无效：${error.message}`);
    }
    throw error;
  }
}

export function poolAllowedForProject(pool: NodePoolRecord, projectId: string | null): boolean {
  if (projectId === null) return false;
  return pool.projectIds === null || pool.projectIds.includes(projectId);
}

export function createNodePools(
  db: Db,
  write: <T>(fn: () => T) => T,
  options: {
    knownExecutors?: () => readonly string[];
    checkTier?: (executor: string, tier: Tier) => string | undefined;
    onDeletePool?: (poolId: string, removedLoginIds: ReadonlySet<string>) => void;
  } = {},
) {
  const loadRow = (id: string): NodePoolRow | undefined =>
    db.get<NodePoolRow>('SELECT * FROM node_pool WHERE id = ?', id);

  function listPools(): NodePoolRecord[] {
    return db.all<NodePoolRow>('SELECT * FROM node_pool ORDER BY created_at, id').map(poolOf);
  }

  function getPool(id: string): NodePoolRecord | undefined {
    const row = loadRow(id);
    return row ? poolOf(row) : undefined;
  }

  function getPoolTokenState(id: string): { pool: NodePoolRecord; tokenHash: string | null } | undefined {
    const row = loadRow(id);
    if (!row) return undefined;
    return { pool: poolOf(row), tokenHash: row.token_hash };
  }

  function getPoolProviderBindingRaw(id: string): string | null {
    return db.get<{ provider_binding_json: string | null }>('SELECT provider_binding_json FROM node_pool WHERE id = ?', id)
      ?.provider_binding_json ?? null;
  }

  function listProviderBindingsRaw(): Map<string, string | null> {
    const rows = db.all<{ id: string; provider_binding_json: string | null }>('SELECT id, provider_binding_json FROM node_pool');
    return new Map(rows.map((row) => [row.id, row.provider_binding_json]));
  }

  // Strictly read-only, constant-time check that `token` matches an active (non-revoked,
  // non-expired) pool enrollment token. Returns only a boolean so callers (such as pre-join
  // release download) can never inspect or leak cross-pool metadata.
  function hasValidPoolToken(token: string, nowMs = Date.now()): boolean {
    const trimmed = token.trim();
    if (!trimmed.startsWith(TOKEN_PREFIX) || trimmed.length < TOKEN_PREFIX.length + 16) return false;
    const rows = db.all<{ token_hash: string | null; token_expires_at: string | null }>(
      'SELECT token_hash, token_expires_at FROM node_pool WHERE token_hash IS NOT NULL',
    );
    let matched = false;
    for (const row of rows) {
      if (!verifyPoolTokenHash(trimmed, row.token_hash)) continue;
      if (row.token_expires_at !== null) {
        const expires = Date.parse(row.token_expires_at);
        if (!Number.isFinite(expires) || expires <= nowMs) continue;
      }
      matched = true;
    }
    return matched;
  }

  function createPool(input: CreateNodePoolInput, ctx: Ctx): { pool: NodePoolRecord; token: string } {
    return write(() => {
      const id = checkPoolId(input.id);
      if (loadRow(id)) throw new InputError(`算力池 ${id} 已经存在`);
      const name = checkPoolName(input.name);
      const description = checkDescription(input.description);
      const projectIds = checkProjectIds(db, input.project_ids);
      const maxNodes = checkMaxNodes(input.max_nodes);
      const trustLocal = checkExecutors(input.trust_local_executors, options.knownExecutors?.());
      const tiers = mergePoolDefaults(input.tier_defaults, undefined, options.checkTier);
      const providerBinding = checkProviderBinding(input.provider_binding);
      const at = nowIso();
      const minted = mintPoolToken();
      const expiresAt = checkTokenExpires(input.token_ttl_ms, at);
      db.run(
        `INSERT INTO node_pool (id, created_at, updated_at, name, description, project_ids_json, max_nodes, trust_local_executors_json, tier_defaults_json, token_hash, token_prefix, token_expires_at, provider_binding_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        at,
        at,
        name,
        description,
        projectIds === null ? null : JSON.stringify(projectIds),
        maxNodes,
        trustLocal.length > 0 ? JSON.stringify(trustLocal) : null,
        tiers,
        minted.hash,
        minted.prefix,
        expiresAt,
        providerBinding.json,
      );
      writeChange(db, 'node_pool.create', ctx, {}, {
        pool_id: id,
        name,
        project_ids: projectIds,
        max_nodes: maxNodes,
        trust_local_executors: trustLocal,
        ...(providerBinding.binding ? { provider: describeBinding(providerBinding.binding) } : {}),
      });
      return { pool: getPool(id)!, token: minted.token };
    });
  }

  function updatePool(id: string, patch: UpdateNodePoolInput, ctx: Ctx): NodePoolRecord {
    return write(() => {
      const existing = loadRow(id);
      if (!existing) throw new InputError(`算力池不存在：${id}`);
      const name = patch.name !== undefined ? checkPoolName(patch.name) : existing.name;
      const description = patch.description !== undefined ? checkDescription(patch.description) : existing.description;
      const projectIdsJson = patch.project_ids !== undefined
        ? (() => {
            const list = checkProjectIds(db, patch.project_ids);
            return list === null ? null : JSON.stringify(list);
          })()
        : existing.project_ids_json;
      const maxNodes = patch.max_nodes !== undefined ? checkMaxNodes(patch.max_nodes) : existing.max_nodes;
      const trustLocalJson = patch.trust_local_executors !== undefined
        ? (() => {
            const list = checkExecutors(patch.trust_local_executors, options.knownExecutors?.());
            return list.length > 0 ? JSON.stringify(list) : null;
          })()
        : existing.trust_local_executors_json;
      const tiers = mergePoolDefaults(patch.tier_defaults, existing, options.checkTier);
      const providerPatch = patch.provider_binding !== undefined ? checkProviderBinding(patch.provider_binding) : null;
      const providerBindingJson = providerPatch !== null ? providerPatch.json : existing.provider_binding_json;
      const at = nowIso();
      db.run(
        `UPDATE node_pool
         SET updated_at = ?, name = ?, description = ?, project_ids_json = ?, max_nodes = ?, trust_local_executors_json = ?, tier_defaults_json = ?, provider_binding_json = ?
         WHERE id = ?`,
        at,
        name,
        description,
        projectIdsJson,
        maxNodes,
        trustLocalJson,
        tiers,
        providerBindingJson,
        id,
      );
      writeChange(db, 'node_pool.update', ctx, {}, {
        pool_id: id,
        name,
        max_nodes: maxNodes,
        ...(providerPatch !== null ? { provider: describeBinding(providerPatch.binding) } : {}),
      });
      return getPool(id)!;
    });
  }

  function deletePool(id: string, ctx: Ctx): void {
    write(() => {
      const existing = loadRow(id);
      if (!existing) throw new InputError(`算力池不存在：${id}`);
      const at = nowIso();
      const loginPrefix = `pool:${id}:`;
      const stateIds = db.all<{ id: string }>('SELECT id FROM login_state WHERE id LIKE ?', `${loginPrefix}%`).map((r) => r.id);
      const removedLogins = new Set<string>([
        ...parseStringArray(existing.trust_local_executors_json).map((exec) => poolLoginId(id, exec)),
        ...stateIds,
      ]);
      // Mark any remaining pool members as ephemeral + left BEFORE deleting the pool row so
      // `ON DELETE SET NULL` on `machine.pool_id` never leaks retired pool pods into permanent Pets.
      // Each member also gets its own ending on the record first: after the pool is gone the row
      // no longer names a pool, and this audit is what the history cleanup recognises it by
      // (service/machine-retention.ts), instead of it staying behind forever.
      const members = db.all<{ id: string; uid: string }>('SELECT id, uid FROM machine WHERE pool_id = ? ORDER BY rowid', id);
      db.run(
        'UPDATE machine SET ephemeral = 1, left_at = COALESCE(left_at, ?), token_hash = NULL, updated_at = ? WHERE pool_id = ?',
        at, at, id,
      );
      for (const member of members) {
        writeChange(db, MACHINE_POOL_RETIRED_ACTION, ctx, {}, {
          machine_id: member.id,
          machine_uid: member.uid,
          pool_id: id,
          at,
        });
      }
      db.run('DELETE FROM login_state WHERE id LIKE ?', `${loginPrefix}%`);
      db.run('DELETE FROM node_pool WHERE id = ?', id);
      options.onDeletePool?.(id, removedLogins);
      writeChange(db, 'node_pool.delete', ctx, {}, { pool_id: id, name: existing.name });
    });
  }

  function rotatePoolToken(id: string, opts: { ttlMs?: number | null }, ctx: Ctx): { pool: NodePoolRecord; token: string } {
    return write(() => {
      const existing = loadRow(id);
      if (!existing) throw new InputError(`算力池不存在：${id}`);
      const at = nowIso();
      const minted = mintPoolToken();
      const expiresAt = checkTokenExpires(opts.ttlMs, at);
      db.run(
        'UPDATE node_pool SET updated_at = ?, token_hash = ?, token_prefix = ?, token_expires_at = ? WHERE id = ?',
        at,
        minted.hash,
        minted.prefix,
        expiresAt,
        id,
      );
      writeChange(db, 'node_pool.token_rotate', ctx, {}, { pool_id: id, token_prefix: minted.prefix, expires_at: expiresAt });
      return { pool: getPool(id)!, token: minted.token };
    });
  }

  function revokePoolToken(id: string, ctx: Ctx): NodePoolRecord {
    return write(() => {
      const existing = loadRow(id);
      if (!existing) throw new InputError(`算力池不存在：${id}`);
      const at = nowIso();
      db.run(
        'UPDATE node_pool SET updated_at = ?, token_hash = NULL, token_prefix = NULL, token_expires_at = NULL WHERE id = ?',
        at,
        id,
      );
      writeChange(db, 'node_pool.token_revoke', ctx, {}, { pool_id: id });
      return getPool(id)!;
    });
  }

  function activePoolNodeCount(poolId: string): number {
    return db.get<{ n: number }>('SELECT COUNT(*) AS n FROM machine WHERE pool_id = ? AND left_at IS NULL', poolId)?.n ?? 0;
  }

  // Synthesize one stable logical Login per trusted local executor on each NodePool.
  // Eliminates per-pod `machine_login` row sprawl and keeps Usage aggregation clean.
  // Per-tier inheritance is delegated to the caller's single-source tier resolver.
  function poolLocalLogins(
    resolveTiers: (executor: string, explicit: Record<string, Tier>) => ResolvedLoginTiers<Tier>,
  ): Login[] {
    const out: Login[] = [];
    for (const pool of listPools()) {
      for (const executor of pool.trustLocalExecutors) {
        const explicit = Object.hasOwn(pool.tierDefaults, executor) ? pool.tierDefaults[executor]! : {};
        const resolved = resolveTiers(executor, explicit);
        if (Object.keys(resolved.tiers).length === 0) continue;
        out.push({
          id: poolLoginId(pool.id, executor),
          name: `${pool.name} (${executor})`,
          executor,
          poolId: pool.id,
          ...resolved,
        });
      }
    }
    return out;
  }

  // Non-ended tasks whose most recent Run executed on `machineId`.
  // Used by both `list_pools`/`list_machines` observation and the `retire_pool_node` safety gate.
  function unfinishedTasksOnMachine(machineId: string): UnfinishedTaskRef[] {
    return db.all<UnfinishedTaskRef>(
      `SELECT t.id AS task_id, t.title, t.state, t.project_id
       FROM task t
       WHERE t.state NOT IN ('done', 'abandoned')
         AND (
           SELECT r.machine_id FROM run r
           WHERE r.task_id = t.id AND r.machine_id IS NOT NULL
           ORDER BY r.rowid DESC LIMIT 1
         ) = ?
       ORDER BY t.rowid DESC`,
      machineId,
    );
  }

  // Batch version of `unfinishedTasksOnMachine`: one scan over non-ended tasks using
  // `run_by_task_machine` instead of N per-machine queries.
  function unfinishedTasksByMachine(): Map<string, UnfinishedTaskRef[]> {
    const rows = db.all<UnfinishedTaskRef & { machine_id: string | null }>(
      `SELECT t.id AS task_id, t.title, t.state, t.project_id,
              (
                SELECT r.machine_id FROM run r
                WHERE r.task_id = t.id AND r.machine_id IS NOT NULL
                ORDER BY r.rowid DESC LIMIT 1
              ) AS machine_id
       FROM task t
       WHERE t.state NOT IN ('done', 'abandoned')
       ORDER BY t.rowid DESC`,
    );
    const byMachine = new Map<string, UnfinishedTaskRef[]>();
    for (const { machine_id, ...ref } of rows) {
      if (!machine_id) continue;
      const list = byMachine.get(machine_id);
      if (list) list.push(ref);
      else byMachine.set(machine_id, [ref]);
    }
    return byMachine;
  }

  function lastActivityOnMachine(machineId: string): string | null {
    const row = db.get<{ at: string | null }>(
      `SELECT MAX(COALESCE(ended_at, started_at, created_at)) AS at FROM run WHERE machine_id = ?`,
      machineId,
    );
    return row?.at ?? null;
  }

  // Batch version of `lastActivityOnMachine`: one covering index scan over `run_by_machine_activity`.
  function lastActivityByMachine(): Map<string, string> {
    const rows = db.all<{ machine_id: string; at: string | null }>(
      `SELECT machine_id, MAX(COALESCE(ended_at, started_at, created_at)) AS at
       FROM run
       WHERE machine_id IS NOT NULL
       GROUP BY machine_id`,
    );
    const map = new Map<string, string>();
    for (const row of rows) {
      if (row.at !== null) map.set(row.machine_id, row.at);
    }
    return map;
  }

  function queuedTasksForPool(poolId: string): number {
    return db.get<{ n: number }>("SELECT COUNT(*) AS n FROM task WHERE pool_id = ? AND state = 'queued'", poolId)?.n ?? 0;
  }

  // Which name a pool enrollment takes (ledger v71). The pair `(pool_id, external_id)` is one
  // remote instance, and an instance that enrolls again keeps the name the owner has been reading
  // instead of growing `@2`, `@3` … per restart of the same container. A different instance that
  // happens to report the same name still gets its own, through the caller's own naming rule.
  function poolJoinMachineId(
    name: string,
    poolId: string,
    externalId: string | null,
    freeName: (name: string) => string,
  ): string {
    if (externalId === null) return freeName(name);
    const held = db.get<{ id: string }>(
      'SELECT id FROM machine WHERE pool_id = ? AND external_id = ? ORDER BY rowid DESC LIMIT 1',
      poolId,
      externalId,
    );
    return held?.id ?? freeName(name);
  }

  function generateMachineUid(): string {
    return ulid();
  }

  return {
    listPools,
    getPool,
    getPoolTokenState,
    getPoolProviderBindingRaw,
    listProviderBindingsRaw,
    hasValidPoolToken,
    createPool,
    updatePool,
    deletePool,
    rotatePoolToken,
    revokePoolToken,
    activePoolNodeCount,
    poolLocalLogins,
    poolJoinMachineId,
    unfinishedTasksOnMachine,
    unfinishedTasksByMachine,
    lastActivityOnMachine,
    lastActivityByMachine,
    queuedTasksForPool,
    generateMachineUid,
  };
}

export type NodePools = ReturnType<typeof createNodePools>;
