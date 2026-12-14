// Wave B3: the machines & executors domains. Everything here forwards to a service or ledger
// writer the console route already uses (`service/machines.ts`, `ledger.revokeInvite`,
// `options.nodes.send`, `service/executor-updates.ts`). Node commands are asynchronous: the
// action records the approved intent and hands the command over, the same way host-ops does.
import type { ExecutorAutoUpdatePolicy } from '../../shared/executor-updates.ts';
import { InputError } from '../errors.ts';
import type { ExecutorUpdates } from '../executor-updates.ts';
import type { Machines } from '../machines.ts';
import type { Nodes } from '../nodes.ts';
import { described, object, openObject, STRING, type Schema } from '../tool-schema.ts';
import type { ConfigActionContext, ConfigActionSpec } from './index.ts';
import { changeItem, fire, globalScope, joined, onOff } from './util.ts';
import { opsOf, runnerOf, versionOf } from './util.ts';

const DIR_COMMAND_TIMEOUT_MS = 15_000;
const HANDOVER_COMMAND_TIMEOUT_MS = 15_000;

const machinesOf = (ctx: ConfigActionContext): Pick<Machines, 'get' | 'list' | 'setNote' | 'setIsolationTrust' | 'getIsolationTrust'> =>
  opsOf(ctx.ops?.machines, '机器管理');
const nodesOf = (ctx: ConfigActionContext): Pick<Nodes, 'send' | 'connected' | 'pendingJoins' | 'decide'> & Partial<Pick<Nodes,'reportedExecutors'>> =>
  opsOf(ctx.ops?.nodes, '节点通道');
const updatesOf = (ctx: ConfigActionContext): Pick<ExecutorUpdates, 'status' | 'refreshUpstream' | 'triggerUpdate' | 'setPolicy'> & Partial<Pick<ExecutorUpdates,'preview'|'approveRecovery'|'queryOriginal'>> =>
  opsOf(ctx.ops?.executorUpdates, '执行器更新服务');

function machineOf(ctx: ConfigActionContext, id: string) {
  const machine = machinesOf(ctx).get(id);
  if (!machine) throw new InputError(`机器不存在：${id}`);
  return machine;
}

function machineByUid(ctx: ConfigActionContext, uid: string) {
  const machine = (ctx.ledger.listMachines?.() ?? []).find((each) => each.uid === uid);
  if (!machine) throw new InputError(`机器登记不存在：${uid}`);
  return machine;
}

function createMachineNote(): ConfigActionSpec<any> {
  return {
    actionId: 'machine.note.set', domain: 'machine', riskLevel: 'L0', delivery: 'direct', scope: 'global',
    rollbackMode: 'snapshot', allowAgentAutoApply: true,
    title: '写机器备注', summary: '给一台机器写一句人看的话（最多 200 字）或清空；外部执行隔离信任不在这个动作里，它要主人用安全卡确认',
    ulidFallback: '已删除机器',
    inputSchema: object({
      machine_id: described('目标机器编号'),
      note: { type: 'string', nullable: true, description: '备注内容；传 null 清空' },
      external_isolation_trust: { type: 'object', openObject: true, additionalProperties: true, nullable: true, description: '外部执行隔离信任记录；这个动作会拒绝，请改用 machine_isolation_trust 安全卡' },
    }, ['machine_id', 'note']),
    targetKey: (p) => `machine_note:${p.machine_id}`,
    readCurrent: (ctx) => machinesOf(ctx).list().map((machine) => ({ id: machine.id, host: machine.host, note: machine.note ?? null })),
    readState(params, ctx) {
      const machine = machinesOf(ctx).get(params.machine_id);
      if (!machine) return { ok: false };
      return { ok: true, version: versionOf({ note: machine.note ?? null }), before: { note: machine.note ?? null } };
    },
    normalize(raw, callerProjectId, ctx) {
      const machine = machineOf(ctx, String(raw.machine_id ?? ''));
      if (raw.external_isolation_trust !== undefined && raw.external_isolation_trust !== null) {
        throw new InputError("安全护栏拒绝：外部执行隔离信任要主人亲手确认，请改用 request_action_card(card_kind='machine_isolation_trust')");
      }
      const note = raw.note === undefined ? null : raw.note === null || raw.note === '' ? null : String(raw.note);
      if (note !== null && note.length > 200) throw new InputError('机器备注最多 200 字');
      const before = { note: machine.note ?? null };
      const scope = globalScope(callerProjectId, ctx);
      return {
        ...scope, params: { machine_id: machine.id, note }, before,
        diff: [changeItem('备注', before.note, note, before.note ?? '无', note ?? '清空')],
        summary: `写机器「${machine.host}」的备注`, beforeText: before.note ?? '无', afterText: note ?? '清空',
      };
    },
    apply(params, ctx, actorCtx) { machinesOf(ctx).setNote(params.machine_id, params.note, actorCtx); },
    revert(params, before, ctx, actorCtx) {
      const snapshot = before as { note?: string | null } | undefined;
      if (!snapshot) return;
      machinesOf(ctx).setNote(params.machine_id, snapshot.note ?? null, actorCtx);
    },
  };
}

