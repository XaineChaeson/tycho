// Live resolution and prompt/context rendering for per-message and per-input verified origins.
// Guarantees strict separation between sender origin, execution target, actor, and topic, and
// prevents fallback to Host, default machine, or a same-name replacement registration.
import {
  DESKTOP_ERROR_CODES,
  mentionsLocalDevice,
  parseVerifiedOriginSnapshot,
  platformDisplayName,
  renderWorkerInputOriginLine,
  type DesktopErrorCode,
  type OriginExecutionState,
  type ResolvedMessageOrigin,
  type VerifiedOriginSnapshot,
  type WorkerInputOriginContext,
} from '../shared/client-device.ts';
import { TRIGGER_CHANNEL } from '../shared/triggers.ts';
const TRIGGER_PREFIX = '[tycho 触发器]';
import { InputError } from './errors.ts';
import type { Ctx, Ledger, MachineRecord, TaskRow } from './ledger.ts';
import type { Db } from './db.ts';
import type { InputRow, MessageRow } from './messages.ts';
import { routedRequests } from './lead-route.ts';

export { renderWorkerInputOriginLine };

export interface OriginLookupDeps {
  ledger: Pick<Ledger, 'listMachines' | 'machineRange' | 'machineAllowedInRange' | 'getDesktopClient'>;
  isMachineConnected?: (machineId: string) => boolean;
}

