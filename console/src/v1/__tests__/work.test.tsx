// Guards Agent Worklines (`#/v1/agents/:id/work`) Batch 2 contracts:
// - Compact single-row toolbar: List / Timeline two-view switch,
//   member filter (`全部 / 主智能体 / 分管`) shown only when `hasSubLeads`, Pinned Threads group,
//   Snooze mute, and Trigger.dev non-jumping live refresh.
// - On-demand right `V1WorkInspector` supporting Live Stream / Dispatch Diagnostics / Orca Diff
//   tabs and gating state writes behind native `<dialog>` confirmation with Cancel focused first.
import { act, fireEvent, renderHook, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, test } from 'vitest';
import { IDLE_STATE, holdClock, pass, open, refusal, shellStream } from '@/test/harness';
// Finish cold route transforms before the first DOM query starts its timeout.
import '../work/index.tsx';
import type { Task } from '@/lib/types';
import { useListClock } from '../work/task-hierarchy';
import { useSnoozedTasks } from '../work/snooze';

const NOW_ISO = new Date(Date.now() - 15 * 60_000).toISOString();

function makeWorkTask(id: string, title: string, state: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    project_id: 'p1',
    title,
    state,
    tier: 'standard',
    revision: 1,
    created_at: NOW_ISO,
    updated_at: NOW_ISO,
    summary: { dot: state, text: '', counts: {}, leaf: true },
    assignment: {
      tier: 'standard',
      login_name: '主力 Codex',
      executor: 'codex',
      machine_name: 'kr-gpu-01',
      placed_by: 'order',
      is_live: state === 'running',
    },
    ...extra,
  };
}

afterEach(() => {
  document.documentElement.removeAttribute('data-ui');
  localStorage.clear();
});

