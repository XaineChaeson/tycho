// A read the browser stopped — the query was cancelled, or the owner left the page — is the
// cancellation and nothing else. Its signal has to reach `fetch` (an aborted read that runs
// to completion still lands), and an abort coming back used to be reported as an unreadable
// answer, so the owner saw an error for a request nobody was waiting on any more.
import { expect, test, vi } from 'vitest';
import { api, isAbortError, session } from './api';
import { approvalsQuery, overviewQuery, tasksQuery, taskQuery } from './queries';

function abortError(): Error {
  const error = new Error('The operation was aborted.');
  error.name = 'AbortError';
  return error;
}

test('the signal a caller passes reaches fetch, and the abort comes back as itself', async () => {
  const controller = new AbortController();
  const seen: (AbortSignal | null | undefined)[] = [];
  vi.stubGlobal('fetch', async (_path: string, init?: RequestInit) => {
    seen.push(init?.signal);
    throw abortError();
  });
  const error = await api('/api/approvals', { signal: controller.signal }).catch((thrown: unknown) => thrown);
  expect(seen).toEqual([controller.signal]);
  expect(isAbortError(error)).toBe(true);
});

test('every read a settled decision re-reads carries the query signal into the request', async () => {
  const controller = new AbortController();
  const seen: (AbortSignal | null | undefined)[] = [];
  const answerFor = (path: string): unknown => {
    if (path === '/api/approvals') return { approvals: [] };
    if (path === '/api/tasks?top=1') return { tasks: [], children: [] };
    if (path === '/api/overview') return { counts: { waiting: 0, moving: 0, ready: 0 }, approvals: [], moving: [], recent: [], state: {} };
    return {};
  };
  vi.stubGlobal('fetch', async (path: string, init?: RequestInit) => {
    seen.push(init?.signal);
    return { ok: true, status: 200, json: async () => answerFor(path) };
  });
  const context = { signal: controller.signal };
  await approvalsQuery.queryFn(context);
  await overviewQuery.queryFn(context);
  await tasksQuery.queryFn(context);
  await taskQuery('t1').queryFn(context);
  expect(seen).toEqual([controller.signal, controller.signal, controller.signal, controller.signal]);
});

test('a body aborted midway is the cancellation, not an unreadable answer', async () => {
  vi.stubGlobal('fetch', async () => ({ ok: true, status: 200, json: async () => { throw abortError(); } }));
  const error = await api('/api/approvals').catch((thrown: unknown) => thrown);
  expect(isAbortError(error)).toBe(true);
});

test('an aborted read does not send the page to the login', async () => {
  const toLogin = vi.spyOn(session, 'toLogin');
  vi.stubGlobal('fetch', async () => { throw abortError(); });
  const error = await api('/api/approvals').catch((thrown: unknown) => thrown);
  expect(isAbortError(error)).toBe(true);
  expect(toLogin).not.toHaveBeenCalled();
});
