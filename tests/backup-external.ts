// Only isolated publishers with a matching seal get synthetic external receipts.
import './guard.ts';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';

export function confirmExternal(data: string, copy: string, changes: Record<string, unknown> = {}) {
  const dir = join(data, 'backup-rotation');
  for (const name of readdirSync(dir)) {
    if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
    const seal = readFileSync(join(dir, name));
    if (JSON.parse(seal.toString()).name !== basename(copy)) continue;
    const digest = createHash('sha256').update(seal).digest('hex');
    const path = join(dir, digest + '.external.json');
    const confirmedAt = new Date().toISOString();
    const validUntil = new Date(Date.now() + 3_600_000).toISOString();
    writeFileSync(path, JSON.stringify({ version: 1, digest, sync: 'complete', delivery: 'not_required',
      confirmedAt, validUntil, ...changes }), { mode: 0o600 });
    return path;
  }
  throw new Error('缺少夹具发布清单');
}
