// Wave B2 "Knowledge — skills" configuration actions: a directory skill's binding, and the Git
// skill sources (create / update / delete / sync). Every action forwards to `ctx.ledger.skillSources`
// or `ctx.ledger.putSkillBinding` — the same writers the console's `/api/skills*` routes call.
// The Git Wiki half lives in `knowledge-wiki.ts`; this file composes it.
import { DEFAULT_SKILL_BINDING, type SkillRegistryBinding } from '../../shared/skill-catalog.ts';
import { DEFAULT_SKILL_SOURCE_SUBPATH, type SkillSource } from '../../shared/skill-sources.ts';
import { InputError } from '../errors.ts';
import { described, object, openObject, optional, STRING, type Schema } from '../tool-schema.ts';
import type { ConfigActionContext, ConfigActionSpec } from './index.ts';
import { createWikiGrantActions } from './knowledge-grants.ts';
import { createWikiActions } from './knowledge-wiki.ts';
import { changeItem, fire, globalScope, joined, onOff, stringListOf, textOf } from './util.ts';

const SLUGS_SCHEMA: Schema = { type: 'array', items: STRING, description: '技能目录名（slug）清单；不填表示全部' };
const INTERVAL_SCHEMA: Schema = { type: 'integer', nullable: true, description: '自动同步间隔毫秒；0 表示仅手动或 Webhook，null 用默认值' };

// The POST /api/skill-sources and PUT /api/skill-sources/:id bodies share these fields.
const SOURCE_FIELDS = {
  name: described('技能源名称（唯一）'),
  remote_url: described('Git 仓库地址（HTTPS / SSH 或本机 Git 目录）'),
  branch: optional('分支名；null 或空表示 main'),
  subpath: optional('技能所在子路径，默认 skills；空字符串表示仓库根目录'),
  include_slugs: SLUGS_SCHEMA,
  auto_sync_interval_ms: INTERVAL_SCHEMA,
  enabled: { type: 'boolean', description: '是否启用，默认启用' },
} satisfies Record<string, Schema>;

interface SourceFields {
  name: string;
  remote_url: string;
  branch: string;
  subpath: string;
  include_slugs: string[];
  auto_sync_interval_ms: number;
  enabled: boolean;
}
interface SourceFacts {
  name: string;
  remote_url: string;
  branch?: string;
  subpath?: string;
  include_slugs?: string[];
  auto_sync_interval_ms?: number | null;
  enabled?: boolean;
  sync?: boolean;
}
interface SourceCreateParams {
  name: string;
  remote_url: string;
  branch?: string;
  subpath?: string;
  include_slugs?: string[];
  auto_sync_interval_ms?: number;
  enabled: boolean;
  auto_sync: boolean;
}
interface SourceUpdateParams {
  source_id: string;
  name?: string;
  remote_url?: string;
  branch?: string;
  subpath?: string;
  include_slugs?: string[];
  auto_sync_interval_ms?: number | null;
  enabled?: boolean;
  sync?: boolean;
}

const branchOf = (raw: unknown): string | undefined =>
  raw === undefined ? undefined : (typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : 'main');

const sourceFields = (source: SkillSource): SourceFields => ({
  name: source.name, remote_url: source.remote_url, branch: source.branch, subpath: source.subpath,
  include_slugs: [...source.include_slugs], auto_sync_interval_ms: source.auto_sync_interval_ms, enabled: source.enabled,
});
const sourceOf = (ctx: ConfigActionContext, id: string): SkillSource | undefined =>
  ctx.ledger.skillSources.listSources().find((source) => source.id === id);
const sourceByName = (ctx: ConfigActionContext, name: string): SkillSource | undefined =>
  ctx.ledger.skillSources.listSources().find((source) => source.name === name);

function intervalText(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return '默认间隔';
  if (ms === 0) return '仅手动或 Webhook 同步';
  return ms % 3_600_000 === 0 ? `${ms / 3_600_000} 小时` : `${Math.round(ms / 60_000)} 分钟`;
}

