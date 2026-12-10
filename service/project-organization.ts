// Zero-migration persistence for agent visual identities and sidebar group organization.
// Uses the existing `project` columns (`category`, `pinned`, `sort_order`) and ledger `setting`
// entries (`project_identities_v1`, `project_sidebar_groups_v1`) so SCHEMA_VERSION stays 68.
import {
  MAX_CATEGORY_LENGTH,
  MAX_SIDEBAR_GROUPS,
  PROJECT_IDENTITIES_SETTING_KEY,
  PROJECT_SIDEBAR_GROUPS_SETTING_KEY,
  effectiveProjectIdentity,
  normalizeSidebarGroupsConfig,
  validateAgentIdentity,
  type AgentIdentity,
  type AgentIdentityErrorCode,
  type SidebarGroupsConfig,
} from '../shared/agent-identity.ts';
import { writeChange, type Ctx, type Db } from './db.ts';
import { InputError } from './errors.ts';
import type { ProjectRow } from './messages.ts';

export interface ProjectMove {
  id: string;
  category?: string | null;
  pinned?: boolean;
}

export interface SidebarGroupsPatch {
  create?: string;
  order?: readonly string[];
  collapsed?: readonly string[];
  toggle_collapse?: { category: string; collapsed: boolean };
}

export function projectCategoryOf(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  if (/[\x00-\x1f\x7f]/.test(trimmed)) throw new InputError('项目分类不能含换行或控制字符');
  if ([...trimmed].length > MAX_CATEGORY_LENGTH) {
    throw new InputError(`项目分类不能超过 ${MAX_CATEGORY_LENGTH} 个字符`);
  }
  return trimmed;
}

const IDENTITY_ERROR_TEXT: Record<AgentIdentityErrorCode, string> = {
  invalid_shape: '智能体外观格式不正确',
  invalid_kind: '智能体图标类型只能是 icon、emoji 或 abbr',
  invalid_color: '请选择色板内的有效配色',
  invalid_icon: '请选择受支持的预设图标',
  invalid_emoji: 'Emoji 必须为单个有效表情符号',
  invalid_abbr: '自定义缩写最多 2 个字符，且不能包含控制字符',
};

export function parseAgentIdentity(raw: unknown): AgentIdentity | null {
  const checked = validateAgentIdentity(raw);
  if (!checked.ok) throw new InputError(IDENTITY_ERROR_TEXT[checked.code]);
  return checked.value;
}

// Every project's look in one read, in the order they are listed: the identity a page draws and
// whether the service derived it because nothing was stored (shared/agent-identity.ts). One
// projection for both the project list and the state poll, so a page cannot be told two things.
export function projectIdentityViews(
  projects: readonly { id: string; name: string }[],
  stored: Readonly<Record<string, AgentIdentity>>,
): { id: string; name: string; identity: AgentIdentity; identity_auto: boolean }[] {
  return projects.map(({ id, name }) => {
    const { identity, auto } = effectiveProjectIdentity(id, name, stored[id] ?? null);
    return { id, name, identity, identity_auto: auto };
  });
}