test('Agent Worklines switches across List / Timeline, groups pinned threads, and opens 3-tab inspector with Orca Diff', async () => {
  const pinnedTask = makeWorkTask('w-pinned', '长期性能守护线程', 'done', { thread_pinned: true, lead_id: null });
  const runningTask = makeWorkTask('w-run', '重构前端线程页面', 'running', { lead_id: 'lead-fe', lead_name: '前端分管' });
  let tasks = [pinnedTask, runningTask];

  const { user, calls } = open('#/v1/agents/p1/work?view=list', (call) => {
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
          active_leads: 1,
          leads: [{ id: 'lead-fe', name: '前端分管', state: 'active', placement_mode: 'host', active_tasks: 1 }],
        }],
      };
    }
    if (call.path === '/api/projects/p1/leads') {
      return {
        leads: [{
          id: 'lead-fe',
          project_id: 'p1',
          name: '前端分管',
          charter: '负责控制台',
          state: 'active',
          pinned: false,
          dormant_after_days: null,
          effective_dormant_days: 7,
          placement_mode: 'host',
          placement_machines: [],
          offline_policy: 'queue',
          local_access: 'readonly',
          default_source_id: null,
          default_machine_id: null,
          router_account: null,
          router_tier: null,
          grants_override: null,
          wiki_prefixes: [],
          sort_order: 0,
          created_at: NOW_ISO,
          updated_at: NOW_ISO,
          last_active_at: NOW_ISO,
          dormant_at: null,
          retired_at: null,
          retire_reason: null,
          active_tasks: 1,
          open_decisions: 0,
          pending_messages: 0,
          host_machine_uid: null,
        }],
      };
    }
    if (call.path === '/api/tasks?top=1') return { tasks, children: [] };
    if (call.path === '/api/tasks/w-run') {
      return {
        task: { ...runningTask, goal: '重构线程' },
        work: runningTask,
        children: [],
        runs: [{
          id: 'run-w1',
          task_id: 'w-run',
          task_revision: 1,
          login_id: null,
          login_name: '主力 Codex',
          host: 'kr-gpu-01',
          session_ref: null,
          state: 'running',
          exit_kind: null,
          executor: 'codex',
          receipt: null,
          error: null,
          created_at: NOW_ISO,
          started_at: NOW_ISO,
          ended_at: null,
        }],
        inputs: [],
        approvals: [],
        releases: { version: '0.2', last: null, intent: null, attempting: false, fetch: null, packages: [] },
      };
    }
    if (call.path === '/api/runs/run-w1/events') return { events: [] };
    if (call.path.startsWith('/api/tasks/w-run/diff')) {
      return {
        source: 'git',
        commit: 'abc123456789',
        base: '00000000',
        branch: 'feat/work-ui',
        truncated: false,
        files: [{
          path: 'console/src/v1/work/index.tsx',
          status: 'modified',
          additions: 1,
          deletions: 0,
          patch: '@@ -1,1 +1,2 @@\n export {};\n+export const ok = true;',
        }],
      };
    }
    if (call.path === '/api/tasks/w-run/interrupt' && call.method === 'POST') return { ok: true };
    if (call.path === '/api/projects/p1/triggers') {
      return { triggers: [], scheduled_tasks: [], recent: [], zone: 'Asia/Shanghai', min_interval_ms: 60_000, groups: [], leads: [] };
    }
    if (call.path === '/api/accounts') return { accounts: [], executors: ['codex'], permission_modes: {}, tier_forms: {}, credential_executors: [], account_logins: {} };
    if (call.path === '/api/machines') return { machines: [], invites: [], pools: [] };
    if (call.path === '/api/settings') return { settings: [], deployment: [], wecom: { secret_set: false }, router: IDLE_STATE.router };
    return undefined;
  });

  // Default open-only scope shows active work and hides done pinned threads until switching to Recent 48h.
  expect(await screen.findByText('重构前端线程页面')).toBeInTheDocument();
  expect(screen.queryByText('长期性能守护线程')).toBeNull();
  const scopeGroup = screen.getByRole('group', { name: '线程范围' });
  expect(within(scopeGroup).getByRole('button', { name: '未关闭' })).toHaveAttribute('aria-pressed', 'true');
  await user.click(within(scopeGroup).getByRole('button', { name: '最近 48h' }));
  expect(await screen.findByText('置顶常驻')).toBeInTheDocument();
  expect(screen.getByText('长期性能守护线程')).toBeInTheDocument();
  expect(screen.getByText('重构前端线程页面')).toBeInTheDocument();

  await user.click(screen.getByRole('button', {name:'筛选'}));
  const memberGroup = document.querySelector('[data-slot="v1-work-member-filter"]') as HTMLElement;
  expect(memberGroup).not.toBeNull();
  expect(within(memberGroup).getByRole('button', { name: '全部' })).toBeInTheDocument();
  expect(within(memberGroup).getByRole('button', { name: '主智能体' })).toBeInTheDocument();
  expect(await within(memberGroup).findByRole('button', { name: '前端分管' })).toBeInTheDocument();

  await user.keyboard('{Escape}');
  // Trigger.dev non-jumping live refresh buffers brand-new workline behind pill.
  tasks = [
    makeWorkTask('w-new', '刚触发的新线程', 'queued'),
    ...tasks,
  ];
  await act(async () => {
    shellStream().emit('changed', {});
  });
  expect(await screen.findByRole('button', { name: '新增 1 条任务 · 并入列表' })).toBeInTheDocument();
  expect(screen.queryByText('刚触发的新线程')).toBeNull();

  // Open on-demand 3-tab inspector on running task, inspect Orca Diff tab, and verify native `<dialog>` write gate.
  await user.click(screen.getByRole('button', { name: /重构前端线程页面/ }));
  const inspector = await screen.findByRole('complementary', { name: '任务检视页签' });
  await user.click(within(inspector).getByRole('tab', { name: '变更 Diff' }));
  expect(await within(inspector).findByText('console/src/v1/work/index.tsx')).toBeInTheDocument();

  // Interrupt button opens native `<dialog>` with Cancel autofocused.
  await user.click(within(inspector).getByRole('button', { name: '中断' }));
  const dialog = document.querySelector('dialog.v1-dialog[open]') as HTMLDialogElement | null;
  expect(dialog).not.toBeNull();
  expect(document.activeElement).toBe(within(dialog!).getByRole('button', { name: '取消' }));
  await user.click(within(dialog!).getByRole('button', { name: '确认中断' }));
  await waitFor(() => expect(calls).toContainEqual({ path: '/api/tasks/w-run/interrupt', method: 'POST', body: {} }));

  expect(screen.queryByRole('tab', { name: '委派树' })).toBeNull();
  await user.click(screen.getByRole('tab', { name: '列表' }));
  await user.keyboard('{ArrowLeft}');
  expect(screen.getByRole('tab', { name: '泳道时间线' })).toHaveFocus();
  expect(document.querySelector('[data-slot="v1-timeline-panel"]')).not.toBeNull();
});

