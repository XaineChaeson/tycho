import { rmSync } from 'node:fs'
import { Fault, ensure, required, uid } from '../contracts/errors.ts'
import { sanitizeGatewayUrl } from './identity/gateway.ts'
import type { Binding } from './im/core.ts'
import { COMPAT_ACTIONS, WORKSPACE_ACTIONS } from './proposal-actions-core.ts'
import {
  checkBranch, checkClock, checkCron, checkEnum, checkList, checkRelPath, checkTz, checkUrl,
  metaAct, needTopic, needVault, putGrant, putOrRemoveMeta, skillGrantKey, vaultAct,
  type ActionDef, type ImSource,
} from './proposal-helpers.ts'
import type { Grant as SkillGrant, Source as SkillSource } from './skills/index.ts'
import { allowedCloneRoots, initialize as initWikiVault, location as wikiLocation, type Vault } from './wiki/git.ts'

// Domains 5-10: wiki.* (5), skills.* (4), identity.* (4), im.* / inbound.* (7), machine.* (3), settings.* (3)
const PLATFORM_ACTIONS: Record<string, ActionDef> = {
  // 5. wiki.* (5)
  'wiki.vault.register': {
    domain: 'wiki', title: '登记知识库',
    fields: { name: 'string!', branch: 'string', remote: 'string', write_prefixes: 'string[]' },
    plan(hub, p, params) {
      const name = required(params.name, '知识库名称', 120).trim()
      const branch = params.branch ? checkBranch(params.branch) : 'main'
      const remote = params.remote ? checkUrl(params.remote, 'Git 远端', true) : undefined
      const writePrefixes = params.write_prefixes
        ? checkList(params.write_prefixes, '写入前缀').map((s) => checkRelPath(s, '写入前缀'))
        : undefined
      const exists = hub.store.listVaults<Vault>().some((v) => v.name === name)
      return {
        conflictSlice: { action: 'wiki.vault.register', project: p.id, name, exists },
        before: null,
        after: { name, branch, remote: remote ?? null, projects: [p.id], writePrefixes: writePrefixes ?? [] },
      }
    },
    async prepareApply(hub, _p, _params, plan) {
      const a = plan.after as any, id = uid(), dir = wikiLocation(hub, id)
      const branch = await initWikiVault(dir, a.remote ?? undefined, a.branch, allowedCloneRoots(hub.store))
      return { id, branch, dir }
    },
    cleanupPrepared(_hub, prepared) {
      if (prepared?.dir) try { rmSync(prepared.dir, { recursive: true, force: true }) } catch { /* ignore */ }
    },
    apply(hub, p, params, plan, prepared) {
      const a = plan.after as any, id = prepared?.id ?? uid(), branch = prepared?.branch ?? a.branch
      hub.store.putVault<Vault>({
        id, name: a.name, branch, remote: a.remote ?? undefined, projects: [p.id],
        writePrefixes: params.write_prefixes ? a.writePrefixes : undefined,
      })
      hub.changed(); return id
    },
    revert(hub, _p, _params, _b, id) {
      if (!id) return
      hub.store.stmt('DELETE FROM wiki_vaults WHERE id = ?').run(String(id))
      try { rmSync(wikiLocation(hub, String(id)), { recursive: true, force: true }) } catch { /* ignore */ }
      hub.changed()
    },
  },
  'wiki.vault.detach': vaultAct('解除知识库关联', { vault_id: 'string!' }, (_h, p, v) => {
    const projects = v.projects.filter((id) => id !== p.id)
    return { slice: v.projects, before: { projects: v.projects }, after: { projects }, next: { ...v, projects } }
  }),
  'wiki.grant.set': vaultAct('设置知识库授权项目', { vault_id: 'string!', projects: 'string[]!' }, (hub, _p, v, params) => {
    const projects = checkList(params.projects, '项目')
    ensure(projects.length > 0, '请至少选择一个项目')
    for (const id of projects) hub.store.needProject(id)
    return { slice: v.projects, before: { projects: v.projects }, after: { projects }, next: { ...v, projects } }
  }),
  'wiki.prefixes.set': vaultAct('设置知识库写入前缀', { vault_id: 'string!', prefixes: 'string[]!' }, (_h, _p, v, params) => {
    const writePrefixes = checkList(params.prefixes, '前缀').map((s) => checkRelPath(s, '前缀'))
    return { slice: v.writePrefixes ?? [], before: { writePrefixes: v.writePrefixes ?? [] }, after: { writePrefixes }, next: { ...v, writePrefixes } }
  }),
  'wiki.pinned.set': metaAct(
    'wiki', '设置常驻知识库页面', { vault_id: 'string!', pages: 'string[]!' },
    'wiki-pinned', (p, params) => ({ key: `${p.id}:${params.vault_id}`, scope: p.id }),
    (hub, p, params) => {
      needVault(hub.store, p, params.vault_id)
      return checkList(params.pages, '页面').map((page) => {
        const c = checkRelPath(page, '页面路径')
        ensure(c.endsWith('.md'), '页面路径必须以 .md 结尾')
        return c
      })
    },
  ),

  // 6. skills.* (4)
  'skills.source.add': {
    domain: 'skills', title: '新增技能来源',
    fields: { name: 'string!', remote: 'string!', branch: 'string', subpath: 'string' },
    plan(hub, _p, params) {
      const name = required(params.name, '名称', 120).trim()
      const remote = checkUrl(params.remote, '技能仓库地址', true)
      const branch = params.branch ? checkBranch(params.branch) : 'main'
      const subpath = params.subpath ? checkRelPath(params.subpath, '子目录') : ''
      const dup = hub.store.listSkillSources<SkillSource>().some((s) => s.remote === remote && s.branch === branch && s.subpath === subpath)
      return { conflictSlice: { remote, branch, subpath, dup }, before: null, after: { name, remote, branch, subpath } }
    },
    apply(hub, _p, _params, plan) {
      const id = uid()
      hub.store.putSkillSource<SkillSource>({ id, ...(plan.after as any), commit: '', updated: Date.now(), skills: [] })
      hub.changed(); return id
    },
    revert: (hub, _p, _params, _b, id) => { if (id) { hub.store.removeSkillSource(String(id)); hub.changed() } },
  },
  'skills.source.remove': {
    domain: 'skills', title: '移除技能来源', fields: { id: 'string!' },
    plan(hub, _p, params) {
      const source = hub.store.needSkillSource<SkillSource>(required(params.id, '技能源编号'))
      const grants = hub.store.listSkillGrants<SkillGrant>(source.id)
      return { conflictSlice: { source, grants }, before: { source, grants }, after: null }
    },
    apply(hub, _p, params) {
      for (const g of hub.store.listSkillGrants<SkillGrant>(params.id)) hub.store.removeSkillGrant(skillGrantKey(g.source, g.slug))
      hub.store.removeSkillSource(params.id); hub.changed()
    },
    revert(hub, _p, _params, before) {
      hub.store.putSkillSource(before.source)
      for (const g of before.grants as SkillGrant[]) hub.store.putSkillGrant(skillGrantKey(g.source, g.slug), g)
      hub.changed()
    },
  },
  'skills.grant.set': {
    domain: 'skills', title: '授予机器技能权限',
    fields: { source: 'string!', slug: 'string!', machines: 'string[]!', revision: 'string' },
    plan(hub, _p, params) {
      const src = hub.store.needSkillSource<SkillSource>(required(params.source, '技能源'))
      const slug = checkRelPath(params.slug, '技能标识')
      const machines = checkList(params.machines, '机器')
      for (const id of machines) hub.store.needMachine(id)
      const current = hub.store.listSkillGrants<SkillGrant>(src.id).find((g) => g.slug === slug) ?? null
      const revision = params.revision ? required(params.revision, '版本', 128) : src.skills.find((s) => s.slug === slug)?.revision ?? 'latest'
      return { conflictSlice: { key: skillGrantKey(src.id, slug), current }, before: current, after: { source: src.id, slug, revision, machines } }
    },
    apply: (hub, _p, _params, plan) =>
      putGrant(hub, (plan.after as SkillGrant).source, (plan.after as SkillGrant).slug, plan.after as SkillGrant),
    revert: (hub, _p, params, before) => putGrant(hub, params.source, params.slug, before),
  },
  'skills.grant.revoke': {
    domain: 'skills', title: '撤销机器技能权限', fields: { source: 'string!', slug: 'string!', machines: 'string[]' },
    plan(hub, _p, params) {
      const cur = hub.store.listSkillGrants<SkillGrant>(required(params.source, '技能源')).find((g) => g.slug === params.slug)
      ensure(cur, '技能授权不存在', 404, 'NOT_FOUND')
      const drop = params.machines ? new Set(checkList(params.machines, '机器')) : null
      const remaining = drop ? cur.machines.filter((m) => !drop.has(m)) : []
      return { conflictSlice: { key: skillGrantKey(cur.source, cur.slug), cur }, before: cur, after: remaining.length ? { ...cur, machines: remaining } : null }
    },
    apply: (hub, _p, params, plan) => putGrant(hub, params.source, params.slug, plan.after as SkillGrant | null),
    revert: (hub, _p, params, before) => putGrant(hub, params.source, params.slug, before),
  },

  // 7. identity.* (4)
  'identity.preferred.set': metaAct(
    'identity', '设置默认首选账号', { key: 'string', adapter: 'string', identity: 'string', clear: 'boolean' },
    'accounts', () => ({ key: 'default' }),
    (hub, _p, params) => {
      if (params.clear) return null
      const key = params.key
        ? required(params.key, '账号键', 256)
        : JSON.stringify([required(params.adapter, '适配器', 64), required(params.identity, '账号标识', 256)])
      ensure(hub.store.getAccountRegistration(key), '指定账号尚未登记', 404, 'NOT_FOUND')
      return key
    },
  ),
  'identity.gateway.configure': metaAct(
    'identity', '配置模型网关端点',
    { adapter: 'string!', origin: 'string!', id: 'string', api: 'string', model: 'string', key_env: 'string' },
    'identity-gateway', (_p, params) => ({ key: `${params.adapter}:${params.id ?? checkUrl(params.origin, '网关地址')}` }),
    (_h, _p, params) => {
      checkUrl(params.origin, '网关地址', false)
      let origin: string
      try { origin = sanitizeGatewayUrl(params.origin) }
      catch (err) { throw new Fault(err instanceof Error ? err.message : '网关地址无效', 400, 'INVALID_URL') }
      if (params.key_env !== undefined) {
        ensure(/^[A-Z_][A-Z0-9_]{1,63}$/.test(params.key_env), '环境变量名必须为大写标识符', 400, 'INVALID_ENV_NAME')
      }
      return {
        adapter: required(params.adapter, '适配器', 64).trim(),
        id: params.id ? required(params.id, '网关编号', 128) : origin,
        origin,
        api: params.api ? required(params.api, '网关协议', 64) : undefined,
        model: params.model ? required(params.model, '模型', 160) : undefined,
        key_env: params.key_env,
      }
    },
  ),
  'identity.login.refuse': metaAct(
    'identity', '拒绝机器账号自动登录', { node: 'string!', adapter: 'string!', reason: 'string' },
    'identity-login-policy', (_p, params) => ({ key: `${params.node}:${params.adapter}` }),
    (hub, _p, params) => {
      hub.store.needMachine(required(params.node, '机器'))
      return { allowed: false, reason: params.reason ? required(params.reason, '原因', 500) : undefined }
    },
  ),
  'identity.login.allow': metaAct(
    'identity', '允许机器账号登录', { node: 'string!', adapter: 'string!' },
    'identity-login-policy', (_p, params) => ({ key: `${params.node}:${params.adapter}` }),
    (hub, _p, params) => { hub.store.needMachine(required(params.node, '机器')); return { allowed: true } },
  ),

  // 8. im.* / inbound.* (7)
  'im.binding.set': {
    domain: 'im', title: '设置 IM 话题绑定',
    fields: { topic: 'string!', bot: 'string!', actor: 'string!', chat: 'string', group: 'boolean', channel: 'string' },
    plan(hub, p, params) {
      const topic = needTopic(hub.store, p, params.topic); ensure(!topic.archived, '话题已归档', 409)
      const group = params.group === true, actor = required(params.actor, '成员编号', 256), bot = required(params.bot, '机器人编号', 256)
      const chat = group ? required(params.chat, '群编号', 256) : params.chat ? required(params.chat, '会话编号', 256) : actor
      const channel = params.channel ? checkEnum(params.channel, ['wecom', 'weixin'], 'IM 渠道') : undefined
      const prior = hub.store.listImBindings<Binding>(topic.id).find((b) => b.bot === bot && b.chat === chat && b.actor === actor && b.group === group) ?? null
      return {
        conflictSlice: { topic: topic.id, bot, chat, actor, group, prior },
        before: prior,
        after: { topic: topic.id, project: p.id, bot, chat, actor, group, channel },
      }
    },
    apply(hub, _p, _params, plan) {
      const id = (plan.before as Binding | null)?.id ?? uid()
      hub.store.putImBinding<Binding>({ id, ...(plan.after as Omit<Binding, 'id'>) }); hub.changed(); return id
    },
    revert(hub, _p, _params, before, id) {
      if (before) hub.store.putImBinding(before); else if (id) hub.store.removeImBinding(String(id))
      hub.changed()
    },
  },
  'im.binding.remove': {
    domain: 'im', title: '移除 IM 话题绑定', fields: { id: 'string!' },
    plan(hub, p, params) {
      const b = hub.store.needImBinding<Binding>(required(params.id, '绑定编号'))
      ensure(b.project === p.id, '绑定不属于当前项目', 403)
      return { conflictSlice: { b }, before: b, after: null }
    },
    apply: (hub, _p, params) => { hub.store.removeImBinding(params.id); hub.changed() },
    revert: (hub, _p, _params, before) => { hub.store.putImBinding(before); hub.changed() },
  },
  'inbound.create': {
    domain: 'im', title: '创建入站触发源（不含密钥）',
    fields: { topic: 'string!', name: 'string!', kind: 'string!', mode: 'string', binding: 'string', repo: 'string', instruction: 'string', reply: 'boolean' },
    plan(hub, p, params) {
      const topic = needTopic(hub.store, p, params.topic); ensure(!topic.archived, '话题已归档', 409)
      const kind = checkEnum(params.kind, ['tycho-v1', 'standard-webhooks', 'github'], '入站类型')
      const mode = params.mode ? checkEnum(params.mode, ['session', 'notify'], '处理方式') : params.binding ? 'notify' : 'session'
      const name = required(params.name, '来源名称', 120).trim()
      const repo = kind === 'github' ? required(params.repo, 'GitHub 仓库', 512).toLowerCase() : undefined
      if (repo) ensure(/^[\w.-]+\/[\w.-]+$/.test(repo), '请填写组织名/仓库名')
      const instruction = mode === 'session' ? required(params.instruction, '处理要求', 4000) : undefined
      if (params.binding) ensure(hub.store.needImBinding<Binding>(params.binding).project === p.id, '绑定不属于当前项目', 403)
      const dup = hub.store.listImSources<ImSource>().some((s) => s.project === p.id && s.name === name)
      const after = { project: p.id, topic: topic.id, name, kind, mode, binding: params.binding, repo, instruction, reply: params.reply === true }
      return { conflictSlice: { project: p.id, topic: topic.id, name, dup }, before: null, after }
    },
    apply(hub, p, _params, plan) {
      const id = uid()
      hub.store.putImSource<ImSource>({ id, ...(plan.after as Omit<ImSource, 'id' | 'file'>), file: '' })
      hub.store.putMeta('im-source-meta', id, { enabled: true, needsSecret: true }, p.id)
      hub.changed(); return id
    },
    revert: (hub, _p, _params, _b, id) => {
      if (id) { hub.store.removeImSource(String(id)); hub.store.removeMeta('im-source-meta', String(id)); hub.changed() }
    },
  },
  'inbound.update': {
    domain: 'im', title: '更新入站触发源配置',
    fields: { id: 'string!', name: 'string', mode: 'string', binding: 'string', repo: 'string', instruction: 'string', reply: 'boolean' },
    plan(hub, p, params) {
      const src = hub.store.needImSource<ImSource>(required(params.id, '来源编号'))
      ensure(src.project === p.id, '来源不属于当前项目', 403)
      ensure(Object.keys(params).length > 1, '缺少更新字段')
      const mode = params.mode ? checkEnum(params.mode, ['session', 'notify'], '处理方式') : src.mode
      const repo = params.repo !== undefined ? required(params.repo, 'GitHub 仓库', 512).toLowerCase() : src.repo
      if (src.kind === 'github' && repo) ensure(/^[\w.-]+\/[\w.-]+$/.test(repo), '请填写组织名/仓库名')
      const instruction = mode === 'session' ? required(params.instruction ?? src.instruction, '处理要求', 4000) : params.instruction ?? src.instruction
      const { file: _f, ...safeBefore } = src
      const safeAfter = {
        ...safeBefore,
        name: params.name ? required(params.name, '来源名称', 120).trim() : src.name,
        mode, binding: params.binding ?? src.binding, repo, instruction, reply: params.reply ?? src.reply,
      }
      return { conflictSlice: { source: safeBefore }, before: safeBefore, after: safeAfter, revertState: src }
    },
    apply: (hub, _p, _params, plan) => {
      hub.store.putImSource<ImSource>({ ...(plan.after as Omit<ImSource, 'file'>), file: (plan.revertState as ImSource).file })
      hub.changed()
    },
    revert: (hub, _p, _params, before) => { hub.store.putImSource(before); hub.changed() },
  },
  'inbound.toggle': metaAct(
    'im', '启停入站触发源', { id: 'string!', enabled: 'boolean!' },
    'im-source-meta', (p, params) => ({ key: params.id, scope: p.id }),
    (hub, p, params, cur) => {
      ensure(hub.store.needImSource<ImSource>(required(params.id, '来源编号')).project === p.id, '来源不属于当前项目', 403)
      return { ...(cur ?? {}), enabled: params.enabled }
    },
  ),
  'im.dnd.set': metaAct(
    'im', '设置消息免打扰时段', { enabled: 'boolean!', start: 'string', end: 'string', tz: 'string' },
    'im-dnd', (p) => ({ key: p.id, scope: p.id }),
    (_h, _p, params, cur) => ({
      ...(cur ?? {}),
      enabled: params.enabled,
      start: params.start !== undefined ? checkClock(params.start, '开始时间') : (cur?.start ?? '22:00'),
      end: params.end !== undefined ? checkClock(params.end, '结束时间') : (cur?.end ?? '08:00'),
      ...(params.tz !== undefined ? { tz: checkTz(params.tz) } : cur?.tz ? { tz: cur.tz } : {}),
    }),
  ),
  'im.notify.set': {
    domain: 'im', title: '设置项目消息通知偏好',
    fields: { enabled: 'boolean', on_complete: 'boolean', on_error: 'boolean', on_request: 'boolean', channel: 'string' },
    plan(hub, _p, params) {
      const ch = params.channel !== undefined ? checkEnum(params.channel, ['wecom', 'weixin', 'all'], '通知渠道') : 'all'
      const channels: Array<'wecom' | 'weixin'> = ch === 'all' ? ['wecom', 'weixin'] : [ch]
      const before: Record<string, unknown> = {}, after: Record<string, unknown> = {}, revertState: Record<string, unknown> = {}
      for (const c of channels) {
        const raw = hub.store.getMeta<Record<string, unknown>>('im-toggles', c) ?? null
        revertState[c] = raw
        const cur = { chat: true, notify: true, approveLogin: false, ...(raw ?? {}) }
        before[c] = cur
        after[c] = {
          ...cur,
          ...(params.enabled !== undefined ? { notify: params.enabled } : {}),
          ...(params.on_complete !== undefined ? { on_complete: params.on_complete } : {}),
          ...(params.on_error !== undefined ? { on_error: params.on_error } : {}),
          ...(params.on_request !== undefined ? { on_request: params.on_request } : {}),
        }
      }
      return { conflictSlice: { channels, before }, before, after, revertState }
    },
    apply(hub, _p, _params, plan) {
      for (const [c, val] of Object.entries(plan.after as Record<string, unknown>)) hub.store.putMeta('im-toggles', c, val, c)
      hub.changed()
    },
    revert(hub, _p, _params, before) {
      for (const [c, val] of Object.entries(before as Record<string, unknown>)) putOrRemoveMeta(hub, 'im-toggles', c, val, c)
    },
  },

  // 9. machine.* (3)
  'machine.note.set': metaAct(
    'machine', '更新机器备注', { id: 'string!', note: 'string!' },
    'machine-meta', (_p, params) => ({ key: params.id }),
    (hub, _p, params, cur) => {
      hub.store.needMachine(required(params.id, '机器编号'))
      return { ...(cur ?? {}), note: required(params.note, '备注', 2000) }
    },
  ),
  'machine.folders.set': {
    domain: 'machine', title: '设置机器登记目录列表', fields: { id: 'string!', folders: 'string[]!' },
    plan(hub, _p, params) {
      const m = hub.store.needMachine(required(params.id, '机器编号'))
      return { conflictSlice: { id: m.id, folders: m.folders }, before: { folders: m.folders }, after: { folders: checkList(params.folders, '目录') } }
    },
    apply: (hub, _p, params, plan) => { hub.store.putMachine({ ...hub.store.needMachine(params.id), folders: (plan.after as any).folders }); hub.changed() },
    revert: (hub, _p, params, before) => { hub.store.putMachine({ ...hub.store.needMachine(params.id), folders: before.folders }); hub.changed() },
  },
  'machine.paired_policy.set': metaAct(
    'machine', '设置机器配对授权策略', { id: 'string!', policy: 'string!' },
    'paired-node-user', (_p, params) => ({ key: params.id }),
    (hub, _p, params, cur) => {
      const m = hub.store.needMachine(required(params.id, '机器编号'))
      const modeMap: Record<string, 'default_paired' | 'restricted' | 'none'> = {
        default_paired: 'default_paired', restricted: 'restricted', none: 'none', allow: 'default_paired', ask: 'restricted', deny: 'none',
      }
      const mode = modeMap[checkEnum(params.policy, Object.keys(modeMap), '配对策略')]!
      return {
        ...(cur ?? { nodeId: m.id, user: m.user ?? '', platform: (m.platform ?? '').trim().toLowerCase().split(/\s+/)[0] ?? '', verifiedAt: Date.now() }),
        accessMode: mode,
      }
    },
  ),

  // 10. settings.* (3)
  'settings.locale.set': metaAct(
    'settings', '设置控制台语言', { locale: 'string!' },
    'settings', () => ({ key: 'locale' }),
    (_h, _p, params) => {
      const locale = required(params.locale, '语言代码', 32).trim()
      ensure(/^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/.test(locale), '语言代码格式无效', 400, 'INVALID_LOCALE')
      return locale
    },
  ),
  'settings.backup.set': metaAct(
    'settings', '设置自动备份计划', { enabled: 'boolean!', cron: 'string', tz: 'string', retention_days: 'number' },
    'settings', () => ({ key: 'backup' }),
    (_h, _p, params) => {
      const tz = params.tz ? checkTz(params.tz) : 'UTC'
      if (params.cron) checkCron(params.cron, tz)
      if (params.retention_days !== undefined) {
        ensure(Number.isInteger(params.retention_days) && params.retention_days >= 1 && params.retention_days <= 3650, '保留天数无效')
      }
      return { enabled: params.enabled, cron: params.cron?.trim(), tz, retention_days: params.retention_days }
    },
  ),
  'settings.maintenance.note': metaAct(
    'settings', '设置维护说明', { note: 'string!' },
    'settings', () => ({ key: 'maintenance_note' }),
    (_h, _p, params) => required(params.note, '维护说明', 2000),
  ),
}

export const CORE_ACTIONS: Record<string, ActionDef> = {
  ...WORKSPACE_ACTIONS,
  ...PLATFORM_ACTIONS,
}

const ACTION_ALIASES: Record<string, string> = {
  'trigger.create': 'schedule.create', 'trigger.update': 'schedule.update',
  'trigger.enable': 'schedule.enable', 'trigger.disable': 'schedule.disable',
  'trigger.delete': 'schedule.delete', 'trigger.missed.set': 'schedule.missed.set',
  'account.preferred.set': 'identity.preferred.set', 'account.gateway.configure': 'identity.gateway.configure',
  'account.login.refuse': 'identity.login.refuse', 'account.login.allow': 'identity.login.allow',
  'im.inbound.create': 'inbound.create', 'im.inbound.update': 'inbound.update', 'im.inbound.toggle': 'inbound.toggle',
}

export function resolveAction(actionId: string): { id: string; def: ActionDef } | undefined {
  const id = ACTION_ALIASES[actionId] ?? actionId
  const def = CORE_ACTIONS[id] ?? COMPAT_ACTIONS[id]
  return def ? { id, def } : undefined
}
