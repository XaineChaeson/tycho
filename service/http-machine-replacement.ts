// HTTP routes for permanent-machine directory operations, replacement preview/apply, and delete.
// Mounted in `service/http.ts` via `machineReplacementRoutes(...)` (scanned by check-architecture).
// Remote `browse_dirs` path probing runs outside any SQLite write lock before transactional apply.
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  isReplacementApply,
  type MachineReplacementMode,
  type MachineReplacementPreviewRequest,
  type ReplacementApply,
  type SoleMachineDecision,
  type SourceReplacementDecision,
} from '../shared/machine-replacement.ts';
import type { ConfigProposals } from './config-proposals.ts';
import type { DesktopDevices } from './desktop-devices.ts';
import { ConfigConflict, InputError } from './errors.ts';
import type { Asked, HttpOptions, Route, Visitor } from './http.ts';
import { HttpError, sendJson } from './http-response.ts';
import type { Ctx, Ledger, MachineRecord } from './ledger.ts';
import {
  replacementProposalIdempotencyKey,
  type DesktopClientRetirementPort,
} from './machine-replacement-l2.ts';
import {
  MachineReplacementConflictError,
  replacementScopeHash,
  type LiveMachineObservation,
  type VerifiedPathEntry,
} from './machine-replacement-store.ts';
import { NodeAway, NodeCommandTimeout, NodeRefused } from './nodes.ts';

const DIR_COMMAND_TIMEOUT_MS = 10_000;
const PATH_VERIFY_TIMEOUT_MS = 8_000;

const PREVIEW_KEYS = new Set([
  'old_uid',
  'mode',
  'target_uid',
  'source_decisions',
  'sole_machine_decisions',
  'project_ids',
  'retire_old',
  'repin_unfinished_tasks',
  'confirm_l2_changes',
  'acknowledge_offline_output_risk',
  'confirm_widen_projects',
  'confirm_default_changes',
  'stage_machine_scope_proposals',
  'expected_plan_id',
  'expected_decision_hash',
  'expected_state_fingerprint',
]);

export interface MachineDirsHttpDeps {
  readonly ledger: Ledger;
  readonly nodes: HttpOptions['nodes'];
  readonly readJson: (request: IncomingMessage) => Promise<Record<string, unknown>>;
}

export interface MachineReplacementRouteDeps extends MachineDirsHttpDeps {
  readonly auth: Pick<HttpOptions['auth'], 'authenticate'>;
  readonly deleteMachine: (response: ServerResponse, id: string, confirmed: boolean) => void;
  readonly accountId: (encoded: string) => string;
  readonly requireSteady: (action: string) => void;
  readonly kickSession: () => void;
  readonly publishChanged: () => void;
  readonly configProposals?: ConfigProposals;
  readonly desktopDevices?: DesktopDevices;
  readonly onDeviceRevoked: (result: ReturnType<DesktopDevices['revokeForMachineUid']>) => void;
  readonly revokeDesktopBindings?: DesktopClientRetirementPort['revokeMachineBindings'];
}

function parseStringArray(raw: unknown, label: string): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) throw new InputError(`${label} 应为字符串数组`);
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string' || item.trim() === '') throw new InputError(`${label} 中包含无效标识`);
    out.push(item.trim());
  }
  return out;
}

function parseSourceDecisions(raw: unknown): SourceReplacementDecision[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) throw new InputError('source_decisions 应为数组');
  const out: SourceReplacementDecision[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new InputError('source_decisions 包含无效条目');
    const obj = item as Record<string, unknown>;
    const projectId = typeof obj.project_id === 'string' ? obj.project_id.trim() : '';
    const sourceId = typeof obj.source_id === 'string' ? obj.source_id.trim() : '';
    const action = obj.action;
    if (!projectId || !sourceId) throw new InputError('source_decisions 缺少 project_id 或 source_id');
    if (action !== 'remap' && action !== 'keep' && action !== 'remove') {
      throw new InputError(`不支持的目录操作：${String(action)}`);
    }
    if (obj.path !== undefined && typeof obj.path !== 'string') throw new InputError('目录路径应为字符串');
    out.push({
      project_id: projectId,
      source_id: sourceId,
      action,
      ...(typeof obj.path === 'string' ? { path: obj.path } : {}),
    });
  }
  return out;
}

