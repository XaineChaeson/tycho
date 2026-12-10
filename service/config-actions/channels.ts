// Wave B2 "Channels / Triggers": the console's trigger, IM group and inbound-source writes plus
// the two live-channel operations. Every write calls the same ledger method the HTTP route used,
// so validation, defaults, key retirement and audit rows stay in one place; this module only adds
// the diff, the snapshot the one-click undo needs, and the tier. No key or secret is ever here:
// rotating a source's key remains the `inbound_key_rotate` card.
import {
  IM_CHANNELS, IM_GROUP_TRIGGER_MODES, IM_GROUP_TRIGGER_MODE_LABELS,
  type ImGroupBindingInput, type ImGroupBindingPatch, type ImGroupBindingView, type ImGroupTriggerMode,
} from '../../shared/im.ts';
import { INBOUND_KINDS, INBOUND_KIND_LABELS, type InboundKind } from '../../shared/triggers.ts';
import { InputError } from '../errors.ts';
import { described, object, openObject, type Schema } from '../tool-schema.ts';
import type { InboundSourceView } from '../triggers.ts';
import { changeItem, fire, joined, onOff, stringListOf, textOf } from './util.ts';
import type { ConfigActionContext, ConfigActionSpec } from './index.ts';

function need<T>(value: T | undefined, why: string): T { if (value === undefined) throw new InputError(why); return value; }

const projectNameOf = (ctx: ConfigActionContext, id: string): string => ctx.resolver.projectLabel(id) ?? '已删除项目';
// A project list in the owner's words. A bare 26-char id would render as the registry fallback.
const projectsText = (ctx: ConfigActionContext, ids: readonly string[]) =>
  joined(ids.map((id) => `「${projectNameOf(ctx, id)}」`), '未放行项目');

function boolOf(raw: Record<string, unknown>, key: string): boolean | undefined {
  const value = raw[key]; if (value === undefined || typeof value === 'boolean') return value as boolean | undefined;
  throw new InputError(`${key} 要是开或关`);
}

function intOf(raw: Record<string, unknown>, key: string): number | undefined {
  const value = raw[key]; if (value === undefined || (typeof value === 'number' && Number.isInteger(value))) return value as number | undefined;
  throw new InputError(`${key} 要是整数`);
}

const groupOrNull = (ctx: ConfigActionContext, id: string): ImGroupBindingView | null => { try { return ctx.ledger.getImGroupBinding(id); } catch { return null; } };

// An update's snapshot excludes channel/chat_id: the patch cannot change them, and the version
// must cover exactly the fields the action writes.
const groupPatchOf = (b: ImGroupBindingView): ImGroupBindingPatch => ({
  chat_name: b.chat_name, project_id: b.project_id, enabled: b.enabled, trigger_mode: b.trigger_mode,
  allow_all_senders: b.allow_all_senders, allowed_senders: [...b.allowed_senders], rule_keywords: [...b.rule_keywords],
  cooldown_seconds: b.cooldown_seconds, inline_context_count: b.inline_context_count, accept_media: b.accept_media, notify_events: b.notify_events,
});
// The full input a delete must keep to re-create the binding on undo.
const groupInputOf = (b: ImGroupBindingView): ImGroupBindingInput => ({ ...groupPatchOf(b), channel: b.channel, chat_id: b.chat_id, project_id: b.project_id });
const groupLabel = (chatName: string, chatId: string): string => `群聊「${chatName || chatId}」`;
const groupText = (ctx: ConfigActionContext, b: { chat_id: string; chat_name: string; project_id: string; enabled: boolean; trigger_mode: ImGroupTriggerMode }): string =>
  `${groupLabel(b.chat_name, b.chat_id)} → 项目「${projectNameOf(ctx, b.project_id)}」·${onOff(b.enabled)}·${IM_GROUP_TRIGGER_MODE_LABELS[b.trigger_mode]}`;

