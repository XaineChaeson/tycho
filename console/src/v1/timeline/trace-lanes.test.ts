// Prevent retry gaps from inflating runtime, clipped rounds from changing order, flattened parent-child swimlanes, and broken causal lineage.
import { expect, test } from 'vitest';
import type { Task, TaskRunSpan } from '@/lib/types';
import { orderTraceLanes, traceLanes, traceLineage } from './trace-lanes';

const at = (minute: number) => new Date(minute * 60_000).toISOString();
function run(id: string, queue: number, start: number, end: number, exit_kind: string): TaskRunSpan {
  return {id, created_at:at(queue), started_at:at(start), ended_at:at(end), state:'ended', exit_kind, host:'test', login_name:null};
}
function task(id: string, parent_id: string | null, runs: TaskRunSpan[], extra: Partial<Task> = {}): Task {
  return {id, title:id, parent_id, run_spans:runs, ...extra} as Task;
}

test('a parent with no rounds spans its entire observed subtree, while each row counts only its own execution', () => {
  const lanes = traceLanes([
    task('child','root',[run('a',3,4,6,'failed'),run('b',12,15,25,'completed')]),
    task('old',null,[run('z',0,1,2,'completed')]),
    task('grandchild','child',[run('c',22,23,32,'completed')]),
    task('root',null,[]),
  ], 33 * 60_000);
  expect(lanes.find(row => row.task.id === 'root')).toMatchObject({bracket:{start:3*60_000,end:32*60_000}, elapsedMs:null, spans:[]});
  const child = lanes.find(row => row.task.id === 'child')!;
  expect(child.sequence).toBe(2);
  expect(child.elapsedMs).toBe(12*60_000);
  expect(child.bracket).toEqual({start:3*60_000,end:32*60_000});
  expect(child.spans.map(s => [s.phase,s.tone])).toEqual([['queue','waiting'],['run','failed'],['queue','waiting'],['retry','success']]);
  expect(lanes.find(row => row.task.id === 'grandchild')?.bracket).toBeNull();
});

test('a review has its own hue and preserves the retry marker; interrupted, exhausted and completed rounds retain their outcome', () => {
  const runs = [run('lost',1,2,3,'lost'),run('quota',4,5,6,'quota'),run('review',7,8,9,'completed')];
  const [normal,review] = traceLanes([task('a',null,runs),task('b',null,runs,{review_of_json:'{"task_id":"a"}'})], 10*60_000);
  expect(normal!.spans.filter(s => s.phase !== 'queue').map(s => s.tone)).toEqual(['failed','waiting','success']);
  expect(review!.spans.at(-1)).toMatchObject({phase:'review',tone:'review',retry:true});
  expect(normal!.bracket).toBeNull();
});

test('orderTraceLanes nests children directly under their parent in chronological waterfall order and traceLineage covers parent + review chains', () => {
  const lanes = traceLanes([
    task('p1', null, [run('r1', 0, 1, 10, 'completed')]),
    task('p2', null, [run('r2', 4, 5, 12, 'completed')]),
    task('c1a', 'p1', [run('r3', 6, 7, 14, 'completed')]),
    task('c1b', 'p1', [run('r4', 2, 3, 8, 'completed')]),
    task('rev', 'p1', [run('r5', 14, 15, 20, 'completed')], { review_of_json: '{"task_id":"c1b"}' }),
  ], 22 * 60_000);

  // Even though p2 started before c1a, c1b/c1a/rev stay nested beneath p1 in chronological order.
  const ordered = orderTraceLanes(lanes);
  expect(ordered.map(l => [l.task.id, l.displayDepth])).toEqual([
    ['p1', 0],
    ['c1b', 1],
    ['c1a', 1],
    ['rev', 1],
    ['p2', 0],
  ]);
  expect(ordered.find(l => l.task.id === 'c1a')?.parentStartMs).toBe(0);

  // When a parent is outside the visible window, its visible child promotes cleanly to depth 0.
  const clipped = orderTraceLanes(lanes.filter(l => l.task.id !== 'p1'));
  expect(clipped.find(l => l.task.id === 'c1b')?.displayDepth).toBe(0);

  // Hovering c1b illuminates parent p1, self c1b, and downstream reviewer rev, while excluding unrelated p2 and sibling c1a.
  expect(traceLineage(ordered)('c1b')).toEqual(new Set(['p1', 'c1b', 'rev']));
});

test('a deep reversed chain with wide siblings, broken review and cross-branch review keeps both causal paths', () => {
  const input = Array.from({ length: 250 }, (_, i) => task(String(i), i ? String(i - 1) : null, []));
  const siblings = Array.from({ length: 150 }, (_, i) => task('s' + i, '0', []));
  const lanes = traceLanes([
    ...siblings, ...input.toReversed(),
    task('review', 's0', [], { review_of_json: '{"task_id":"249"}' }),
    task('bad', null, [], { review_of_json: '{' }),
  ], 0);
  const ordered = orderTraceLanes(lanes);
  expect(ordered).toHaveLength(402);
  expect(ordered.find(lane => lane.task.id === '249')?.displayDepth).toBe(249);
  expect(traceLineage(lanes)('review')).toEqual(new Set(['review', 's0', ...input.map(t => t.id)]));
  expect(traceLineage(lanes)('bad')).toEqual(new Set(['bad']));
  expect(traceLineage(lanes)('absent')).toBeNull();
});

test('a clipped parent cannot connect visible siblings, and cycles terminate', () => {
  const lanes = traceLanes([
    task('p', null, []), task('a', 'p', []), task('b', 'p', []),
    task('x', 'y', []), task('y', 'x', []),
  ], 0);
  expect(traceLineage(lanes.slice(1))('a')).toEqual(new Set(['a']));
  expect(traceLineage(lanes)('x')).toEqual(new Set(['x', 'y']));
});

test('only builds the visible lineage on first interaction and reuses it across targets', () => {
  const lanes = traceLanes([task('a', null, []), task('b', 'a', [])], 0);
  let reads = 0;
  const input = lanes.map(lane => ({ ...lane, get parentId() { reads++; return lane.parentId; } }));
  const related = traceLineage(input);
  expect(related(null)).toBeNull();
  expect(reads).toBe(0);
  expect(related('b')).toEqual(new Set(['a', 'b']));
  const built = reads;
  expect(built).toBeGreaterThan(0);
  expect(related('a')).toEqual(new Set(['a', 'b']));
  expect(reads).toBe(built);
});
