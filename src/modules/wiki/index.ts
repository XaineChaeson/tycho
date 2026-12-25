import { Fault, ensure, required, uid } from '../../contracts/errors.ts'
import type { Hub } from '../../host/hub.ts'
import type { Route } from '../../host/server.ts'
import { checkout, dirty, exclusive, history, initialize, location, save, snapshot, sync, type Vault } from './git.ts'
import { allowed, change, describe, markdown, summary, visible, type Page } from './pages.ts'

const str = { type: 'string' }
const num = { type: 'integer' }
const bool = { type: 'boolean' }
const filters = { vault_id: str, path_prefix: str, include_deprecated: bool }

function schema(name: string, description: string, properties: object, req: string[] = []) {
  return { name, description, inputSchema: { type: 'object', properties, required: req, additionalProperties: false } }
}

export const tools = [
  schema('list_wiki', '列出本项目可用的知识库和 Markdown 页面。返回带 Git 版本的引用。', filters),
  schema('search_wiki', '按标题、路径、摘要和正文检索本项目可见的页面。', { ...filters, query: str, limit: num, loading: str }, ['query']),
  schema('read_wiki', '读取引用 wiki:<库编号>/<路径或页面编号>[@提交号]，附更新所需版本和人工锁定段落。', { cite: str }, ['cite']),
  schema(
    'write_wiki',
    '仅按本次用户请求保存项目资料。新建使用 write_path_prefixes。更新前先 read_wiki，传回 base_content_sha256。保留人工锁定段落。',
    {
      vault_id: str,
      path: str,
      content: str,
      rationale: str,
      action: { enum: ['upsert', 'deprecate'] },
      superseded_by: str,
      base_content_sha256: str,
      base_mutation_version: num,
      base_blob: str,
      base_commit: str,
    },
    ['path', 'rationale'],
  ),
]

function listVaults(hub: Hub, project?: string, vaultId?: string): Vault[] {
  if (project) hub.store.needProject(project)
  return hub.store
    .listVaults<Vault>()
    .filter((v) => (!vaultId || v.id === vaultId) && (!project || v.projects.includes(project)))
}

function oneVault(hub: Hub, project?: string, vaultId?: string): Vault {
  const matches = listVaults(hub, project, vaultId)
  ensure(matches.length, '请先在知识与技能中连接该项目的知识库。', 404)
  ensure(matches.length === 1, '请指定知识库编号。')
  return matches[0]
}

function verifyUnchanged(hub: Hub, vault: Vault, project: string): void {
  const latest = oneVault(hub, project, vault.id)
  ensure(JSON.stringify(latest) === JSON.stringify(vault), '知识库绑定已变化。', 409)
}

function pageSet(vault: Vault, project: string, snap: Awaited<ReturnType<typeof snapshot>>) {
  return snap.pages.flatMap((file) => {
    if (!allowed(vault, project, file.path)) return []
    const page = describe(file, snap.commit, vault)
    return visible(page, vault, project) ? [page] : []
  })
}

async function readPage(hub: Hub, project: string, cite: string, manual: boolean) {
  const match = /^wiki:([^/]+)\/(.+?)(?:@([0-9a-f]{40}|[0-9a-f]{64}))?$/.exec(required(cite, '页面引用'))
  ensure(match, '请使用 wiki:库编号/页面路径 的引用。')
  const [, vaultId, ref, revision] = match
  const vault = oneVault(hub, project, vaultId)
  const dir = location(hub, vault.id)
  const snap = await snapshot(dir, await checkout(dir, vault), revision)
  const pages = pageSet(vault, project, snap)
  const exact = pages.find((p) => p.path === ref)
  const matches = exact ? [exact] : pages.filter((p) => p.page_id === ref)
  ensure(matches.length === 1, '未找到页面，或页面编号重复。请使用完整路径。', 404)
  const page = matches[0]
  const raw = snap.pages.find((f) => f.path === page.path)!
  const backlinks = pages.filter((p) => p.links.includes(page.path) || p.links.includes(page.page_id)).map(summary)
  verifyUnchanged(hub, vault, project)
  return { ...page, backlinks, ...(manual && { content: raw.content }) }
}

async function writePage(hub: Hub, project: string, args: any, manual: boolean) {
  const vault = oneVault(hub, project, args.vault_id)
  const dir = location(hub, vault.id)
  const path = markdown(args.path)
  const title = required(args.rationale, '提交说明', 512).replace(/[\r\n]+/g, ' ')
  ensure(allowed(vault, project, path, !manual), '请在本项目目录或已授权的共享目录中写入。', 403)
  return exclusive(dir, async () => {
    const snap = await snapshot(dir, await checkout(dir, vault))
    const old = snap.pages.find((f) => f.path === path)
    ensure(old || !snap.pages.some((f) => f.path.toLowerCase() === path.toLowerCase()), '已有大小写不同的同名页面。', 409)
    const before = old ? describe(old, snap.commit, vault) : undefined
    ensure(!before || visible(before, vault, project), '当前项目无此页面的访问权限。', 403)
    const content = change(project, old, before, args, manual)
    const next = describe({ path, blob: '', content }, snap.commit, vault)
    ensure(visible(next, vault, project), '保存后本项目无法访问该页面。')
    verifyUnchanged(hub, vault, project)
    const saved = old?.content === content ? { commit: snap.commit, blob: old.blob } : await save(dir, snap.commit, path, content, title)
    return { mode: 'committed', ...summary(describe({ path, content, blob: saved.blob }, saved.commit, vault)), blob: saved.blob }
  })
}

