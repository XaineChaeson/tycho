import type { Route } from './http.ts';
import type { IncomingMessage } from 'node:http';
import type { HttpOptions } from './http.ts';
import type { createRepairRequests } from './router-repair.ts';
import { HttpError, sendJson } from './http-response.ts';

export function executorRepairRoutes(options: Pick<HttpOptions,'executorUpdates'>, repairs: ReturnType<typeof createRepairRequests>,
  readJson: (request: IncomingMessage) => Promise<Record<string, unknown>>): Route[] {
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
  ];
  return routes;
}