test('default open-only shows zero-active empty state until switching to recent completed and keeps reports bound to the selected round', async () => {
  const task = makeWorkTask('archive', '巡检记录 53', 'done', { resumable: true });
  const tasks = Array.from({ length: 53 }, (_, i) => i === 52 ? task : { ...task, id: 'old-' + i, title: '巡检记录 ' + i });
  const { user, reads } = open('#/agents/p1/work?view=list', ({ path }) => {
    if (path === '/api/projects' || path === '/api/projects?view=sidebar') return { projects: [{ id: 'p1', name: '审校', sources: [], logins: [], machines: [] }] };
    if (path === '/api/tasks?top=1') return { tasks, children: [] };
    if (path === '/api/tasks/archive') return { task, runs: ['old', 'new'].map(id => ({
      id, state: 'ended', receipt: { status: 'done', summary: '结论 ' + id },
      report_files: [{ ref: 'report.md', name: 'report.md' }],
    })) };
    if (path.includes('/report?ref=')) return { text: path.includes('/old/') ? '上轮报告' : '本轮报告' };
    return undefined;
  });
  expect(await screen.findByText('当前无未关闭线程')).toBeVisible();
  expect(screen.getByText('最近 48 小时已完成 53 项线程')).toBeVisible();
  expect(screen.queryByText('巡检记录 53')).toBeNull();
  await user.click(screen.getByRole('button', { name: '查看最近已完成' }));
  await user.click(screen.getByRole('button',{name:'筛选'}));
  await user.type(screen.getByRole('searchbox', { name: '搜索智能体线程' }), '记录 53');
  await user.keyboard('{Escape}');
  const row = await screen.findByRole('button', { name: /巡检记录 53/ });
  await user.click(row);
  expect(await screen.findByText('结论 new')).toBeVisible();
  expect(reads).not.toContain('/api/runs/new/events');
  await user.click(screen.getByRole('button', { name: '查看报告 report.md' }));
  expect(await screen.findByText('本轮报告')).toBeVisible();
  await user.click(screen.getByRole('button', { name: /查看第 1 轮/ }));
  expect(await screen.findByText('结论 old')).toBeVisible();
  expect(screen.queryByText('本轮报告')).toBeNull();
  await user.click(screen.getByRole('button', { name: '查看报告 report.md' }));
  expect(await screen.findByText('上轮报告')).toBeVisible();
  const report = screen.getByText('上轮报告');
  window.getSelection()!.selectAllChildren(report);
  fireEvent.pointerUp(report);
  await user.click(screen.getByRole('button',{name:'引用选中输出'}));
  expect(screen.getByRole('textbox', {name:/补充指令/})).toHaveValue('上轮报告');
  expect(reads).toContain('/api/runs/old/report?ref=report.md');
  await user.click(screen.getByRole('button', { name: '关闭检视器' }));
  expect(row).toHaveFocus();
  await user.click(row);
  expect(await screen.findByRole('textbox',{name:/补充指令/})).toHaveValue('上轮报告');
});

test('a task link from another lead cannot expose its interrupt control', async () => {
  const activeTask = makeWorkTask('another-task', '同智能体下的其他工作', 'running', { lead_id: 'another' });
  open('#/agents/p1/work?lead=selected&task=another-task', ({ path }) => {
    if (path === '/api/projects' || path === '/api/projects?view=sidebar') return { projects: [{ id: 'p1', name: '审校', sources: [], logins: [], machines: [] }] };
    if (path === '/api/tasks?top=1') return { tasks: [activeTask], children: [] };
    if (path === '/api/tasks/another-task') return { task: activeTask, runs: [] };
    return undefined;
  });
  expect(await screen.findByText('这项任务不属于当前智能体或分管。')).toBeVisible();
  expect(screen.queryByRole('button', { name: '中断' })).toBeNull();
});

test('opens and pages ended work that has aged out of the current work feed', async () => {
  const first = makeWorkTask('old-1', '历史甲', 'done');
  const second = makeWorkTask('old-2', '历史乙', 'done');
  const { user, reads } = open('#/agents/p1/work?view=list', ({ path }) => {
    if (path === '/api/projects') return { projects: [{ id: 'p1', name: '试跑', sources: [], leads: [] }] };
    if (path === '/api/tasks?top=1') return { tasks: [], children: [] };
    if (path === '/api/tasks/ended?limit=50&project=p1') return { total: 2, works: [first], children: [], next: 'cursor' };
    if (path === '/api/tasks/ended?limit=50&project=p1&after=cursor') return { total: 2, works: [second], children: [], next: null };
    return undefined;
  });
  const scopeGroup = await screen.findByRole('group', { name: '线程范围' });
  await user.click(within(scopeGroup).getByRole('button', { name: '全部' }));
  await waitFor(() => expect(reads.filter(path => path.includes('ended'))).toContain('/api/tasks/ended?limit=50&project=p1'));
  expect(await screen.findByText('历史甲')).toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: '加载更多' }));
  expect(await screen.findByText('历史乙')).toBeInTheDocument();
});