export async function tool(hub: Hub, project: string, name: string, args: any): Promise<unknown> {
  required(project, '项目')
  const params = args ?? {}
  if (name === 'read_wiki') return readPage(hub, project, params.cite, false)
  if (name === 'write_wiki') return writePage(hub, project, params, false)
  ensure(name === 'list_wiki' || name === 'search_wiki', '未知的知识库操作')
  const terms = name === 'search_wiki' ? required(params.query, '关键词', 300).toLowerCase().trim().split(/\s+/) : []
  const vaults = []
  const pages: Page[] = []
  for (const vault of listVaults(hub, project, params.vault_id)) {
    const dir = location(hub, vault.id)
    const snap = await snapshot(dir, await checkout(dir, vault))
    const found = pageSet(vault, project, snap).filter(
      (p) =>
        (!params.path_prefix || p.path.startsWith(params.path_prefix)) &&
        (!params.loading || p.loading === params.loading) &&
        (params.include_deprecated === true || p.status !== 'deprecated'),
    )
    verifyUnchanged(hub, vault, project)
    vaults.push({
      id: vault.id,
      name: vault.name,
      commit: snap.commit,
      count: found.length,
      write_path_prefixes: [`projects/${project}/`, ...(vault.writePrefixes ?? []).map((prefix) => `${prefix}/`)],
    })
    pages.push(...found)
  }
  if (!terms.length) {
    return {
      project_id: project,
      vaults,
      pages: pages.map(summary),
      resident: pages.filter((p) => p.loading === 'resident').map(summary),
    }
  }
  const matches = pages
    .map((page) => {
      const title = [page.title, page.path, page.summary, page.search_phrases].join(' ').toLowerCase()
      const content = page.body.toLowerCase()
      const score = terms.reduce((total, term) => total + (title.includes(term) ? 4 : content.includes(term) ? 1 : 0), 0)
      return { score, page }
    })
    .filter((r) => r.score > 0)
    .sort((a, b) => b.score - a.score)
  const count = Number.isInteger(params.limit) ? Math.max(1, Math.min(50, params.limit)) : 12
  return { total: matches.length, items: matches.slice(0, count).map((r) => summary(r.page)) }
}

function validateProjects(hub: Hub, value: unknown): string[] {
  ensure(Array.isArray(value) && value.length, '请至少选择一个项目。')
  return [...new Set(value.map((id) => hub.store.needProject(required(id)).id))]
}

export const route: Route = async ({ hub, store, url, method, body }) => {
  const path = url.pathname
  if (path !== '/api/wiki' && !path.startsWith('/api/wiki/')) return
  const q = url.searchParams
  if (method === 'GET' && path === '/api/wiki') return { vaults: listVaults(hub, q.get('project') || undefined) }
  if (method === 'POST' && path === '/api/wiki/register') {
    const vault: Vault = {
      id: uid(),
      name: required(body.name, '知识库名称', 120),
      projects: validateProjects(hub, body.projects),
      branch: 'main',
    }
    if (body.remote) vault.remote = required(body.remote, 'Git 远端', 2048).trim()
    vault.branch = await initialize(location(hub, vault.id), vault.remote, body.branch && required(body.branch, '分支', 128))
    return store.putVault(vault)
  }
  if (method === 'POST' && path === '/api/wiki/projects') {
    const vault = oneVault(hub, undefined, required(body.vault_id))
    return exclusive(location(hub, vault.id), async () =>
      store.putVault({ ...vault, projects: validateProjects(hub, body.projects) }),
    )
  }
  if (method === 'POST' && path === '/api/wiki/sync') {
    const vault = oneVault(hub, undefined, required(body.vault_id))
    const dir = location(hub, vault.id)
    return exclusive(dir, async () => {
      await checkout(dir, vault)
      return sync(dir, vault)
    })
  }
  if (method === 'GET' && path === '/api/wiki/history') {
    const project = required(q.get('project'))
    const vault = oneVault(hub, project, required(q.get('vault_id')))
    const dir = location(hub, vault.id)
    const commit = await checkout(dir, vault)
    const page = q.get('path') || undefined
    if (page) await readPage(hub, project, `wiki:${vault.id}/${markdown(page)}`, false)
    return { commit, dirty: await dirty(dir), commits: await history(dir, page) }
  }
  if (method === 'GET' && path === '/api/wiki/page') {
    return readPage(hub, required(q.get('project')), required(q.get('cite')), true)
  }
  if (method === 'POST' && path === '/api/wiki/page') {
    return writePage(hub, required(body.project), body, true)
  }
  if (method === 'GET' && path === '/api/wiki/pages') {
    return tool(hub, required(q.get('project')), q.get('query') ? 'search_wiki' : 'list_wiki', {
      ...Object.fromEntries(q),
      include_deprecated: q.get('include_deprecated') === 'true',
      limit: 50,
    })
  }
  throw new Fault('未知知识库操作。', 404)
}