function imGroupPatchOf(raw: Record<string, unknown>): ImGroupBindingPatch {
  const patch: ImGroupBindingPatch = {};
  if (raw.chat_name !== undefined) patch.chat_name = textOf(raw.chat_name, '群聊名称'); if (raw.project_id !== undefined) patch.project_id = textOf(raw.project_id, '项目编号');
  const enabled = boolOf(raw, 'enabled'); if (enabled !== undefined) patch.enabled = enabled;
  const mode = raw.trigger_mode;
  if (mode !== undefined && !IM_GROUP_TRIGGER_MODES.includes(mode as ImGroupTriggerMode)) throw new InputError(`不支持的群触发模式：${String(mode)}`);
  if (mode !== undefined) patch.trigger_mode = mode as ImGroupTriggerMode;
  const allowAll = boolOf(raw, 'allow_all_senders'); if (allowAll !== undefined) patch.allow_all_senders = allowAll;
  if (raw.allowed_senders !== undefined) patch.allowed_senders = stringListOf(raw.allowed_senders, '允许的发送者');
  if (raw.rule_keywords !== undefined) patch.rule_keywords = stringListOf(raw.rule_keywords, '触发关键词');
  const cooldown = intOf(raw, 'cooldown_seconds'); if (cooldown !== undefined) patch.cooldown_seconds = cooldown;
  const inline = intOf(raw, 'inline_context_count'); if (inline !== undefined) patch.inline_context_count = inline;
  const media = boolOf(raw, 'accept_media'); if (media !== undefined) patch.accept_media = media;
  const notify = boolOf(raw, 'notify_events'); if (notify !== undefined) patch.notify_events = notify;
  return patch;
}

function imGroupCreateParams(raw: Record<string, unknown>): ImGroupBindingInput {
  const channel = raw.channel; if (channel !== 'wecom' && channel !== 'weixin') throw new InputError(`不支持的群聊渠道：${String(channel)}`);
  const patch = imGroupPatchOf(raw);
  return { ...patch, channel, chat_id: textOf(raw.chat_id, '群聊 chat_id'), project_id: patch.project_id ?? textOf(raw.project_id, '项目编号') };
}

type ImGroupUpdateParams = { group_id: string } & ImGroupBindingPatch;
function imGroupUpdateParams(raw: Record<string, unknown>): ImGroupUpdateParams {
  const groupId = textOf(raw.group_id, '群聊绑定编号');
  const patch = imGroupPatchOf(raw);
  if (Object.keys(patch).length === 0) throw new InputError('没有要修改的群聊字段');
  return { group_id: groupId, ...patch };
}

type InboundPatch = { name?: string; kind?: InboundKind; project_ids?: string[]; note?: string; push_final?: boolean; result_reply?: boolean; broadcast_groups?: boolean; broadcast_group_ids?: string[]; lead_routes?: Record<string, string> };
type InboundCreateParams = InboundPatch & { name: string; kind: InboundKind; project_ids: string[] };
type InboundUpdateParams = InboundPatch & { source_id: string };

const inboundSnapshot = (s: InboundSourceView) => ({
  name: s.name, kind: s.kind, project_ids: [...s.project_ids], note: s.note, push_final: s.push_final, result_reply: s.result_reply,
  broadcast_groups: s.broadcast_groups, broadcast_group_ids: [...s.broadcast_group_ids], lead_routes: { ...s.lead_routes },
});
type InboundSnapshot = ReturnType<typeof inboundSnapshot>;
const inboundText = (ctx: ConfigActionContext, s: { name: string; kind: InboundKind; project_ids: readonly string[]; note?: string; lead_routes?: Record<string, string> }): string => {
  const routed = Object.keys(s.lead_routes ?? {}).length;
  return `入站来源「${s.name}」·${projectsText(ctx, s.project_ids)}·${INBOUND_KIND_LABELS[s.kind]}·${s.note || '无说明'}${routed > 0 ? `·${routed} 个项目分流到分管负责人` : ''}`;
};

function kindOf(value: unknown): InboundKind { if (!INBOUND_KINDS.includes(value as InboundKind)) throw new InputError(`不认识的入站来源种类：${String(value)}`); return value as InboundKind; }

