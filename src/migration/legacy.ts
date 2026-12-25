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
  rmSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { FileRef, Project, Topic } from '../contracts/api.ts'
import { ensure, uid } from '../contracts/errors.ts'
import { canonicalDigest } from '../host/hub.ts'
import type { Rule, Work } from '../modules/work.ts'
import { Store } from '../store/store.ts'
import { inside } from '../util/path.ts'

type Row = Record<string, any>

export interface Import44Options {
  /** Directory containing `projects/<projectId>/files/<fileId>`. Defaults to `dirname(source)`. */
  filesRoot?: string
}

const COMPLETED_IN_STATES = new Set(['done', 'processed', 'completed'])
const COMPLETED_OUT_STATES = new Set(['done', 'processed', 'sent', 'completed'])

const parseTimestamp = (s: string | null | undefined): number => (s ? Date.parse(s) || 0 : 0)

function parseJson<T = any>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback
  try {
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

function validatePart(id: string): string {
  ensure(typeof id === 'string' && /^[a-zA-Z0-9_-]+$/.test(id), '不支持的旧文件编号')
  return id
}

const projectScope = (r: Row): string => r.lead_id || r.project_id

async function digestFile(filePath: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(filePath)) hash.update(chunk)
  return hash.digest('hex')
}

interface EvaluatedContext {
  row: Row
  launch: Row
  cwd: string
  node: string
  driver: string
  ref: string
  trusted: boolean
}

function evaluateContext(row: Row, machineIdToUid: Map<string, string>): EvaluatedContext {
  const launch = parseJson<Row>(row.launch_json, {})
  const cwd = String(launch.router_cwd?.path ?? launch.code_dir ?? launch.cwd ?? '')
  const node = String(row.host_machine_uid ?? launch.native_machine_uid ?? '')
  const driver = String(launch.executor ?? '')
  const ref = String(row.session_ref ?? '')
  const trusted = Boolean(
    ref &&
      cwd &&
      node &&
      driver &&
      launch.machine_id &&
      machineIdToUid.get(String(launch.machine_id)) === node &&
      launch.privilege_domain === 'trusted' &&
      launch.execution_origin === 'owner' &&
      launch.native_profile &&
      launch.local_access === 'controller' &&
      !row.credential_ref,
  )
  return { row, launch, cwd, node, driver, ref, trusted }
}

/**
 * Pick the authoritative context for a legacy `router_segment`:
 * 1. Latest `open` + trusted owner controller context
 * 2. Latest `open` context without a managed credential override
 * 3. Latest trusted owner controller context (even if closed, for `priorThread` metadata)
 * 4. Latest context row by `(created_at, id)`
 */
function selectBestContext(rows: Row[], machineIdToUid: Map<string, string>): EvaluatedContext | undefined {
  if (!rows.length) return undefined
  const evaluated = rows.map((row) => evaluateContext(row, machineIdToUid))
  const pickLast = (pred: (c: EvaluatedContext) => boolean): EvaluatedContext | undefined => {
    for (let i = evaluated.length - 1; i >= 0; i -= 1) {
      if (pred(evaluated[i]!)) return evaluated[i]
    }
    return undefined
  }
  return (
    pickLast((c) => c.row.state === 'open' && c.trusted) ??
    pickLast((c) => c.row.state === 'open' && !c.row.credential_ref) ??
    pickLast((c) => c.trusted) ??
    evaluated.at(-1)
  )
}

function normalizeAttachments(raw: unknown, linkedFiles: Row[]): FileRef[] {
  const seen = new Set<string>()
  const out: FileRef[] = []
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (!item || typeof item !== 'object') continue
      const obj = item as Record<string, unknown>
      const path = String(obj.path ?? obj.id ?? '')
      if (!path || seen.has(path)) continue
      seen.add(path)
      const mime = typeof obj.mime === 'string' && obj.mime ? obj.mime : undefined
      out.push({ path, name: String(obj.name ?? path), ...(mime ? { mime } : {}) })
    }
  }
  for (const file of linkedFiles) {
    const path = String(file.id)
    if (!path || seen.has(path)) continue
    seen.add(path)
    const mime = typeof file.mime === 'string' && file.mime ? file.mime : undefined
    out.push({ path, name: String(file.name ?? path), ...(mime ? { mime } : {}) })
  }
  return out
}

