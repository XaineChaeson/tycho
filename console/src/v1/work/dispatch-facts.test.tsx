// Prevent filtered ancestors, hidden risks and normal process exits inflating totals.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, renderHook } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, test, vi } from 'vitest';
import { I18nProvider } from '@/lib/i18n';
import type { Run, Task } from '@/lib/types';
import { DispatchGraph } from '../timeline/dispatch-graph';
import { dispatchForest } from '../timeline/dispatch-forest';
import { traceLanes } from '../timeline/trace-lanes';
import { summarizeOwners, taskMachine } from '../task-presentation';
import { deriveRoundLoop } from './thread-lifecycle';
import { deriveRoundTurnModels } from './round-stream';
import { buildTaskFactIndex, shouldLoadEndedTasks, summarizeTaskFacts, useExecutionPipeline } from './execution-tasks';

const row = (id: string, state = 'done', parent_id?: string, lead_id = 'a') =>
  ({ id, project_id: 'demo', title: '合入：' + id, state, parent_id, lead_id, lead_name: lead_id }) as Task;

test('open and member scope never resurrect an ancestor or invent an owner edge', () => {
  const rows = [row('one','abandoned'),row('two','done','one'),row('three','held','two'),
    row('x','done',undefined,'b'),row('y','done','x','b'),row('z','done','y','b'),row('live','running','z','b')];
  const client = new QueryClient();
  const { result, rerender } = renderHook(({ member, view }) => useExecutionPipeline({
    params: new URLSearchParams({ view }), setParams: vi.fn(), hasListing: true, hasBaseError: false,
    baseSources: [rows], filterKeySuffix: member, memberFilter: member,
    ended: { project: 'demo', lead: member, allowEnded: false },
  }), { wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
    initialProps: { member:'a', view:'graph' } });
  expect(result.current.graphTasks.map(t => t.id)).toEqual(['three']);
  expect(dispatchForest(result.current.graphTasks).edges).toEqual([]);
  rerender({ member:'b', view:'graph' });
  expect(result.current.graphTasks.map(t => t.id)).toEqual(['live']);
  for (const view of ['timeline','list']) {
    rerender({ member:'b',view });
    expect(result.current.stable.visibleTasks.map(t => t.id)).toEqual(['live']);
  }
});
test('cold recent graph reads the same history page', () => {
  expect(shouldLoadEndedTasks({scope:'48h',invalidDates:false},true)).toBe(true);
});
test.each(['running','needs_verification'])('ten tasks including %s stay counted through folding', async state => {
  const tasks = [row('p'), ...Array.from({length:8},(_,i)=>row('c'+i,'done','p')),row('g',state,'c0')];
  const user = userEvent.setup();
  const {container} = render(<I18nProvider><DispatchGraph tasks={tasks} agentById={new Map()} scope="agent" complete selectedTaskId={null} onSelectTask={vi.fn()} /></I18nProvider>);
  for (const expanded of [false,true,false]) {
    const toggle = container.querySelector<HTMLButtonElement>('[data-batch-toggle]')!;
    expect(container.querySelector('.graph-owner')).toHaveTextContent('10 项任务');
    expect(toggle).toHaveAttribute('aria-expanded',String(expanded));
    expect(toggle).toHaveTextContent(state === 'running' ? '1 运行中' : '1 待核实');
    expect(toggle).not.toHaveTextContent('合入子任务');
    await user.click(toggle);
  }
});
test('queued pin supersedes old placement and actual slots count once', () => {
  const assignment = {machine_name:'old',login_id:'auto'} as Task['assignment'];
  const {facts,byId}=buildTaskFactIndex([[{...row('q','queued'),machine_id:'next',assignment},
    {...row('a','running'),assignment},{...row('b','running'),assignment}]]);
  expect(byId.get('q')?.machine).toBe('next');
  expect(summarizeTaskFacts([facts,facts]).activeRunsByLogin.get('auto')).toBe(2);
});
test('timer receipts, failed exits and success agree in all three round displays', () => {
  const date = new Date().toISOString();
  const runs = Array.from({length:20},(_,i)=>({id:String(i),state:'ended',created_at:date,started_at:date,ended_at:date,
    exit_kind:i>=13 && i<19?'failed':'completed',receipt:i<13?{status:'waiting',summary:'',later:{at:date}}:{status:i===19?'done':'failed',summary:''}} as Run));
  const stream = deriveRoundTurnModels(undefined,runs,[],undefined);
  expect(stream.some(item=>item.triggerKind==='approval_reply')).toBe(false);
  const loop = deriveRoundLoop(runs,null,undefined).filter(item=>item.kind==='run');
  expect(loop.map(e=>e.status)).toEqual(stream.map(e=>e.status));
  const spans = runs.map(({receipt,...run})=>({...run,login_name:null,receipt_status:receipt?.status}));
  const lane = traceLanes([{...row('q'),run_spans:spans}],Date.now())[0]!;
  expect(lane.spans.map(s=>s.tone)).toEqual([...Array(13).fill('waiting'),...Array(6).fill('failed'),'success']);
});
test('review binding survives either arrival order and cannot link across projects', () => {
  const delivery = row('d');
  const review = row('r','running',undefined,'b');
  const bound = { ...review, review_of_json: JSON.stringify({task_id:'d'}) };
  for (const sources of [[[review],[bound]], [[bound],[review]]]) {
    const tasks = buildTaskFactIndex([[delivery], ...sources]).facts.map(f => f.task);
    expect(dispatchForest(tasks).edges).toContainEqual({ from:'d', to:'r', review:true });
    expect(summarizeOwners(tasks).get('owner:demo:b')?.count).toBe(1);
    expect(summarizeOwners(tasks).get('owner:demo:a')?.count).toBe(1);
  }
  const foreign = { ...bound, parent_id:'d', project_id:'other' };
  expect(dispatchForest([delivery,foreign]).edges.some(edge=>edge.to==='r')).toBe(false);
  const lane = traceLanes([delivery,foreign],Date.now())[1]!;
  expect([lane.parentId,lane.reviewedId]).toEqual([null,null]);
});