function parseSoleDecisions(raw: unknown): SoleMachineDecision[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) throw new InputError('sole_machine_decisions 应为数组');
  const out: SoleMachineDecision[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new InputError('sole_machine_decisions 包含无效条目');
    const obj = item as Record<string, unknown>;
    const projectId = typeof obj.project_id === 'string' ? obj.project_id.trim() : '';
    const action = obj.action;
    if (!projectId) throw new InputError('sole_machine_decisions 缺少 project_id');
    if (action !== 'keep_restricted' && action !== 'widen_all') {
      throw new InputError(`不支持的唯一机器策略：${String(action)}`);
    }
    out.push({ project_id: projectId, action });
  }
  return out;
}

function parsePreviewBody(body: Record<string, unknown>): MachineReplacementPreviewRequest {
  for (const key of Object.keys(body)) {
    if (!PREVIEW_KEYS.has(key)) throw new InputError(`不支持的字段：${key}`);
  }
  const oldUid = typeof body.old_uid === 'string' ? body.old_uid.trim() : '';
  if (!oldUid) throw new InputError('缺少 old_uid');
  const mode = body.mode as MachineReplacementMode;
  if (mode !== 'replace' && mode !== 'retire') throw new InputError('mode 必须是 replace 或 retire');
  if (body.target_uid !== undefined && body.target_uid !== null && typeof body.target_uid !== 'string') {
    throw new InputError('target_uid 应为字符串或 null');
  }
  if (body.retire_old !== undefined && typeof body.retire_old !== 'boolean') throw new InputError('retire_old 应为布尔值');
  if (body.repin_unfinished_tasks !== undefined && typeof body.repin_unfinished_tasks !== 'boolean') {
    throw new InputError('repin_unfinished_tasks 应为布尔值');
  }
  if (body.confirm_l2_changes !== undefined && typeof body.confirm_l2_changes !== 'boolean') {
    throw new InputError('confirm_l2_changes 应为布尔值');
  }
  if (body.acknowledge_offline_output_risk !== undefined && typeof body.acknowledge_offline_output_risk !== 'boolean') {
    throw new InputError('acknowledge_offline_output_risk 应为布尔值');
  }
  if (body.stage_machine_scope_proposals !== undefined && typeof body.stage_machine_scope_proposals !== 'boolean') {
    throw new InputError('stage_machine_scope_proposals 应为布尔值');
  }
  if (body.expected_plan_id !== undefined && typeof body.expected_plan_id !== 'string') {
    throw new InputError('expected_plan_id 应为字符串');
  }
  if (body.expected_decision_hash !== undefined && typeof body.expected_decision_hash !== 'string') {
    throw new InputError('expected_decision_hash 应为字符串');
  }
  if (body.expected_state_fingerprint !== undefined && typeof body.expected_state_fingerprint !== 'string') {
    throw new InputError('expected_state_fingerprint 应为字符串');
  }
  const projectIds = parseStringArray(body.project_ids, 'project_ids');
  const sourceDecisions = parseSourceDecisions(body.source_decisions);
  const soleDecisions = parseSoleDecisions(body.sole_machine_decisions);
  const confirmWiden = parseStringArray(body.confirm_widen_projects, 'confirm_widen_projects');
  const confirmDefault = parseStringArray(body.confirm_default_changes, 'confirm_default_changes');
  return {
    old_uid: oldUid,
    mode,
    ...(body.target_uid !== undefined ? { target_uid: body.target_uid === null ? null : body.target_uid.trim() || null } : {}),
    ...(body.retire_old !== undefined ? { retire_old: body.retire_old } : {}),
    ...(body.repin_unfinished_tasks !== undefined ? { repin_unfinished_tasks: body.repin_unfinished_tasks } : {}),
    ...(projectIds !== undefined ? { project_ids: projectIds } : {}),
    ...(sourceDecisions !== undefined ? { source_decisions: sourceDecisions } : {}),
    ...(soleDecisions !== undefined ? { sole_machine_decisions: soleDecisions } : {}),
    ...(body.confirm_l2_changes !== undefined ? { confirm_l2_changes: body.confirm_l2_changes } : {}),
    ...(body.acknowledge_offline_output_risk !== undefined ? { acknowledge_offline_output_risk: body.acknowledge_offline_output_risk } : {}),
    ...(confirmWiden !== undefined ? { confirm_widen_projects: confirmWiden } : {}),
    ...(confirmDefault !== undefined ? { confirm_default_changes: confirmDefault } : {}),
    ...(body.stage_machine_scope_proposals !== undefined ? { stage_machine_scope_proposals: body.stage_machine_scope_proposals } : {}),
    ...(typeof body.expected_plan_id === 'string' && body.expected_plan_id.trim()
      ? { expected_plan_id: body.expected_plan_id.trim() }
      : {}),
    ...(typeof body.expected_decision_hash === 'string' && body.expected_decision_hash.trim()
      ? { expected_decision_hash: body.expected_decision_hash.trim() }
      : {}),
    ...(typeof body.expected_state_fingerprint === 'string' && body.expected_state_fingerprint.trim()
      ? { expected_state_fingerprint: body.expected_state_fingerprint.trim() }
      : {}),
  };
}

