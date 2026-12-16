// Run-scoped injection and launch checks. No persistent changes to an executor's configuration.
import { chmodSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ADAPTERS, registeredAdapter } from '../adapters/access.ts';
import { existingIdentity, readToken } from './client-identity.ts';
import { checkNativeSkills, nativeExecutorSkillDirs } from './skill-sync.ts';
import { machineScope } from './runbox.ts';

// Only legacy rounds lack a frozen executor. A shared binary cannot identify an adapter.
export function legacyExecutor(command: string | undefined): string | undefined {
  if (!command) return;
  const ids = Object.keys(ADAPTERS).filter(id => registeredAdapter(id)?.probe?.command === command);
  return ids.length === 1 ? ids[0] : undefined;
}

export function prepareKnowledgeMcpInjection(input: {
  executor?: string;
  argv: string[];
  scratchDir: string;
  dataDir: string;
  knowledgeToken: string;
  hostOrigin?: string;
  nodeExecPath?: string;
  mcpScriptPath?: string;
}): { injected: boolean; executor?: string; cleanup: () => void } {
  const { argv, scratchDir, dataDir, knowledgeToken, hostOrigin } = input;
  const executor = input.executor ?? legacyExecutor(argv[0]);
  const inject = executor && registeredAdapter(executor)?.workerInject;
  if (!inject || !executor) {
    return { injected: false, cleanup: () => {} };
  }
  mkdirSync(scratchDir, { recursive: true, mode: 0o700 });
  const tokenFile = join(scratchDir, 'knowledge-token');
  writeFileSync(tokenFile, `${knowledgeToken}\n`, { mode: 0o600 });
  if (process.platform !== 'win32') {
    try { chmodSync(tokenFile, 0o600); } catch { /* ignore */ }
  }
  const command = input.nodeExecPath ?? process.execPath;
  const mcpScript = input.mcpScriptPath ?? join(import.meta.dirname, '..', 'service', 'knowledge-mcp.ts');
  const mcpArgs = [mcpScript, '--node', ...(hostOrigin ? ['--url', hostOrigin] : [])];
  const mcpEnv = {
    TYCHO_KNOWLEDGE_TOKEN_FILE: tokenFile,
    TYCHO_DATA: dataDir,
  };

  const discard = () => rmSync(tokenFile, { force: true });
  try {
    const cleanup = inject({ argv, scratchDir, command, args: mcpArgs, env: mcpEnv });
    return { injected: true, executor, cleanup: () => { try { cleanup(); } finally { discard(); } } };
  } catch (error) {
    discard();
    throw error;
  }
}

// Use the same on-disk identity as the stdio proxy, not a potentially stale in-memory login.
export async function verifySkillReader(dataDir: string, origin: string, token: string | undefined, request = fetch) {
  if (!token) return false;
  try {
    const identity = existingIdentity(dataDir);
    const nodeToken = identity && readToken(identity);
    if (!nodeToken) return false;
    const response = await request(origin + '/api/node/wiki/mcp', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(30_000),
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + nodeToken, 'X-Tycho-Wiki-Token': token },
      body: JSON.stringify({ method: 'tools/list' }),
    });
    if (!response.ok) return false;
    const result = await response.json() as { tools?: { name: string }[] };
    return result.tools?.some(tool => tool.name === 'read_skill') === true;
  } catch { return false; }
}

export function verifyNativeEntries(dataDir: string, env: NodeJS.ProcessEnv, executor: string | undefined,
  native: { slug: string; digest: string }[]) {
  return !!executor && checkNativeSkills(join(machineScope(dataDir), 'skills-mirror'), nativeExecutorSkillDirs(env)[executor], native);
}