function inboundPatchOf(raw: Record<string, unknown>): InboundPatch {
  const patch: InboundPatch = {};
  if (raw.name !== undefined) patch.name = textOf(raw.name, '入站来源的名字');
  if (raw.kind !== undefined) patch.kind = kindOf(raw.kind);
  if (raw.project_ids !== undefined) patch.project_ids = stringListOf(raw.project_ids, '放行项目');
  if (raw.note === null) patch.note = '';
  else if (raw.note !== undefined) { if (typeof raw.note !== 'string') throw new InputError('来源说明要是文字'); patch.note = raw.note.trim(); }
  const pushFinal = boolOf(raw, 'push_final'); if (pushFinal !== undefined) patch.push_final = pushFinal;
  const resultReply = boolOf(raw, 'result_reply'); if (resultReply !== undefined) patch.result_reply = resultReply;
  const broadcast = boolOf(raw, 'broadcast_groups'); if (broadcast !== undefined) patch.broadcast_groups = broadcast;
  if (raw.broadcast_group_ids !== undefined) patch.broadcast_group_ids = stringListOf(raw.broadcast_group_ids, '广播群聊');
  const routes = raw.lead_routes;
  if (routes === null) patch.lead_routes = {};
  else if (routes !== undefined) { if (typeof routes !== 'object' || Array.isArray(routes)) throw new InputError('lead_routes 应为项目到分管负责人的映射对象'); patch.lead_routes = routes as Record<string, string>; }
  return patch;
}

function inboundCreateParams(raw: Record<string, unknown>): InboundCreateParams {
  const patch = inboundPatchOf(raw);
  if (patch.name === undefined || patch.kind === undefined || patch.project_ids === undefined || patch.project_ids.length === 0) throw new InputError('入站来源需要名字、种类和至少一个项目');
  return patch as InboundCreateParams;
}

function inboundUpdateParams(raw: Record<string, unknown>): InboundUpdateParams {
  const sourceId = textOf(raw.source_id, '入站来源编号');
  const patch = inboundPatchOf(raw);
  if (Object.keys(patch).length === 0) throw new InputError('没有要修改的入站来源字段');
  return { source_id: sourceId, ...patch };
}

// ---- schemas --------------------------------------------------------------------------------

const STRING_LIST: Schema = { type: 'array', items: { type: 'string' } };
const IM_GROUP_PROPERTIES: Record<string, Schema> = {
  project_id: described('绑定的项目编号'), chat_name: described('群聊名称，用于页面展示'),
  enabled: { type: 'boolean', description: '是否启用这个群聊的触发' },
  trigger_mode: { type: 'string', enum: [...IM_GROUP_TRIGGER_MODES], description: 'mention_only 只在@机器人时触发；mention_or_rules 也认规则关键词' },
  allow_all_senders: { type: 'boolean', description: '是否允许群里所有人触发' },
  allowed_senders: { ...STRING_LIST, description: '允许触发的发送者名单' }, rule_keywords: { ...STRING_LIST, description: '触发规则：关键词或 /正则/' },
  cooldown_seconds: { type: 'integer', description: '两次规则触发之间的冷却秒数' }, inline_context_count: { type: 'integer', description: '随消息带入的最近群聊条数' },
  accept_media: { type: 'boolean', description: '是否接收图片和文件' }, notify_events: { type: 'boolean', description: '是否把项目动态推送到这个群' },
};
const INBOUND_PROPERTIES: Record<string, Schema> = {
  name: described('入站来源的名字，全局唯一，撤销删除时靠它找回'), kind: { type: 'string', enum: [...INBOUND_KINDS], description: '来源使用的协议' },
  project_ids: { type: 'array', items: { type: 'string' }, description: '允许投递的项目编号' }, note: described('给主人看的说明'),
  push_final: { type: 'boolean', description: '最终答复是否主动推送' }, result_reply: { type: 'boolean', description: '是否允许按签名回读受理结果（仅 tycho-v1）' },
  broadcast_groups: { type: 'boolean', description: '是否把受理结果广播到群聊' },
  broadcast_group_ids: { type: 'array', items: { type: 'string' }, description: '广播到哪些群聊绑定' },
  lead_routes: { ...openObject('项目编号到分管负责人编号的映射；留空表示不分流'), nullable: true },
};

// ---- actions --------------------------------------------------------------------------------

