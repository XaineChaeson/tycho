// Host and Node own files and child lifetimes. Only a driver chooses the transport and its policy.
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { LeadRoute } from '../shared/lead-route.ts';
import type { NormalizedEvent } from './types.ts';

export interface LeadLaunchContext {
  argv: string[];
  env: NodeJS.ProcessEnv;
  access: 'readonly' | 'controller';
  marker: string;
  cwd: string | null;
  prompt: string;
  resume?: string;
  model?: string;
  effort?: string;
  managedHome?: string;
  token?: string;
  baseUrl?: string;
  // Validated non-secret v1 managed route projection. Mandatory for drivers declaring
  // `provider.leadRouteV1` (mutually exclusive with `baseUrl`); absent for legacy drivers.
  route?: LeadRoute;
  expectedStamp?: LeadRoute['stamp'];
  settingsPath: string;
  mcpConfigPath: string;
  tools: readonly string[];
  proxy: { command: string; args: string[]; env: Record<string, string> };
}

export interface LeadDriver {
  replyMode: 'phased' | 'legacy';
  locateCommand(): string[];
  // v1 needs fresh evidence for the resolved entry, interpreter and dependency closure.
  verifyInstallation?(argv: readonly string[]): boolean;
  // Check independently trusted deployment evidence for this registration before leasing on Host.
  verifyRemoteInstallation?(machineUid: string, version: string): boolean;
  managedHomeTag?: string;
  bridge?: string;
  credentialEnvVar?: () => string;
  buildLaunch(input: LeadLaunchContext): {
    command: string;
    args: string[];
    env: NodeJS.ProcessEnv;
    config: object;
    writeSettings?: boolean;
  };
  parseLine(line: string): NormalizedEvent[];
}

export function bridgeLead(
  driver: Omit<LeadDriver, 'buildLaunch'> & { bridge: string; managedHomeTag: string },
  environment: (input: LeadLaunchContext) => NodeJS.ProcessEnv,
  extraConfig?: (input: LeadLaunchContext) => object,
): LeadDriver {
  return {
    ...driver,
    buildLaunch(input) {
      const path = fileURLToPath(new URL(`../service/${driver.bridge}`, import.meta.url));
      if (!existsSync(path)) throw new Error('缺少负责人桥接脚本');
      return {
        command: process.execPath,
        args: [path, '--marker', input.marker, '--config', input.mcpConfigPath],
        env: environment(input),
        config: {
          argv: input.argv, prompt: input.prompt, resume: input.resume, tools: input.tools,
          mcp: input.proxy, managedHome: input.managedHome, model: input.model, effort: input.effort,
          localAccess: input.access, ...extraConfig?.(input),
        },
      };
    },
  };
}

export function leadHomePrefix(driver: LeadDriver | undefined): string | undefined {
  if (!driver?.managedHomeTag) return;
  if (!/^[a-zA-Z0-9_-]+$/.test(driver.managedHomeTag)) throw new Error('负责人工作目录标记无效');
  return `${driver.managedHomeTag}-home-`;
}
