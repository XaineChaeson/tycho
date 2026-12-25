import { createHash } from 'node:crypto'
import { lstat, mkdir, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { parseDocument } from 'yaml'
import { ensure, required, uid } from '../../contracts/errors.ts'
import type { Route } from '../../host/server.ts'
import type { Store } from '../../store/store.ts'
import { command, endpoint, exclusive } from '../wiki/git.ts'

export type Skill = { slug: string; name: string; description: string; bytes: number; files: number; revision: string }
export type Source = {
  id: string
  name: string
  remote: string
  branch: string
  subpath: string
  commit: string
  updated: number
  skills: Skill[]
}
export type Grant = { source: string; slug: string; revision: string; machines: string[] }
export type Registry = { sources: Source[]; grants: Grant[] }
type Member = { name: string; size: number; hash: string; executable: boolean }

const skillKey = (source: string, slug: string) => JSON.stringify([source, slug])
const safePart = (part: string) =>
  part.length > 0 &&
  part.length <= 180 &&
  !/[\x00-\x1f\\/:*?"<>|\uFFFD]|[ .]$/.test(part) &&
  !/^(?:\.{1,2}|\.git|(?:con|prn|aux|nul|lpt\d|com\d)(?:\..*)?)$/i.test(part)
const safePath = (path: string) => path.split('/').every(safePart)
const git = async (dir: string, ...args: string[]) => (await command(dir, args)).toString().trimEnd()

function cacheDir(store: Store, id: string): string {
  ensure(/^[a-f0-9-]{36}$/.test(id), '技能源编号无效')
  const file = store.db.location()
  ensure(file, '需要持久化存储')
  return join(dirname(file), 'skill-index', id)
}

async function readObjects(dir: string, files: Member[]): Promise<Buffer[]> {
  if (!files.length) return []
  const hashes = files.map((f) => `${f.hash}\n`).join('')
  const data = await command(dir, ['cat-file', '--batch'], hashes)
  let offset = 0
  return files.map((f) => {
    const header = Buffer.from(`${f.hash} blob ${f.size}\n`)
    ensure(data.subarray(offset, offset + header.length).equals(header), '技能对象已变化')
    offset += header.length
    const bytes = data.subarray(offset, offset + f.size)
    offset += f.size
    ensure(bytes.length === f.size && data[offset++] === 10, '技能文件不完整')
    return bytes
  })
}

async function scan(dir: string, source: Source) {
  const { subpath, commit } = source
  const prefix = subpath ? `${subpath}/` : ''
  const raw = await command(dir, ['ls-tree', '-rlz', commit, '--', ...(subpath ? [subpath] : [])])
  const entries = raw
    .toString()
    .split('\0')
    .filter(Boolean)
    .map((row) => {
      const tab = row.indexOf('\t')
      const [mode, kind, hash, size] = row.slice(0, tab).split(/\s+/)
      const path = row.slice(tab + 1)
      ensure(tab > 0 && path.startsWith(prefix), '技能目录无效')
      return { path: path.slice(prefix.length), hash, kind, mode, size: Number(size) }
    })

  const single = entries.some((e) => e.path === 'SKILL.md')
  const sets = new Map<string, Member[]>()
  for (const e of entries) {
    const slash = e.path.indexOf('/')
    if (!single && slash === -1) continue
    const slug = single ? '' : e.path.slice(0, slash)
    const name = single ? e.path : e.path.slice(slash + 1)
    if (!sets.has(slug)) sets.set(slug, [])
    sets.get(slug)!.push({ name, size: e.size, hash: e.hash, executable: e.mode === '100755' })
    if (name === 'SKILL.md') ensure(['100644', '100755'].includes(e.mode), 'SKILL.md 必须为普通文件')
  }

  const roots = [...sets].filter(([, files]) => files.some((f) => f.name === 'SKILL.md'))
  ensure(roots.length <= 512, '请缩小技能源目录')
  const docs = roots.map(([, files]) => files.find((f) => f.name === 'SKILL.md')!)
  ensure(
    docs.every((d) => d.size <= 512 * 1024) && docs.reduce((n, f) => n + f.size, 0) < 16 * 1024 * 1024,
    '技能说明过大',
  )
  const contents = await readObjects(dir, docs)
  const modes = new Map(entries.map((e) => [e.path, e.mode]))

  return roots.map(([folder, files], i) => {
    const paths = new Set<string>()
    let bytes = 0
    for (const f of files) {
      const path = folder ? `${folder}/${f.name}` : f.name
      const key = f.name.normalize('NFC').toLowerCase()
      ensure(
        safePath(path) && !paths.has(key) && ['100644', '100755'].includes(modes.get(path)!),
        '技能目录包含不兼容的路径、链接、子模块或重名文件。请选用独立的普通文件目录。',
      )
      paths.add(key)
      bytes += f.size
    }
    ensure(files.length <= 1000 && bytes <= 16 * 1024 * 1024, '单项技能超过 1000 个文件或 16 MB')
    const text = contents[i].toString().replace(/^\uFEFF/, '')
    const front = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text)
    const doc = front ? parseDocument(front[1], { schema: 'core' }) : undefined
    ensure(!doc?.errors.length, '技能说明的 YAML 格式无效')
    const read = (key: string) => {
      const value = doc?.get(key)
      return typeof value === 'string' ? value.trim().slice(0, 1000) : ''
    }
    const name = read('name')
    const slug = folder || name || subpath.split('/').pop() || source.remote.split(/[/:]/).pop()!.replace(/\.git$/, '')
    ensure(safePart(slug), '技能名无效，请指定克隆目录')
    const revision = createHash('sha256').update(JSON.stringify(files)).digest('hex')
    const skill: Skill = { slug, name: name || slug, description: read('description'), revision, bytes, files: files.length }
    return { skill, files }
  })
}

// Only an explicit registration or refresh can advance the published Git revision.
export async function update(store: Store, body: Partial<Source> & { action: string }) {
  const creating = body.action === 'register'
  const id = creating ? uid() : required(body.id)
  const dir = cacheDir(store, id)
  return exclusive(dir, async () => {
    const owner = dirname(dir)
    await mkdir(owner, { recursive: true, mode: 0o700 })
    ensure(!(await lstat(owner)).isSymbolicLink(), '技能缓存目录无效')
    const previous = creating ? null : store.needSkillSource<Source>(id)
    if (previous) {
      ensure(previous.commit === body.commit, '技能源已更新，请刷新', 409)
      ensure(!(await lstat(dir)).isSymbolicLink(), '技能缓存无效')
      if (body.action === 'remove') {
        store.write(() => {
          for (const row of store.listSkillGrants<Grant>(id)) {
            store.removeSkillGrant(skillKey(id, row.slug))
          }
          store.removeSkillSource(id)
        })
        await rm(dir, { recursive: true, force: true })
        return { ok: true }
      }
    }
    ensure(creating || body.action === 'refresh', '未知操作')
    const source: Source = previous ?? {
      id,
      name: required(body.name, '名称', 120).trim(),
      remote: required(body.remote, '仓库', 2048).trim(),
      branch: required(body.branch || 'main', '分支', 150),
      subpath: body.subpath ? required(body.subpath, '子目录').trim() : '',
      commit: '',
      updated: 0,
      skills: [],
    }
    endpoint(source.remote)
    ensure(!source.subpath || safePath(source.subpath), '子目录必须是仓库内的相对路径')
    ensure(/^[\p{L}\d_][\p{L}\d._/-]*$/u.test(source.branch), '分支名无效')
    if (creating) await mkdir(dir, { mode: 0o700 })
    try {
      if (creating) await git(dir, 'init', '--bare', '--template=')
      const ref = `refs/heads/${source.branch}`
      await git(dir, 'check-ref-format', ref)
      await git(dir, 'fetch', '--quiet', '--no-tags', '--no-recurse-submodules', '--depth=1', '--', source.remote, ref)
      source.commit = await git(dir, 'rev-parse', '--verify', 'FETCH_HEAD^{commit}')
      source.skills = (await scan(dir, source)).map((x) => x.skill)
      const names = new Set(source.skills.map((s) => s.slug.normalize('NFC').toLowerCase()))
      ensure(names.size === source.skills.length, '发现重名技能')
      await git(dir, 'update-ref', 'refs/heads/published', source.commit)
      source.updated = Date.now()
      return store.write(() => {
        for (const item of store.listSkillGrants<Grant>(id)) {
          if (!source.skills.some((s) => s.slug === item.slug && s.revision === item.revision)) {
            store.removeSkillGrant(skillKey(id, item.slug))
          }
        }
        return store.putSkillSource(source)
      })
    } catch (error) {
      if (creating) await rm(dir, { recursive: true, force: true })
      throw error
    }
  })
}

export function selectSkills(store: Store, body: Grant): Grant {
  const source = store.needSkillSource<Source>(required(body.source))
  const skill = source.skills.find((x) => x.slug === body.slug)
  ensure(skill && skill.revision === body.revision, '技能内容已更新，请重新选择', 409)
  ensure(Array.isArray(body.machines), '请选择机器')
  const machines = [...new Set(body.machines)]
  for (const id of machines) store.needMachine(required(id))
  const key = skillKey(source.id, skill.slug)
  for (const item of store.listSkillGrants<Grant>()) {
    const otherKey = skillKey(item.source, item.slug)
    if (otherKey !== key && item.slug.normalize('NFC').toLowerCase() === skill.slug.normalize('NFC').toLowerCase()) {
      ensure(!machines.some((m) => item.machines.includes(m)), '其他技能源已在此机器使用同名技能', 409)
    }
  }
  const grant: Grant = { source: source.id, slug: skill.slug, revision: skill.revision, machines }
  if (machines.length) store.putSkillGrant(key, grant)
  else store.removeSkillGrant(key)
  return grant
}

export function catalog(store: Store, node: string) {
  store.needMachine(required(node))
  return store.listSkillGrants<Grant>().flatMap((item) => {
    if (!item.machines.includes(node)) return []
    const skill = store
      .getSkillSource<Source>(item.source)
      ?.skills.find((s) => s.slug === item.slug && s.revision === item.revision)
    return skill ? [{ ...skill, source: item.source }] : []
  })
}

export async function bundle(store: Store, node: string, source: string, slug: string, revision: string) {
  const dir = cacheDir(store, source)
  const authorized = () =>
    ensure(
      catalog(store, node).some((s) => s.source === source && s.slug === slug && s.revision === revision),
      '请重新选择此版本及机器',
      403,
    )
  return exclusive(dir, async () => {
    authorized()
    const src = store.needSkillSource<Source>(source)
    const found = (await scan(dir, src)).find((f) => f.skill.slug === slug)
    ensure(found?.skill.revision === revision, '技能快照已变化', 409)
    const files = await readObjects(dir, found.files)
    authorized()
    return {
      source,
      slug,
      revision,
      files: found.files.map(({ name, executable }, i) => ({
        name,
        executable,
        data: files[i].toString('base64'),
      })),
    }
  })
}

export const route: Route = ({ method, url, body, store }) => {
  const path = url.pathname
  if (path === '/api/skill-sources') {
    if (method === 'POST') return update(store, body)
    return { sources: store.listSkillSources<Source>(), grants: store.listSkillGrants<Grant>() } satisfies Registry
  }
  if (path === '/api/skills') {
    if (method === 'POST') return store.write(() => selectSkills(store, body))
    return catalog(store, required(url.searchParams.get('node')))
  }
}