function skillSourceText(facts: SourceFacts): string {
  const subpath = facts.subpath === undefined ? DEFAULT_SKILL_SOURCE_SUBPATH : facts.subpath;
  const slugs = facts.include_slugs && facts.include_slugs.length > 0 ? joined(facts.include_slugs, '') : '全部技能';
  const where = subpath === '' ? '仓库根目录' : `子路径 ${subpath}`;
  return `技能源「${facts.name}」：${facts.remote_url}（分支 ${facts.branch ?? 'main'}，${where}，包含 ${slugs}，间隔 ${intervalText(facts.auto_sync_interval_ms)}，${onOff(facts.enabled !== false)}${facts.sync ? '，保存后立即同步' : ''}）`;
}

function bindingText(binding: Partial<SkillRegistryBinding> | null | undefined, ctx: ConfigActionContext): string {
  if (!binding) return '未单独设置（沿用默认：启用、按需加载、全部项目与机器）';
  const projects = binding.project_ids === null || binding.project_ids === undefined
    ? '全部项目'
    : joined(binding.project_ids.map((id) => ctx.resolver.projectLabel(id, null) ?? '已删除项目'), '（没有项目）');
  const machines = binding.machine_ids === null || binding.machine_ids === undefined
    ? '全部机器'
    : joined(binding.machine_ids.map((id) => ctx.resolver.resolveText(id, '已删除机器')), '（没有机器）');
  return `${onOff(binding.enabled === true)} · ${binding.loading === 'resident' ? '常驻' : '按需'}加载 · 项目 ${projects} · 机器 ${machines}`;
}

function createSkillBindingAction(): ConfigActionSpec<{ slug: string; binding: Record<string, unknown> }> {
  return {
    actionId: 'skill.binding.update', domain: 'knowledge', riskLevel: 'L1', delivery: 'approve_diff', scope: 'global',
    rollbackMode: 'snapshot', allowAgentAutoApply: false,
    title: '修改技能绑定', summary: '设置一项目录技能对哪些项目与机器启用、如何加载；一键撤销恢复原来的绑定', ulidFallback: '已删除对象',
    inputSchema: object({
      slug: described('技能目录名（slug）'),
      binding: openObject('技能绑定对象（enabled、projects、machines 等，格式同 PUT /api/skills/registry/:slug）'),
    }, ['slug', 'binding']),
    targetKey: (params) => `skill:${params.slug}`,
    readCurrent: (ctx) => ctx.ledger.skillRegistry(),
    readState(params, ctx) {
      // A slug with no entry is a live, undoable state (the default binding), not a stale target.
      const slug = String(params.slug ?? '');
      const current = ctx.ledger.skillRegistry()[slug] ?? null;
      return { ok: true, version: current ? JSON.stringify(current) : 'unset', before: { slug, binding: current } };
    },
    normalize(raw, callerProjectId, ctx) {
      const slug = textOf(raw.slug, '技能目录名');
      const binding = raw.binding as Record<string, unknown>;
      const before = ctx.ledger.skillRegistry()[slug] ?? null;
      const afterText = bindingText(binding as Partial<SkillRegistryBinding>, ctx);
      return {
        params: { slug, binding }, ...globalScope(callerProjectId, ctx), before: { slug, binding: before },
        diff: [changeItem('技能绑定', before, binding, bindingText(before, ctx), afterText)],
        summary: `修改技能「${slug}」的绑定`, beforeText: bindingText(before, ctx), afterText,
      };
    },
    apply: (params, ctx, actorCtx) => { ctx.ledger.putSkillBinding(params.slug, params.binding, actorCtx); },
    // A slug that had no entry was governed by the default binding: writing that default is the
    // same effective state and is the only way back through the ledger's upsert-only writer.
    revert(params, before, ctx, actorCtx) {
      const previous = (before as { binding?: SkillRegistryBinding | null } | undefined)?.binding ?? null;
      ctx.ledger.putSkillBinding(params.slug, previous ?? DEFAULT_SKILL_BINDING, actorCtx);
    },
  };
}

