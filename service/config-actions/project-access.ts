// Wave B2: what a project may reach and who may do what — allowed logins, code sources, Router
// grants, the spawned-machine switch, and the pause / archive holds. Each action is the ledger
// writer the matching `PUT /api/projects/:id` field (or `pause`/`archive` route) already uses.
import { GRANT_IDS, GRANTS, grantsOf, isGrantId, type GrantId } from '../../shared/grants.ts';
import { InputError } from '../errors.ts';
import { described, object, openObject } from '../tool-schema.ts';
import type { ConfigActionSpec } from './index.ts';
import { changeItem, joined, onOff, PROJECT_ID_SCHEMA, sourceText, stringListOf, targetProject, tryProject } from './util.ts';

const modeText = (mode: 'all' | 'selected'): string => (mode === 'all' ? '全部登录' : '只用所选');
const grantLabels = (grants: readonly GrantId[]): string[] => grants.map((grant) => GRANTS[grant].label);

export function createProjectAccessActions(): readonly ConfigActionSpec<any>[] {
  const logins: ConfigActionSpec<any> = {
    actionId: 'project.logins.set', domain: 'project', riskLevel: 'L1', delivery: 'approve_diff', scope: 'project',
    rollbackMode: 'snapshot', allowAgentAutoApply: false, allowLead: false,
    title: '调整项目可用登录', summary: '改本项目可用的登录清单，或切换“全部登录 / 只用所选”；一键撤销恢复原清单与方式', ulidFallback: '已删除账号',
    inputSchema: object({
      project_id: PROJECT_ID_SCHEMA,
      logins: { type: 'array', items: described('登录编号'), description: '允许的登录清单' },
      login_mode: { type: 'string', enum: ['all', 'selected'], description: '全部登录（all）或只用所选（selected）' },
    }),
    targetKey: (params) => `project:logins:${params.project_id}`,
    readCurrent: (ctx, projectId) => {
      const project = projectId ? tryProject(ctx, projectId) : undefined;
      return project ? { logins: JSON.parse(project.logins_json) as string[], login_mode: project.login_mode } : null;
    },
    readState(params, ctx) {
      const project = tryProject(ctx, String(params.project_id ?? ''));
      if (!project) return { ok: false };
      const before = { logins: JSON.parse(project.logins_json) as string[], login_mode: project.login_mode };
      return { ok: true, version: JSON.stringify(before), before };
    },
    normalize(raw, callerProjectId, ctx) {
      const project = targetProject(raw, callerProjectId, ctx);
      if (raw.logins === undefined && raw.login_mode === undefined) throw new InputError('要说明 logins 或 login_mode 之一');
      if (raw.login_mode !== undefined && raw.login_mode !== 'all' && raw.login_mode !== 'selected') {
        throw new InputError('登录方式只有“全部登录”（all）和“只用所选”（selected）');
      }
      const next = raw.logins === undefined ? undefined : [...new Set(stringListOf(raw.logins, '允许的登录'))];
      for (const id of next ?? []) if (!ctx.logins.get(id)) throw new InputError(`找不到这个登录：${id}`);
      const before = { logins: JSON.parse(project.logins_json) as string[], login_mode: project.login_mode };
      const mode = raw.login_mode ?? (next === undefined ? before.login_mode : 'selected');
      const beforeText = `${modeText(before.login_mode)}：${joined(before.logins.map((id) => ctx.resolver.loginLabel(id)), '（空）')}`;
      const afterText = `${modeText(mode)}：${joined((next ?? before.logins).map((id) => ctx.resolver.loginLabel(id)), '（空）')}`;
      return {
        params: { project_id: project.id, ...(next === undefined ? {} : { logins: next }), login_mode: mode }, scope: 'project',
        projectId: project.id, projectName: project.name, before,
        diff: [changeItem('项目可用登录', before, { logins: next ?? before.logins, login_mode: mode }, beforeText, afterText)],
        summary: `调整项目「${project.name}」的可用登录`, beforeText, afterText,
      };
    },
    apply: (params, ctx, actorCtx) => ctx.ledger.setProjectLogins(params.project_id!, params.logins, actorCtx, params.login_mode ?? 'selected'),
    revert(params, before, ctx, actorCtx) {
      const held = before as { logins: string[]; login_mode: 'all' | 'selected' };
      ctx.ledger.setProjectLogins(params.project_id!, held.logins, actorCtx, held.login_mode);
    },
  };

  const sources: ConfigActionSpec<any> = {
    actionId: 'project.sources.set', domain: 'project', riskLevel: 'L2', delivery: 'approve_diff', scope: 'project',
    rollbackMode: 'snapshot', allowAgentAutoApply: false, allowLead: false,
    title: '调整项目代码来源', summary: '整份重写项目代码来源（仓库或机器上的文件夹，第一项是默认）；一键撤销恢复原来的清单', ulidFallback: '已删除项目',
    inputSchema: object({
      project_id: PROJECT_ID_SCHEMA,
      sources: { type: 'array', items: openObject('代码来源项：仓库或机器上的文件夹（格式同项目页的 sources）'), description: '整份代码来源清单，第一项是默认' },
    }, ['sources']),
    targetKey: (params) => `project:sources:${params.project_id}`,
    readCurrent: (ctx, projectId) => (projectId && tryProject(ctx, projectId) ? ctx.ledger.projectSources(projectId) : null),
    readState(params, ctx) {
      const project = tryProject(ctx, String(params.project_id ?? ''));
      if (!project) return { ok: false };
      const before = { sources: JSON.parse(project.sources_json) as unknown[] };
      return { ok: true, version: JSON.stringify(before.sources), before };
    },
    normalize(raw, callerProjectId, ctx) {
      const project = targetProject(raw, callerProjectId, ctx);
      if (raw.sources === undefined || !Array.isArray(raw.sources)) throw new InputError('要给出整份代码来源清单 sources');
      const next = raw.sources as unknown[];
      const before = JSON.parse(project.sources_json) as unknown[];
      const beforeText = joined(before.map(sourceText), '（无代码来源）');
      const afterText = joined(next.map(sourceText), '（无代码来源）');
      return {
        params: { project_id: project.id, sources: next }, scope: 'project', projectId: project.id, projectName: project.name,
        before: { sources: before },
        diff: [changeItem('项目代码来源', before, next, beforeText, afterText)],
        summary: `调整项目「${project.name}」的代码来源`, beforeText, afterText,
      };
    },
    apply: (params, ctx, actorCtx) => ctx.ledger.setProjectSources(params.project_id!, params.sources, actorCtx),
    revert: (params, before, ctx, actorCtx) => ctx.ledger.setProjectSources(params.project_id!, (before as { sources: unknown[] }).sources, actorCtx),
  };

  const grants: ConfigActionSpec<any> = {
    actionId: 'project.grants.set', domain: 'project', riskLevel: 'L2', delivery: 'approve_diff', scope: 'project',
    rollbackMode: 'snapshot', allowAgentAutoApply: false, allowLead: false,
    title: '调整项目授权', summary: '本项目负责人无需再问就能做的事（验收、并入、上线）；一键撤销恢复原来的授权', ulidFallback: '已删除项目',
    inputSchema: object({
      project_id: PROJECT_ID_SCHEMA,
      grants: { type: 'array', items: { type: 'string', enum: [...GRANT_IDS] }, description: '这一项目拥有的授权' },
    }, ['grants']),
    targetKey: (params) => `project:grants:${params.project_id}`,
    readCurrent: (ctx, projectId) => {
      const project = projectId ? tryProject(ctx, projectId) : undefined;
      return project ? grantsOf(project.grants_json) : null;
    },
    readState(params, ctx) {
      const project = tryProject(ctx, String(params.project_id ?? ''));
      if (!project) return { ok: false };
      const before = grantsOf(project.grants_json);
      return { ok: true, version: JSON.stringify(before), before: { grants: before } };
    },
    normalize(raw, callerProjectId, ctx) {
      const project = targetProject(raw, callerProjectId, ctx);
      const next = stringListOf(raw.grants, '授权');
      for (const id of next) if (!isGrantId(id)) throw new InputError(`不认识的授权：${id}`);
      const before = grantsOf(project.grants_json);
      const beforeText = joined(grantLabels(before), '（无）');
      const afterText = joined(grantLabels(next as GrantId[]), '（无）');
      return {
        params: { project_id: project.id, grants: next }, scope: 'project', projectId: project.id, projectName: project.name,
        before: { grants: before },
        diff: [changeItem('项目授权', before, next, beforeText, afterText)],
        summary: `调整项目「${project.name}」的授权`, beforeText, afterText,
      };
    },
    apply: (params, ctx, actorCtx) => ctx.ledger.setProjectGrants(params.project_id!, params.grants, actorCtx),
    revert: (params, before, ctx, actorCtx) => ctx.ledger.setProjectGrants(params.project_id!, (before as { grants: string[] }).grants, actorCtx),
  };

  const spawn: ConfigActionSpec<any> = {
    actionId: 'project.spawn_machines.set', domain: 'project', riskLevel: 'L2', delivery: 'approve_diff', scope: 'project',
    rollbackMode: 'snapshot', allowAgentAutoApply: false, allowLead: false,
    title: '允许或禁止派生机器', summary: '这个项目的任务能否自己派生临时机器；一键撤销恢复原来的开关', ulidFallback: '已删除项目',
    inputSchema: object({
      project_id: PROJECT_ID_SCHEMA,
      spawn_machines: { type: 'boolean', description: 'true 允许派生，false 禁止' },
    }, ['spawn_machines']),
    targetKey: (params) => `project:spawn:${params.project_id}`,
    readCurrent: (ctx, projectId) => {
      const project = projectId ? tryProject(ctx, projectId) : undefined;
      return project ? project.spawn_machines === 1 : null;
    },
    readState(params, ctx) {
      const project = tryProject(ctx, String(params.project_id ?? ''));
      if (!project) return { ok: false };
      const before = project.spawn_machines === 1;
      return { ok: true, version: JSON.stringify(before), before: { spawn_machines: before } };
    },
    normalize(raw, callerProjectId, ctx) {
      const project = targetProject(raw, callerProjectId, ctx);
      if (typeof raw.spawn_machines !== 'boolean') throw new InputError('spawn_machines 应为布尔值');
      const before = project.spawn_machines === 1;
      return {
        params: { project_id: project.id, spawn_machines: raw.spawn_machines }, scope: 'project', projectId: project.id, projectName: project.name,
        before: { spawn_machines: before },
        diff: [changeItem('允许派生机器', before, raw.spawn_machines, onOff(before), onOff(raw.spawn_machines))],
        summary: `${raw.spawn_machines ? '允许' : '禁止'}项目「${project.name}」派生机器`, beforeText: onOff(before), afterText: onOff(raw.spawn_machines),
      };
    },
    apply: (params, ctx, actorCtx) => ctx.ledger.setProjectSpawnMachines(params.project_id!, params.spawn_machines, actorCtx),
    revert: (params, before, ctx, actorCtx) => ctx.ledger.setProjectSpawnMachines(params.project_id!, (before as { spawn_machines: boolean }).spawn_machines, actorCtx),
  };

  const paused: ConfigActionSpec<any> = {
    actionId: 'project.pause.set', domain: 'project', riskLevel: 'L1', delivery: 'approve_diff', scope: 'project',
    rollbackMode: 'snapshot', allowAgentAutoApply: false, allowLead: false,
    title: '暂停或恢复项目', summary: '暂停后这个项目不再派发新轮次；一键撤销恢复原来的状态', ulidFallback: '已删除项目',
    inputSchema: object({ project_id: PROJECT_ID_SCHEMA, paused: { type: 'boolean', description: 'true 暂停，false 恢复' } }, ['paused']),
    targetKey: (params) => `project:pause:${params.project_id}`,
    readCurrent: (ctx, projectId) => {
      const project = projectId ? tryProject(ctx, projectId) : undefined;
      return project ? project.paused_at !== null : null;
    },
    readState(params, ctx) {
      const project = tryProject(ctx, String(params.project_id ?? ''));
      if (!project) return { ok: false };
      const before = project.paused_at !== null;
      return { ok: true, version: JSON.stringify(before), before: { paused: before } };
    },
    normalize(raw, callerProjectId, ctx) {
      const project = targetProject(raw, callerProjectId, ctx);
      if (typeof raw.paused !== 'boolean') throw new InputError('要说明暂停（true）还是恢复（false）');
      const before = project.paused_at !== null;
      return {
        params: { project_id: project.id, paused: raw.paused }, scope: 'project', projectId: project.id, projectName: project.name,
        before: { paused: before },
        diff: [changeItem('项目派发', before, raw.paused, before ? '已暂停' : '运行中', raw.paused ? '已暂停' : '运行中')],
        summary: `${raw.paused ? '暂停' : '恢复'}项目「${project.name}」`, beforeText: before ? '已暂停' : '运行中', afterText: raw.paused ? '已暂停' : '运行中',
      };
    },
    apply: (params, ctx, actorCtx) => { ctx.ledger.setProjectPaused(params.project_id!, params.paused, actorCtx); ctx.onRouterChanged?.(); },
    revert: (params, before, ctx, actorCtx) => { ctx.ledger.setProjectPaused(params.project_id!, (before as { paused: boolean }).paused, actorCtx); ctx.onRouterChanged?.(); },
  };

  const archived: ConfigActionSpec<any> = {
    actionId: 'project.archive.set', domain: 'project', riskLevel: 'L2', delivery: 'approve_diff', scope: 'project',
    rollbackMode: 'snapshot', allowAgentAutoApply: false, allowLead: false,
    title: '归档或恢复项目', summary: '把项目收起来（任务、消息与记录都留着）或取回来；一键撤销恢复原来的状态', ulidFallback: '已删除项目',
    inputSchema: object({ project_id: PROJECT_ID_SCHEMA, archived: { type: 'boolean', description: 'true 归档，false 恢复' } }, ['archived']),
    targetKey: (params) => `project:archive:${params.project_id}`,
    readCurrent: (ctx, projectId) => {
      const project = projectId ? tryProject(ctx, projectId) : undefined;
      return project ? project.archived_at !== null : null;
    },
    readState(params, ctx) {
      const project = tryProject(ctx, String(params.project_id ?? ''));
      if (!project) return { ok: false };
      const before = project.archived_at !== null;
      return { ok: true, version: JSON.stringify(before), before: { archived: before } };
    },
    normalize(raw, callerProjectId, ctx) {
      const project = targetProject(raw, callerProjectId, ctx);
      if (typeof raw.archived !== 'boolean') throw new InputError('要说明归档（true）还是恢复（false）');
      const before = project.archived_at !== null;
      return {
        params: { project_id: project.id, archived: raw.archived }, scope: 'project', projectId: project.id, projectName: project.name,
        before: { archived: before },
        diff: [changeItem('项目归档', before, raw.archived, before ? '已归档' : '在用', raw.archived ? '已归档' : '在用')],
        summary: `${raw.archived ? '归档' : '恢复'}项目「${project.name}」`, beforeText: before ? '已归档' : '在用', afterText: raw.archived ? '已归档' : '在用',
      };
    },
    apply: (params, ctx, actorCtx) => { ctx.ledger.setProjectArchived(params.project_id!, params.archived, actorCtx); ctx.onRouterChanged?.(); },
    revert: (params, before, ctx, actorCtx) => { ctx.ledger.setProjectArchived(params.project_id!, (before as { archived: boolean }).archived, actorCtx); ctx.onRouterChanged?.(); },
  };

  return [logins, sources, grants, spawn, paused, archived];
}
