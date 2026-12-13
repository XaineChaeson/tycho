// An unbalanced branch can align its parent to the first leaf, or draw a dual-upstream review backwards.
import { expect, test } from 'vitest';
import type { Task } from '@/lib/types';
import { dispatchForest, relatedNodes } from '../timeline/dispatch-forest';

function task(id: string, parent_id?: string, review?: string): Task {
  return { id, project_id: 'project', parent_id, review_of_json: review && JSON.stringify({ task_id: review }) } as Task;
}

test('centres each branch on its first and last immediate children, even when one has several descendants', () => {
  const graph = dispatchForest([
    task('root'), task('branch', 'root'), task('leaf', 'root'),
    task('first', 'branch'), task('middle', 'branch'), task('last', 'branch'),
  ]);
  const row = (id: string) => graph.byId.get(id)!.row;
  expect(row('branch')).toBe((row('first') + row('last')) / 2);
  expect(row('root')).toBe((row('branch') + row('leaf')) / 2);
  expect(new Set(['first', 'middle', 'last', 'leaf'].map(row)).size).toBe(4);
});

test('a review sits to the right of both upstream tasks and focus follows both causal chains', () => {
  const graph = dispatchForest([
    task('source'), task('dispatch'), task('child', 'dispatch'), task('unrelated', 'dispatch'),
    task('review', 'child', 'source'), task('follow-up', 'review'),
  ]);
  for (const edge of graph.edges) {
    expect(graph.byId.get(edge.to)!.depth).toBeGreaterThan(graph.byId.get(edge.from)!.depth);
  }
  expect(relatedNodes(graph.edges, 'review')).toEqual(new Set([
    'owner:project:', 'source', 'dispatch', 'child', 'review', 'follow-up',
  ]));
});
