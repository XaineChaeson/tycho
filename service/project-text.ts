import { InputError } from './errors.ts';
import { ulid } from './ids.ts';
import type { Ledger } from './ledger.ts';
import {
  isPreviewableArtifactMime, isProjectFileKind, isTextFileMime, normalizeProjectFileMime, normalizeProjectFileName,
  readProjectFileBytes, removeProjectFileBytes, writeProjectFileBytes, type ProjectFileKind,
} from './project-files.ts';
import type { Args } from './tool-schema.ts';

const MAX_ROUTER_WRITE_BYTES = 2 * 1024 * 1024;

export function writeProjectText(ledger: Ledger, dir: string, projectId: string, { name, content, mime, kind, summary }: Args) {
  if (name === undefined || content === undefined) throw new InputError('写入文本需要 name 和 content，转存产物请只传 from_artifact');
  const normalizedName = normalizeProjectFileName(name);
  const normalizedMime = normalizeProjectFileMime(mime, normalizedName);
  if (!isTextFileMime(normalizedMime)) {
    throw new InputError('write_project_file 仅支持写入文本、HTML、SVG 或文档类文件');
  }
  if (kind !== undefined && !isProjectFileKind(kind)) {
    throw new InputError(`不支持的文件类型：${String(kind)}`);
  }
  const resolvedKind: ProjectFileKind = kind ?? (isPreviewableArtifactMime(normalizedMime) ? 'artifact' : 'doc');
  const bytes = Buffer.from(content, 'utf8');
  if (bytes.length > MAX_ROUTER_WRITE_BYTES) {
    throw new InputError('写入内容超过 2 MiB 上限，请精简后再写');
  }
  const normalizedSummary = typeof summary === 'string'
    ? (summary.trim() === '' ? null : summary.trim().slice(0, 500))
    : undefined;

  const existing = ledger.findProjectFileByName(projectId, normalizedName);
  let row;
  if (existing && existing.origin === 'router') {
    const previousBytes = readProjectFileBytes(dir, projectId, existing.id);
    const written = writeProjectFileBytes(dir, projectId, existing.id, bytes);
    try {
      row = ledger.updateProjectFile(projectId, existing.id, {
        name: normalizedName,
        mime: normalizedMime,
        size: written.size,
        sha256: written.sha256,
        kind: resolvedKind,
        ...(normalizedSummary === undefined ? {} : { summary: normalizedSummary }),
      });
    } catch (err) {
      try {
        if (previousBytes !== null) writeProjectFileBytes(dir, projectId, existing.id, previousBytes);
      } catch {
        // Best-effort restore on ledger update failure.
      }
      throw err;
    }
  } else {
    const fileId = ulid();
    const written = writeProjectFileBytes(dir, projectId, fileId, bytes);
    try {
      row = ledger.createProjectFile({
        id: fileId,
        projectId,
        name: normalizedName,
        mime: normalizedMime,
        size: written.size,
        sha256: written.sha256,
        kind: resolvedKind,
        origin: 'router',
        summary: normalizedSummary ?? null,
      });
    } catch (err) {
      try {
        removeProjectFileBytes(dir, projectId, fileId);
      } catch {
        // Ignore cleanup error while propagating ledger error.
      }
      throw err;
    }
  }
  return row;
}
