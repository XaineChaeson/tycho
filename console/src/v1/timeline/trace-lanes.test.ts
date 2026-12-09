// Prevent retry gaps from inflating runtime, clipped rounds from changing order and child runs from disappearing under idle parents.
import { expect, test } from 'vitest';
import type { Task, TaskRunSpan } from '@/lib/types';
import { traceLanes } from './trace-lanes';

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
