import { isFilesCategory, matchesCatalogCategory, type FilesCategoryTab } from '../shared/file-catalog.ts';
import { statSync } from 'node:fs';
import { FINAL_MESSAGE_REF } from '../shared/report.ts';
import type { Db } from './db.ts';
import { InputError } from './errors.ts';
import type { RunRow } from './ledger.ts';
import { isEphemeralProjectFile, isProjectFileKind, projectFilePath, toProjectFileSummary, type ProjectFileRow } from './project-files.ts';
import { containedArtifactPath, nameIsSafe, registrationDir } from './releases.ts';
import { reportFilesOf } from './reports.ts';
import type { HeldArtifacts } from './review.ts';
import { RUN_REPORT_ACTION } from './run-report.ts';

export interface CatalogQuery {
  kind: string | null;
  q?: string;
  category?: string | null;
  cursor: string | null;
  limit: number;
}
type Run = Pick<RunRow, 'id' | 'task_id' | 'task_revision' | 'receipt_json' | 'artifacts_json' | 'releases_dropped_at'> & { task_title: string };
type Group = { at: string; id: string; owner: string; source: 'project_file' | 'registration' | 'receipt' | 'report' };
type Position = [at: string, id: string, index: number];

function positionOf(query: CatalogQuery, projectId: string, filterKey: string | null): Position | undefined {
  if (query.cursor === null) return;
  try {
    const cursor = JSON.parse(Buffer.from(query.cursor, 'base64url').toString('utf8'));
    if (Array.isArray(cursor) && cursor.length === 5 && cursor[0] === projectId && cursor[1] === filterKey
      && typeof cursor[2] === 'string' && typeof cursor[3] === 'string' && Number.isSafeInteger(cursor[4]) && cursor[4] >= 0) {
      return [cursor[2], cursor[3], cursor[4]];
    }
  } catch { /* Reject malformed or mismatched cursors at the same boundary. */ }
  throw new InputError('文件目录游标无效');
}

// Only reconcile a receipt spelling with the current Run's registration. Never open a receipt path.
function declaredFileName(ref: string, runId: string): string {
  const prefix = 'runs/' + runId + '/artifacts/';
  return ref.startsWith(prefix) ? ref.slice(prefix.length) : ref.replace(/^(?:\.\.?[\\/])?artifacts[\\/]/, '');
}

function localArtifact(dataDir: string, held: HeldArtifacts, name: string, bytes: number) {
  if (held.releases_dropped_at !== null) return 'cleared';
  const registration = held.registration;
  if (!registration || !nameIsSafe(held.run_id) || !nameIsSafe(registration.id)) return 'missing';
  const file = containedArtifactPath(registrationDir(dataDir, held.run_id, registration.id), name);
  return file && statSync(file, { throwIfNoEntry: false })?.size === bytes ? 'local' : 'missing';
}

