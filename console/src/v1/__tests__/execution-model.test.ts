// Guards against title-derived ancestry, a collapsed burst at the right edge, and fabricated execution spans.
import { expect, test } from 'vitest';
import type { Task } from '@/lib/types';
import { dispatchForest, relatedNodes } from '../timeline/dispatch-forest';
import { activeAxis, runSegments } from '../timeline/active-axis';
import { taskExecutionLabel } from '../task-presentation';

const task = (id: string, extra: Partial<Task> = {}) => ({ id, title: '重复标题', state: 'done', project_id: 'p', ...extra } as Task);

test('a review follows its frozen source even without a parent; a sibling stays outside the selected chain', () => {
  const graph = dispatchForest([task('top'),task('child',{parent_id:'top'}),task('review',{review_of_json:'{"task_id":"child"}'}),task('peer',{parent_id:'top'})]);
  expect(graph.edges.find(edge => edge.to === 'review')).toMatchObject({ from:'child', review:true });
  expect(graph.nodes.find(node => node.id === 'review')!.depth).toBeGreaterThan(graph.nodes.find(node => node.id === 'child')!.depth);
  expect(relatedNodes(graph.edges, 'child')).toEqual(new Set(['owner:p:', 'top','child','review']));
});

test('a filtered child or paged review with no visible source remains an independent visible fragment', () => {
  const graph = dispatchForest([task('child',{parent_id:'another-page'}), task('review',{review_of_json:'{"task_id":"filtered-out"}'})]);
  expect(graph.nodes.map(node => node.id)).toEqual(['child','review']);
  expect(graph.edges).toHaveLength(0);
});

test('collapses a long idle gap while keeping recent execution durations proportional', () => {
  const hour = 3600_000, end = 7*24*hour;
  const axis = activeAxis([{start:0,end:hour/3},{start:end-hour,end}],0,end);
  expect(axis.breaks).toHaveLength(1);
  expect(axis.project(end) - axis.project(end-hour)).toBeGreaterThan(.5);
  expect(axis.at(axis.project(end-hour/4))).toBeCloseTo(end-hour/4);
});

test('no execution is drawn for a draft; machine login and its host appear once', () => {
  expect(runSegments(task('draft'),Date.now())).toEqual([]);
  expect(taskExecutionLabel(task('t',{assignment:{login_name:'office/codex',machine_name:'office',executor:'codex',tier:'standard',is_live:true,placed_by:null}}))).toBe('codex · office');
});
