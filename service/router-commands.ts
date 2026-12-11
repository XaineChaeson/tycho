import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { launchOf } from '../node/launch.ts';
import { geminiAdapter } from '../adapters/gemini.ts';
import { RouterUnavailable } from './session-host.ts';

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