// Input is a 2.9.44 backup (or stopped data directory). Never upgrade or open it as a live target.
// The entire target remains unpublished until all rows and files pass reconciliation.
export async function import44(source: string, dest: string, options: Import44Options = {}) {
  const backupRoot = realpathSync(dirname(source))
  const filesRoot = realpathSync(options.filesRoot ?? dirname(source))
  const output = resolve(dest)
  ensure(
    !existsSync(output) && !inside(backupRoot, output) && !inside(filesRoot, output),
    '目标必须是备份目录外的新目录',
  )

  const db = new DatabaseSync(source, { readOnly: true })
  const stage = `${output}-staging-${uid()}`
  const stats: Record<string, number> = {}
  const gaps: Record<string, string[]> = {}
  const recordGap = (type: string, id: string): void => {
    ;(gaps[type] ??= []).push(id)
  }

  let store: Store | undefined
  let published = false

  try {
    db.exec('PRAGMA query_only=on;PRAGMA trusted_schema=off;BEGIN')
    ensure(db.prepare('PRAGMA quick_check').get()?.quick_check === 'ok', '旧账本完整性检查失败')

    const settingStmt = db.prepare('SELECT value_json FROM setting WHERE key=? ORDER BY rowid DESC LIMIT 1')
    const rawSetting = (key: string): string | undefined => {
      const row = settingStmt.get(key) as { value_json?: string } | undefined
      return row?.value_json
    }
    const setting = <T = any>(key: string, fallback?: T): T => {
      const raw = rawSetting(key)
      if (raw === undefined) return fallback as T
      return parseJson<T>(raw, fallback as T)
    }
    const settingObject = (key: string): Row | undefined => {
      const val = setting<unknown>(key, undefined)
      if (typeof val === 'string') {
        const inner = parseJson<unknown>(val, undefined)
        return inner && typeof inner === 'object' && !Array.isArray(inner) ? (inner as Row) : undefined
      }
      return val && typeof val === 'object' && !Array.isArray(val) ? (val as Row) : undefined
    }

    ensure(setting('schema_version') === 73, '只接受 2.9.44 的 v73 账本')

    const sql = (statement: string) => db.prepare(statement).iterate() as Iterable<Row>
    const tables = [...sql("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'")]
    for (const table of tables) {
      ensure(/^\w+$/.test(table.name), '未知的数据表名称')
      stats[table.name] = Number(db.prepare(`SELECT count(*) AS n FROM "${table.name}"`).get()!.n)
    }

    store = new Store(join(stage, 'host.db'))
    const s = store

    const identities = setting<Record<string, Row>>('project_identities_v1', {}) ?? {}
    const sidebarGroups = setting<Row | undefined>('project_sidebar_groups_v1', undefined)

    // Index all machines (for id -> uid mapping) and collect registered folders per machine_uid
    const allMachines = [...sql('SELECT * FROM machine ORDER BY rowid')]
    const machineIdToUid = new Map<string, string>()
    for (const m of allMachines) {
      if (m.id && m.uid) machineIdToUid.set(String(m.id), String(m.uid))
    }

    const foldersByUid = new Map<string, Set<string>>()
    const projects = [...sql('SELECT * FROM project ORDER BY rowid')]
    for (const p of projects) {
      for (const src of parseJson<Row[]>(p.sources_json, [])) {
        if (src?.kind === 'folder' && typeof src.machine_uid === 'string' && typeof src.path === 'string') {
          let set = foldersByUid.get(src.machine_uid)
          if (!set) {
            set = new Set<string>()
            foldersByUid.set(src.machine_uid, set)
          }
          set.add(src.path)
        }
      }
    }

    // Group router_context rows per segment_id in chronological order for smart selection
    const contextsBySegment = new Map<string, Row[]>()
    for (const ctx of sql('SELECT * FROM router_context ORDER BY created_at, id')) {
      if (!ctx.segment_id) continue
      const list = contextsBySegment.get(ctx.segment_id)
      if (list) list.push(ctx)
      else contextsBySegment.set(ctx.segment_id, [ctx])
    }

    // Pre-index project_file rows by message_id so attachments linked via FK are also preserved
    const filesByMessage = new Map<string, Row[]>()
    for (const f of sql('SELECT * FROM project_file ORDER BY rowid')) {
      if (!f.message_id) continue
      const list = filesByMessage.get(f.message_id)
      if (list) list.push(f)
      else filesByMessage.set(f.message_id, [f])
    }

    let importedMessages = 0

    s.write(() => {
      if (sidebarGroups && typeof sidebarGroups === 'object') {
        s.putMeta('sidebarGroups', 'default', sidebarGroups)
      }

      // 1. Permanent machines (id -> uid normalized so Host Machine.id === machine.uid)
      for (const m of allMachines) {
        if (m.ephemeral || m.left_at || m.destroyed_at || m.pool_id) continue
        const uidVal = String(m.uid)
        const paired = settingObject(`paired_node_user.${uidVal}`)
        if (paired) {
          s.putMeta('pairedNodeUser', uidVal, paired, uidVal)
        }
        s.putMachine({
          id: uidVal,
          name: String(m.note || m.host || m.id),
          user: typeof paired?.user === 'string' ? paired.user : undefined,
          online: false,
          platform: String(m.platform ?? ''),
          drivers: [],
          folders: [...(foldersByUid.get(uidVal) ?? [])],
        })
        s.putMeta(
          'legacyMachine',
          String(m.id),
          { id: String(m.id), uid: uidVal, host: String(m.host ?? ''), nodeId: String(m.node_id ?? '') },
          uidVal,
        )
      }

      // 2. Main projects (resolve machine IDs -> UIDs, project_native_machines.*, project_scheduler.*)
      const projectSchedulerMap = new Map<string, boolean>()
      for (const p of projects) {
        const schedulerRaw = setting<unknown>(`project_scheduler.${p.id}`, undefined)
        const schedulerEnabled = schedulerRaw === undefined ? true : schedulerRaw === true
        projectSchedulerMap.set(p.id, schedulerEnabled)

        const pnm = settingObject(`project_native_machines.${p.id}`)
        if (pnm) {
          s.putMeta('projectNativeMachines', p.id, pnm, p.id)
        }

        let resolvedMachines: string[]
        if (pnm && !pnm.inherited && Array.isArray(pnm.machines)) {
          resolvedMachines = [
            ...new Set(
              pnm.machines
                .map((entry: Row) => (typeof entry?.machine_uid === 'string' ? entry.machine_uid : ''))
                .filter(Boolean),
            ),
          ]
        } else {
          const rawMachines = parseJson<string[]>(p.machines_json, [])
          resolvedMachines = [
            ...new Set(rawMachines.map((id) => machineIdToUid.get(id) ?? id).filter(Boolean)),
          ]
        }

        if (identities[p.id]) {
          s.putMeta('projectIdentity', p.id, identities[p.id], p.id)
        }

        const entry: Project = {
          id: p.id,
          name: p.name,
          order: p.sort_order,
          icon: identities[p.id]?.value,
          machines: resolvedMachines,
          group: p.category ?? undefined,
          archived: Boolean(p.archived_at),
          chat: !p.paused_at && schedulerEnabled,
        }
        s.putProject(entry)
      }

      // 3. Sub-projects (`project_lead`)
      for (const c of sql('SELECT * FROM project_lead ORDER BY rowid')) {
        s.needProject(c.project_id)
        const parentScheduler = projectSchedulerMap.get(c.project_id) ?? true
        s.putProject({
          id: c.id,
          parent: c.project_id,
          name: c.name,
          note: c.charter,
          chat: !c.paused_at && parentScheduler,
          order: c.sort_order,
          archived: c.state === 'retired',
        })
      }

      // 4. Topics (`router_segment`) + smart `router_context` selection + `work_title.*` + `native_workspace.*`
      const explicitWorkTitles = new Set<string>()
      for (const row of sql('SELECT * FROM router_segment ORDER BY seq')) {
        const project = projectScope(row)
        const selected = selectBestContext(contextsBySegment.get(row.id) ?? [], machineIdToUid)
        const workspace = settingObject(`native_workspace.${row.id}`)
        if (workspace) {
          s.putMeta('nativeWorkspace', row.id, workspace, project)
        }

        const nativeWork = settingObject(`native_work.${row.id}`)
        if (nativeWork) {
          s.putMeta('nativeWork', row.id, nativeWork, project)
        }

        const explicitTitle = setting<unknown>(`work_title.${row.id}`, undefined)
        const title =
          typeof explicitTitle === 'string' && explicitTitle.trim()
            ? explicitTitle.trim()
            : `话题 ${row.seq}`
        if (typeof explicitTitle === 'string' && explicitTitle.trim()) {
          explicitWorkTitles.add(row.id)
        }

        const wsPath = typeof workspace?.path === 'string' ? workspace.path : ''
        const cwd = selected?.cwd || wsPath
        const node = selected?.node ?? ''
        const driver = selected?.driver ?? ''
        const ref = selected?.ref ?? ''

        const topic: Topic = {
          id: row.id,
          project,
          node,
          driver,
          cwd,
          revision: Number(row.model_selection_version ?? 0),
          updated: parseTimestamp(row.created_at),
          settings: {},
          name: title,
        }

        if (selected?.trusted && selected.row.state === 'open') {
          topic.thread = ref
        } else {
          recordGap('unboundTopics', row.id)
          if (ref) {
            s.putMeta('priorThread', row.id, { ref, node, cwd, driver }, project)
          }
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

      // 5. Historical messages -> clean completed vs unconfirmed migrated events & receipts
      const notes = new Map<string, Work>()
      for (const row of sql('SELECT * FROM message ORDER BY at, id')) {
        if (!row.segment_id) {
          recordGap('messagesWithoutTopic', row.id)
          continue
        }
        const topic = s.needTopic(row.segment_id)
        ensure(topic.project === projectScope(row), '历史消息与话题项目不一致')

        const at = parseTimestamp(row.at)
        const files = normalizeAttachments(
          parseJson<unknown>(row.attachments_json, []),
          filesByMessage.get(row.id) ?? [],
        )
        const input = row.direction === 'in'
        importedMessages += 1

        if (input) {
          const completed = COMPLETED_IN_STATES.has(String(row.state ?? ''))
          const digest = canonicalDigest([topic.id, row.text, files.length ? files : undefined, undefined])
          if (completed) {
            s.insertEntryEvent(
              topic.id,
              {
                id: row.id,
                type: 'user',
                text: row.text,
                state: 'completed',
                turn: row.id,
                detail: { channel: row.channel, legacy: true, legacyId: row.id, completed: true, files },
              },
              at,
              `history:${row.id}`,
            )
            s.putReceipt({ id: row.id, topic: topic.id, digest, state: 'completed', at })
          } else {
            const originalState = String(row.state ?? 'unknown')
            s.insertEntryEvent(
              topic.id,
              {
                id: row.id,
                type: 'user',
                text: row.text,
                state: 'unconfirmed',
                turn: row.id,
                detail: {
                  channel: row.channel,
                  legacy: true,
                  legacyId: row.id,
                  unconfirmed: true,
                  originalState,
                  files,
                },
              },
              at,
              `history:${row.id}`,
            )
            s.insertEntryEvent(
              topic.id,
              {
                id: row.id,
                type: 'status',
                text: '历史请求尚未确认，未自动重放。',
                state: 'unconfirmed',
                turn: row.id,
                detail: { legacy: true, legacyId: row.id, originalState },
              },
              at,
              `history:${row.id}:status`,
            )
            s.putReceipt({ id: row.id, topic: topic.id, digest, state: 'unconfirmed', at })
          }

          if (['console', 'wecom', 'weixin'].includes(row.channel)) {
            const w = notes.get(topic.id) ?? s.needWork<Work>(topic.id)
            if (!explicitWorkTitles.has(topic.id) && !w.notes.length && row.text) {
              topic.name = w.name = row.text.slice(0, 60)
            }
            w.notes.push({ id: row.id, kind: 'request', text: row.text, by: row.channel, at })
            w.at = at
            w.version++
            notes.set(w.id, w)
          }
        } else {
          const isAnswer = Boolean(row.final) || row.state === 'done'
          const completed = isAnswer || COMPLETED_OUT_STATES.has(String(row.state ?? ''))
          s.insertEntryEvent(
            topic.id,
            {
              id: row.id,
              type: isAnswer ? 'answer' : 'progress',
              text: row.text,
              state: completed ? 'completed' : (row.state ?? undefined),
              turn: row.id,
              detail: {
                channel: row.channel,
                legacy: true,
                legacyId: row.id,
                ...(completed ? { completed: true } : {}),
                files,
              },
            },
            at,
            `history:${row.id}`,
          )
        }

        topic.updated = at
        s.putTopic(topic)
      }
      for (const w of notes.values()) s.putWork(w)

      // 6. Legacy tasks (read-only archive work records)
      for (const row of sql('SELECT * FROM task ORDER BY rowid')) {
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

      // 7. Scheduled rules (all imported suspended pending owner verification)
      for (const row of sql('SELECT * FROM trigger_rule WHERE deleted_at IS NULL ORDER BY rowid')) {
        const project = projectScope(row)
        const params = parseJson<Row>(row.params_json, {})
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

      for (const row of sql('SELECT id, name FROM wiki_vault ORDER BY rowid')) recordGap('gitCheckoutRequired', row.id)
      for (const row of sql('SELECT id FROM skill_source ORDER BY rowid')) recordGap('skillSourceRequired', row.id)
      for (const row of sql("SELECT id FROM approval WHERE state='open' ORDER BY rowid")) recordGap('priorApprovals', row.id)
    })

    // 8. Copy and SHA-256 verify project files from `filesRoot`
    mkdirSync(join(stage, 'files'), { mode: 0o700 })
    for (const row of sql('SELECT * FROM project_file ORDER BY rowid')) {
      const filePath = join(filesRoot, 'projects', validatePart(row.project_id), 'files', validatePart(row.id))
      if (!existsSync(filePath)) {
        recordGap('missingFiles', row.id)
        continue
      }
      ensure(inside(filesRoot, realpathSync(filePath)) && lstatSync(filePath).isFile(), '附件路径无效')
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
      entries: importedMessages,
    }
    ensure(
      result.projects === stats.project + stats.project_lead && result.topics === stats.router_segment,
      '项目或话题数量不一致',
    )
    ensure(result.entries + (gaps.messagesWithoutTopic?.length ?? 0) === stats.message, '消息数量不一致')
    ensure(!s.listOutbox().length && !s.countInflight(), '导入不能触发执行')
    s.putMeta('migration', 'v73', result)
    store.close()
    store = undefined
    renameSync(stage, output)
    published = true
    return result
  } finally {
    store?.close()
    db.close()
    if (!published && existsSync(stage)) {
      rmSync(stage, { recursive: true, force: true, maxRetries: 4 })
    }
  }
}