function createMachineCheck(): ConfigActionSpec<any> {
  return {
    actionId: 'machine.check', domain: 'machine', riskLevel: 'L0', delivery: 'direct', scope: 'global',
    rollbackMode: 'none', allowAgentAutoApply: true,
    title: '立即核对机器', summary: '让主机现在去问一台机器一次（是否在线、执行器版本与登录状态）；只读探测，不改配置',
    ulidFallback: '已删除机器',
    inputSchema: object({ machine_id: described('目标机器编号') }, ['machine_id']),
    readCurrent(ctx,project) {
      const nodes = nodesOf(ctx);
      return machinesOf(ctx).list().filter(m=>project && ctx.ledger.machineAllowedFor(project,m)).map(m=>{
        const report = nodes.reportedExecutors?.(m.id);
        return {machine_id:m.id,connected:nodes.connected(m.id),at:report?.at ?? null,
          workers:report?.executors.filter(e=>['codex','gemini'].includes(e.executor)).map(e=>({
            executor:e.executor,installed:e.installed,version:e.version?.match(/\d+\.\d+\.\d+/)?.[0] ?? null,
            logged_in:e.logged_in,issue:e.worker_issue,failure:e.probe_failure,path_source:e.worker_path,
            desktop:e.desktop_present,chatgpt:e.chatgpt_present,method:e.update_plan?.method,
          })) ?? []};
      });
    },
    targetKey: (p) => `machine_check:${p.machine_id}`,
    readState(params, ctx) {
      const machine = machinesOf(ctx).get(params.machine_id);
      return machine ? { ok: true, version: versionOf({ id: machine.id, host: machine.host }), before: { machine_id: machine.id } } : { ok: false };
    },
    normalize(raw, callerProjectId, ctx) {
      const machine = machineOf(ctx, String(raw.machine_id ?? ''));
      if (callerProjectId && !ctx.ledger.machineAllowedFor(callerProjectId,machine)) throw new InputError('机器不在本项目范围');
      const scope = globalScope(callerProjectId, ctx);
      return {
        ...scope, params: { machine_id: machine.id }, before: { machine_id: machine.id },
        diff: [changeItem('核对', '未核对', '已核对', machine.host, '问一次机器')],
        summary: `立即核对机器「${machine.host}」`, beforeText: '未核对', afterText: '问一次机器',
      };
    },
    apply(params, ctx) {
      const machine = machineOf(ctx, params.machine_id);
      fire(runnerOf(ctx).checkMachine(machine as never), ctx, '核对机器');
      if (ctx.ops?.executorUpdates) updatesOf(ctx).queryOriginal?.(machine.id);
    },
  };
}

// The three node-channel actions share one body: check the registration, check the machine is
// reachable, hand the closed command to the node channel and let the service log a failure.
// Each keeps its literal actionId/riskLevel in its own object literal for the architecture gate.
type NodeCommandBody = Omit<ConfigActionSpec<any>, 'actionId' | 'riskLevel' | 'allowAgentAutoApply'>;