// Keep pending input mutations, revision-bound dispatch, and multi-line drafts attached to their task.
test('inspector edits pending input and dispatch with a revision and preserves a multiline continuation', async () => {
  const task = makeWorkTask('w-draft', '核对发布条件', 'queued', { goal: '核对', revision: 3 });
  const { user, calls } = open('#/agents/p1/work?task=w-draft', call => {
    if (call.path === '/api/projects') return { projects: [{ id: 'p1', name: '产品研究', sources: [] }] };
    if (call.path === '/api/tasks?top=1') return { tasks: [task], children: [] };
    if (call.path === '/api/tasks/w-draft') return { task, work: task, runs: [], children: [], inputs: [
      { id: 'input-1', text: '请检查历史轮次', state: 'queued', run_id: null },
    ], approvals: [] };
    if (call.method !== 'GET') return { ok:true };
    return undefined;
  });
  const input = await screen.findByRole('textbox', { name: /补充指令/ });
  expect(input.tagName).toBe('TEXTAREA');
  await user.type(input, '第一段{Enter}第二段');
  expect(input).toHaveValue('第一段\n第二段');
  await user.click(screen.getByText('派发设置'));
  await user.selectOptions(screen.getByLabelText(/算力档位/), 'light');
  await user.click(screen.getByRole('button', { name: '保存' }));
  await waitFor(() => expect(calls).toContainEqual(expect.objectContaining({ method: 'PUT', path: '/api/tasks/w-draft/dispatch', body: { expected_revision: 3, tier: 'light' } })));
  await user.click(screen.getByText('派发设置'));
  expect(screen.getByText('请检查历史轮次')).toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: '编辑' }));
  const editor = screen.getByLabelText(/编辑排队指令/);
  await user.clear(editor);
  await user.type(editor, '请查第二轮');
  await user.click(within(editor.parentElement!).getByRole('button', { name: '保存' }));
  await waitFor(() => expect(calls).toContainEqual(expect.objectContaining({ method: 'PATCH', path: '/api/tasks/w-draft/inputs/input-1', body: { text: '请查第二轮' } })));
  await user.click(await screen.findByRole('button', { name: '撤回' }));
  await waitFor(() => expect(calls).toContainEqual(expect.objectContaining({ method: 'DELETE', path: '/api/tasks/w-draft/inputs/input-1' })));
});

// A historical delivery remains bound to the selected round, even if a later round can land.
test('historical deliveries download and retry by round, while PR and install confirm exact artifacts', async () => {
  const task = makeWorkTask('delivered', '历史交付', 'done');
  const pr = 'https://example.org/team/app/pull/12';
  const run = (id: string, latest: boolean) => ({ id, state:'ended', task_id:task.id, task_revision:1, receipt: {
    summary: '完成', artifacts: latest ? [{kind:'pr',ref:pr}] : [{kind:'file',ref:'old.txt'}],
  }});
  const { user, calls } = open('#/agents/p1/work?task=delivered&run=old', call => {
    if (call.path === '/api/projects') return { projects: [{ id:'p1', name:'产品', sources:[] }] };
    if (call.path === '/api/tasks/delivered') return { task, runs:[run('old',false),run('new',true)], inputs:[],
      releases:{ earlier_fetches:[{run_id:'old', registered:{ files:['old.txt'] }, failed:{problem:'节点断开'}}],
        packages:[{run_id:'new',file:'release.tgz',version:'1.2.3',bytes:42,sha256:'aa'}] },
      landable:{landable:true,pr,commit:'deadbeef'}, approvals:[] };
    if (call.method !== 'GET') return { ok:true };
    return undefined;
  });
  expect(await screen.findByRole('link',{name:'old.txt'})).toHaveAttribute('href','/api/runs/old/artifact?name=old.txt');
  expect(screen.queryByRole('button',{name:'合入 PR'})).toBeNull();
  await user.click(screen.getByRole('button',{name:'重新取产物'}));
  await waitFor(()=>expect(calls).toContainEqual(expect.objectContaining({path:'/api/tasks/delivered/artifacts',body:{run_id:'old'}})));
  await user.click(screen.getByRole('button', { name: /查看第 2 轮/ }));
  await user.click(await screen.findByRole('button',{name:'合入 PR'}));
  let confirm = await screen.findByRole('dialog');
  expect(confirm).toHaveTextContent(pr);
  expect(confirm).toHaveTextContent('deadbeef');
  await user.click(within(confirm).getByRole('button',{name:'合入 PR'}));
  await waitFor(()=>expect(calls).toContainEqual(expect.objectContaining({path:'/api/tasks/delivered/integrate',body:{expected:{pr,commit:'deadbeef'}}})));
  await user.click(screen.getByRole('button',{name:'上线安装'}));
  confirm = await screen.findByRole('dialog');
  expect(confirm).toHaveTextContent('release.tgz');
  await user.click(within(confirm).getByRole('button',{name:'上线安装'}));
  await waitFor(()=>expect(calls).toContainEqual(expect.objectContaining({path:'/api/releases/new/launch?confirm=1',body:{name:'release.tgz',bytes:42,sha256:'aa'}})));
});

