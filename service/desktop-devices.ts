// Server-side authority for Desktop installation identity, zero-secret session binding,
// challenge-response HMAC verification, one-way revocation (session + binding + node token),
// existing-node proof-of-possession linking, execution opt-in/disable, and runtime bootstrap auth.
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  DESKTOP_ERROR_CODES,
  isDesktopActionKind,
  isValidAppVersion,
  isValidHexSecret,
  isValidHmacProof,
  isValidInstallId,
  isValidTicket,
  normalizeArch,
  normalizePlatform,
  sanitizeDeviceLabel,
  type DesktopActionKind,
  type DesktopClientRecord,
  type DesktopClientView,
  type DesktopErrorCode,
  type OriginExecutionState,
  type VerifiedOriginSnapshot,
} from '../shared/client-device.ts';
import type { ConsoleSession, Ctx, Ledger, MachineRecord } from './ledger.ts';

const BIND_TICKET_TTL_MS = 60_000;
const RUNTIME_TICKET_TTL_MS = 10 * 60_000;
const ENABLE_TICKET_TTL_MS = 15 * 60_000;
const MAX_PENDING_TICKETS = 64;
const BIND_RATE_WINDOW_MS = 60_000;
const BIND_RATE_MAX_PER_SESSION = 16;

interface BindTicket {
  sessionId: string;
  outside: boolean;
  expiresAt: number;
}

interface ActionTicket {
  sessionId: string;
  outside: boolean;
  installId: string;
  action: DesktopActionKind;
  expiresAt: number;
}

