// Platform-neutral Windows PE console-subsystem verification, trusted-base containment,
// PATH-source classification, and adapter-driven desktop evidence helpers.
// Zero hardcoded executor names: every vendor rule comes from Adapter.installDiagnostics.
import { execFile } from 'node:child_process';
import { closeSync, existsSync, openSync, readSync, realpathSync } from 'node:fs';
import { basename, dirname, posix, win32 } from 'node:path';
import { promisify } from 'node:util';
import { ADAPTERS } from '../adapters/all.ts';
import type { Adapter, AdapterInstallDiagnostics } from '../adapters/types.ts';
import type { NodeExecutorStatus } from '../shared/node-protocol.ts';
import { envOf, placesOf, testLookup } from './locate.ts';

export function adapterForCommand(name: string, platform: NodeJS.Platform = process.platform): [string, Adapter] | undefined {
  const bare = platform === 'win32'
    ? win32.basename(name).replace(/\.(exe|cmd|bat|com)$/i, '').toLowerCase()
    : posix.basename(name).toLowerCase();
  return Object.entries(ADAPTERS).find(([, adapter]) => adapter.probe?.command.toLowerCase() === bare);
}

// Both PE32 (0x10b) and PE32+ (0x20b) store Subsystem at offset 68 of the optional header.
// Subsystem === 3 is IMAGE_SUBSYSTEM_WINDOWS_CUI (console executable); 2 is GUI.
export function consoleExecutable(file: string): boolean {
  const fd = openSync(file, 'r');
  try {
    const header = Buffer.alloc(94);
    if (readSync(fd, header, 0, 64, 0) !== 64 || header.readUInt16LE(0) !== 0x5a4d) return false;
    const offset = header.readUInt32LE(60);
    return (
      readSync(fd, header, 0, header.length, offset) === header.length
      && header.readUInt32LE(0) === 0x4550
      && (header.readUInt16LE(24) === 0x10b || header.readUInt16LE(24) === 0x20b)
      && header.readUInt16LE(24 + 68) === 3
    );
  } finally {
    closeSync(fd);
  }
}

export function physicalPath(target: string, platform: NodeJS.Platform = process.platform, resolveReal: (p: string) => string = realpathSync.native): string {
  const p = platform === 'win32' ? win32 : posix;
  if (p.dirname(target) === target) return platform === 'linux' ? resolveReal(target) : resolveReal(target).toLowerCase();
  const real = existsSync(target) ? resolveReal(target) : p.join(physicalPath(p.dirname(target), platform, resolveReal), p.basename(target));
  return platform === 'linux' ? real : real.toLowerCase();
}

export function isInsideTrustedBase(
  base: string,
  target: string,
  platform: NodeJS.Platform = process.platform,
  resolveReal: (p: string) => string = realpathSync.native,
): boolean {
  const p = platform === 'win32' ? win32 : posix;
  const realBase = physicalPath(base, platform, resolveReal);
  const realTarget = physicalPath(target, platform, resolveReal);
  const sep = platform === 'win32' ? '\\' : '/';
  const expected = p.join(realBase, p.relative(base, target));
  const normExpected = platform === 'linux' ? expected : expected.toLowerCase();
  return realTarget.startsWith(realBase + sep) && realTarget === normExpected;
}

export function isUnsafeExecutorPath(name: string, candidate: string, platform: NodeJS.Platform = process.platform): boolean {
  const match = adapterForCommand(name, platform);
  const rules = match?.[1].installDiagnostics?.unsafePaths;
  if (!rules?.length) return false;
  const normalized = platform === 'win32' ? win32.normalize(candidate) : posix.normalize(candidate);
  return rules.some((rule) => rule.platforms.includes(platform) && rule.pattern.test(normalized));
}

// Verifies a Windows standalone `.exe` candidate before running it:
//   1. If it matches the adapter's `firstInstall` destination, verify realpath resolves inside the
//      expected base or passes the adapter's `verifyStandaloneTarget` (handling 8.3 short paths & junctions).
//   2. On real filesystem lookups (no test `isFile` stub), verify PE Subsystem === CUI (rejects GUI apps).
export function verifyWin32ExecutableEntry(
  name: string,
  path: string,
  env: NodeJS.ProcessEnv,
  options: { realpath?: (path: string) => string; isFile?: (path: string) => boolean },
): void {
  if (!/\.exe$/i.test(path)) return;
  const match = adapterForCommand(name, 'win32');
  if (!match) return;
  const [, adapter] = match;
  const diag = adapter.installDiagnostics;
  const entry = placesOf(name).find((place) => place.kind === 'under' && place.firstInstall && place.platforms.includes('win32'));
  if (entry?.kind === 'under') {
    const base = envOf(env, entry.variable, 'win32');
    if (base && !win32.relative(win32.join(base, ...entry.path), path)) {
      // TEMP and inherited user paths can use 8.3 short names. Resolve the trusted base, never the suffix.
      const resolveReal = options.realpath ?? realpathSync.native;
      const resolvedPath = resolveReal(path);
      const expected = win32.join(resolveReal(base), ...entry.path);
      if (win32.relative(expected, resolvedPath)) {
        const allowed = diag?.verifyStandaloneTarget?.({ path, resolvedPath, env, realpath: resolveReal }) === true;
        if (!allowed) throw new Error('无法确认命令的实际安装位置');
      }
    }
  }
  // Only check PE header when adapter declares installDiagnostics (or when verifying a real binary on disk).
  if (diag && !options.isFile && !consoleExecutable(path)) {
    throw new Error('无法确认这是命令行程序');
  }
}

