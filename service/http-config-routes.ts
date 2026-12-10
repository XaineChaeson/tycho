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
import { HttpError, sendJson } from './http-response.ts';

export interface ConfigHttpDeps {
  readonly actor: string;
  readonly readJson: (request: IncomingMessage) => Promise<Record<string, unknown>>;
  readonly readJsonOrNone: (request: IncomingMessage) => Promise<Record<string, unknown>>;
  readonly requireSteady: (what: string) => void;
  readonly agentAutoApply: () => boolean;
  readonly publishChanged: () => void;
  readonly configProposals?: ConfigProposals;
  readonly actionCards?: ActionCards;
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
  const { actor, readJson, readJsonOrNone, requireSteady, agentAutoApply, publishChanged, configProposals, actionCards } = deps;

  return {
    listConfigProposals(response: ServerResponse, url: URL): void {
      if (!configProposals) {
        sendJson(response, 200, { proposals: [], agent_auto_apply: false });
        return;
      }
      const statusParam = url.searchParams.get('status');
      const projectId = url.searchParams.get('project_id') ?? undefined;
      const proposals = configProposals.list({
        ...(statusParam && isConfigProposalStatus(statusParam) ? { status: statusParam } : {}),
        ...(projectId ? { projectId } : {}),
      });
      sendJson(response, 200, { proposals, agent_auto_apply: agentAutoApply() });
    },

    async approveProposal(request: IncomingMessage, response: ServerResponse, id: string): Promise<void> {
      if (!configProposals) throw new HttpError(503, '此服务未启用配置提案功能');
      requireSteady('批准配置调优提案');
      const body = await readJson(request);
      const note = typeof body.note === 'string' ? body.note : undefined;
      const proposal = configProposals.approve(id, { actor }, note);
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

    async submitActionCard(request: IncomingMessage, response: ServerResponse, id: string, sessionId: string): Promise<void> {
      applyActionCardHeaders(response);
      if (!actionCards) throw new HttpError(503, '此服务未启用安全卡功能');
      requireSteady('提交安全卡操作');
      const payload = await readJsonOrNone(request);
      const { card, one_time_secret } = await actionCards.submit(id, {
        ticket: readTicketHeader(request),
        sessionId,
        actor: `console:${sessionId}`,
        payload,
      });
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
