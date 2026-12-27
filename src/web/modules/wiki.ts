import './modules.css'
import { BookOpen, Check, CloudSync, Ellipsis, FileText, FolderGit2, GitCommitHorizontal, History, Link2, Pencil, Plus, RefreshCw, Search, Shield, Trash2, Upload } from 'lucide'
import type { Context } from '../../contracts/api.ts'
import type { Vault } from '../../modules/wiki/git.ts'
import type { Page } from '../../modules/wiki/pages.ts'
import { markdown } from '../content.ts'
import { fmtDate, tr } from '../i18n.ts'
import { button, confirmModal, el, errorState, field, icon, idChip, input, isImeEvent, loadingState, lozenge, modal, modalActions, popover, select, tool } from '../ui.ts'

type ExtendedVault = Vault & { readPrefixes?: string[]; pinnedCommit?: string; grants?: Record<string, { readPrefixes?: string[]; writePrefixes?: string[]; pinnedCommit?: string }> }
type Full = Page & { content: string; backlinks: Page[] }
type Revision = { time: string; commit: string; title: string }

function normalizePath(basePath: string, rel: string): string {
  const clean = rel.split(/[?#]/)[0].trim().replace(/\\/g, '/')
  if (!clean) return ''
  const parts = clean.startsWith('/') ? [] : basePath.split('/').slice(0, -1)
  for (const seg of clean.split('/')) {
    if (!seg || seg === '.') continue
    if (seg === '..') parts.pop()
    else parts.push(seg)
  }
  return parts.join('/')
}

export function mount(root: HTMLElement, view: string, ctx: Context) {
  const global = view === 'knowledge'
  const getProjects = () => ctx.state.projects.filter((p) => !p.archived)
  let project = global ? '' : (ctx.project?.id ?? ''), selected = '', focus = '', epoch = 0, detail = 0
  let vaults: ExtendedVault[] = [], currentPages: Page[] = [], lastProjectsSig = ''

  const page = el('section', 'wiki-view stack')
  const actions = el('div', 'row wiki-actions', icon(BookOpen, 18), el('h2', 'grow', tr('Git 知识库'))), metaBar = el('div', 'row wrap')
  const statusSlot = el('div', 'stack', loadingState())
  const nav = el('aside', 'wiki-nav'), article = el('div', 'wiki-body stack')
  const query = input('', tr('搜索标题和正文')); query.setAttribute('aria-label', tr('搜索知识库'))
  const hints = el('small', 'grow muted tabular'), rows = el('div', 'wiki-items'), stage = el('div', 'wiki-stage', nav, article)
  stage.hidden = true
  const archived = input(); archived.type = 'checkbox'; archived.onchange = () => void load()
  nav.append(el('div', 'row wiki-query', query, tool(tr('搜索'), Search, () => void load())),
    el('div', 'row wiki-caption', hints, el('label', 'check-row', archived, tr('含废弃'))), rows)
  page.append(actions, metaBar, statusSlot, stage); root.replaceChildren(page)
  query.onkeydown = (e) => { if (e.key === 'Enter' && !isImeEvent(e)) void load() }
  query.oninput = () => { if (!query.value) void load() }

  const params = (extra: Record<string, string> = {}) => new URLSearchParams({ project, vault_id: selected, ...extra })
  const get = (path: string, extra?: Record<string, string>) => ctx.api('/api/wiki/' + path + '?' + params(extra))
  const post = (path: string, b: object) => ctx.api('/api/wiki/' + path, { project, vault_id: selected, ...b })
  const vault = () => vaults.find((v) => v.id === selected)
  const grantOf = (v?: ExtendedVault) => v?.grants?.[project] ?? { readPrefixes: v?.readPrefixes, writePrefixes: v?.writePrefixes, pinnedCommit: v?.pinnedCommit }
  const isReadOnly = (v?: ExtendedVault) => {
    if (!v || !project) return false
    const proj = ctx.state.projects.find((p) => p.id === project), g = v.grants?.[project], pg = proj?.parent ? v.grants?.[proj.parent] : undefined
    return Boolean(g?.pinnedCommit || pg?.pinnedCommit || v.pinnedCommit || (Array.isArray(g?.writePrefixes) && !g.writePrefixes.length) || (Array.isArray(pg?.writePrefixes) && !pg.writePrefixes.length))
  }
  const defaultWritePrefix = (v?: ExtendedVault) => {
    const first = grantOf(v).writePrefixes?.[0] ?? v?.writePrefixes?.[0]
    const cleaned = first?.trim().replace(/^\/+|\/+$/g, '')
    return cleaned ? `${cleaned}/` : `projects/${project}/`
  }
  const showError = (error: unknown) => ctx.notice(error instanceof Error ? error.message : String(error))

  function resolveWikiTarget(currentPath: string, rawTarget: string, kind: 'link' | 'wikilink'): string | null {
    const target = (kind === 'wikilink' ? rawTarget.split('|')[0] : rawTarget).split('#')[0].split('?')[0].trim()
    if (!target) return null
    const lower = target.toLowerCase(), withMd = lower.endsWith('.md') ? target : `${target}.md`, withMdLower = withMd.toLowerCase()
    if (kind === 'link') {
      const norm = normalizePath(currentPath, target), normLower = norm.toLowerCase(), normMd = normLower.endsWith('.md') ? normLower : `${normLower}.md`
      const hit = currentPages.find((p) => p.path.toLowerCase() === normLower || p.path.toLowerCase() === normMd)
      if (hit) return hit.path
      if (norm.endsWith('.md')) return norm
    }
    const direct = currentPages.find((p) => p.path.toLowerCase() === lower || p.path.toLowerCase() === withMdLower || p.page_id.toLowerCase() === lower)
    if (direct) return direct.path
    const rel = normalizePath(currentPath, withMd).toLowerCase()
    const relHit = currentPages.find((p) => p.path.toLowerCase() === rel)
    if (relHit) return relHit.path
    return currentPages.find((p) => { const base = p.path.split('/').pop()?.toLowerCase() ?? ''; return base === lower || base === withMdLower || p.title.toLowerCase() === lower })?.path ?? null
  }
  function rendered(body: string, currentPath: string) {
    const result = el('article', 'markdown')
    markdown(result, body, { onWikiLink: (t, k) => { const m = resolveWikiTarget(currentPath, t, k); if (m) void show(m); else ctx.notice(tr('未找到页面「{0}」', t)) } })
    return result
  }

  function formModal(title: string, label: string, fields: (HTMLElement | false | null)[], onSubmit: () => Promise<void>, cls = '') {
    const err = el('p', 'error'), submit = el('button', 'btn primary', icon(Check), label); submit.type = 'submit'
    const form = el('form', 'form', ...fields, err, modalActions(submit, button(tr('取消'), () => d.close(), undefined, 'btn')))
    const d = modal(title, form)
    if (cls) d.classList.add(cls)
    form.onsubmit = async (e) => {
      e.preventDefault(); submit.disabled = true; err.textContent = ''
      try { await onSubmit(); d.close() } catch (ex) { err.textContent = ex instanceof Error ? ex.message : String(ex); submit.disabled = false }
    }
    return d
  }

  function configure(current?: ExtendedVault) {
    const name = input(current?.name, tr('项目资料'), !current), remote = input('', tr('可留空，创建主机本地仓库')), branch = input('', tr('自动识别默认分支'))
    const box = el('div', 'stack')
    const checks = getProjects().map((p) => {
      const c = input(); c.type = 'checkbox'; c.checked = current ? current.projects.includes(p.id) : p.id === project
      box.append(el('label', 'check-row', c, p.name))
      return [p.id, c] as const
    })
    formModal(current ? tr('关联项目') : tr('连接 Git 知识库'), current ? tr('保存关联') : tr('连接知识库'), [
      current ? el('b', '', current.name) : field(tr('知识库名称'), name),
      !current && field(tr('Git 远端地址或主机上的绝对路径'), remote),
      !current && field(tr('分支'), branch), el('b', '', tr('允许使用的项目')), box,
    ], async () => {
      const ids = checks.filter(([, c]) => c.checked).map(([id]) => id)
      if (!ids.length) throw Error(tr('请至少选择一个项目。'))
      const v = await post(current ? 'projects' : 'register', current ? { projects: ids } : { projects: ids, name: name.value.trim(), remote: remote.value.trim(), branch: branch.value.trim() })
      project = ids.includes(project) ? project : ids[0]; selected = v.id; focus = ''; query.value = ''
      await reload()
    })
  }

  function configureGrants(v: ExtendedVault) {
    const g = grantOf(v)
    const readArea = el('textarea'); readArea.rows = 3; readArea.value = (g.readPrefixes ?? []).join('\n')
    const writeArea = el('textarea'); writeArea.rows = 3; writeArea.value = (g.writePrefixes ?? []).join('\n')
    const pin = input(g.pinnedCommit ?? '', '')
    const parseLines = (s: string) => s.split(/\r?\n/).map((x) => x.trim()).filter(Boolean)
    formModal(tr('权限与前缀'), tr('保存'), [
      field(tr('可读前缀（每行一个，留空表示全部）'), readArea),
      field(tr('可写前缀（每行一个，留空表示只读）'), writeArea),
      field(tr('固定只读提交（可选 SHA）'), pin),
    ], async () => {
      const readLines = parseLines(readArea.value)
      await post('grants', { readPrefixes: readLines.length ? readLines : null, writePrefixes: parseLines(writeArea.value), pinnedCommit: pin.value.trim() || null })
      ctx.notice(tr('已更新知识库权限')); await reload()
    })
  }

  function edit(original?: Full, restore?: Full) {
    const path = input(original?.path ?? defaultWritePrefix(vault()), 'notes.md', true); path.disabled = !!original
    const content = el('textarea'); content.rows = 16; content.spellcheck = false; content.value = restore?.content ?? original?.content ?? '# '
    const reason = input(restore ? tr('恢复到 {0}', restore.commit.slice(0, 9)) : '', tr('说明本次改动'), true)
    formModal(restore ? tr('恢复历史版本') : original ? tr('编辑页面') : tr('新建 Markdown 页面'), tr('提交到本地 Git'), [
      field(tr('相对路径'), path), field(tr('Markdown 正文和 YAML 文件头'), content), field(tr('提交说明'), reason),
      el('small', 'muted', tr('提交只写入主机上的知识库。连接了远端时，可点「同步」推送。')),
    ], async () => {
      const next = await post('page', { path: path.value.trim(), content: content.value, rationale: reason.value.trim(), base_blob: original?.blob })
      focus = next.path; query.value = ''; archived.checked = next.status === 'deprecated'; await load()
    }, 'wiki-modal')
    content.focus()
  }

  async function lintVault() {
    try {
      const result = await get('lint')
      const issues: string[] = Array.isArray(result?.issues) ? result.issues.map((i: any) => typeof i === 'string' ? i : [i.kind || i.type, i.path, i.message || i.target].filter(Boolean).join(' · ')) : []
      modal(tr('知识库巡检'), issues.length ? el('pre', 'code-block', issues.join('\n')) : el('p', 'module-callout success', tr('未发现断链、过期页或冲突标记。')))
    } catch (e) { showError(e) }
  }

  async function history(p?: Full) {
    const gen = epoch, readOnly = isReadOnly(vault())
    try {
      const result = await get('history', p ? { path: p.path } : {})
      if (gen !== epoch) return
      const list = el('div', 'stack')
      if (result.dirty) list.append(el('p', 'module-callout warning', tr('主机有未提交的修改。以下仅显示已提交的历史。')))
      const dialog = modal(p ? tr('页面历史') : tr('提交历史'), list)
      for (const r of result.commits as Revision[]) {
        const row = el('div', 'row wiki-history-row', icon(GitCommitHorizontal),
          el('div', 'grow wiki-history-info', el('b', '', r.title), el('div', 'meta-row', el('span', 'tabular', fmtDate(r.time)), el('code', '', r.commit.slice(0, 9)))))
        if (p) row.append(button(tr('查看'), async () => {
          try {
            const prev = await get('page', { cite: 'wiki:' + selected + '/' + p.path + '@' + r.commit })
            if (gen !== epoch || !dialog.open) return
            const restoreBtn = !readOnly && p.blob !== prev.blob ? button(tr('恢复为新提交'), () => { showWin.close(); dialog.close(); edit(p, prev) }, History, 'btn primary') : null
            const closeBtn = button(tr('关闭'), () => showWin.close(), undefined, 'btn')
            const showWin = modal(tr('版本 {0}', r.commit.slice(0, 9)), el('pre', 'code-block', prev.content), restoreBtn ? modalActions(restoreBtn, closeBtn) : modalActions(closeBtn))
            showWin.classList.add('wiki-modal')
          } catch (e) { showError(e) }
        }, undefined, 'btn'))
        if (!readOnly) row.append(button(tr('回退此提交'), () => confirmModal(tr('确认回退提交'), tr('将基于 {0} 创建一条反向回退提交？', r.commit.slice(0, 9)), tr('回退此提交'), async () => {
          await post('revert', { commit: r.commit }); dialog.close(); ctx.notice(tr('已回退提交')); await load()
        }, { danger: true }), undefined, 'btn'))
        list.append(row)
      }
    } catch (e) { showError(e) }
  }

  async function show(path: string, preserveScroll = false) {
    const seq = ++detail, prevScroll = preserveScroll ? article.scrollTop : 0
    focus = path
    for (const row of rows.querySelectorAll('button')) row.setAttribute('aria-pressed', String(row.dataset.path === path))
    if (!preserveScroll) article.replaceChildren(loadingState(tr('正在读取页面…')))
    try {
      const p: Full = await get('page', { cite: 'wiki:' + selected + '/' + path })
      if (detail !== seq) return
      const readOnly = isReadOnly(vault())
      const nodes: (HTMLElement | false | null)[] = [
        el('div', 'row wiki-actions', el('div', 'meta-row grow', el('code', '', p.path), idChip(p.commit, { label: p.commit.slice(0, 9) })),
          tool(tr('复制引用'), Link2, () => navigator.clipboard.writeText(p.cite).then(() => ctx.notice(tr('已复制页面引用')), showError)),
          button(tr('历史'), () => void history(p), History, 'btn'), !readOnly && button(tr('编辑'), () => edit(p), Pencil, 'btn primary')),
        p.status === 'deprecated' && el('div', 'module-callout warning', tr('此页已废弃')),
        p.raw_frontmatter ? el('details', '', el('summary', '', tr('页面属性')), el('pre', 'code-block', p.raw_frontmatter)) : null,
        rendered(p.body, p.path),
        p.backlinks.length ? el('div', 'stack wiki-backlinks', el('b', '', tr('引用此页')), el('div', 'row wrap', ...p.backlinks.map((b) => button(b.title, () => void show(b.path), FileText, 'btn')))) : null,
      ]
      article.replaceChildren(...nodes.filter((x): x is HTMLElement => Boolean(x)))
      if (preserveScroll) article.scrollTop = prevScroll
    } catch (e) { if (detail === seq) article.replaceChildren(errorState(e, () => void show(path))) }
  }

  async function load(preserveScroll = false) {
    const current = ++epoch; detail++
    const prevListScroll = preserveScroll ? rows.scrollTop : 0
    if (!preserveScroll) { rows.replaceChildren(); hints.textContent = tr('正在读取…'); article.replaceChildren(loadingState()) }
    try {
      const r = await get('pages', { query: query.value.trim(), include_deprecated: String(archived.checked) })
      if (current !== epoch) return
      const pages: Page[] = r.items ?? r.pages; currentPages = pages
      hints.textContent = r.total > pages.length ? tr('前 {0} / {1} 页', pages.length, r.total) : tr('{0} 页', pages.length)
      rows.replaceChildren(...pages.map((p) => {
        const row = button('', () => void show(p.path)); row.dataset.path = p.path
        row.append(el('b', 'clip', (p.status === 'deprecated' ? tr('已废弃 · ') : '') + p.title), el('small', 'clip muted', p.summary || p.path))
        return row
      }))
      if (preserveScroll) rows.scrollTop = prevListScroll
      const readOnly = isReadOnly(vault())
      if (pages.length) await show(pages.find((p) => p.path === focus)?.path ?? pages[0].path, preserveScroll)
      else article.replaceChildren(el('p', 'muted', query.value ? tr('未找到匹配的页面。') : tr('当前目录下还没有页面。')), ...(!query.value && !readOnly ? [button(tr('新建页面'), () => edit(), Plus, 'btn primary')] : []))
    } catch (e) { if (current === epoch) { hints.textContent = tr('读取失败'); article.replaceChildren(errorState(e, () => void load())) } }
  }

  function synchronize() {
    const v = vault()
    if (!v) return
    formModal(tr('同步 {0}', v.name), tr('同步当前分支'), [
      el('code', '', v.remote ?? ''),
      el('p', 'muted', tr('将拉取远端更新，或将本地领先的提交推送至 {0}。双方都有新提交时会暂停，保留两个版本。', v.branch)),
    ], async () => {
      const result = await post('sync', {})
      const labels: Record<string, string> = { pushed: tr('已推送本地提交'), pulled: tr('已更新本地版本'), current: tr('与远端一致') }
      ctx.notice((labels[result.state] ?? result.state) + ' · ' + result.commit.slice(0, 9)); await load()
    })
  }

  function detachVault(v: ExtendedVault) {
    confirmModal(
      global ? tr('确认解除知识库关联') : tr('解除本项目关联'),
      global ? tr('解除「{0}」在 Tycho 中的登记？本地 Git 仓库文件不会被删除。', v.name) : tr('解除「{0}」在本项目中的关联？其他项目和本地 Git 仓库不受影响。', v.name),
      tr('解除关联'),
      async () => { if (global) await ctx.api('/api/wiki/detach', { vault_id: selected }); else await post('detach', {}); selected = ''; await reload() },
      { danger: true },
    )
  }

  async function reload(preserveScroll = false) {
    const seq = ++epoch; detail++
    lastProjectsSig = getProjects().map((p) => `${p.id}:${p.name}`).join('|')
    if (!preserveScroll && stage.hidden) statusSlot.replaceChildren(loadingState())
    try {
      const result = await ctx.api('/api/wiki' + (global ? '' : '?' + new URLSearchParams({ project })))
      if (seq !== epoch) return
      statusSlot.replaceChildren()
      vaults = result.vaults
      if (!vault()) selected = vaults[0]?.id ?? ''
      const v = vault(), projects = getProjects(), links = projects.filter((p) => v?.projects.includes(p.id))
      if (global && !links.some((p) => p.id === project)) project = links[0]?.id ?? ''
      const g = grantOf(v), readOnly = isReadOnly(v)
      const chooser = select(vaults.map((item) => [item.id, item.name]), selected); chooser.setAttribute('aria-label', tr('选择知识库'))
      chooser.onchange = () => { selected = chooser.value; focus = ''; query.value = ''; void reload() }
      const scope = select(links.map((p) => [p.id, p.name]), project); scope.setAttribute('aria-label', tr('以项目身份查看'))
      scope.onchange = () => { project = scope.value; focus = ''; query.value = ''; void reload() }
      actions.replaceChildren(icon(BookOpen, 18), el('h2', 'grow', tr('Git 知识库')))
      metaBar.replaceChildren()
      if (v) {
        actions.append(chooser)
        if (global && links.length) actions.append(scope)
        actions.append(tool(tr('刷新'), RefreshCw, () => void load()), button(tr('提交历史'), () => void history(), History, 'btn'))
        if (project && !readOnly) actions.append(button(tr('新建页面'), () => edit(), Plus, 'btn primary'))
        const moreBtn = tool(tr('更多操作'), Ellipsis, () => {
          const items: HTMLElement[] = [
            button(tr('检查问题'), () => { pop.hidePopover(); void lintVault() }, Search),
            button(tr('权限与前缀'), () => { pop.hidePopover(); configureGrants(v) }, Shield),
            button(tr('关联项目'), () => { pop.hidePopover(); configure(v) }, Link2),
          ]
          if (v.remote) items.push(
            button(tr('同步'), () => { pop.hidePopover(); synchronize() }, CloudSync),
            button(tr('推送远端'), async () => { pop.hidePopover(); try { await post('push', {}); ctx.notice(tr('已推送到远端')); await load(true) } catch (e) { showError(e) } }, Upload),
          )
          items.push(button(tr('连接知识库'), () => { pop.hidePopover(); configure() }, FolderGit2), button(tr('解除关联'), () => { pop.hidePopover(); detachVault(v) }, Trash2, 'menu-danger'))
          const pop = popover(moreBtn, tr('更多操作'), ...items)
        }, 'btn')
        actions.append(moreBtn)
        if (g.pinnedCommit) metaBar.append(lozenge(tr('只读固定版本 · {0}', g.pinnedCommit.slice(0, 9)), 'warning'))
        else if (readOnly) metaBar.append(lozenge(tr('只读权限'), 'neutral'))
        if (g.readPrefixes?.length) metaBar.append(lozenge(tr('可读前缀 · {0}', g.readPrefixes.join(', ')), 'info'))
        if (g.writePrefixes?.length) metaBar.append(lozenge(tr('可写前缀 · {0}', g.writePrefixes.join(', ')), 'success'))
      } else actions.append(button(tr('连接知识库'), () => configure(), FolderGit2, 'btn primary'))
      stage.hidden = !v || !project
      page.querySelector('.wiki-empty')?.remove()
      if (!stage.hidden) return await load(preserveScroll)
      page.append(el('div', 'wiki-empty stack', icon(FolderGit2, 32), el('h2', '', v ? tr('请关联可用项目') : tr('连接 Git 仓库，开始整理知识')),
        el('p', 'muted', tr('从已有仓库读取 Markdown，或在主机建立本地知识库。原生 Agent 可通过 MCP 检索和维护项目资料。')),
        projects.length ? button(tr('连接知识库'), () => configure(v), Plus, 'btn primary') : el('p', 'muted', tr('请先创建一个项目。'))))
    } catch (e) {
      if (seq !== epoch) return
      actions.replaceChildren(icon(BookOpen, 18), el('h2', 'grow', tr('Git 知识库')))
      metaBar.replaceChildren(); stage.hidden = true; page.querySelector('.wiki-empty')?.remove()
      statusSlot.replaceChildren(errorState(e, () => void reload()))
    }
  }
  void reload()
  return {
    dispose: () => { epoch++; detail++ },
    update: () => {
      if (document.activeElement === query || document.querySelector('dialog[open]')) return
      const nextSig = getProjects().map((p) => `${p.id}:${p.name}`).join('|')
      if (nextSig !== lastProjectsSig) void reload(true)
    },
  }
}
