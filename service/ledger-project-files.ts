// The release mark and the project copy must serialize on the same Host transaction.
import { extractProjectFileIds } from '../runner/snapshot.ts';
import { extname } from 'node:path';
import { realpathSync } from 'node:fs';
import { readBoundArtifact } from './artifact-file.ts';
import { nowIso, writeChange, type Ctx, type Db } from './db.ts';
import type { Degraded } from './degraded.ts';
import { InputError } from './errors.ts';
import { ulid } from './ids.ts';
import { RUN_META_COLUMNS } from './ledger-run-queries.ts';
import type { RunMetaRow } from './ledger.ts';
import {
  isImportedArtifact, isProjectFileKind, isProjectFileOrigin, isRasterImageMime, MAX_IMAGE_FILE_BYTES, MAX_PROJECT_FILE_BYTES,
  normalizeProjectFileName, normalizeProjectFileMime,
  readAttachedFile, removeProjectFileBytes, writeProjectFileBytes,
  type ProjectFileKind, type ProjectFileOrigin, type ProjectFileRow,
} from './project-files.ts';
import { artifactSubpathIsUsable, containedArtifactPath, nameIsSafe, type ReleaseFile } from './releases.ts';
import type { HeldArtifacts } from './review.ts';

interface ArtifactSource extends ReleaseFile {
  task_id: string;
  run_id: string;
  registration_id: string;
}

type RequiredFile = Pick<ProjectFileRow, 'id' | 'size' | 'sha256'>;

// A scope can contain a verbatim copy of the attachment block. Only the tool transaction
// knows what was selected, and this evidence must survive deletion of the project file.
function requiredFiles(db: Db, taskId: string): RequiredFile[] {
  const row = db.get<{ detail_json: string }>(`SELECT detail_json FROM change INDEXED BY change_by_task_seq
    WHERE task_id = ? AND action = 'task.require_files' ORDER BY seq DESC LIMIT 1`, taskId);
  return row ? JSON.parse(row.detail_json).files : [];
}

export function bindTaskImports(db: Db, taskId: string, files: ProjectFileRow[] | undefined, ctx: Ctx) {
  const selected = files?.filter(isImportedArtifact);
  if (!selected?.length) return;
  const required = new Map(requiredFiles(db, taskId).map(file => [file.id, file]));
  for (const { id, size, sha256 } of selected) {
    const previous = required.get(id);
    if (previous && (previous.size !== size || previous.sha256 !== sha256)) throw new InputError(`转存文件 ${id} 已变更`);
    required.set(id, { id, size, sha256 });
  }
  writeChange(db, 'task.require_files', ctx, { taskId }, { files: [...required.values()] });
}

export function pruneTaskImports(db: Db, task: { id: string; scope: string | null }, scope: string | null, ctx: Ctx) {
  if (!task.scope?.includes('tycho-file://')) return;
  const previous = requiredFiles(db, task.id);
  const kept = new Set(extractProjectFileIds(scope));
  const files = previous.filter(file => kept.has(file.id));
  if (files.length !== previous.length) writeChange(db, 'task.require_files', ctx, { taskId: task.id }, { files });
}