function createTriggerDeleteAction(): ConfigActionSpec<{ trigger_id: string; project_id?: string }> {
  return {
    actionId: 'trigger.delete', domain: 'trigger', riskLevel: 'L1', delivery: 'approve_diff', scope: 'project',
    rollbackMode: 'snapshot', allowAgentAutoApply: false, title: '删除触发器', summary: '软删除一个触发器，它的执行记录保留；可一键撤销，撤销后按删除前的启用状态恢复', ulidFallback: '已删除项目',
    inputSchema: object({ trigger_id: described('要删除的触发器编号'), project_id: described('可选：触发器所属的项目编号') }, ['trigger_id']),
    targetKey: (params) => `trigger:${params.trigger_id}`,
    readState(params, ctx) {
      const trigger = ctx.ledger.getTrigger(params.trigger_id);
      if (!trigger) return { ok: false };
      return { ok: true, version: JSON.stringify({ enabled: trigger.enabled }), before: { enabled: trigger.enabled, name: trigger.name, project_id: trigger.project_id } }; // enabled answers "is it live"
    },
    normalize(raw, callerProjectId, ctx) {
      const triggerId = textOf(raw.trigger_id, '触发器编号');
      const trigger = ctx.ledger.getTrigger(triggerId);
      if (!trigger) throw new InputError('找不到这个触发器');
      const hinted = typeof raw.project_id === 'string' && raw.project_id.trim() !== '' ? raw.project_id.trim() : null;
      if (callerProjectId !== null && callerProjectId !== trigger.project_id) throw new InputError('不能跨项目修改其他项目的触发器');
      if (hinted !== null && hinted !== trigger.project_id) throw new InputError('不能跨项目修改其他项目的触发器');
      const project = projectNameOf(ctx, trigger.project_id);
      const before = { enabled: trigger.enabled, name: trigger.name, project_id: trigger.project_id };
      const beforeText = `触发器「${trigger.name}」·项目「${project}」·${onOff(trigger.enabled)}`;
      return {
        params: { trigger_id: triggerId, project_id: trigger.project_id }, scope: 'project', projectId: trigger.project_id, projectName: project, before, diff: [changeItem('触发器', before, null, beforeText, '已删除，可一键撤销')],
        summary: `删除触发器「${trigger.name}」（项目「${project}」）`, beforeText, afterText: '已删除，可一键撤销',
      };
    },
    apply: (params, ctx, actorCtx) => { ctx.ledger.deleteTrigger(params.trigger_id, actorCtx); },
    revert: (params, before, ctx, actorCtx) => { ctx.ledger.restoreTrigger(params.trigger_id, actorCtx, (before as { enabled?: boolean } | undefined)?.enabled === true); },
  };
}

function createImGroupCreateAction(): ConfigActionSpec<ImGroupBindingInput> {
  return {
    actionId: 'im.group.create', domain: 'integrations', riskLevel: 'L2', delivery: 'approve_diff', scope: 'global',
    rollbackMode: 'compensating', allowAgentAutoApply: false, title: '绑定群聊', summary: '把一个企业微信群绑定到项目，并决定它什么时候叫醒项目；一键撤销会解绑这个群', ulidFallback: '已删除群聊',
    inputSchema: object({ channel: { type: 'string', enum: [...IM_CHANNELS], description: '群聊所在渠道' }, chat_id: described('群聊的 chat_id'), ...IM_GROUP_PROPERTIES }, ['channel', 'chat_id', 'project_id']),
    targetKey: (params) => `im_group:${params.channel}:${params.chat_id}`,
    readState(params, ctx) {
      const existing = ctx.ledger.listImGroupBindings().find((b) => b.channel === params.channel && b.chat_id === params.chat_id);
      return existing ? { ok: true, version: `bound:${existing.id}`, before: groupInputOf(existing) } : { ok: true, version: 'absent', before: null };
    },
    normalize(raw, callerProjectId, ctx) {
      const params = imGroupCreateParams(raw);
      const display = { chat_id: params.chat_id, chat_name: params.chat_name ?? '', project_id: params.project_id, enabled: params.enabled ?? true, trigger_mode: params.trigger_mode ?? 'mention_only' };
      const afterText = groupText(ctx, display);
      return {
        params, scope: 'global', projectId: callerProjectId, projectName: callerProjectId ? projectNameOf(ctx, callerProjectId) : null, before: null,
        diff: [changeItem(groupLabel(display.chat_name, display.chat_id), null, params, '尚未绑定', afterText)], summary: `绑定${groupLabel(display.chat_name, display.chat_id)}到项目「${projectNameOf(ctx, params.project_id)}」`, beforeText: '尚未绑定', afterText,
      };
    },
    apply: (params, ctx, actorCtx) => { ctx.ledger.createImGroupBinding(params, actorCtx); },
    revert: (params, _before, ctx, actorCtx) => {
      const existing = ctx.ledger.listImGroupBindings().find((b) => b.channel === params.channel && b.chat_id === params.chat_id);
      if (existing) ctx.ledger.deleteImGroupBinding(existing.id, actorCtx);
    },
  };
}

