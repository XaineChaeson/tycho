import { createHash } from 'node:crypto';
import type { ServerResponse } from 'node:http';
import { t } from '../shared/i18n.ts';
import type { ChatIssue, ModelCAS, RouterModelView } from '../shared/router-model.ts';
import { usesMachineCatalog } from './model-options.ts';
import { isSubscription, routerSubscriptions } from './router-subscriptions.ts';
import type { HttpOptions } from './http.ts';
import { InputError } from './errors.ts';
import { routerScopeChoice, routerTargetReader } from './router-target-reader.ts';
import type { WorkerModelWriteOptions } from './worker-model.ts';
import { workerView } from './worker-model-view.ts';
import { machineReporter } from './task-route.ts';

// Validates optional `expected_model_version` and emits `X-Tycho-Model-Cas: verified | legacy_unverified`.
export function parseExpectedModelVersion(raw: unknown, response?: ServerResponse): { expectedModelVersion?: number; modelCas: ModelCAS } {
  if (raw !== undefined) {
    if (!Number.isInteger(raw) || (raw as number) < 0) {
      throw new InputError('expected_model_version 要是非负整数');
    }
    if (response && !response.headersSent) response.setHeader('X-Tycho-Model-Cas', 'verified');
    return { expectedModelVersion: raw as number, modelCas: 'verified' };
  }
  if (response && !response.headersSent) response.setHeader('X-Tycho-Model-Cas', 'legacy_unverified');
  return { modelCas: 'legacy_unverified' };
}

// Parses optional WP1 model CAS / override fields from task/approval write bodies and marks
// legacy clients that omit `expected_model_version` with `X-Tycho-Model-Cas: legacy_unverified`.
export function workerModelWriteFromBody(body: Record<string, unknown>, response?: ServerResponse): WorkerModelWriteOptions {
  const { expectedModelVersion } = parseExpectedModelVersion(body.expected_model_version, response);
  if (body.override_queued_inputs !== undefined && typeof body.override_queued_inputs !== 'boolean') {
    throw new InputError('override_queued_inputs 要是布尔值');
  }
  return {
    ...(expectedModelVersion === undefined ? {} : { expectedModelVersion }),
    ...(body.model_selection !== undefined ? { modelSelection: body.model_selection } : {}),
    ...(body.override_queued_inputs === true ? { overrideQueuedInputs: true } : {}),
  };
}

