// Wave B3: the account / machine-login write surface. These four actions are the ones whose
// risk can move with the payload (a `permission_mode` change escalates to L2) and whose raw
// credential is refused fail-closed; the rest of the domain lives in `compute.ts`.
import type { Login } from '../../runner/snapshot.ts';
import { ConfigConflict, InputError } from '../errors.ts';
import { described, object, STRING, type Schema } from '../tool-schema.ts';
import type { ConfigActionContext, ConfigActionSpec, NormalizedActionOutcome } from './index.ts';
import { accountsOf, accountOf, changeItem, credentialRefusal, globalScope, opsOf, versionOf } from './util.ts';

// The fields `service/accounts.ts` writes, under the names a stored proposal carries them.
const ACCOUNT_FIELDS: Readonly<Record<string, true>> = {
  name: true, executor: true, tiers: true, reset_tiers: true,
  permission_mode: true, timeout_ms: true, max_runs: true, provider: true,
};
const MACHINE_LOGIN_FIELDS: Readonly<Record<string, true>> = {
  tiers: true, reset_tiers: true, permission_mode: true, timeout_ms: true, max_runs: true,
};
const FIELD_LABEL: Readonly<Record<string, string>> = {
  name: '账号名称', executor: '执行器', tiers: '算力档位', reset_tiers: '重置算力档位',
  permission_mode: '权限模式', timeout_ms: '单轮超时', max_runs: '最大并行会话数', provider: '线路',
};

const pickFields = (raw: Record<string, unknown>, allowed: Readonly<Record<string, true>>): Record<string, unknown> => {
  const out: Record<string, unknown> = {};
  for (const name of Object.keys(allowed)) if (raw[name] !== undefined) out[name] = raw[name];
  return out;
};

function fieldText(name: string, value: unknown): string {
  if (name === 'tiers') {
    if (value === null || value === undefined || value === '') return '不设';
    if (Array.isArray(value)) return value.length === 0 ? '无' : value.join('、');
    return JSON.stringify(value);
  }
  if (name === 'reset_tiers') return Array.isArray(value) && value.length > 0 ? value.join('、') : '无';
  if (value === null || value === undefined || value === '') return '不设';
  return String(value);
}

// What a login row holds for the fields a proposal changes: the snapshot `revert` writes back.
function loginFieldView(login: Record<string, unknown>): Record<string, unknown> {
  return {
    name: login.name ?? null, executor: login.executor ?? null, tiers: login.tiers ?? null, reset_tiers: null,
    permission_mode: login.permissionMode ?? null, timeout_ms: login.timeoutMs ?? null,
    max_runs: login.maxRuns ?? null, provider: login.provider ?? null,
  };
}

function loginFieldsOutcome(
  fields: Record<string, unknown>, login: Login, callerProjectId: string | null, ctx: ConfigActionContext,
): NormalizedActionOutcome<Record<string, unknown>> {
  const held = loginFieldView(login as unknown as Record<string, unknown>);
  const permissionChanged = Object.hasOwn(fields, 'permission_mode')
    && (fields.permission_mode ?? null) !== (held.permission_mode ?? null);
  const current = Object.fromEntries(Object.keys(fields).map((name) => [name, held[name] ?? null]));
  const scope = globalScope(callerProjectId, ctx);
  return {
    ...scope,
    params: {},
    before: { fields: current },
    diff: Object.keys(fields).map((name) => changeItem(FIELD_LABEL[name] ?? name, current[name], fields[name], fieldText(name, current[name]), fieldText(name, fields[name]))),
    summary: `调整「${ctx.resolver.loginLabel(login.id)}」的${Object.keys(fields).map((name) => FIELD_LABEL[name] ?? name).join('、')}`,
    beforeText: Object.keys(fields).map((name) => `${FIELD_LABEL[name] ?? name} ${fieldText(name, current[name])}`).join(' · ') || '无',
    afterText: Object.keys(fields).map((name) => `${FIELD_LABEL[name] ?? name} ${fieldText(name, fields[name])}`).join(' · ') || '无',
    riskLevel: permissionChanged ? 'L2' : 'L1',
    allowAgentAutoApply: !permissionChanged,
  };
}

