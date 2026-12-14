// An approval names a local plan, never executable input from the Host.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { ADAPTERS } from '../adapters/all.ts';
import { isAbsolute, join, win32 } from 'node:path';
import { readInstallPlan } from '../shared/executor-updates.ts';
import type { ExecutorInstallPlan, NodeExecutorStatus } from '../shared/node-protocol.ts';
import { inferNpmPrefix, isWritableNpmPrefix, resolveExecutorUpdaterPlan } from './executor-updater.ts';
import { envOf, managedCliPrefix } from './locate.ts';
import { isInsideTrustedBase, physicalPath, verifyWin32ExecutableEntry } from './win32-pe.ts';

export const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export function prefixIdentity(path?: string) {
  const prefix = inferNpmPrefix(path);
  return prefix && digest(prefix);
}

export function installation(item: NodeExecutorStatus, env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform) {
  const adapter = ADAPTERS[item.executor];
  const diag = adapter?.installDiagnostics;
  const firstSpec = diag?.firstInstall;
  const isWin = platform === 'win32';
  const repair =
    !item.installed
    && item.probe_failure === 'version'
    && item.worker_issue === 'exit'
    && !item.command_missing
    && item.logged_in === null
    && item.version === null
    && Boolean(item.path)
    && Boolean(firstSpec?.repairMethod)
    && Boolean(firstSpec?.platforms.includes(platform));

  if (!item.installed && !repair) {
    if (!item.command_missing || item.path || item.version !== null || (item.probe_failure && item.probe_failure !== 'missing')) {
      return;
    }
  }
  if (isWin && item.installed && !item.path && diag) return;

  const plan = resolveExecutorUpdaterPlan(item.executor, repair ? undefined : item.path, env, platform);
  if (plan.kind !== 'run') {
    if (!item.installed) item.install_block = plan.kind === 'disabled' ? 'disabled' : 'unsupported';
    return;
  }

  if (!item.installed) {
    // A custom updater has no contract for creating a missing installation.
    if (plan.method === 'npm-global') {
      if (repair) {
        item.install_block = 'unsupported';
        return;
      }
      const prefix = managedCliPrefix(env, platform);
      if (!prefix) {
        item.install_block = 'unsupported';
        return;
      }
      delete item.install_block;
      const method = 'npm-tycho-local';
      const descriptor = { method, resources: null, key: digest(['install', item.executor, plan, prefix, undefined]) };
      return { plan, prefix, descriptor, destinations: undefined };
    }

    if (!firstSpec || !firstSpec.platforms.includes(platform) || plan.method !== firstSpec.method) {
      item.install_block = 'unsupported';
      return;
    }

    if (isWin) {
      const place = adapter?.installs?.find(
        (entry) => entry.kind === 'under' && entry.firstInstall && entry.platforms.includes('win32'),
      );
      const home = envOf(env, 'USERPROFILE', 'win32');
      const base = place?.kind === 'under' ? envOf(env, place.variable, 'win32') : undefined;
      item.install_block = 'unsupported';
      if (
        !place || place.kind !== 'under'
        || !home || !base
        || ![base, home, plan.argv[0]!].every((p) => /^[a-z]:\\/i.test(p))
      ) {
        return;
      }
      const destination = win32.join(base, ...place.path);
      if (repair && win32.relative(destination, item.path!)) return;
      const inside = (parent: string, child: string): boolean => {
        if (process.platform !== 'win32') return true;
        if (!win32.relative(parent, child)) return true;
        return isInsideTrustedBase(parent, child, 'win32');
      };
      if (process.platform === 'win32') {
        try {
          if (repair && adapter?.probe?.command) {
            verifyWin32ExecutableEntry(adapter.probe.command, destination, env, {});
          }
          if (!inside(home, base) || (!repair && !inside(base, destination)) || !existsSync(plan.argv[0]!)) {
            return;
          }
        } catch {
          return;
        }
      }
      const blocked = diag?.firstInstallBlockReason?.({ repair, env, existsSync, inside }) ?? null;
      if (blocked) {
        item.install_block = blocked;
        return;
      }
      if (!repair && existsSync(destination)) return;
      if (repair && firstSpec.repairMethod) plan.method = firstSpec.repairMethod;
      delete item.install_block;
      const destinations = [digest(destination.toLowerCase())];
      const descriptor = { method: plan.method, resources: null, key: digest(['install', item.executor, plan, home, destinations]) };
      return { plan, prefix: undefined, descriptor, destinations };
    }

    const destinations = adapter?.installs?.flatMap((place) => {
      if (place.kind !== 'under' || !place.platforms.includes(platform) || place.path.includes('*')) return [];
      const base = envOf(env, place.variable, platform);
      return base && isAbsolute(base) ? [digest(join(base, ...place.path))] : [];
    });
    if (!destinations?.length) {
      item.install_block = 'unsupported';
      return;
    }
    if (repair && firstSpec.repairMethod) plan.method = firstSpec.repairMethod;
    delete item.install_block;
    const descriptor = { method: plan.method, resources: null, key: digest(['install', item.executor, plan, undefined, destinations]) };
    return { plan, prefix: undefined, descriptor, destinations };
  }

  const source = plan.verifiedNpmPrefix ?? inferNpmPrefix(item.path, platform);
  const relocate = plan.ephemeralNpmCache && !plan.verifiedNpmPrefix && source && !isWritableNpmPrefix(source, platform);
  const prefix = plan.ephemeralNpmCache ? (relocate ? managedCliPrefix(env, platform) : source) : undefined;
  const keys = new Set<string>();
  const addPrefix = (dirPath: string) => {
    const modules = isWin ? join(dirPath, 'node_modules') : join(dirPath, 'lib', 'node_modules');
    for (const dir of [dirPath, modules, isWin ? dirPath : join(dirPath, 'bin')]) {
      keys.add(digest(physicalPath(dir, platform)));
    }
  };
  let known = false;
  try {
    if (item.path) {
      keys.add(digest(physicalPath(item.path, platform)));
      if (source) addPrefix(source);
      if (prefix) {
        addPrefix(prefix);
        known = true;
      } else if (plan.method.endsWith('-builtin')) {
        known = true;
      }
    }
  } catch {
    // Missing evidence cannot establish disjointness.
  }
  const method = prefix && !plan.verifiedNpmPrefix && prefix === managedCliPrefix(env, platform) ? 'npm-tycho-local' : plan.method;
  const resources = known ? [...keys].sort() : null;
  const descriptor: ExecutorInstallPlan = {
    method,
    resources,
    key: digest([item.executor, item.path, plan, prefix, plan.method.endsWith('-builtin') ? null : resources]),
  };
  return { plan, prefix, descriptor };
}

// A live process can outlast both a client restart and a PATH change. Keep its
// launch location beside the PID evidence, never infer it from a later probe.
export function recordWorkerInstall(dir: string, executor: string | undefined, path: string | undefined, env: NodeJS.ProcessEnv) {
  if (!executor || !path) return;
  const plan = installation({ executor, path, installed: true, version: null, logged_in: null }, env)?.descriptor;
  writeFileSync(join(dir, 'executor-install.json'), JSON.stringify({ executor, plan }), { mode: 0o600 });
}

export function workerInstall(dir: string) {
  try {
    const held = JSON.parse(readFileSync(join(dir, 'executor-install.json'), 'utf8'));
    if (typeof held.executor === 'string') return { executor: held.executor as string, plan: readInstallPlan(held.plan) };
  } catch { /* Old or unreadable launch evidence holds this node. */ }
  return undefined;
}
