// Wave B3: the backends behind the 17 zero-secret `action_card` kinds. The card protocol itself
// (ticket, CAS consumption, closed receipt template) lives in `service/action-cards.ts`; this
// module only answers "what does the owner's press actually do" and "is the interactive flow
// really finished", reusing the very services the console routes already use.
//
// Two rules the whole family keeps:
//   - a one-time plaintext (pool token, inbound signing key) travels back in the submit answer and
//     is never written to `action_card`, `change`, `message` or `receipt_summary`;
//   - `complete` is only accepted after the server itself saw the flow reach its terminal state.
import type { Auth } from '../auth.ts';
import type { ClaudeLogin } from '../claude-login.ts';
import type { CodexLogin } from '../codex-login.ts';
import type { DesktopDevices } from '../desktop-devices.ts';
import { InputError } from '../errors.ts';
import { HttpError } from '../http-response.ts';
import type { Inbounds } from '../inbound.ts';
import type { Ledger } from '../ledger.ts';
import type { Logins } from '../logins.ts';
import type { Nodes } from '../nodes.ts';
import { poolIsEmpty } from '../../shared/node-pools.ts';
import type { Settings } from '../settings.ts';
import type { SignIns } from '../sign-ins.ts';
import type { Weixin } from '../weixin.ts';
import type { GitHubService } from '../github.ts';
import type { ActionCardKind, ActionCardRecord } from '../../shared/config-parity.ts';
import type { Ctx } from '../db.ts';
import type { AccountsOps } from './util.ts';
import { directCardHandlers } from './cards-direct.ts';
import { flowCardVerifiers } from './cards-oauth.ts';

// A service handed in lazily, because `service/main.ts` assigns several of them after the card
// engine is built; an optional feature answers `undefined` and `serviceOf` then says so.
export type LazyService<T> = T | (() => T | undefined) | undefined;

export interface CardServices {
  readonly ledger: Ledger;
  readonly settings: Pick<Settings, 'get' | 'set' | 'reset' | 'list'>;
  readonly auth?: LazyService<Pick<Auth, 'setPassphrase' | 'clearPassphrase' | 'decideDeviceLogin' | 'revokeSession' | 'revokeOthers' | 'listSessions'>>;
  readonly nodes?: LazyService<Pick<Nodes, 'decide' | 'pendingJoins' | 'connected'>>;
  readonly accounts?: LazyService<AccountsOps>;
  readonly logins?: LazyService<Pick<Logins, 'get' | 'putMachineLogin' | 'removeMachineLogin'>>;
  readonly inbounds?: LazyService<Pick<Inbounds, 'issue'>>;
  readonly wecomSecret?: LazyService<{ isSet(): boolean; set(secret: unknown, ctx: Ctx): void }>;
  readonly weixin?: LazyService<Pick<Weixin, 'status' | 'login' | 'pin' | 'disconnect'>>;
  readonly github?: LazyService<Pick<GitHubService, 'status' | 'connectPat' | 'disconnect' | 'startDeviceFlow' | 'pollDeviceFlow'>>;
  readonly claudeLogin?: LazyService<Pick<ClaudeLogin, 'get'>>;
  readonly codexLogin?: LazyService<Pick<CodexLogin, 'get'>>;
  readonly signIns?: LazyService<Pick<SignIns, 'get'>>;
  readonly desktopDevices?: LazyService<Pick<DesktopDevices, 'revokeDesktopClient'>>;
  readonly onDesktopRevoked?: (ev: { installId: string; revokedSessionIds: string[]; revokedMachineId: string | null }) => void;
  readonly log?: (line: string) => void;
}

export interface CardSubmitOutcome {
  // Handed back once, in the `Cache-Control: no-store` answer, and never persisted.
  readonly one_time_secret?: string;
  // Transient HTTP cookie-clear hint when the owner revoked their own active session/desktop.
  readonly clear_session_cookie?: boolean;
}