function createImGroupUpdateAction(): ConfigActionSpec<ImGroupUpdateParams> {
  return {
    actionId: 'im.group.update', domain: 'integrations', riskLevel: 'L2', delivery: 'approve_diff', scope: 'global',
    rollbackMode: 'snapshot', allowAgentAutoApply: false, title: '修改群聊绑定', summary: '调整一个已绑定群聊的项目、触发方式、发送者白名单或冷却规则；可一键恢复原设置', ulidFallback: '已删除群聊',
    inputSchema: object({ group_id: described('群聊绑定编号'), ...IM_GROUP_PROPERTIES }, ['group_id']),
    targetKey: (params) => `im_group:${params.group_id}`,
    readState(params, ctx) {
      const current = groupOrNull(ctx, params.group_id);
      if (!current) return { ok: false };
      const before = groupPatchOf(current);
      return { ok: true, version: JSON.stringify(before), before };
    },
    normalize(raw, callerProjectId, ctx) {
      const { group_id, ...patch } = imGroupUpdateParams(raw);
      const current = groupOrNull(ctx, group_id);
      if (!current) throw new InputError('找不到这个群聊绑定');
      const after = {
        chat_id: current.chat_id, chat_name: patch.chat_name ?? current.chat_name, project_id: patch.project_id ?? current.project_id,
        enabled: patch.enabled ?? current.enabled, trigger_mode: patch.trigger_mode ?? current.trigger_mode,
      };
      const beforeText = groupText(ctx, current);
      const afterText = groupText(ctx, after);
      return {
        params: { group_id, ...patch }, scope: 'global', projectId: callerProjectId, projectName: callerProjectId ? projectNameOf(ctx, callerProjectId) : null, before: groupPatchOf(current),
        diff: [changeItem(groupLabel(current.chat_name, current.chat_id), groupPatchOf(current), patch, beforeText, afterText)], summary: `修改${groupLabel(current.chat_name, current.chat_id)}的绑定`, beforeText, afterText,
      };
    },
    apply: (params, ctx, actorCtx) => { const { group_id, ...patch } = params; ctx.ledger.updateImGroupBinding(group_id, patch, actorCtx); },
    revert: (params, before, ctx, actorCtx) => { ctx.ledger.updateImGroupBinding(params.group_id, before as ImGroupBindingPatch, actorCtx); },
  };
}

function createImGroupDeleteAction(): ConfigActionSpec<{ group_id: string }> {
  return {
    actionId: 'im.group.delete', domain: 'integrations', riskLevel: 'L2', delivery: 'approve_diff', scope: 'global',
    rollbackMode: 'snapshot', allowAgentAutoApply: false, title: '解绑群聊', summary: '解除群聊与项目的绑定；可一键撤销，撤销后这个群聊重新绑回原来的项目', ulidFallback: '已删除群聊',
    inputSchema: object({ group_id: described('群聊绑定编号') }, ['group_id']),
    targetKey: (params) => `im_group:${params.group_id}`,
    readState(params, ctx) {
      const current = groupOrNull(ctx, params.group_id);
      if (!current) return { ok: false };
      const before = groupInputOf(current);
      return { ok: true, version: JSON.stringify(before), before };
    },
    normalize(raw, callerProjectId, ctx) {
      const groupId = textOf(raw.group_id, '群聊绑定编号');
      const current = groupOrNull(ctx, groupId);
      if (!current) throw new InputError('找不到这个群聊绑定');
      const before = groupInputOf(current);
      const beforeText = groupText(ctx, current);
      const afterText = `${groupLabel(current.chat_name, current.chat_id)} 已解绑，可一键撤销`;
      return {
        params: { group_id: groupId }, scope: 'global', projectId: callerProjectId, projectName: callerProjectId ? projectNameOf(ctx, callerProjectId) : null, before,
        diff: [changeItem(groupLabel(current.chat_name, current.chat_id), before, null, beforeText, afterText)], summary: `解绑${groupLabel(current.chat_name, current.chat_id)}`, beforeText, afterText,
      };
    },
    apply: (params, ctx, actorCtx) => { ctx.ledger.deleteImGroupBinding(params.group_id, actorCtx); },
    revert: (_params, before, ctx, actorCtx) => { ctx.ledger.createImGroupBinding(before as ImGroupBindingInput, actorCtx); },
  };
}

