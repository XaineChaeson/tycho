import { createHash } from 'node:crypto'
import {
  constants,
  copyFileSync,
  createReadStream,
  existsSync,
  lstatSync,
  mkdirSync,
  realpathSync,
  renameSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { Project, Topic } from '../contracts/api.ts'
import { ensure, uid } from '../contracts/errors.ts'
import { Hub } from '../host/hub.ts'
import type { Rule, Work } from '../modules/work.ts'
import { Store } from '../store/store.ts'
import { inside } from '../util/path.ts'

type Row = Record<string, any>

const parseTimestamp = (s: string) => Date.parse(s) || 0
const parseJson = (s: string | undefined, empty: any = {}) => (s ? JSON.parse(s) : empty)

function validatePart(id: string): string {
  ensure(typeof id === 'string' && /^[a-zA-Z0-9_-]+$/.test(id), '不支持的旧文件编号')
  return id
}

const projectScope = (r: Row) => r.lead_id || r.project_id

async function digestFile(filePath: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(filePath)) hash.update(chunk)
  return hash.digest('hex')
}

// Input is a 2.9.44 backup. Do not upgrade it or open it as a live target.
// The entire target remains unpublished until all rows and files pass reconciliation.
export async function import44(source: string, dest: string) {
  const root = realpathSync(dirname(source))
  const output = resolve(dest)
  ensure(!existsSync(output) && !inside(root, output), '目标必须是备份目录外的新目录')
  const db = new DatabaseSync(source, { readOnly: true })
  const stage = `${output}-staging-${uid()}`
  const stats: Record<string, number> = {}
  const gaps: Record<string, string[]> = {}
  const recordGap = (type: string, id: string) => {
    ;(gaps[type] ??= []).push(id)
  }

  let store: Store | undefined
  try {
    db.exec('PRAGMA query_only=on;PRAGMA trusted_schema=off;BEGIN')
    ensure(db.prepare('PRAGMA quick_check').get()?.quick_check === 'ok', '旧账本完整性检查失败')
    const setting = (key: string) =>
      parseJson(db.prepare('SELECT value_json FROM setting WHERE key=? ORDER BY rowid DESC LIMIT 1').get(key)?.value_json as string)
    ensure(setting('schema_version') === 73, '只接受 2.9.44 的 v73 账本')

    const sql = (statement: string) => db.prepare(statement).iterate() as Iterable<Row>
    const tables = [...sql("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'")]
    for (const table of tables) {
      ensure(/^\w+$/.test(table.name), '未知的数据表名称')
      stats[table.name] = Number(db.prepare(`SELECT count(*) AS n FROM "${table.name}"`).get()!.n)
    }

    store = new Store(join(stage, 'host.db'))
    const s = store
    const hub = new Hub(s)
    const identities = setting('project_identities_v1')
    const machines = new Map([...sql('SELECT id,uid FROM machine')].map((r) => [r.id, r.uid]))
    const contexts = new Map([...sql('SELECT * FROM router_context ORDER BY created_at,id')].map((r) => [r.segment_id, r]))

    s.write(() => {
      for (const p of sql('SELECT * FROM project')) {
        const entry: Project = {
          id: p.id,
          name: p.name,
          order: p.sort_order,
          icon: identities[p.id]?.value,
          machines: parseJson(p.machines_json, []),
          group: p.category ?? undefined,
          archived: Boolean(p.archived_at),
          chat: !p.paused_at,
        }
        s.putProject(entry)
      }

      for (const c of sql('SELECT * FROM project_lead')) {
        s.needProject(c.project_id)
        s.putProject({
          id: c.id,
          parent: c.project_id,
          name: c.name,
          note: c.charter,
          chat: !c.paused_at,
          order: c.sort_order,
          archived: c.state === 'retired',
        })
      }

      for (const row of sql('SELECT * FROM router_segment ORDER BY seq')) {
        const project = projectScope(row)
        const context = contexts.get(row.id)
        const launch = parseJson(context?.launch_json)
        const cwd = launch.router_cwd?.path ?? launch.code_dir ?? ''
        const node = context?.host_machine_uid ?? launch.native_machine_uid ?? ''
        const driver = launch.executor ?? ''
        const ref = context?.session_ref
        const topic: Topic = {
          id: row.id,
          project,
          node,
          driver,
          cwd,
          updated: parseTimestamp(row.created_at),
          settings: {},
          name: `话题 ${row.seq}`,
        }
        const linked =
          ref &&
          cwd &&
          node &&
          driver &&
          launch.machine_id &&
          machines.get(launch.machine_id) === node &&
          launch.privilege_domain === 'trusted' &&
          launch.execution_origin === 'owner' &&
          launch.native_profile &&
          launch.local_access === 'controller' &&
          !context?.credential_ref

        if (linked && context?.state === 'open') {
          topic.thread = ref
        } else {
          recordGap('unboundTopics', row.id)
          if (ref) s.putMeta('priorThread', row.id, { ref, node, cwd, driver }, project)
          topic.node = ''
        }
        s.putTopic(topic)
        s.putWork<Work>({
          id: row.id,
          topic: row.id,
          name: topic.name,
          project,
          state: row.closed_at ? 'done' : 'open',
          notes: [],
          version: 0,
          at: topic.updated,
        })
      }

      const notes = new Map<string, Work>()
      for (const row of sql('SELECT * FROM message ORDER BY at,id')) {
        if (!row.segment_id) {
          recordGap('messagesWithoutTopic', row.id)
          continue
        }
        const topic = s.needTopic(row.segment_id)
        ensure(topic.project === projectScope(row), '历史消息与话题项目不一致')
        const input = row.direction === 'in'
        const at = parseTimestamp(row.at)
        const entry = {
          id: row.id,
          type: (input ? 'user' : row.final ? 'answer' : 'progress') as 'user' | 'answer' | 'progress',
          text: row.text,
          state: row.state,
          turn: row.id,
          detail: { channel: row.channel, legacy: true, files: parseJson(row.attachments_json, []) },
        }
        s.insertEntryEvent(topic.id, entry, at, `history:${row.id}`)
        if (input) {
          s.putReceipt({ id: row.id, topic: topic.id, state: row.state || 'unconfirmed', at })
          if (['console', 'wecom', 'weixin'].includes(row.channel)) {
            const w = notes.get(topic.id) ?? s.needWork<Work>(topic.id)
            if (!w.notes.length && row.text) topic.name = w.name = row.text.slice(0, 60)
            w.notes.push({ id: row.id, kind: 'request', text: row.text, by: row.channel, at })
            w.at = at
            w.version++
            notes.set(w.id, w)
          }
        }
        topic.updated = at
        s.putTopic(topic)
      }
      for (const w of notes.values()) s.putWork(w)

      for (const row of sql('SELECT * FROM task')) {
        const project = projectScope(row)
        if (!project) {
          recordGap('unassignedTasks', row.id)
          continue
        }
        const at = parseTimestamp(row.created_at)
        s.putWork<Work>({
          id: row.id,
          name: row.title,
          project,
          version: 1,
          at,
          state: row.closed_at ? 'done' : 'paused',
          notes: [{ id: row.id, kind: 'request', text: row.goal, at, by: row.created_by }],
        })
        s.putMeta(
          'taskSource',
          row.id,
          { state: row.state, revision: row.revision, goal: row.goal, scope: row.scope, acceptance: row.acceptance },
          project,
        )
      }

      for (const row of sql('SELECT * FROM trigger_rule WHERE deleted_at IS NULL')) {
        const project = projectScope(row)
        const params = parseJson(row.params_json)
        const run = params.execution
        const rule: Rule = {
          id: row.id,
          project,
          title: row.name,
          text: row.instruction,
          work: run?.work_id,
          mode: run?.mode,
          binding: '',
          enabled: false,
          next: null,
          missed: row.missed === 'skip' ? 'skip' : 'once',
          tz: params.schedule?.zone || 'UTC',
          cron: params.schedule?.expression,
          error: '历史规则未启用，请核对时间和接收位置',
        }
        s.putRule(rule)
        recordGap('suspendedRules', row.id)
      }

      for (const row of sql('SELECT id,name FROM wiki_vault')) recordGap('gitCheckoutRequired', row.id)
      for (const row of sql('SELECT id FROM skill_source')) recordGap('skillSourceRequired', row.id)
      for (const row of sql("SELECT id FROM approval WHERE state='open'")) recordGap('priorApprovals', row.id)
    })

    mkdirSync(join(stage, 'files'), { mode: 0o700 })
    for (const row of sql('SELECT * FROM project_file')) {
      const filePath = join(root, 'projects', validatePart(row.project_id), 'files', validatePart(row.id))
      if (!existsSync(filePath)) {
        recordGap('missingFiles', row.id)
        continue
      }
      ensure(inside(root, realpathSync(filePath)) && lstatSync(filePath).isFile(), '附件路径无效')
      const target = join(stage, 'files', row.id)
      copyFileSync(filePath, target, constants.COPYFILE_EXCL)
      ensure(lstatSync(target).size === row.size && (await digestFile(target)) === row.sha256, '附件内容校验失败')
      s.putFile({ path: row.id, name: row.name, project: row.project_id, size: row.size, mime: row.mime })
    }

    const result = {
      stats,
      gaps,
      topics: s.listTopics().length,
      projects: s.listProjects().length,
      work: s.listWork().length,
      entries: hub.seq,
    }
    ensure(result.projects === stats.project + stats.project_lead && result.topics === stats.router_segment, '项目或话题数量不一致')
    ensure(result.entries + (gaps.messagesWithoutTopic?.length ?? 0) === stats.message, '消息数量不一致')
    ensure(!s.listOutbox().length, '导入不能触发执行')
    s.putMeta('migration', 'v73', result)
    store.close()
    store = undefined
    renameSync(stage, output)
    return result
  } finally {
    store?.close()
    db.close()
  }
}
