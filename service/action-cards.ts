// Zero-secret 3-state action card engine (`open` -> `in_progress` -> `completed | cancelled | expired`).
//
// Security contract (Fail-Closed):
//   - Agents may only request a sanitized card (`request`); raw secrets and external turns are rejected.
//   - A 256-bit single-use `ticket` is minted ONLY when an authenticated owner browser calls `begin`,
//     bound to `visitor.id` with a 5-minute TTL (card TTL 15 minutes), stored strictly as `sha256(ticket)`,
//     and never returned by MCP or `GET /api/action-cards`.
//   - `submit` and `complete` verify `X-Tycho-Card-Ticket` via `timingSafeEqual` + `bound_session_id`
//     and consume the card atomically in one SQLite CAS statement (`changes === 1`), burning `ticket_hash`.
//   - Completion wakes the requesting project strictly via a closed server-side sanitized template.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  ACTION_CARD_GLOBAL_QUOTA,
  ACTION_CARD_PROJECT_QUOTA,
  ACTION_CARD_TICKET_TTL_MS,
  ACTION_CARD_TTL_MS,
  isActionCardKind,
  type ActionCardKind,
  type ActionCardRecord,
  type ActionCardRequestResult,
  type ActionCardStatus,
  type ConfigProposalOrigin,
  type ConfigScope,
} from '../shared/config-parity.ts';
import { assertNoSecretMaterial } from './config-registry.ts';
import { DegradedError, InputError } from './errors.ts';
import { PolicyError } from './execution-policy.ts';
import { HttpError } from './http-response.ts';
import { accountCardTarget, confirmedGatewayPayload, gatewayDraft } from './gateway-card.ts';
import type { GatewayCardDraft } from '../shared/provider-form.ts';
import { ulid } from './ids.ts';
import type { Ledger } from './ledger.ts';
import type { LedgerConfigStore, StoredActionCardRow } from './ledger-config-store.ts';

const HEX_64_RE = /^[0-9a-f]{64}$/;

// `flow: true` are the 5 interactive cards: their `complete` is only accepted after the server
// itself verified the flow's terminal state, and they may never be closed by `submit`.
const CARD_META: Readonly<Record<ActionCardKind, { scope: ConfigScope; title: string; receipt: string; flow?: true }>> = {
  oauth_login_claude: { scope: 'global', title: '完成 Claude 账号 OAuth 授权', receipt: '主人已完成 Claude 账号 OAuth 授权登录', flow: true },
  oauth_login_codex: { scope: 'global', title: '完成 Codex 账号设备码登录', receipt: '主人已完成 Codex 账号设备码授权登录', flow: true },
  machine_executor_sign_in: { scope: 'global', title: '完成执行机器登录授权', receipt: '主人已完成目标机器执行器登录授权', flow: true },
  account_create_api_key: { scope: 'global', title: '填写 API Key 新建托管账号', receipt: '主人已完成 API Key 账号配置' },
  account_credential_rotate: { scope: 'global', title: '轮换托管账号凭据', receipt: '主人已完成账号凭据轮换' },
  admit_device_or_machine: { scope: 'global', title: '输入六位码审批设备或机器接入', receipt: '主人已完成设备或机器准入审批' },
  passphrase_manage: { scope: 'global', title: '管理控制台主人口令', receipt: '主人已完成控制台主人口令变更' },
  manage_console_sessions: { scope: 'global', title: '管理控制台已登录会话', receipt: '主人已完成控制台登录会话管理' },
  pool_create_with_token: { scope: 'global', title: '创建算力池并签发接入令牌', receipt: '主人已创建算力池并签发接入令牌' },
  pool_token_manage: { scope: 'global', title: '轮换或撤销算力池接入令牌', receipt: '主人已完成算力池接入令牌管理' },
  inbound_key_rotate: { scope: 'global', title: '轮换入站来源签名密钥', receipt: '主人已完成入站签名密钥轮换' },
  wecom_secret_set: { scope: 'global', title: '配置企业微信机器人密钥', receipt: '主人已完成企业微信密钥配置' },
  weixin_auth: { scope: 'global', title: '完成微信扫码或 PIN 授权', receipt: '主人已完成微信频道授权操作', flow: true },
  github_auth: { scope: 'global', title: '配置 GitHub 集成授权', receipt: '主人已完成 GitHub 集成授权操作', flow: true },
  machine_isolation_trust: { scope: 'global', title: '确认机器外部执行隔离信任', receipt: '主人已完成机器外部执行隔离信任配置' },
  security_setting_change: { scope: 'global', title: '修改安全红线配置项', receipt: '主人已完成安全红线配置项调整' },
  destructive_delete: { scope: 'project', title: '确认高危删除操作', receipt: '主人已完成高危删除确认操作' },
};