export type CardSubmitHandler = (card: ActionCardRecord, payload: Record<string, unknown>, actor: string) => CardSubmitOutcome;
export type CardFlowVerifier = (card: ActionCardRecord, flowSessionId: string | null) => void;

export function serviceOf<T>(value: LazyService<T>, what: string): T {
  const resolved = typeof value === 'function' ? (value as () => T | undefined)() : value;
  if (resolved === undefined || resolved === null) throw new InputError(`此服务没有${what}`);
  return resolved;
}

export const actorCtx = (actor: string): Ctx => ({ actor });

export function textParam(payload: Record<string, unknown>, name: string, what: string): string {
  const value = payload[name];
  if (typeof value !== 'string' || value.trim() === '') throw new InputError(`${what}不能为空`);
  return value.trim();
}

export function optionalText(payload: Record<string, unknown>, name: string): string | null {
  const value = payload[name];
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

export function idFrom(card: ActionCardRecord, payload: Record<string, unknown>, ...names: readonly string[]): string {
  for (const name of names) {
    const direct = payload[name];
    if (typeof direct === 'string' && direct.trim() !== '') return direct.trim();
    const held = card.params[name];
    if (typeof held === 'string' && held.trim() !== '') return held.trim();
  }
  throw new InputError(`安全卡缺少目标编号（${names.join(' / ')}）`);
}

// The same emptiness bar `DELETE /api/pools/:id?empty=1` applies, from the ledger's own numbers.
export function poolIsEmptyNow(ledger: Ledger, poolId: string): boolean {
  const pool = ledger.nodePools.getPool(poolId);
  if (!pool) throw new InputError(`算力池不存在：${poolId}`);
  const members = ledger.listMachines().filter((machine) => machine.poolId === poolId && machine.leftAt === undefined);
  const instances = ledger.computePool?.listInstances(poolId) ?? [];
  const openOps = ledger.computePool?.listOperations({ poolId, openOnly: true }) ?? [];
  return poolIsEmpty({
    total_nodes: members.length,
    queued_tasks: ledger.nodePools.queuedTasksForPool(poolId),
    compute: {
      instances: instances.length,
      destroyed: instances.filter((entry) => entry.instance.state === 'destroyed').length,
      needs_verification: instances.filter((entry) => entry.instance.needsVerification === true).length,
      open_operations: openOps.length,
    },
  });
}

// Builds the two hooks `service/action-cards.ts` calls: `onSubmit` for the 12 single-step cards
// and `onVerifyComplete` for the 5 interactive ones.
export function createCardHandlers(services: CardServices): { onSubmit: CardSubmitHandler; onVerifyComplete: CardFlowVerifier } {
  return {
    onSubmit(card, payload, actor) {
      const handler = directCardHandlers(services)[card.card_kind];
      if (!handler) throw new HttpError(409, '这张安全卡要在真实交互流程结束后用 complete 结束，不能直接提交');
      return handler(card, payload, actor);
    },
    onVerifyComplete(card, flowSessionId) {
      const verify = flowCardVerifiers(services)[card.card_kind];
      if (!verify) throw new HttpError(409, '这张安全卡要用 submit 提交，不能直接 complete');
      verify(card, flowSessionId);
    },
  };
}

export const DIRECT_CARD_KINDS: readonly ActionCardKind[] = [
  'account_create_api_key', 'account_credential_rotate', 'admit_device_or_machine', 'passphrase_manage',
  'manage_console_sessions', 'pool_create_with_token', 'pool_token_manage', 'inbound_key_rotate',
  'wecom_secret_set', 'machine_isolation_trust', 'security_setting_change', 'destructive_delete',
];

export const FLOW_CARD_KINDS: readonly ActionCardKind[] = [
  'oauth_login_claude', 'oauth_login_codex', 'machine_executor_sign_in', 'weixin_auth', 'github_auth',
];