// Only group keys enter the sort. Bodies, snapshots, filesystem checks and node readers have no role in pagination.
export function projectFileCatalog(db: Pick<Db, 'all' | 'get'>, heldOf: (run: Run) => HeldArtifacts,
  projectId: string, dataDir: string, releasesDir: string, query: CatalogQuery, ephemeralTtlMs: number) {
  const { kind, limit } = query;
  if (kind !== null && kind !== 'report' && kind !== 'ephemeral' && !isProjectFileKind(kind)) throw new InputError('未知的文件目录分类');
  const keyword = query.q?.trim().toLowerCase() ?? '';
  const category = query.category ?? null;
  if (category !== null && !isFilesCategory(category)) throw new InputError('未知的文件目录分类');
  const filterKey = keyword || category ? JSON.stringify([kind, keyword, category]) : kind;
  const after = positionOf(query, projectId, filterKey);
  const sources: string[] = [];
  const params: string[] = [];
  // SQLite's built-in lower() folds ASCII. Fall back to Unicode folding in the projection for cased scripts.
  const filterProjectNames = Boolean(keyword) && [...keyword].every(ch => ch.charCodeAt(0) < 128 || ch.toUpperCase() === ch.toLowerCase());
  if (kind !== 'report') {
    sources.push(`SELECT created_at AS at, 'p:' || id AS id, id AS owner, 'project_file' AS source
      FROM project_file WHERE project_id = ?${isProjectFileKind(kind) ? ' AND kind = ?' : ''}
      ${filterProjectNames ? "AND instr(lower(name || ' ' || coalesce(summary, '')), ?) > 0" : ''}
      ${kind === 'ephemeral' ? "AND retention IS NOT 'project'" : ''}`);
    params.push(projectId);
    if (isProjectFileKind(kind)) params.push(kind);
    if (filterProjectNames) params.push(keyword);
  }
  const runs = ' FROM task JOIN run ON run.task_id = task.id WHERE task.project_id = ?';
  if (kind === null || kind === 'artifact') {
    sources.push(`SELECT json_extract(artifacts_json, '$.registration.at') AS at,
      'a:' || run.id || ':' || json_extract(artifacts_json, '$.registration.id') AS id, run.id AS owner, 'registration' AS source
      ${runs} AND json_type(artifacts_json, '$.registration.at') = 'text' AND json_type(artifacts_json, '$.registration.id') = 'text'`);
    params.push(projectId);
  }
  if (kind === null || kind === 'artifact' || kind === 'report') {
    const declarations = [];
    if (kind !== 'report') declarations.push("entry.value ->> 'kind' = 'file'");
    if (kind !== 'artifact') declarations.push("(entry.value ->> 'kind' = 'report' AND entry.value ->> 'ref' IS NOT ?)");
    sources.push(`SELECT coalesce(run.ended_at, run.created_at) AS at, 'd:' || run.id AS id, run.id AS owner, 'receipt' AS source
      ${runs} AND run.state = 'ended' AND EXISTS (SELECT 1 FROM json_each(receipt_json, '$.artifacts') entry
        WHERE entry.type = 'object' AND (${declarations.join(' OR ')}))`);
    params.push(projectId);
    if (kind !== 'artifact') params.push(FINAL_MESSAGE_REF);
  }
  if (kind === null || kind === 'report') {
    sources.push(`SELECT c.at AS at, 'r:' || run.id AS id, run.id AS owner, 'report' AS source FROM task
      JOIN run ON run.task_id = task.id JOIN change c ON c.run_id = run.id AND c.task_id = task.id
      WHERE task.project_id = ? AND c.action = ?`);
    params.push(projectId, RUN_REPORT_ACTION);
  }

  // Scanning a large search counts catalogue metadata. Only the returned page probes the filesystem.
  function entry<T extends object, L extends object>(file: T, locate: () => L) {
    return { file, read: () => ({ ...file, ...locate() }) };
  }
  function* entries(group: Group, skip: number, files: ReadonlyMap<string, ProjectFileRow>, runsById: ReadonlyMap<string, Run>) {
    if (skip && (group.source === 'project_file' || group.source === 'report')) return;
    if (group.source === 'project_file') {
      const row = files.get(group.owner);
      if (!row) return;
      const file = toProjectFileSummary(row);
      if (kind === 'ephemeral' && !file.is_ephemeral) return;
      const base = `/api/projects/${encodeURIComponent(projectId)}/files/${encodeURIComponent(row.id)}`;
      // Live references may protect a file past the time it becomes eligible for sweeping.
      const expires = Math.max(Date.parse(row.created_at), Date.parse(row.updated_at)) + ephemeralTtlMs;
      yield entry({ ...file, source: group.source, id: group.id, file_id: row.id,
        expires_at: file.is_ephemeral && Number.isFinite(expires) ? new Date(expires).toISOString() : null,
        retention: file.is_ephemeral ? 'temporary' : 'project' }, () => {
        const present = fileIsOnDisk(projectFilePath(dataDir, projectId, row.id));
        return { availability: present ? 'local' : 'missing', raw_url: present ? base + '/raw' : null,
          preview_url: present && file.previewable ? base + '/preview' : null };
      });
      return;
    }
    const run = runsById.get(group.owner);
    if (!run) return;
    const base = { task_id: run.task_id, task_title: run.task_title, task_revision: run.task_revision,
      run_id: run.id, created_at: group.at, is_ephemeral: false };
    const runUrl = '/api/runs/' + encodeURIComponent(run.id);
    const reportUrl = (ref: string) => runUrl + '/report?ref=' + encodeURIComponent(ref);
    if (group.source === 'report') {
      yield entry({ ...base, id: group.id, source: 'run_report', kind: 'report', name: '最后回复', ref: FINAL_MESSAGE_REF },
        () => ({ availability: 'local', report_url: reportUrl(FINAL_MESSAGE_REF) }));
      return;
    }
    const held = heldOf(run);
    if (group.source === 'registration') {
      for (const file of (held.registration?.files ?? []).slice(skip)) {
        yield entry({ ...base, id: 'a:' + run.id + ':' + file.name, source: 'run_artifact', kind: 'artifact', ref: file.name,
          name: file.name, size: file.bytes }, () => {
          const availability = localArtifact(releasesDir, held, file.name, file.bytes);
          return { availability, raw_url: availability === 'local' ? runUrl + '/artifact?name=' + encodeURIComponent(file.name) : null };
        });
      }
      return;
    }
    if (kind !== 'report') {
      const receipt = JSON.parse(run.receipt_json!);
      if (Array.isArray(receipt?.artifacts)) {
        const names = new Set(held.registration?.files.map(file => file.name));
        for (const item of receipt.artifacts) {
          if (item?.kind !== 'file' || typeof item.ref !== 'string') continue;
          const name = declaredFileName(item.ref, run.id);
          if (names.has(name)) continue;
          names.add(name);
          if (skip > 0) { skip--; continue; }
          yield entry({ ...base, id: 'a:' + run.id + ':' + name, source: 'run_artifact', kind: 'artifact', ref: item.ref, name },
            () => ({ availability: held.releases_dropped_at ? 'cleared' : 'not_retrieved', raw_url: null }));
        }
      }
    }
    if (kind === 'artifact') return;
    for (const [index, report] of reportFilesOf(run).entries()) {
      if (report.kind === 'final_message') continue;
      if (skip > 0) { skip--; continue; }
      const registered = held.registration?.files.find(f => f.name === report.name);
      yield entry({ ...base, id: group.id + ':r:' + index, source: 'run_report', kind: 'report', name: report.name, ref: report.ref }, () => {
        const availability = report.kind === 'invalid' ? 'invalid' : held.releases_dropped_at ? 'cleared' :
          registered ? localArtifact(releasesDir, held, registered.name, registered.bytes) : held.registration ? 'missing' : 'not_retrieved';
        return { availability, report_url: availability === 'local' || availability === 'not_retrieved' ? reportUrl(report.ref) : null };
      });
    }
  }

  type Item = ReturnType<typeof entries> extends Generator<infer T> ? T : never;
  const items: ReturnType<Item['read']>[] = [];
  // The same path named by several groups is looked at once.
  const onDisk = new Map<string, boolean>();
  const fileIsOnDisk = (path: string): boolean => {
    let present = onDisk.get(path);
    if (present === undefined) {
      present = statSync(path, { throwIfNoEntry: false })?.isFile() ?? false;
      onDisk.set(path, present);
    }
    return present;
  };
  // What the rail's "temporary" badge counts, by the same rule the page's items use, without
  // the page reading a hundred items itself.
  const ephemeralCount = db.all<Pick<ProjectFileRow, 'kind' | 'origin' | 'message_id' | 'retention' | 'mime'>>(
    'SELECT kind, origin, message_id, retention, mime FROM project_file WHERE project_id = ?', projectId,
  ).filter((row) => isEphemeralProjectFile(row as ProjectFileRow)).length;
  const counts: Record<FilesCategoryTab, number> = { all: 0, artifact: 0, report: 0, image: 0, data: 0, upload: 0, ephemeral: 0 };
  const countMatches = Boolean(keyword) && !after;
  let total = 0;
  let next: string | null = null;
  const answer = () => ({ items, next_cursor: next, ephemeral_count: ephemeralCount, ...(countMatches ? { total, counts } : {}) });
  let last: Position | undefined;
  let boundary = after;
  let inclusive = after !== undefined;
  for (;;) {
    const rows: Group[] = db.all(`SELECT * FROM (${sources.join(' UNION ALL ')})
      ${boundary ? `WHERE (at, id) ${inclusive ? '<=' : '<'} (?, ?)` : ''} ORDER BY at DESC, id DESC LIMIT ?`,
      ...params, ...(boundary ? [boundary[0], boundary[1]] : []), limit + 1);
    // The page's own metadata, read once per kind rather than once per item.
    const fileIds = [...new Set(rows.filter((row) => row.source === 'project_file').map((row) => row.owner))];
    const fileRows = fileIds.length === 0 ? [] : db.all<ProjectFileRow>(
      `SELECT * FROM project_file WHERE project_id = ? AND id IN (${fileIds.map(() => '?').join(', ')})`,
      projectId,
      ...fileIds,
    );
    const files = new Map(fileRows.map((row) => [row.id, row]));
    const runIds = [...new Set(rows.filter((row) => row.source !== 'project_file').map((row) => row.owner))];
    const runRows = runIds.length === 0 ? [] : db.all<Run>(
      `SELECT run.id, task_id, task.title AS task_title, task_revision, releases_dropped_at, receipt_json, artifacts_json
       FROM run JOIN task ON task.id = run.task_id WHERE run.id IN (${runIds.map(() => '?').join(', ')}) AND task.project_id = ?`,
      ...runIds,
      projectId,
    );
    const runsById = new Map(runRows.map((row) => [row.id, row]));
    for (const row of rows) {
      const skip = after && row.at === after[0] && row.id === after[1] ? after[2] + 1 : 0;
      let index = skip;
      for (const candidate of entries(row, skip, files, runsById)) {
        const item = candidate.file;
        const current: Position = [row.at, row.id, index++];
        if (keyword && ![item.name, 'task_title' in item ? item.task_title : null, 'summary' in item ? item.summary : null]
          .some(field => field?.toLowerCase().includes(keyword))) continue;
        if (countMatches) {
          for (const tab of Object.keys(counts) as FilesCategoryTab[]) {
            if (matchesCatalogCategory(item, tab)) counts[tab]++;
          }
        }
        if (category && !matchesCatalogCategory(item, category)) continue;
        total++;
        if (items.length < limit) {
          items.push(candidate.read());
          last = current;
        } else {
          next ??= Buffer.from(JSON.stringify([projectId, filterKey, ...last!])).toString('base64url');
          if (!countMatches) return answer();
        }
      }
    }
    if (rows.length <= limit) return answer();
    const tail = rows.at(-1)!;
    boundary = [tail.at, tail.id, 0];
    inclusive = false;
  }
}