export class DesktopAuthError extends Error {
  readonly status: number;
  readonly code?: DesktopErrorCode;
  constructor(status: number, message: string, code?: DesktopErrorCode) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export interface DesktopDevicesOptions {
  ledger: Ledger;
  isMachineConnected?: (machineId: string) => boolean;
  now?: () => number;
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function computeHmacProof(secretHashHex: string, action: string, ticket: string, installId: string): string {
  return createHmac('sha256', secretHashHex)
    .update(`tycho-desktop-v1:${action}:${ticket}:${installId}`)
    .digest('hex');
}

function sameHash(aHex: string, bHex: string): boolean {
  if (aHex.length !== bHex.length) return false;
  return timingSafeEqual(Buffer.from(aHex, 'utf8'), Buffer.from(bHex, 'utf8'));
}

export function createDesktopDevices(options: DesktopDevicesOptions) {
  const { ledger, isMachineConnected = () => false, now = Date.now } = options;
  const bindTickets = new Map<string, BindTicket>();
  const actionTickets = new Map<string, ActionTicket>();
  const bindAttemptsBySession = new Map<string, number[]>();

  const iso = (ms = now()): string => new Date(ms).toISOString();

  function enforceBindRateLimit(sessionId: string): void {
    const stamp = now();
    const recent = (bindAttemptsBySession.get(sessionId) ?? []).filter((at) => stamp - at < BIND_RATE_WINDOW_MS);
    if (recent.length >= BIND_RATE_MAX_PER_SESSION) {
      bindAttemptsBySession.set(sessionId, recent);
      throw new DesktopAuthError(429, '绑定请求过于频繁，请稍后再试', DESKTOP_ERROR_CODES.RATE_LIMITED);
    }
    recent.push(stamp);
    bindAttemptsBySession.set(sessionId, recent);
    if (bindAttemptsBySession.size > 512) {
      for (const [key, list] of bindAttemptsBySession) {
        if (list.every((at) => stamp - at >= BIND_RATE_WINDOW_MS)) bindAttemptsBySession.delete(key);
      }
    }
  }

  function pruneMap<T extends { expiresAt: number }>(map: Map<string, T>): void {
    const stamp = now();
    for (const [k, v] of map) {
      if (v.expiresAt <= stamp) map.delete(k);
    }
    while (map.size >= MAX_PENDING_TICKETS) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }

  function activeMachineByUid(uid: string | null): MachineRecord | undefined {
    if (!uid) return undefined;
    const found = ledger.listMachines().find((each) => each.uid === uid);
    return found && found.leftAt === undefined ? found : undefined;
  }

  function verifiedNode(raw: Record<string, unknown>, installId: string): MachineRecord | undefined {
    if (!isValidInstallId(raw.node_id) || !isValidTicket(raw.ticket) || !isValidHmacProof(raw.node_proof)) return;
    const uid = ledger.desktopStore.verifyNodeProof(raw.node_id, installId, raw.ticket, raw.node_proof, raw.managed === true);
    if (uid) return activeMachineByUid(uid);
  }

  function resolveClientState(
    record: DesktopClientRecord,
    projectId?: string,
  ): {
    machine: MachineRecord | undefined;
    connected: boolean;
    executionState: OriginExecutionState;
    projectState?: OriginExecutionState;
    projectAuthorized?: boolean;
  } {
    if (record.revoked_at !== null || !record.execution_opt_in || !record.machine_uid) {
      return {
        machine: undefined,
        connected: false,
        executionState: 'console_only',
        ...(projectId === undefined ? {} : { projectState: 'console_only', projectAuthorized: false }),
      };
    }
    const machine = activeMachineByUid(record.machine_uid);
    if (!machine || machine.nodeId !== record.node_id) {
      return {
        machine: undefined,
        connected: false,
        executionState: 'revoked_or_superseded',
        ...(projectId === undefined ? {} : { projectState: 'revoked_or_superseded', projectAuthorized: false }),
      };
    }
    const connected = isMachineConnected(machine.id);
    const executionState: OriginExecutionState = connected ? 'ready' : 'offline';
    if (projectId === undefined) {
      return { machine, connected, executionState };
    }
    const range = ledger.machineRange({ project_id: projectId });
    const allowed = ledger.machineAllowedInRange(range, machine);
    if (!allowed) {
      return {
        machine,
        connected,
        executionState,
        projectState: 'unauthorized_project',
        projectAuthorized: false,
      };
    }
    return {
      machine,
      connected,
      executionState,
      projectState: connected ? 'ready' : 'offline',
      projectAuthorized: true,
    };
  }

  function toView(record: DesktopClientRecord, opts: { projectId?: string; current?: boolean } = {}): DesktopClientView {
    const resolved = resolveClientState(record, opts.projectId);
    return {
      install_id: record.install_id,
      device_label: record.device_label,
      platform: record.platform,
      arch: record.arch,
      app_version: record.app_version,
      execution_opt_in: record.execution_opt_in,
      machine_uid: record.machine_uid,
      machine_id: resolved.machine?.id ?? null,
      machine_connected: resolved.connected,
      execution_state: resolved.executionState,
      ...(resolved.projectState === undefined ? {} : { project_state: resolved.projectState }),
      ...(resolved.projectAuthorized === undefined ? {} : { project_authorized: resolved.projectAuthorized }),
      created_at: record.created_at,
      last_seen_at: record.last_seen_at,
      revoked_at: record.revoked_at,
      ...(opts.current === undefined ? {} : { current: opts.current }),
    };
  }

  function verifySessionAlive(sessionId: string, outside: boolean): ConsoleSession | undefined {
    const stamp = now();
    const session = ledger.listConsoleSessions().find((each) => each.id === sessionId);
    if (!session) return undefined;
    if (Boolean(session.outside) !== outside) return undefined;
    if (session.expires_at !== undefined && Date.parse(session.expires_at) <= stamp) return undefined;
    return session;
  }

  function verifyInstallRecord(
    installId: unknown,
    action: string,
    ticket: string,
    installSecret: unknown,
    proof?: unknown,
  ): DesktopClientRecord {
    if (!isValidInstallId(installId)) throw new DesktopAuthError(400, '桌面端安装标识格式无效');
    const existing = ledger.getDesktopClient(installId);
    if (!existing) throw new DesktopAuthError(404, '未找到该桌面端登记');
    // O-01: one-way revocation — revoked installations can never authenticate or resurrect.
    if (existing.revoked_at !== null) {
      throw new DesktopAuthError(403, '该桌面端登记已被撤销，请重置本机桌面身份后重新配对', DESKTOP_ERROR_CODES.DEVICE_REVOKED);
    }
    const hasProof = proof !== undefined && proof !== null && proof !== '';
    const hasSecret = installSecret !== undefined && installSecret !== null && installSecret !== '';
    if (!hasProof && !hasSecret) {
      throw new DesktopAuthError(400, '缺少桌面端认证凭据');
    }
    if (hasProof) {
      if (!isValidHmacProof(proof)) throw new DesktopAuthError(400, '桌面端挑战签名格式无效');
      const expectedProof = computeHmacProof(existing.secret_hash, action, ticket, existing.install_id);
      if (!sameHash(expectedProof, proof)) {
        throw new DesktopAuthError(403, '桌面端身份凭据校验失败');
      }
    }
    if (hasSecret) {
      if (!isValidHexSecret(installSecret)) throw new DesktopAuthError(400, '桌面端认证凭据格式无效');
      const secretHash = sha256Hex(installSecret);
      if (!sameHash(existing.secret_hash, secretHash)) {
        throw new DesktopAuthError(403, '桌面端身份凭据校验失败');
      }
    }
    return existing;
  }

  function verifyActionTicket(
    rawTicket: unknown,
    outside: boolean,
    expectedAction: DesktopActionKind,
    installId: unknown,
    installSecret: unknown,
    consume: boolean,
    proof?: unknown,
  ): { record: DesktopClientRecord; session: ConsoleSession } {
    pruneMap(actionTickets);
    if (!isValidTicket(rawTicket)) throw new DesktopAuthError(401, '操作凭证无效或已过期');
    const ticket = actionTickets.get(rawTicket);
    if (consume) actionTickets.delete(rawTicket);
    if (!ticket || ticket.outside !== outside || ticket.expiresAt <= now() || ticket.action !== expectedAction) {
      actionTickets.delete(rawTicket);
      throw new DesktopAuthError(401, '操作凭证无效或已过期');
    }
    const session = verifySessionAlive(ticket.sessionId, outside);
    if (!session || session.desktop_install_id !== ticket.installId) {
      actionTickets.delete(rawTicket);
      throw new DesktopAuthError(401, '控制台会话已失效，请重新登录');
    }
    if (installId !== ticket.installId) {
      actionTickets.delete(rawTicket);
      throw new DesktopAuthError(403, '操作凭证与当前桌面安装不匹配');
    }
    const record = verifyInstallRecord(installId, expectedAction, rawTicket, installSecret, proof);
    return { record, session };
  }

  const peekActionTicket = (
    rawTicket: unknown,
    outside: boolean,
    expectedAction: DesktopActionKind,
    installId: unknown,
    installSecret: unknown,
    proof?: unknown,
  ) => verifyActionTicket(rawTicket, outside, expectedAction, installId, installSecret, false, proof);

  const consumeActionTicket = (
    rawTicket: unknown,
    outside: boolean,
    expectedAction: DesktopActionKind,
    installId: unknown,
    installSecret: unknown,
    proof?: unknown,
  ) => verifyActionTicket(rawTicket, outside, expectedAction, installId, installSecret, true, proof);

  function revokeInstallation(installId: string, ctx: Ctx) {
    if (!isValidInstallId(installId)) throw new DesktopAuthError(400, 'install_id 格式无效');
    const result = ledger.revokeDesktopClient(installId, iso(), ctx);
    if (!result) throw new DesktopAuthError(404, '未找到该桌面端登记');
    return result;
  }

  function forgetRevokedTickets(revokedInstallIds: readonly string[], revokedSessionIds: readonly string[]) {
    const installations = new Set(revokedInstallIds);
    const sessions = new Set(revokedSessionIds);
    for (const [k, v] of bindTickets) {
      if (sessions.has(v.sessionId)) bindTickets.delete(k);
    }
    for (const [k, v] of actionTickets) {
      if (installations.has(v.installId) || sessions.has(v.sessionId)) actionTickets.delete(k);
    }
    for (const sid of sessions) bindAttemptsBySession.delete(sid);
  }

  return {
    createBindChallenge(session: ConsoleSession, outside: boolean): { ticket: string; expires_at: string } {
      enforceBindRateLimit(session.id);
      pruneMap(bindTickets);
      const ticket = randomBytes(32).toString('hex');
      const expiresAt = now() + BIND_TICKET_TTL_MS;
      bindTickets.set(ticket, { sessionId: session.id, outside, expiresAt });
      return { ticket, expires_at: iso(expiresAt) };
    },

    completeBind(
      raw: Record<string, unknown>,
      outside: boolean,
    ): { device: DesktopClientView } {
      pruneMap(bindTickets);
      const rawTicket = raw.ticket;
      if (!isValidTicket(rawTicket)) throw new DesktopAuthError(401, '绑定凭证无效或已过期');
      const ticket = bindTickets.get(rawTicket);
      // Single-use: consume immediately even if subsequent validation fails.
      bindTickets.delete(rawTicket);
      if (!ticket || ticket.outside !== outside || ticket.expiresAt <= now()) {
        throw new DesktopAuthError(401, '绑定凭证无效或已过期');
      }
      const session = verifySessionAlive(ticket.sessionId, outside);
      if (!session) throw new DesktopAuthError(401, '控制台会话已失效，请重新登录');
      enforceBindRateLimit(session.id);
      if (!isValidInstallId(raw.install_id)) throw new DesktopAuthError(400, 'install_id 格式无效');

      const installId = raw.install_id;
      if (session.desktop_install_id && session.desktop_install_id !== installId) {
        throw new DesktopAuthError(
          409,
          '当前会话已绑定到另一台桌面端安装，禁止静默覆盖；请退出登录后重新绑定',
          DESKTOP_ERROR_CODES.SESSION_ALREADY_BOUND,
        );
      }

      const deviceLabel = sanitizeDeviceLabel(raw.device_label);
      const platform = normalizePlatform(raw.platform);
      const arch = normalizeArch(raw.arch);
      const appVersion = isValidAppVersion(raw.app_version) ? raw.app_version.trim() : '0.0.0';
      const at = iso();

      const existing = ledger.getDesktopClient(installId);
      let nextRecord: DesktopClientRecord;
      if (existing) {
        // O-01: verifyInstallRecord refuses revoked_at !== null with 403 DEVICE_REVOKED,
        // and accepts HMAC challenge-response `proof` without requiring repeated `install_secret`.
        verifyInstallRecord(installId, 'bind', rawTicket, raw.install_secret, raw.proof);
        nextRecord = {
          ...existing,
          device_label: deviceLabel,
          platform,
          arch,
          app_version: appVersion,
          last_seen_at: at,
        };
      } else {
        // Initial registration requires the installation secret once to derive `secret_hash`.
        if (!isValidHexSecret(raw.install_secret)) throw new DesktopAuthError(400, 'install_secret 格式无效');
        const secretHash = sha256Hex(raw.install_secret);
        if (raw.proof !== undefined && raw.proof !== null && raw.proof !== '') {
          if (!isValidHmacProof(raw.proof)) throw new DesktopAuthError(400, '桌面端挑战签名格式无效');
          const expectedProof = computeHmacProof(secretHash, 'bind', rawTicket, installId);
          if (!sameHash(expectedProof, raw.proof)) {
            throw new DesktopAuthError(403, '桌面端挑战签名校验失败');
          }
        }
        // Default strictly to console-only: never auto-enable execution or inherit by display name.
        nextRecord = {
          install_id: installId,
          secret_hash: secretHash,
          device_label: deviceLabel,
          platform,
          arch,
          app_version: appVersion,
          machine_uid: null,
          execution_opt_in: false,
          created_at: at,
          last_seen_at: at,
          revoked_at: null,
        };
      }

      const candidate = verifiedNode(raw, installId);
      const inspected = raw.node_proof !== undefined || raw.checked_local === true;
      const bound = ledger.upsertAndBindDesktopClient(
        session.id,
        nextRecord,
        at,
        { actor: `console:${session.id}` },
        nextRecord.host_id,
        inspected ? { uid: candidate?.uid, managed: raw.managed === true } : undefined,
      );
      if (!bound.ok) {
        if (bound.reason === 'device_revoked') {
          throw new DesktopAuthError(403, '该桌面端登记已被撤销，请重置本机桌面身份后重新配对', DESKTOP_ERROR_CODES.DEVICE_REVOKED);
        }
        if (bound.reason === 'session_already_bound') {
          throw new DesktopAuthError(409, '当前会话已绑定到另一台桌面端安装', DESKTOP_ERROR_CODES.SESSION_ALREADY_BOUND);
        }
        if (bound.reason === 'duplicate_key') {
          throw new DesktopAuthError(403, '桌面端身份凭据已被其他安装使用');
        }
        throw new DesktopAuthError(401, '控制台会话已失效，请重新登录');
      }
      const device = toView(bound.record, { current: true });
      if (inspected && (raw.node_proof !== undefined || device.machine_uid)) {
        device.candidate_state = !candidate ? 'invalid'
          : device.machine_uid && device.machine_uid !== candidate.uid ? 'conflict'
          : isMachineConnected(candidate.id) ? 'online' : 'offline';
      }
      return { device };
    },

    createActionTicket(
      session: ConsoleSession,
      outside: boolean,
      rawAction: unknown,
    ): { ticket: string; expires_at: string; action: DesktopActionKind } {
      if (!isDesktopActionKind(rawAction)) throw new DesktopAuthError(400, '不支持的桌面操作类型');
      if (!session.desktop_install_id) {
        throw new DesktopAuthError(409, '当前会话尚未完成桌面端身份绑定');
      }
      const existing = ledger.getDesktopClient(session.desktop_install_id);
      if (!existing || existing.revoked_at !== null) {
        throw new DesktopAuthError(409, '当前桌面端登记不可用，请重新连接');
      }
      pruneMap(actionTickets);
      const ticket = randomBytes(32).toString('hex');
      const ttl = rawAction === 'enable_execution'
        ? ENABLE_TICKET_TTL_MS
        : rawAction === 'runtime_bootstrap'
          ? RUNTIME_TICKET_TTL_MS
          : BIND_TICKET_TTL_MS;
      const expiresAt = now() + ttl;
      actionTickets.set(ticket, {
        sessionId: session.id,
        outside,
        installId: session.desktop_install_id,
        action: rawAction,
        expiresAt,
      });
      return { ticket, expires_at: iso(expiresAt), action: rawAction };
    },

    peekActionTicket,
    consumeActionTicket,

    // Links a Desktop installation to an ALREADY registered node ONLY by cryptographic proof
    // of the node's live `node_token` (never hostname, IP, or display name). Never duplicates
    // machines and never alters project scope, directory permissions, or logins.
    linkExistingMachine(
      raw: Record<string, unknown>,
      outside: boolean,
    ): { device: DesktopClientView } {
      const { record, session } = consumeActionTicket(
        raw.ticket,
        outside,
        'enable_execution',
        raw.install_id,
        raw.install_secret,
        raw.proof,
      );
      const nodeId = typeof raw.node_id === 'string' ? raw.node_id.trim() : '';
      const nodeToken = typeof raw.node_token === 'string' ? raw.node_token.trim() : '';
      if (session.desktop_unverified) throw new DesktopAuthError(409, '请先核对原设备并重新检测。');
      const external = raw.node_proof !== undefined;
      if (!nodeId || (!external && !nodeToken) || (external && raw.managed === true)) {
        throw new DesktopAuthError(400, '缺少节点身份或节点认证凭据');
      }
      const machine = external ? verifiedNode(raw, record.install_id) : ledger.machineByNodeToken(sha256Hex(nodeToken));
      if (!machine || machine.nodeId !== nodeId || machine.leftAt !== undefined || machine.ephemeral) {
        throw new DesktopAuthError(403, '节点凭据校验失败，或该机器登记已失效');
      }
      if (record.machine_uid && (record.machine_uid !== machine.uid || record.node_id !== nodeId)) {
        throw new DesktopAuthError(409, '原设备关联已变化，请先核对并解除原关联。');
      }
      if (machine.poolId !== undefined) {
        throw new DesktopAuthError(
          400,
          '算力池节点不能绑定为个人桌面端本机执行设备',
          DESKTOP_ERROR_CODES.POOL_NODE_NOT_PERSONAL_DEVICE,
        );
      }
      const updated = ledger.updateDesktopClient(
        record.install_id,
        {
          machine_uid: machine.uid,
          node_id: machine.nodeId ?? null,
          execution_opt_in: true,
          last_seen_at: iso(),
        },
        'desktop_client.link_machine',
        { machine_uid: machine.uid, machine_id: machine.id, node_id: machine.nodeId ?? null,
          ...(external ? { external_cli_uid: machine.uid } : {}) },
        { actor: `console:${session.id}` },
      );
      if (!updated) throw new DesktopAuthError(404, '未找到该桌面端登记');
      return { device: toView(updated, { current: true }) };
    },

    disableExecutionForSession(
      session: ConsoleSession,
      ctx: Ctx,
    ): { device: DesktopClientView | null } {
      if (!session.desktop_install_id) return { device: null };
      const updated = ledger.updateDesktopClient(
        session.desktop_install_id,
        {
          execution_opt_in: false,
          machine_uid: null,
          node_id: null,
          last_seen_at: iso(),
        },
        'desktop_client.disable_execution',
        {},
        ctx,
      );
      forgetRevokedTickets([session.desktop_install_id], []);
      return { device: updated ? toView(updated, { current: true }) : null };
    },

    revokeDesktopClient(
      installId: string,
      ctx: Ctx,
    ): { device: DesktopClientView; revokedSessionIds: string[]; revokedMachineId: string | null } {
      const result = revokeInstallation(installId, ctx);
      forgetRevokedTickets([installId], result.revokedSessionIds);
      return {
        device: toView(result.record),
        revokedSessionIds: result.revokedSessionIds,
        revokedMachineId: result.revokedMachineId,
      };
    },

    // Stable read & revocation entry points exposed for #226 machine-replacement/retirement reuse
    // without touching replacement-domain storage. Never copies or migrates desktop bindings.
    listForMachineUid(machineUid: string) {
      return ledger.desktopStore.listByMachineUid(machineUid);
    },

    // Retirement owns the outer transaction. Invalidate tickets only after it commits.
    forgetRevokedTickets,
    revokeForMachineUid(
      machineUid: string,
      ctx: Ctx,
    ): { revokedInstallIds: string[]; revokedSessionIds: string[]; revokedMachineId: string | null } {
      const bound = ledger.desktopStore.listByMachineUid(machineUid);
      const revokedInstallIds: string[] = [];
      const revokedSessionIds: string[] = [];
      let revokedMachineId: string | null = null;
      for (const item of bound) {
        const res = revokeInstallation(item.install_id, ctx);
        revokedInstallIds.push(item.install_id);
        revokedSessionIds.push(...res.revokedSessionIds);
        if (res.revokedMachineId) revokedMachineId = res.revokedMachineId;
      }
      return { revokedInstallIds, revokedSessionIds: [...new Set(revokedSessionIds)], revokedMachineId };
    },

    currentSessionDevice(session: ConsoleSession, projectId?: string): DesktopClientView | null {
      const installId = session.desktop_install_id;
      if (!installId) return null;
      const record = ledger.getDesktopClient(installId);
      if (!record || record.revoked_at !== null) return null;
      const view = toView(record, { projectId, current: true });
      if (session.desktop_unverified && record.machine_uid) {
        view.execution_state = 'revoked_or_superseded';
        view.machine_connected = false;
        if (projectId) {
          view.project_state = view.execution_state;
          view.project_authorized = false;
        }
      }
      return view;
    },

    listDesktopClients(currentInstallId?: string): DesktopClientView[] {
      return ledger.listDesktopClients()
        .filter((each) => each.revoked_at === null)
        .sort((a, b) => b.last_seen_at.localeCompare(a.last_seen_at))
        .map((each) => toView(each, { current: each.install_id === currentInstallId }));
    },

    // Server-side authoritative capture of sending device at message/input submission time.
    // Never trusts headers, IP, User-Agent, hostname, or client body claims.
    captureConsoleOrigin(session: ConsoleSession): VerifiedOriginSnapshot {
      const at = iso();
      const installId = session.desktop_install_id;
      if (!installId) {
        return { kind: 'browser', channel: 'console', captured_at: at };
      }
      const record = ledger.getDesktopClient(installId);
      if (!record || record.revoked_at !== null) {
        return { kind: 'browser', channel: 'console', captured_at: at };
      }
      const machineUid = record.execution_opt_in && !session.desktop_unverified ? record.machine_uid : null;
      const activeMachine = activeMachineByUid(machineUid);
      return {
        kind: 'desktop',
        install_id: record.install_id,
        device_label: record.device_label,
        platform: record.platform,
        machine_uid: machineUid,
        machine_name: activeMachine?.id ?? null,
        channel: 'console',
        captured_at: at,
      };
    },
  };
}

export type DesktopDevices = ReturnType<typeof createDesktopDevices>;
