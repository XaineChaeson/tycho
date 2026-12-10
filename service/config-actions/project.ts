// Wave B2: the Project & Lead domain. This file holds the project itself (creating, ordering,
// categories, sidebar groups, name/category/pinned/identity and its files) and composes the bounded
// pieces beside it: `project-settings.ts` (dispatch / router / machines), `project-access.ts`
// (logins, sources, grants, spawn switch, pause / archive) and `project-lead.ts` (domain leads).
// Every action forwards to the ledger writer the console route beside it already calls.
import { InputError } from '../errors.ts';
import { projectCategoryOf } from '../project-organization.ts';
import { stageRemoveProjectFileBytes } from '../project-files.ts';
import { described, openObject } from '../tool-schema.ts';
import type { ConfigActionSpec } from './index.ts';
import { createProjectAccessActions } from './project-access.ts';
import { createLeadActions } from './project-lead.ts';
import { createProjectSettingsActions } from './project-settings.ts';
import {
  changeItem, joined, onOff, permanentMachine, PROJECT_ID_SCHEMA, stringListOf, targetProject, textOf, tryProject,
} from './util.ts';

const byName = (name: string, ctx: Parameters<typeof tryProject>[0]) =>
  (ctx.ledger.listProjects?.() ?? []).filter((project) => project.name === name)
    .sort((a, b) => b.created_at.localeCompare(a.created_at));

const identityText = (identity: unknown): string => {
  if (!identity || typeof identity !== 'object') return '默认图标';
  const value = identity as { kind?: unknown; value?: unknown; color?: unknown };
  return `${String(value.kind ?? 'icon')} ${String(value.value ?? '')}（${String(value.color ?? '')}）`;
};

const identityOf = (ctx: Parameters<typeof tryProject>[0], projectId: string): unknown =>
  (typeof ctx.ledger.projectIdentity === 'function' ? ctx.ledger.projectIdentity(projectId) : null) ?? null;