// The server records permanent thread archival and owns the history search and its round bindings.
test('a completed thread can be archived and historical evidence opens its exact round', async () => {
  const task = makeWorkTask('archivable', '月度报告', 'done', { thread_pinned:true });
  const { user, calls, reads } = open('#/agents/p1/work?view=list&window=48h', call => {
    if (call.path === '/api/projects') return {projects:[{id:'p1', name:'研究',sources:[]}]};
    if (call.path === '/api/tasks?top=1') return {tasks:[task], children:[]};
    if (call.path.includes('/history-evidence?')) return {items:[{task_id:'archivable',task_revision:1,run_id:'feb',title:'二月结论',exit_kind:'completed',commits:[],ended_at:NOW_ISO}],next_cursor:null};
    if (call.method === 'POST') return {ok:true};
    return undefined;
  });
  const row = (await screen.findByRole('button',{ name: /月度报告/ })).closest('[data-slot="v1-work-row"]') as HTMLElement;
  await user.click(within(row).getByRole('button', {name:'更多'}));
  await user.click(await screen.findByRole('menuitem', {name:'归档线程'}));
  const dialog = await screen.findByRole('dialog');
  expect(dialog).toHaveTextContent('月度报告');
  await user.click(within(dialog).getByRole('button',{name:'归档线程'}));
  await waitFor(()=>expect(calls).toContainEqual({method:'POST',path:'/api/tasks/archivable/thread',body:{archived:true}}));
  await user.click(screen.getByRole('button',{name:'筛选'}));
  await user.click(screen.getByText('按关键词、提交号或知识版本查历史证据'));
  const form = screen.getByRole('search', {name:'搜索历史证据'});
  await user.type(within(form).getByRole('searchbox'),'release');
  await user.click(within(form).getByRole('button',{name:'搜索'}));
  expect(await screen.findByRole('link',{name:/查看轮次/})).toHaveAttribute('href', '#/task/archivable?run=feb');
  expect(reads).toContain('/api/projects/p1/history-evidence?query=release');
});

test('a refused run history never becomes the no-events state', async () => {
  const task = makeWorkTask('t-log','故障审阅','done');
  const { user } = open('#/agents/p1/work?task=t-log', call => {
    if (call.path === '/api/projects') return {projects:[{id:'p1',name:'研究',sources:[]}]};
    if (call.path === '/api/tasks/t-log') return {task, inputs:[], runs:[{id:'r-log',state:'ended',task_id:task.id}]};
    if (call.path === '/api/runs/r-log/events') throw refusal('现场暂时不可读取');
    if (call.path === '/api/runs/r-log/snapshot') return {snapshot:{}};
    return undefined;
  });
  await user.click(await screen.findByRole('button',{name:/实时执行流/}));
  expect(await screen.findByText(/执行日志读取失败/)).toBeVisible();
  expect(screen.queryByText('暂无流式工具调用记录。')).toBeNull();
});

test('current brief and explicitly opened frozen input stay separate across revisions', async () => {
  const file = '01M98V18XR91F17M8NTRYQVMK0';
  const task = makeWorkTask('brief', '窗口核查', 'running', { goal:'**本次目标**\n\n附带 tycho-file://' + file, revision:3,
    scope:'只查前端\n\n[项目参考文件]\n- 说明.md (tycho-file://' + file + ')', acceptance:'- 对照验收', source_label:'工程仓库' });
  const { user, reads } = open('#/agents/p1/work?task=brief', ({path}) => {
    if (path === '/api/projects') return { projects: [{ id:'p1',name:'值班',sources:[] }] };
    if (path === '/api/tasks?top=1') return { tasks:[task],children:[] };
    if (path === '/api/tasks/brief') return { task, runs: ['old','current'].map((id,i) => ({
      id,state:i ? 'running':'ended', task_revision:i+1,receipt:null,
    })) };
    if (path.endsWith('/events')) return { events:[] };
    if (path.endsWith('/snapshot')) return { snapshot:{brief:path.includes('/old/') ? '之前的目标' : '本轮实际目标',history:[{summary:'当时的交接'}]} };
  });
  const toggle = await screen.findByRole('button', {name:'派发 Brief 与本轮输入'});
  await waitFor(() => expect(reads).toContain('/api/runs/current/events'));
  expect(toggle).toHaveAttribute('aria-expanded','false');
  expect(screen.queryByText('本次目标')).toBeNull();
  expect(reads.filter(path => path.endsWith('/snapshot'))).toEqual([]);
  await user.click(toggle);
  expect(screen.getByText('本次目标').tagName).toBe('STRONG');
  expect(screen.getByText('只查前端')).toBeVisible();
  expect(screen.getByText('对照验收')).toBeVisible();
  expect(screen.getByText('工程仓库')).toBeVisible();
  expect(screen.getByRole('link',{name:'说明.md'})).toHaveAttribute('href',expect.stringContaining(file));
  expect(document.body.textContent).not.toContain(file);
  expect(reads.filter(path => path.endsWith('/snapshot'))).toEqual([]);
  await user.click(screen.getByRole('button',{name:/发给执行器的本轮冻结输入/}));
  expect(await screen.findByText('本轮实际目标')).toBeVisible();
  expect(screen.getByText(/当时的交接/)).toBeVisible();
  await user.click(screen.getByRole('button', { name: /查看第 1 轮/ }));
  expect(await screen.findByText('之前的目标')).toBeVisible();
  expect(screen.queryByText('本轮实际目标')).toBeNull();
  expect(screen.getByText('本次目标')).toBeVisible();
});

