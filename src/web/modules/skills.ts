import { Diff, Plus, RefreshCw, RotateCcw, Trash2, UploadCloud } from 'lucide'
import type { Context } from '../../contracts/api.ts'
import type { Grant, Registry, Skill, SkillDiffSummary, Source } from '../../modules/skills/index.ts'
import { fmtDate, language, tr } from '../i18n.ts'
import {
  button, confirmModal, dataTable, el, errorState, field, idChip, input, loadingState,
  lozenge, modal, modalActions, notice, pageHeader, tool,
} from '../ui.ts'

type ExtendedGrant = Grant & { pendingRevision?: string; removedUpstream?: boolean; pendingDiff?: SkillDiffSummary; previousRevision?: string }
type LegacySkill = { slug: string; source: string; machines: string[]; projects?: string[]; enabled?: boolean; quarantined?: boolean; loading?: string; revision?: string }
type ExtendedRegistry = Registry & { legacySkills?: LegacySkill[] }
type SyncReply = { installed?: string[]; updated?: string[]; removed?: string[]; preservedPersonal?: string[]; unchanged?: string[] }

export function mountSkills(root: HTMLElement, ctx: Context) {
  const list = el('div', 'stack', loadingState())
  const add = button(tr('登记技能源'), () => register(), Plus, 'btn primary')
  const panel = el('section', 'module-page module-wide stack',
    pageHeader(tr('个人技能'), { subtitle: tr('仅在登记和手动更新时从 Git 读取。内容有变化时，请重新选择可用机器。'), actions: [add] }), list)
  root.append(panel)
  let revision = 0, loaded = false
  const filterBySource = new Map<string, string>()

  function editor(title: string, nodes: HTMLElement[], label: string, apply: () => Promise<unknown>, danger = false) {
    const error = el('p', 'error')
    const submit = el('button', danger ? 'btn danger' : 'btn primary', label)
    submit.type = 'submit'
    const form = el('form', 'stack', ...nodes, error, modalActions(submit, button(tr('取消'), () => d.close(), undefined, 'btn')))
    const d = modal(title, form)
    form.onsubmit = async (e) => {
      e.preventDefault(); submit.disabled = true; error.textContent = ''
      try { await apply(); d.close(); await refresh() }
      catch (err) { error.textContent = (err as Error).message; submit.disabled = false }
    }
  }

  function register() {
    const name = input('', tr('个人技能库'), true), remote = input('', tr('HTTPS、SSH 或主机上的绝对路径'), true)
    const branch = input('main', '', true), subpath = input('', tr('留空使用仓库根目录'))
    editor(tr('登记个人技能源'), [
      field(tr('名称'), name), field(tr('Git 仓库'), remote), field(tr('分支'), branch), field(tr('技能子目录'), subpath),
      el('small', 'muted', tr('请使用主机已有的 Git 登录。只读取已提交的文件。')),
    ], tr('登记并读取'), () => ctx.api('/api/skill-sources', { action: 'register', name: name.value, remote: remote.value, branch: branch.value, subpath: subpath.value }))
  }

  function choose(source: Source, skill: Skill, grant?: ExtendedGrant) {
    const nodes = ctx.state.nodes.map((n) => {
      const box = input(); box.type = 'checkbox'; box.checked = !!grant?.machines.includes(n.id)
      return { node: n, box }
    })
    editor(skill.name, [
      el('p', 'muted', tr('选择允许读取此版本的机器。取消所有选择将撤销授权。')),
      el('div', 'meta-row', idChip(skill.revision)),
      ...nodes.map(({ node, box }) => el('label', 'check-row', box, el('span', '', node.name), lozenge(node.online ? tr('在线') : tr('离线'), node.online ? 'success' : 'neutral'))),
    ], tr('保存范围'), () => ctx.api('/api/skills', { source: source.id, slug: skill.slug, revision: skill.revision, machines: nodes.filter((m) => m.box.checked).map((m) => m.node.id) }))
  }

  function reviewAdopt(source: Source, skill: Skill, grant: ExtendedGrant) {
    const body = el('div', 'stack')
    const revRow = el('div', 'meta-row', idChip(grant.revision))
    if (grant.pendingRevision) revRow.append(el('span', 'muted', '→'), idChip(grant.pendingRevision))
    body.append(revRow)
    if (grant.removedUpstream) body.append(el('p', 'module-callout warning', tr('上游已移除此技能')))
    const diff = grant.pendingDiff
    if (diff) {
      const box = el('div', 'diff-view')
      for (const f of diff.added ?? []) box.append(el('div', 'diff-row diff-add', `+ ${f}`))
      for (const f of diff.modified ?? []) box.append(el('div', 'diff-row diff-mod', `~ ${f}`))
      for (const f of diff.removed ?? []) box.append(el('div', 'diff-row diff-del', `- ${f}`))
      if (!box.childElementCount) box.append(el('div', 'diff-row muted', tr('无详细文件差异记录。')))
      body.append(el('div', 'meta-row',
        diff.added?.length ? lozenge(`${tr('新增文件')} ${diff.added.length}`, 'success') : null,
        diff.modified?.length ? lozenge(`${tr('修改文件')} ${diff.modified.length}`, 'info') : null,
        diff.removed?.length ? lozenge(`${tr('删除文件列表')} ${diff.removed.length}`, 'danger') : null,
        el('span', 'tabular', tr('大小变化：{0} 字节', `${diff.bytesDelta > 0 ? '+' : ''}${new Intl.NumberFormat(language).format(diff.bytesDelta)}`)),
      ), box)
    } else body.append(el('p', 'muted', tr('无详细文件差异记录。')))
    const error = el('p', 'error')
    const adoptBtn = button(tr('采纳更新'), async () => {
      adoptBtn.disabled = true; error.textContent = ''
      try { await ctx.api('/api/skills/adopt', { source: source.id, slug: skill.slug }); d.close(); notice(tr('已采纳新版本，可立即同步到机器')); await refresh() }
      catch (e) { error.textContent = (e as Error).message; adoptBtn.disabled = false }
    }, undefined, 'btn primary')
    const d = modal(tr('技能变更预览') + ' · ' + skill.name, body, error, modalActions(adoptBtn, button(tr('取消'), () => d.close(), undefined, 'btn')))
  }

  async function syncNodes(machineIds: string[]) {
    const online = machineIds.filter((id) => ctx.state.nodes.some((n) => n.id === id && n.online))
    if (!online.length) { notice(tr('在线机器为空，无法执行此操作。')); return }
    let installed = 0, updated = 0, preserved = 0
    for (const node of online) {
      const res = await ctx.api<SyncReply>('/api/skills/sync', { node })
      installed += res?.installed?.length ?? 0; updated += res?.updated?.length ?? 0; preserved += res?.preservedPersonal?.length ?? 0
    }
    notice(tr('已同步技能（安装 {0} · 更新 {1} · 保留个人 {2}）', installed, updated, preserved))
  }

  function card(source: Source, grants: ExtendedGrant[]) {
    const fmtNum = new Intl.NumberFormat(language)
    const send = (action: string) => ctx.api('/api/skill-sources', { action, id: source.id, commit: source.commit })
    const sync = button(tr('手动更新'), async () => {
      sync.disabled = true
      try { await send('refresh'); await refresh(); notice(tr('已更新技能源')) }
      catch (e) { notice(e); sync.disabled = false }
    }, RefreshCw, 'btn')
    const remove = tool(tr('移除 ') + source.name, Trash2, () => confirmModal(
      tr('移除技能源'), tr('将移除「{0}」的索引并撤销全部授权。原始 Git 仓库不变。', source.name), tr('确认移除'),
      async () => { await send('remove'); await refresh() }, { danger: true }), 'btn')
    const filterInput = input(filterBySource.get(source.id) ?? '', tr('按技能名筛选'))
    filterInput.classList.add('skill-filter-input')
    filterInput.setAttribute('aria-label', tr('按技能名筛选'))
    const tableSlot = el('div', 'stack')

    const renderTable = () => {
      const q = filterInput.value.trim().toLowerCase()
      const filtered = source.skills.filter((s) => !q || `${s.name} ${s.slug} ${s.description || ''}`.toLowerCase().includes(q))
      const rows = filtered.map((skill) => {
        const grant = grants.find((g) => g.source === source.id && g.slug === skill.slug)
        const pendingUpdate = Boolean(grant && (grant.pendingRevision || grant.removedUpstream || (grant.revision && grant.revision !== skill.revision)))
        const actions = el('div', 'table-actions')
        if (grant && pendingUpdate) actions.append(button(tr('查看变更并采纳'), () => reviewAdopt(source, skill, grant), Diff, 'btn primary'))
        if (grant?.previousRevision) {
          actions.append(button(tr('回滚授权版本'), () => confirmModal(tr('回滚授权版本'), tr('将主机授权「{0}」回滚到上一已采纳版本？', skill.name), tr('回滚授权版本'), async () => {
            await ctx.api('/api/skills/rollback', { source: source.id, slug: skill.slug }); notice(tr('已回滚主机授权版本')); await refresh()
          }), RotateCcw, 'btn'))
        }
        if (grant?.machines.length) {
          const online = grant.machines.filter((id) => ctx.state.nodes.some((n) => n.id === id && n.online))
          const pushBtn = button(tr('同步到机器'), async () => {
            pushBtn.disabled = true
            try { await syncNodes(grant.machines) } catch (e) { notice(e) } finally { pushBtn.disabled = online.length === 0 }
          }, UploadCloud, 'btn')
          const rbBtn = button(tr('回滚版本'), () => {
            const live = grant.machines.filter((id) => ctx.state.nodes.some((n) => n.id === id && n.online))
            if (!live.length) { notice(tr('在线机器为空，无法执行此操作。')); return }
            confirmModal(tr('确认回滚技能'), tr('在已授权在线机器上将「{0}」回滚到上一镜像版本？', skill.name), tr('回滚版本'), async () => {
              const onlineNow = grant.machines.filter((id) => ctx.state.nodes.some((n) => n.id === id && n.online))
              if (!onlineNow.length) throw new Error(tr('在线机器为空，无法执行此操作。'))
              for (const nodeId of onlineNow) await ctx.api('/api/skills/rollback', { node: nodeId, slug: skill.slug })
              notice(tr('已回滚技能版本')); await refresh()
            })
          }, RotateCcw, 'btn')
          if (!online.length) { pushBtn.disabled = rbBtn.disabled = true; pushBtn.title = rbBtn.title = tr('在线机器为空，无法执行此操作。') }
          actions.append(pushBtn, rbBtn)
        }
        const statusEl = pendingUpdate ? lozenge(tr('有新版本待确认'), 'warning') : grant?.machines.length ? lozenge(tr('已启用'), 'success') : lozenge(tr('未授权机器'), 'neutral')
        const grantBtn = button(grant ? tr('{0} 台机器', grant.machines.length) : tr('选择机器'), () => choose(source, skill, grant), undefined, 'btn')
        return [
          el('div', 'stack',
            el('b', '', skill.name),
            skill.description ? el('small', 'muted', skill.description) : null,
            skill.files === 0 && skill.bytes === 0 ? el('small', 'warning', tr('尚未拉取远端，点击刷新同步')) : null),
          statusEl,
          el('span', 'tabular muted', tr('{0} 个文件 · {1} 字节', skill.files, fmtNum.format(skill.bytes))),
          grantBtn,
          actions,
        ]
      })
      tableSlot.replaceChildren(dataTable(
        [{ label: tr('技能'), className: 'col-text' }, { label: tr('状态'), className: 'col-nowrap' }, { label: tr('文件 / 大小'), className: 'col-nowrap' }, { label: tr('授权机器'), className: 'col-nowrap' }, { label: tr('操作'), align: 'right', className: 'col-nowrap' }],
        rows,
        { empty: source.skills.length ? tr('无匹配技能。') : tr('没有找到 SKILL.md。请核对分支和技能目录。') },
      ))
    }
    filterInput.oninput = () => { filterBySource.set(source.id, filterInput.value); renderTable() }
    renderTable()

    return el('section', 'manage-block stack',
      el('div', 'row wrap', el('h2', 'grow', source.name), source.skills.length > 3 ? filterInput : null, sync, remove),
      el('div', 'meta-row',
        el('span', '', `${source.remote} · ${source.branch} · ${source.subpath || tr('根目录')}`),
        idChip(source.commit, { label: source.commit.slice(0, 12) }),
        el('span', 'tabular', fmtDate(source.updated))),
      tableSlot)
  }

  function legacyCard(items: LegacySkill[]) {
    const machineName = (id: string) => ctx.state.nodes.find((n) => n.id === id)?.name || id
    const projectName = (id: string) => ctx.state.projects.find((p) => p.id === id)?.name || tr('已归档项目')
    const rows = items.map((item) => [
      el('b', '', item.slug),
      item.quarantined ? lozenge(tr('已隔离'), 'warning') : item.enabled === false ? lozenge(tr('已停用'), 'neutral') : lozenge(tr('已启用'), 'success'),
      el('span', 'muted', [item.source, item.loading].filter(Boolean).join(' · ') || '—'),
      el('span', 'muted', item.machines.length ? item.machines.map(machineName).join(', ') : tr('未授权机器')),
      el('span', 'muted', item.projects?.length ? item.projects.map(projectName).join(', ') : tr('全局')),
    ])
    const det = el('details', 'manage-block stack',
      el('summary', '', el('span', 'grow', tr('已迁移的本地技能')), lozenge(tr('{0} 项', items.length), 'neutral')),
      el('small', 'muted', tr('来自旧版迁移的本地或非 Git 技能授权记录。')),
      dataTable([{ label: tr('技能'), className: 'col-text' }, { label: tr('状态'), className: 'col-nowrap' }, { label: tr('来源'), className: 'col-text' }, { label: tr('授权机器'), className: 'col-text' }, { label: tr('范围'), className: 'col-text' }], rows))
    det.open = true
    return det
  }

  async function refresh(showLoading = false) {
    const id = ++revision
    if (showLoading && !loaded) list.replaceChildren(loadingState())
    try {
      const { sources, grants, legacySkills } = await ctx.api<ExtendedRegistry>('/api/skill-sources')
      if (id !== revision) return
      loaded = true
      const sourceIds = new Set(sources.map((s) => s.id))
      const mergedLegacy: LegacySkill[] = [...(legacySkills ?? [])]
      const seen = new Set(mergedLegacy.map((x) => `${x.source}:${x.slug}`))
      for (const g of grants) {
        if (sourceIds.has(g.source) || seen.has(`${g.source}:${g.slug}`)) continue
        seen.add(`${g.source}:${g.slug}`)
        mergedLegacy.push({ slug: g.slug, source: g.source, machines: g.machines, projects: [], enabled: true, revision: g.revision })
      }
      const cards = [...sources.map((s) => card(s, grants as ExtendedGrant[]))]
      if (mergedLegacy.length) cards.push(legacyCard(mergedLegacy))
      list.replaceChildren(...cards)
      if (!cards.length) list.append(el('section', 'module-card', el('p', 'muted', tr('还没有登记个人技能源。'))))
    } catch (e) {
      if (id !== revision) return
      if (!loaded) list.replaceChildren(errorState(e, () => void refresh(true)))
      else notice(e)
    }
  }
  void refresh()
  return {
    dispose: () => { revision++; panel.remove() },
    update: () => { if (!document.querySelector('dialog[open]')) void refresh() },
  }
}
