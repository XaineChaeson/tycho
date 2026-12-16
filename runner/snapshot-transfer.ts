// Protocol 7 optional request header. Only the Host's current file list can name
// a reusable object. Neither side resolves a caller-supplied path on disk.
import { createHash } from 'node:crypto';
import type { NodeSnapshot } from '../shared/node-protocol.ts';

type File = NodeSnapshot['files'][number];
type Reference = { path: string; reuse: string; bytes: number };
type Reply = { run_dir: string; files: (File | Reference)[]; reuse_scope?: string };
const MAX_FILES = 32;
const MAX_BYTES = 16 * 1024 * 1024;
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const eligible = (path: string) => path === 'brief.md'
  || /^(?:skills\/[^/]+\/SKILL\.md|wiki\/[a-f0-9]{64}\.md|project-files\/[^/]+)$/.test(path);
const length = (file: File) => Buffer.byteLength(file.text, file.encoding ?? 'utf8');
const id = (scope: string, file: File) => digest(JSON.stringify([scope, file.path, file.encoding, file.text]));

export function snapshotReply(pack: NodeSnapshot, offer?: string, scope?: string): Reply {
  if (!scope || !offer || !/^1(?:\.[a-f0-9]{64})*$/.test(offer) || offer.length > 1 + 65 * MAX_FILES) return pack;
  const held = new Set(offer.split('.').slice(1));
  const files = pack.files.map(file => {
    if (!held.size || !eligible(file.path) || file.text.length < 160 || file.text.length > MAX_BYTES) return file;
    const reuse = id(scope, file);
    return held.has(reuse) ? { path: file.path, reuse, bytes: length(file) } : file;
  });
  return { ...pack, files, reuse_scope: scope };
}

type Entry = { scope: string; files: Map<string, File>; bytes: number };
function restore(reply: Reply, held?: Entry): NodeSnapshot | undefined {
  const files: File[] = [];
  for (const item of reply.files) {
    if ('reuse' in item) {
      if (!held || held.scope !== reply.reuse_scope) return;
      const file = held.files.get(item.reuse);
      if (!file || file.path !== item.path || length(file) !== item.bytes || id(held.scope, file) !== item.reuse) return;
      files.push({ ...file });
    } else {
      if (typeof item.text !== 'string') throw new Error('快照缺正文');
      files.push(item);
    }
  }
  return { run_dir: reply.run_dir, files };
}

export function snapshotCache() {
  const entries = new Map<string, Entry>();
  let total = 0;
  function drop(task: string) {
    total -= entries.get(task)?.bytes ?? 0;
    entries.delete(task);
  }
  return async (task: string, get: (offer?: string) => Promise<Reply>): Promise<NodeSnapshot> => {
    const held = entries.get(task);
    drop(task);
    const offer = ['1', ...(held?.files.keys() ?? [])].join('.');
    let reply = await get(offer);
    let pack = restore(reply, held);
    if (!pack) {
      // Fresh authorization, once. HTTP errors never fall back to local data.
      reply = await get();
      pack = restore(reply);
      if (!pack) throw new Error('未取得完整快照');
    }
    const scope = reply.reuse_scope;
    if (scope && /^[a-f0-9]{64}$/.test(scope)) {
      const entry: Entry = { scope, files: new Map(), bytes: 0 };
      for (const file of pack.files) {
        if (!eligible(file.path) || file.text.length < 160) continue;
        const cost = Math.max(Buffer.byteLength(file.text), 2 * file.text.length) + Buffer.byteLength(file.path);
        if (entry.bytes + cost > MAX_BYTES) continue;
        entry.files.set(id(scope, file), { ...file });
        entry.bytes += cost;
        if (entry.files.size >= MAX_FILES) break;
      }
      drop(task);
      while (entries.size >= 32 || total + entry.bytes > MAX_BYTES) drop(entries.keys().next().value!);
      entries.set(task, entry);
      total += entry.bytes;
    }
    return pack;
  };
}
