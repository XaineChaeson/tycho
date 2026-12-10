// Wave B3: the compute-pool domain. `pool.update` / `pool.delete` write through
// `ledger.nodePools`, the three instance actions go through `ledger.computePool`, and every
// asynchronous provider call is handed to the service exactly as the console route hands it
// (`expected_revision` stays the CAS; nothing here re-implements it).
// A cloud credential is never accepted in a proposal: only a redacted `secretRef` is.
import { poolIsEmpty } from '../../shared/node-pools.ts';
import { ConfigConflict, InputError } from '../errors.ts';
import { ulid } from '../ids.ts';
import type { ComputeInstanceView } from '../compute-pool.ts';
import { object, openObject, STRING, described, type Schema } from '../tool-schema.ts';
import type { ConfigActionContext, ConfigActionSpec } from './index.ts';
import { changeItem, fire, globalScope, joined, opsOf, versionOf } from './util.ts';

// A binding carries non-secret configuration; anything that looks like a key is refused here as
// well as by the registry's generic guard, so a raw cloud credential can never enter a proposal.
const SECRET_VALUE_RE: readonly RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\b(?:gh[pousr]_[A-Za-z0-9_]{10,}|github_pat_[A-Za-z0-9_]{10,})\b/,
  /\b(?:sk-ant-[A-Za-z0-9_-]{12,}|sk-proj-[A-Za-z0-9_-]{12,}|sk-[A-Za-z0-9_-]{20,}|glpat-[A-Za-z0-9_-]{10,}|AKIA[0-9A-Z]{16})\b/,
  /\b(?:bearer|basic)\s+[A-Za-z0-9._~+/=-]{12,}/i,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/,
  // A high-entropy blob is a credential whatever it is called: a reference names where the
  // secret lives (env:NAME, a vault path), it is not the secret itself.
  /\b[0-9a-f]{32,}\b/,
  /\b[A-Za-z0-9+/]{40,}={0,2}\b/,
];
const SECRET_KEY_RE = /^(?:authorization|cookie|password|passwd|passphrase|secret|client[-_]?secret|credentials?|private[-_]?key|(?:.*[-_])?(?:api[-_]?key|access[-_]?token|refresh[-_]?token|auth[-_]?token|token))$/i;

function assertRedactedBinding(value: unknown, what: string): void {
  if (value === null || value === undefined) return;
  if (typeof value !== 'object' || Array.isArray(value)) throw new InputError(`${what}要是一个对象`);
  for (const [key, field] of Object.entries(value as Record<string, unknown>)) {
    if (SECRET_KEY_RE.test(key) && field !== null && field !== undefined && field !== '') {
      throw new InputError(`安全护栏拒绝：${what}不允许明文密钥字段 ${key}，请改用脱敏的 secretRef`);
    }
    if (typeof field === 'string' && SECRET_VALUE_RE.some((pattern) => pattern.test(field))) {
      throw new InputError(`安全护栏拒绝：${what}.${key} 看起来是密钥原文，请改用脱敏的 secretRef`);
    }
  }
}

const PROVIDER_SCHEMA: Schema = {
  type: 'object', openObject: true, additionalProperties: true, nullable: true,
  description: '云线路绑定 { kind, config, secretRef? }；只接受脱敏的 secretRef，拒绝明文密钥',
};
const TIER_DEFAULTS_SCHEMA: Schema = {
  type: 'object', openObject: true, additionalProperties: true, nullable: true,
  description: '按池覆盖的档位默认内容（按执行器 → 档位合并；null 清空全部）',
};

function computeOf(ctx: ConfigActionContext) {
  const compute = ctx.ledger.computePool;
  if (!compute) throw new InputError('此服务没有算力池实例管理');
  return compute;
}

function poolsOf(ctx: ConfigActionContext) {
  const pools = ctx.ledger.nodePools;
  if (!pools) throw new InputError('此服务没有算力池管理');
  return pools;
}

function poolOf(ctx: ConfigActionContext, id: string) {
  const pool = poolsOf(ctx).getPool(id);
  if (!pool) throw new InputError(`算力池不存在：${id}`);
  return pool;
}

