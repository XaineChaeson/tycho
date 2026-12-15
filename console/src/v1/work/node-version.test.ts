// Reject stale targets, raw diagnostics and unsafe shortcuts from task cards.
import { expect, test } from 'vitest';
import { interpolate } from '@shared/i18n.ts';
import type { Machine, Task } from '@/lib/types';
import type { WorkCopyFn } from './thread-lifecycle';
import { nodeVersion, placementLimit } from './node-version';
import zh from './zh-CN.json';

const copy: WorkCopyFn = (key, params) => interpolate(zh[key], params);
const reported = (detail: string, target = '1.7.2', state = 'waiting') => ({
  id: 'edge-a',
  node: { connected: true, auto_update: true, release: { version: '1.7.1', upgrade: { target, state, detail } } },
} as Machine);

test('recognizes the actual node report and only exposes nonzero counts', () => {
  const m = reported('等待空闲后换到 1.7.2（活 Worker 1，本机待核实 0，分管 2，待重扫 0，命令 1，登录 0；归属待核实 3） · 2032-01-02T00:30:00Z');
  const facts = nodeVersion(m, '1.7.2', copy);
  expect(facts.reason).toBe('上次报告 · 等待空闲 · 执行中 1 · 分管回合 2 · 命令 1 · 归属待核实 3');
  expect(nodeVersion(m, '1.7.3', copy).reason).toBe('等待节点回报');
  expect(nodeVersion(m, '1.7.1', copy)).toMatchObject({ matched: true, reason: '版本已对齐，派发待核实' });
  m.node.connected = false;
  expect(nodeVersion(m, '1.7.1', copy)).toMatchObject({ matched: false, reason: '节点离线，等重连核实' });
});

test('managed upgrade samples identify blockers without exposing commands or promising a switch', () => {
  const m = reported('待本机核实后换到 1.7.2（命令 secret）');
  const up = m.node.release!.upgrade!;
  up.sample = { at: '2032-01-02T00:30:00Z', workers: 1, worker_gate: 'receipt', commands: 2,
    command_kinds: ['secret'], unknown: 0, unowned: 0, sign_ins: 1, leads: 0, rescan: 0 };
  expect(nodeVersion(m, '1.7.2', copy).reason).toBe('上次报告 · 命令收讫待核实 · 执行中 1 · 命令 2 · 登录 1');
  expect(nodeVersion(m, '1.7.3', copy).reason).toBe('等待节点回报');
  up.sample.worker_gate = 'evidence';
  expect(nodeVersion(m, '1.7.2', copy).reason).toContain('独立看管待核实');
  delete up.sample.worker_gate;
  expect(nodeVersion(m, '1.7.2', copy).reason).toBe('上次报告 · 执行中 1 · 命令 2 · 登录 1');
  up.sample.commands = -1;
  expect(nodeVersion(m, '1.7.2', copy).reason).toBe('上次报告 · 等待节点回报');
  up.state = 'failed';
  expect(nodeVersion(m, '1.7.2', copy).reason).toBe('上次报告 · 升级失败');
});

test('legacy and untrusted reports never turn into progress or instructions', () => {
  const m = reported('/private/token=secret', '1.7.2', 'failed');
  m.id = '01ABCDEFGH0123456789ABCDEF';
  expect(nodeVersion(m, '1.7.2', copy)).toMatchObject({ name: null, reason: '上次报告 · 升级失败' });
  expect(nodeVersion(reported('等 2 轮跑完后换到 1.8.0'), '1.7.2', copy).reason).toBe('上次报告 · 等待节点回报');
  m.node.release = null;
  m.node.auto_update = null;
  expect(nodeVersion(m, undefined, copy)).toMatchObject({ matched: false, mode: '自动跟版未知', reason: '缺少版本报告' });
});

test('missing placement evidence or bound work does not offer a shortcut', () => {
  expect(placementLimit({} as Task, copy)).toBe('受原派发范围限制');
  expect(placementLimit({ source: null, machine_id: 'edge-a' } as Task, copy)).toContain('固定机器');
  expect(placementLimit({ source: null, resumable: true } as Task, copy)).toContain('原会话');
  expect(placementLimit({ source: null, login_id: 'example' } as Task, copy)).toContain('指定登录');
  expect(placementLimit({ source: null } as Task, copy)).toBeNull();
});