function createSkillSourceCreateAction(): ConfigActionSpec<SourceCreateParams> {
  return {
    actionId: 'skill_source.create', domain: 'knowledge', riskLevel: 'L2', delivery: 'approve_diff', scope: 'global',
    rollbackMode: 'compensating', allowAgentAutoApply: false,
    title: '新建技能源', summary: '登记一个 Git 技能源并可立即同步；撤销会删掉这次新建的技能源', ulidFallback: '已删除技能源',
    inputSchema: object({ ...SOURCE_FIELDS, auto_sync: { type: 'boolean', description: '创建后是否立即同步，默认是' } }, ['name', 'remote_url']),
    targetKey: (params) => `skill_source:name:${params.name}`,
    readCurrent: (ctx) => ctx.ledger.skillSources.listSources().map((source) => source.name),
    // Creating has no live target yet; a constant identity token keeps the pending proposal
    // approvable and still lets `revert` find the source by its unique name.
    readState(params, ctx) {
      const name = String(params.name ?? '');
      const existing = sourceByName(ctx, name);
      return { ok: true, version: JSON.stringify({ name }), before: { name, source: existing ? sourceFields(existing) : null } };
    },
    normalize(raw, callerProjectId, ctx) {
      const name = textOf(raw.name, '技能源名称');
      if (sourceByName(ctx, name)) throw new InputError(`已存在同名技能源：${name}`);
      const remoteUrl = textOf(raw.remote_url, '技能源仓库地址');
      const branch = branchOf(raw.branch);
      const subpath = raw.subpath === undefined || raw.subpath === null ? undefined : String(raw.subpath).trim();
      const includeSlugs = raw.include_slugs === undefined ? undefined : stringListOf(raw.include_slugs, '包含的技能');
      const interval = raw.auto_sync_interval_ms === undefined || raw.auto_sync_interval_ms === null ? undefined : Number(raw.auto_sync_interval_ms);
      if (interval !== undefined && interval < 0) throw new InputError('自动同步间隔不能是负数');
      const params: SourceCreateParams = {
        name, remote_url: remoteUrl, enabled: raw.enabled !== false, auto_sync: raw.auto_sync !== false,
        ...(branch === undefined ? {} : { branch }), ...(subpath === undefined ? {} : { subpath }),
        ...(includeSlugs === undefined ? {} : { include_slugs: includeSlugs }), ...(interval === undefined ? {} : { auto_sync_interval_ms: interval }),
      };
      const afterText = skillSourceText(params);
      return {
        params, ...globalScope(callerProjectId, ctx), before: { name, source: null },
        diff: [changeItem('技能源', null, params, '（不存在）', afterText)], summary: `新建技能源「${name}」`, beforeText: '（不存在）', afterText,
      };
    },
    apply(params, ctx, actorCtx) {
      const { auto_sync: autoSync, branch, subpath, include_slugs, auto_sync_interval_ms, ...rest } = params;
      fire(ctx.ledger.skillSources.createSource({
        ...rest, ...(branch === undefined ? {} : { branch }), ...(subpath === undefined ? {} : { subpath }),
        ...(include_slugs === undefined ? {} : { include_slugs }), ...(auto_sync_interval_ms === undefined ? {} : { auto_sync_interval_ms }),
        auto_sync: autoSync,
      }, actorCtx), ctx, '新建技能源');
    },
    revert(params, _before, ctx, actorCtx) {
      const created = sourceByName(ctx, params.name);
      if (created) fire(ctx.ledger.skillSources.deleteSource(created.id, actorCtx), ctx, '撤销新建的技能源');
    },
  };
}