export interface OriginResolverDeps extends OriginLookupDeps {
  ledger: Pick<Ledger, 'listMachines' | 'machineRange' | 'machineAllowedInRange' | 'getDesktopClient' | 'readMessageOrigins' | 'readTaskInputOrigins'>;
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

// Request-scoped lookup wrapper sharing only live DB lookup facts (`desktop_client`, `listMachines`,
// `machineRange`) within a single read view render. Never caches `ResolvedMessageOrigin` (so every
// input keeps its own `captured_at`, `channel`, `device_label`, `platform`, `via` and strict UID
// verification), never persists across requests, and must not replace dispatch/recovery checks.
export function createOriginLookupScope(deps: OriginLookupDeps): OriginLookupDeps {
  const clients = new Map<string, ReturnType<Ledger['getDesktopClient']>>();
  const ranges = new Map<string, ReturnType<Ledger['machineRange']>>();
  let machines: MachineRecord[] | null = null;
  return {
    ledger: {
      getDesktopClient(installId: string) {
        if (clients.has(installId)) return clients.get(installId);
        const record = deps.ledger.getDesktopClient(installId);
        clients.set(installId, record);
        return record;
      },
      listMachines() {
        if (machines === null) machines = deps.ledger.listMachines();
        return machines;
      },
      machineRange(scope) {
        const key = scope.project_id === null ? '\0null' : scope.project_id;
        if (ranges.has(key)) return ranges.get(key)!;
        const range = deps.ledger.machineRange(scope);
        ranges.set(key, range);
        return range;
      },
      machineAllowedInRange(range, machine) {
        return deps.ledger.machineAllowedInRange(range, machine);
      },
    },
    isMachineConnected: deps.isMachineConnected,
  };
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

  // Always verify CURRENT desktop registration & local execution opt-in in addition to the
  // historical origin snapshot, so disabling/unbinding/revoking a desktop client immediately
  // stops historical messages from executing while leaving independent CLI permissions intact.
  const client = origin.install_id ? ledger.getDesktopClient(origin.install_id) : undefined;
  if (!client || client.revoked_at !== null) {
    return {
      ...base,
      state: 'revoked_or_superseded',
      machine_id: null,
      machine_uid: origin.machine_uid ?? null,
      can_execute_here: false,
    };
  }

  if (!origin.machine_uid || !client.execution_opt_in || !client.machine_uid) {
    return {
      ...base,
      state: 'console_only',
      machine_id: null,
      machine_uid: null,
      can_execute_here: false,
    };
  }

  if (client.machine_uid !== origin.machine_uid) {
    return {
      ...base,
      state: 'revoked_or_superseded',
      machine_id: null,
      machine_uid: origin.machine_uid,
      can_execute_here: false,
    };
  }

  // Always resolve strictly by immutable `machine.uid` — never by display name or hostname.
  const machine: MachineRecord | undefined = ledger.listMachines().find((each) => each.uid === origin.machine_uid);
  if (
    !machine
    || machine.leftAt !== undefined
    || machine.poolId !== undefined
    || (client.node_id !== null && machine.nodeId !== client.node_id)
  ) {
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
          `- 派发规则：显式机器或池优先。仅本条指定“本机/这台电脑”且未另选目标时，create_task 传 run_on_origin=true，不填机器或池。服务端复核上述登记，禁止回退或套用其他消息来源。`,
        );
        break;
      case 'console_only':
        lines.push('- 本机执行状态：这条消息没有可核验的本机节点关联');
        lines.push('- 派发规则：若本条消息要求在“本机/这台电脑”执行，禁止擅自改派到 Host、默认机器或其他机器；请引导用户在桌面端核对这台电脑的节点，确认关联后重新发送。只有确实没有节点时才需要接入。也可明确改选其他已授权机器。若消息已显式指定其他机器/算力池，可按显式目标正常处理。');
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
        lines.push('- 派发规则：禁止把“本机”自动派发到 Host、默认机器或同名新登记的接替机；请提示用户重新确认并选择目标机器，或在桌面端重新核对节点关联后发送新消息。');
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
      : resolved.kind === 'mixed'
        ? '混合多端回合（包含不同发送设备，无法归属为单一本机）'
        : '历史或未绑定设备来源（未知）';
  lines.push(`- 发送端：${clientDesc}`);
  lines.push('- 派发规则：本条消息没有可核验的“本机”执行节点。若用户说“本机/这台电脑”，禁止猜测或回退到 Host、默认机器或最近用过的机器；请先请用户通过 @ 或明确机器名选择目标机器，或改用已关联本机节点的 Tycho 桌面端发送。若消息已显式指定目标机器/算力池，则按显式目标执行。');
  return lines.join('\n');
}

export type OriginTargetCheck =
  | { ok: true; target?: { machineId: string; machineUid: string } }
  | {
    ok: false;
    code: DesktopErrorCode | 'ORIGIN_NOT_EXECUTABLE';
    allowFallbackToDefault: false;
    message: string;
    state: OriginExecutionState;
  };

// O-02 server-side enforcement: verified sender origin NEVER implies execution authorization
// or silent fallback to a project's default machine / Host.
export function enforceOriginExecutionTarget(
  origin: VerifiedOriginSnapshot | null | undefined,
  projectId: string | null | undefined,
  request: {
    explicitMachineId?: string | null;
    explicitPoolId?: string | null;
    ownerIntentRunOnOrigin: boolean;
  },
  deps: OriginLookupDeps,
): OriginTargetCheck {
  if (request.explicitMachineId || request.explicitPoolId || !request.ownerIntentRunOnOrigin) {
    return { ok: true };
  }
  if (!origin) {
    return {
      ok: false,
      code: 'ORIGIN_NOT_EXECUTABLE',
      allowFallbackToDefault: false,
      state: 'unidentified_client',
      message: '当前消息缺少已验证的“本机”来源，禁止回退到 Host 或默认机器；请显式指定目标机器',
    };
  }
  if (origin.kind === 'mixed') {
    return {
      ok: false,
      code: 'ORIGIN_NOT_EXECUTABLE',
      allowFallbackToDefault: false,
      state: 'unidentified_client',
      message: '当前回合包含多个不同来源的消息（混合来源），无法确认“本机”指代哪台设备，禁止回退到 Host 或默认机器；请显式指定目标机器',
    };
  }
  const resolved = resolveOriginForProject(origin, projectId, deps);
  if (resolved.kind === 'desktop' && resolved.state === 'ready' && resolved.can_execute_here && resolved.machine_id && resolved.machine_uid) {
    return { ok: true, target: { machineId: resolved.machine_id, machineUid: resolved.machine_uid } };
  }
  if (resolved.state === 'unauthorized_project') {
    return {
      ok: false,
      code: DESKTOP_ERROR_CODES.ORIGIN_MACHINE_NOT_AUTHORIZED,
      allowFallbackToDefault: false,
      state: 'unauthorized_project',
      message: `${DESKTOP_ERROR_CODES.ORIGIN_MACHINE_NOT_AUTHORIZED}：来源设备关联机器「${resolved.machine_id ?? ''}」未获本项目授权，禁止静默回退到项目默认机器或 Host`,
    };
  }
  const reasonByState: Record<Exclude<OriginExecutionState, 'ready' | 'unauthorized_project'>, string> = {
    console_only: '这条消息没有有效的本机节点关联，禁止回退到 Host 或默认机器。请明确指定目标机器，或在桌面端确认关联后重新发送',
    offline: `当前消息来源设备关联节点「${resolved.machine_id ?? ''}」当前离线，禁止回退到 Host 或默认机器；请等待上线或显式指定其他在线机器`,
    revoked_or_superseded: '当前消息来源设备登记已撤销、已失效或已被替换，禁止回退到 Host、默认机器或同名新机；请重新确认并显式指定目标机器',
    unidentified_client: '当前消息没有已验证的可执行“本机”设备（浏览器/IM/历史/未知来源），禁止回退到 Host 或默认机器；请显式指定目标机器',
  };
  const fallbackState = resolved.state === 'ready' ? 'unidentified_client' : resolved.state;
  return {
    ok: false,
    code: 'ORIGIN_NOT_EXECUTABLE',
    allowFallbackToDefault: false,
    state: fallbackState,
    message: reasonByState[fallbackState],
  };
}

// Resolves the final machine/pool target for `create_task` BEFORE applying lead defaults:
// explicit machine_id/pool_id always wins; `runOnOrigin` resolves strictly from trusted `ctx`
// (never model-claimed origin or text keyword guessing) and refuses without default fallback.
export function resolveCreateTaskTarget(
  ledger: Pick<Ledger, 'listMachines' | 'machineRange' | 'machineAllowedInRange' | 'getDesktopClient' | 'readMessageOrigins' | 'getMessage'>,
  ctx: Pick<Ctx, 'messageId' | 'messageIds'> & { dispatch?: { routedId?: string; lead: string | null } },
  projectId: string,
  input: {
    machineId?: string;
    machineUid?: string;
    poolId?: string;
    runOnOrigin?: boolean;
    leadDefaultMachineId?: string | null;
    leadDefaultPoolId?: string | null;
  },
  isMachineConnected: (machineId: string) => boolean,
): { machineId?: string; machineUid?: string; poolId?: string; originMessageId?: string } {
  if (input.machineId !== undefined || input.poolId !== undefined) {
    return {
      ...(input.machineId === undefined ? {} : { machineId: input.machineId }),
      ...(input.machineUid === undefined ? {} : { machineUid: input.machineUid }),
      ...(input.poolId === undefined ? {} : { poolId: input.poolId }),
    };
  }
  if (input.runOnOrigin) {
    const { origin, messageId } = forwardedOriginProof(ledger, ctx);
    if (messageId && origin?.kind === 'desktop') {
      const m = ledger.getMessage(messageId);
      const lead = ctx.dispatch?.routedId ? null : ctx.dispatch?.lead ?? null;
      if (m.project_id !== projectId || (m.lead_id ?? null) !== lead || m.direction !== 'in' ||
          m.channel !== 'console' || !m.origin_json || (ctx.messageId && ctx.messageIds && !ctx.messageIds.includes(ctx.messageId))) {
        throw new InputError('本机来源不属于当前项目和负责人，禁止回退');
      }
    }
    const check = enforceOriginExecutionTarget(
      origin,
      projectId,
      { explicitMachineId: null, explicitPoolId: null, ownerIntentRunOnOrigin: true },
      { ledger, isMachineConnected },
    );
    if (!check.ok || !check.target || !messageId) throw new InputError(check.ok ? '当前消息来源设备不可执行本机任务' : check.message);
    if (input.machineUid !== undefined && input.machineUid !== check.target.machineUid) {
      throw new InputError('目标机器 UID 与当前消息服务端核验来源不一致，已拒绝创建');
    }
    return { machineId: check.target.machineId, machineUid: check.target.machineUid, originMessageId: messageId };
  }
  const machineId = input.leadDefaultMachineId ?? undefined;
  const poolId = machineId !== undefined ? undefined : (input.leadDefaultPoolId ?? undefined);
  return {
    ...(machineId === undefined ? {} : { machineId }),
    ...(input.machineUid === undefined ? {} : { machineUid: input.machineUid }),
    ...(poolId === undefined ? {} : { poolId }),
  };
}

export class OriginDispatchRefused extends InputError {}

// An ordinary CLI pin can name the same registration. Only an origin pin needs the
// original desktop's permission, which may have changed while preparing the snapshot.
export function requireOriginDispatch(
  db: Db, task: TaskRow, machine: MachineRecord, ledger: OriginLookupDeps['ledger'],
  isMachineConnected?: (id: string) => boolean,
): void {
  const id = task.origin_message_id;
  if (id == null) return;
  // The compatibility reader may recover display data from an old audit entry.
  // Execution requires the original, project-scoped receipt itself.
  const message = db.get<{ origin_json: string; lead_id: string | null }>(`SELECT origin_json, lead_id FROM message WHERE id = ? AND direction = 'in'
    AND channel = 'console' AND project_id = ? AND json_valid(origin_json)`, id, task.project_id);
  const scoped = message && (message.lead_id === task.lead_id ||
    (task.lead_id && message.lead_id === null && routedRequests(db, task.id, task.lead_id, true).some(m => m.id === id)));
  const origin = scoped ? parseVerifiedOriginSnapshot(JSON.parse(message.origin_json)) : undefined;
  const check = enforceOriginExecutionTarget(origin, task.project_id, { ownerIntentRunOnOrigin: true }, { ledger, isMachineConnected });
  if (!check.ok) {
    if (check.state === 'offline') throw new InputError(check.message);
    throw new OriginDispatchRefused('原消息的本机执行权限已失效。请核对设备授权，或新建任务并指定机器。');
  }
  if (!check.target || check.target.machineId !== machine.id || check.target.machineUid !== machine.uid
      || task.machine_uid !== machine.uid) throw new OriginDispatchRefused('来源设备登记或任务目标已变更。若要改派，请新建任务并指定机器。');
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
  if (resolved.kind === 'desktop' || resolved.kind === 'mixed') return true;
  if (resolved.kind === 'trigger' || resolved.kind === 'internal' || resolved.kind === 'project') return false;
  return text === undefined ? true : mentionsLocalDevice(text);
}

export function renderMessageOriginSectionFor(
  message: Pick<MessageRow, 'id' | 'channel' | 'created_at' | 'project_id' | 'lead_id'> & { text?: string },
  deps: OriginResolverDeps & { ledger: Pick<Ledger, 'routedOwnerId'> },
  batched = false,
): string | null {
  if (message.channel === 'internal' && batched) return null;
  const source = message.channel === 'internal' && message.project_id && message.lead_id
    ? deps.ledger.routedOwnerId(message.project_id, message.lead_id, message.id) : undefined;
  const id = source ?? message.id;
  const snapshot = deps.ledger.readMessageOrigins([id]).get(id) ?? fallbackOriginForRow(message);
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
): (Omit<InputRow, 'origin_json' | 'worker_model_json'> & { sender_origin?: ResolvedMessageOrigin })[] {
  if (inputs.length === 0) return [];
  const hasOriginColumn = inputs.every((row) => Object.hasOwn(row, 'origin_json') && row.origin_json !== undefined);
  const origins = hasOriginColumn
    ? deps.ledger.readTaskInputOrigins(taskId, inputs)
    : deps.ledger.readTaskInputOrigins(taskId);
  const scopedDeps = createOriginLookupScope(deps);
  return inputs.map(({ origin_json: _origin, worker_model_json: _choice, ...input }) => {
    const snap = origins.get(input.id);
    if (!snap) return input;
    return {
      ...input,
      sender_origin: resolveOriginForProject(snap, projectId, scopedDeps),
    };
  });
}

function originSignature(origin: VerifiedOriginSnapshot | undefined): string {
  if (!origin) return 'unknown';
  if (origin.kind === 'desktop') {
    return `desktop:${origin.install_id ?? ''}:${origin.machine_uid ?? ''}`;
  }
  return `${origin.kind}:${origin.channel}`;
}

// O-03: Resolves the forwarded origin for a Lead tool call without letting a head desktop
// message spoof steered messages from another device/browser in the same turn.
export function forwardedOriginOf(
  ledger: Pick<Ledger, 'readMessageOrigins'>,
  ctx: Pick<Ctx, 'messageId' | 'messageIds'> & { triggerMessageId?: string },
): VerifiedOriginSnapshot | undefined {
  return forwardedOriginProof(ledger, ctx).origin;
}

function forwardedOriginProof(
  ledger: Pick<Ledger, 'readMessageOrigins'>,
  ctx: Pick<Ctx, 'messageId' | 'messageIds'> & { triggerMessageId?: string; dispatch?: { routedId?: string } },
): { origin?: VerifiedOriginSnapshot; messageId?: string } {
  const source = ctx.dispatch?.routedId ?? ctx.triggerMessageId;
  if (source) {
    const triggered = ledger.readMessageOrigins([source]).get(source);
    return {
      messageId: source,
      origin: triggered
        ? { ...triggered, via: 'router' }
        : { kind: 'unknown', channel: 'console', captured_at: new Date().toISOString(), via: 'router' },
    };
  }
  const ids = ctx.messageIds && ctx.messageIds.length > 0
    ? [...new Set(ctx.messageIds)]
    : ctx.messageId ? [ctx.messageId] : [];
  if (ids.length === 0) return {};
  const map = ledger.readMessageOrigins(ids);
  const resolvedList = ids.map(messageId => ({ messageId, origin: map.get(messageId) }));
  const nonSystem = resolvedList.filter(({ origin }) => !origin || (origin.kind !== 'internal' && origin.kind !== 'trigger' && origin.kind !== 'project'));
  const candidates = nonSystem.length > 0 ? nonSystem : resolvedList;
  const sigs = new Set(candidates.map(({ origin }) => originSignature(origin)));
  if (sigs.size === 1) {
    const { messageId, origin } = candidates[0]!;
    return origin ? { messageId, origin: { ...origin, via: 'router' } } : {};
  }
  const latestAt = candidates
    .map(({ origin }) => origin?.captured_at ?? '')
    .filter(Boolean)
    .sort()
    .at(-1) ?? new Date().toISOString();
  return { origin: { kind: 'mixed', channel: 'console', captured_at: latestAt, via: 'router' } };
}
