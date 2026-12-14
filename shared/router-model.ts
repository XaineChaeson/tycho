import type { ModelInfo } from './adapter-types.ts';

export type RouterModel = { executor?: string; model?: string; effort?: string };
export type ModelOption = ModelInfo & { requiresEffort?: true };
export type ChatIssue = Extract<import('./i18n.ts').MessageKey, `chat.issue.${string}`>;
export interface RouterModelView {
  topic?: string | null;
  issue?: ChatIssue;
  check?: { kind: 'machine' | 'catalog'; key: string };
  selection: RouterModel | null;
  requested: RouterModel;
  inherited: RouterModel;
  executor?: string;
  groups?: { executor: string; models: ModelOption[] }[];
  models: ModelInfo[];
  version?: string;
  problem: string | null;
}
export interface RouterModelReceipt {
  requested: RouterModel;
  confirmed: RouterModel;
  executor: string;
  version?: string;
}

export function modelFields(model: unknown, effort: unknown): RouterModel {
  const valid = (value: unknown): value is string =>
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 256 &&
    value === value.trim() &&
    !/[\p{Cc}\p{Cf}]/u.test(value);
  return { ...(valid(model) ? { model } : {}), ...(valid(effort) ? { effort } : {}) };
}
