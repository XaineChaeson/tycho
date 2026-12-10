// Shared formatting, scope and service-handle helpers for the Wave B2/B3 config actions (project /
// knowledge / channels / compute). Only presentation, the one cross-project guard and the lazily
// handed-in service handles live here: every behaviour is the ledger's or the injected service's,
// which is why these modules stay thin and cannot drift from the console's own writers.
import type { Accounts } from '../accounts.ts';
import type { ConfigDiffItem } from '../../shared/config-parity.ts';
import type { TierDispatchSlots } from '../../shared/dispatch-slots.ts';
import type { TierId } from '../../shared/tiers.ts';
import { InputError } from '../errors.ts';
import type { MachineRecord } from '../ledger.ts';
import type { Models } from '../models.ts';
import type { ProjectRow } from '../messages.ts';
import type { QuotaReads } from '../quota-read.ts';
import type { Runner } from '../../runner/runner.ts';
import { described, type Schema } from '../tool-schema.ts';
import type { ConfigActionContext, ConfigNameResolver, Lazy } from './index.ts';

const HAS_ULID_RE = /\b[0-9A-HJKMNP-TV-Z]{26}\b/;
const IS_ULID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/;

// A lazily handed-in service: main.ts assigns several of them long after the registry is built.
export function opsOf<T>(value: Lazy<T> | undefined, what: string): T {
  const resolved = typeof value === 'function' ? (value as () => T)() : value;
  if (resolved === undefined || resolved === null) throw new InputError(`此服务没有${what}`);
  return resolved;
}

export const versionOf = (value: unknown): string => JSON.stringify(value ?? null);

// The one card a raw credential is redirected to, and the words every write refuses it with.
export const ACCOUNT_CREDENTIAL_CARD = 'account_credential_rotate';
export function credentialRefusal(raw: Record<string, unknown>, what: string): string | undefined {
  const named = ['credential', 'credentials', 'secret', 'value', 'passphrase', 'token'];
  const found = named.find((name) => raw[name] !== undefined && raw[name] !== null && raw[name] !== '');
  if (!found) return undefined;
  return `安全护栏拒绝：${what}不接受密钥原文（${found}），请改用 request_action_card(card_kind='${ACCOUNT_CREDENTIAL_CARD}') 由主人在控制台亲手填写`;
}

export type AccountsOps = Pick<Accounts, 'get' | 'put' | 'setCredential' | 'remove' | 'checkLine' | 'list' | 'accountLogins'>;
export const accountsOf = (ctx: ConfigActionContext): AccountsOps => opsOf(ctx.ops?.accounts, '账号管理');
export const modelsOf = (ctx: ConfigActionContext): Pick<Models, 'readLine' | 'refresh' | 'state'> => opsOf(ctx.ops?.models, '模型查询');
export const quotaOf = (ctx: ConfigActionContext): Pick<QuotaReads, 'read' | 'readStale'> => opsOf(ctx.ops?.quota, '额度读取');
export const runnerOf = (ctx: ConfigActionContext): Pick<Runner, 'check' | 'checkMachine'> => opsOf(ctx.ops?.runner, '执行服务');

export function accountOf(ctx: ConfigActionContext, id: string) {
  const account = accountsOf(ctx).get(id);
  if (!account) throw new InputError(`账号不存在：${id}`);
  return account;
}

export const PROJECT_ID_SCHEMA: Schema = described('可选项目编号（只能是当前回合的项目）');

export function changeItem(
  label: string,
  before: unknown,
  after: unknown,
  beforeText: string,
  afterText: string,
): ConfigDiffItem {
  return { field: label, label, before, after, before_text: beforeText, after_text: afterText };
}

// A list as a page reads it. Objects are named by the caller, never by their 26-char id.
export const joined = (items: readonly string[], empty: string): string => (items.length === 0 ? empty : items.join('、'));

// A commit as a page names it: enough to recognize, short enough to read.
export const shortSha = (sha: string | null | undefined): string => (sha ? sha.slice(0, 12) : '无');

export const onOff = (value: boolean): string => (value ? '开启' : '关闭');

export function textOf(value: unknown, what: string): string {
  if (typeof value !== 'string' || value.trim() === '') throw new InputError(`${what}不能为空`);
  return value.trim();
}

export function stringListOf(value: unknown, what: string): string[] {
  if (!Array.isArray(value) || value.some((each) => typeof each !== 'string')) throw new InputError(`${what}要是文字清单`);
  return value.map((each) => each as string);
}

export const tryProject = (ctx: ConfigActionContext, id: string): ProjectRow | undefined => {
  try { return ctx.ledger.getProject(id); } catch { return undefined; }
};

// Every project-scoped action answers to exactly one project: the caller's own. A turn of project
// A may not name project B, and a turn with no project has no project settings to change.
export function targetProject(raw: Record<string, unknown>, callerProjectId: string | null, ctx: ConfigActionContext): ProjectRow {
  const asked = typeof raw.project_id === 'string' && raw.project_id.trim() !== '' ? raw.project_id.trim() : callerProjectId;
  if (!asked) throw new InputError('缺少目标项目编号 project_id');
  if (callerProjectId !== null && asked !== callerProjectId) throw new InputError('不能跨项目修改其他项目的配置');
  const project = tryProject(ctx, asked);
  if (!project) throw new InputError(`项目不存在：${asked}`);
  return project;
}

