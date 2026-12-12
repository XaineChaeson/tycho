import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { launchOf } from '../node/launch.ts';
import type { Adapter } from '../adapters/types.ts';
import { geminiAdapter } from '../adapters/gemini.ts';
import { RouterUnavailable } from './router-unavailable.ts';

export function codexRouterCommand() {
  if (!existsSync(join(import.meta.dirname, 'router-codex.ts'))) throw new RouterUnavailable('Codex 负责人传输尚未安装');
  const found = launchOf(['codex'], process.env);
  if (found.verbatim) throw new RouterUnavailable('Codex 命令包装器不能直接启动；请安装标准 npm 包或可执行文件');
  return found;
}

export function geminiRouterCommand() {
  if (!existsSync(join(import.meta.dirname, 'router-gemini.ts'))) throw new RouterUnavailable('Gemini 负责人传输尚未安装');
  const found = launchOf(['agy'], process.env, process.platform, { places: geminiAdapter.installs });
  if (found.verbatim) throw new RouterUnavailable('Gemini 命令包装器不能直接启动；请安装标准 agy 可执行文件');
  return found;
}

export function nativeRouterCommand(command: string) {
  const found = launchOf([command], process.env);
  if (found.verbatim) throw new RouterUnavailable('负责人需要可直接启动的 CLI');
  return found;
}

export function savedRouterCommand(executor: string, adapter?: Adapter): string | null | undefined {
  try {
    if (adapter?.nativeRouterBridge) return nativeRouterCommand(adapter.nativeRouterBridge.command).found ?? null;
    if (executor === 'codex') return launchOf(['codex'], process.env).found ?? null;
    if (executor === 'gemini') return launchOf(['agy'], process.env, process.platform, { places: geminiAdapter.installs }).found ?? null;
  } catch { return null; }
  return undefined;
}
