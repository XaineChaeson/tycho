// Wave B3: the 5 interactive cards. `complete` is only accepted after the server itself saw the
// flow reach its terminal state — a client-invented `flow_session_id` never passes, and a flow that
// is still running, cancelled or failed leaves the card untouched (the ticket stays usable).
import { InputError } from '../errors.ts';
import type { ActionCardKind } from '../../shared/config-parity.ts';
import { serviceOf, type CardFlowVerifier, type CardServices } from './cards.ts';

function requireFlowId(flowSessionId: string | null, what: string): string {
  if (typeof flowSessionId !== 'string' || flowSessionId.trim() === '') throw new InputError(`要给出真实的${what}编号 flow_session_id`);
  return flowSessionId.trim();
}

export function flowCardVerifiers(services: CardServices): Partial<Record<ActionCardKind, CardFlowVerifier>> {
  return {
    oauth_login_claude(_card, flowSessionId) {
      const id = requireFlowId(flowSessionId, 'Claude 登录会话');
      const view = serviceOf(services.claudeLogin, 'Claude 登录会话').get(id);
      if (view.state !== 'signed_in' || view.saved !== true) {
        throw new InputError(`Claude 登录还没有真正完成并保存（当前状态 ${view.state}），等它变成已登录后再完成这张卡`);
      }
    },

    oauth_login_codex(_card, flowSessionId) {
      const id = requireFlowId(flowSessionId, 'Codex 登录会话');
      const view = serviceOf(services.codexLogin, 'Codex 登录会话').get(id);
      if (view.state !== 'signed_in' || view.saved !== true) {
        throw new InputError(`Codex 登录还没有真正完成并保存（当前状态 ${view.state}），等它变成已登录后再完成这张卡`);
      }
    },

    machine_executor_sign_in(_card, flowSessionId) {
      const id = requireFlowId(flowSessionId, '机器登录会话');
      const view = serviceOf(services.signIns, '机器登录会话').get(id);
      if (!view) throw new InputError('没有这次机器登录（可能已经过期，或服务重启过），请重新发起');
      if (view.state !== 'done') throw new InputError(`机器上的登录还没有成功结束（当前状态 ${view.state}），等它跑完再完成这张卡`);
    },

    weixin_auth() {
      const state = serviceOf(services.weixin, '微信登录').status().state;
      if (state !== 'connected') throw new InputError(`微信还没有真正连上（当前状态 ${state}），先扫码并在手机上确认`);
    },

    github_auth() {
      const status = serviceOf(services.github, 'GitHub 集成').status();
      if (status.connected !== true) throw new InputError('GitHub 还没有真正连上，请先完成个人令牌或设备码授权');
    },
  };
}