export function projectFileStore(db: Db, write: Degraded['write'], heldOf: (run: RunMetaRow) => HeldArtifacts,
  adoptedDone: (run: RunMetaRow) => boolean) {
  function createProjectFile(input: {
    id?: string;
    projectId: string;
    name: string;
    mime: string;
    size: number;
    sha256: string;
    kind: ProjectFileKind;
    origin: ProjectFileOrigin;
    retention?: ProjectFileRow['retention'];
    summary?: string | null;
    messageId?: string | null;
  }): ProjectFileRow {
    return write(() => {
      if (!db.get('SELECT 1 FROM project WHERE id = ?', input.projectId)) {
        throw new InputError(`项目不存在：${input.projectId}`);
      }
      if (!isProjectFileKind(input.kind)) throw new InputError(`不支持的文件类型：${String(input.kind)}`);
      if (!isProjectFileOrigin(input.origin)) throw new InputError(`不支持的文件来源：${String(input.origin)}`);
      if (!Number.isSafeInteger(input.size) || input.size < 0) throw new InputError('文件大小不合法');
      const id = input.id ?? ulid();
      const at = nowIso();
      db.run(
        `INSERT INTO project_file (id, project_id, name, mime, size, sha256, kind, origin, summary, message_id, created_at, updated_at, retention)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        input.projectId,
        input.name,
        input.mime,
        input.size,
        input.sha256,
        input.kind,
        input.origin,
        input.summary ?? null,
        input.messageId ?? null,
        at,
        at,
        input.retention ?? null,
      );
      db.noteNews();
      return db.get<ProjectFileRow>('SELECT * FROM project_file WHERE id = ?', id)!;
    });
  }

  function importArtifact(dataDir: string, projectId: string, source: ArtifactSource, ctx: Ctx): ProjectFileRow {
    const { task_id: taskId, run_id: runId, registration_id, name, bytes, sha256 } = source;
    if (!nameIsSafe(runId) || !nameIsSafe(registration_id) || !artifactSubpathIsUsable(name)
      || !Number.isSafeInteger(bytes) || bytes < 0 || !/^[a-f0-9]{64}$/.test(sha256)) {
      throw new InputError('产物路径、编号、字节数或 SHA-256 不合法');
    }
    if (bytes > MAX_PROJECT_FILE_BYTES) throw new InputError('单个项目文件不能超过 15 MiB');
    if (isRasterImageMime(normalizeProjectFileMime(undefined, name)) && bytes > MAX_IMAGE_FILE_BYTES) {
      throw new InputError('图片大小不能超过 10 MiB');
    }
    let written: string | undefined;
    try {
      return write(() => {
        const run = db.get<RunMetaRow>(`SELECT ${RUN_META_COLUMNS} FROM run WHERE id = ? AND task_id = ?
          AND EXISTS (SELECT 1 FROM task WHERE id = ? AND project_id = ?)`, runId, taskId, taskId, projectId);
        if (!run) throw new InputError('本任务没有这一轮');
        if (run.exit_kind !== 'completed' || !adoptedDone(run)) throw new InputError('只能转存已经成功结算的轮次');
        if (run.releases_dropped_at !== null) throw new InputError('这轮产物已清退，不能转存');
        const current = heldOf(run).registration;
        if (!current || current.id !== registration_id) throw new InputError('产物未登记或登记已更换，请重新查询 get_task');
        const matches = current.files.filter(file => file.name === name);
        if (matches.length !== 1 || matches[0]!.bytes !== bytes || matches[0]!.sha256 !== sha256) {
          throw new InputError('请核对当前登记的完整路径、字节数和 SHA-256');
        }
        const path = containedArtifactPath(realpathSync(dataDir), `releases/${runId}/${registration_id}/${name}`);
        const body = path && readBoundArtifact(path, source, true);
        if (!body) throw new InputError('原件缺失、路径不安全或字节数、SHA-256 与登记不符');
        const prior = db.get<{ id: string }>(`SELECT json_extract(detail_json, '$.file_id') AS id FROM change
          WHERE run_id = ? AND action = 'project_file.import' AND json_extract(detail_json, '$.registration_id') = ?
          AND json_extract(detail_json, '$.name') = ?`, runId, registration_id, name);
        if (prior) {
          const row = db.get<ProjectFileRow>('SELECT * FROM project_file WHERE project_id = ? AND id = ?', projectId, prior.id);
          if (!row || !isImportedArtifact(row) || row.sha256 !== sha256
            || row.size !== bytes || !readAttachedFile(dataDir, row)) throw new InputError('已转存的项目文件已失效，未覆盖或重建');
          return row;
        }
        const id = ulid();
        const meta = writeProjectFileBytes(dataDir, projectId, id, body, 'create');
        written = id;
        // Reserve room for the snapshot's collision suffix on byte-limited filesystems.
        const base = normalizeProjectFileName(name);
        const ext = extname(name);
        const display = base.length <= 120 && Buffer.byteLength(base) <= 220 ? base : id + (Buffer.byteLength(ext) <= 32 ? ext : '');
        const row = createProjectFile({
          id, projectId, name: display, mime: 'application/octet-stream', ...meta,
          origin: 'worker', kind: 'artifact', retention: 'project', summary: `转存自 [task:${taskId}][run:${runId}] ${name}`,
        });
        writeChange(db, 'project_file.import', ctx, { taskId, runId }, { project_id: projectId, file_id: id, ...source });
        return row;
      });
    } catch (err) {
      // A notification can fail after COMMIT. Only discard bytes proven to have no owner.
      if (written && !db.get('SELECT 1 FROM project_file WHERE id = ?', written)) removeProjectFileBytes(dataDir, projectId, written);
      if (err instanceof Error && 'syscall' in err) {
        throw new InputError('转存失败，请核对项目文件目录权限和可用空间');
      }
      throw err;
    }
  }
  return {
    createProjectFile, importArtifact,
    requiredTaskFiles: (taskId: string) => requiredFiles(db, taskId),
    listProjectFilesByIds(projectId: string, ids: readonly string[]): ProjectFileRow[] {
      const unique = [...new Set(ids)];
      if (unique.length === 0) return [];
      const marks = unique.map(() => '?').join(', ');
      return db.all<ProjectFileRow>(
        `SELECT * FROM project_file WHERE project_id = ? AND id IN (${marks})`,
        projectId,
        ...unique,
      );
    },
  };
}