test('workline search stays editable in every view and clears on switching agent', async () => {
  const { user } = open('#/agents/p1/work?view=list', ({path}) => {
    if(path === '/api/projects') return {projects:['p1','p2'].map(id => ({id,name:id,sources:[]}))};
    if(path === '/api/tasks?top=1') return {tasks:[makeWorkTask('w1','探针','running')],children:[]};
  });
  const search = () => screen.getByRole('searchbox',{name:'搜索智能体线程'});
  await screen.findByText('探针');
  const openFilter = () => user.click(screen.getByRole('button',{name:'筛选'}));
  await openFilter();
  await user.type(search(),'探针');
  for (const view of ['列表','泳道时间线']) {
    await user.keyboard('{Escape}');
    await user.click(screen.getByRole('tab',{name:view}));
    await openFilter();
    expect(search()).toHaveValue('探针');
  }
  await user.clear(search());
  await user.type(search(),'新的搜索');
  await act(async () => { window.location.hash='#/agents/p2/work'; });
  if (!screen.queryByRole('searchbox',{name:'搜索智能体线程'})) await openFilter();
  await waitFor(() => expect(search()).toHaveValue(''));
});

test('held work explains that sending a note resumes it', async () => {
  const task=makeWorkTask('held','等待后续说明','held');
  const {user,calls}=open('#/agents/p1/work?task=held',({path})=>{
    if(path === '/api/projects') return {projects:[{id:'p1',name:'研究',sources:[]}]};
    if(path === '/api/tasks?top=1') return {tasks:[task],children:[]};
    if(path === '/api/tasks/held') return {task,runs:[]};
  });
  await user.type(await screen.findByRole('textbox',{name:/补充指令/}),'先查部署记录');
  await user.click(screen.getByRole('button',{name:'附说明并续跑'}));
  await waitFor(() => expect(calls).toContainEqual({method:'POST',path:'/api/tasks/held/continue',body:{note:'先查部署记录'}}));
});

test('a task that has ended labels a stale open decision as closed in its detail pane', async () => {
  const task = makeWorkTask('finished', '交接完成', 'done');
  const { user } = open('#/agents/p1/work?task=finished', ({ path }) => {
    if (path === '/api/projects') return { projects: [{ id: 'p1', name: '试跑', sources: [] }] };
    if (path === '/api/tasks?top=1') return { tasks: [task], children: [] };
    if (path === '/api/tasks/finished') return { task, runs: [], children: [], inputs: [], approvals: [{
      id: 'stale', state: 'open', questions: [{ question: '需要改期吗？' }],
    }] };
  });
  await user.click(await screen.findByText(/任务决策.*1/));
  expect(screen.getByRole('link', { name: '问题已关闭' })).toHaveAttribute('href', '#/inbox?item=decision:stale');
  expect(screen.getByText('需要改期吗？')).toBeVisible();
});

