// Materialize both full and reconstructed responses through the same path.
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve, sep } from 'node:path';
import type { NodeSnapshot } from '../shared/node-protocol.ts';

export function writeSnapshotFile(root: string, file: NodeSnapshot['files'][number]) {
  if (file.path.includes('\\') || file.path.includes(':') || file.path.split('/').some(part => !part || part === '.' || part === '..')) {
    throw new Error('快照里的路径不能用：' + file.path);
  }
  const at = resolve(root, ...file.path.split('/'));
  if (!at.startsWith(resolve(root) + sep)) throw new Error('快照里的路径不能用：' + file.path);
  const body = Buffer.from(file.text, file.encoding ?? 'utf8');
  mkdirSync(dirname(at), { recursive: true });
  writeFileSync(at, body, { flag: 'wx' });
  return { path: file.path, sha256: createHash('sha256').update(body).digest('hex'), bytes: body.length };
}
