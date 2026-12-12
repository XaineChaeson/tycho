// An approval names a local plan, never executable input from the Host.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { ADAPTERS } from '../adapters/all.ts';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { readInstallPlan } from '../shared/executor-updates.ts';
import type { ExecutorInstallPlan, NodeExecutorStatus } from '../shared/node-protocol.ts';
import { inferNpmPrefix, isWritableNpmPrefix, resolveExecutorUpdaterPlan } from './executor-updater.ts';
import { managedCliPrefix } from './locate.ts';

export const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export function prefixIdentity(path?: string) {
  const prefix = inferNpmPrefix(path);
  return prefix && digest(prefix);
}

function physical(path: string): string {
  if (dirname(path) === path) return realpathSync.native(path);
  const real = existsSync(path) ? realpathSync.native(path) : join(physical(dirname(path)), basename(path));
  return process.platform === 'linux' ? real : real.toLowerCase();
}

export function installation(item: NodeExecutorStatus, env: NodeJS.ProcessEnv) {
  if (!item.installed && (!item.command_missing || item.path || item.version !== null)) return;
  const plan = resolveExecutorUpdaterPlan(item.executor, item.path, env);
  if (plan.kind !== 'run') return;
  if (!item.installed) {
    // A custom updater has no contract for creating a missing installation.
    const prefix = plan.method === 'npm-global' ? managedCliPrefix(env) : undefined;
    const native = plan.method === 'claude-install' || plan.method === 'agy-install';
    const destinations = native ? ADAPTERS[item.executor]?.installs?.flatMap(place => {
      if (place.kind !== 'under' || !place.platforms.includes(process.platform) || place.path.includes('*')) return [];
      const base = env[place.variable];
      return base && isAbsolute(base) ? [digest(join(base, ...place.path))] : [];
    }) : undefined;
    if (!prefix && !destinations?.length) return;
    const method = prefix ? 'npm-tycho-local' : plan.method;
    const descriptor = { method, resources: null, key: digest(['install', item.executor, plan, prefix, destinations]) };
    return { plan, prefix, descriptor, destinations };
  }
  const source = plan.verifiedNpmPrefix ?? inferNpmPrefix(item.path);
  const relocate = plan.ephemeralNpmCache && !plan.verifiedNpmPrefix && source && !isWritableNpmPrefix(source);
  const prefix = plan.ephemeralNpmCache ? (relocate ? managedCliPrefix(env) : source) : undefined;
  const keys = new Set<string>();
  const addPrefix = (path: string) => {
    const modules = process.platform === 'win32' ? join(path, 'node_modules') : join(path, 'lib', 'node_modules');
    for (const dir of [path, modules, process.platform === 'win32' ? path : join(path, 'bin')]) keys.add(digest(physical(dir)));
  };
  let known = false;
  try {
    if (item.path) {
      keys.add(digest(physical(item.path)));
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
  const method = prefix && !plan.verifiedNpmPrefix && prefix === managedCliPrefix(env) ? 'npm-tycho-local' : plan.method;
  const resources = known ? [...keys].sort() : null;
  const descriptor: ExecutorInstallPlan = {
    method, resources, key: digest([item.executor, item.path, plan, prefix, plan.method.endsWith('-builtin') ? null : resources]),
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