// Wave 2F: structured Q&A JSON inputs render as clean Markdown under Brief (never under Dispatch Settings),
// while the dual-band Thread Cockpit exposes explicit lifecycle stages, anchored exception branches,
// round rework loops, live pulse, and deliverable anchors without repeating status/executor.
test('Wave 2F renders structured approval Q&A input under Brief, isolates Dispatch Settings, and shows explicit lifecycle cockpit', async () => {
  const qaPayload = JSON.stringify([
    {
      question: '4B 是否按「两段切」立项（scan 自包含速推 AST + 回调平直迁 SourceExpr）？',
      context: '战役 4B 的范围与顺序',
      answer: '立项两段切（推荐） —— 基于 `dc0562c2` 一次性完成：\n\n1. **明确拍板全部 7 个阻塞边界**\n2. 全量回归通过后推送分支',
    },
  ]);
  const task = makeWorkTask('w-wave2f', '战役 4A：拆 ql.scan 与 _plugin_ops 锁扣', 'running', {
    thread_pinned: true,
    independent_review: true,
    assignment: {
      tier: 'standard',
      login_name: '研究集群算力池 (gemini)',
      executor: 'gemini',
      machine_name: 'srv47-210',
      placed_by: 'order',
      is_live: true,
    },
  });
  const r1 = {
    id: 'run-r1',
    task_id: 'w-wave2f',
    task_revision: 1,
    login_id: 'l-1',
    login_name: '研究集群算力池 (gemini)',
    host: 'srv47-210',
    session_ref: null,
    state: 'ended',
    exit_kind: 'completed',
    executor: 'gemini',
    receipt: { status: 'done', summary: '第一轮初稿' },
    error: null,
    created_at: NOW_ISO,
    started_at: NOW_ISO,
    ended_at: NOW_ISO,
  };
  const r2 = {
    id: 'run-r2',
    task_id: 'w-wave2f',
    task_revision: 1,
    login_id: 'l-1',
    login_name: '研究集群算力池 (gemini)',
    host: 'srv47-210',
    session_ref: null,
    state: 'running',
    exit_kind: null,
    executor: 'gemini',
    receipt: null,
    error: null,
    created_at: NOW_ISO,
    started_at: NOW_ISO,
    ended_at: null,
  };

  open('#/agents/p1/work?task=w-wave2f', ({ path }) => {
    if (path === '/api/projects') return { projects: [{ id: 'p1', name: 'TY-cluster', sources: [] }] };
    if (path === '/api/tasks?top=1') return { tasks: [task], children: [] };
    if (path === '/api/tasks/w-wave2f') {
      return {
        task: { ...task, goal: '拆除旧版 expr 依赖' },
        work: task,
        children: [],
        runs: [r1, r2],
        inputs: [{ id: 'in-qa', run_id: 'run-r2', text: qaPayload, state: 'consumed', created_at: NOW_ISO }],
        approvals: [],
        review: {
          of: null,
          verdict: null,
          needs_review: true,
          blocked: null,
          escalations: [],
          reviews: [{
            id: 'rev-1',
            title: '独立复核 R1',
            state: 'done',
            reason: null,
            verdict: { result: 'reject', summary: '需补回归断言', run_id: 'run-r1', at: NOW_ISO, current: false },
          }],
        },
        releases: { version: '1.3', last: null, intent: null, attempting: false, fetch: null, packages: [] },
      };
    }
    if (path === '/api/runs/run-r2/events') {
      return {
        events: [{ kind: 'tool.start', id: 'tc-1', category: 'run', name: 'bash', title: 'cargo test --workspace --locked' }],
      };
    }
    if (path === '/api/runs/run-r1/events') return { events: [] };
    return undefined;
  });

  const inspector = await screen.findByRole('complementary', { name: '任务检视页签' });
  expect(await within(inspector).findByText('Worker 执行中')).toBeVisible();
  const cockpit = inspector.querySelector('[data-slot="v1-thread-cockpit"]') as HTMLElement;
  expect(cockpit).not.toBeNull();
  // Explicit lifecycle stages include optional `独立复核` and omit unused `合入 / 上线`.
  const track = cockpit.querySelector('[data-slot="v1-cockpit-track"]') as HTMLElement;
  expect(track).toHaveTextContent('排队');
  expect(track).toHaveTextContent('执行中');
  expect(track).toHaveTextContent('独立复核');
  expect(track).toHaveTextContent('待验收');
  expect(track).toHaveTextContent('已完成');
  expect(track).not.toHaveTextContent('合入 / 上线');

  // Ball ownership, pinned micro-badge, live pulse, and multi-round rework loop (`R1 -> 复核 -> R2`).
  expect(cockpit.querySelector('[data-slot="v1-cockpit-pinned"]')).toHaveTextContent('常驻');
  expect(cockpit.querySelector('[data-slot="v1-run-identity"]')).toHaveTextContent('Worker 执行中');
  expect(cockpit.querySelector('[data-slot="v1-run-identity"]')).toHaveTextContent('gemini');
  expect(cockpit.querySelector('[data-slot="v1-run-identity"]')).toHaveTextContent('srv47-210');
  expect(await within(cockpit).findByText('cargo test --workspace --locked')).toBeVisible();
  const rounds = cockpit.querySelector('[data-slot="v1-cockpit-rounds"]') as HTMLElement;
  expect(rounds).toHaveTextContent('R1');
  expect(rounds).toHaveTextContent('复核');
  expect(rounds).toHaveTextContent('R2');

  // Structured Q&A input renders inside `task-brief` (NOT `task-dispatch-settings`) with zero raw JSON or literal `\n`.
  const briefSection = inspector.querySelector('[data-slot="task-brief"]') as HTMLElement;
  const dispatchSettings = inspector.querySelector('[data-slot="task-dispatch-settings"]') as HTMLElement;
  expect(briefSection).toHaveTextContent('拍板答复');
  expect(briefSection).toHaveTextContent('战役 4B 的范围与顺序');
  expect(briefSection).toHaveTextContent('明确拍板全部 7 个阻塞边界');
  expect(briefSection).toHaveTextContent('已绑定到第 2 轮');
  expect(inspector.textContent).not.toContain('[{"question":');
  expect(inspector.textContent).not.toContain('\\n');
  expect(dispatchSettings.textContent).not.toContain('战役 4B 的范围与顺序');
  expect(dispatchSettings.textContent).not.toContain('已绑定到第 2 轮');
});

