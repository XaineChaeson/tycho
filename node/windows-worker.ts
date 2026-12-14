// Desktop evidence is informational. Neither an AppX install location nor a GUI is a launch target.
import type { NodeExecutorStatus } from '../shared/node-protocol.ts';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import { closeSync, existsSync, openSync, readSync, realpathSync } from 'node:fs';
import { win32 } from 'node:path';
import { envOf, placesOf, testLookup } from './locate.ts';

// Both PE32 and PE32+ put Subsystem at offset 68 of the optional header.
export function consoleExecutable(file: string) {
  const fd = openSync(file, 'r');
  try {
    const header = Buffer.alloc(94);
    if (readSync(fd, header, 0, 64, 0) !== 64 || header.readUInt16LE() !== 0x5a4d) return false;
    const offset = header.readUInt32LE(60);
    return readSync(fd, header, 0, header.length, offset) === header.length && header.readUInt32LE() === 0x4550 &&
      [0x10b, 0x20b].includes(header.readUInt16LE(24)) && header.readUInt16LE(24 + 68) === 3;
  } finally { closeSync(fd); }
}

export function verifyWorkerEntry(name: string, path: string, env: NodeJS.ProcessEnv,
  options: { realpath?: (path: string) => string; isFile?: (path: string) => boolean }) {
  if ((name !== 'codex' && name !== 'agy') || !/\.exe$/i.test(path)) return;
  const local = envOf(env, 'LOCALAPPDATA');
  const entry = placesOf(name).find(place => place.kind === 'under' && place.firstInstall);
  if (local && entry?.kind === 'under' && !win32.relative(win32.join(local, ...entry.path), path)) {
    // TEMP and inherited user paths can use 8.3 names. Resolve the trusted base, never the suffix.
    const resolve = options.realpath ?? realpathSync.native;
    const real = resolve(path);
    if (win32.relative(win32.join(resolve(local), ...entry.path), real)) {
      // The Codex installer publishes its bin through a junction into a versioned release.
      const home = envOf(env, 'USERPROFILE');
      const release = home && win32.relative(win32.join(resolve(home), '.codex', 'packages', 'standalone', 'releases'), real);
      if (name !== 'codex' || !release || !/^[^\\.][^\\]*\\(?:bin\\)?codex\.exe$/i.test(release))
        throw new Error('无法确认命令的实际安装位置');
    }
  }
  if (!options.isFile && !consoleExecutable(path)) throw new Error('无法确认这是命令行程序');
}

export async function desktopPresent(executor: string, env: NodeJS.ProcessEnv, file = existsSync,
  store: (env: NodeJS.ProcessEnv) => boolean | Promise<boolean> = storeCodex) {
  const local = envOf(env, 'LOCALAPPDATA');
  if (!local || !/^[a-z]:\\/i.test(local)) return false;
  const programs = win32.join(local, 'Programs');
  if (executor === 'codex') return file(win32.join(programs, 'Codex', 'Codex.exe')) || store(env);
  return executor === 'gemini' && ['Antigravity', 'Antigravity IDE'].some(dir =>
    file(win32.join(programs, dir, dir + '.exe')));
}

export function workerPath(path: string, inherited: NodeJS.ProcessEnv, refreshed: NodeJS.ProcessEnv) {
  const visible = (env: NodeJS.ProcessEnv) => envOf(env,'PATH')?.split(';').some(dir =>
    win32.isAbsolute(dir) && !win32.relative(dir,win32.dirname(path)));
  return visible(inherited) ? 'inherited' : visible(refreshed) ? 'refreshed' : 'fallback';
}

export async function workerContext(item: NodeExecutorStatus, env: NodeJS.ProcessEnv) {
  if (!['codex','gemini'].includes(item.executor)) return;
  item.worker_path = item.path ? workerPath(item.path, process.env, env) : item.command_missing ? 'missing' : 'unknown';
  if (item.executor === 'codex' && item.command_missing && await storeCodex(env,true)) item.chatgpt_present = true;
}

async function storeCodex(env: NodeJS.ProcessEnv, chat = false) {
  const root = envOf(env, 'SystemRoot');
  if (!root || !/^[a-z]:\\/i.test(root) || testLookup) return false;
  try {
    const shell = win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    return (await promisify(execFile)(shell, ['-NoProfile', '-NonInteractive', '-Command',
      chat ? "if (Get-AppxPackage -Name OpenAI.ChatGPT-Desktop -ErrorAction Stop) { 'present' }" :
      "if (Get-AppxPackage -Name OpenAI.Codex -ErrorAction Stop) { 'present' }"],
    { timeout: 3000, windowsHide: true, encoding: 'utf8', maxBuffer: 4096 })).stdout.trim() === 'present';
  } catch { return false; }
}