function createInboundCreateAction(): ConfigActionSpec<InboundCreateParams> {
  return {
    actionId: 'inbound.source.create', domain: 'integrations', riskLevel: 'L2', delivery: 'approve_diff', scope: 'global',
    rollbackMode: 'compensating', allowAgentAutoApply: false, title: '新建入站来源', summary: '登记一个从互联网接收事件的来源并指定它能投递的项目；密钥仍走轮换安全卡，这里不碰密钥；撤销会删除这个来源', ulidFallback: '已删除入站来源',
    inputSchema: object({ ...INBOUND_PROPERTIES }, ['name', 'kind', 'project_ids']),
    targetKey: (params) => `inbound_source:name:${params.name}`,
    readState(params, ctx) {
      const existing = ctx.ledger.listInboundSources().find((s) => s.name === params.name);
      return existing ? { ok: true, version: `exists:${existing.id}`, before: inboundSnapshot(existing) } : { ok: true, version: 'absent', before: null };
    },
    normalize(raw, callerProjectId, ctx) {
      const params = inboundCreateParams(raw);
      const afterText = inboundText(ctx, params);
      return {
        params, scope: 'global', projectId: callerProjectId, projectName: callerProjectId ? projectNameOf(ctx, callerProjectId) : null, before: null,
        diff: [changeItem(`入站来源「${params.name}」`, null, params, '尚未创建', afterText)], summary: `新建入站来源「${params.name}」`, beforeText: '尚未创建', afterText,
      };
    },
    apply: (params, ctx, actorCtx) => { ctx.ledger.createInboundSource(params, actorCtx); },
    revert: (params, _before, ctx, actorCtx) => {
      const existing = ctx.ledger.listInboundSources().find((s) => s.name === params.name);
      if (existing) ctx.ledger.deleteInboundSource(existing.id, actorCtx);
    },
  };
}

function createInboundUpdateAction(): ConfigActionSpec<InboundUpdateParams> {
  return {
    actionId: 'inbound.source.update', domain: 'integrations', riskLevel: 'L2', delivery: 'approve_diff', scope: 'global',
    rollbackMode: 'snapshot', allowAgentAutoApply: false, title: '修改入站来源', summary: '调整入站来源的名字、项目范围、回读答复与广播设置；不改动密钥，可一键恢复原设置', ulidFallback: '已删除入站来源',
    inputSchema: object({ source_id: described('入站来源编号'), ...INBOUND_PROPERTIES }, ['source_id']),
    targetKey: (params) => `inbound_source:${params.source_id}`,
    readState(params, ctx) {
      const current = ctx.ledger.getInboundSource(params.source_id);
      if (!current) return { ok: false };
      const before = inboundSnapshot(current);
      return { ok: true, version: JSON.stringify(before), before };
    },
    normalize(raw, callerProjectId, ctx) {
      const { source_id, ...patch } = inboundUpdateParams(raw);
      const current = ctx.ledger.getInboundSource(source_id);
      if (!current) throw new InputError('找不到这个入站来源');
      const before = inboundSnapshot(current);
      const after = inboundSnapshot(current);
      Object.assign(after, patch);
      const beforeText = inboundText(ctx, before);
      const afterText = inboundText(ctx, after);
      return {
        params: { source_id, ...patch }, scope: 'global', projectId: callerProjectId, projectName: callerProjectId ? projectNameOf(ctx, callerProjectId) : null,
        before, diff: [changeItem(`入站来源「${before.name}」`, before, after, beforeText, afterText)], summary: `修改入站来源「${before.name}」`, beforeText, afterText,
      };
    },
    apply: (params, ctx, actorCtx) => { ctx.ledger.updateInboundSource(params.source_id, params, actorCtx); },
    revert: (params, before, ctx, actorCtx) => { ctx.ledger.updateInboundSource(params.source_id, before as InboundSnapshot, actorCtx); },
  };
}