export function chatChoiceHttp(
  { ledger, logins, nodes, session, runner, models }: {
    runner?: Pick<NonNullable<HttpOptions['runner']>, 'checkMachine'>;
    models?: Pick<NonNullable<HttpOptions['models']>, 'refresh'>;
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
  const scope = (id: string, url: URL) => {
    const lead = url.searchParams.get('lead') || null;
    ledger.getProject(id);
    const member = lead ? ledger.findLead(lead) : null;
    if (lead && (!member || member.project_id !== id || member.state === 'retired'))
      throw new InputError('负责人不可用');
    return lead;
  };

  function inspect(id: string, url: URL): { view: RouterModelView; run?: () => Promise<boolean> } {
    const lead = scope(id, url);
    const topic = ledger.currentSegment(id, lead)?.id ?? null;
    const version = ledger.routerModelVersion(id, lead);
    const choice = routerScopeChoice(ledger, id, lead);
    const target = read(id, lead, choice, true, true);
    const view: RouterModelView = { ...target.model_view!, topic, model_selection_version: version };
    const { selection } = view;
    function unavailable(issue: ChatIssue) {
      return { view: { selection, requested: selection ?? {}, inherited: {}, topic, model_selection_version: version, issue, problem: t(issue), groups: [], models: [] } };
    }
    // Queue mode has no target. In particular the host's report cannot stand in for a remote.
    if (target.mode === 'queue') {
      const pinned = choice.account && ledger.getMachineLoginById(choice.account);
      if (pinned && !ledger.loginPool({ project_id: id }, true).ids.includes(pinned.id))
        return unavailable('chat.issue.grant');
      const refs = ledger.agentPlacement(id, lead).placement_machines;
      const pool = ledger.composerMachines(id).filter(m => refs.includes(m.uid) || refs.includes(m.id));
      const candidates = pinned ? pool.filter(m => m.id === pinned.machine) : pool;
      if (!candidates.length || pool.length !== refs.length) return unavailable('chat.issue.target');
      if (candidates.every(m => !nodes.connected(m.id))) return unavailable('chat.issue.offline');
      return unavailable('chat.issue.capability');
    }
    const machine = target.machineId ?? ledger.hostMachine();
    const standalone = target.mode === 'host' && machine === undefined;
    if (!machine && !standalone) return unavailable(target.mode === 'host' ? 'chat.issue.host' : 'chat.issue.target');
    const online = standalone || (!!machine && nodes.connected(machine));
    if (view.issue === 'chat.issue.scope') return unavailable(view.issue);
    if (view.issue === 'chat.issue.grant') {
      const denied = unavailable(isSubscription(choice.account) ? 'chat.issue.subscription' : view.issue);
      // Alternatives have independent grants. Never expose inherited fields from a revoked binding.
      if (!view.groups?.length || !online) return denied;
      return { view: { ...denied.view, groups: view.groups } };
    }
    if (!online) return unavailable('chat.issue.offline');
    if (!view.issue) return { view };
    // A placement error may contain a private machine name. Use only the verified plan's reason.
    view.problem = t(view.issue);
    const catalog = view.issue === 'chat.issue.catalog';
    if (!catalog && !['chat.issue.stale', 'chat.issue.missing', 'chat.issue.executor', 'chat.issue.version',
      'chat.issue.login', 'chat.issue.local'].includes(view.issue)) return { view };
    const node = machine ? ledger.getMachine(machine) : undefined;
    const login = target.account_id ? logins.get(target.account_id) : undefined;
    const sub = !login && !catalog && isSubscription(choice.account)
      ? routerSubscriptions(ledger, id, choice.tier).get(choice.account)
      : undefined;
    const subMembers = sub?.members.filter(m => !m.machine || m.machine === machine);
    const home = ledger.projectHome(id);
    if ((!node && !(standalone && catalog)) || (!login && !subMembers?.length) || (home && home.phase !== 'owned') || (catalog ? !models : !runner)) return { view };
    const localCatalog = catalog && !!login && usesMachineCatalog(login);
    if (localCatalog && (!node || !runner)) return { view };
    const kind = catalog ? 'catalog' : 'machine';
    const authStamp = login
      ? [login.id, login.executor, ledger.accountCredentialRef(login.id), ledger.quotaGeneration(login.id)]
      : [sub!.id, sub!.executor, subMembers!.map(m => [m.id, ledger.accountCredentialRef(m.id), ledger.quotaGeneration(m.id)])];
    const key = createHash('sha256').update(JSON.stringify([id, lead, topic, choice, selection, node?.uid ?? null, authStamp, kind])).digest('hex');
    return {
      view: { ...view, check: { kind, key } },
      run: async () => {
        if (!catalog) return (await runner!.checkMachine(node!)).reachable;
        if (localCatalog) {
          if (!(await runner!.checkMachine(node!)).reachable) return false;
          // A command-backed catalog consumes a report. Recheck the grant across the await.
          steady('核对账号目录');
          if (inspect(id, url).view.check?.key !== key) return true;
        }
        return (await models!.refresh(login!)).ok;
      },
    };
  }

  const active = new Map<string, Promise<boolean>>();
  async function check(id: string, url: URL, body: Record<string, unknown>) {
    steady('核对可用模型');
    const { view, run } = inspect(id, url);
    if (!run || !view.check || body.key !== view.check.key || body.topic !== view.topic)
      throw new InputError('核对条件已变更，请重新核对');
    const { key } = view.check;
    const pending = active.get(key) ?? run().finally(() => active.delete(key));
    active.set(key, pending);
    if (!(await pending.catch(() => false))) throw new InputError('未能取得新的报告或目录，请重新核对');
    return inspect(id, url).view;
  }

  const project = (id: string, url: URL, body?: Record<string, unknown>, response?: ServerResponse): RouterModelView => {
    if (!body) return inspect(id, url).view;
    const lead = scope(id, url);
    const view = () => read(id, lead, routerScopeChoice(ledger, id, lead), true, true).model_view!;
    steady('调整话题');
    const result = ledger.transaction(() => {
      const current = ledger.currentSegment(id, lead)?.id ?? null;
      let modelCas: ModelCAS | undefined;
      if (body.history !== undefined) {
        if (current !== body.topic) throw new InputError('话题已变更，请刷新后再试');
        if (!current || typeof body.history !== 'string' || typeof body.link !== 'boolean')
          throw new InputError('请选择历史对话');
        ledger.linkTopic(id, lead, current, body.history, body.link, ctx);
      } else {
        const cas = parseExpectedModelVersion(body.expected_model_version, response);
        modelCas = cas.modelCas;
        // If a concurrent first selection already materialized the initial segment (`null -> seg`),
        // reject the stale v0 writer with 409 MODEL_SELECTION_STALE instead of a generic 400.
        if (body.topic === null && current !== null && cas.expectedModelVersion !== undefined) {
          ledger.assertRouterModelVersion(id, lead, cas.expectedModelVersion);
        }
        if (current !== body.topic) throw new InputError('话题已变更，请刷新后再试');
        ledger.setRouterModel(id, lead, body.selection, ctx, ...(cas.expectedModelVersion === undefined ? [] : [{ expectedModelVersion: cas.expectedModelVersion }]));
      }
      const next = view();
      if (body.selection && next.problem) throw new InputError(next.problem);
      return {
        ...next,
        topic: ledger.currentSegment(id, lead)?.id ?? null,
        model_selection_version: ledger.routerModelVersion(id, lead),
        ...(modelCas === undefined ? {} : { model_cas: modelCas }),
      };
    });
    session.kick();
    return result;
  };
  const task = (id: string, body?: Record<string, unknown>, response?: ServerResponse) => {
    const row = ledger.getTask(id);
    const view = () => workerView(ledger, logins, row, machineReporter(nodes.reportedExecutors), nodes.connected, nodes.supportsIndependentReview);
    if (!body) return view();
    steady('调整任务模型');
    const { expectedModelVersion, modelCas } = parseExpectedModelVersion(body.expected_model_version, response);
    return ledger.transaction(() => {
      ledger.setWorkerModel(id, body.selection, ctx, ...(expectedModelVersion === undefined ? [] : [{ expectedModelVersion }]));
      const next = view();
      if (next.problem) throw new InputError(next.problem);
      return { ...next, model_cas: modelCas };
    });
  };
  return { project, task, check };
}
