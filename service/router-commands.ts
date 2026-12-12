import { codexSettings } from '../adapters/tier.ts';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { launchOf } from '../node/launch.ts';
import type { Adapter, Tier } from '../adapters/types.ts';
import { geminiAdapter } from '../adapters/gemini.ts';
import { RouterUnavailable } from './router-unavailable.ts';

export const routerInterruptLine = (id: string): string =>
  `${JSON.stringify({ type: 'control_request', request_id: id, request: { subtype: 'interrupt' } })}\n`;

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

export function routerBridgeTierFields(tier: Tier | undefined, gemini: boolean) {
  const tierValues = codexSettings(tier?.text ?? '');
  const tierValue = (key: string): string | undefined => {
    const value = tierValues.find((item) => item.key.trim() === key)?.value.trim();
    if (!value) return undefined;
    try { return JSON.parse(value) as string; } catch { return value; }
  };
  let geminiTier: Record<string, unknown> = {};
  if (gemini && tier?.text?.trim()) {
    try {
      const parsed: unknown = JSON.parse(tier.text);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) geminiTier = parsed as Record<string, unknown>;
    } catch { /* validated by checkTier */ }
  }
  const geminiModel = typeof geminiTier.model === 'string' && geminiTier.model.trim() !== '' ? geminiTier.model.trim() : undefined;
  const geminiEffort = typeof geminiTier.effort === 'string' && geminiTier.effort.trim() !== '' ? geminiTier.effort.trim() : undefined;
  return { tierValue, geminiModel, geminiEffort };
}

export function savedRouterCommand(executor: string, adapter?: Adapter): string | null | undefined {
  try {
    if (adapter?.nativeRouterBridge) return nativeRouterCommand(adapter.nativeRouterBridge.command).found ?? null;
    if (executor === 'codex') return launchOf(['codex'], process.env).found ?? null;
    if (executor === 'gemini') return launchOf(['agy'], process.env, process.platform, { places: geminiAdapter.installs }).found ?? null;
  } catch { return null; }
  return undefined;
}