function rawBindingOf(ctx: ConfigActionContext, id: string): unknown {
  const raw = poolsOf(ctx).listProviderBindingsRaw().get(id) ?? null;
  assertRedactedBinding(raw, `算力池 ${id} 现有的云线路绑定`);
  return raw;
}

function poolSnapshot(ctx: ConfigActionContext, id: string): Record<string, unknown> {
  const pool = poolOf(ctx, id);
  return {
    name: pool.name, description: pool.description, project_ids: pool.projectIds ?? null,
    max_nodes: pool.maxNodes ?? null, trust_local_executors: pool.trustLocalExecutors ?? null,
    tier_defaults: pool.tierDefaults ?? null, provider_binding: rawBindingOf(ctx, id),
  };
}

const POOL_FIELD_LABEL: Readonly<Record<string, string>> = {
  name: '池名称', description: '说明', project_ids: '可用项目', max_nodes: '节点上限',
  trust_local_executors: '本机信任执行器', tier_defaults: '档位默认', provider_binding: '云线路绑定',
};

function poolFieldText(name: string, value: unknown): string {
  if (value === null || value === undefined || value === '') return name === 'project_ids' ? '全部项目' : '不设';
  if (Array.isArray(value)) return joined(value.map((each) => String(each)), '无');
  if (name === 'provider_binding') return String((value as { kind?: unknown }).kind ?? '已配置');
  if (name === 'tier_defaults') return '按池覆盖';
  return String(value);
}

function poolFieldsText(names: readonly string[], values: Record<string, unknown>): string {
  return names.map((name) => `${POOL_FIELD_LABEL[name] ?? name} ${poolFieldText(name, values[name])}`).join(' · ');
}

function poolDiff(fields: Record<string, unknown>, before: Record<string, unknown>) {
  return Object.keys(fields).map((name) => changeItem(
    POOL_FIELD_LABEL[name] ?? name, before[name] ?? null, fields[name],
    poolFieldText(name, before[name]), poolFieldText(name, fields[name]),
  ));
}

