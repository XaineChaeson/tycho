import type { Route } from './http.ts';
import type { IncomingMessage } from 'node:http';
import type { HttpOptions } from './http.ts';
import type { createRepairRequests } from './router-repair.ts';
import { InputError } from './errors.ts';
import { createLedgerHelperTrustStore, setHelperTrustEntry } from './executor-assist.ts';
import { HttpError, sendJson } from './http-response.ts';

export function executorRepairRoutes(
  options: Pick<HttpOptions, 'executorUpdates' | 'ledger' | 'machines'>,
  repairs: ReturnType<typeof createRepairRequests>,
  readJson: (request: IncomingMessage) => Promise<Record<string, unknown>>,
): Route[] {
  const routes: Route[] = [
    {
      method: 'GET', path: '/api/executors/updates', outside: true,
      handle: ({ response }) => {
        if (!options.executorUpdates) throw new HttpError(503, '执行器更新服务未启用');
        sendJson(response, 200, options.executorUpdates.status());
      },
    },
    {
      method: 'POST', path: '/api/executors/updates/check', outside: true,
      handle: async ({ response }) => {
        if (!options.executorUpdates) throw new HttpError(503, '执行器更新服务未启用');
        await options.executorUpdates.refreshUpstream(true);
        sendJson(response, 200, options.executorUpdates.status());
      },
    },
    {
      method: 'POST', path: '/api/executors/updates/run', outside: true,
      handle: async ({ request, response }) => {
        if (!options.executorUpdates) throw new HttpError(503, '执行器更新服务未启用');
        sendJson(response, 200, repairs.run(options.executorUpdates, await readJson(request)));
      },
    },
    {
      method: 'PUT', path: '/api/executors/updates/policy', outside: true,
      handle: async ({ request, response }) => {
        if (!options.executorUpdates) throw new HttpError(503, '执行器更新服务未启用');
        const body = await readJson(request);
        const policy = options.executorUpdates.setPolicy(body);
        sendJson(response, 200, { policy, status: options.executorUpdates.status() });
      },
    },
    {
      method: 'GET', path: '/api/executors/assist/trust', outside: true,
      handle: ({ response }) => {
        const store = createLedgerHelperTrustStore(options.ledger);
        sendJson(response, 200, { trust: store.list() });
      },
    },
    {
      method: 'PUT', path: '/api/executors/assist/trust', outside: true,
      handle: async ({ request, response }) => {
        const body = await readJson(request);
        const helperMachineId = typeof body.helper_machine_id === 'string' ? body.helper_machine_id.trim() : '';
        const targetMachineId = typeof body.target_machine_id === 'string' ? body.target_machine_id.trim() : '';
        if (!helperMachineId || !targetMachineId || typeof body.trusted !== 'boolean') {
          throw new InputError('请提供合法的 helper_machine_id、target_machine_id 与 trusted（布尔值）');
        }
        const store = createLedgerHelperTrustStore(options.ledger);
        const result = setHelperTrustEntry({
          store,
          machines: options.machines,
          helperMachineId,
          targetMachineId,
          trusted: body.trusted,
          hostKeyFingerprint: typeof body.host_key_fingerprint === 'string' ? body.host_key_fingerprint : undefined,
          actor: 'console',
        });
        sendJson(response, 200, { ok: true, trusted: result.trusted, record: result.record, trust: result.list });
      },
    },
  ];
  return routes;
}
