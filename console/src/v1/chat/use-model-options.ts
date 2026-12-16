// A disclosure belongs to the exact catalog being browsed, never a stale name after a refresh.
import { useState } from 'react';
import type { ModelOption, RouterModelView } from '@shared/router-model';

export function useModelOptions(open: boolean, view?: RouterModelView) {
  const [browse, setBrowse] = useState<{ executor: string; model?: ModelOption }>();
  const selection = view?.selection;
  const current = selection?.executor ?? view?.executor;
  const groups = open ? view?.groups ?? [] : [];
  const group = groups.find(g => g.executor === (browse?.executor ?? current)) ?? groups[0];
  const chosen = group?.executor === current ? group?.models.find(m => m.id === view?.requested.model) : undefined;
  const marked = selection?.model ? chosen : undefined;
  const draft = browse?.model;
  const expanded = draft && group?.models.includes(draft) ? draft : undefined;
  const effortSelected = (model: ModelOption, effort?: string) =>
    model === marked && effort === selection?.effort;
  const incompatible = Boolean(expanded && selection?.effort && !expanded.efforts?.includes(selection.effort));
  return { groups, group, marked, expanded, setBrowse, effortSelected, incompatible };
}