function nodeCommandBase(options: {
  domain: 'machine'; title: string; summary: string;
  command: (raw: Record<string, unknown>) => Record<string, unknown>;
  schema: Record<string, Schema>;
  targetKey: (params: Record<string, unknown>) => string;
  required: string[];
}): NodeCommandBody {
  return {
    domain: options.domain, delivery: 'approve_diff', scope: 'global', rollbackMode: 'none',
    title: options.title, summary: options.summary, ulidFallback: '已删除机器',
    inputSchema: object(options.schema, options.required),
    targetKey: options.targetKey,
    readState(params, ctx) {
      const uid = String(params.machine_uid ?? '');
      const machine = (ctx.ledger.listMachines?.() ?? []).find((each) => each.uid === uid);
      if (!machine) return { ok: false };
      return { ok: true, version: versionOf({ uid: machine.uid, host: machine.host }), before: { machine_uid: machine.uid, host: machine.host } };
    },
    normalize(raw, callerProjectId, ctx) {
      const machine = machineByUid(ctx, String(raw.machine_uid ?? ''));
      const command = options.command(raw);
      if (Object.values(command).some((value) => value === '')) throw new InputError(`${options.title}的路径和名字都不能为空`);
      if (!nodesOf(ctx).connected(machine.id)) throw new InputError(`机器「${machine.host}」现在不在线`);
      const scope = globalScope(callerProjectId, ctx);
      return {
        ...scope, params: { machine_uid: machine.uid, ...raw }, before: { machine_uid: machine.uid, host: machine.host },
        diff: [changeItem(options.title, null, command, machine.host, JSON.stringify(command))],
        summary: `${options.title}：机器「${machine.host}」`, beforeText: machine.host, afterText: JSON.stringify(command),
      };
    },
    apply(params, ctx) {
      const machine = machineByUid(ctx, String(params.machine_uid));
      fire(nodesOf(ctx).send(machine.id, options.command(params) as never, DIR_COMMAND_TIMEOUT_MS), ctx, options.title);
    },
  };
}

function createMachineDirCreate(): ConfigActionSpec<any> {
  return {
    ...nodeCommandBase({
      title: '在机器上新建目录', domain: 'machine',
      summary: '让一台在线机器在指定父目录下新建一个目录；机器上没有删除目录的命令，建了就没有一键回滚',
      schema: { machine_uid: described('目标机器登记编号（uid）'), parent: described('父目录绝对路径'), name: described('新目录名') },
      required: ['machine_uid', 'parent', 'name'],
      command: (raw) => ({ kind: 'create_dir', parent: String(raw.parent ?? '').trim(), name: String(raw.name ?? '').trim() }),
      targetKey: (params) => `machine_dir:${String(params.machine_uid)}:${String(params.parent)}`,
    }),
    actionId: 'machine.create_dir', riskLevel: 'L2', allowAgentAutoApply: false,
  };
}

function createMachineDirRename(): ConfigActionSpec<any> {
  return {
    ...nodeCommandBase({
      title: '在机器上重命名目录', domain: 'machine',
      summary: '让一台在线机器把某个目录改名；回滚要再改回原名（新名已被占用时机器会拒绝）',
      schema: { machine_uid: described('目标机器登记编号（uid）'), path: described('要改名的目录绝对路径'), name: described('新目录名') },
      required: ['machine_uid', 'path', 'name'],
      command: (raw) => ({ kind: 'rename_dir', path: String(raw.path ?? '').trim(), name: String(raw.name ?? '').trim() }),
      targetKey: (params) => `machine_dir:${String(params.machine_uid)}:${String(params.path)}`,
    }),
    actionId: 'machine.rename_dir', riskLevel: 'L2', allowAgentAutoApply: false,
  };
}

export function createComputeMachineActions(): readonly ConfigActionSpec<any>[] {
  return [
    createMachineNote(), createMachineCheck(), createHandoverService(), createInviteRevoke(),
    createMachineDirCreate(), createMachineDirRename(),
    createExecutorUpdatesCheck(), createExecutorUpdatesRun(), createExecutorUpdatesPolicy(),
  ];
}

function createHandoverService(): ConfigActionSpec<any> {
  return {
    actionId: 'machine.handover_service', domain: 'machine', riskLevel: 'L2', delivery: 'approve_diff', scope: 'global',
    rollbackMode: 'none', allowAgentAutoApply: false,
    title: '移交节点 systemd 托管', summary: '把一台常驻 Linux 节点的自启动交给 systemd 用户单元（零参闭集命令 handover_service）；移交没有逆操作',
    ulidFallback: '已删除机器',
    inputSchema: object({ machine_id: described('目标常驻机器编号') }, ['machine_id']),
    targetKey: (p) => `machine_handover:${p.machine_id}`,
    readState(params, ctx) {
      const machine = machinesOf(ctx).get(params.machine_id);
      if (!machine) return { ok: false };
      return { ok: true, version: versionOf({ id: machine.id, host: machine.host }), before: { host: machine.host } };
    },
    normalize(raw, callerProjectId, ctx) {
      const machine = machineOf(ctx, String(raw.machine_id ?? ''));
      if (!nodesOf(ctx).connected(machine.id)) throw new InputError(`机器「${machine.host}」现在不在线`);
      if (machine.ephemeral) throw new InputError('临时节点不能移交托管');
      const scope = globalScope(callerProjectId, ctx);
      return {
        ...scope, params: { machine_id: machine.id }, before: { host: machine.host },
        diff: [changeItem('节点托管', '未托管', '移交 systemd', machine.host, 'systemd 用户单元')],
        summary: `把机器「${machine.host}」的节点自启动移交给 systemd`,
        beforeText: machine.host, afterText: 'systemd 用户单元',
      };
    },
    apply(params, ctx, actorCtx) {
      const machine = machineOf(ctx, params.machine_id);
      const done = Promise.resolve(nodesOf(ctx).send(machine.id, { kind: 'handover_service' } as never, HANDOVER_COMMAND_TIMEOUT_MS))
        .then(() => { ctx.ledger.noteAction('machine.handover_service', actorCtx); });
      fire(done, ctx, '移交节点托管');
    },
  };
}