// What a card's press answers. `one_time_secret` is a plaintext that exists exactly once: it is
// returned to the authenticated browser in the `no-store` answer and written nowhere.
export interface ActionCardSubmitResult {
  readonly one_time_secret?: string;
  readonly clear_session_cookie?: boolean;
}

export type ActionCardSubmitHandler = (
  card: ActionCardRecord, payload: Record<string, unknown>, actor: string,
) => ActionCardSubmitResult | void;
export type ActionCardFlowVerifier = (card: ActionCardRecord, flowSessionId: string | null, actor: string) => void | Promise<void>;

export type ActionCardsLedger = Pick<
  Ledger,
  'configStore' | 'dispatchConditions' | 'noteAction' | 'transaction' | 'getProject' | 'receiveMessage' | 'loginPool' | 'listAccounts' | 'defaultAccountName'
>;

export interface ActionCardsOptions {
  readonly ledger: ActionCardsLedger;
  readonly onSubmit?: ActionCardSubmitHandler;
  // Fail-closed: a card whose flow the server cannot verify is never completed.
  readonly onVerifyComplete?: ActionCardFlowVerifier;
  readonly onChanged?: () => void;
  readonly onWakeScope?: (projectId: string, leadId: string | null) => void;
  readonly now?: () => number;
}

