// Only program-owned labels enter inventory diagnostics. JSON parser errors may quote file contents.
import { constants } from 'node:os';
import { basename, dirname } from 'node:path';

export class InventoryFault extends Error {}

export function inventoryLocation(path: string): string | undefined {
  const leaf = basename(path);
  if (leaf === 'writer.lock') return 'output/writer.lock';
  if (!/^(?:owner|lease|capture|release|released)\.json$/.test(leaf)) return;
  const source = basename(dirname(path));
  return /^[a-f0-9]{64}$/.test(source) ? `output/${source.slice(0, 10)}…/${leaf}` : `output/${leaf}`;
}

export function inventoryIssue(error: unknown, stage: string): string {
  const errno = error as NodeJS.ErrnoException | null;
  const code = errno?.code;
  const detail = typeof code === 'string' && Object.hasOwn(constants.errno, code)
    ? code : error instanceof InventoryFault ? error.message : '数据格式或归属异常';
  const location = typeof errno?.path === 'string' ? inventoryLocation(errno.path) ?? stage : stage;
  return `输出存储无法核实（${location} · ${detail}）`.slice(0, 180);
}
