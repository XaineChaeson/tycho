// One call keeps its public identity across replay, partial pages, missed starts and late frames.
import { expect, test } from 'vitest';
import type { RouterCallTrace } from '@shared/trajectory.ts';
import { projectRouterSteps } from './router-steps';

function call(id: string, result_state: RouterCallTrace['result_state'], result: string | null = null): RouterCallTrace {
  return { id, name: 'list_tasks', message_ids: ['turn'], started_at: '2026-12-10T09:00:00Z',
    request: '{}', result, result_state, finished_at: result_state && '2026-12-10T09:00:00.130Z',
    receipt_confirmed: false, committed: [] };
}
const start = (id: string) => ({ kind: 'tool.start', id, name: 'list_tasks', title: 'List', category: 'other' } as const);

test('a detail replaces only its own live summary, regardless of arrival or overlapping pages', () => {
  const b = call('b', 'returned', 'B');
  const saved = [call('a', 'interrupted'), b, call('b', null), call('c', 'refused')];
  const events = [start('c'), { kind: 'tool.end' as const, id: 'b', isError: false }, start('b'), start('b')];
  const live = projectRouterSteps(events, saved, false);
  const history = projectRouterSteps([], saved, true);
  expect(live.tools).toEqual(history.tools);
  expect(live.tools.map(row => [row.id, row.status, row.output?.text])).toEqual([
    ['a', 'failed', undefined], ['b', 'completed', 'B'], ['c', 'failed', undefined],
  ]);
  expect(live.tools[1]?.durationMs).toBe(130);
  expect(live.site).toMatchObject({ calls: 3, failures: 2 });
});

test('end-only and missed end converge without inventing a result from an older page', () => {
  const live = projectRouterSteps([{ kind: 'tool.end', id: 'b', isError: false, call: start('b') },
    start('a'), start('c')], [call('a', 'returned', 'A'), call('b', null)], false);
  expect(live.tools.map(r => [r.id, r.status, r.output?.text])).toEqual([
    ['a', 'completed', 'A'], ['b', 'completed', undefined], ['c', 'running', undefined],
  ]);
  expect(projectRouterSteps([], [call('a', 'returned')], true).tools[0]?.outputMissing).toBe(true);
  expect(projectRouterSteps([], [call('c', null)], true).tools[0]?.status).toBe('incomplete');
});

test('only an unambiguous single text result is decoded and missing or invalid times stay unknown', () => {
  const text = { type: 'text', text: 'one\ntwo' };
  const plain = JSON.stringify({ content: [text] });
  const other = [JSON.stringify({ content: [text, text] }), plain.slice(0, -1), JSON.stringify({ content: [text], extra: 1 })];
  const { tools } = projectRouterSteps([], [plain, ...other].map((raw, index) =>
    ({ ...call(String(index), 'returned', raw), started_at: 'unknown' })), true);
  expect(tools.map(row => row.output?.text)).toEqual([text.text, ...other]);
  expect(tools.every(row => row.durationMs === undefined)).toBe(true);
});

test('partial records never erase an earlier error, saved text or live input for the same call', () => {
  const complete = call('b', 'returned', 'first');
  const { tools } = projectRouterSteps([{ ...start('a'), input: 'live' }], [
    { ...call('a', 'interrupted'), request: null }, { ...call('a', null), request: null }, complete,
    { ...complete, result: 'stale', finished_at: null }, call('b', null),
  ], true);
  expect(tools.map(r => [r.call.input, r.status, r.output?.text, r.durationMs])).toEqual([
    ['live', 'failed', undefined, 130], ['{}', 'completed', 'first', 130],
  ]);
});

test('a folded turn remembers only the status of confirmed calls, including failures', () => {
  const finished = new Map([['a', true], ['b', false]]);
  const late = [start('b'), start('c'), start('a'), start('a')];
  for (const page of [[], [call('a', null), call('b', null)]]) {
    const { tools } = projectRouterSteps(late, page, false, finished);
    expect(tools.map(row => [row.id, row.status, row.output])).toEqual([
      ['a', 'failed', undefined], ['b', 'completed', undefined], ['c', 'running', undefined],
    ]);
  }
  expect(projectRouterSteps(late, [], false).tools.every(row => row.status === 'running')).toBe(true);
});
