// A blocked path is not proof of disk exhaustion or permission to change a target.
import { expect, test } from 'vitest';
import { interpolate } from '@shared/i18n.ts';
import type { Machine, Task } from '@/lib/types';
import type { WorkCopyFn } from './thread-lifecycle';
import { outputLimit, outputReading } from './node-output';
import zh from './zh-CN.json';

const copy: WorkCopyFn = (key, params) => interpolate(zh[key], params);
const capacity = { limit_bytes:100, used_bytes:30, reserved_bytes:50, external_bytes:0, free_bytes:20, available_runs:0 };
const machine = (fields = {}, node = {}) => ({
  node: { connected:true, bounded_output:1, output:{ capacity:{...capacity, ...fields} }, ...node },
} as Machine);

test('capacity requires a connected capable report, inventory issues take precedence over zero', () => {
  expect(outputReading(machine())).toBe('output.zero');
  expect(outputReading(machine({available_runs:1}))).toBe('output.ready');
  for (const patch of [{connected:false}, {bounded_output:null}, {output:null}]) {
    expect(outputReading(machine({}, patch))).toBe('output.unknown');
  }
  for (const patch of [{issue:'Error /private token=secret'}, {available_runs:-1}, {available_runs:0.5}, {free_bytes:null}]) {
    expect(outputReading(machine(patch))).toBe('output.unknown');
  }
  expect(outputReading(machine({issue:'节点输出容量清点待完成，暂停新预留'}))).toBe('output.pending');
  expect(outputReading(machine({issue:'输出存储无法核实（/private · EACCES）'}))).toBe('output.issue');
});

test('only coherent pins with a transferable source can suggest unpinning', () => {
  const task = {state:'queued', machine_id:'lab', output_target:'fixed', output_restricted:false,
    waiting:{output_waiting:['lab']}, source:{pinned:{kind:'repo'}}, source_state:'current'} as Task;
  const limit = (patch: Partial<Task>) => outputLimit({...task, ...patch}, copy);
  expect(limit({})).toBeNull();
  expect(limit({output_target:'auto', machine_id:null})).toBeNull();
  expect(limit({output_target:'origin'})).toContain('原设备');
  expect(limit({output_target:'folder'})).toContain('固定目录');
  expect(limit({latest_run:{} as Task['latest_run']})).toContain('工作树');
  expect(outputLimit(task, copy, true)).toContain('工作树');
  expect(limit({resumable:true})).toContain('原会话');
  expect(limit({login_id:'lab'})).toContain('指定登录');
  for (const patch of [{machine_id:'other'}, {output_restricted:true}, {output_target:undefined}, {source:undefined}]) {
    expect(limit(patch)).toContain('不能直接改派');
  }
});
