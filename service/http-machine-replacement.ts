// HTTP handlers for permanent-machine replacement and stale-registration cleanup.
// Keeps `service/http.ts` slim while reusing existing node directory probing (`browse_dirs`),
// owner session auth, steady-state guards, and SSE change notifications.
import type { IncomingMessage, ServerResponse } from 'node:http';
import type {
  MachineReplacementApplyRequest,
  MachineReplacementPreviewRequest,
  SoleMachineDecision,
  SourceReplacementDecision,
} from '../shared/machine-replacement.ts';
import type { Ctx } from './db.ts';
import { ConfigConflict, InputError } from './errors.ts';
import { HttpError, sendJson } from './http-response.ts';
import type { Ledger, MachineRecord } from './ledger.ts';
import { MachineReplacementConflictError, type LiveMachineObservation, type VerifiedPathEntry } from './machine-replacement-store.ts';
import { NodeAway, NodeCommandTimeout, NodeRefused, type Nodes } from './nodes.ts';

const DIR_PROBE_TIMEOUT_MS = 10_000;
const DIR_COMMAND_TIMEOUT_MS = 15_000;
const DIR_PROBE_CONCURRENCY = 4;

const PREVIEW_KEYS = new Set([
  'old_uid',
  'mode',
  'target_uid',
  'source_decisions',
  'sole_machine_decisions',
  'project_ids',
  'retire_old',
  'repin_unfinished_tasks',
]);

const APPLY_KEYS = new Set([
  ...PREVIEW_KEYS,
  'plan_id',
  'plan_fingerprint',
  'decision_hash',
  'idempotency_key',
  'confirm_l2_changes',
  'confirm_widen_projects',
  'confirm_default_changes',
  'acknowledge_offline_output_risk',
]);

export interface MachineReplacementHttpDeps {
  readonly actor: string;
  readonly ledger: Pick<Ledger, 'listMachines' | 'runOutputCaptureMeta' | 'machineReplacement'>;
  readonly nodes: Pick<Nodes, 'connected' | 'lastSeen' | 'reportedRuns' | 'reportedOutput' | 'reportedExecutors'> & Partial<Pick<Nodes, 'send'>>;
  readonly readJson: (request: IncomingMessage) => Promise<Record<string, unknown>>;
  readonly requireSteady: (what: string) => void;
  readonly kickSession: () => void;
  readonly publishChanged: () => void;
}

function parseSourceDecisions(raw: unknown): SourceReplacementDecision[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) throw new InputError('source_decisions 应为数组');
  return raw.map((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new InputError('目录处理项格式不正确');
    const obj = item as Record<string, unknown>;
    const projectId = typeof obj.project_id === 'string' ? obj.project_id.trim() : '';
    const sourceId = typeof obj.source_id === 'string' ? obj.source_id.trim() : '';
    const action = obj.action;
    if (!projectId || !sourceId) throw new InputError('目录处理项缺少 project_id 或 source_id');
    if (action !== 'remap' && action !== 'keep' && action !== 'remove') {
      throw new InputError(`不支持的目录处理方式：${String(action)}`);
    }
    const path = typeof obj.path === 'string' ? obj.path.trim() : undefined;
    return { project_id: projectId, source_id: sourceId, action, ...(path !== undefined ? { path } : {}) };
  });
}

function parseSoleDecisions(raw: unknown): SoleMachineDecision[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) throw new InputError('sole_machine_decisions 应为数组');
  return raw.map((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new InputError('唯一允许设备处理项格式不正确');
    const obj = item as Record<string, unknown>;
    const projectId = typeof obj.project_id === 'string' ? obj.project_id.trim() : '';
    const action = obj.action;
    if (!projectId) throw new InputError('唯一允许设备处理项缺少 project_id');
    if (action !== 'keep_restricted' && action !== 'widen_all') {
      throw new InputError(`不支持的唯一允许设备处理方式：${String(action)}`);
    }
    return { project_id: projectId, action };
  });
}

function parseStringArrayOpt(raw: unknown, label: string): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || !raw.every((item) => typeof item === 'string')) {
    throw new InputError(`${label} 应为字符串数组`);
  }
  return raw as string[];
}