// The patch an account / machine-login write takes (`service/accounts.ts` field names).
function writePatch(fields: Record<string, unknown>): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(fields)) {
    if (name === 'reset_tiers') patch.resetTiers = value;
    else if (name === 'permission_mode') patch.permissionMode = value;
    else if (name === 'timeout_ms') patch.timeoutMs = value;
    else if (name === 'max_runs') patch.maxRuns = value;
    else patch[name] = value;
  }
  return patch;
}

function requireVersion(raw: Record<string, unknown>, ctx: ConfigActionContext, login: Login): void {
  const version = ctx.ledger.loginConfigVersion(login.id);
  if (typeof raw.config_version === 'string' && version !== undefined && raw.config_version !== version) throw new ConfigConflict();
}

const TIER_SCHEMA: Schema = { type: 'string', enum: ['light', 'standard'], description: '算力档位（light / standard）' };
const VERSION_SCHEMA: Schema = described('可选乐观锁：与 list_config_actions 给出的当前版本一致才生效');
const LOGIN_SETTING_SCHEMAS: Record<string, Schema> = {
  tiers: { type: 'object', openObject: true, additionalProperties: true, nullable: true, description: '算力档位内容（按执行器校验）' },
  reset_tiers: { type: 'array', items: TIER_SCHEMA, description: '要恢复默认内容的档位清单' },
  permission_mode: { type: 'string', nullable: true, description: '执行器声明的权限模式之一' },
  timeout_ms: { type: 'integer', nullable: true, description: '正整数或 null 表示不设' },
  max_runs: { type: 'integer', nullable: true, description: '正整数或 null 表示不设' },
};
// An account may also be renamed, moved to another executor, or pointed at a declared line.
const ACCOUNT_UPDATE_SCHEMAS: Record<string, Schema> = {
  name: described('账号名称（要唯一）'),
  executor: described('执行器编号'),
  provider: { type: 'object', openObject: true, additionalProperties: true, nullable: true, description: '线路对象（按执行器声明的形式）' },
  ...LOGIN_SETTING_SCHEMAS,
};

function createAccountUpdate(): ConfigActionSpec<any> {
  return {
    actionId: 'account.update', domain: 'account', riskLevel: 'L1', delivery: 'approve_diff', scope: 'global',
    rollbackMode: 'snapshot', allowAgentAutoApply: true,
    title: '调整托管账号设置', summary: '调整托管账号的名称、执行器、算力档位、权限模式、超时与并行上限；改权限模式自动升 L2，改密钥请走安全卡',
    ulidFallback: '已删除账号',
    inputSchema: object({ login_id: described('目标托管账号编号'), ...ACCOUNT_UPDATE_SCHEMAS, config_version: VERSION_SCHEMA }, ['login_id']),
    targetKey: (p) => `account:${p.login_id}`,
    refuseParams: (raw) => credentialRefusal(raw, '账号设置'),
    readCurrent: (ctx) => accountsOf(ctx).list().map((account) => ({ id: account.id, name: account.name, executor: account.executor })),
    readState(params, ctx) {
      const account = accountsOf(ctx).get(params.login_id);
      if (!account) return { ok: false };
      const fields = pickFields(params, ACCOUNT_FIELDS);
      const current = Object.fromEntries(Object.keys(fields).map((name) => [name, loginFieldView(account as unknown as Record<string, unknown>)[name] ?? null]));
      return { ok: true, version: ctx.ledger.loginConfigVersion(params.login_id) ?? versionOf(account), before: { fields: current } };
    },
    normalize(raw, callerProjectId, ctx) {
      const loginId = String(raw.login_id ?? '');
      const account = accountOf(ctx, loginId);
      const fields = pickFields(raw, ACCOUNT_FIELDS);
      if (Object.keys(fields).length === 0) throw new InputError('没有要改的账号设置');
      requireVersion(raw, ctx, account as unknown as Login);
      return { ...loginFieldsOutcome(fields, account as unknown as Login, callerProjectId, ctx), params: { login_id: loginId, ...fields } };
    },
    apply(params, ctx, actorCtx) {
      accountsOf(ctx).put({ ...writePatch(pickFields(params, ACCOUNT_FIELDS)), id: params.login_id }, actorCtx);
    },
    revert(params, before, ctx, actorCtx) {
      const snapshot = (before as { fields?: Record<string, unknown> } | undefined)?.fields ?? {};
      if (Object.keys(snapshot).length === 0) return;
      accountsOf(ctx).put({ ...writePatch(snapshot), id: params.login_id }, actorCtx);
    },
  };
}

