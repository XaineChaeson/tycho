import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, closeSync, fsyncSync, lstatSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Snapshot, SnapshotProjectFile } from '../runner/snapshot.ts';
import { prepareOwnerOnlyDirectory } from './secrets.ts';

const digestOf = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const objectDir = (root: string) => join(root, 'snapshot-objects');

function objectPath(root: string, digest: unknown): string {
  if (typeof digest !== 'string' || digest.length !== 64 || /[^0-9a-f]/.test(digest)) throw new Error('冻结附件的摘要无效');
  return join(objectDir(root), digest);
}

function readSnapshotObject(root: string, digest: unknown): Buffer {
  const path = objectPath(root, digest);
  if (!lstatSync(objectDir(root)).isDirectory() || !lstatSync(path).isFile()) throw new Error('冻结附件不是普通文件');
  const bytes = readFileSync(path);
  if (digestOf(bytes) !== digest) throw new Error('冻结附件的内容与快照摘要不一致');
  return bytes;
}

function syncDirectory(dir: string): void {
  if (process.platform === 'win32') return;
  const fd = openSync(dir, 'r');
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

// The ledger can commit only after the object and its directory entry are durable.
// Atomic rename also works on backup volumes without hardlinks. Concurrent publishers
// of one digest can only replace a file with the same bytes.
export function snapshotObjectWriter(root: string) {
  const dir = objectDir(root);
  let privateDirectory = false;
  function put(digest: string, bytes: Buffer): void {
    const path = objectPath(root, digest);
    const current = lstatSync(dir, { throwIfNoEntry: false });
    if (current && !current.isDirectory()) throw new Error('冻结附件对象目录无效');
    if (!current || !privateDirectory) {
      prepareOwnerOnlyDirectory(dir);
      if (!current) syncDirectory(root);
      privateDirectory = true;
    }
    const stored = lstatSync(path, { throwIfNoEntry: false });
    if (stored) {
      if (!stored.isFile()) throw new Error('冻结附件不是普通文件');
      if (stored.size === bytes.length && readFileSync(path).equals(bytes)) {
        if (process.platform !== 'win32' && (stored.mode & 0o777) !== 0o600) chmodSync(path, 0o600);
        return;
      }
      // The caller has verified the replacement, so restore can repair damaged local bytes.
    }
    const draft = join(dir, randomUUID() + '.partial');
    try {
      writeFileSync(draft, bytes, { mode: 0o600, flag: 'wx', flush: true });
      renameSync(draft, path);
      syncDirectory(dir);
    } finally {
      rmSync(draft, { force: true });
    }
  }

  function freeze(snapshot: Record<string, unknown>): Record<string, unknown> {
    if (!Array.isArray(snapshot.project_files)) return snapshot;
    const project_files = snapshot.project_files.map((file: SnapshotProjectFile) => {
      const { text, ...metadata } = file;
      if (typeof text !== 'string') throw new Error('冻结附件缺少正文');
      const bytes = Buffer.from(text, metadata.encoding === 'base64' ? 'base64' : 'utf8');
      const object_sha256 = digestOf(bytes);
      put(object_sha256, bytes);
      return { ...metadata, object_sha256 };
    });
    return { ...snapshot, project_files };
  }

  function copyFrom(source: string, digest: unknown): void {
    const bytes = readSnapshotObject(source, digest);
    put(digest as string, bytes);
  }
  return { copyFrom, freeze };
}

type StoredFile = Omit<SnapshotProjectFile, 'text'> & { object_sha256: unknown };

function isObjectRef(file: unknown): file is StoredFile {
  return file !== null && typeof file === 'object' && Object.hasOwn(file, 'object_sha256');
}

export function hasSnapshotObjectRefs(snapshot: Snapshot | null): boolean {
  return Array.isArray(snapshot?.project_files) && snapshot.project_files.some(isObjectRef);
}

export function readRunSnapshot(root: string, json: string): Snapshot {
  const snapshot = JSON.parse(json) as Snapshot;
  if (Array.isArray(snapshot?.project_files)) {
    snapshot.project_files = snapshot.project_files.map((file: SnapshotProjectFile | StoredFile) => {
      if (!isObjectRef(file)) return file;
      const { object_sha256, ...metadata } = file;
      const text = readSnapshotObject(root, object_sha256).toString(metadata.encoding === 'base64' ? 'base64' : 'utf8');
      return { ...metadata, text };
    });
  }
  return snapshot;
}