function createPoolUpdate(): ConfigActionSpec<any> {
  return {
    actionId: 'pool.update', domain: 'pool', riskLevel: 'L2', delivery: 'approve_diff', scope: 'global',
    rollbackMode: 'snapshot', allowAgentAutoApply: false,
    title: '修改算力池', summary: '改算力池的名称、说明、可用项目、节点上限、本机信任执行器、档位默认与云线路脱敏绑定；不接受任何明文云密钥',
    ulidFallback: '已删除算力池',
    inputSchema: object({
      pool_id: described('目标算力池编号'),
      name: described('可选：池名称'),
      description: { type: 'string', nullable: true, description: '可选：说明' },
      project_ids: { type: 'array', items: STRING, nullable: true, description: '可选：可用项目清单；null 表示全部项目' },
      max_nodes: { type: 'integer', nullable: true, description: '可选：节点上限；null 表示不限' },
      trust_local_executors: { type: 'array', items: STRING, nullable: true, description: '可选：本机信任的执行器清单' },
      tier_defaults: TIER_DEFAULTS_SCHEMA,
      provider_binding: PROVIDER_SCHEMA,
    }, ['pool_id']),
    targetKey: (p) => `pool:${p.pool_id}`,
    readCurrent: (ctx) => poolsOf(ctx).listPools().map((pool) => ({ id: pool.id, name: pool.name, max_nodes: pool.maxNodes, has_token: pool.hasToken })),
    readState(params, ctx) {
      try {
        return { ok: true, version: versionOf(poolSnapshot(ctx, params.pool_id)), before: poolSnapshot(ctx, params.pool_id) };
      } catch {
        return { ok: false };
      }
    },
    normalize(raw, callerProjectId, ctx) {
      const poolId = String(raw.pool_id ?? '');
      poolOf(ctx, poolId);
      const fields: Record<string, unknown> = {};
      for (const name of ['name', 'description', 'project_ids', 'max_nodes', 'trust_local_executors', 'tier_defaults', 'provider_binding']) {
        if (raw[name] !== undefined) fields[name] = raw[name];
      }
      if (Object.keys(fields).length === 0) throw new InputError('没有要改的算力池设置');
      assertRedactedBinding(fields.provider_binding, '云线路绑定');
      if (fields.provider_binding !== null && fields.provider_binding !== undefined
        && (typeof fields.provider_binding !== 'object' || typeof (fields.provider_binding as { kind?: unknown }).kind !== 'string')) {
        throw new InputError('云线路绑定要写成 { kind, config, secretRef? }');
      }
      const before = poolSnapshot(ctx, poolId);
      const scope = globalScope(callerProjectId, ctx);
      const names = Object.keys(fields);
      return {
        ...scope, params: { pool_id: poolId, ...fields }, before,
        diff: poolDiff(fields, before),
        summary: `修改算力池「${String(before.name ?? poolId)}」`,
        beforeText: poolFieldsText(names, before),
        afterText: poolFieldsText(names, fields),
      };
    },
    apply(params, ctx, actorCtx) {
      const patch: Record<string, unknown> = {};
      if (params.name !== undefined) patch.name = params.name;
      if (params.description !== undefined) patch.description = params.description;
      if (params.project_ids !== undefined) patch.project_ids = params.project_ids;
      if (params.max_nodes !== undefined) patch.max_nodes = params.max_nodes;
      if (params.trust_local_executors !== undefined) patch.trust_local_executors = params.trust_local_executors;
      if (params.tier_defaults !== undefined) patch.tier_defaults = params.tier_defaults;
      if (params.provider_binding !== undefined) patch.provider_binding = params.provider_binding;
      poolsOf(ctx).updatePool(params.pool_id, patch as never, actorCtx);
    },
    revert(params, before, ctx, actorCtx) {
      const snapshot = before as Record<string, unknown> | undefined;
      if (!snapshot) return;
      const patch: Record<string, unknown> = {};
      for (const name of ['name', 'description', 'project_ids', 'max_nodes', 'trust_local_executors']) {
        if (params[name] !== undefined) patch[name] = snapshot[name] ?? null;
      }
      if (params.tier_defaults !== undefined) {
        // The store merges patches, so an exact restore clears first and writes the old object back.
        poolsOf(ctx).updatePool(params.pool_id, { tier_defaults: null } as never, actorCtx);
        if (snapshot.tier_defaults) poolsOf(ctx).updatePool(params.pool_id, { tier_defaults: snapshot.tier_defaults } as never, actorCtx);
      }
      if (params.provider_binding !== undefined) patch.provider_binding = snapshot.provider_binding ?? null;
      if (Object.keys(patch).length > 0) poolsOf(ctx).updatePool(params.pool_id, patch as never, actorCtx);
    },
  };
}

function createPoolDelete(): ConfigActionSpec<any> {
  return {
    actionId: 'pool.delete', domain: 'pool', riskLevel: 'L2', delivery: 'approve_diff', scope: 'global',
    rollbackMode: 'none', allowAgentAutoApply: false,
    title: '删除算力池', summary: '删掉一个算力池；默认先核实池里没有节点、受管实例、待核实操作或排队任务。删除不可回滚：机器要重新加入',
    ulidFallback: '已删除算力池',
    inputSchema: object({
      pool_id: described('要删除的算力池编号'),
      empty: { type: 'boolean', nullable: true, description: '默认 true：先核实池是空的；false 表示跳过这道核实' },
    }, ['pool_id']),
    targetKey: (p) => `pool:${p.pool_id}`,
    readState(params, ctx) {
      const pool = poolsOf(ctx).getPool(params.pool_id);
      if (!pool) return { ok: false };
      return { ok: true, version: versionOf({ name: pool.name, members: (ctx.ledger.listMachines?.() ?? []).filter((m) => m.poolId === pool.id && m.leftAt === undefined).length, has_token: pool.hasToken }), before: { name: pool.name } };
    },
    normalize(raw, callerProjectId, ctx) {
      const pool = poolOf(ctx, String(raw.pool_id ?? ''));
      const scope = globalScope(callerProjectId, ctx);
      const empty = raw.empty === undefined || raw.empty === null ? true : raw.empty === true;
      return {
        ...scope, params: { pool_id: pool.id, empty }, before: { name: pool.name },
        diff: [changeItem('算力池', pool.name, null, pool.name, '删除')],
        summary: `删除算力池「${pool.name}」`, beforeText: pool.name, afterText: '已删除',
      };
    },
    apply(params, ctx, actorCtx) {
      ctx.ledger.transaction(() => {
        if (params.empty !== false) {
          const pool = poolOf(ctx, params.pool_id);
          const members = (ctx.ledger.listMachines?.() ?? []).filter((m) => m.poolId === pool.id && m.leftAt === undefined);
          const instances = computeOf(ctx).listInstances(pool.id) as ComputeInstanceView[];
          const openOps = computeOf(ctx).listOperations({ poolId: pool.id, openOnly: true });
          const empty = poolIsEmpty({
            total_nodes: members.length,
            queued_tasks: poolsOf(ctx).queuedTasksForPool(pool.id),
            compute: {
              instances: instances.length,
              destroyed: instances.filter((entry) => entry.instance.state === 'destroyed').length,
              needs_verification: instances.filter((entry) => entry.instance.needsVerification === true).length,
              open_operations: openOps.length,
            },
          });
          if (!empty) throw new InputError('池里仍有节点、受管实例、待核实操作或排队任务，请先清空或改用 empty=false 明确跳过核实');
        }
        poolsOf(ctx).deletePool(params.pool_id, actorCtx);
      });
    },
  };
}