function parseStrictApplyBody(body: unknown): ReplacementApply {
  if (isReplacementApply(body)) {
    return { plan_id: body.plan_id.trim(), idempotency_key: body.idempotency_key.trim() };
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new InputError('请求体应为包含 plan_id 与 idempotency_key 的对象');
  }
  const obj = body as Record<string, unknown>;
  const hasPlanId = typeof obj.plan_id === 'string' && obj.plan_id.trim().length > 0;
  const hasIdemKey = typeof obj.idempotency_key === 'string' && obj.idempotency_key.trim().length > 0;
  if (!hasPlanId || !hasIdemKey) {
    throw new InputError('提交必须仅提供非空的 plan_id 与 idempotency_key');
  }
  // Extra / mutated decision override fields are rejected with 409 PLAN_DECISION_MISMATCH.
  throw new MachineReplacementConflictError(
    'PLAN_DECISION_MISMATCH',
    '提交接口仅接受 plan_id 与 idempotency_key，禁止在提交阶段重传或改写预览决策',
  );
}

function isMissingDirError(message: string): boolean {
  return /(不存在|ENOENT|not found|no such file|不是目录|ENOTDIR)/i.test(message);
}

function operatorBinding(visitor: Visitor): { actorId: string; scopeHash: string } {
  return {
    actorId: `console:${visitor.id}`,
    scopeHash: replacementScopeHash({ surface: visitor.outside ? 'outside' : 'inside', role: 'owner' }),
  };
}

export function createMachineDirsHttp(deps: MachineDirsHttpDeps) {
  async function runMachineDirCommand(
    uid: string,
    command:
      | { kind: 'browse_dirs'; path?: string; show_hidden?: boolean }
      | { kind: 'create_dir'; parent: string; name: string }
      | { kind: 'rename_dir'; path: string; name: string },
  ): Promise<unknown> {
    const machine = deps.ledger.listMachines().find((each) => each.uid === uid);
    if (!machine) throw new InputError(`机器登记不存在：${uid}`);
    if (!deps.nodes.send) throw new HttpError(503, '这个服务不支持远程目录浏览');
    if (!deps.nodes.connected(machine.id)) throw new HttpError(409, `机器 ${machine.id} 当前不在线，无法访问目录`);
    try {
      return await deps.nodes.send(machine.id, command, DIR_COMMAND_TIMEOUT_MS);
    } catch (error) {
      if (error instanceof NodeAway) throw new HttpError(409, `机器 ${machine.id} 已断开连接，无法访问目录`);
      if (error instanceof NodeCommandTimeout) throw new HttpError(504, `机器 ${machine.id} 响应超时，请稍后重试`);
      if (error instanceof NodeRefused) {
        if (error.message.includes('不认识的命令')) {
          throw new HttpError(501, `机器 ${machine.id} 的客户端版本较旧，尚未支持远程目录操作，请等待节点自动升级或手动输入路径`);
        }
        throw new InputError(error.message);
      }
      throw error;
    }
  }

  return {
    async browseDirs(response: ServerResponse, uid: string, url: URL): Promise<void> {
      const path = url.searchParams.get('path') ?? undefined;
      const showHidden = url.searchParams.get('show_hidden') === '1';
      const result = await runMachineDirCommand(uid, { kind: 'browse_dirs', ...(path ? { path } : {}), ...(showHidden ? { show_hidden: true } : {}) });
      sendJson(response, 200, result);
    },

    async createDir(request: IncomingMessage, response: ServerResponse, uid: string): Promise<void> {
      const { parent, name } = await deps.readJson(request);
      if (typeof parent !== 'string' || parent.trim() === '') throw new InputError('缺少父目录路径');
      if (typeof name !== 'string' || name.trim() === '') throw new InputError('请输入文件夹名称');
      const result = await runMachineDirCommand(uid, { kind: 'create_dir', parent: parent.trim(), name: name.trim() });
      sendJson(response, 201, result);
    },

    async renameDir(request: IncomingMessage, response: ServerResponse, uid: string): Promise<void> {
      const { path, name } = await deps.readJson(request);
      if (typeof path !== 'string' || path.trim() === '') throw new InputError('缺少要重命名的目录路径');
      if (typeof name !== 'string' || name.trim() === '') throw new InputError('请输入新的文件夹名称');
      const result = await runMachineDirCommand(uid, { kind: 'rename_dir', path: path.trim(), name: name.trim() });
      sendJson(response, 200, result);
    },
  };
}

