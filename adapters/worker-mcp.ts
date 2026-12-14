// Pass only the per-run token path. Neither CLI gets a reusable secret on argv.
import { chmodSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tomlString } from '../shared/node-protocol.ts';
import { WIKI_MCP } from '../shared/wiki.ts';
import type { Adapter } from './types.ts';

type Inject = NonNullable<Adapter['workerInject']>;

export const claudeWorkerMcp: Inject = ({ argv, scratchDir, command, args, env }) => {
  const path = join(scratchDir, 'wiki-mcp.json');
  const config = { mcpServers: { [WIKI_MCP]: { command, args, env } } };
  writeFileSync(path, JSON.stringify(config, null, 2) + '\n', { mode: 0o600 });
  if (process.platform !== 'win32') chmodSync(path, 0o600);
  argv.push('--mcp-config', path);
  return () => rmSync(path, { force: true });
};

export const codexWorkerMcp: Inject = ({ argv, command, args, env }) => {
  const key = 'mcp_servers.' + WIKI_MCP.replace(/-/g, '_');
  const vars = Object.entries(env).map(([name, value]) => name + '=' + tomlString(value));
  argv.splice(Math.max(1, argv.indexOf('exec') + 1), 0,
    '-c', key + '.command=' + tomlString(command),
    '-c', key + '.args=[' + args.map(tomlString).join(',') + ']',
    '-c', key + '.env={' + vars.join(',') + '}',
    '-c', key + '.startup_timeout_sec=10');
  return () => {};
};