// `park` and `wake` are each other's inverse only in intent: the instance revision has moved by
// the time anyone rolls back, so the undo reads the live revision and asks for the other action.
// Each keeps its literal actionId/riskLevel in its own object literal, which is what the
// architecture gate reads for the manifest cross-check.
type LifecycleBody = Omit<ConfigActionSpec<any>, 'actionId' | 'riskLevel' | 'allowAgentAutoApply'>;

function lifecycleBase(action: 'park' | 'wake'): LifecycleBody {
  const sleep = action === 'park';
  const title = sleep ? '休眠算力池实例' : '唤醒算力池实例';
  return {
    domain: 'pool', delivery: 'approve_diff', scope: 'global', rollbackMode: 'compensating',
    title, summary: sleep
      ? '让一个算力实例进入休眠（带 expected_revision 乐观锁，机器还要满足空闲闸门）；回滚是按当时修订号请求唤醒'
      : '唤醒一个休眠的算力实例（带 expected_revision 乐观锁）；回滚是按当时修订号请求休眠',
    ulidFallback: '已删除算力池',
    inputSchema: object({
      pool_id: described('目标算力池编号'),
      resource_uid: described('目标实例的资源标识'),
      operation_id: described('可选：本次操作编号，重复提交同一个编号会被当成同一次操作'),
      expected_revision: { type: 'integer', description: '实例当前修订号（从 list_config_actions 当前值里读）' },
    }, ['pool_id', 'resource_uid', 'expected_revision']),
    targetKey: (p) => `pool_compute:${p.resource_uid}`,
    readState(params, ctx) {
      try {
        const view = computeOf(ctx).getInstance(params.resource_uid) as ComputeInstanceView | null;
        if (!view || view.instance.poolId !== params.pool_id) return { ok: false };
        return { ok: true, version: String(view.instance.revision), before: { revision: view.instance.revision, state: view.instance.state } };
      } catch {
        return { ok: false };
      }
    },
    normalize(raw, callerProjectId, ctx) {
      const poolId = String(raw.pool_id ?? '');
      poolOf(ctx, poolId);
      const resourceUid = String(raw.resource_uid ?? '');
      const view = computeOf(ctx).getInstance(resourceUid) as ComputeInstanceView | null;
      if (!view || view.instance.poolId !== poolId) throw new InputError(`算力池 ${poolId} 里没有实例：${resourceUid}`);
      const expected = raw.expected_revision;
      if (!Number.isInteger(expected)) throw new InputError('请带上实例当前的 expected_revision');
      if (view.instance.revision !== expected) throw new ConfigConflict();
      const state = String(view.instance.state);
      const scope = globalScope(callerProjectId, ctx);
      return {
        ...scope,
        params: {
          pool_id: poolId, resource_uid: resourceUid, expected_revision: expected,
          ...(typeof raw.operation_id === 'string' && raw.operation_id.trim() !== '' ? { operation_id: raw.operation_id.trim() } : {}),
        },
        before: { revision: expected, state },
        diff: [changeItem('实例状态', state, sleep ? 'parked（请求中）' : 'active（请求中）', `${resourceUid} · ${state}`, sleep ? '请求休眠' : '请求唤醒')],
        summary: `${title}「${resourceUid}」`, beforeText: state, afterText: sleep ? '请求休眠' : '请求唤醒',
      };
    },
    apply(params, ctx) {
      const compute = computeOf(ctx);
      const request = {
        poolId: params.pool_id, resourceUid: params.resource_uid,
        operationId: params.operation_id ?? ulid(), expectedRevision: params.expected_revision,
      };
      fire(sleep ? compute.requestPark(request) : compute.requestWake(request), ctx, title);
    },
    revert(params, _before, ctx) {
      const view = computeOf(ctx).getInstance(params.resource_uid) as ComputeInstanceView | null;
      if (!view) return;
      const compute = computeOf(ctx);
      const request = { poolId: params.pool_id, resourceUid: params.resource_uid, operationId: ulid(), expectedRevision: view.instance.revision };
      fire(sleep ? compute.requestWake(request) : compute.requestPark(request), ctx, `回滚${title}`);
    },
  };
}