export interface RequestActionCardInput {
  readonly cardKind: ActionCardKind | string;
  readonly reason: string;
  readonly title?: string;
  readonly target?: string | Record<string, unknown> | null;
  readonly actionId?: string | null;
  readonly projectId: string | null;
  readonly leadId?: string | null;
  readonly segmentId?: string | null;
  readonly messageId?: string | null;
  readonly toolCallId?: string | null;
  readonly actor: string;
  readonly origin?: ConfigProposalOrigin | 'external';
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function parseParams(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function canonicalTarget(target: string | Record<string, unknown> | null | undefined): { params: Record<string, unknown>; targetKey: string } {
  if (target === undefined || target === null) return { params: {}, targetKey: '' };
  if (typeof target === 'string') {
    const trimmed = target.trim();
    return trimmed ? { params: { target: trimmed }, targetKey: trimmed } : { params: {}, targetKey: '' };
  }
  if (typeof target !== 'object' || Array.isArray(target)) {
    throw new InputError('target 参数必须为对象或字符串');
  }
  const sortedEntries = Object.entries(target)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  const params = Object.fromEntries(sortedEntries);
  return { params, targetKey: sortedEntries.length === 0 ? '' : JSON.stringify(params) };
}

// Strips `ticket_hash`, `ticket_expires_at`, and `target_key` so zero ticket material leaves the store.
function sanitizeCard(row: StoredActionCardRow): ActionCardRecord {
  return {
    id: row.id,
    created_at: row.created_at,
    expires_at: row.expires_at,
    card_kind: row.card_kind,
    action_id: row.action_id,
    scope: row.scope,
    project_id: row.project_id,
    lead_id: row.lead_id,
    segment_id: row.segment_id,
    message_id: row.message_id,
    tool_call_id: row.tool_call_id,
    origin: row.origin,
    title: row.title,
    reason: row.reason,
    params: parseParams(row.params_json),
    status: row.status,
    bound_session_id: row.bound_session_id,
    flow_session_id: row.flow_session_id,
    completed_at: row.completed_at,
    completed_by: row.completed_by,
    receipt_summary: row.receipt_summary,
    receipt_message_id: row.receipt_message_id,
  };
}

export function createActionCards(options: ActionCardsOptions) {
  const { ledger } = options;
  const now = options.now ?? Date.now;
  const nowIso = (): string => new Date(now()).toISOString();
  const store = (): LedgerConfigStore => ledger.configStore;

  function requireWritable(): void {
    const cond = ledger.dispatchConditions();
    if (cond.degraded) throw new DegradedError('账本不可用，服务处于降级模式，安全卡操作已暂停');
    if (cond.recovering) throw new HttpError(503, '服务正在恢复清点，请稍后再操作安全卡');
  }

  function tryExpire(): void {
    try {
      store().expireOverdueActionCards(nowIso());
    } catch {
      // Read paths stay resilient when ledger is read-only or degraded.
    }
  }

  function verifyTicket(card: StoredActionCardRow, ticket: string | undefined, sessionId: string, atMs: number): void {
    if (!sessionId) throw new HttpError(401, '需要已登录的控制台会话');
    if (typeof ticket !== 'string' || !HEX_64_RE.test(ticket)) {
      throw new HttpError(403, '缺少或格式无效的安全卡票据 X-Tycho-Card-Ticket');
    }
    if (card.status === 'expired' || Date.parse(card.expires_at) <= atMs) {
      store().expireOverdueActionCards(new Date(atMs).toISOString());
      throw new HttpError(410, '该安全卡已过期，请重新发起');
    }
    if (card.status !== 'in_progress') {
      throw new HttpError(409, '安全卡当前不在进行中状态，或已被消费');
    }
    if (card.bound_session_id !== sessionId) {
      throw new HttpError(403, '该安全卡已绑定至其他登录会话，禁止跨会话提交');
    }
    if (!card.ticket_hash || !card.ticket_expires_at || Date.parse(card.ticket_expires_at) <= atMs) {
      throw new HttpError(410, '安全卡操作票据已过期，请重新发起');
    }
    const actual = createHash('sha256').update(ticket, 'utf8').digest();
    const expected = Buffer.from(card.ticket_hash, 'hex');
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
      throw new HttpError(403, '安全卡操作票据校验失败');
    }
  }

  async function finalizeCard(
    id: string,
    input: { ticket: string | undefined; sessionId: string; actor: string; flowSessionId?: string | null; payload?: Record<string, unknown>; isSubmit: boolean },
  ): Promise<{ card: ActionCardRecord; one_time_secret?: string; clear_session_cookie?: boolean }> {
    requireWritable();
    const atMs = now();
    const at = new Date(atMs).toISOString();
    const existing = store().getActionCard(id);
    if (!existing) throw new HttpError(404, `找不到这个安全卡：${id}`);
    verifyTicket(existing, input.ticket, input.sessionId, atMs);
    const meta = CARD_META[existing.card_kind];
    const createsAccount = existing.card_kind === 'account_create_api_key';
    const submit = (): ActionCardSubmitResult => {
      if (!options.onSubmit) throw new HttpError(503, '这个服务没有启用安全卡执行器，不能提交这张卡片');
      const card = sanitizeCard(existing);
      const draft = createsAccount ? gatewayDraft(ledger, card.project_id, card.params) : undefined;
      const payload = input.payload ?? {};
      return options.onSubmit(card, draft ? confirmedGatewayPayload(draft, payload) : payload, input.actor) ?? {};
    };

    // Only the card's own shape may close it: a single-step card is submitted, an interactive one
    // is completed after the server verified the flow. Both are checked before anything is burnt.
    let outcome: ActionCardSubmitResult = {};
    if (meta.flow === true) {
      if (input.isSubmit) throw new HttpError(409, '这张安全卡要在真实交互流程结束后用 complete 结束，不能直接提交');
      if (!options.onVerifyComplete) throw new HttpError(503, '这个服务没有启用安全卡流程核验，不能完成需要真实交互的卡片');
      await options.onVerifyComplete(sanitizeCard(existing), input.flowSessionId ?? null, input.actor);
    } else {
      if (!input.isSubmit) throw new HttpError(409, '这张安全卡要用 submit 提交，不能直接 complete');
      if (!createsAccount) outcome = submit();
    }

    // Closed server-side sanitized template: never echoes submitted secrets or free-form user input.
    const receiptSummary = CARD_META[existing.card_kind].receipt;
    const finalized = ledger.transaction(() => {
      const consumed = store().consumeActionCard({
        id,
        nowIso: at,
        boundSessionId: input.sessionId,
        completedBy: input.actor,
        receiptSummary,
        receiptMessageId: null,
        flowSessionId: input.flowSessionId ?? null,
      });
      if (!consumed) {
        throw new HttpError(409, '安全卡已被消费或已过期，不能重复提交');
      }
      // Account creation joins this transaction. Its staged credential file is managed by Accounts.
      if (createsAccount) outcome = submit();
      let receiptMessageId: string | null = null;
      let finalRow = consumed;
      if (consumed.project_id) {
        let projectExists = false;
        try { ledger.getProject(consumed.project_id); projectExists = true; } catch { projectExists = false; }
        if (projectExists) {
          const msg = ledger.receiveMessage({
            channel: 'internal',
            externalId: `action-card:${consumed.id}`,
            actor: 'console',
            text: receiptSummary,
            projectId: consumed.project_id,
            ...(consumed.lead_id ? { leadId: consumed.lead_id } : {}),
            ...(consumed.segment_id ? { segmentId: consumed.segment_id } : {}),
          });
          receiptMessageId = msg.id;
          finalRow = store().setActionCardReceiptMessage(consumed.id, msg.id) ?? finalRow;
        }
      }
      ledger.noteAction('action_card.complete', { actor: input.actor }, {}, {
        card_id: consumed.id,
        card_kind: consumed.card_kind,
        ...(consumed.project_id ? { project_id: consumed.project_id } : {}),
        receipt_summary: receiptSummary,
        receipt_message_id: receiptMessageId,
      });
      return finalRow;
    });

    options.onChanged?.();
    if (finalized.project_id) options.onWakeScope?.(finalized.project_id, finalized.lead_id);
    return {
      card: sanitizeCard(finalized),
      ...(outcome.one_time_secret ? { one_time_secret: outcome.one_time_secret } : {}),
      ...(outcome.clear_session_cookie ? { clear_session_cookie: true } : {}),
    };
  }

  return {
    request(input: RequestActionCardInput): ActionCardRequestResult {
      if ((input.origin as string | undefined) === 'external') {
        throw new PolicyError('EXTERNAL_READ_ONLY', '安全护栏拒绝：外部来源回合禁止发起安全卡');
      }
      if (!isActionCardKind(input.cardKind)) {
        throw new InputError(`不支持的安全卡类型：${String(input.cardKind)}`);
      }
      const reason = input.reason.trim();
      if (!reason) throw new InputError('发起安全卡需要写明原因 reason');
      const titleInput = typeof input.title === 'string' && input.title.trim() !== '' ? input.title.trim() : null;
      assertNoSecretMaterial({ target: input.target, title: titleInput, reason }, 'request_action_card');

      const target = canonicalTarget(input.target);
      const { params, targetKey } = input.cardKind === 'account_create_api_key'
        ? canonicalTarget(accountCardTarget(ledger, input.projectId, target.params)) : target;
      const atMs = now();
      const at = new Date(atMs).toISOString();
      store().expireOverdueActionCards(at);

      const existing = store().findActiveActionCard(input.cardKind, targetKey, input.projectId);
      if (existing) {
        return {
          card_id: existing.id,
          card_kind: existing.card_kind,
          status: existing.status,
          deduped: true,
          expires_at: existing.expires_at,
          summary: existing.title,
        };
      }

      const { projectCount, globalCount } = store().countActiveActionCards(input.projectId);
      if (input.projectId !== null && projectCount >= ACTION_CARD_PROJECT_QUOTA) {
        throw new InputError(`当前项目待处理安全卡已达上限（最多 ${ACTION_CARD_PROJECT_QUOTA} 张），请等待主人处理或取消后再试`);
      }
      if (globalCount >= ACTION_CARD_GLOBAL_QUOTA) {
        throw new InputError(`系统待处理安全卡已达上限（全局最多 ${ACTION_CARD_GLOBAL_QUOTA} 张），请等待主人处理或取消后再试`);
      }

      const meta = CARD_META[input.cardKind];
      const scope: ConfigScope = input.projectId && meta.scope === 'project' ? 'project' : meta.scope;
      const title = titleInput ?? meta.title;
      const expiresAt = new Date(atMs + ACTION_CARD_TTL_MS).toISOString();
      const origin: ConfigProposalOrigin = input.origin === 'owner' ? 'owner' : 'internal';
      const row: StoredActionCardRow = {
        id: ulid(),
        created_at: at,
        expires_at: expiresAt,
        card_kind: input.cardKind,
        action_id: input.actionId ?? null,
        scope,
        project_id: input.projectId,
        lead_id: input.leadId ?? null,
        segment_id: input.segmentId ?? null,
        message_id: input.messageId ?? null,
        tool_call_id: input.toolCallId ?? null,
        origin,
        title,
        reason,
        target_key: targetKey,
        params_json: JSON.stringify(params),
        status: 'open',
        ticket_hash: null,
        ticket_expires_at: null,
        bound_session_id: null,
        flow_session_id: null,
        completed_at: null,
        completed_by: null,
        receipt_summary: null,
        receipt_message_id: null,
      };
      ledger.transaction(() => {
        store().insertActionCard(row);
        ledger.noteAction('action_card.open', { actor: input.actor, ...(input.toolCallId ? { toolCallId: input.toolCallId } : {}) }, {}, {
          card_id: row.id,
          card_kind: row.card_kind,
          scope: row.scope,
          ...(row.project_id ? { project_id: row.project_id } : {}),
          title: row.title,
        });
      });
      options.onChanged?.();
      return {
        card_id: row.id,
        card_kind: row.card_kind,
        status: 'open',
        deduped: false,
        expires_at: row.expires_at,
        summary: row.title,
      };
    },

    list(filter?: { status?: ActionCardStatus; projectId?: string; segmentId?: string; limit?: number }): ActionCardRecord[] {
      tryExpire();
      return store().listActionCards(filter).map(sanitizeCard);
    },

    begin(id: string, input: { sessionId: string; actor: string; flowSessionId?: string | null }): {
      card: ActionCardRecord;
      ticket: string;
      ticket_expires_at: string;
      gateway?: GatewayCardDraft;
    } {
      requireWritable();
      if (!input.sessionId) throw new HttpError(401, '需要已登录的控制台会话');
      const atMs = now();
      const at = new Date(atMs).toISOString();
      store().expireOverdueActionCards(at);

      const existing = store().getActionCard(id);
      if (!existing) throw new HttpError(404, `找不到这个安全卡：${id}`);
      if (existing.status === 'expired' || Date.parse(existing.expires_at) <= atMs) {
        throw new HttpError(410, '该安全卡已过期，请让负责人重新发起');
      }
      if (existing.status !== 'open') {
        throw new HttpError(409, `安全卡当前状态为 ${existing.status}，无法重新开始`);
      }

      const ticket = randomBytes(32).toString('hex');
      const ticketHash = sha256Hex(ticket);
      const ticketExpiresAt = new Date(Math.min(atMs + ACTION_CARD_TICKET_TTL_MS, Date.parse(existing.expires_at))).toISOString();
      const started = ledger.transaction(() => {
        const gateway = existing.card_kind === 'account_create_api_key'
          ? gatewayDraft(ledger, existing.project_id, parseParams(existing.params_json)) : undefined;
        const updated = store().beginActionCard({
          id,
          nowIso: at,
          ticketHash,
          ticketExpiresAt,
          boundSessionId: input.sessionId,
          flowSessionId: input.flowSessionId ?? null,
        });
        if (!updated) throw new HttpError(409, '安全卡状态已变更，无法开始');
        ledger.noteAction('action_card.begin', { actor: input.actor }, {}, {
          card_id: updated.id,
          card_kind: updated.card_kind,
          ...(updated.project_id ? { project_id: updated.project_id } : {}),
          bound_session_id: input.sessionId,
        });
        return { card: sanitizeCard(updated), ...(gateway ? { gateway } : {}) };
      });
      options.onChanged?.();
      return { ...started, ticket, ticket_expires_at: ticketExpiresAt };
    },

    submit(id: string, input: { ticket: string | undefined; sessionId: string; actor: string; payload?: Record<string, unknown> }): Promise<{ card: ActionCardRecord; one_time_secret?: string; clear_session_cookie?: boolean }> {
      return finalizeCard(id, { ...input, isSubmit: true });
    },

    complete(id: string, input: { ticket: string | undefined; sessionId: string; actor: string; flowSessionId?: string | null }): Promise<{ card: ActionCardRecord; one_time_secret?: string; clear_session_cookie?: boolean }> {
      return finalizeCard(id, { ...input, isSubmit: false });
    },

    cancel(id: string, input: { actor: string; note?: string | null }): ActionCardRecord {
      requireWritable();
      const at = nowIso();
      store().expireOverdueActionCards(at);
      const existing = store().getActionCard(id);
      if (!existing) throw new HttpError(404, `找不到这个安全卡：${id}`);
      const cancelled = ledger.transaction(() => {
        const updated = store().cancelActionCard(id, input.actor, at, input.note?.trim() || '主人已取消');
        if (!updated) throw new HttpError(409, `安全卡当前状态为 ${existing.status}，无法取消`);
        ledger.noteAction('action_card.cancel', { actor: input.actor }, {}, {
          card_id: updated.id,
          card_kind: updated.card_kind,
          ...(updated.project_id ? { project_id: updated.project_id } : {}),
        });
        return updated;
      });
      options.onChanged?.();
      return sanitizeCard(cancelled);
    },
  };
}

export type ActionCards = ReturnType<typeof createActionCards>;
