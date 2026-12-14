// Live resolution and prompt/context rendering for per-message and per-input verified origins.
// Guarantees strict separation between sender origin, execution target, actor, and topic, and
// prevents fallback to Host, default machine, or a same-name replacement registration.
import {
  mentionsLocalDevice,
  platformDisplayName,
  renderWorkerInputOriginLine,
  type OriginExecutionState,
  type ResolvedMessageOrigin,
  type VerifiedOriginSnapshot,
  type WorkerInputOriginContext,
} from '../shared/client-device.ts';
import { TRIGGER_CHANNEL } from '../shared/triggers.ts';
const TRIGGER_PREFIX = '[tycho 触发器]';
import type { Ctx, Ledger, MachineRecord, TaskRow } from './ledger.ts';
import type { InputRow, MessageRow } from './messages.ts';
import type { Machine } from '../runner/snapshot.ts';

export { renderWorkerInputOriginLine };

export interface OriginLookupDeps {
  ledger: Pick<Ledger, 'listMachines' | 'machineRange' | 'machineAllowedInRange'>;
  isMachineConnected?: (machineId: string) => boolean;
}

export interface OriginResolverDeps extends OriginLookupDeps {
  ledger: Pick<Ledger, 'listMachines' | 'machineRange' | 'machineAllowedInRange' | 'readMessageOrigins' | 'readTaskInputOrigins'>;
}

export function fallbackOriginForRow(row: Pick<MessageRow, 'channel' | 'created_at'>): VerifiedOriginSnapshot {
  if (row.channel === 'wecom' || row.channel === 'weixin') {
    return { kind: 'im', channel: row.channel, captured_at: row.created_at };
  }
  if (row.channel === 'trigger') {
    return { kind: 'trigger', channel: row.channel, captured_at: row.created_at };
  }
  if (row.channel === 'internal') {
    return { kind: 'internal', channel: row.channel, captured_at: row.created_at };
  }
  if (row.channel === 'project_message') {
    return { kind: 'project', channel: row.channel, captured_at: row.created_at };
  }
  return { kind: 'unknown', channel: row.channel, captured_at: row.created_at };
}

export function resolveOriginForProject(
  origin: VerifiedOriginSnapshot,
  projectId: string | null | undefined,
  deps: OriginLookupDeps,
): ResolvedMessageOrigin {
  const { ledger, isMachineConnected = () => false } = deps;
  const base = {
    kind: origin.kind,
    channel: origin.channel,
    device_label: origin.device_label ?? null,
    platform: origin.platform ?? null,
    captured_at: origin.captured_at,
    ...(origin.via ? { via: origin.via } : {}),
  };

  if (origin.kind !== 'desktop') {
    return {
      ...base,
      state: 'unidentified_client',
      machine_id: null,
      machine_uid: null,
      can_execute_here: false,
    };
  }

  if (!origin.machine_uid) {
    return {
      ...base,
      state: 'console_only',
      machine_id: null,
      machine_uid: null,
      can_execute_here: false,
    };
  }

  // Always resolve strictly by immutable `machine.uid` — never by display name or hostname.
  const machine: MachineRecord | undefined = ledger.listMachines().find((each) => each.uid === origin.machine_uid);
  if (!machine || machine.leftAt !== undefined) {
    return {
      ...base,
      state: 'revoked_or_superseded',
      machine_id: null,
      machine_uid: origin.machine_uid,
      can_execute_here: false,
    };
  }

  if (projectId) {
    const allowed = ledger.machineAllowedInRange(ledger.machineRange({ project_id: projectId }), machine);
    if (!allowed) {
      return {
        ...base,
        state: 'unauthorized_project',
        machine_id: machine.id,
        machine_uid: machine.uid,
        can_execute_here: false,
      };
    }
  }

  const connected = isMachineConnected(machine.id);
  const state: OriginExecutionState = connected ? 'ready' : 'offline';
  return {
    ...base,
    state,
    machine_id: machine.id,
    machine_uid: machine.uid,
    can_execute_here: connected,
  };
}