function createInviteRevoke(): ConfigActionSpec<any> {
  return {
    actionId: 'machine.invite.revoke', domain: 'machine', riskLevel: 'L1', delivery: 'approve_diff', scope: 'global',
    rollbackMode: 'none', allowAgentAutoApply: true,
    title: '撤销接入名额', summary: '撤销一个还没用完的机器接入名额（软撤销，已经接进来的机器不受影响）；没有恢复入口，要用就重新签发',
    ulidFallback: '已删除任务',
    inputSchema: object({ invite_id: described('要撤销的接入名额编号') }, ['invite_id']),
    targetKey: (p) => `invite:${p.invite_id}`,
    readState(params, ctx) {
      const invite = ctx.ledger.getInvite(params.invite_id);
      if (!invite) return { ok: false };
      return { ok: true, version: versionOf({ revoked_at: invite.revoked_at ?? null }), before: { task_id: invite.task_id, revoked_at: invite.revoked_at ?? null } };
    },
    normalize(raw, callerProjectId, ctx) {
      const inviteId = String(raw.invite_id ?? '');
      const invite = ctx.ledger.getInvite(inviteId);
      if (!invite) throw new InputError(`找不到这个接入名额：${inviteId}`);
      if (invite.revoked_at) throw new InputError('这个接入名额已经撤销过了');
      const scope = globalScope(callerProjectId, ctx);
      // Named by the task it belongs to: a bare invite id is never what a page shows.
      const title = ctx.ledger.getTask(invite.task_id)?.title?.trim() || '未命名任务';
      return {
        ...scope, params: { invite_id: inviteId }, before: { task_id: invite.task_id, revoked_at: null },
        diff: [changeItem('接入名额', '有效', '已撤销', title, '已撤销')],
        summary: `撤销任务「${title}」的接入名额`, beforeText: '有效', afterText: '已撤销',
      };
    },
    apply(params, ctx, actorCtx) { ctx.ledger.revokeInvite(params.invite_id, actorCtx); },
  };
}

const EXECUTOR_POLICY_FIELDS = ['enabled', 'interval_hours', 'window_start_hour', 'window_end_hour', 'executors'] as const;
const POLICY_LABEL: Readonly<Record<string, string>> = {
  enabled: '自动更新总开关', interval_hours: '检查间隔（小时）', window_start_hour: '维护窗口开始（时）',
  window_end_hour: '维护窗口结束（时）', executors: '按执行器开关',
};

function policyText(name: string, value: unknown): string {
  if (name === 'enabled') return onOff(value === true);
  if (name === 'executors') {
    const entries = Object.entries((value ?? {}) as Record<string, unknown>).filter(([, on]) => on === true).map(([key]) => key);
    return joined(entries, '都没有开');
  }
  return String(value ?? '不设');
}

function createExecutorUpdatesCheck(): ConfigActionSpec<any> {
  return {
    actionId: 'executor.updates.check', domain: 'machine', riskLevel: 'L0', delivery: 'direct', scope: 'global',
    rollbackMode: 'none', allowAgentAutoApply: true,
    title: '检查执行器新版本', summary: '立刻向上游问一次各执行器的最新版本（只刷新内存缓存，不改任何配置）',
    ulidFallback: '已删除执行器',
    inputSchema: object({}),
    targetKey: () => 'executor_updates_check',
    readCurrent: (ctx) => updatesOf(ctx).status(),
    readState: () => ({ ok: true, version: 'upstream', before: {} }),
    normalize(_raw, callerProjectId, ctx) {
      const scope = globalScope(callerProjectId, ctx);
      return {
        ...scope, params: {}, before: {},
        diff: [changeItem('上游版本', '缓存', '重查', '按缓存', '重查一次')],
        summary: '重查执行器上游版本', beforeText: '按缓存', afterText: '重查一次',
      };
    },
    apply(_params, ctx) { fire(updatesOf(ctx).refreshUpstream(true), ctx, '检查执行器更新'); },
  };
}