export function machineLoginTarget(ctx: ConfigActionContext, raw: Record<string, unknown>): { login: Login; machine: string; executor: string } {
  const byId = typeof raw.login_id === 'string' && raw.login_id.trim() !== '' ? raw.login_id.trim() : null;
  if (byId !== null) {
    const held = ctx.ledger.getMachineLoginById(byId);
    if (!held) throw new InputError(`机器自己的登录不存在：${byId}`);
    return { login: held as unknown as Login, machine: held.machine, executor: held.executor };
  }
  const ref = typeof raw.machine === 'string' && raw.machine.trim() !== '' ? raw.machine.trim() : '';
  const executor = typeof raw.executor === 'string' && raw.executor.trim() !== '' ? raw.executor.trim() : '';
  if (!ref || !executor) throw new InputError('请给出机器登录编号 login_id，或机器 machine 与执行器 executor');
  const machine = ctx.ledger.getMachine(ref) ?? ctx.ledger.listMachines?.().find((each) => each.uid === ref);
  if (!machine) throw new InputError(`机器登记不存在：${ref}`);
  if (machine.poolId !== undefined) throw new InputError(`算力池节点 ${machine.id} 使用池级虚拟登录，不能创建单机登录`);
  const held = ctx.ledger.getMachineLogin(machine.id, executor);
  if (!held) throw new InputError(`这台机器上没有 ${executor} 的登录`);
  return { login: held as unknown as Login, machine: machine.id, executor };
}

function createMachineLoginUpdate(): ConfigActionSpec<any> {
  return {
    actionId: 'machine_login.update', domain: 'account', riskLevel: 'L1', delivery: 'approve_diff', scope: 'global',
    rollbackMode: 'snapshot', allowAgentAutoApply: true,
    title: '调整机器自己的登录', summary: '调整一台机器上某个执行器的档位、权限模式、超时与并行上限；改权限模式自动升 L2',
    ulidFallback: '已删除登录',
    inputSchema: object({ login_id: described('可选的机器登录编号'), machine: described('可选：机器名或登记编号'), executor: described('可选：执行器'), ...LOGIN_SETTING_SCHEMAS, config_version: VERSION_SCHEMA }),
    targetKey: (p) => `machine_login:${p.login_id ?? `${p.machine}:${p.executor}`}`,
    refuseParams: (raw) => credentialRefusal(raw, '机器登录设置'),
    readState(params, ctx) {
      try {
        const target = machineLoginTarget(ctx, params);
        const fields = pickFields(params, MACHINE_LOGIN_FIELDS);
        const held = loginFieldView(target.login as unknown as Record<string, unknown>);
        const current = Object.fromEntries(Object.keys(fields).map((name) => [name, held[name] ?? null]));
        return { ok: true, version: ctx.ledger.loginConfigVersion(target.login.id) ?? versionOf(target.login), before: { fields: current } };
      } catch {
        return { ok: false };
      }
    },
    normalize(raw, callerProjectId, ctx) {
      const target = machineLoginTarget(ctx, raw);
      const fields = pickFields(raw, MACHINE_LOGIN_FIELDS);
      if (Object.keys(fields).length === 0) throw new InputError('没有要改的登录设置');
      requireVersion(raw, ctx, target.login);
      return {
        ...loginFieldsOutcome(fields, target.login, callerProjectId, ctx),
        params: { login_id: target.login.id, machine: target.machine, executor: target.executor, ...fields },
      };
    },
    apply(params, ctx, actorCtx) {
      const target = machineLoginTarget(ctx, params);
      opsOf(ctx.ops?.logins, '机器登录管理').putMachineLogin(target.machine, target.executor, writePatch(pickFields(params, MACHINE_LOGIN_FIELDS)) as never, actorCtx);
    },
    revert(params, before, ctx, actorCtx) {
      const snapshot = (before as { fields?: Record<string, unknown> } | undefined)?.fields ?? {};
      if (Object.keys(snapshot).length === 0) return;
      const target = machineLoginTarget(ctx, params);
      opsOf(ctx.ops?.logins, '机器登录管理').putMachineLogin(target.machine, target.executor, writePatch(snapshot) as never, actorCtx);
    },
  };
}