test('transfer keeps the recorded parent, only structured landing flags identify a merge', () => {
  const parent = row('p');
  const children = Array.from({length:8},(_,i)=>({...row('c'+i,'done','p','b'),title:'普通标题',is_landing:1}));
  const forest = dispatchForest([parent,...children]);
  expect(forest.byId.get('batch:p')?.batch?.merge).toBe(true);
  const mixed = [...children.slice(1), row('ordinary','done','p')];
  expect(dispatchForest([parent,...mixed]).byId.get('batch:p')?.batch?.merge).toBe(false);
  const moved = row('m','running','p','b');
  const owners = summarizeOwners([parent,moved]);
  expect(owners.get('owner:demo:a')?.running).toBe(0);
  expect(owners.get('owner:demo:b')?.running).toBe(1);
  expect(dispatchForest([parent,moved]).edges).toContainEqual({from:'p',to:'m',review:false});
});

test('unpinning never promotes the previous machine to a new target', () => {
  const task = { ...row('q','queued'), machine_id:'fixed' };
  expect(taskMachine(task)).toBe('fixed');
  const assignment = {machine_name:'old'} as Task['assignment'];
  expect(taskMachine({ ...task, machine_id:null, assignment })).toBe('');
  expect(taskMachine({ ...task, state:'running', assignment })).toBe('old');
});

test('unknown never accrues confirmed runtime', () => {
  const task = {...row('t','needs_verification'),run_spans:[{id:'u',created_at:new Date(0).toISOString(),started_at:new Date(0).toISOString(),
    state:'unknown',ended_at:null,exit_kind:null,login_name:null,host:''}]};
  for (const now of [60000,600000]) expect(traceLanes([task],now)[0]?.elapsedMs).toBeNull();
});