function parsePreviewBody(body: Record<string, unknown>, allowedKeys: ReadonlySet<string>): MachineReplacementPreviewRequest {
  for (const key of Object.keys(body)) {
    if (!allowedKeys.has(key)) throw new InputError(`未知参数：${key}`);
  }
  const oldUid = typeof body.old_uid === 'string' ? body.old_uid.trim() : '';
  if (!oldUid) throw new InputError('缺少要处理的旧设备登记标识');
  const mode = body.mode;
  if (mode !== 'replace' && mode !== 'retire') throw new InputError('mode 必须是 replace 或 retire');
  const targetUid = body.target_uid === undefined || body.target_uid === null || body.target_uid === ''
    ? null
    : typeof body.target_uid === 'string'
      ? body.target_uid.trim()
      : (() => { throw new InputError('target_uid 应为字符串或 null'); })();
  if (body.retire_old !== undefined && typeof body.retire_old !== 'boolean') {
    throw new InputError('retire_old 应为布尔值');
  }
  if (body.repin_unfinished_tasks !== undefined && typeof body.repin_unfinished_tasks !== 'boolean') {
    throw new InputError('repin_unfinished_tasks 应为布尔值');
  }
  return {
    old_uid: oldUid,
    mode,
    target_uid: targetUid,
    source_decisions: parseSourceDecisions(body.source_decisions),
    sole_machine_decisions: parseSoleDecisions(body.sole_machine_decisions),
    project_ids: parseStringArrayOpt(body.project_ids, 'project_ids'),
    ...(body.retire_old !== undefined ? { retire_old: body.retire_old } : {}),
    ...(body.repin_unfinished_tasks !== undefined ? { repin_unfinished_tasks: body.repin_unfinished_tasks } : {}),
  };
}

function parseApplyBody(body: Record<string, unknown>): MachineReplacementApplyRequest {
  const base = parsePreviewBody(body, APPLY_KEYS);
  const planFingerprint = typeof body.plan_fingerprint === 'string' ? body.plan_fingerprint.trim() : '';
  if (!planFingerprint) throw new InputError('缺少预览指纹，请先预览影响后再确认执行');
  if (body.plan_id !== undefined && typeof body.plan_id !== 'string') {
    throw new InputError('plan_id 应为字符串');
  }
  if (body.decision_hash !== undefined && typeof body.decision_hash !== 'string') {
    throw new InputError('decision_hash 应为字符串');
  }
  if (body.idempotency_key !== undefined && typeof body.idempotency_key !== 'string') {
    throw new InputError('idempotency_key 应为字符串');
  }
  if (body.confirm_l2_changes !== undefined && typeof body.confirm_l2_changes !== 'boolean') {
    throw new InputError('confirm_l2_changes 应为布尔值');
  }
  if (body.acknowledge_offline_output_risk !== undefined && typeof body.acknowledge_offline_output_risk !== 'boolean') {
    throw new InputError('acknowledge_offline_output_risk 应为布尔值');
  }
  return {
    ...base,
    ...(typeof body.plan_id === 'string' && body.plan_id.trim() ? { plan_id: body.plan_id.trim() } : {}),
    plan_fingerprint: planFingerprint,
    ...(typeof body.decision_hash === 'string' && body.decision_hash.trim() ? { decision_hash: body.decision_hash.trim() } : {}),
    ...(typeof body.idempotency_key === 'string' ? { idempotency_key: body.idempotency_key } : {}),
    ...(body.confirm_l2_changes !== undefined ? { confirm_l2_changes: body.confirm_l2_changes } : {}),
    confirm_widen_projects: parseStringArrayOpt(body.confirm_widen_projects, 'confirm_widen_projects'),
    confirm_default_changes: parseStringArrayOpt(body.confirm_default_changes, 'confirm_default_changes'),
    ...(body.acknowledge_offline_output_risk !== undefined
      ? { acknowledge_offline_output_risk: body.acknowledge_offline_output_risk }
      : {}),
  };
}