export function createProjectActions(): readonly ConfigActionSpec<any>[] {
  const create: ConfigActionSpec<any> = {
    actionId: 'project.create', domain: 'project', riskLevel: 'L1', delivery: 'approve_diff', scope: 'global',
    rollbackMode: 'compensating', allowAgentAutoApply: false, allowLead: false,
    title: '新建项目', summary: '按名字、代码来源、机器与分类建一个新项目，始终等主人批准；撤销会删掉它刚建出的那座项目', ulidFallback: '已删除项目',
    inputSchema: {
      type: 'object',
      properties: {
        name: described('项目名称'),
        sources: { type: 'array', items: openObject('代码来源项：仓库或机器上的文件夹（格式同项目页的 sources）') },
        machines: { type: 'array', items: described('机器登记号（machine.uid）或机器名称') },
        spawn_machines: { type: 'boolean', description: '是否允许这个项目的任务派生机器' },
        category: { type: 'string', nullable: true, description: '项目分类，null 表示不归类' },
        pinned: { type: 'boolean', description: '是否置顶' },
      },
      required: ['name'],
      additionalProperties: false,
    },
    targetKey: (params) => `project:create:${params.name}`,
    readCurrent: (ctx) => (ctx.ledger.listProjects?.() ?? []).map((project) => project.name),
    readState(params, ctx) {
      const sameName = byName(String(params.name ?? '').trim(), ctx);
      return { ok: true, version: sameName.map((project) => project.id).sort().join(','), before: { projects: sameName.map((project) => project.id) } };
    },
    normalize(raw, callerProjectId, ctx) {
      const name = textOf(raw.name, '项目名');
      const categoryGiven = raw.category !== undefined;
      const category = categoryGiven ? projectCategoryOf(raw.category as string | null) : null;
      const wires = [
        `${raw.sources === undefined ? 0 : (raw.sources as unknown[]).length} 项代码来源`,
        `${raw.machines === undefined ? 0 : (raw.machines as string[]).length} 台常驻机器`,
        ...(category ? [`分类「${category}」`] : []),
        ...(raw.spawn_machines === true ? ['允许派生机器'] : []),
        ...(raw.pinned === true ? ['置顶'] : []),
      ];
      const afterText = `项目「${name}」：${wires.join(' · ')}`;
      return {
        params: {
          name,
          ...(raw.sources === undefined ? {} : { sources: raw.sources as unknown[] }),
          ...(raw.machines === undefined ? {} : { machines: stringListOf(raw.machines, '允许的机器') }),
          ...(raw.spawn_machines === true ? { spawn_machines: true } : {}),
          ...(categoryGiven ? { category } : {}),
          ...(raw.pinned === true ? { pinned: true } : {}),
        },
        scope: 'global', projectId: callerProjectId, projectName: callerProjectId ? tryProject(ctx, callerProjectId)?.name ?? null : null,
        before: {},
        diff: [changeItem('新项目', null, { name, category }, '（无）', afterText)],
        summary: `新建项目「${name}」`, beforeText: '（无）', afterText,
      };
    },
    apply(params, ctx, actorCtx) {
      ctx.ledger.createProject({
        name: params.name, loginMode: 'all',
        ...(params.sources === undefined ? {} : { sources: params.sources }),
        ...(params.machines === undefined ? {} : { machines: params.machines.map((ref: string) => permanentMachine(ctx, ref).uid) }),
        ...(params.spawn_machines ? { spawnMachines: true } : {}),
        ...(params.category === undefined ? {} : { category: params.category }),
        ...(params.pinned ? { pinned: true } : {}),
      }, actorCtx);
    },
    // The newest project of this name is the one this proposal made. A project that has since
    // written history refuses the delete (the ledger's own rule), which is louder than guessing.
    revert(params, _before, ctx, actorCtx) {
      const created = byName(params.name, ctx)[0];
      if (created) ctx.ledger.deleteProject(created.id, created.name, actorCtx);
    },
  };

  const reorder: ConfigActionSpec<any> = {
    actionId: 'project.reorder', domain: 'project', riskLevel: 'L0', delivery: 'direct', scope: 'global',
    rollbackMode: 'snapshot', allowAgentAutoApply: true,
    title: '调整项目顺序', summary: '按给出的编号重排侧栏里的项目；一键撤销恢复原来的顺序', ulidFallback: '已删除项目',
    inputSchema: {
      type: 'object', required: ['project_ids'], additionalProperties: false,
      properties: { project_ids: { type: 'array', items: described('项目编号'), description: '要移动的项目，按新的先后顺序' } },
    },
    targetKey: () => 'project:order',
    readCurrent: (ctx) => (ctx.ledger.listProjects?.() ?? []).map((project) => project.name),
    readState(_params, ctx) {
      const order = (ctx.ledger.listProjects?.() ?? []).map((project) => project.id);
      return { ok: true, version: JSON.stringify(order), before: { project_ids: order } };
    },
    normalize(raw, callerProjectId, ctx) {
      const order = stringListOf(raw.project_ids, '项目顺序');
      const names = order.map((id) => tryProject(ctx, id)?.name ?? '已删除项目');
      return {
        params: { project_ids: order }, scope: 'global', projectId: callerProjectId,
        projectName: callerProjectId ? tryProject(ctx, callerProjectId)?.name ?? null : null,
        before: { project_ids: (ctx.ledger.listProjects?.() ?? []).map((project) => project.id) },
        diff: [changeItem('项目顺序', '（当前）', order.length, '（当前）', joined(names, '（无）'))],
        summary: '调整项目顺序', beforeText: '（当前）', afterText: joined(names, '（无）'),
      };
    },
    apply: (params, ctx, actorCtx) => ctx.ledger.reorderProjects(params.project_ids, actorCtx),
    revert: (_params, before, ctx, actorCtx) => ctx.ledger.reorderProjects((before as { project_ids: string[] }).project_ids, actorCtx),
  };

  const renameCategory: ConfigActionSpec<any> = {
    actionId: 'project.category.rename', domain: 'project', riskLevel: 'L0', delivery: 'direct', scope: 'global',
    rollbackMode: 'snapshot', allowAgentAutoApply: true,
    title: '重命名项目分类', summary: '把一个分类下的项目整体换到新分类，或填 null 取消这个分类；一键撤销搬回原分类', ulidFallback: '已删除项目',
    inputSchema: {
      type: 'object', required: ['from'], additionalProperties: false,
      properties: { from: described('原分类名'), to: { type: 'string', nullable: true, description: '新分类名；null 表示取消这个分类' } },
    },
    targetKey: (params) => `project:category:${params.from}`,
    readCurrent: (ctx) => ctx.ledger.sidebarGroups(),
    readState(params, ctx) {
      const projects = ctx.ledger.listProjects?.() ?? [];
      const groups = ctx.ledger.sidebarGroups();
      return {
        ok: true,
        version: JSON.stringify({ categories: projects.map((project) => [project.id, project.category]).sort(), groups }),
        before: { from: params.from, to: params.to, project_ids: projects.filter((project) => project.category === params.from).map((project) => project.id), groups },
      };
    },
    normalize(raw, callerProjectId, ctx) {
      const from = textOf(raw.from, '原分类名');
      const to = raw.to === undefined || raw.to === null || raw.to === '' ? null : projectCategoryOf(raw.to as string);
      const projects = ctx.ledger.listProjects?.() ?? [];
      const count = projects.filter((project) => project.category === from).length;
      const groups = ctx.ledger.sidebarGroups();
      const beforeText = `分类「${from}」（${count} 个项目）`;
      const afterText = to === null ? '移出分类' : `分类「${to}」（${count} 个项目）`;
      return {
        params: { from, to }, scope: 'global', projectId: callerProjectId,
        projectName: callerProjectId ? tryProject(ctx, callerProjectId)?.name ?? null : null,
        before: { from, to, project_ids: projects.filter((project) => project.category === from).map((project) => project.id), groups },
        diff: [changeItem('项目分类', from, to, beforeText, afterText)],
        summary: to === null ? `取消项目分类「${from}」` : `把项目分类「${from}」改名为「${to}」`, beforeText, afterText,
      };
    },
    apply: (params, ctx, actorCtx) => { ctx.ledger.renameProjectCategory(params.from, params.to, actorCtx); },
    revert(_params, before, ctx, actorCtx) {
      const held = before as { from: string; project_ids: string[]; groups: { order: string[]; collapsed: string[] } };
      for (const id of held.project_ids) if (tryProject(ctx, id)) ctx.ledger.setProjectCategory(id, held.from, actorCtx);
      ctx.ledger.updateSidebarGroups({ order: held.groups.order, collapsed: held.groups.collapsed }, actorCtx);
    },
  };

  const sidebarGroups: ConfigActionSpec<any> = {
    actionId: 'project.sidebar_groups.set', domain: 'project', riskLevel: 'L0', delivery: 'direct', scope: 'global',
    rollbackMode: 'snapshot', allowAgentAutoApply: true,
    title: '调整项目分组', summary: '新建分组、重排分组或折叠/展开分组；一键撤销恢复原来的分组表', ulidFallback: '已移除分组',
    inputSchema: {
      type: 'object', required: [], additionalProperties: false,
      properties: {
        create: described('要新建的分组名'),
        order: { type: 'array', items: described('分组名'), description: '分组的新顺序' },
        collapsed: { type: 'array', items: described('分组名'), description: '折叠起来的分组' },
        toggle_collapse: {
          type: 'object',
          properties: { category: described('分组名'), collapsed: { type: 'boolean' } },
          required: ['category', 'collapsed'],
          additionalProperties: false,
          description: '折叠或展开一个分组',
        },
      },
    },
    targetKey: () => 'project:sidebar_groups',
    readCurrent: (ctx) => ctx.ledger.sidebarGroups(),
    readState(_params, ctx) {
      const groups = ctx.ledger.sidebarGroups();
      return { ok: true, version: JSON.stringify(groups), before: groups };
    },
    normalize(raw, callerProjectId, ctx) {
      if (raw.create === undefined && raw.order === undefined && raw.collapsed === undefined && raw.toggle_collapse === undefined) {
        throw new InputError('要说明 create、order、collapsed 或 toggle_collapse 之一');
      }
      const groups = ctx.ledger.sidebarGroups();
      const patch = {
        ...(raw.create === undefined ? {} : { create: textOf(raw.create, '分组名') }),
        ...(raw.order === undefined ? {} : { order: stringListOf(raw.order, '分组顺序') }),
        ...(raw.collapsed === undefined ? {} : { collapsed: stringListOf(raw.collapsed, '折叠的分组') }),
        ...(raw.toggle_collapse === undefined ? {} : { toggle_collapse: raw.toggle_collapse as { category: string; collapsed: boolean } }),
      };
      const beforeText = joined(groups.order, '（没有分组）');
      const afterText = patch.order ? joined(patch.order, '（没有分组）') : `在「${beforeText}」上调整`;
      return {
        params: patch, scope: 'global', projectId: callerProjectId,
        projectName: callerProjectId ? tryProject(ctx, callerProjectId)?.name ?? null : null,
        before: groups,
        diff: [changeItem('项目分组', groups.order, patch.order ?? groups.order, beforeText, afterText)],
        summary: '调整项目分组', beforeText, afterText,
      };
    },
    apply: (params, ctx, actorCtx) => { ctx.ledger.updateSidebarGroups(params, actorCtx); },
    revert(_params, before, ctx, actorCtx) {
      const held = before as { order: string[]; collapsed: string[] };
      ctx.ledger.updateSidebarGroups({ order: held.order, collapsed: held.collapsed }, actorCtx);
    },
  };

  const meta: ConfigActionSpec<any> = {
    actionId: 'project.meta.update', domain: 'project', riskLevel: 'L0', delivery: 'direct', scope: 'project',
    rollbackMode: 'snapshot', allowAgentAutoApply: true, allowLead: false,
    title: '修改项目资料', summary: '改项目名、分类、置顶或侧栏图标；一键撤销恢复改名之前的样子', ulidFallback: '已删除项目',
    inputSchema: {
      type: 'object', required: [], additionalProperties: false,
      properties: {
        project_id: PROJECT_ID_SCHEMA,
        name: described('新的项目名'),
        category: { type: 'string', nullable: true, description: '新的分类；null 表示不归类' },
        pinned: { type: 'boolean', description: '是否置顶' },
        identity: { ...openObject('侧栏图标与配色（kind、value、color），null 表示回到默认图标'), nullable: true },
      },
    },
    targetKey: (params) => `project:meta:${params.project_id}`,
    readCurrent: (ctx, projectId) => {
      const project = projectId ? tryProject(ctx, projectId) : undefined;
      return project ? { name: project.name, category: project.category, pinned: project.pinned === 1, identity: identityOf(ctx, project.id) } : null;
    },
    readState(params, ctx) {
      const project = tryProject(ctx, String(params.project_id ?? ''));
      if (!project) return { ok: false };
      const before = { name: project.name, category: project.category, pinned: project.pinned === 1, identity: identityOf(ctx, project.id) };
      return { ok: true, version: JSON.stringify(before), before };
    },
    normalize(raw, callerProjectId, ctx) {
      const project = targetProject(raw, callerProjectId, ctx);
      if (raw.name === undefined && raw.category === undefined && raw.pinned === undefined && raw.identity === undefined) {
        throw new InputError('要说明 name、category、pinned 或 identity 之一');
      }
      const before = { name: project.name, category: project.category, pinned: project.pinned === 1, identity: identityOf(ctx, project.id) };
      const name = raw.name === undefined ? undefined : textOf(raw.name, '项目名');
      const category = raw.category === undefined ? undefined : projectCategoryOf(raw.category as string | null);
      const pinned = raw.pinned === undefined ? undefined : raw.pinned === true;
      const identity = raw.identity === undefined ? undefined : raw.identity;
      const diff = [
        ...(name === undefined ? [] : [changeItem('项目名', before.name, name, before.name, name)]),
        ...(category === undefined ? [] : [changeItem('项目分类', before.category ?? '（无）', category ?? '（无）', before.category ?? '（无）', category ?? '（无）')]),
        ...(pinned === undefined ? [] : [changeItem('置顶', before.pinned, pinned, onOff(before.pinned), onOff(pinned))]),
        ...(identity === undefined ? [] : [changeItem('侧栏图标', identityText(before.identity), identityText(identity), identityText(before.identity), identityText(identity))]),
      ];
      return {
        params: { project_id: project.id, ...(name === undefined ? {} : { name }), ...(category === undefined ? {} : { category }), ...(pinned === undefined ? {} : { pinned }), ...(identity === undefined ? {} : { identity }) },
        scope: 'project', projectId: project.id, projectName: project.name,
        before, diff,
        summary: `修改项目「${project.name}」的资料`,
        beforeText: diff.map((item) => item.before_text ?? '').join('；'),
        afterText: diff.map((item) => item.after_text ?? '').join('；'),
      };
    },
    apply(params, ctx, actorCtx) {
      const id = params.project_id!;
      if (params.name !== undefined) ctx.ledger.setProjectName(id, params.name, actorCtx);
      if (params.identity !== undefined) ctx.ledger.setProjectIdentity(id, params.identity, actorCtx);
      if (params.category !== undefined) ctx.ledger.setProjectCategory(id, params.category, actorCtx);
      if (params.pinned !== undefined) ctx.ledger.setProjectPinned(id, params.pinned, actorCtx);
    },
    revert(params, before, ctx, actorCtx) {
      const held = before as { name: string; category: string | null; pinned: boolean; identity: unknown };
      const id = params.project_id!;
      ctx.ledger.setProjectName(id, held.name, actorCtx);
      ctx.ledger.setProjectIdentity(id, held.identity, actorCtx);
      ctx.ledger.setProjectCategory(id, held.category, actorCtx);
      ctx.ledger.setProjectPinned(id, held.pinned, actorCtx);
    },
  };

  const filePin: ConfigActionSpec<any> = {
    actionId: 'project.file.pin', domain: 'project', riskLevel: 'L0', delivery: 'direct', scope: 'project',
    rollbackMode: 'none', allowAgentAutoApply: true,
    title: '把项目文件固定为长期保留', summary: '把抽屉里的一份临时文件改成长期保留，清扫不再删它', ulidFallback: '已删除文件',
    inputSchema: {
      type: 'object', required: ['file_id'], additionalProperties: false,
      properties: { project_id: PROJECT_ID_SCHEMA, file_id: described('项目文件编号') },
    },
    targetKey: (params) => `project:file:${params.project_id}:${params.file_id}`,
    readCurrent: (ctx, projectId) => (projectId && tryProject(ctx, projectId) ? ctx.ledger.listProjectFiles(projectId).length : null),
    readState(params, ctx) {
      const file = ctx.ledger.getProjectFile(String(params.project_id ?? ''), String(params.file_id ?? ''));
      if (!file) return { ok: false };
      return { ok: true, version: String(file.retention ?? 'temporary'), before: { name: file.name, retention: file.retention } };
    },
    normalize(raw, callerProjectId, ctx) {
      const project = targetProject(raw, callerProjectId, ctx);
      const file = ctx.ledger.getProjectFile(project.id, String(raw.file_id ?? ''));
      if (!file) throw new InputError('项目文件不存在');
      const kept = file.retention === 'project';
      return {
        params: { project_id: project.id, file_id: file.id }, scope: 'project', projectId: project.id, projectName: project.name,
        before: { name: file.name, retention: file.retention },
        diff: [changeItem('文件保留', file.retention ?? '临时', 'project', kept ? '长期保留' : '临时', '长期保留')],
        summary: `把文件「${file.name}」固定为长期保留`, beforeText: kept ? '长期保留' : '临时', afterText: '长期保留',
      };
    },
    apply(params, ctx) {
      if (!ctx.ledger.pinProjectFile(params.project_id!, params.file_id)) throw new InputError('项目文件不存在');
    },
  };

  const fileDelete: ConfigActionSpec<any> = {
    actionId: 'project.file.delete', domain: 'project', riskLevel: 'L2', delivery: 'approve_diff', scope: 'project',
    rollbackMode: 'none', allowAgentAutoApply: false, allowLead: false,
    title: '删除项目文件', summary: '把一份项目文件连同它的字节从磁盘删掉，不可撤销；Diff 给出文件名、大小与保留态', ulidFallback: '已删除文件',
    inputSchema: {
      type: 'object', required: ['file_id'], additionalProperties: false,
      properties: { project_id: PROJECT_ID_SCHEMA, file_id: described('项目文件编号') },
    },
    targetKey: (params) => `project:file:${params.project_id}:${params.file_id}`,
    readCurrent: (ctx, projectId) => (projectId && tryProject(ctx, projectId) ? ctx.ledger.listProjectFiles(projectId).length : null),
    readState(params, ctx) {
      const file = ctx.ledger.getProjectFile(String(params.project_id ?? ''), String(params.file_id ?? ''));
      if (!file) return { ok: false };
      return { ok: true, version: JSON.stringify([file.name, file.size, file.retention]), before: { name: file.name, size: file.size, retention: file.retention } };
    },
    normalize(raw, callerProjectId, ctx) {
      const project = targetProject(raw, callerProjectId, ctx);
      const file = ctx.ledger.getProjectFile(project.id, String(raw.file_id ?? ''));
      if (!file) throw new InputError('项目文件不存在');
      const bytes = `${file.size} 字节`;
      return {
        params: { project_id: project.id, file_id: file.id }, scope: 'project', projectId: project.id, projectName: project.name,
        before: { name: file.name, size: file.size, retention: file.retention },
        diff: [
          changeItem('文件名', file.name, null, file.name, '已删除'),
          changeItem('文件大小', file.size, null, bytes, '—'),
          changeItem('保留态', file.retention ?? '临时', null, file.retention === 'project' ? '长期保留' : '临时', '—'),
        ],
        summary: `删除项目文件「${file.name}」`, beforeText: `${file.name}（${bytes}）`, afterText: '已删除',
      };
    },
    // Bytes are staged aside first: a refused metadata delete puts them back rather than leaving
    // the row without its file (the console's own two-phase delete, service/http.ts).
    apply(params, ctx) {
      const projectId = params.project_id!;
      const dataDir = ctx.ops?.dataDir;
      const staged = dataDir ? stageRemoveProjectFileBytes(dataDir, projectId, params.file_id) : null;
      try {
        if (!ctx.ledger.deleteProjectFile(projectId, params.file_id)) throw new InputError('项目文件不存在');
      } catch (error) {
        staged?.rollback();
        throw error;
      }
      staged?.commit();
    },
  };

  return [
    ...createLeadActions(), ...createProjectSettingsActions(), ...createProjectAccessActions(),
    create, reorder, renameCategory, sidebarGroups, meta, filePin, fileDelete,
  ];
}