// Per-message verified origin section injected into Lead / Domain Lead turn bodies (both local
// and remote Leads share `renderTurnBody`, and steered messages each carry their own block).
export function renderOriginPromptBlock(resolved: ResolvedMessageOrigin): string | null {
  // Non-user system / trigger / cross-project events must never be treated as a user device.
  if (resolved.kind === 'internal' || resolved.kind === 'trigger' || resolved.kind === 'project') {
    return null;
  }

  const lines: string[] = ['[本条消息来源设备（服务端核验，仅归属本条消息）]'];
  if (resolved.kind === 'desktop') {
    const label = resolved.device_label ?? 'Tycho 桌面端';
    const plat = platformDisplayName(resolved.platform);
    lines.push(`- 发送端：Tycho 桌面端「${label}」（${plat}）`);
    switch (resolved.state) {
      case 'ready':
        lines.push(`- 对应本机节点：machine_id="${resolved.machine_id}"，machine_uid="${resolved.machine_uid}"（在线且已授权本项目）`);
        lines.push(
          `- 派发规则：仅当本条消息明确指代“本机/这台电脑”且未指定其他目标机器或算力池时，派发目标才可指向 machine_id="${resolved.machine_id}"（并校验 machine_uid="${resolved.machine_uid}"）。若消息已显式指定其他机器/算力池（如 @machine 或机器名），显式目标始终优先。本来源绝不覆盖同一话题中其他消息的来源。`,
        );
        break;
      case 'console_only':
        lines.push('- 本机执行状态：未开启本机执行（当前仅控制台模式）');
        lines.push('- 派发规则：若本条消息要求在“本机/这台电脑”执行，禁止擅自改派到 Host、默认机器或其他机器；请说明当前设备尚未开启本机执行，引导用户在桌面端原地点击「允许本机执行」或明确改选其他已授权机器。若消息已显式指定其他机器/算力池，可按显式目标正常处理。');
        break;
      case 'unauthorized_project':
        lines.push(`- 本机执行状态：设备节点「${resolved.machine_id}」未获本项目授权`);
        lines.push('- 派发规则：禁止向该设备派发本项目任务，也禁止静默改派到 Host 或默认机器；请提示用户在项目设置中为该机器授权，或改选其他已授权机器。');
        break;
      case 'offline':
        lines.push(`- 本机执行状态：设备节点「${resolved.machine_id}」当前离线`);
        lines.push('- 派发规则：禁止静默把“本机”改派到 Host 或其他机器；请提示该设备当前离线，可等待恢复连接、点击重试或改选其他在线机器。');
        break;
      case 'revoked_or_superseded':
        lines.push('- 本机执行状态：发送时关联的机器登记已失效、已撤销或已被替换');
        lines.push('- 派发规则：禁止把“本机”自动派发到 Host、默认机器或同名新登记的接替机；请提示用户重新确认并选择目标机器，或在桌面端重新启用本机执行。');
        break;
      case 'unidentified_client':
        lines.push('- 本机执行状态：无法识别对应可执行节点');
        lines.push('- 派发规则：禁止推断或回退到 Host/默认机器；若需要指定机器请让用户明确选择。');
        break;
    }
    return lines.join('\n');
  }

  const clientDesc = resolved.kind === 'browser'
    ? '浏览器 / 移动端网页或旧版客户端（无已验证本机绑定）'
    : resolved.kind === 'im'
      ? `即时通讯渠道（${resolved.channel}，无本机设备绑定）`
      : '历史或未绑定设备来源（未知）';
  lines.push(`- 发送端：${clientDesc}`);
  lines.push('- 派发规则：本条消息没有可核验的“本机”执行节点。若用户说“本机/这台电脑”，禁止猜测或回退到 Host、默认机器或最近用过的机器；请先请用户通过 @ 或明确机器名选择目标机器，或改用已开启本机执行的 Tycho 桌面端发送。若消息已显式指定目标机器/算力池，则按显式目标执行。');
  return lines.join('\n');
}

// Resolves a frozen Worker input's sender origin relative to the ACTUAL Worker execution machine.
export function workerInputOriginFor(
  origin: VerifiedOriginSnapshot | undefined,
  projectId: string | null | undefined,
  workerMachine: { id: string; uid: string } | null,
  deps: OriginResolverDeps,
): WorkerInputOriginContext | undefined {
  if (!origin) return undefined;
  const resolved = resolveOriginForProject(origin, projectId, deps);
  const sameMachine = Boolean(
    resolved.kind === 'desktop'
    && resolved.state === 'ready'
    && resolved.machine_uid
    && workerMachine?.uid
    && resolved.machine_uid === workerMachine.uid,
  );
  return {
    kind: resolved.kind,
    channel: resolved.channel,
    device_label: resolved.device_label,
    platform: resolved.platform,
    state: resolved.state,
    origin_machine_id: resolved.machine_id,
    origin_machine_uid: resolved.machine_uid,
    worker_machine_id: workerMachine?.id ?? null,
    worker_machine_uid: workerMachine?.uid ?? null,
    same_machine: sameMachine,
    captured_at: resolved.captured_at,
    ...(resolved.via ? { via: resolved.via } : {}),
  };
}

function shouldRenderOriginBlock(resolved: ResolvedMessageOrigin, text?: string): boolean {
  if (resolved.kind === 'desktop') return true;
  if (resolved.kind === 'trigger' || resolved.kind === 'internal' || resolved.kind === 'project') return false;
  return text === undefined ? true : mentionsLocalDevice(text);
}

