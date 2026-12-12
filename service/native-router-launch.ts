import { mkdirSync } from 'node:fs';
import type { NativeRouterBridge, Provider } from '../adapters/types.ts';
import type { DshLeadConfig } from './router-dsh.ts';

export function nativeRouterLaunch(bridge: NativeRouterBridge, options: {
  argv: string[];
  home: string;
  cwd: string;
  localAccess: unknown;
  env: NodeJS.ProcessEnv;
  credential?: string;
  provider?: Provider;
  tierText?: string;
  prompt: string;
  tools: string[];
  resume?: string;
  mcp: DshLeadConfig['mcp'];
}) {
  if (options.localAccess === 'controller') throw new Error('负责人候选尚未通过本机执行权验收');
  const { profile, credentialEnv } = bridge.prepare(options);
  mkdirSync(options.home, { mode: 0o700, recursive: true });
  const config: DshLeadConfig = {
    argv: options.argv,
    cwd: options.cwd,
    prompt: options.prompt,
    ...(options.resume ? { resume: options.resume } : {}),
    tools: options.tools,
    mcp: options.mcp,
    profile,
  };
  return { config, env: nativeRouterEnv(options.env, credentialEnv) };
}

export function nativeRouterEnv(source: NodeJS.ProcessEnv, credentialEnv: Record<string, string>) {
  const env = Object.fromEntries(Object.entries(source).filter(([name]) =>
    /^(?:PATH|SYSTEMROOT|WINDIR|TMP|TEMP|TMPDIR|LANG|LC_ALL|TYCHO_ROUTER_MARKER)$/i.test(name)));
  return { ...env, ...credentialEnv };
}
