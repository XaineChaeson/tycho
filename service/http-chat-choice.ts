import type { Route } from './http.ts';
import type { IncomingMessage } from 'node:http';
import type { HttpOptions } from './http.ts';
import { chatChoiceHttp } from './chat-choice-http.ts';
import { sendJson } from './http-response.ts';

export function chatChoiceRoutes(options: HttpOptions, actor: string, requireSteady: (what: string) => void,
  readJson: (request: IncomingMessage) => Promise<Record<string, unknown>>): Route[] {
  const chatChoice = chatChoiceHttp(options, actor, requireSteady);
  const routes: Route[] = [
    { method: 'PUT', path: '/api/tasks/:id/chat-model', outside: true, handle: async ({ request, response, params, url }) => sendJson(response, 200, chatChoice.task(params[0]!,await readJson(request))) },
    { method: 'GET', path: '/api/tasks/:id/chat-model', outside: true, handle: ({ request, response, params, url }) => sendJson(response, 200, chatChoice.task(params[0]!)) },
    { method: 'POST', path: '/api/projects/:id/chat-model', outside: true, handle: async ({ request, response, params, url }) => sendJson(response, 200, await chatChoice.check(params[0]!,url,await readJson(request))) },
    { method: 'PUT', path: '/api/projects/:id/chat-model', outside: true, handle: async ({ request, response, params, url }) => sendJson(response, 200, chatChoice.project(params[0]!,url,await readJson(request))) },
    { method: 'GET', path: '/api/projects/:id/chat-model', outside: true, handle: ({ request, response, params, url }) => sendJson(response, 200, chatChoice.project(params[0]!,url)) },
  ];
  return routes;
}
