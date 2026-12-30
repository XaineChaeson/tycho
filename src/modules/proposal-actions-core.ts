import type { Project } from '../contracts/api.ts'
import { ensure, required } from '../contracts/errors.ts'
import { normalizeSettings } from '../host/commands.ts'
import {
  checkDefaults,
  checkEnum,
  checkList,
  checkRelPath,
  checkSchedule,
  defaultsPatch,
  metaAct,
  needLead,
  needRule,
  needTarget,
  projectAct,
  putOrRemoveMeta,
  removeProjectIfUnused,
  restoreProject,
  ruleAct,
  scheduleFields,
  strField,
  topicAct,
  type ActionDef,
} from './proposal-helpers.ts'
import { saveRule } from './work.ts'

// Domains 1-4: project.* (13), lead.* (6), topic.* (4), schedule.* (6)
export const WORKSPACE_ACTIONS: Record<string, ActionDef> = {
  // 1. project.* (13)
  'project.create': {
    domain: 'project',
    title: '创建项目',
    fields: {
      name: 'string!', icon: 'string', group: 'string', note: 'string',
      node: 'string', driver: 'string', cwd: 'string',
      mcp: 'boolean', chat: 'boolean', machines: 'string[]', contacts: 'string[]', settings: 'record',
    },
    plan(hub, _p, params) {
      const name = required(params.name, '项目名', 120).trim()
      if (params.machines) for (const id of checkList(params.machines, '机器')) hub.store.needMachine(id)
      if (params.contacts) for (const id of checkList(params.contacts, '协作项目')) hub.store.needProject(id)
      checkDefaults(hub, params)
      const exists = hub.store.listProjects().some((p) => !p.parent && p.name === name)
      return { conflictSlice: { action: 'project.create', name, exists }, before: null, after: { ...params, name } }
    },
    apply: (hub, _p, params) => hub.project(params).id,
    revert: (hub, _p, _params, _b, id) => {
      if (id) removeProjectIfUnused(hub, String(id))
    },
  },
  'project.rename': projectAct('project', '重命名项目', { name: 'string!' }, (_h, p) => p, strField('name', '项目名')),
  'project.archive': projectAct(
    'project',
    '归档项目',
    { project_id: 'string' },
    (h, p, params) => needTarget(h.store, p, params.project_id),
    (_h, p) => ({
      before: { archived: Boolean(p.archived) },
      after: { archived: true },
      patch: { archived: true },
      revert: { archived: p.archived ?? null },
    }),
    true,
  ),
  'project.unarchive': projectAct(
    'project',
    '取消归档项目',
    { project_id: 'string' },
    (h, p, params) => needTarget(h.store, p, params.project_id),
    (_h, p) => ({
      before: { archived: Boolean(p.archived) },
      after: { archived: false },
      patch: { archived: false },
      revert: { archived: p.archived ?? null },
    }),
    true,
  ),
  'project.pin': {
    domain: 'project',
    title: '置顶或取消置顶项目',
    fields: { pinned: 'boolean!', order: 'number' },
    plan(hub, p, params) {
      if (params.order !== undefined) ensure(Number.isFinite(params.order), '排序值无效')
      const wasPinned = Boolean(hub.store.getMeta<boolean>('project-pinned', p.id))
      const before = { pinned: wasPinned, order: p.order ?? null }
      const after = { pinned: params.pinned, order: params.order ?? p.order ?? null }
      return { conflictSlice: { id: p.id, ...before }, before, after, revertState: { pinned: wasPinned, order: p.order ?? null } }
    },
    apply(hub, p, params) {
      if (params.pinned) hub.store.putMeta('project-pinned', p.id, true)
      else hub.store.removeMeta('project-pinned', p.id)
      if (params.order !== undefined) hub.project({ id: p.id, order: params.order })
      else hub.changed()
    },
    revert(hub, p, _params, before) {
      if (before.pinned) hub.store.putMeta('project-pinned', p.id, true)
      else hub.store.removeMeta('project-pinned', p.id)
      restoreProject(hub, p.id, { order: before.order })
    },
  },
  'project.icon': projectAct('project', '修改项目图标', { icon: 'string!' }, (_h, p) => p, strField('icon', '图标')),
  'project.group': projectAct('project', '修改项目分组', { group: 'string!' }, (_h, p) => p, strField('group', '分组')),
  'project.chat.set': projectAct(
    'project',
    '启停项目对话',
    { enabled: 'boolean!' },
    (_h, p) => p,
    (_h, p, params) => ({
      before: { chat: p.chat !== false },
      after: { chat: params.enabled },
      patch: { chat: params.enabled },
      revert: { chat: p.chat ?? null },
    }),
  ),
  'project.machines.set': projectAct(
    'project',
    '设置项目允许的机器范围',
    { machines: 'string[]!' },
    (_h, p) => p,
    (hub, p, params) => {
      const machines = checkList(params.machines, '机器')
      for (const id of machines) hub.store.needMachine(id)
      return { before: { machines: p.machines ?? [] }, after: { machines }, patch: { machines }, revert: { machines: p.machines ?? null } }
    },
  ),
  'project.contacts.set': projectAct(
    'project',
    '设置项目跨项目联系白名单',
    { contacts: 'string[]!' },
    (_h, p) => p,
    (hub, p, params) => {
      const contacts = checkList(params.contacts, '协作项目')
      for (const id of contacts) {
        ensure(id !== p.id, '不能将项目自身加入联系白名单', 400, 'INVALID_CONTACT')
        ensure(!hub.store.needProject(id).archived, '联系目标项目已归档', 409, 'PROJECT_ARCHIVED')
      }
      return { before: { contacts: p.contacts ?? [] }, after: { contacts }, patch: { contacts }, revert: { contacts: p.contacts ?? null } }
    },
  ),
  'project.folders.set': metaAct(
    'project',
    '设置项目工作目录范围',
    { folders: 'string[]!' },
    'project-config',
    (p) => ({ key: `${p.id}:folders`, scope: p.id }),
    (_h, _p, params) => checkList(params.folders, '目录'),
  ),
  'project.sources.set': metaAct(
    'project',
    '设置项目资料来源',
    { sources: 'string[]!' },
    'project-config',
    (p) => ({ key: `${p.id}:sources`, scope: p.id }),
    (_h, _p, params) => checkList(params.sources, '来源'),
  ),
  'project.defaults.set': projectAct(
    'project',
    '设置项目默认执行位置与参数',
    { node: 'string', driver: 'string', cwd: 'string', settings: 'record' },
    (_h, p) => p,
    defaultsPatch,
  ),

  // 2. lead.* (6)
  'lead.create': {
    domain: 'lead',
    title: '新建子项目',
    fields: { name: 'string!', note: 'string', charter: 'string', wiki_prefixes: 'string[]' },
    plan(hub, p, params) {
      ensure(!p.parent, '子项目不能再创建子项目')
      const name = required(params.name, '子项目名', 120).trim()
      const prefixes =
        params.wiki_prefixes !== undefined
          ? checkList(params.wiki_prefixes, '前缀').map((s) => checkRelPath(s, '前缀'))
          : undefined
      const dup = hub.store.listProjects().some((x) => x.parent === p.id && x.name === name)
      return {
        conflictSlice: { parent: p.id, name, dup },
        before: null,
        after: {
          name,
          charter: params.charter ?? params.note ?? null,
          state: 'active',
          ...(prefixes !== undefined ? { wiki_prefixes: prefixes } : {}),
        },
      }
    },
    apply(hub, p, params, plan) {
      const c = hub.project({ name: params.name.trim(), note: params.charter ?? params.note, parent: p.id })
      const meta: Record<string, unknown> = { state: 'active', charter: params.charter ?? params.note }
      if ((plan.after as any).wiki_prefixes !== undefined) meta.wiki_prefixes = (plan.after as any).wiki_prefixes
      hub.store.putMeta('lead-meta', c.id, meta, p.id)
      return c.id
    },
    revert(hub, _p, _params, _b, id) {
      if (id) {
        hub.store.removeMeta('lead-meta', String(id))
        removeProjectIfUnused(hub, String(id))
      }
    },
  },
  'lead.rename': projectAct(
    'lead',
    '重命名子项目',
    { id: 'string!', name: 'string!' },
    (h, p, params) => needLead(h.store, p, params.id),
    strField('name', '子项目名'),
  ),
  'lead.charter.set': {
    domain: 'lead',
    title: '更新子项目章程',
    fields: { id: 'string!', charter: 'string!' },
    plan(hub, p, params) {
      const lead = needLead(hub.store, p, params.id)
      const charter = required(params.charter, '章程', 50_000)
      const meta = hub.store.getMeta<Record<string, any>>('lead-meta', lead.id)
      const before = { charter: meta?.charter ?? lead.note ?? null }
      return { conflictSlice: { id: lead.id, ...before }, before, after: { charter }, revertState: { meta: meta ?? null, note: lead.note ?? null } }
    },
    apply(hub, p, params) {
      const lead = needLead(hub.store, p, params.id)
      const cur = hub.store.getMeta<Record<string, any>>('lead-meta', lead.id) ?? { state: 'active' }
      hub.store.putMeta('lead-meta', lead.id, { ...cur, charter: params.charter }, p.id)
      hub.project({ id: lead.id, note: params.charter })
    },
    revert(hub, p, params, before) {
      putOrRemoveMeta(hub, 'lead-meta', params.id, before.meta, p.id)
      restoreProject(hub, params.id, { note: before.note })
    },
  },
  'lead.state.set': {
    domain: 'lead',
    title: '切换子项目状态',
    fields: { id: 'string!', state: 'string!' },
    plan(hub, p, params) {
      const lead = needLead(hub.store, p, params.id)
      const state = checkEnum(params.state, ['active', 'dormant', 'retired'], '子项目状态', 'INVALID_LEAD_STATE')
      const meta = hub.store.getMeta<Record<string, any>>('lead-meta', lead.id)
      const before = {
        state: meta?.state ?? (lead.archived ? 'retired' : lead.chat === false ? 'dormant' : 'active'),
        archived: Boolean(lead.archived),
        chat: lead.chat !== false,
      }
      const after = { state, archived: state === 'retired', chat: state === 'active' }
      const revertState = { meta: meta ?? null, archived: lead.archived ?? null, chat: lead.chat ?? null }
      return { conflictSlice: { id: lead.id, ...before }, before, after, revertState }
    },
    apply(hub, p, params) {
      const lead = needLead(hub.store, p, params.id)
      const cur = hub.store.getMeta<Record<string, any>>('lead-meta', lead.id) ?? {}
      hub.store.putMeta('lead-meta', lead.id, { ...cur, state: params.state }, p.id)
      hub.project({ id: lead.id, archived: params.state === 'retired', chat: params.state === 'active' })
    },
    revert(hub, p, params, before) {
      putOrRemoveMeta(hub, 'lead-meta', params.id, before.meta, p.id)
      restoreProject(hub, params.id, { archived: before.archived, chat: before.chat })
    },
  },
  'lead.wiki_prefixes.set': metaAct(
    'lead',
    '设置子项目知识库写入前缀',
    { id: 'string!', prefixes: 'string[]!' },
    'lead-meta',
    (p, params) => ({ key: params.id, scope: p.id }),
    (hub, p, params, cur) => {
      needLead(hub.store, p, params.id)
      return { ...(cur ?? { state: 'active' }), wiki_prefixes: checkList(params.prefixes, '前缀').map((s) => checkRelPath(s, '前缀')) }
    },
  ),
  'lead.defaults.set': projectAct(
    'lead',
    '设置子项目默认执行位置与参数',
    { id: 'string!', node: 'string', driver: 'string', cwd: 'string', settings: 'record' },
    (h, p, params) => needLead(h.store, p, params.id),
    defaultsPatch,
  ),

  // 3. topic.* (4)
  'topic.rename': topicAct('重命名话题', { id: 'string!', name: 'string!' }, (_h, _p, t, params) => {
    const name = required(params.name, '话题名称', 300).trim()
    return { slice: { name: t.name }, before: { name: t.name }, after: { name }, patch: { name }, revert: { name: t.name } }
  }),
  'topic.archive': topicAct('归档或恢复话题', { id: 'string!', archived: 'boolean' }, (_h, _p, t, params) => {
    const archived = params.archived ?? true
    return {
      slice: { archived: Boolean(t.archived) },
      before: { archived: Boolean(t.archived) },
      after: { archived },
      patch: { archived },
      revert: { archived: t.archived ?? null },
    }
  }),
  'topic.settings.set': topicAct('修改话题运行参数', { id: 'string!', settings: 'record!' }, (_h, _p, t, params) => {
    const settings = normalizeSettings(params.settings)
    return {
      slice: { settings: t.settings, rev: t.revision ?? 0 },
      before: { settings: t.settings },
      after: { settings },
      patch: { settings },
      revert: { settings: t.settings },
    }
  }),
  'topic.rebind': topicAct('重新绑定话题执行位置', { id: 'string!', node: 'string', driver: 'string', cwd: 'string' }, (hub, p, t, params) => {
    ensure(params.node !== undefined || params.driver !== undefined || params.cwd !== undefined, '请指定新的执行位置')
    const [node, driver, cwd] = [params.node ?? t.node, params.driver ?? t.driver, params.cwd ?? t.cwd]
    const m = hub.store.needMachine(required(node, '机器'))
    hub.allowed(p, m.id)
    ensure(m.folders.includes(cwd), '请选择已登记的目录')
    ensure(m.drivers.some((d) => d.id === driver), '机器没有该工具')
    const before = { node: t.node, driver: t.driver, cwd: t.cwd }
    return {
      slice: { ...before, rev: t.revision ?? 0 },
      before,
      after: { node, driver, cwd },
      patch: { node: params.node, driver: params.driver, cwd: params.cwd },
      revert: before,
    }
  }),

  // 4. schedule.* (6)
  'schedule.create': {
    domain: 'schedule',
    title: '新增定时任务',
    fields: { ...scheduleFields, title: 'string!', text: 'string!', mode: 'string!' },
    plan(hub, p, params, actor) {
      const { mode, tz, cron, work, topic } = checkSchedule(hub, p, params, actor)
      const conflictSlice = {
        project: p.id,
        archived: Boolean(p.archived),
        node: p.node ?? null,
        driver: p.driver ?? null,
        cwd: p.cwd ?? null,
        work: work ? { id: work.id, state: work.state, topic: work.topic ?? null } : null,
        topic: topic ? { id: topic.id, node: topic.node, driver: topic.driver, cwd: topic.cwd, rev: topic.revision ?? 0 } : null,
      }
      const after = {
        title: required(params.title, '定时名称', 140),
        text: required(params.text, '定时内容', 50_000),
        mode,
        work: work?.id ?? null,
        cron: cron ?? null,
        tz,
        next: params.next ?? null,
        missed: params.missed ?? 'once',
        enabled: params.enabled !== false,
      }
      return { conflictSlice, before: null, after }
    },
    apply: (hub, p, params) => saveRule(hub, { ...params, project: p.id }).id,
    revert: (hub, _p, _params, _b, id) => {
      if (id) {
        hub.store.removeRule(String(id))
        hub.changed()
      }
    },
  },
  'schedule.update': {
    domain: 'schedule',
    title: '更新定时任务',
    fields: { ...scheduleFields, id: 'string!' },
    plan(hub, p, params, actor) {
      const old = needRule(hub.store, p, params.id)
      ensure(Object.keys(params).length > 1, '缺少更新字段')
      const { mode, tz, cron, work, topic } = checkSchedule(hub, p, params, actor, old)
      const after = {
        ...old,
        ...params,
        mode,
        tz,
        cron,
        work: work?.id,
        missed: params.missed ?? old.missed,
        enabled: params.enabled ?? old.enabled,
      }
      const topicSlice = topic
        ? { id: topic.id, node: topic.node, driver: topic.driver, cwd: topic.cwd, rev: topic.revision ?? 0 }
        : null
      return { conflictSlice: { rule: old, topic: topicSlice }, before: old, after }
    },
    apply: (hub, p, params) => {
      saveRule(hub, { ...needRule(hub.store, p, params.id), ...params, project: p.id })
    },
    revert: (hub, _p, _params, before) => {
      hub.store.putRule(before)
      hub.changed()
    },
  },
  'schedule.enable': ruleAct('启用定时任务', { id: 'string!' }, (hub, _p, r) => {
    ensure(r.next && !r.error, '请先调整时间和执行位置')
    return {
      before: { enabled: r.enabled },
      after: { enabled: true },
      apply: () => {
        hub.store.putRule({ ...r, enabled: true })
        hub.changed()
      },
    }
  }),
  'schedule.disable': ruleAct('停用定时任务', { id: 'string!' }, (hub, _p, r) => ({
    before: { enabled: r.enabled },
    after: { enabled: false },
    apply: () => {
      hub.store.putRule({ ...r, enabled: false })
      hub.changed()
    },
  })),
  'schedule.delete': ruleAct('删除定时任务', { id: 'string!' }, (hub, _p, r) => ({
    before: r,
    after: null,
    apply: () => {
      hub.store.removeRule(r.id)
      hub.changed()
    },
  })),
  'schedule.missed.set': ruleAct('设置定时错过策略', { id: 'string!', missed: 'string!' }, (hub, _p, r, params) => {
    const missed = checkEnum(params.missed, ['skip', 'once'], '错过策略', 'INVALID_MISSED_POLICY')
    return {
      before: { missed: r.missed },
      after: { missed },
      apply: () => {
        hub.store.putRule({ ...r, missed })
        hub.changed()
      },
    }
  }),
}