function createComputePark(): ConfigActionSpec<any> {
  return { ...lifecycleBase('park'), actionId: 'pool.compute.park', riskLevel: 'L1', allowAgentAutoApply: false };
}

function createComputeWake(): ConfigActionSpec<any> {
  return { ...lifecycleBase('wake'), actionId: 'pool.compute.wake', riskLevel: 'L1', allowAgentAutoApply: false };
}

function createComputeReconcile(): ConfigActionSpec<any> {
  return {
    actionId: 'pool.compute.reconcile', domain: 'pool', riskLevel: 'L0', delivery: 'direct', scope: 'global',
    rollbackMode: 'none', allowAgentAutoApply: true,
    title: '核实算力池实例与操作', summary: '向云线路核对实例与未决操作的真实状态并结算；只读核对，没有逆操作',
    ulidFallback: '已删除算力池',
    inputSchema: object({
      pool_id: described('目标算力池编号'),
      operation_id: described('可选：只核实这一个操作；留空核实整池'),
    }, ['pool_id']),
    targetKey: (p) => `pool_reconcile:${p.pool_id}`,
    readState(params, ctx) {
      const pool = poolsOf(ctx).getPool(params.pool_id);
      if (!pool) return { ok: false };
      if (params.operation_id) {
        const operation = computeOf(ctx).getOperation(params.operation_id);
        if (!operation || operation.poolId !== pool.id) return { ok: false };
      }
      return { ok: true, version: 'compute', before: { pool_id: pool.id, name: pool.name } };
    },
    normalize(raw, callerProjectId, ctx) {
      const pool = poolOf(ctx, String(raw.pool_id ?? ''));
      const operationId = typeof raw.operation_id === 'string' && raw.operation_id.trim() !== '' ? raw.operation_id.trim() : null;
      if (operationId !== null) {
        const operation = computeOf(ctx).getOperation(operationId);
        if (!operation || operation.poolId !== pool.id) throw new InputError(`算力池 ${pool.id} 不存在操作：${operationId}`);
      }
      const scope = globalScope(callerProjectId, ctx);
      return {
        ...scope, params: { pool_id: pool.id, ...(operationId ? { operation_id: operationId } : {}) }, before: { pool_id: pool.id, name: pool.name },
        diff: [changeItem('核实', '未核实', '已核实', operationId ?? '整池', `${pool.name} · ${operationId ?? '整池'}`)],
        summary: `核实算力池「${pool.name}」${operationId ? `的操作 ${operationId}` : ''}`,
        beforeText: operationId ?? '整池', afterText: '核实一次',
      };
    },
    apply(params, ctx) {
      const compute = computeOf(ctx);
      fire(params.operation_id ? compute.reconcileOperation(params.operation_id) : compute.reconcilePool(params.pool_id), ctx, '核实算力池');
    },
  };
}

export function createComputePoolActions(): readonly ConfigActionSpec<any>[] {
  return [createPoolUpdate(), createPoolDelete(), createComputePark(), createComputeWake(), createComputeReconcile()];
}