function createExecutorUpdatesRun(): ConfigActionSpec<any> {
  return {
    actionId: 'executor.updates.run', domain: 'machine', riskLevel: 'L2', delivery: 'approve_diff', scope: 'global',
    rollbackMode: 'none', allowAgentAutoApply: false,
    title: '下发执行器更新', summary: '让常驻机器上装了该执行器的机器各自更新一次（等空闲再动手）；更新推下去就收不回来，没有逆操作',
    ulidFallback: '已删除执行器',
    inputSchema: object({
      executor: described('要更新的执行器编号'),
      recovery: described('恢复原任务时填 install 或 repair。仅 SSH 协助核对用 check，直连核对用 machine.check'),
      task_id: described('恢复时必填原任务编号'),
      helper_id: described('可选，项目明确授权的协助机器编号'),
      host_key_sha256: described('协助时必填，已核实的目标 SSH 主机公钥 SHA256 指纹'),
      expires_at: described('协助到期时间，ISO 8601，最长十分钟'),
      machine_ids: { type: 'array', items: STRING, description: '只更新这些常驻机器；空清单不会派发，省略时只更新已报告更新能力且版本落后的在线常驻机器' },
      outdated_only: { type: 'boolean', description: '只派发到版本落后且已报告更新能力的在线节点' },
    }, ['executor']),
    targetKey: (p) => p.recovery ? `worker:${p.project}:${p.machine_ids[0]}:${p.executor}` : `executor_updates_run:${p.executor}`,
    readState(p,ctx) {
      if (!p.recovery) return { ok:true,version:'fleet',before:{} };
      try {
        const value = updatesOf(ctx).preview?.(p,p.project);
        return value ? {ok:true,version:value.version,before:{}} : {ok:false};
      } catch { return {ok:false}; }
    },
    normalize(raw, callerProjectId, ctx) {
      if (['recovery','helper_id','host_key_sha256','expires_at','task_id'].some(k=>raw[k]!==undefined)) {
        const project = callerProjectId ?? (typeof raw.project==='string' ? raw.project : null);
        const value = updatesOf(ctx).preview?.(raw,project);
        if (!value) throw new InputError('请升级主机后重新核对');
        const p = value.params;
        const action = p.recovery==='check' ? '核对' : p.recovery==='repair' ? '修复' : '安装';
        const where = p.helper_id ? `协助机器 ${p.helper_id} · ${p.host_key_sha256} · 截止 ${p.expires_at}` : '原节点直接执行';
        const title = `${action} ${p.executor} · ${p.machine_ids[0]}`;
        return {...globalScope(project,ctx),params:p,before:{},diff:[changeItem('原机恢复',null,value.version,'未下发',title+' · '+where)],
          summary:title+' · '+where,beforeText:'未下发',afterText:where};
      }
      const executor = String(raw.executor ?? '').trim();
      if (!executor) throw new InputError('请指定要更新的执行器');
      if (raw.machine_ids !== undefined && (!Array.isArray(raw.machine_ids) ||
        !raw.machine_ids.every(id => typeof id === 'string' && id.trim()))) throw new InputError('机器清单无效');
      const machineIds = raw.machine_ids as string[] | undefined;
      const scope = globalScope(callerProjectId, ctx);
      const where = machineIds
        ? machineIds.map((id) => machinesOf(ctx).get(id)?.host ?? id).join('、') || '无'
        : '在线、可更新且版本落后的常驻机器';
      return {
        ...scope, params: { executor, ...(machineIds ? { machine_ids: machineIds } : {}), ...(raw.outdated_only === true ? { outdated_only: true } : {}) }, before: {},
        diff: [changeItem('更新范围', null, executor, '未下发', `${executor} · ${where}`)],
        summary: `下发「${executor}」更新到 ${where}`, beforeText: '未下发', afterText: where,
      };
    },
    apply(params, ctx) {
      if (params.recovery) {
        const apply = updatesOf(ctx).approveRecovery;
        if (!apply) throw new InputError('当前主机不支持原机恢复');
        return apply(params,params.project);
      }
      updatesOf(ctx).triggerUpdate({
        executor: params.executor,
        ...(Array.isArray(params.machine_ids) ? { machineIds: params.machine_ids as string[] } : {}),
        ...(params.outdated_only === true ? { outdatedOnly: true } : {}),
        trigger: 'manual',
      });
    },
  };
}