function createSkillSourceUpdateAction(): ConfigActionSpec<SourceUpdateParams> {
  return {
    actionId: 'skill_source.update', domain: 'knowledge', riskLevel: 'L2', delivery: 'approve_diff', scope: 'global',
    rollbackMode: 'snapshot', allowAgentAutoApply: false,
    title: '修改技能源', summary: '改技能源的名称、仓库、分支、子路径、包含清单、同步间隔或启用状态；一键撤销恢复原来的设置', ulidFallback: '已删除技能源',
    inputSchema: object({ source_id: described('技能源编号'), ...SOURCE_FIELDS, sync: { type: 'boolean', description: '保存后是否立即同步' } }, ['source_id']),
    targetKey: (params) => `skill_source:${params.source_id}`,
    readCurrent: (ctx) => ctx.ledger.skillSources.listSources(),
    // `updateSource` is queued and starts only after the registry has recorded `applied_version`,
    // so a live-values token would always look stale at revert time; the token names the target and
    // the snapshot below remains the exact rollback data.
    readState(params, ctx) {
      const source = sourceOf(ctx, String(params.source_id ?? ''));
      return source
        ? { ok: true, version: JSON.stringify({ source: source.id }), before: { source: sourceFields(source) } }
        : { ok: false };
    },
    normalize(raw, callerProjectId, ctx) {
      const source = sourceOf(ctx, textOf(raw.source_id, '技能源编号'));
      if (!source) throw new InputError('找不到这个技能源（可能已被删除）');
      const name = raw.name === undefined ? undefined : textOf(raw.name, '技能源名称');
      const remoteUrl = raw.remote_url === undefined ? undefined : textOf(raw.remote_url, '技能源仓库地址');
      const branch = branchOf(raw.branch);
      const subpath = raw.subpath === undefined ? undefined : (raw.subpath === null ? DEFAULT_SKILL_SOURCE_SUBPATH : String(raw.subpath).trim());
      const includeSlugs = raw.include_slugs === undefined ? undefined : stringListOf(raw.include_slugs, '包含的技能');
      const interval = raw.auto_sync_interval_ms === undefined
        ? undefined : (raw.auto_sync_interval_ms === null ? null : Number(raw.auto_sync_interval_ms));
      if (interval !== undefined && interval !== null && interval < 0) throw new InputError('自动同步间隔不能是负数');
      const enabled = raw.enabled === undefined ? undefined : raw.enabled === true;
      const sync = raw.sync === true;
      if (!sync && [name, remoteUrl, branch, subpath, includeSlugs, interval, enabled].every((value) => value === undefined)) {
        throw new InputError('要说明要改的技能源字段');
      }
      const before = sourceFields(source);
      const after: SourceFacts = {
        name: name ?? before.name, remote_url: remoteUrl ?? before.remote_url, branch: branch ?? before.branch,
        subpath: subpath ?? before.subpath, include_slugs: includeSlugs ?? before.include_slugs,
        auto_sync_interval_ms: interval === undefined ? before.auto_sync_interval_ms : interval,
        enabled: enabled ?? before.enabled, sync,
      };
      const params: SourceUpdateParams = {
        source_id: source.id, ...(name === undefined ? {} : { name }), ...(remoteUrl === undefined ? {} : { remote_url: remoteUrl }),
        ...(branch === undefined ? {} : { branch }), ...(subpath === undefined ? {} : { subpath }),
        ...(includeSlugs === undefined ? {} : { include_slugs: includeSlugs }),
        ...(interval === undefined ? {} : { auto_sync_interval_ms: interval }),
        ...(enabled === undefined ? {} : { enabled }), ...(sync ? { sync } : {}),
      };
      return {
        params, ...globalScope(callerProjectId, ctx), before: { source: before },
        diff: [changeItem('技能源', before, after, skillSourceText(before), skillSourceText(after))],
        summary: `修改技能源「${source.name}」`, beforeText: skillSourceText(before), afterText: skillSourceText(after),
      };
    },
    apply(params, ctx, actorCtx) {
      const { source_id, ...patch } = params;
      fire(ctx.ledger.skillSources.updateSource(source_id, patch, actorCtx), ctx, '修改技能源');
    },
    revert(params, before, ctx, actorCtx) {
      const snapshot = (before as { source?: SourceFields } | undefined)?.source;
      if (snapshot) fire(ctx.ledger.skillSources.updateSource(params.source_id, snapshot, actorCtx), ctx, '回滚技能源');
    },
  };
}