function classifyDirProbeError(error: unknown): VerifiedPathEntry {
  if (error instanceof NodeAway) {
    return { status: 'unverified_offline', error: '目标设备已断开连接，无法核对目录' };
  }
  if (error instanceof NodeCommandTimeout) {
    return { status: 'check_failed', error: '目录核对超时，请稍后重试' };
  }
  if (error instanceof NodeRefused) {
    if (error.message.includes('不认识的命令')) {
      return { status: 'check_failed', error: '目标设备客户端版本较旧，尚未支持远程目录核对，请先升级节点' };
    }
    if (/打不开目录|不是文件夹|不存在|ENOENT|绝对路径/.test(error.message)) {
      return { status: 'missing', error: error.message };
    }
    return { status: 'check_failed', error: error.message };
  }
  return { status: 'check_failed', error: error instanceof Error ? error.message : String(error) };
}

export function createMachineReplacementHttp(deps: MachineReplacementHttpDeps) {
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

  async function verifyTargetPaths(request: MachineReplacementPreviewRequest): Promise<Map<string, VerifiedPathEntry>> {
    const verified = new Map<string, VerifiedPathEntry>();
    if (request.mode !== 'replace' || !request.target_uid) return verified;

    // First dry-run preview without probes discovers the exact set of remapped folder paths.
    // Runs outside any SQLite write lock so remote node I/O never blocks ledger writes.
    const initial = deps.ledger.machineReplacement.preview(request, observe, verified, deps.actor, false);
    const target = initial.target_machine;
    if (!target || !target.connected) return verified;

    const toCheck: { key: string; path: string }[] = [];
    for (const project of initial.projects) {
      if (!project.selected) continue;
      for (const source of project.folder_sources) {
        if (source.action === 'remap') {
          toCheck.push({ key: `${project.project_id}:${source.source_id}`, path: source.mapped_path });
        }
      }
    }
    if (toCheck.length === 0) return verified;

    if (!deps.nodes.send) {
      for (const item of toCheck) {
        verified.set(item.key, { status: 'check_failed', error: '当前服务不支持远程目录核对' });
      }
      return verified;
    }

    const uniquePaths = [...new Set(toCheck.map((item) => item.path))];
    const byPath = new Map<string, VerifiedPathEntry>();
    let cursor = 0;
    const workerCount = Math.min(DIR_PROBE_CONCURRENCY, uniquePaths.length);
    await Promise.all(Array.from({ length: workerCount }, async () => {
      while (cursor < uniquePaths.length) {
        const path = uniquePaths[cursor]!;
        cursor += 1;
        if (!path.trim()) {
          byPath.set(path, { status: 'missing', error: '目录路径不能为空' });
          continue;
        }
        try {
          await deps.nodes.send!(target.id, { kind: 'browse_dirs', path }, DIR_PROBE_TIMEOUT_MS);
          byPath.set(path, { status: 'verified' });
        } catch (error) {
          byPath.set(path, classifyDirProbeError(error));
        }
      }
    }));

    for (const item of toCheck) {
      verified.set(item.key, byPath.get(item.path) ?? { status: 'check_failed', error: '未完成目录核对' });
    }
    return verified;
  }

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

    async preview(request: IncomingMessage, response: ServerResponse): Promise<void> {
      const body = await deps.readJson(request);
      const parsed = parsePreviewBody(body, PREVIEW_KEYS);
      const verified = await verifyTargetPaths(parsed);
      const preview = deps.ledger.machineReplacement.preview(parsed, observe, verified, deps.actor, true);
      sendJson(response, 200, { preview });
    },

    async apply(request: IncomingMessage, response: ServerResponse): Promise<void> {
      deps.requireSteady('接替旧设备或清理失效登记');
      const body = await deps.readJson(request);
      const parsed = parseApplyBody(body);
      const ctx: Ctx = { actor: deps.actor };

      try {
        // Check idempotent replay AFTER owner auth and BEFORE probing target paths or state-stale
        // validation so safe retries after a lost response succeed even if the first commit retired
        // the old machine or target went offline later.
        const replay = parsed.idempotency_key
          ? deps.ledger.machineReplacement.findReplay(parsed.idempotency_key, parsed, ctx.actor)
          : null;
        if (replay) {
          sendJson(response, 200, replay);
          return;
        }

        const verified = await verifyTargetPaths(parsed);
        const { result, routerChanged } = deps.ledger.machineReplacement.apply(parsed, observe, verified, ctx);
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
    },
  };
}