function createInboundSetEnabledAction(): ConfigActionSpec<{ source_id: string; enabled: boolean }> {
  return {
    actionId: 'inbound.source.set_enabled', domain: 'integrations', riskLevel: 'L2', delivery: 'approve_diff', scope: 'global',
    rollbackMode: 'snapshot', allowAgentAutoApply: false, title: '启用或停用入站来源', summary: '打开或关掉一个入站来源的入口；可一键恢复原状态', ulidFallback: '已删除入站来源',
    inputSchema: object({ source_id: described('入站来源编号'), enabled: { type: 'boolean', description: 'true 启用，false 停用' } }, ['source_id', 'enabled']),
    targetKey: (params) => `inbound_source:${params.source_id}`,
    readState(params, ctx) {
      const current = ctx.ledger.getInboundSource(params.source_id);
      return current ? { ok: true, version: JSON.stringify({ enabled: current.enabled }), before: { enabled: current.enabled } } : { ok: false };
    },
    normalize(raw, callerProjectId, ctx) {
      const sourceId = textOf(raw.source_id, '入站来源编号');
      const enabled = boolOf(raw, 'enabled');
      if (enabled === undefined) throw new InputError('要说明是启用还是停用');
      const current = ctx.ledger.getInboundSource(sourceId);
      if (!current) throw new InputError('找不到这个入站来源');
      const before = { enabled: current.enabled };
      const beforeText = `入站来源「${current.name}」·${onOff(current.enabled)}`;
      const afterText = `入站来源「${current.name}」·${onOff(enabled)}`;
      return {
        params: { source_id: sourceId, enabled }, scope: 'global', projectId: callerProjectId, projectName: callerProjectId ? projectNameOf(ctx, callerProjectId) : null, before,
        diff: [changeItem(`入站来源「${current.name}」`, current.enabled, enabled, beforeText, afterText)], summary: `${enabled ? '启用' : '停用'}入站来源「${current.name}」`, beforeText, afterText,
      };
    },
    apply: (params, ctx, actorCtx) => { ctx.ledger.setInboundEnabled(params.source_id, params.enabled, actorCtx); },
    revert: (params, before, ctx, actorCtx) => { ctx.ledger.setInboundEnabled(params.source_id, (before as { enabled?: boolean } | undefined)?.enabled === true, actorCtx); },
  };
}

function createInboundDeleteAction(): ConfigActionSpec<{ source_id: string }> {
  return {
    actionId: 'inbound.source.delete', domain: 'integrations', riskLevel: 'L2', delivery: 'approve_diff', scope: 'global',
    rollbackMode: 'snapshot', allowAgentAutoApply: false, title: '删除入站来源', summary: '软删除一个入站来源并停用它的密钥；执行记录保留。可一键恢复来源，但撤销后要重新签发密钥才能接收', ulidFallback: '已删除入站来源',
    inputSchema: object({ source_id: described('入站来源编号') }, ['source_id']),
    targetKey: (params) => `inbound_source:${params.source_id}`,
    readState(params, ctx) {
      const current = ctx.ledger.getInboundSource(params.source_id);
      return current ? { ok: true, version: JSON.stringify({ enabled: current.enabled }), before: { enabled: current.enabled, name: current.name } } : { ok: false };
    },
    normalize(raw, callerProjectId, ctx) {
      const sourceId = textOf(raw.source_id, '入站来源编号');
      const current = ctx.ledger.getInboundSource(sourceId);
      if (!current) throw new InputError('找不到这个入站来源');
      const before = { enabled: current.enabled, name: current.name };
      const beforeText = `入站来源「${current.name}」·${onOff(current.enabled)}`;
      const afterText = '已删除，可一键撤销；撤销后要重新签发密钥才能接收';
      return {
        params: { source_id: sourceId }, scope: 'global', projectId: callerProjectId, projectName: callerProjectId ? projectNameOf(ctx, callerProjectId) : null, before,
        diff: [changeItem(`入站来源「${current.name}」`, before, null, beforeText, afterText)], summary: `删除入站来源「${current.name}」`, beforeText, afterText,
      };
    },
    apply: (params, ctx, actorCtx) => { ctx.ledger.deleteInboundSource(params.source_id, actorCtx); },
    revert: (params, before, ctx, actorCtx) => { ctx.ledger.restoreInboundSource(params.source_id, actorCtx, (before as { enabled?: boolean } | undefined)?.enabled === true); },
  };
}

