import { isUtf8 } from 'node:buffer';
import { extractProjectFileIds, type SnapshotProjectFileInput } from '../runner/snapshot.ts';
import { InputError } from './errors.ts';
import type { Ledger, TaskRow } from './ledger.ts';
import { isImportedArtifact, isTextFileMime, readAttachedFile, type ProjectFileRow } from './project-files.ts';

export function resolveAttachments(ledger: Ledger, projectId: string, fileIds: readonly string[], dir: string,
  maxFiles: number, maxBytes: number): ProjectFileRow[] {
  const uniqueIds = [...new Set(fileIds)];
  if (uniqueIds.length > maxFiles) {
    throw new InputError(`一次最多附带 ${maxFiles} 个项目文件给执行者`);
  }
  const resolvedFiles: ProjectFileRow[] = [];
  let totalBytes = 0;
  for (const fileId of uniqueIds) {
    const file = ledger.getProjectFile(projectId, fileId);
    if (!file) throw new InputError(`项目里没有这个文件：${fileId}`);
    const bytes = readAttachedFile(dir, file);
    if (bytes === null) throw new InputError(`文件 ${file.name}（${file.id}）在磁盘上不存在或内容不符`);
    totalBytes += bytes.length;
    if (totalBytes > maxBytes) {
      throw new InputError(`附带的项目文件总大小超过 ${Math.floor(maxBytes / (1024 * 1024))} MiB 上限，请精简后再传给执行者`);
    }
    resolvedFiles.push(file);
  }
  return resolvedFiles;
}

export function snapshotAttachments(ledger: Ledger, task: TaskRow, dir: string | undefined,
  log: (message: string) => void, count: number, mb: number): SnapshotProjectFileInput[] {
  const files: SnapshotProjectFileInput[] = [];
  if (!task.project_id) return files;
  const ids = extractProjectFileIds(task.scope);
  if (!ids.length) return files;
  const maxFiles = Math.max(1, Math.floor(count));
  const maxBytes = Math.max(1, Math.floor(mb)) * 1024 * 1024;
  const required = new Map(ledger.requiredTaskFiles(task.id).map(file => [file.id, file]));
  const selected = ids.slice(0, maxFiles);
  for (const id of required.keys()) {
    if (!dir) throw new InputError(`转存文件 ${id} 无法读取，项目文件目录不可用`);
    if (!selected.includes(id)) throw new InputError(`转存文件 ${id} 超出 ${maxFiles} 个文件上限，请精简任务范围`);
  }
  if (!dir) return files;
  const rows = new Map(ledger.listProjectFilesByIds(task.project_id, selected).map(row => [row.id, row]));
  let total = 0;
  for (const id of selected) {
    const expected = required.get(id);
    const skip = (reason: string) => {
      if (expected) throw new InputError(`转存文件 ${id} ${reason}，请核对任务附件后继续`);
      log(`任务 ${task.id} 引用的项目文件 ${id} ${reason}，跳过写入快照`);
    };
    const file = rows.get(id);
    if (!file) { skip('已不存在'); continue; }
    if (expected && (!isImportedArtifact(file) || expected.size !== file.size || expected.sha256 !== file.sha256)) {
      skip('与受理时的记录不符');
      continue;
    }
    let bytes: Buffer | null;
    try { bytes = readAttachedFile(dir, file); }
    catch { skip('读取失败'); continue; }
    if (!bytes) { skip('磁盘缺失或内容不符'); continue; }
    if (total + bytes.length > maxBytes) { skip(`超出 ${maxBytes} 字节总量上限`); continue; }
    total += bytes.length;
    const metadata = { id, name: file.name, mime: file.mime, bytes: bytes.length };
    files.push(isTextFileMime(file.mime) && isUtf8(bytes)
      ? { ...metadata, text: bytes.toString('utf8') }
      : { ...metadata, data: bytes, ...(expected ? { sha256: expected.sha256 } : {}) });
  }
  return files;
}
