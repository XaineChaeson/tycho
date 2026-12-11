// The task home is shared alongside runs; a pending spool may outlive the run snapshot.
// Inspect the durable lease, including older registrations, without recovering or deleting spool data.
import { lstatSync } from 'node:fs';
import { readdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { heldAt, json, maybe, outputMarker, outputNames, ROOT_OWNER, safeDir, SOURCE } from './output-files.ts';

export async function verifyTaskHomeOutputs(dataDir: string, taskDir: string): Promise<void> {
  const nodes = join(dataDir, 'nodes');
  if (!await maybe(nodes)) return;
  await safeDir(nodes);
  for (const node of await readdir(nodes, { withFileTypes: true })) {
    if (node.isFile()) continue;
    const machine = join(nodes, node.name);
    await safeDir(machine);
    const output = join(machine, 'output');
    if (!await maybe(output)) continue;
    await safeDir(output);
    const root = await realpath(output);
    const names = await outputNames(root, true);
    if (names.length === 0) continue;
    const owner = await json<typeof ROOT_OWNER>(join(root, 'owner.json'));
    if (owner.format !== ROOT_OWNER.format || owner.version !== ROOT_OWNER.version) throw new Error('待传输出目录归属无法核实');
    for (const source of names) {
      if (source === 'owner.json') continue;
      if (!SOURCE.test(source)) throw new Error('存在尚未核实的待传输出项');
      const held = await heldAt(root, source);
      if (!held) throw new Error('待传输出预留正在变化');
      if (held.lease.run_dir.startsWith(taskDir + '/runs/') && !await outputMarker(join(root, source), 'released.json', source)) {
        throw new Error('任务仍有待传输出，下次再清理');
      }
    }
  }
}

// Keep SQLite databases, sessions, plugin configuration and every unknown entry intact.
export function taskCachePaths(home: string): string[] {
  const caches = [join(home, 'cache'), join(home, 'models_cache.json')];
  const plugins = join(home, 'plugins');
  if (lstatSync(plugins, { throwIfNoEntry: false })?.isDirectory()) caches.push(join(plugins, 'cache'));
  return caches.filter(path => lstatSync(path, { throwIfNoEntry: false }) !== undefined);
}