export function createProjectOrganization(
  db: Db,
  write: <T>(fn: () => T) => T,
  writeSetting: (key: string, value: unknown) => void,
) {
  function readIdentities(): Record<string, AgentIdentity> {
    const row = db.get<{ value_json: string }>('SELECT value_json FROM setting WHERE key = ?', PROJECT_IDENTITIES_SETTING_KEY);
    if (!row) return {};
    try {
      const parsed = JSON.parse(row.value_json) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
      const out: Record<string, AgentIdentity> = {};
      for (const [projectId, value] of Object.entries(parsed as Record<string, unknown>)) {
        const checked = validateAgentIdentity(value);
        if (checked.ok && checked.value !== null) out[projectId] = checked.value;
      }
      return out;
    } catch {
      return {};
    }
  }

  function readSidebarGroups(): SidebarGroupsConfig {
    const row = db.get<{ value_json: string }>('SELECT value_json FROM setting WHERE key = ?', PROJECT_SIDEBAR_GROUPS_SETTING_KEY);
    if (!row) return { order: [], collapsed: [] };
    try {
      return normalizeSidebarGroupsConfig(JSON.parse(row.value_json));
    } catch {
      return { order: [], collapsed: [] };
    }
  }

  function ensureSidebarGroupInOrder(category: string | null): void {
    if (category === null) return;
    const current = readSidebarGroups();
    if (current.order.includes(category) || current.order.length >= MAX_SIDEBAR_GROUPS) return;
    writeSetting(PROJECT_SIDEBAR_GROUPS_SETTING_KEY, {
      order: [...current.order, category],
      collapsed: current.collapsed,
    });
  }

  function removeProjectIdentity(projectId: string): void {
    const current = readIdentities();
    if (!Object.hasOwn(current, projectId)) return;
    delete current[projectId];
    writeSetting(PROJECT_IDENTITIES_SETTING_KEY, current);
  }

  function applyCategoryChange(projectId: string, category: string | null, ctx: Ctx): ProjectRow {
    const project = db.get<ProjectRow>('SELECT * FROM project WHERE id = ?', projectId);
    if (!project) throw new InputError(`项目不存在：${projectId}`);
    const to = projectCategoryOf(category);
    const prev = project.category ?? null;
    if (prev !== to) {
      db.run('UPDATE project SET category = ? WHERE id = ?', to, projectId);
      writeChange(db, 'project.category', ctx, {}, { project_id: projectId, from: prev, to });
    }
    ensureSidebarGroupInOrder(to);
    return prev === to ? project : { ...project, category: to };
  }

  function applyPinnedChange(projectId: string, pinned: boolean, ctx: Ctx): ProjectRow {
    const project = db.get<ProjectRow>('SELECT * FROM project WHERE id = ?', projectId);
    if (!project) throw new InputError(`项目不存在：${projectId}`);
    const next = pinned ? 1 : 0;
    if ((project.pinned ?? 0) === next) return project;
    db.run('UPDATE project SET pinned = ? WHERE id = ?', next, projectId);
    writeChange(db, 'project.pin', ctx, {}, { project_id: projectId, pinned });
    return { ...project, pinned: next };
  }

  return {
    projectIdentities: readIdentities,

    projectIdentity(projectId: string): AgentIdentity | null {
      return readIdentities()[projectId] ?? null;
    },

    setProjectIdentity(projectId: string, raw: unknown, ctx: Ctx): AgentIdentity | null {
      return write(() => {
        const project = db.get<ProjectRow>('SELECT * FROM project WHERE id = ?', projectId);
        if (!project) throw new InputError(`项目不存在：${projectId}`);
        const next = parseAgentIdentity(raw);
        const current = readIdentities();
        const prev = current[projectId] ?? null;
        if (JSON.stringify(prev) === JSON.stringify(next)) return prev;
        if (next === null) delete current[projectId];
        else current[projectId] = next;
        writeSetting(PROJECT_IDENTITIES_SETTING_KEY, current);
        writeChange(db, 'project.identity', ctx, {}, { project_id: projectId, from: prev, to: next });
        return next;
      });
    },

    removeProjectIdentity,
    ensureSidebarGroupInOrder,
    sidebarGroups: readSidebarGroups,

    updateSidebarGroups(patch: SidebarGroupsPatch, ctx: Ctx): SidebarGroupsConfig {
      return write(() => {
        const current = readSidebarGroups();
        let order = [...current.order];
        let collapsed = [...current.collapsed];

        if (patch.create !== undefined) {
          const name = projectCategoryOf(patch.create);
          if (name === null) throw new InputError('分组名不能为空');
          if (!order.includes(name)) {
            if (order.length >= MAX_SIDEBAR_GROUPS) throw new InputError(`最多创建 ${MAX_SIDEBAR_GROUPS} 个分组`);
            order.push(name);
          }
        }

        if (patch.order !== undefined) {
          if (patch.order.length > MAX_SIDEBAR_GROUPS) throw new InputError(`分组数量不能超过 ${MAX_SIDEBAR_GROUPS}`);
          const seen = new Set<string>();
          const nextOrder: string[] = [];
          for (const raw of patch.order) {
            const name = projectCategoryOf(raw);
            if (name === null) throw new InputError('分组排序包含空名称');
            if (seen.has(name)) throw new InputError(`分组排序有重复名称：${name}`);
            seen.add(name);
            nextOrder.push(name);
          }
          order = nextOrder;
        }

        if (patch.collapsed !== undefined) {
          const seen = new Set<string>();
          const nextCollapsed: string[] = [];
          for (const raw of patch.collapsed) {
            const name = projectCategoryOf(raw);
            if (name === null || seen.has(name)) continue;
            seen.add(name);
            nextCollapsed.push(name);
          }
          collapsed = nextCollapsed;
        }

        if (patch.toggle_collapse !== undefined) {
          const name = projectCategoryOf(patch.toggle_collapse.category);
          if (name === null) throw new InputError('分组名不能为空');
          const set = new Set(collapsed);
          if (patch.toggle_collapse.collapsed) set.add(name);
          else set.delete(name);
          collapsed = [...set];
        }

        const next: SidebarGroupsConfig = { order, collapsed };
        if (JSON.stringify(current) === JSON.stringify(next)) return current;
        writeSetting(PROJECT_SIDEBAR_GROUPS_SETTING_KEY, next);
        writeChange(db, 'project.sidebar_groups', ctx, {}, { from: current, to: next });
        return next;
      });
    },

    setProjectCategory(projectId: string, category: string | null, ctx: Ctx): ProjectRow {
      return write(() => applyCategoryChange(projectId, category, ctx));
    },

    setProjectPinned(projectId: string, pinned: boolean, ctx: Ctx): ProjectRow {
      return write(() => applyPinnedChange(projectId, pinned, ctx));
    },

    renameProjectCategory(from: string, to: string | null, ctx: Ctx): number {
      return write(() => {
        const source = projectCategoryOf(from);
        if (source === null) throw new InputError('要修改的分类名不能为空');
        const target = projectCategoryOf(to);
        if (source === target) return 0;

        const matched = db.all<{ id: string }>('SELECT id FROM project WHERE category = ?', source);
        const groups = readSidebarGroups();
        const inOrder = groups.order.includes(source);
        const inCollapsed = groups.collapsed.includes(source);
        if (matched.length === 0 && !inOrder && !inCollapsed) return 0;

        if (matched.length > 0) {
          db.run('UPDATE project SET category = ? WHERE category = ?', target, source);
        }

        let nextOrder = groups.order.filter((each) => each !== source);
        if (target !== null) {
          if (inOrder) {
            const idx = groups.order.indexOf(source);
            nextOrder = [...groups.order];
            nextOrder[idx] = target;
            nextOrder = [...new Set(nextOrder)];
          } else if (!nextOrder.includes(target) && nextOrder.length < MAX_SIDEBAR_GROUPS) {
            nextOrder.push(target);
          }
        }
        let nextCollapsed = groups.collapsed.filter((each) => each !== source);
        if (target !== null && inCollapsed && !nextCollapsed.includes(target)) {
          nextCollapsed.push(target);
        }
        const nextGroups: SidebarGroupsConfig = { order: nextOrder, collapsed: nextCollapsed };
        if (JSON.stringify(groups) !== JSON.stringify(nextGroups)) {
          writeSetting(PROJECT_SIDEBAR_GROUPS_SETTING_KEY, nextGroups);
        }

        writeChange(db, 'project.category_rename', ctx, {}, { from: source, to: target, count: matched.length });
        return matched.length;
      });
    },

    reorderProjects(projectIds: readonly string[], ctx: Ctx, move?: ProjectMove): number {
      return write(() => {
        if (move) {
          if (Object.hasOwn(move, 'category') && move.category !== undefined) {
            applyCategoryChange(move.id, move.category, ctx);
          }
          if (typeof move.pinned === 'boolean') {
            applyPinnedChange(move.id, move.pinned, ctx);
          }
        }
        if (projectIds.length === 0) return 0;
        const seen = new Set<string>();
        for (const id of projectIds) {
          if (typeof id !== 'string' || id.trim() === '') throw new InputError('项目排序列表包含无效编号');
          if (seen.has(id)) throw new InputError(`项目排序列表有重复编号：${id}`);
          seen.add(id);
        }
        const current = db.all<{ id: string }>('SELECT id FROM project ORDER BY sort_order ASC, created_at DESC, rowid DESC').map((r) => r.id);
        const existing = new Set(current);
        for (const id of projectIds) {
          if (!existing.has(id)) throw new InputError(`项目不存在：${id}`);
        }
        let cursor = 0;
        const merged = current.map((id) => (seen.has(id) ? projectIds[cursor++]! : id));
        merged.forEach((id, index) => {
          db.run('UPDATE project SET sort_order = ? WHERE id = ?', index * 10, id);
        });
        writeChange(db, 'project.reorder', ctx, {}, { project_ids: [...projectIds] });
        return projectIds.length;
      });
    },
  };
}