export function renderMessageOriginSectionFor(
  message: Pick<MessageRow, 'id' | 'channel' | 'created_at' | 'project_id'> & { text?: string },
  deps: OriginResolverDeps,
): string | null {
  const snapshot = deps.ledger.readMessageOrigins([message.id]).get(message.id) ?? fallbackOriginForRow(message);
  const resolved = resolveOriginForProject(snapshot, message.project_id, deps);
  if (!shouldRenderOriginBlock(resolved, message.text)) return null;
  return renderOriginPromptBlock(resolved);
}

// Renders live-steered messages so each owner message retains its own verified device origin
// block and never overwrites the earlier turn's origin or another steered message's origin.
export function renderSteeredMessageOrigins(
  rows: readonly MessageRow[],
  deps: OriginResolverDeps,
  renderInternalGroup?: (group: readonly MessageRow[]) => string,
): string {
  const origins = deps.ledger.readMessageOrigins(rows.map((r) => r.id));
  const parts: string[] = [];
  let internalRun: MessageRow[] = [];
  const flushInternal = (): void => {
    if (internalRun.length === 0) return;
    parts.push(renderInternalGroup ? renderInternalGroup(internalRun) : internalRun.map((r) => r.text).join('\n'));
    internalRun = [];
  };
  for (const row of rows) {
    if (row.channel === 'internal') {
      internalRun.push(row);
      continue;
    }
    flushInternal();
    if (row.channel === TRIGGER_CHANNEL) {
      parts.push(`${TRIGGER_PREFIX} ${row.text}`);
      continue;
    }
    const snapshot = origins.get(row.id) ?? fallbackOriginForRow(row);
    const resolved = resolveOriginForProject(snapshot, row.project_id, deps);
    const originBlock = shouldRenderOriginBlock(resolved, row.text) ? renderOriginPromptBlock(resolved) : null;
    parts.push(originBlock ? `[主人实时追加消息]\n${originBlock}\n\n${row.text}` : `[主人实时追加消息]\n${row.text}`);
  }
  flushInternal();
  return `[新到达消息（已实时插入当前回合，请一并处理）]\n${parts.join('\n\n')}`;
}

export function attachWorkerInputOrigins(
  inputs: readonly { id: string; text: string }[],
  taskId: string,
  projectId: string | null | undefined,
  workerMachine: { id: string; uid: string } | null,
  deps: OriginResolverDeps,
): { id: string; text: string; sender_origin?: WorkerInputOriginContext }[] {
  if (inputs.length === 0) return [];
  const origins = deps.ledger.readTaskInputOrigins(taskId);
  return inputs.map((item) => {
    const snap = origins.get(item.id);
    const ctx = workerInputOriginFor(snap, projectId, workerMachine, deps);
    return ctx ? { ...item, sender_origin: ctx } : { ...item };
  });
}

export function hydrateTaskInputsWithOrigin(
  inputs: readonly InputRow[],
  taskId: string,
  projectId: string | null | undefined,
  deps: OriginResolverDeps,
): (InputRow & { sender_origin?: ResolvedMessageOrigin })[] {
  if (inputs.length === 0) return [];
  const origins = deps.ledger.readTaskInputOrigins(taskId);
  return inputs.map((input) => {
    const snap = origins.get(input.id);
    if (!snap) return input;
    return {
      ...input,
      sender_origin: resolveOriginForProject(snap, projectId, deps),
    };
  });
}

export function forwardedOriginOf(
  ledger: Pick<Ledger, 'readMessageOrigins'>,
  ctx: Pick<Ctx, 'messageId'>,
): VerifiedOriginSnapshot | undefined {
  if (!ctx.messageId) return undefined;
  const origin = ledger.readMessageOrigins([ctx.messageId]).get(ctx.messageId);
  return origin ? { ...origin, via: 'router' } : undefined;
}

// Authoritative immutable-uid resolution for `task.machine_id` inside `dispatcher.fixOf`.
// Prevents a deleted machine replaced by a same-name reinstall from silently inheriting pinned tasks.
export function resolvePinnedTaskMachine(
  task: Pick<TaskRow, 'id' | 'machine_id'>,
  machines: readonly Machine[],
  ledger: Pick<Ledger, 'readTaskMachinePin'>,
): { ok: true; machine: Machine } | { ok: false; why: string } {
  const pin = ledger.readTaskMachinePin(task.id);
  if (pin?.machine_uid) {
    const byUid = machines.find((each) => each.uid === pin.machine_uid && each.leftAt === undefined);
    if (!byUid) {
      return {
        ok: false,
        why: `任务指定的目标机器 ${task.machine_id} 原登记已失效或已被同名新机器替代：请改派到别的机器，或重新确认目标机器`,
      };
    }
    return { ok: true, machine: byUid };
  }
  const target = machines.find((each) => each.id === task.machine_id && each.leftAt === undefined);
  if (!target) {
    return {
      ok: false,
      why: `任务指定的目标机器 ${task.machine_id} 已不存在或已注销：改派到别的机器，或者取消指定机器`,
    };
  }
  return { ok: true, machine: target };
}
