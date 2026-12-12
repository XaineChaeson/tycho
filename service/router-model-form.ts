import { InputError } from './errors.ts';
import type { Ledger } from './ledger.ts';
import { leadFields } from './placement-form.ts';
import type { EffectiveRuntime } from './router-binding.ts';

export function routerModelForm(
  ledger: Ledger,
  runtime: (project: string, lead: string | null) => EffectiveRuntime,
  actor: string,
) {
  const save = (project: string, lead: string | null, body: Record<string, unknown>) => {
    if (body.router_model === undefined) return;
    ledger.setRouterModel(project, lead, body.router_model, { actor });
    if (body.router_model === null) return;
    const target = runtime(project, lead);
    if (target.problem || !target.model_view) throw new InputError(target.problem ?? '当前没有可用模型');
  };
  function saveLead(project: string, id: string | null, body: Record<string, unknown>) {
    return ledger.transaction(() => {
      const fields = leadFields(body);
      const lead = id
        ? ledger.updateLead(
            id,
            {
              ...(typeof body.name === 'string' ? { name: body.name } : {}),
              ...(typeof body.charter === 'string' ? { charter: body.charter } : {}),
              ...fields,
            },
            { actor },
          )
        : ledger.createLead(
            project,
            { name: String(body.name ?? ''), charter: String(body.charter ?? ''), ...fields },
            { actor },
          );
      save(project, lead.id, body);
      return lead;
    });
  }
  return { save, saveLead };
}