function createMachineLoginBatchUpdate(): ConfigActionSpec<any> {
  return {
    actionId: 'machine_login.batch_update', domain: 'account', riskLevel: 'L1', delivery: 'approve_diff', scope: 'global',
    rollbackMode: 'snapshot', allowAgentAutoApply: true,
    title: '批量同步机器登录', summary: '把同一执行器的若干机器登录一次性调成同一份档位、权限模式、超时与并行上限；改权限模式自动升 L2',
    ulidFallback: '已删除登录',
    inputSchema: object({ login_ids: { type: 'array', items: STRING, description: '要同步的机器登录编号清单（同一执行器）' }, ...LOGIN_SETTING_SCHEMAS }, ['login_ids']),
    targetKey: (p) => `machine_login_batch:${[...((p.login_ids as string[]) ?? [])].sort().join(',')}`,
    refuseParams: (raw) => credentialRefusal(raw, '机器登录设置'),
    readState(params, ctx) {
      const ids = Array.isArray(params.login_ids) ? (params.login_ids as string[]) : [];
      if (ids.length === 0) return { ok: false };
      const held: Record<string, unknown> = {};
      for (const id of [...ids].sort()) {
        const login = ctx.ledger.getMachineLoginById(id);
        if (!login) return { ok: false };
        const view = loginFieldView(login as unknown as Record<string, unknown>);
        held[id] = Object.fromEntries(Object.keys(pickFields(params, MACHINE_LOGIN_FIELDS)).map((name) => [name, view[name] ?? null]));
      }
      return { ok: true, version: versionOf(held), before: { logins: held } };
    },
    normalize(raw, callerProjectId, ctx) {
      const ids = Array.isArray(raw.login_ids)
        ? [...new Set((raw.login_ids as unknown[]).map((id) => String(id).trim()).filter((id) => id !== ''))]
        : [];
      if (ids.length === 0) throw new InputError('至少要选择一个要同步的机器登录');
      const fields = pickFields(raw, MACHINE_LOGIN_FIELDS);
      if (Object.keys(fields).length === 0) throw new InputError('没有要同步的登录设置');
      const logins = ids.map((id) => {
        const login = ctx.ledger.getMachineLoginById(id);
        if (!login) throw new InputError(`机器自己的登录不存在：${id}`);
        return login;
      });
      const executor = logins[0]!.executor;
      if (logins.some((login) => login.executor !== executor)) throw new InputError('批量同步的登录必须属于同一个执行器');
      const snapshot: Record<string, unknown> = {};
      for (const login of logins) {
        const view = loginFieldView(login as unknown as Record<string, unknown>);
        snapshot[login.id] = Object.fromEntries(Object.keys(fields).map((name) => [name, view[name] ?? null]));
      }
      const scope = globalScope(callerProjectId, ctx);
      return {
        ...scope, params: { login_ids: ids, ...fields }, before: { logins: snapshot },
        diff: [changeItem('机器登录', ids.length, ids.length, ids.map((id) => ctx.resolver.loginLabel(id)).join('、'), Object.keys(fields).map((name) => FIELD_LABEL[name] ?? name).join('、'))],
        summary: `批量同步 ${ids.length} 个「${executor}」机器登录设置`,
        beforeText: ids.map((id) => ctx.resolver.loginLabel(id)).join('、'),
        afterText: Object.keys(fields).map((name) => `${FIELD_LABEL[name] ?? name} ${fieldText(name, fields[name])}`).join(' · '),
        riskLevel: Object.hasOwn(fields, 'permission_mode') ? 'L2' : 'L1',
        allowAgentAutoApply: !Object.hasOwn(fields, 'permission_mode'),
      };
    },
    apply(params, ctx, actorCtx) {
      const patch = writePatch(pickFields(params, MACHINE_LOGIN_FIELDS));
      const service = opsOf(ctx.ops?.logins, '机器登录管理');
      for (const id of params.login_ids as string[]) {
        const login = ctx.ledger.getMachineLoginById(id);
        if (!login) throw new InputError(`机器自己的登录不存在：${id}`);
        service.putMachineLogin(login.machine, login.executor, patch as never, actorCtx);
      }
    },
    revert(params, before, ctx, actorCtx) {
      const snapshot = (before as { logins?: Record<string, Record<string, unknown>> } | undefined)?.logins ?? {};
      const service = opsOf(ctx.ops?.logins, '机器登录管理');
      for (const [id, fields] of Object.entries(snapshot)) {
        const login = ctx.ledger.getMachineLoginById(id);
        if (!login) continue;
        service.putMachineLogin(login.machine, login.executor, writePatch(fields) as never, actorCtx);
      }
    },
  };
}

