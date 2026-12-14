import type { Route } from './http.ts';
import type { Asked, Visitor } from './http.ts';

type Handler = (asked: Asked & { visitor: Visitor }) => void;

export function desktopDeviceRoutes(listConsoleSessions: Handler, revokeConsoleSession: Handler, revokeOtherConsoleSessions: Handler): Route[] {
  const routes: Route[] = [
    { method: 'GET', path: '/api/console-sessions', outside: true, handle: listConsoleSessions },
    { method: 'POST', path: '/api/console-sessions/:id/revoke', outside: true, handle: revokeConsoleSession },
    { method: 'POST', path: '/api/console-sessions/revoke-others', outside: true, handle: revokeOtherConsoleSessions },
  ];
  return routes;
}
