// Split-domain HTTP handlers for `/api/config-proposals*` and `/api/action-cards*`.
// Registered in `SPLIT_DOMAINS['service/http.ts']`: never runtime-imports `service/http.ts`.
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  ACTION_CARD_TICKET_HEADER,
  isActionCardStatus,
  isConfigProposalStatus,
} from '../shared/config-parity.ts';
import type { ActionCards } from './action-cards.ts';
import type { ConfigProposals } from './config-proposals.ts';
import { InputError } from './errors.ts';
import { historyLimit } from '../shared/history-page.ts';
import { HttpError, sendJson } from './http-response.ts';
import { extractReplacementPlanId, verifyReplacementStagedProposal } from './machine-replacement-l2.ts';
import { replacementScopeHash } from './machine-replacement-store.ts';
import type { Visitor } from './http.ts';

export interface ConfigHttpDeps {
  readonly actor: string;
  readonly readJson: (request: IncomingMessage) => Promise<Record<string, unknown>>;
  readonly readJsonOrNone: (request: IncomingMessage) => Promise<Record<string, unknown>>;
  readonly requireSteady: (what: string) => void;
  readonly agentAutoApply: () => boolean;
  readonly publishChanged: () => void;
  readonly configProposals?: ConfigProposals;
  readonly actionCards?: ActionCards;
  readonly clearSessionCookie?: (outside: boolean) => string;
  readonly loadReplacementPlan?: (planId: string) => {
    plan_id: string;
    actor_id: string;
    scope_hash: string;
    decision_hash: string;
    state_fingerprint: string;
    expires_at: string;
    committed_at: string | null;
  } | undefined;
}

const TICKET_HEADER_LOWER = ACTION_CARD_TICKET_HEADER.toLowerCase();

function applyActionCardHeaders(response: ServerResponse): void {
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('X-Frame-Options', 'DENY');
}

function readTicketHeader(request: IncomingMessage): string | undefined {
  const raw = request.headers[TICKET_HEADER_LOWER];
  return typeof raw === 'string' ? raw.trim() : undefined;
}