function machineLoginSnapshot(login: { machine: string; executor: string } & Record<string, unknown>): Record<string, unknown> {
  const view = loginFieldView(login);
  return { machine: login.machine, executor: login.executor, fields: { tiers: view.tiers, permission_mode: view.permission_mode, timeout_ms: view.timeout_ms, max_runs: view.max_runs } };
}

function createMachineLoginDelete(): ConfigActionSpec<any> {
  return {
    actionId: 'machine_login.delete', domain: 'account', riskLevel: 'L2', delivery: 'approve_diff', scope: 'global',
    rollbackMode: 'compensating', allowAgentAutoApply: false,
    title: '删除机器自己的登录', summary: '删掉一台机器上某个执行器的登录；回滚按原设置重建一行（编号会变），原来那一行不会回来',
    ulidFallback: '已删除登录',
    inputSchema: object({ login_id: described('要删除的机器登录编号') }, ['login_id']),
    targetKey: (p) => `machine_login:${p.login_id}`,
    readState(params, ctx) {
      const login = ctx.ledger.getMachineLoginById(params.login_id);
      if (!login) return { ok: false };
      return { ok: true, version: versionOf(ctx.ledger.loginConfigVersion(login.id) ?? login), before: machineLoginSnapshot(login as never) };
    },
    normalize(raw, callerProjectId, ctx) {
      const login = ctx.ledger.getMachineLoginById(String(raw.login_id ?? ''));
      if (!login) throw new InputError(`机器自己的登录不存在：${String(raw.login_id ?? '')}`);
      const scope = globalScope(callerProjectId, ctx);
      return {
        ...scope, params: { login_id: login.id }, before: machineLoginSnapshot(login as never),
        diff: [changeItem('机器登录', login.id, null, `「${ctx.resolver.loginLabel(login.id)}」（${login.machine} · ${login.executor}）`, '删除')],
        summary: `删除机器「${login.machine}」上「${login.executor}」的登录`,
        beforeText: ctx.resolver.loginLabel(login.id), afterText: '已删除',
      };
    },
    apply(params, ctx, actorCtx) {
      const login = ctx.ledger.getMachineLoginById(params.login_id);
      if (!login) throw new InputError(`机器自己的登录不存在：${params.login_id}`);
      opsOf(ctx.ops?.logins, '机器登录管理').removeMachineLogin(login.machine, login.executor, actorCtx);
    },
    revert(params, before, ctx, actorCtx) {
      const snapshot = before as { machine?: string; executor?: string; fields?: Record<string, unknown> } | undefined;
      if (!snapshot?.machine || !snapshot.executor || !snapshot.fields) return;
      opsOf(ctx.ops?.logins, '机器登录管理').putMachineLogin(snapshot.machine, snapshot.executor, writePatch(snapshot.fields) as never, actorCtx);
    },
  };
}

export function createComputeAccountActions(): readonly ConfigActionSpec<any>[] {
  return [createAccountUpdate(), createMachineLoginUpdate(), createMachineLoginBatchUpdate(), createMachineLoginDelete()];
}
