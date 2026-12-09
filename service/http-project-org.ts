// HTTP handlers and payload parsing for project organization endpoints (sidebar groups,
// reorder with optional atomic move, category rename/dissolve, and agent visual identity).
import type { IncomingMessage, ServerResponse } from 'node:http';
import { InputError } from './errors.ts';
import { sendJson } from './http-response.ts';
import type { ProjectRow } from './messages.ts';
import type { ProjectMove, SidebarGroupsPatch } from './project-organization.ts';

export function parseProjectMove(raw: unknown): ProjectMove | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new InputError('move 参数格式不正确');
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.id !== 'string' || obj.id.trim() === '') {
    throw new InputError('move.id 要是项目编号');
  }
  if (obj.category !== undefined && obj.category !== null && typeof obj.category !== 'string') {
    throw new InputError('move.category 要是文字或 null');
  }
  if (obj.pinned !== undefined && typeof obj.pinned !== 'boolean') {
    throw new InputError('move.pinned 要是开或关');
  }
  return {
    id: obj.id,
    ...(Object.hasOwn(obj, 'category') ? { category: obj.category as string | null } : {}),
    ...(typeof obj.pinned === 'boolean' ? { pinned: obj.pinned } : {}),
  };
}

export function parseSidebarGroupsPatch(body: Record<string, unknown>): SidebarGroupsPatch {
  const patch: SidebarGroupsPatch = {};
  if (body.create !== undefined) {
    if (typeof body.create !== 'string') throw new InputError('分组名要是文字');
    patch.create = body.create;
  }
  if (body.order !== undefined) {
    if (!Array.isArray(body.order) || body.order.some((each) => typeof each !== 'string')) {
      throw new InputError('order 要是分组名数组');
    }
    patch.order = body.order as string[];
  }
  if (body.collapsed !== undefined) {
    if (!Array.isArray(body.collapsed) || body.collapsed.some((each) => typeof each !== 'string')) {
      throw new InputError('collapsed 要是分组名数组');
    }
    patch.collapsed = body.collapsed as string[];
  }
  if (body.toggle_collapse !== undefined) {
    const raw = body.toggle_collapse;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new InputError('toggle_collapse 格式不正确');
    }
    const toggle = raw as Record<string, unknown>;
    if (typeof toggle.category !== 'string' || typeof toggle.collapsed !== 'boolean') {
      throw new InputError('toggle_collapse 需要 category 和布尔值 collapsed');
    }
    patch.toggle_collapse = { category: toggle.category, collapsed: toggle.collapsed };
  }
  if (
    patch.create === undefined
    && patch.order === undefined
    && patch.collapsed === undefined
    && patch.toggle_collapse === undefined
  ) {
    throw new InputError('至少提供 create、order、collapsed 或 toggle_collapse 中的一项');
  }
  return patch;
}

export interface ProjectOrgHttpDeps {
  actor: string;
  readJson: (request: IncomingMessage) => Promise<Record<string, unknown>>;
  requireSteady: (action: string) => void;
  shownProject: (row: ProjectRow) => Record<string, unknown>;
  ledger: {
    listProjects: () => ProjectRow[];
    sidebarGroups: () => { order: string[]; collapsed: string[] };
    renameProjectCategory: (from: string, to: string | null, ctx: { actor: string }) => number;
    reorderProjects: (projectIds: readonly string[], ctx: { actor: string }, move?: ProjectMove) => number;
    updateSidebarGroups: (patch: SidebarGroupsPatch, ctx: { actor: string }) => { order: string[]; collapsed: string[] };
  };
}

export function createProjectOrgHandlers(deps: ProjectOrgHttpDeps) {
  const { actor, readJson, requireSteady, shownProject, ledger } = deps;

  return {
    async renameProjectCategory(request: IncomingMessage, response: ServerResponse): Promise<void> {
      const body = await readJson(request);
      if (typeof body.from !== 'string' || body.from.trim() === '') throw new InputError('要说明原分类名：from');
      if (body.to !== undefined && body.to !== null && typeof body.to !== 'string') throw new InputError('目标分类名要是文字或 null');
      requireSteady('修改项目分类');
      const updated = ledger.renameProjectCategory(body.from, (body.to ?? null) as string | null, { actor });
      sendJson(response, 200, {
        updated,
        projects: ledger.listProjects().map((project) => shownProject(project)),
        sidebar_groups: ledger.sidebarGroups(),
      });
    },

    async reorderProjects(request: IncomingMessage, response: ServerResponse): Promise<void> {
      const body = await readJson(request);
      if (!Array.isArray(body.project_ids) || body.project_ids.some((each: unknown) => typeof each !== 'string')) {
        throw new InputError('project_ids 要是项目编号数组');
      }
      const move = parseProjectMove(body.move);
      requireSteady('调整项目顺序');
      const updated = ledger.reorderProjects(body.project_ids as string[], { actor }, move);
      sendJson(response, 200, {
        updated,
        projects: ledger.listProjects().map((project) => shownProject(project)),
        sidebar_groups: ledger.sidebarGroups(),
      });
    },

    async updateSidebarGroups(request: IncomingMessage, response: ServerResponse): Promise<void> {
      const body = await readJson(request);
      const patch = parseSidebarGroupsPatch(body);
      requireSteady('更新侧栏分组');
      const sidebarGroups = ledger.updateSidebarGroups(patch, { actor });
      sendJson(response, 200, {
        sidebar_groups: sidebarGroups,
        projects: ledger.listProjects().map((project) => shownProject(project)),
      });
    },
  };
}