function createWecomReconnectAction(): ConfigActionSpec<Record<string, never>> {
  return {
    actionId: 'im.wecom.reconnect', domain: 'integrations', riskLevel: 'L0', delivery: 'direct', scope: 'global',
    rollbackMode: 'none', allowAgentAutoApply: true, title: '重连企业微信', summary: '让企业微信长连接立即按当前 Bot ID、接收人和 Secret 重连一次；不改动任何设置', ulidFallback: '已移除对象',
    inputSchema: object({}),
    targetKey: () => 'im:wecom:reconnect',
    readCurrent: (ctx) => ({ available: ctx.ops?.wecomReconnect !== undefined }),
    readState: (_params, ctx) => { need(ctx.ops?.wecomReconnect, '此服务不支持企业微信重连'); return { ok: true, version: 'wecom', before: { available: true } }; },
    normalize(_raw, callerProjectId, ctx) {
      need(ctx.ops?.wecomReconnect, '此服务不支持企业微信重连');
      return {
        params: {}, scope: 'global', projectId: callerProjectId, projectName: callerProjectId ? projectNameOf(ctx, callerProjectId) : null, before: { available: true },
        diff: [changeItem('企业微信连接', '未重连', '重连中', '未重连', '已请求重连')], summary: '重连企业微信', beforeText: '未重连', afterText: '已请求重连',
      };
    },
    apply: (_params, ctx) => {
      const reconnect = need(ctx.ops?.wecomReconnect, '此服务不支持企业微信重连');
      if (reconnect() === null) throw new InputError('还没有启用企业微信：先填好 Bot ID、接收人和 Secret');
    },
  };
}

function createGithubCheckAction(): ConfigActionSpec<Record<string, never>> {
  return {
    actionId: 'github.check', domain: 'integrations', riskLevel: 'L0', delivery: 'direct', scope: 'global',
    rollbackMode: 'none', allowAgentAutoApply: true, title: '检查 GitHub 集成', summary: '检查 GitHub 集成当前的连接状态；只查询，不改动任何设置', ulidFallback: '已移除对象',
    inputSchema: object({}),
    targetKey: () => 'github:check',
    readCurrent: (ctx) => ({ available: ctx.ops?.githubCheck !== undefined }),
    readState: (_params, ctx) => { need(ctx.ops?.githubCheck, '此服务没有启用 GitHub 集成'); return { ok: true, version: 'github', before: { available: true } }; },
    normalize(_raw, callerProjectId, ctx) {
      need(ctx.ops?.githubCheck, '此服务没有启用 GitHub 集成');
      return {
        params: {}, scope: 'global', projectId: callerProjectId, projectName: callerProjectId ? projectNameOf(ctx, callerProjectId) : null, before: { available: true },
        diff: [changeItem('GitHub 集成检查', null, 'checking', '未检查', '已开始检查')], summary: '检查 GitHub 集成连接', beforeText: '未检查', afterText: '已开始检查',
      };
    },
    apply: (_params, ctx) => { fire(need(ctx.ops?.githubCheck, '此服务没有启用 GitHub 集成')(), ctx, '检查 GitHub 集成'); },
  };
}

export function createChannelsActions(): readonly ConfigActionSpec<any>[] {
  return [
    createTriggerDeleteAction(), createImGroupCreateAction(), createImGroupUpdateAction(), createImGroupDeleteAction(),
    createInboundCreateAction(), createInboundUpdateAction(), createInboundSetEnabledAction(), createInboundDeleteAction(),
    createWecomReconnectAction(), createGithubCheckAction(),
  ];
}
