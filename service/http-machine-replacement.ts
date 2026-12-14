import type { Route } from './http.ts';
import type { ServerResponse } from 'node:http';

export function machineReplacementRoutes(deleteMachine: (response: ServerResponse, id: string, confirmed: boolean) => void,
  accountId: (encoded: string) => string): Route[] {
  const routes: Route[] = [
    { method: 'DELETE', path: '/api/machines/:id', outside: true, handle: ({ response, url, params }) => deleteMachine(response, accountId(params[0]!), url.searchParams.get('confirm') === '1') },
  ];
  return routes;
}