export function classifyWorkerPathSource(
  foundPath: string,
  inherited: NodeJS.ProcessEnv,
  refreshed: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): 'inherited' | 'refreshed' | 'fallback' {
  const isWin = platform === 'win32';
  const sep = isWin ? ';' : ':';
  const p = isWin ? win32 : posix;
  const targetDir = p.dirname(foundPath);
  const visible = (env: NodeJS.ProcessEnv): boolean => {
    const raw = envOf(env, 'PATH', platform);
    if (!raw) return false;
    return raw.split(sep).some((dir) => {
      const trimmed = dir.trim();
      if (!trimmed || !p.isAbsolute(trimmed)) return false;
      return isWin ? !win32.relative(trimmed, targetDir) : posix.normalize(trimmed) === posix.normalize(targetDir);
    });
  };
  return visible(inherited) ? 'inherited' : visible(refreshed) ? 'refreshed' : 'fallback';
}

export type AppxChecker = (packageName: string, env: NodeJS.ProcessEnv) => boolean | Promise<boolean>;

async function defaultAppxChecker(packageName: string, env: NodeJS.ProcessEnv): Promise<boolean> {
  if (!/^[A-Za-z0-9._-]{1,80}$/.test(packageName)) return false;
  const root = envOf(env, 'SystemRoot', 'win32');
  if (!root || !/^[a-z]:\\/i.test(root) || testLookup) return false;
  try {
    const shell = win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const out = await promisify(execFile)(
      shell,
      ['-NoProfile', '-NonInteractive', '-Command', `if (Get-AppxPackage -Name '${packageName}' -ErrorAction Stop) { 'present' }`],
      { timeout: 3000, windowsHide: true, encoding: 'utf8', maxBuffer: 4096 },
    );
    return out.stdout.trim() === 'present';
  } catch {
    return false;
  }
}

export interface DesktopEvidenceResult {
  desktop_present: boolean;
  adapter_hints: Record<string, string | boolean>;
}

export async function collectDesktopEvidence(
  executor: string,
  env: NodeJS.ProcessEnv,
  options: {
    platform?: NodeJS.Platform;
    exists?: (file: string) => boolean;
    checkAppx?: AppxChecker;
    diagnostics?: AdapterInstallDiagnostics;
  } = {},
): Promise<DesktopEvidenceResult> {
  const platform = options.platform ?? process.platform;
  const evidence = options.diagnostics?.desktopEvidence ?? ADAPTERS[executor]?.installDiagnostics?.desktopEvidence;
  const hints: Record<string, string | boolean> = {};
  if (!evidence || !evidence.platforms.includes(platform)) {
    return { desktop_present: false, adapter_hints: hints };
  }
  const fileExists = options.exists ?? existsSync;
  const checkAppx = options.checkAppx ?? defaultAppxChecker;
  let desktopPresent = false;
  for (const spec of evidence.files ?? []) {
    const base = envOf(env, spec.variable, platform);
    if (!base) continue;
    if (platform === 'win32' && !/^[a-z]:\\/i.test(base)) continue;
    const candidate = platform === 'win32' ? win32.join(base, ...spec.path) : posix.join(base, ...spec.path);
    if (fileExists(candidate)) {
      desktopPresent = true;
      break;
    }
  }
  if (platform === 'win32' && evidence.appxPackages?.length) {
    for (const pkg of evidence.appxPackages) {
      if (pkg.countsAsDesktop && desktopPresent && !pkg.hintKey) continue;
      const present = await checkAppx(pkg.name, env);
      if (present) {
        if (pkg.countsAsDesktop) desktopPresent = true;
        if (pkg.hintKey) hints[pkg.hintKey] = true;
      }
    }
  }
  if (desktopPresent && evidence.desktopLabel) {
    hints.desktop_label = evidence.desktopLabel;
  }
  return { desktop_present: desktopPresent, adapter_hints: hints };
}

export async function enrichExecutorProbeContext(
  item: NodeExecutorStatus,
  refreshedEnv: NodeJS.ProcessEnv,
  inheritedEnv: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): Promise<void> {
  const hasDiag = Boolean(ADAPTERS[item.executor]?.installDiagnostics);
  if (!hasDiag) return;
  item.worker_path = item.path
    ? classifyWorkerPathSource(item.path, inheritedEnv, refreshedEnv, platform)
    : item.command_missing
      ? 'missing'
      : 'unknown';
  if (item.command_missing && platform === 'win32') {
    const evidence = await collectDesktopEvidence(item.executor, refreshedEnv, { platform });
    if (evidence.desktop_present) item.desktop_present = true;
    if (Object.keys(evidence.adapter_hints).length > 0) {
      item.adapter_hints = { ...(item.adapter_hints ?? {}), ...evidence.adapter_hints };
    }
  }
}

export function basenameSafe(filePath: string): string {
  return basename(filePath) || dirname(filePath);
}