export function machineReplacementRoutes(deps: MachineReplacementRouteDeps): Route[] {
  function observe(machine: MachineRecord): LiveMachineObservation {
    const runs = deps.nodes.reportedRuns(machine.id);
    const output = deps.nodes.reportedOutput(machine.id);
    const unknownOutputSources = output
      ? output.references.items.filter((ref) => {
        try {
          const runId = ref.run_dir.split('/')[3];
          if (!runId) return true;
          const run = deps.ledger.runOutputCaptureMeta(runId);
          return !run || run.source !== ref.source || run.node_id !== machine.nodeId || run.machine_id !== machine.id;
        } catch {
          return true;
        }
      }).length
      : 0;
    const reportedExecs = deps.nodes.reportedExecutors(machine.id);
    return {
      connected: deps.nodes.connected(machine.id),
      lastSeenAt: deps.nodes.lastSeen(machine.id),
      reportedRuns: runs.filter((r) => r.alive === true).length,
      reportedUnknown: runs.filter((r) => r.alive === null).length,
      outputReported: output !== null,
      reservedBytes: output?.capacity.reserved_bytes ?? 0,
      unknownOutputSources,
      executors: (reportedExecs?.executors ?? []).map((e) => ({
        executor: e.executor,
        installed: e.installed,
        logged_in: e.logged_in ?? null,
      })),
    };
  }

  async function verifyTargetPaths(
    request: Pick<MachineReplacementPreviewRequest, 'mode' | 'old_uid' | 'target_uid' | 'project_ids' | 'source_decisions'>,
  ): Promise<Map<string, VerifiedPathEntry>> {
    const verified = new Map<string, VerifiedPathEntry>();
    if (request.mode !== 'replace' || !request.target_uid) return verified;
    const target = deps.ledger.listMachines().find((m) => m.uid === request.target_uid);
    if (!target || !deps.nodes.connected(target.id)) return verified;

    const decisionByKey = new Map<string, SourceReplacementDecision>();
    for (const item of request.source_decisions ?? []) {
      decisionByKey.set(`${item.project_id}:${item.source_id}`, item);
    }
    const selectedSet = Array.isArray(request.project_ids) ? new Set(request.project_ids) : null;
    const targetsToProbe: { key: string; path: string }[] = [];

    for (const project of deps.ledger.listProjects()) {
      if (selectedSet && !selectedSet.has(project.id)) continue;
      for (const source of deps.ledger.projectSources(project.id)) {
        if (source.kind !== 'folder' || source.machine_uid !== request.old_uid) continue;
        const key = `${project.id}:${source.id}`;
        const decision = decisionByKey.get(key);
        const action = decision?.action ?? 'remap';
        if (action !== 'remap') continue;
        const probePath = (decision?.path?.trim() || source.path).trim();
        targetsToProbe.push({ key, path: probePath });
      }
    }

    if (targetsToProbe.length === 0) return verified;
    if (!deps.nodes.send) {
      for (const item of targetsToProbe) {
        verified.set(item.key, { status: 'check_failed', error: '当前服务未启用远程目录核对能力' });
      }
      return verified;
    }

    const byPath = new Map<string, Promise<VerifiedPathEntry>>();
    const probeOne = (path: string): Promise<VerifiedPathEntry> => {
      const existing = byPath.get(path);
      if (existing) return existing;
      const promise = (async (): Promise<VerifiedPathEntry> => {
        if (!path) return { status: 'missing', error: '目录路径不能为空' };
        try {
          await deps.nodes.send!(target.id, { kind: 'browse_dirs', path }, PATH_VERIFY_TIMEOUT_MS);
          return { status: 'verified' };
        } catch (error) {
          if (error instanceof NodeAway) return { status: 'unverified_offline', error: `目标机器「${target.id}」已离线` };
          if (error instanceof NodeCommandTimeout) return { status: 'check_failed', error: `核对目标机器「${target.id}」目录超时` };
          if (error instanceof NodeRefused) {
            if (error.message.includes('不认识的命令')) {
              return { status: 'check_failed', error: `目标机器「${target.id}」客户端版本较旧，不支持远程核对目录` };
            }
            return isMissingDirError(error.message)
              ? { status: 'missing', error: error.message }
              : { status: 'check_failed', error: error.message };
          }
          const msg = error instanceof Error ? error.message : String(error);
          return isMissingDirError(msg) ? { status: 'missing', error: msg } : { status: 'check_failed', error: msg };
        }
      })();
      byPath.set(path, promise);
      return promise;
    };

    const results = await Promise.all(targetsToProbe.map(async (item) => ({ key: item.key, entry: await probeOne(item.path) })));
    for (const { key, entry } of results) verified.set(key, entry);
    return verified;
  }

  const { desktopDevices, revokeDesktopBindings } = deps;

  // Reading a request body or probing a directory can outlive the owner's session.
  function requireOperator(request: IncomingMessage, visitor: Visitor): void {
    const current = deps.auth.authenticate(request.headers.cookie, visitor.outside);
    if (!current || current.fromMemory || current.id !== visitor.id) {
      throw new HttpError(401, '当前登录已失效，请重新登录后再核对设备');
    }
  }

  async function handlePreview({ request, response, visitor }: Asked & { visitor: Visitor }): Promise<void> {
    const body = await deps.readJson(request);
    requireOperator(request, visitor);
    const parsed = parsePreviewBody(body);
    const { actorId, scopeHash } = operatorBinding(visitor);
    try {
      const verified = await verifyTargetPaths(parsed);
      requireOperator(request, visitor);
      const preview = deps.ledger.replacementStore.preview(parsed, observe, verified, actorId, true, scopeHash, {
        canRevokeDesktopBindings: Boolean(revokeDesktopBindings || desktopDevices),
      });

      if (parsed.stage_machine_scope_proposals === true && preview.machine_scope_handoffs.length > 0) {
        deps.requireSteady('发起项目机器范围 L2 审批提案');
        if (!deps.configProposals) {
          throw new HttpError(503, '当前服务未启用配置提案引擎，无法发起 project.machines.update L2 审批');
        }
        for (const handoff of preview.machine_scope_handoffs) {
          const idemKey = replacementProposalIdempotencyKey({
            planId: preview.plan_id,
            actorId,
            scopeHash,
            decisionHash: preview.decision_hash,
            stateFingerprint: preview.state_fingerprint,
            projectId: handoff.project_id,
            afterMachines: handoff.after_machines,
          });
          const reason = handoff.widens_all
            ? `常驻机器接替/清理：主人显式请求放宽项目「${handoff.project_name}」为不限常驻机器`
            : handoff.machines_action === 'replace'
              ? `常驻机器接替：将项目「${handoff.project_name}」的旧设备范围替换为目标设备`
              : `常驻机器清理：从项目「${handoff.project_name}」移出旧设备`;
          const staged = deps.configProposals.proposeAction({
            actionId: 'project.machines.update',
            params: { project_id: handoff.project_id, machines: handoff.after_machines },
            projectId: handoff.project_id,
            actor: actorId,
            origin: 'owner',
            reason,
            idempotencyKey: idemKey,
          });
          handoff.proposal_id = staged.proposal.id;
          handoff.proposal_status = staged.proposal.status === 'pending'
            ? 'pending'
            : staged.proposal.status === 'applied'
              ? 'applied'
              : 'rejected';
        }
        deps.publishChanged();
      }

      sendJson(response, 200, { preview });
    } catch (error) {
      if (error instanceof MachineReplacementConflictError) {
        sendJson(response, 409, { error: error.message, code: error.code });
        return;
      }
      throw error;
    }
  }

  async function handleApply({ request, response, visitor }: Asked & { visitor: Visitor }): Promise<void> {
    deps.requireSteady('接替旧设备或清理失效登记');
    const body = await deps.readJson(request);
    requireOperator(request, visitor);
    const { actorId, scopeHash } = operatorBinding(visitor);
    const ctx: Ctx = { actor: actorId };

    try {
      const parsed = parseStrictApplyBody(body);
      // Check idempotent replay AFTER owner auth and BEFORE probing target paths or state-stale
      // validation so safe retries after a lost response succeed even if the first commit retired
      // the old machine or target went offline later.
      const replay = deps.ledger.replacementStore.findReplay(parsed.idempotency_key, parsed.plan_id, actorId, scopeHash);
      if (replay) {
        sendJson(response, 200, replay);
        return;
      }

      const persisted = deps.ledger.replacementStore.get(actorId, scopeHash, parsed.plan_id);
      const verified = persisted
        ? await verifyTargetPaths({
          mode: persisted.decision.mode,
          old_uid: persisted.decision.old_uid,
          target_uid: persisted.decision.target_uid,
          project_ids: [...persisted.decision.project_ids],
          source_decisions: persisted.decision.source_decisions.map((item) => (
            item.action === 'remap'
              ? { project_id: item.project_id, source_id: item.source_id, action: 'remap', path: item.path }
              : { project_id: item.project_id, source_id: item.source_id, action: item.action }
          )),
        })
        : new Map<string, VerifiedPathEntry>();

      requireOperator(request, visitor);
      deps.requireSteady('接替旧设备或清理失效登记');
      // Keep the receipt request-local. A rolled-back apply must leave the live session intact.
      let revocation: ReturnType<DesktopDevices['revokeForMachineUid']> | undefined;
      const { result, routerChanged } = deps.ledger.replacementStore.apply(parsed, observe, verified, ctx, scopeHash, {
        revokeDesktopBindings: revokeDesktopBindings ?? (desktopDevices ? (uid, actor) => {
          revocation = desktopDevices.revokeForMachineUid(uid, actor);
          return { revoked_install_ids: revocation.revokedInstallIds };
        } : undefined),
      });
      if (revocation && desktopDevices) {
        desktopDevices.forgetRevokedTickets(revocation.revokedInstallIds, revocation.revokedSessionIds);
        deps.onDeviceRevoked(revocation);
      }
      if (routerChanged) deps.kickSession();
      deps.publishChanged();
      sendJson(response, 200, result);
    } catch (error) {
      if (error instanceof MachineReplacementConflictError) {
        sendJson(response, 409, { error: error.message, code: error.code });
        return;
      }
      if (error instanceof ConfigConflict) {
        sendJson(response, 409, { error: '机器、项目、放置或任务状态在预览后发生了变化，请重新核对预览后再确认', code: 'PLAN_STALE' });
        return;
      }
      if (error instanceof HttpError) throw error;
      throw error;
    }
  }

  const routes: Route[] = [
    { method: 'POST', path: '/api/machines/replacement/preview', outside: true, handle: handlePreview },
    { method: 'POST', path: '/api/machines/replacement/apply', outside: true, handle: handleApply },
    { method: 'DELETE', path: '/api/machines/:id', outside: true, handle: ({ response, url, params }) => deps.deleteMachine(response, deps.accountId(params[0]!), url.searchParams.get('confirm') === '1') },
  ];
  return routes;
}