// A permanent machine the project may name, by the registration its list holds, never by a name
// alone: a name may mean another machine by now. Both the readable name and the registration uid
// resolve, because a stored action's normalized params may carry either.
export function permanentMachine(ctx: ConfigActionContext, ref: string): MachineRecord {
  const machine = ctx.ledger.getMachine(ref) ?? ctx.ledger.listMachines?.().find((each) => each.uid === ref);
  if (!machine || !machine.nodeId || machine.leftAt || machine.ephemeral || machine.scope || machine.poolId) {
    throw new InputError('请选择已登记的常驻机器');
  }
  return machine;
}

// Knowledge and channel targets are service-level, but a proposal is still filed by the turn's
// own project, which is what the record shows next to it.
export function globalScope(callerProjectId: string | null, ctx: ConfigActionContext) {
  const project = callerProjectId ? tryProject(ctx, callerProjectId) : undefined;
  return { scope: 'global' as const, projectId: callerProjectId, projectName: project?.name ?? null };
}

// The console handlers await these services; an Agent action records the approved intent and lets
// the same executor finish, with any failure written to the service log (host-ops.ts does the same).
export function fire(result: Promise<unknown> | unknown, ctx: ConfigActionContext, what: string): void {
  if (result && typeof (result as Promise<unknown>).then === 'function') {
    void Promise.resolve(result).catch((error: unknown) => ctx.ops?.log?.(`${what}失败：${String(error)}`));
  }
}

export function formatSlots(
  slots: TierDispatchSlots | null | undefined,
  resolver?: Pick<ConfigNameResolver, 'slotKeyLabel'>,
): string {
  if (!slots) return '沿用全局';
  const label = (key: string) => (resolver ? resolver.slotKeyLabel(key) : key);
  const parts: string[] = [];
  if (slots.p1.length > 0) parts.push(`P1:[${slots.p1.map(label).join(', ')}]`);
  if (slots.p2.length > 0) parts.push(`P2:[${slots.p2.map(label).join(', ')}]`);
  if (slots.off.length > 0) parts.push(`停用:[${slots.off.map(label).join(', ')}]`);
  return parts.length > 0 ? parts.join(' · ') : '空';
}

// A stored proposal's words are kept as they were written; only a text that holds a raw slot key
// is re-rendered, so a page never shows an identity the owner cannot read.
export function projectSlotsText(
  slots: TierDispatchSlots | null | undefined,
  storedText: string,
  resolver: ConfigNameResolver,
): string {
  if (!slots) return resolver.resolveText(storedText || '沿用全局', '已删除账号');
  const keys = [...slots.p1, ...slots.p2, ...slots.off];
  const hasRawKey = HAS_ULID_RE.test(storedText) || keys.some((k) => resolver.hasLogin(k) && resolver.slotKeyLabel(k) !== k && storedText.includes(k));
  const allResolvable = keys.every((k) => !IS_ULID_RE.test(k) || resolver.hasLogin(k));
  return hasRawKey || allResolvable ? formatSlots(slots, resolver) : resolver.resolveText(storedText, '已删除账号');
}

export const formatRouterBinding = (
  account: string | null | undefined,
  tier: TierId | null | undefined,
  resolver: ConfigNameResolver,
): string => `${account ? resolver.loginLabel(account) : '沿用全局'}${tier ? ` (${tier})` : ''}`;

export function projectRouterText(
  account: string | null | undefined,
  tier: TierId | null | undefined,
  storedText: string,
  resolver: ConfigNameResolver,
): string {
  if (!account) return resolver.resolveText(storedText || '沿用全局', '已删除账号');
  const hasRawKey = HAS_ULID_RE.test(storedText) || (resolver.hasLogin(account) && resolver.loginLabel(account) !== account && storedText.includes(account));
  return hasRawKey || !IS_ULID_RE.test(account) || resolver.hasLogin(account)
    ? formatRouterBinding(account, tier, resolver)
    : resolver.resolveText(storedText, '已删除账号');
}

export const dispatchOrderText = (
  order: Partial<Record<TierId, string[]>> | null | undefined,
  resolver: Pick<ConfigNameResolver, 'slotKeyLabel'>,
): string => {
  if (!order) return '沿用全局';
  const parts = (Object.entries(order) as [TierId, string[]][])
    .filter(([, list]) => list.length > 0)
    .map(([tier, list]) => `${tier}:[${list.map((key) => resolver.slotKeyLabel(key)).join(', ')}]`);
  return parts.length > 0 ? parts.join(' · ') : '空';
};

// A code source as a page names it (shared/sources.ts Source, or the list the page just sent).
export function sourceText(source: unknown): string {
  if (!source || typeof source !== 'object') return '未命名来源';
  const item = source as Record<string, unknown>;
  if (item.kind === 'repo' && typeof item.url === 'string') return `仓库 ${item.url}`;
  if (item.kind === 'folder' && typeof item.path === 'string') return `文件夹 ${item.path}`;
  return '未命名来源';
}
