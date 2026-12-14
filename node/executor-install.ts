// An approval names a local plan, never executable input from the Host.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, win32 } from 'node:path';
import { readInstallPlan } from '../shared/executor-updates.ts';
import type { ExecutorInstallPlan, NodeExecutorStatus } from '../shared/node-protocol.ts';
import { inferNpmPrefix, isWritableNpmPrefix, resolveExecutorUpdaterPlan } from './executor-updater.ts';
import { verifyWorkerEntry } from './windows-worker.ts';
import { envOf, managedCliPrefix, placesOf } from './locate.ts';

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

export function installation(item: NodeExecutorStatus, env: NodeJS.ProcessEnv, platform = process.platform) {
  const repair = !item.installed && item.probe_failure === 'version' && item.worker_issue === 'exit' &&
    !item.command_missing && item.logged_in === null && item.version === null && !!item.path &&
    platform === 'win32' && ['codex', 'gemini'].includes(item.executor);
  if (!repair && !item.installed && (!item.command_missing || item.probe_failure !== 'missing' || item.path || item.version !== null ||
    platform !== 'win32' || !['codex', 'gemini'].includes(item.executor))) return;
  if (platform === 'win32' && item.installed && !item.path && ['codex', 'gemini'].includes(item.executor)) return;
  const plan = resolveExecutorUpdaterPlan(item.executor, repair ? undefined : item.path, env, platform);
  if (!item.installed) {
    const local = envOf(env, 'LOCALAPPDATA');
    const home = envOf(env, 'USERPROFILE');
    const codex = item.executor === 'codex';
    const place = placesOf(codex ? 'codex' : 'agy').find(entry => entry.kind === 'under' && entry.firstInstall && entry.platforms.includes(platform));
    item.install_block = plan.kind === 'disabled' ? 'disabled' : 'unsupported';
    if (plan.kind !== 'run' || plan.method !== (codex ? 'codex-install' : 'agy-install') ||
        !home || !local || ![local, home, plan.argv[0]!].every(path => /^[a-z]:\\/i.test(path)) ||
        place?.kind !== 'under' || place.variable !== 'LOCALAPPDATA') return;
    const destination = win32.join(local, ...place.path);
    if (repair && win32.relative(destination, item.path!)) return;
    // The official installer can update an existing standalone selection even without its visible launcher.
    if (process.platform === 'win32') {
      try {
        const inside = (base: string, path: string) =>
          physical(path).startsWith(physical(base) + '\\') && physical(path) === win32.join(physical(base), win32.relative(base, path)).toLowerCase();
        if (repair) verifyWorkerEntry(codex ? 'codex' : 'agy', destination, env, {});
        if (!inside(home, local) || (!repair && !inside(local, destination)) || !existsSync(plan.argv[0]!) ||
            (codex && !inside(home, win32.join(home, '.codex', 'packages', 'standalone'))) ||
            (!codex && !inside(local, win32.join(local, 'antigravity', 'staging')))) return;
      } catch { return; }
    }
    if ((!repair && existsSync(destination)) || (codex && (Object.keys(env).some(key => /^CODEX_(HOME|RELEASE|INSTALL.*)$/i.test(key) && env[key])
      || (!repair && existsSync(win32.join(home, '.codex', 'packages', 'standalone', 'current')))))) return;
    if (repair) plan.method = codex ? 'codex-repair' : 'agy-repair';
    delete item.install_block;
    const destinations = [digest(destination.toLowerCase())];
    const descriptor = { method: plan.method, resources: null, key: digest(['install', item.executor, plan, home, destinations]) };
    return { plan, descriptor, destinations, prefix: undefined };
  }
  if (plan.kind !== 'run') return;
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