export const COMPAT_ACTIONS: Record<string, ActionDef> = {
  'project.meta.update': projectAct(
    'project',
    '修改项目资料',
    { name: 'string', icon: 'string', group: 'string', note: 'string' },
    (_h, p) => p,
    (_h, p, params) => {
      const before: Record<string, unknown> = {}
      const after: Record<string, unknown> = {}
      const revert: Record<string, unknown> = {}
      const patch: Partial<Project> = {}
      for (const k of Object.keys(params) as Array<'name' | 'icon' | 'group' | 'note'>) {
        before[k] = p[k] ?? null
        revert[k] = p[k] ?? null
        after[k] = patch[k] = required(params[k], k, k === 'note' ? 50_000 : 2048).trim()
      }
      return { before, after, patch, revert }
    },
  ),
  'project.pause.set': projectAct(
    'project',
    '暂停或恢复项目对话和定时',
    { paused: 'boolean!' },
    (_h, p) => p,
    (_h, p, params) => ({
      before: { chat: p.chat !== false },
      after: { chat: !params.paused },
      patch: { chat: !params.paused },
      revert: { chat: p.chat ?? null },
    }),
  ),
  'trigger.set_enabled': ruleAct('启停定时', { id: 'string!', enabled: 'boolean!' }, (hub, _p, r, params) => {
    ensure(!params.enabled || (r.next && !r.error), '请先调整时间和执行位置')
    return {
      before: { enabled: r.enabled },
      after: { enabled: params.enabled },
      apply: () => {
        hub.store.putRule({ ...r, enabled: params.enabled })
        hub.changed()
      },
    }
  }),
}