function createExecutorUpdatesPolicy(): ConfigActionSpec<any> {
  return {
    actionId: 'executor.updates.policy', domain: 'machine', riskLevel: 'L1', delivery: 'approve_diff', scope: 'global',
    rollbackMode: 'snapshot', allowAgentAutoApply: false,
    title: '调整执行器自动更新策略', summary: '设置自动更新的总开关、检查间隔、维护窗口与按执行器的开关；写回时会补齐未被点名的项',
    ulidFallback: '已删除执行器',
    inputSchema: object({
      enabled: { type: 'boolean', description: '自动更新总开关' },
      interval_hours: { type: 'integer', description: '检查间隔（1..168 小时，超出会被夹到边界）' },
      window_start_hour: { type: 'integer', description: '维护窗口开始（0..23 时）' },
      window_end_hour: { type: 'integer', description: '维护窗口结束（0..23 时）；与开始相同表示不限时段' },
      executors: { type: 'object', openObject: true, additionalProperties: true, description: '按执行器的开关，如 { codex: true, claude: false }' },
    }),
    targetKey: () => 'executor_updates_policy',
    readCurrent: (ctx) => updatesOf(ctx).status().policy,
    readState(_params, ctx) {
      const policy = updatesOf(ctx).status().policy;
      return { ok: true, version: versionOf(policy), before: policy };
    },
    normalize(raw, callerProjectId, ctx) {
      const fields: Record<string, unknown> = {};
      for (const name of EXECUTOR_POLICY_FIELDS) if (raw[name] !== undefined) fields[name] = raw[name];
      if (Object.keys(fields).length === 0) throw new InputError('没有要改的自动更新策略');
      const before = updatesOf(ctx).status().policy as unknown as Record<string, unknown>;
      const scope = globalScope(callerProjectId, ctx);
      const names = Object.keys(fields);
      return {
        ...scope, params: { ...fields }, before,
        diff: names.map((name) => changeItem(POLICY_LABEL[name] ?? name, before[name] ?? null, fields[name], policyText(name, before[name]), policyText(name, fields[name]))),
        summary: `调整执行器自动更新策略：${names.map((name) => POLICY_LABEL[name] ?? name).join('、')}`,
        beforeText: names.map((name) => `${POLICY_LABEL[name] ?? name} ${policyText(name, before[name])}`).join(' · '),
        afterText: names.map((name) => `${POLICY_LABEL[name] ?? name} ${policyText(name, fields[name])}`).join(' · '),
      };
    },
    apply(params, ctx) {
      updatesOf(ctx).setPolicy(mergePolicy(updatesOf(ctx).status().policy, params));
    },
    revert(_params, before, ctx) {
      const snapshot = before as unknown as ExecutorAutoUpdatePolicy | undefined;
      if (snapshot) updatesOf(ctx).setPolicy(snapshot);
    },
  };
}

// `setPolicy` normalizes the whole object, so a partial patch has to be completed from the live
// policy first: otherwise naming one field would silently reset the others to the defaults.
function mergePolicy(current: ExecutorAutoUpdatePolicy, patch: Record<string, unknown>): ExecutorAutoUpdatePolicy {
  return {
    enabled: Object.hasOwn(patch, 'enabled') ? patch.enabled === true : current.enabled,
    intervalHours: Object.hasOwn(patch, 'interval_hours') ? Number(patch.interval_hours) : current.intervalHours,
    windowStartHour: Object.hasOwn(patch, 'window_start_hour') ? Number(patch.window_start_hour) : current.windowStartHour,
    windowEndHour: Object.hasOwn(patch, 'window_end_hour') ? Number(patch.window_end_hour) : current.windowEndHour,
    executors: Object.hasOwn(patch, 'executors') && patch.executors && typeof patch.executors === 'object'
      ? Object.fromEntries(Object.entries(patch.executors as Record<string, unknown>).filter(([, on]) => typeof on === 'boolean')) as Record<string, boolean>
      : current.executors,
  };
}