function createSkillSourceDeleteAction(): ConfigActionSpec<{ source_id: string }> {
  return {
    actionId: 'skill_source.delete', domain: 'knowledge', riskLevel: 'L2', delivery: 'approve_diff', scope: 'global',
    rollbackMode: 'none', allowAgentAutoApply: false,
    title: '删除技能源', summary: '删除一个技能源并移除它投影的技能；不可撤销', ulidFallback: '已删除技能源',
    inputSchema: object({ source_id: described('技能源编号') }, ['source_id']),
    targetKey: (params) => `skill_source:${params.source_id}`,
    readCurrent: (ctx) => ctx.ledger.skillSources.listSources(),
    readState(params, ctx) {
      const source = sourceOf(ctx, String(params.source_id ?? ''));
      return source
        ? { ok: true, version: JSON.stringify(sourceFields(source)), before: { source: sourceFields(source) } }
        : { ok: false };
    },
    normalize(raw, callerProjectId, ctx) {
      const source = sourceOf(ctx, textOf(raw.source_id, '技能源编号'));
      if (!source) throw new InputError('找不到这个技能源（可能已被删除）');
      return {
        params: { source_id: source.id }, ...globalScope(callerProjectId, ctx), before: { source: sourceFields(source) },
        diff: [changeItem('技能源', source.name, null, skillSourceText(sourceFields(source)), '已删除')],
        summary: `删除技能源「${source.name}」`, beforeText: skillSourceText(sourceFields(source)), afterText: '已删除',
      };
    },
    apply: (params, ctx, actorCtx) => { fire(ctx.ledger.skillSources.deleteSource(params.source_id, actorCtx), ctx, '删除技能源'); },
  };
}

function createSkillSourceSyncAction(): ConfigActionSpec<{ source_id?: string }> {
  return {
    actionId: 'skill_source.sync', domain: 'knowledge', riskLevel: 'L1', delivery: 'approve_diff', scope: 'global',
    rollbackMode: 'none', allowAgentAutoApply: true,
    title: '同步技能源', summary: '立即从 Git 拉取并重新投影技能；可只同步一个源或全部启用的源', ulidFallback: '已删除技能源',
    inputSchema: object({ source_id: described('要同步的技能源编号；不填则同步全部启用的技能源') }),
    targetKey: (params) => `skill_source:sync:${params.source_id ?? 'all'}`,
    readCurrent: (ctx) => ctx.ledger.skillSources.listSources().map((source) => source.name),
    readState(params, ctx) {
      const id = typeof params.source_id === 'string' && params.source_id.trim() !== '' ? params.source_id.trim() : null;
      if (id === null) {
        return { ok: true, version: JSON.stringify({ target: 'all' }), before: { sources: ctx.ledger.skillSources.listSources().map((source) => source.name) } };
      }
      const source = sourceOf(ctx, id);
      return source
        ? { ok: true, version: JSON.stringify({ target: source.id }), before: { source: sourceFields(source) } }
        : { ok: false };
    },
    normalize(raw, callerProjectId, ctx) {
      const id = typeof raw.source_id === 'string' && raw.source_id.trim() !== '' ? raw.source_id.trim() : null;
      if (id === null) {
        const count = ctx.ledger.skillSources.listSources().length;
        const afterText = `同步全部启用的技能源（共 ${count} 个）`;
        return {
          params: {}, ...globalScope(callerProjectId, ctx), before: { sources: [] },
          diff: [changeItem('技能源同步', null, 'all', '未同步', afterText)], summary: '同步全部技能源', beforeText: '未同步', afterText,
        };
      }
      const source = sourceOf(ctx, id);
      if (!source) throw new InputError('找不到这个技能源（可能已被删除）');
      const afterText = `同步「${source.name}」`;
      return {
        params: { source_id: source.id }, ...globalScope(callerProjectId, ctx), before: { source: sourceFields(source) },
        diff: [changeItem('技能源同步', null, source.name, '未同步', afterText)], summary: `同步技能源「${source.name}」`, beforeText: '未同步', afterText,
      };
    },
    apply(params, ctx, actorCtx) {
      if (params.source_id === undefined) fire(ctx.ledger.skillSources.syncAll(actorCtx, { force: true }), ctx, '同步全部技能源');
      else fire(ctx.ledger.skillSources.syncSource(params.source_id, actorCtx, { force: true }), ctx, '同步技能源');
    },
  };
}

export function createKnowledgeActions(): readonly ConfigActionSpec<any>[] {
  return [
    ...createWikiActions(), ...createWikiGrantActions(),
    createSkillBindingAction(), createSkillSourceCreateAction(), createSkillSourceUpdateAction(),
    createSkillSourceDeleteAction(), createSkillSourceSyncAction(),
  ];
}
