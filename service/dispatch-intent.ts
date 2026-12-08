import { ADAPTERS, EXECUTOR_IDS } from '../adapters/all.ts';
import type { ConsoleTaskCreationIntent } from '../shared/review.ts';
import type { TierId } from '../shared/tiers.ts';
import { InputError } from './errors.ts';
import { taskCreationIntent } from './review.ts';
import type { DispatchPresets } from './settings.ts';

export type FrozenTaskIntent = ConsoleTaskCreationIntent & { tier?: TierId };

export function consoleTaskIntent(value: unknown): ConsoleTaskCreationIntent {
  const review = taskCreationIntent(value);
  if (value == null) return review;
  const { preset, prefer_executor } = value as Record<string, unknown>;
  if (preset !== undefined && (typeof preset !== 'string' || !preset.trim())) {
    throw new InputError('preset 必须是已登记的派发预设名');
  }
  if (prefer_executor != null && (typeof prefer_executor !== 'string' || !Object.hasOwn(ADAPTERS, prefer_executor))) {
    throw new InputError(`prefer_executor 只能是已注册的执行器（${EXECUTOR_IDS.join('、')}），或者留空`);
  }
  return {
    ...review,
    ...(preset === undefined ? {} : { preset: preset.trim() }),
    ...(prefer_executor === undefined ? {} : { prefer_executor }),
  };
}

// Use the same expansion for a tool invocation and the owner's selection at send time.
// An absent executor leaves the caller's choice open. An explicit null clears it.
export function resolveCreationDispatch(
  fields: { tier?: TierId; preset?: string; prefer_executor?: string | null },
  presetsNow: () => DispatchPresets,
): { tier?: TierId; preferExecutor?: string | null } {
  const named = fields.preset?.trim();
  if (named === undefined) return { tier: fields.tier, preferExecutor: fields.prefer_executor };
  const presets = presetsNow();
  const preset = Object.hasOwn(presets, named) ? presets[named] : undefined;
  if (preset === undefined) {
    const known = Object.keys(presets);
    throw new InputError(known.length === 0
      ? `还没有配置任何派发预设，用不了 preset=${named}；可以直接传 tier 与 prefer_executor`
      : `没有这个派发预设：${named}（已配置的是：${known.join('、')}）`);
  }
  return {
    tier: fields.tier ?? preset.tier,
    preferExecutor: fields.prefer_executor === undefined ? preset.prefer_executor ?? undefined : fields.prefer_executor,
  };
}
