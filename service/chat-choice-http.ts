import type { HttpOptions } from './http.ts';
import { InputError } from './errors.ts';
import { routerScopeChoice, routerTargetReader } from './router-target-reader.ts';
import { workerView } from './worker-model-view.ts';
import { machineReporter } from './task-route.ts';

export function chatChoiceHttp(
  { ledger, logins, nodes, session }: {
    ledger: HttpOptions['ledger'];
    logins: Pick<HttpOptions['logins'], 'get' | 'list'>;
    nodes: Pick<HttpOptions['nodes'], 'reportedExecutors' | 'connected' | 'supportsIndependentReview' | 'reportedCapabilities' | 'supportsLeadTurns'>;
    session: Pick<HttpOptions['session'], 'kick'>;
  },
  actor: string,
  steady: (what: string) => void,
) {
  const read = routerTargetReader(ledger, logins, nodes);
  const ctx = { actor };
  const project = (id: string, url: URL, body?: Record<string, unknown>) => {
    const lead = url.searchParams.get('lead') || null;
    ledger.getProject(id);
    const member = lead ? ledger.findLead(lead) : null;
    if (lead && (!member || member.project_id !== id || member.state === 'retired'))
      throw new InputError('负责人不可用');
    const view = () => read(id, lead, routerScopeChoice(ledger, id, lead), true, true).model_view!;
    if (!body) return { ...view(), topic: ledger.currentSegment(id, lead)?.id ?? null };
    steady('调整话题');
    const result = ledger.transaction(() => {
      const current = ledger.currentSegment(id, lead)?.id ?? null;
      if (current !== body.topic) throw new InputError('话题已变更，请刷新后再试');
      if (body.history !== undefined) {
        if (!current || typeof body.history !== 'string' || typeof body.link !== 'boolean')
          throw new InputError('请选择历史话题');
        ledger.linkTopic(id, lead, current, body.history, body.link, ctx);
      } else ledger.setRouterModel(id, lead, body.selection, ctx);
      const next = view();
      if (body.selection && next.problem) throw new InputError(next.problem);
      return next;
    });
    session.kick();
    return result;
  };
  const task = (id: string, body?: Record<string, unknown>) => {
    const row = ledger.getTask(id);
    const view = () => workerView(ledger, logins, row, machineReporter(nodes.reportedExecutors), nodes.connected, nodes.supportsIndependentReview);
    if (!body) return view();
    steady('调整任务模型');
    return ledger.transaction(() => {
      ledger.setWorkerModel(id, body.selection, ctx);
      const next = view();
      if (next.problem) throw new InputError(next.problem);
      return next;
    });
  };
  return { project, task };
}