export function createConfigHttpHandlers(deps: ConfigHttpDeps) {
  const { actor, readJson, readJsonOrNone, requireSteady, agentAutoApply, publishChanged, configProposals, actionCards, clearSessionCookie, loadReplacementPlan } = deps;

  return {
    listConfigProposals(response: ServerResponse, url: URL): void {
      if (!configProposals) {
        sendJson(response, 200, { proposals: [], total: 0, has_more: false, agent_auto_apply: false });
        return;
      }
      const statusParam = url.searchParams.get('status');
      const projectId = url.searchParams.get('project_id') ?? undefined;
      const limit = historyLimit(url.searchParams.get('limit'));
      if (limit === null) throw new InputError('limit 要是不大于 0 的整数');
      const all = configProposals.list({
        ...(statusParam && isConfigProposalStatus(statusParam) ? { status: statusParam } : {}),
        ...(projectId ? { projectId } : {}),
      });
      // `total` is what the status filter matched, so a page can say how many there are without
      // reading them all; the list itself is bounded like every other history read here.
      sendJson(response, 200, {
        proposals: all.slice(0, limit),
        total: all.length,
        has_more: all.length > limit,
        agent_auto_apply: agentAutoApply(),
      });
    },

    async approveProposal(request: IncomingMessage, response: ServerResponse, id: string, visitor?: Visitor): Promise<void> {
      if (!configProposals) throw new HttpError(503, '此服务未启用配置提案功能');
      requireSteady('批准配置调优提案');
      const body = await readJson(request);
      const note = typeof body.note === 'string' ? body.note : undefined;
      let approveActor = actor;
      if (loadReplacementPlan && visitor) {
        const candidate = configProposals.list({ status: 'pending' }).find((p) => p.id === id);
        if (candidate && extractReplacementPlanId(candidate.idempotency_key)) {
          const actorId = `console:${visitor.id}`;
          const scopeHash = replacementScopeHash({ surface: visitor.outside ? 'outside' : 'inside', role: 'owner' });
          const check = verifyReplacementStagedProposal({
            proposal: candidate,
            actorId,
            scopeHash,
            loadPlan: loadReplacementPlan,
          });
          if (!check.ok) {
            sendJson(response, check.status, { error: check.message, code: check.code });
            return;
          }
          approveActor = actorId;
        }
      }
      const proposal = configProposals.approve(id, { actor: approveActor }, note);
      publishChanged();
      sendJson(response, 200, { proposal });
    },

    async rejectProposal(request: IncomingMessage, response: ServerResponse, id: string): Promise<void> {
      if (!configProposals) throw new HttpError(503, '此服务未启用配置提案功能');
      requireSteady('拒绝配置调优提案');
      const body = await readJson(request);
      const note = typeof body.note === 'string' ? body.note : undefined;
      const proposal = configProposals.reject(id, { actor }, note);
      publishChanged();
      sendJson(response, 200, { proposal });
    },

    revertProposal(response: ServerResponse, id: string): void {
      if (!configProposals) throw new HttpError(503, '此服务未启用配置提案功能');
      requireSteady('回滚配置调优变更');
      const proposal = configProposals.revert(id, { actor });
      publishChanged();
      sendJson(response, 200, { proposal });
    },

    listActionCards(response: ServerResponse, url: URL): void {
      applyActionCardHeaders(response);
      if (!actionCards) {
        sendJson(response, 200, { cards: [] });
        return;
      }
      const statusParam = url.searchParams.get('status');
      const projectId = url.searchParams.get('project_id') ?? undefined;
      const segmentId = url.searchParams.get('segment_id') ?? undefined;
      const cards = actionCards.list({
        ...(statusParam && isActionCardStatus(statusParam) ? { status: statusParam } : {}),
        ...(projectId ? { projectId } : {}),
        ...(segmentId ? { segmentId } : {}),
      });
      sendJson(response, 200, { cards });
    },

    async beginActionCard(request: IncomingMessage, response: ServerResponse, id: string, sessionId: string): Promise<void> {
      applyActionCardHeaders(response);
      if (!actionCards) throw new HttpError(503, '此服务未启用安全卡功能');
      requireSteady('打开安全卡');
      const body = await readJsonOrNone(request);
      const flowSessionId = typeof body.flow_session_id === 'string' ? body.flow_session_id : null;
      const started = actionCards.begin(id, { sessionId, actor: `console:${sessionId}`, flowSessionId });
      publishChanged();
      sendJson(response, 200, started);
    },

    async submitActionCard(request: IncomingMessage, response: ServerResponse, id: string, sessionId: string, outside = false): Promise<void> {
      applyActionCardHeaders(response);
      if (!actionCards) throw new HttpError(503, '此服务未启用安全卡功能');
      requireSteady('提交安全卡操作');
      const payload = await readJsonOrNone(request);
      const { card, one_time_secret, clear_session_cookie } = await actionCards.submit(id, {
        ticket: readTicketHeader(request),
        sessionId,
        actor: `console:${sessionId}`,
        payload,
      });
      if (clear_session_cookie && clearSessionCookie) {
        response.setHeader('Set-Cookie', clearSessionCookie(outside));
      }
      publishChanged();
      // A minted plaintext (pool token, inbound signing key) exists exactly once, in this
      // `Cache-Control: no-store` answer: it is never stored in the card, change or message.
      sendJson(response, 200, { card, ...(one_time_secret === undefined ? {} : { one_time_secret }) });
    },

    async completeActionCard(request: IncomingMessage, response: ServerResponse, id: string, sessionId: string): Promise<void> {
      applyActionCardHeaders(response);
      if (!actionCards) throw new HttpError(503, '此服务未启用安全卡功能');
      requireSteady('完成安全卡操作');
      const body = await readJsonOrNone(request);
      const flowSessionId = typeof body.flow_session_id === 'string' ? body.flow_session_id : null;
      const { card } = await actionCards.complete(id, {
        ticket: readTicketHeader(request),
        sessionId,
        actor: `console:${sessionId}`,
        flowSessionId,
      });
      publishChanged();
      sendJson(response, 200, { card });
    },

    async cancelActionCard(request: IncomingMessage, response: ServerResponse, id: string, sessionId: string): Promise<void> {
      applyActionCardHeaders(response);
      if (!actionCards) throw new HttpError(503, '此服务未启用安全卡功能');
      requireSteady('取消安全卡');
      const body = await readJsonOrNone(request);
      const note = typeof body.note === 'string' ? body.note : null;
      const card = actionCards.cancel(id, { actor: `console:${sessionId}`, note });
      publishChanged();
      sendJson(response, 200, { card });
    },
  };
}