test('Wave 2F anchors waiting_person exception branch beneath the blocked stage without overwriting the lifecycle rail', async () => {
  const waitingTask = makeWorkTask('w-wait', '确认发布窗口变更', 'waiting_person');
  open('#/agents/p1/work?task=w-wait', ({ path }) => {
    if (path === '/api/projects') return { projects: [{ id: 'p1', name: '发布值班', sources: [] }] };
    if (path === '/api/tasks?top=1') return { tasks: [waitingTask], children: [] };
    if (path === '/api/tasks/w-wait') {
      return {
        task: { ...waitingTask, goal: '等待主人拍板' },
        work: waitingTask,
        children: [],
        runs: [{ id: 'r-wait', task_id: 'w-wait', task_revision: 1, state: 'ended', exit_kind: 'completed', executor: 'codex', host: 'srv-01', created_at: NOW_ISO, started_at: NOW_ISO, ended_at: NOW_ISO }],
        inputs: [],
        approvals: [{ id: 'dec-42', state: 'open', questions: [{ question: '是否在今晚窗口直接切流？' }] }],
        releases: { version: '1.3', last: null, intent: null, attempting: false, fetch: null, packages: [] },
      };
    }
    return undefined;
  });

  const inspector = await screen.findByRole('complementary', { name: '任务检视页签' });
  expect(await within(inspector).findByRole('link', { name: '去拍板' })).toBeVisible();
  const branch = inspector.querySelector('[data-slot="v1-cockpit-branch"]') as HTMLElement;
  expect(branch).not.toBeNull();
  expect(branch).toHaveAttribute('data-branch-kind', 'waiting_person');
  expect(branch).toHaveAttribute('data-anchor-stage', 'running');
  expect(branch).toHaveTextContent('等你拍板');
  expect(branch).toHaveTextContent('是否在今晚窗口直接切流？');
  expect(within(branch).getByRole('link', { name: '去拍板' })).toHaveAttribute('href', '#/inbox?item=decision:dec-42');
  // Main lifecycle rail stays intact with blocked stage marked cleanly.
  expect(inspector.querySelector('[data-stage="running"]')).toHaveAttribute('data-stage-status', 'blocked');
  expect(inspector.querySelector('[data-stage="done"]')).toHaveAttribute('data-stage-status', 'upcoming');
});

test('snooze follows owner updates off-list and the returning list resumes elapsed time', async () => {
  holdClock();
  const waiting = makeWorkTask('w', '等答复', 'waiting_person') as unknown as Task;
  const stopping = makeWorkTask('s', '停止中', 'stopping') as unknown as Task;
  const { result, rerender } = renderHook(({ list, item }) => ({
    clock: useListClock(list ? [item, stopping] : undefined),
    ...useSnoozedTasks([item, stopping]),
  }), { initialProps: { list: true, item: waiting } });
  act(() => result.current.toggleSnooze(waiting));
  rerender({ list: false, item: waiting });
  const paused = result.current.clock;
  await pass(2000);
  expect(result.current.clock).toBe(paused);
  expect(result.current.isSnoozed('w')).toBe(true);
  const updated = { ...waiting, updated_at: new Date().toISOString() };
  rerender({ list: false, item: updated });
  expect(result.current.isSnoozed('w')).toBe(false);
  rerender({ list: true, item: updated });
  const resumed = result.current.clock;
  expect(resumed).toBeGreaterThan(paused);
  await pass(1100);
  expect(result.current.clock).toBeGreaterThan(resumed);
});
