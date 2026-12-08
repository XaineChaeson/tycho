// Guards task/run navigation and prevents schedule rules from entering execution queries.
import { screen, waitFor, within } from '@testing-library/react';
import { expect, test } from 'vitest';
import type { Trigger } from '@/lib/types';
import { IDLE_STATE, open } from '@/test/harness';
const MIN = 60_000;
function makeTrigger(overrides: Partial<Trigger> = {}): Trigger {
  return {
    id: 'trig-1',
    project_id: 'p1',
    name: '定时巡检',
    instruction: '检查集群状态',
    source: 'schedule',
    schedule: { kind: 'every', every_ms: 60 * MIN, anchor: '2026-12-08T00:00:00Z' },
    schedule_text: '每 60 分钟',
    event: null,
    missed: 'latest',
    expires_at: null,
    push_final: true,
    enabled: true,
    ended: null,
    next_at: '2026-12-08T13:00:00Z',
    next_local: '2026-12-08 21:00',
    next_error: null,
    zone: 'Asia/Shanghai',
    revision: 1,
    created_by: 'test',
    created_at: '2026-12-08T00:00:00Z',
    updated_at: '2026-12-08T00:00:00Z',
    problem: null,
    rejected: null,
    ...overrides,
  };
}
function openSurface(route: string) {
  const recentIso = new Date(Date.now() - 25 * MIN).toISOString();
  const nextIso = new Date(Date.now() + 90 * MIN).toISOString();

  return open(route, (call) => {
    if (call.path === '/api/projects') {
      return {
        projects: [{
          id: 'p1',
          name: '核心智能体',
          sources: [],
          logins: [],
          login_mode: 'all',
          machines: [],
          spawn_machines: false,
          moving: 1,
          waiting: 0,
        }, {id:'p2',name:'值班智能体',sources:[],logins:[],machines:[],moving:0,waiting:0}],
      };
    }
    if (call.path === '/api/tasks?top=1') {
      return {
        tasks: [{
          id: 't-1',
          project_id: 'p1',
          title: '构建自适应时间轴',
          state: 'running',
          created_at: recentIso,
          updated_at: recentIso,
          summary: { dot: 'running', text: '', counts: {}, leaf: true },
          latest_run: {
            id: 'r-1',
            task_id: 't-1',
            task_revision: 1,
            login_id: null,
            host: 'local',
            session_ref: null,
            state: 'running',
            exit_kind: null,
            executor: 'codex',
            receipt: null,
            error: null,
            created_at: recentIso,
            started_at: new Date(Date.now() - 23 * MIN).toISOString(),
            ended_at: null,
          },
        }],
        children: [],
      };
    }
    if (call.path === '/api/projects/p1/triggers' && call.method === 'POST') return {trigger: makeTrigger({id:'trig-copy'})};
    if (call.path === '/api/projects/p2/triggers') return {triggers:[],scheduled_tasks:[],recent:[],zone:'Asia/Shanghai',groups:[],leads:[]};
    if (call.path === '/api/projects/p1/triggers') {
      return {
        triggers: [
          makeTrigger({ id: 'trig-on', name: '每日巡检', enabled: true, next_at: nextIso }),
          makeTrigger({ id: 'trig-off', name: '停用规则', enabled: false, next_at: nextIso }),
        ],
        scheduled_tasks: [],
        recent: [],
        zone: 'Asia/Shanghai',
        min_interval_ms: 60_000,
        groups: [{id:'g1',chat_name:'研发讨论',chat_id:'chat',channel:'wecom',enabled:true,notify_events:true}],
        leads: [],
      };
    }
    if (call.path === '/api/accounts') return { accounts: [], executors: ['codex'], permission_modes: {}, tier_forms: {}, credential_executors: [], account_logins: {} };
    if (call.path === '/api/machines') return { machines: [], invites: [], pools: [] };
    if (call.path === '/api/quota') return { stale_ms: 60_000, logins: [] };
    if (call.path === '/api/settings') return { settings: [], deployment: [], wecom: { secret_set: false }, router: IDLE_STATE.router };
    return undefined;
  });

}
test('both execution phases link to the observed run without loading automation', async () => {
  const { user, reads } = openSurface('#/dispatch?view=timeline');
  const run = await screen.findByRole('button', {name:/实际运行.*构建自适应时间轴/});
  expect(screen.getByRole('button', {name:/排队等待.*构建自适应时间轴/})).toBeVisible();
  expect(reads.some(path => path.endsWith('/triggers'))).toBe(false);
  await user.click(run);
  expect(window.location.hash).toContain('run=r-1');
});
test('legacy automation bookmark edits only that agent, copies a rule and toggles through enabled', async () => {
  const { user, calls } = openSurface('#/projects/p1/triggers');
  const section = within(await screen.findByRole('region', {name:'定时'}));
  await section.findByRole('heading',{name:'每日巡检'});
  await user.click(section.getByRole('button',{name:'停用'}));
  await waitFor(() => expect(calls).toContainEqual({method:'POST',path:'/api/triggers/trig-on/enabled',body:{enabled:false}}));
  await user.click(section.getByRole('button', { name: '复制为草稿' }));
  expect((section.getByRole('textbox', { name: '规则名称' }) as HTMLInputElement).value).toContain('每日巡检');
  await user.selectOptions(section.getByLabelText('触发方式'), 'event');
  await user.selectOptions(section.getByLabelText('选择监听任务'), 't-1');
  await user.click(section.getByRole('checkbox',{ name: /播报到.*群|广播到.*群/ }));
  await user.click(section.getByLabelText('研发讨论'));
  await user.click(section.getByRole('button', { name: '保存规则' }));
  await waitFor(() => expect(calls).toContainEqual(expect.objectContaining({
    method:'POST', path:'/api/projects/p1/triggers', body:expect.objectContaining({
      event: {kind:'work_ready',task_id:'t-1'}, broadcast_groups:true, broadcast_group_ids:['g1'],
    }),
  })));
});
