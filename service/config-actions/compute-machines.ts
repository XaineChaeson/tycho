// Wave B3: the machines & executors domains. Everything here forwards to a service or ledger
// writer the console route already uses (`service/machines.ts`, `ledger.revokeInvite`,
// `options.nodes.send`, `service/executor-updates.ts`). Node commands are asynchronous: the
// action records the approved intent and hands the command over, the same way host-ops does.
import { executorInstallable, executorRepairable, type ExecutorAutoUpdatePolicy } from '../../shared/executor-updates.ts';
import { InputError } from '../errors.ts';
import { createLedgerHelperTrustStore, validateProjectAssistAuthorization } from '../executor-assist.ts';
import { registerTaskRecovery, repairTarget } from '../executor-repair.ts';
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
const nodesOf = (ctx: ConfigActionContext): Pick<Nodes, 'send' | 'connected' | 'pendingJoins' | 'decide'> & Partial<Pick<Nodes, 'reportedExecutors'>> =>
  opsOf(ctx.ops?.nodes, '节点通道');
const updatesOf = (ctx: ConfigActionContext): Pick<ExecutorUpdates, 'status' | 'refreshUpstream' | 'triggerUpdate' | 'setPolicy'> & Partial<Pick<ExecutorUpdates, 'queryOriginal'>> =>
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
    targetKey: (p) => `machine_check:${p.machine_id}`,
    readCurrent(ctx, projectId) {
      const allowedUids = projectId && ctx.ledger.composerMachines
        ? new Set(ctx.ledger.composerMachines(projectId).map((m) => m.uid))
        : null;
      return machinesOf(ctx).list()
        .filter((machine) => !machine.leftAt && (!allowedUids || allowedUids.has(machine.uid)))
        .map((machine) => {
          const report = nodesOf(ctx).reportedExecutors?.(machine.id) ?? null;
          return {
            id: machine.id,
            uid: machine.uid,
            host: machine.host,
            platform: machine.platform,
            connected: nodesOf(ctx).connected(machine.id),
            report_at: report?.at ?? null,
            executors: (report?.executors ?? []).map((item) => ({
              executor: item.executor,
              installed: item.installed,
              version: item.version,
              logged_in: item.logged_in,
              probe_failure: item.probe_failure ?? null,
              worker_issue: item.worker_issue ?? null,
              desktop_present: Boolean(item.desktop_present),
              installable: executorInstallable(item),
              repairable: executorRepairable(item),
            })),
          };
        });
    },
    readState(params, ctx) {
      const machine = machinesOf(ctx).get(params.machine_id);
      return machine ? { ok: true, version: versionOf({ id: machine.id, host: machine.host }), before: { machine_id: machine.id } } : { ok: false };
    },
    normalize(raw, callerProjectId, ctx) {
      const machine = machineOf(ctx, String(raw.machine_id ?? ''));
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
      const updates = ctx.ops?.executorUpdates ? (typeof ctx.ops.executorUpdates === 'function' ? ctx.ops.executorUpdates() : ctx.ops.executorUpdates) : undefined;
      if (updates?.queryOriginal) fire(updates.queryOriginal(machine.id), ctx, '核对执行器安装状态');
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
    title: '下发执行器更新或修复', summary: '让常驻机器更新、首次安装或修复指定执行器（等空闲再动手；直连与受控 SSH 协助共用同一槽位）；操作推下去没有逆操作',
    ulidFallback: '已删除执行器',
    inputSchema: object({
      executor: described('要更新或修复的执行器编号'),
      machine_ids: { type: 'array', items: STRING, description: '只操作这些常驻机器；空清单不会派发，省略时只更新已报告更新能力且版本落后的在线常驻机器' },
      outdated_only: { type: 'boolean', description: '只派发到版本落后且已报告更新能力的在线节点' },
      mode: { type: 'string', enum: ['update', 'install', 'repair'], description: '操作模式：update（默认）、install（首次安装）、repair（损坏修复）' },
      channel: { type: 'string', enum: ['direct', 'assisted_ssh'], description: '下发通道：direct（默认）或 assisted_ssh（受信任 SSH/SFTP 协助）' },
      project_id: { type: 'string', description: '首次安装、修复或受控协助所属项目编号' },
      machine_uid: { type: 'string', description: '目标机器唯一登记编号（uid），用于绑定当前登记防止错派' },
      plan_key: { type: 'string', description: '节点上报的安装/修复方案摘要（64 位十六进制）' },
      helper_machine_id: { type: 'string', description: '受控 SSH/SFTP 协助节点编号（channel=assisted_ssh 时必填）' },
      host_key_sha256: { type: 'string', description: '固定的目标机 Ed25519 主机密钥指纹（SHA256:...）' },
      assist_action: { type: 'string', description: '受控协助动作（仅限白名单动作）' },
      task_id: { type: 'string', description: '可选：修复成功后按单次重检条件自动恢复的原任务编号' },
      task_revision: { type: 'integer', description: '可选：绑定原任务修订号，修订变更后不自动恢复' },
      authorized_ttl_ms: { type: 'integer', description: '可选：相对授权有效期（毫秒，1000..600000）' },
    }, ['executor']),
    targetKey: (p) => p.machine_uid ? `executor_updates_run:${p.machine_uid}:${p.executor}` : `executor_updates_run:${p.executor}`,
    readState(params, ctx) {
      if (typeof params.machine_uid === 'string' && params.machine_uid) {
        const machine = (ctx.ledger.listMachines?.() ?? []).find((each) => each.uid === params.machine_uid);
        if (!machine) return { ok: false };
        return { ok: true, version: versionOf({ uid: machine.uid, nodeId: machine.nodeId, executor: params.executor }), before: { machine_uid: machine.uid } };
      }
      return { ok: true, version: 'fleet', before: {} };
    },
    normalize(raw, callerProjectId, ctx) {
      const executor = String(raw.executor ?? '').trim();
      if (!executor) throw new InputError('请指定要更新的执行器');
      if (raw.machine_ids !== undefined && (!Array.isArray(raw.machine_ids)
        || !raw.machine_ids.every((id) => typeof id === 'string' && id.trim()))) throw new InputError('机器清单无效');
      const mode = raw.mode === 'install' || raw.mode === 'repair' ? raw.mode : 'update';
      const channel = raw.channel === 'assisted_ssh' ? 'assisted_ssh' : 'direct';
      const projectId = typeof raw.project_id === 'string' && raw.project_id.trim() ? raw.project_id.trim() : callerProjectId;
      const machineUid = typeof raw.machine_uid === 'string' && raw.machine_uid.trim() ? raw.machine_uid.trim() : undefined;
      const planKey = typeof raw.plan_key === 'string' && raw.plan_key.trim() ? raw.plan_key.trim() : undefined;
      const helperId = typeof raw.helper_machine_id === 'string' && raw.helper_machine_id.trim() ? raw.helper_machine_id.trim() : undefined;
      let machineIds = raw.machine_ids as string[] | undefined;

      if (mode !== 'update' || channel === 'assisted_ssh') {
        if (!projectId || !machineUid || !planKey) {
          throw new InputError('安装、修复或受控协助提案必须明确 project_id、machine_uid 与 plan_key');
        }
        if (!ctx.ledger.composerMachines) throw new InputError('当前账本不支持项目机器范围核验');
        const target = repairTarget({ composerMachines: ctx.ledger.composerMachines }, projectId, machineUid, executor, { allowAnyAdapter: true });
        if (!target) throw new InputError('目标机器不在当前项目允许的常驻机器范围内');
        machineIds = [target.id];
        if (channel === 'assisted_ssh') {
          if (!helperId) throw new InputError('受控 SSH 协助必须指定受信任的协助机器 helper_machine_id');
          if (!ctx.ledger.jobWatermark || !ctx.ledger.noteJobWatermark) throw new InputError('当前账本不支持读取主机协助信任登记');
          validateProjectAssistAuthorization({
            ledger: { composerMachines: ctx.ledger.composerMachines },
            machines: machinesOf(ctx),
            nodes: nodesOf(ctx),
            trustStore: createLedgerHelperTrustStore({ jobWatermark: ctx.ledger.jobWatermark, noteJobWatermark: ctx.ledger.noteJobWatermark }),
            projectId,
            targetUid: machineUid,
            helperId,
            executor,
            planKey,
            action: typeof raw.assist_action === 'string' ? raw.assist_action : undefined,
            hostKeySha256: typeof raw.host_key_sha256 === 'string' ? raw.host_key_sha256 : undefined,
            ttlMs: typeof raw.authorized_ttl_ms === 'number' ? raw.authorized_ttl_ms : undefined,
          });
        }
      }

      const scope = globalScope(callerProjectId, ctx);
      const where = machineIds
        ? machineIds.map((id) => machinesOf(ctx).get(id)?.host ?? id).join('、') || '无'
        : '在线、可更新且版本落后的常驻机器';
      const actionLabel = mode === 'install' ? '安装' : mode === 'repair' ? '修复' : '更新';
      const channelLabel = channel === 'assisted_ssh' ? `（经 ${helperId} 受控 SSH 协助）` : '';
      return {
        ...scope,
        params: {
          executor,
          mode,
          channel,
          ...(machineIds ? { machine_ids: machineIds } : {}),
          ...(raw.outdated_only === true ? { outdated_only: true } : {}),
          ...(projectId ? { project_id: projectId } : {}),
          ...(machineUid ? { machine_uid: machineUid } : {}),
          ...(planKey ? { plan_key: planKey } : {}),
          ...(helperId ? { helper_machine_id: helperId } : {}),
          ...(typeof raw.host_key_sha256 === 'string' ? { host_key_sha256: raw.host_key_sha256 } : {}),
          ...(typeof raw.assist_action === 'string' ? { assist_action: raw.assist_action } : {}),
          ...(typeof raw.task_id === 'string' && raw.task_id.trim() ? { task_id: raw.task_id.trim() } : {}),
          ...(typeof raw.task_revision === 'number' && Number.isInteger(raw.task_revision) ? { task_revision: raw.task_revision } : {}),
          ...(typeof raw.authorized_ttl_ms === 'number' ? { authorized_ttl_ms: raw.authorized_ttl_ms } : {}),
        },
        before: machineUid ? { machine_uid: machineUid } : {},
        diff: [changeItem(`${actionLabel}范围`, null, `${executor}:${mode}:${channel}`, '未下发', `${executor} · ${actionLabel}${channelLabel} · ${where}`)],
        summary: `下发「${executor}」${actionLabel}${channelLabel}到 ${where}`,
        beforeText: '未下发',
        afterText: `${actionLabel}${channelLabel} · ${where}`,
      };
    },
    apply(params, ctx) {
      const mode = params.mode === 'install' || params.mode === 'repair' ? params.mode : 'update';
      const channel = params.channel === 'assisted_ssh' ? 'assisted_ssh' : 'direct';
      let assistMeta: ReturnType<typeof validateProjectAssistAuthorization> | undefined;
      if (channel === 'assisted_ssh') {
        if (!ctx.ledger.composerMachines || !ctx.ledger.jobWatermark || !ctx.ledger.noteJobWatermark) {
          throw new InputError('当前账本不支持执行受控 SSH 协助授权校验');
        }
        assistMeta = validateProjectAssistAuthorization({
          ledger: { composerMachines: ctx.ledger.composerMachines },
          machines: machinesOf(ctx),
          nodes: nodesOf(ctx),
          trustStore: createLedgerHelperTrustStore({ jobWatermark: ctx.ledger.jobWatermark, noteJobWatermark: ctx.ledger.noteJobWatermark }),
          projectId: String(params.project_id),
          targetUid: String(params.machine_uid),
          helperId: String(params.helper_machine_id),
          executor: String(params.executor),
          planKey: String(params.plan_key),
          action: typeof params.assist_action === 'string' ? params.assist_action : undefined,
          hostKeySha256: typeof params.host_key_sha256 === 'string' ? params.host_key_sha256 : undefined,
          ttlMs: typeof params.authorized_ttl_ms === 'number' ? params.authorized_ttl_ms : undefined,
        });
      }
      const approvals = mode !== 'update' && params.machine_uid && params.plan_key && params.project_id
        ? [[params.machine_uid, null, params.plan_key, mode, params.project_id]]
        : undefined;
      const queued = updatesOf(ctx).triggerUpdate({
        executor: params.executor,
        ...(Array.isArray(params.machine_ids) ? { machineIds: params.machine_ids as string[] } : {}),
        ...(params.outdated_only === true ? { outdatedOnly: true } : {}),
        ...(approvals ? { approvals, outdatedOnly: false } : {}),
        ...(mode === 'repair' ? { repair: true } : {}),
        ...(channel === 'assisted_ssh' ? { channel } : {}),
        ...(assistMeta ? { assist: assistMeta.assist, authorizedTtlMs: assistMeta.ttlMs } : {}),
        ...(typeof params.authorized_ttl_ms === 'number' && !assistMeta ? { authorizedTtlMs: params.authorized_ttl_ms } : {}),
        trigger: 'manual',
        ...(mode !== 'update' || channel === 'assisted_ssh' ? { rejectIfActive: true } : {}),
      });
      if (queued.length > 0 && typeof params.task_id === 'string' && params.project_id && params.machine_uid && ctx.ledger.repairStore) {
        const machine = machinesOf(ctx).get(queued[0]!.machine_id);
        registerTaskRecovery(ctx.ledger as Parameters<typeof registerTaskRecovery>[0], {
          taskId: params.task_id,
          projectId: String(params.project_id),
          machineUid: String(params.machine_uid),
          nodeId: queued[0]!.node_id ?? machine?.nodeId ?? '',
          executor: String(params.executor),
          attemptId: queued[0]!.attempt_id ?? queued[0]!.id,
          expectedRevision: typeof params.task_revision === 'number' ? params.task_revision : undefined,
        });
      }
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

