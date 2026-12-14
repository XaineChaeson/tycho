// Guards Global Inbox (`#/v1/inbox`) Batch 3 contracts:
// - Decision cards: `default_timeout` countdown, `owner`/`ai`/`timeout`/`overridden` attribution,
//   inline answer/override/close via native `<dialog>` (Cancel focused first), and run-lock write gate.
// - Waiting deliveries: direct artifact preview links, accept via `<dialog>`, and rework with optimistic `revision`.
// - Outbox failures: uncertain delivery gates force-resend behind native `<dialog>` while normal failures retry.
// - Conditional Unassigned inbound group: vanishes at 0, preserves selected Agent when assignment fails,
//   and exposes zero `项目` wording or bare 26-char ULIDs.
import { screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, test } from 'vitest';
import { open } from '@/test/harness';

test('opening the pending queue does not load historical audit records', async () => {
  let historicalReads = 0;
  const { user } = open('#/inbox', call => {
    if (call.path === '/api/inbox/history') {
      historicalReads++;
      return { incidents: [], outbox: [] };
    }
  });
  await screen.findByText('待办已清空');
  expect(historicalReads).toBe(0);
  await user.click(screen.getByRole('tab', { name: '已处理 / 历史' }));
  await waitFor(() => expect(historicalReads).toBeGreaterThan(0));
});

const ULID_AGENT = '01M99AGENT1111111111111111';
const ULID_TASK = '01M99TASK11111111111111111';
const ULID_RUN = '01M99RUN111111111111111111';

const makeAgent = (id: string, name: string) => ({
  id,
  name,
  sources: [],
  logins: [],
  login_mode: 'all',
  machines: [],
  spawn_machines: false,
  moving: 0,
  waiting: 1,
});

afterEach(() => {
  document.documentElement.removeAttribute('data-ui');
  localStorage.clear();
});

test('decision cards render countdown, attribution, run-lock write gate, and native <dialog> close', async () => {
  let reviewedAt: string | null = null;
  const futureIso = new Date(Date.now() + 18 * 60_000).toISOString();
  const { user, calls } = open('#/v1/inbox?item=decision:ap-open-timeout', (call) => {
    if (call.path === '/api/projects') return { projects: [makeAgent(ULID_AGENT, '研究总控')] };
    if (call.path === '/api/approvals') {
      return {
        approvals: [
          {
            id: 'ap-open-timeout',
            task_id: null,
            task_title: '是否开启夜间自动巡检？',
            project_id: ULID_AGENT,
            project_name: '研究总控',
            state: 'open',
            mode: 'default_timeout',
            auto_proceed_at: futureIso,
            default_answers: ['开启'],
            questions: [{ question: '是否开启夜间自动巡检？', options: ['开启', '暂不'], recommend: 0 }],
            answers: null,
            answered_via: null,
            created_at: '2026-12-08T01:00:00Z',
          },
          {
            id: 'ap-locked-task',
            task_id: ULID_TASK,
            task_title: '正在执行中的任务提问',
            project_id: ULID_AGENT,
            project_name: '研究总控',
            state: 'open',
            mode: 'blocking',
            questions: [{ question: '是否保留日志？', options: ['保留', '清理'], recommend: 0 }],
            answers: null,
            answered_via: null,
            created_at: '2026-12-08T00:50:00Z',
          },
          {
            id: 'ap-ai-unreviewed',
            task_id: null,
            task_title: '已自动代答的超时决策',
            project_id: ULID_AGENT,
            project_name: '研究总控',
            state: 'answered',
            mode: 'default_timeout',
            questions: [{ question: '缓存保留几天？', options: ['7 天', '14 天'] }],
            answers: ['7 天'],
            answered_by: 'auto',
            answered_via: 'timeout',
            reviewed_at: reviewedAt,
            decided_at: new Date().toISOString(),
          },
        ],
      };
    }
    if (call.path === '/api/tasks?top=1') return { tasks: [], children: [] };
    if (call.path === '/api/messages/unassigned') return { messages: [] };
    if (call.path === `/api/tasks/${ULID_TASK}`) {
      return {
        task: { id: ULID_TASK, project_id: ULID_AGENT, title: '正在执行中的任务提问', state: 'running', goal: 'g', revision: 2, created_at: '2026-12-08T00:00:00Z' },
        work: { id: ULID_TASK, title: '正在执行中的任务提问', state: 'running' },
        children: [],
        runs: [{ id: ULID_RUN, task_id: ULID_TASK, task_revision: 2, login_id: null, host: 'h1', session_ref: null, state: 'running', exit_kind: null, executor: 'codex', receipt: null, error: null, created_at: '2026-12-08T00:00:00Z', started_at: '2026-12-08T00:01:00Z', ended_at: null }],
        inputs: [],
        approvals: [],
        releases: { version: '0.2', last: null, intent: null, attempting: false, fetch: null, packages: [] },
      };
    }
    if (call.path === '/api/approvals/ap-open-timeout/close' && call.method === 'POST') return { status: 'closed' };
    if (call.path === '/api/inbox/review') {
      reviewedAt = new Date().toISOString();
      return { token: 'this-review' };
    }
    if (call.path === '/api/inbox/undo-review' && (call.body as {token:string}).token === 'this-review') {
      reviewedAt = null;
      return { restored: 1 };
    }
    return undefined;
  });

  // First card selected automatically: shows default_timeout countdown and zero Unassigned group.
  const detail = await screen.findByRole('heading', { name: '是否开启夜间自动巡检？' });
  expect(detail).toBeInTheDocument();
  expect(screen.getByRole('button', { name: '提交决定' })).toBeDisabled();
  expect(screen.getByRole('button', { name: '采用推荐并提交' })).toBeEnabled();
  expect(screen.getAllByText(/分钟后按推荐推进/).length).toBeGreaterThan(0);
  expect(document.querySelector('[data-inbox-group="unassigned"]')).toBeNull();

  // Zero bare 26-char ULIDs and zero `项目` wording anywhere in the Inbox canvas.
  const inboxRoot = document.querySelector('[data-slot="v1-inbox-page"]')!;
  expect(inboxRoot.textContent).not.toMatch(/\b[0-9A-HJKMNP-TV-Z]{26}\b/);
  expect(inboxRoot.textContent).not.toContain('项目');

  // Closing an agent-level decision goes through native `<dialog>` with Cancel focused first.
  await user.click(screen.getByRole('button', { name: '关闭决策' }));
  const dialog = document.querySelector('dialog.v1-dialog[open]') as HTMLDialogElement | null;
  expect(dialog).not.toBeNull();
  const cancelBtn = within(dialog!).getByRole('button', { name: '取消' });
  expect(document.activeElement).toBe(cancelBtn);
  await user.click(within(dialog!).getByRole('button', { name: '确认关闭' }));
  await waitFor(() => expect(calls).toContainEqual({
    path: '/api/approvals/ap-open-timeout/close',
    method: 'POST',
    body: {},
  }));

  // Selecting the task card with an active run activates the run-lock write gate.
  await user.click(screen.getByRole('button', { name: /正在执行中的任务提问/ }));
  expect(await screen.findByText(/写操作已锁定/)).toBeInTheDocument();
  expect(screen.getByRole('button', { name: '提交决定' })).toBeDisabled();

  await user.click(screen.getByRole('tab', { name: /AI 已代办/ }));
  await user.click(screen.getByRole('button', { name: /已自动代答的超时决策/ }));
  expect(screen.getByRole('button', { name: '修改结论' })).toBeEnabled();
  expect(screen.queryByRole('button', { name: '确认无误' })).toBeNull();
  await user.click(screen.getByRole('button', { name: '全部标为已阅' }));
  await waitFor(() => expect(screen.queryByRole('button', { name: /已自动代答的超时决策/ })).toBeNull());
  expect(calls).toContainEqual({method:'POST',path:'/api/inbox/review',body:{ids:['ap-ai-unreviewed']}});
  await user.click(screen.getByRole('button', { name: '撤销' }));
  expect(await screen.findByRole('button', { name: /已自动代答的超时决策/ })).toBeVisible();
});

test('unassigned triage preserves selected agent on failure and disappears when emptied; outbox gates uncertain resend', async () => {
  let unassignedList = [
    { id: 'msg-1', direction: 'in', channel: 'wecom', external_id: 'ext-1', text: '请帮我核对日报指标', state: 'unassigned', created_at: '2026-12-08T01:00:00Z' },
  ];
  let failOnce = true;

  const { user, calls } = open('#/v1/inbox', (call) => {
    if (call.path === '/api/projects') {
      return { projects: [makeAgent('a-1', '养生小天才'), makeAgent('a-2', '研究总控')] };
    }
    if (call.path === '/api/approvals') return { approvals: [] };
    if (call.path === '/api/tasks?top=1') return { tasks: [], children: [] };
    if (call.path === '/api/messages/unassigned') return { messages: unassignedList };
    if (call.path === '/api/overview') {
      return {
        counts: { waiting: 0, moving: 0, ready: 0 },
        approvals: [],
        moving: [],
        recent: [],
        outbox: {
          pending: 0,
          given_up: 1,
          failures: [{
            id: 'ob-1',
            payload_json: JSON.stringify({ task_title: '推送日报失败' }),
            error: '网关响应超时，送达结果未知',
            created_at: '2026-12-08T01:05:00Z',
          }],
        },
        state: { dispatch: {}, router: { state: 'idle' } },
      };
    }
    if (call.path === '/api/messages/assign' && call.method === 'POST') {
      if (failOnce) {
        failOnce = false;
        throw new Error('网络抖动，请重试');
      }
      unassignedList = [];
      return { messages: [] };
    }
    if (call.path === '/api/outbox/ob-1/force-resend' && call.method === 'POST') {
      return { resent: true, force_resend_seq: 1 };
    }
    return undefined;
  });

  // Outbox uncertain failure is selected first and requires native `<dialog>` confirmation to force-resend.
  expect(await screen.findByText('送达结果未知')).toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: '二次强制补发' }));
  const resendDialog = document.querySelector('dialog.v1-dialog[open]') as HTMLDialogElement | null;
  expect(resendDialog).not.toBeNull();
  expect(document.activeElement).toBe(within(resendDialog!).getByRole('button', { name: '取消' }));
  await user.click(within(resendDialog!).getByRole('button', { name: '确认强制补发' }));
  await waitFor(() => expect(calls).toContainEqual({
    path: '/api/outbox/ob-1/force-resend',
    method: 'POST',
    body: {},
  }));

  // Switch to Unassigned message, pick second agent (`研究总控`), fail once, assert selection is preserved!
  await user.click(screen.getByRole('button', { name: /待指派来件/ }));
  expect(document.querySelector('[data-inbox-group="unassigned"]')).not.toBeNull();
  await user.click(screen.getByRole('button', { name: /请帮我核对日报指标/ }));
  const select = await screen.findByRole('combobox', { name: '指派给智能体' });
  await user.selectOptions(select, 'a-2');
  expect((select as HTMLSelectElement).value).toBe('a-2');

  await user.click(screen.getByRole('button', { name: '指派给此智能体' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('网络抖动，请重试');
  // Selection MUST remain `a-2` after error!
  expect((screen.getByRole('combobox', { name: '指派给智能体' }) as HTMLSelectElement).value).toBe('a-2');

  // Retry succeeds and conditional Unassigned group vanishes cleanly at 0.
  await user.click(screen.getByRole('button', { name: '指派给此智能体' }));
  await waitFor(() => expect(document.querySelector('[data-inbox-group="unassigned"]')).toBeNull());
});

test('delivery detail exposes artifact preview link and supports rework with optimistic revision', async () => {
  const { user, calls } = open('#/v1/inbox', (call) => {
    if (call.path === '/api/projects') return { projects: [makeAgent('a-1', '研究总控')] };
    if (call.path === '/api/approvals') return { approvals: [] };
    if (call.path === '/api/messages/unassigned') return { messages: [] };
    if (call.path === '/api/tasks?top=1') {
      return {
        tasks: [{
          id: 't-ready',
          project_id: 'a-1',
          title: '输出周度研究报告',
          state: 'ready',
          revision: 3,
          attention_owner: 'owner',
          owner_accept_required: 1,
          updated_at: '2026-12-08T01:00:00Z',
        }],
        children: [],
      };
    }
    if (call.path === '/api/tasks/t-ready') {
      return {
        task: { id: 't-ready', project_id: 'a-1', title: '输出周度研究报告', state: 'ready', goal: '生成报告', revision: 3, created_at: '2026-12-08T00:00:00Z' },
        work: { id: 't-ready', title: '输出周度研究报告', state: 'ready' },
        children: [],
        runs: [{
          id: 'r-1',
          task_id: 't-ready',
          task_revision: 3,
          login_id: null,
          host: 'h1',
          session_ref: null,
          state: 'ended',
          exit_kind: 'done',
          executor: 'claude',
          receipt: { status: 'done', summary: '已完成周报初稿。' },
          error: null,
          created_at: '2026-12-08T00:00:00Z',
          started_at: '2026-12-08T00:01:00Z',
          ended_at: '2026-12-08T00:10:00Z',
        }],
        inputs: [],
        approvals: [],
        deliverables: [{
          id: 'f-report',
          project_id: 'a-1',
          name: 'weekly-summary.md',
          mime: 'text/markdown',
          size: 1024,
          kind: 'artifact',
          origin: 'worker',
          summary: null,
          message_id: null,
          created_at: '2026-12-08T00:09:00Z',
          updated_at: '2026-12-08T00:09:00Z',
          previewable: true,
          is_image: false,
          is_ephemeral: false,
        }],
        releases: { version: '0.2', last: null, intent: null, attempting: false, fetch: null, packages: [] },
      };
    }
    if (call.path === '/api/tasks/t-ready/rework' && call.method === 'POST') return { id: 'in-1' };
    return undefined;
  });

  expect(await screen.findByText('weekly-summary.md')).toBeInTheDocument();
  expect(screen.getByRole('link', { name: /在文件工作台预览/ })).toHaveAttribute('href', '#/agents/a-1/files?file=f-report');

  await user.type(screen.getByLabelText('返工说明'), '补充第 3 节图表来源');
  await user.click(screen.getByRole('button', { name: '放弃任务' }));
  const dialog = screen.getByRole('dialog');
  const reason = within(dialog).getByRole('textbox', { name: '放弃原因（可选）' });
  expect(reason).toHaveValue('');
  expect(within(dialog).getByText('将记录：主人放弃')).toBeInTheDocument();
  await user.type(reason, '需求已撤回');
  expect(within(dialog).getByText('将记录：需求已撤回')).toBeInTheDocument();
  expect(dialog).not.toHaveTextContent('补充第 3 节图表来源');
  await user.click(within(dialog).getByRole('button', { name: '取消' }));
  await user.click(screen.getByRole('button', { name: '打回返工' }));
  await waitFor(() => expect(calls).toContainEqual({
    path: '/api/tasks/t-ready/rework',
    method: 'POST',
    body: { note: '补充第 3 节图表来源', revision: 3 },
  }));
});

test('outbox unknown indeterminate state displays anti-duplicate-send guard, breaker_open tag, and channel/tier metadata', async () => {
  open('#/v1/inbox?filter=outbox', (call) => {
    if (call.path === '/api/projects') return { projects: [makeAgent('a-1', '集群团队')] };
    if (call.path === '/api/approvals') return { approvals: [] };
    if (call.path === '/api/tasks?top=1') return { tasks: [], children: [] };
    if (call.path === '/api/messages/unassigned') return { messages: [] };
    if (call.path === '/api/overview') {
      return {
        counts: { waiting: 0, moving: 0, ready: 0 },
        approvals: [],
        moving: [],
        recent: [],
        outbox: {
          pending: 0,
          given_up: 1,
          failures: [{
            id: 'ob-breaker-unknown',
            channel: 'wecom',
            kind: 'breaker_open',
            tries: 2,
            payload_json: JSON.stringify({ title: '集群告警熔断触发', delivery_tier: 'interrupt' }),
            error: 'transport indeterminate timeout',
            created_at: '2026-12-08T01:10:00Z',
          }],
        },
        state: { dispatch: {}, router: { state: 'idle' } },
      };
    }
    return undefined;
  });

  expect(await screen.findByRole('button', {name:/集群告警熔断触发.*未确认 · 防重发.*熔断告警/})).toBeVisible();
  expect(screen.getByText('未确认 · 防重发')).toBeVisible();
  expect(screen.getByText('熔断告警')).toBeVisible();
  expect(document.querySelector('[data-slot="v1-outbox-unknown-guard"]')).not.toBeNull();
  expect(screen.getByText('wecom')).toBeInTheDocument();
  expect(screen.getByText('即时中断')).toBeInTheDocument();
  expect(screen.getByText('2')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: '重新发送' })).toBeNull();
  expect(screen.getByRole('button', { name: '二次强制补发' })).toBeInTheDocument();
});

test('an unreadable decision inbox preserves the deep link without declaring the card missing', async () => {
  open('#/inbox?item=decision:card-1', call => {
    if (call.path === '/api/approvals') throw new Error('收件箱暂时不可用');
    return undefined;
  });
  await screen.findByText(/收件箱暂时不可用/);
  expect(screen.queryByText('找不到链接指定的条目')).toBeNull();
});

test('filtered notification confirmation lists and submits the same two deliveries', async () => {
  const failures = ['每日甲', '每日乙', '月度丙', '每日丁'].map((title, i) => ({
    id: 'msg-' + i, project_id: i === 3 ? 'b' : 'a', task_title: title,
    payload_json: '{}', created_at: '2026-01-01', error: 'unknown',
  }));
  const { user, calls } = open('#/inbox?filter=outbox&agent=a', call => {
    if (call.path === '/api/projects') return { projects: [makeAgent('a','甲组'), makeAgent('b','乙组')] };
    if (call.path === '/api/overview') return { counts: {}, outbox: { failures } };
  });
  await user.type(await screen.findByRole('searchbox'), '每日');
  const queue = within(document.querySelector('[data-slot="v1-inbox-queue"]') as HTMLElement);
  expect(queue.queryByText('每日丁')).toBeNull();
  const first = queue.getByRole('button', {name:/每日甲/});
  await user.click(queue.getByRole('button', {name:/每日乙/}));
  await user.keyboard('{ArrowUp}');
  expect(first).toHaveFocus();
  await user.keyboard('{ArrowDown}');
  expect(window.location.hash).toContain('msg-1');
  await user.click(screen.getByRole('button', { name: /确认.*2/ }));
  const dialog = within(screen.getByRole('dialog'));
  expect(dialog.getByText('每日甲')).toBeVisible();
  expect(dialog.getByText('每日乙')).toBeVisible();
  await user.click(dialog.getByRole('button', { name: /确认/ }));
  expect(calls).toContainEqual({ path: '/api/outbox/confirm-all', method: 'POST', body: { ids: ['msg-0','msg-1'] } });
});

test('infrastructure triage displays and decides only the selected join or proposal', async () => {
  const joins = ['甲','乙'].map((name,i) => ({code: String(153442+i), name: name+'号测试机', hostname: 'host-'+i, platform:'linux'}));
  const proposals = ['甲','乙'].map((name,i) => ({id:'prop-'+i,status:'pending',summary:name+'组并发调整',reason:'等待时间增加',before_text:'1',after_text:'2',scope:'global'}));
  const { user, calls } = open('#/inbox?item=proposal%3Aprop-1', call => {
    if (call.path === '/api/config-proposals') return {proposals:[...proposals]};
    if (call.path === '/api/node/joins') return {joins:[...joins]};
    if (call.path === '/api/accounts') return {logical_accounts:[],logins:[]};
    if (call.path === '/api/machines') return {machines:[]};
    if (call.path === '/api/admissions/approve') { joins.splice(1, 1); return {}; }
    if (call.path === '/api/config-proposals/prop-1/reject') { proposals.pop(); return {}; }
  });
  await screen.findByText('甲号测试机', {exact:true});
  const detail = within(document.querySelector('[data-slot="v1-inbox-detail"]')! as HTMLElement);
  expect(await detail.findByRole('heading', {name:'乙组并发调整'})).toBeVisible();
  expect(detail.getByText('等待时间增加')).toBeVisible();
  await user.click(detail.getByRole('button', {name:'拒绝'}));
  await waitFor(() => expect(calls).toContainEqual({method:'POST',path:'/api/config-proposals/prop-1/reject',body:{}}));
  const queue = within(document.querySelector('[data-slot="v1-inbox-queue"]')! as HTMLElement);
  await waitFor(() => expect(queue.queryByRole('button',{name:/乙组并发调整/})).toBeNull());
  expect(queue.getByRole('button',{name:/甲组并发调整/})).toBeVisible();
  await user.click(queue.getByRole('button',{name:/乙号测试机/}));
  expect(await detail.findByRole('heading',{name:'乙号测试机'})).toBeVisible();
  expect(detail.getByText(/host-1/)).toBeVisible();
  await user.click(detail.getByRole('button',{name:'放行接入'}));
  await waitFor(() => expect(calls).toContainEqual({method:'POST',path:'/api/admissions/approve',body:{kind:'machine',code:'153443'}}));
  await waitFor(() => expect(queue.queryByRole('button',{name:/乙号测试机/})).toBeNull());
  expect(queue.getByRole('button',{name:/甲号测试机/})).toBeVisible();
  expect(calls.filter(c => c.method === 'POST')).toHaveLength(2);
});

test('agent and keyword filters clear hidden decisions before another object can be acted on', async () => {
  const { user } = open('#/inbox?item=decision:a', call => {
    if (call.path === '/api/projects') return {projects:[makeAgent('a','甲组'),makeAgent('b','乙组')]};
    if (call.path === '/api/approvals') return {approvals:['a','b'].map(id => ({
      id, project_id:id, state:'open', mode:'blocking', task_title:'问题 '+id,
      questions:[{question:'问题 '+id,options:['好']}], created_at:'2026-01-01',
    }))};
  });
  const detail = () => document.querySelector('[data-slot="v1-inbox-decision-detail"]');
  await waitFor(() => expect(detail()).not.toBeNull());
  await user.selectOptions(screen.getByLabelText('按智能体筛选收件箱'),'b');
  expect(detail()).toBeNull();
  await user.click(screen.getByRole('button',{name:/问题 b/}));
  expect(detail()).not.toBeNull();
  await user.type(screen.getByRole('searchbox'),'不匹配');
  expect(detail()).toBeNull();
});

test('unassigned recipients require an explicit choice and bulk assignment uses the matching list', async () => {
  const {user,calls} = open('#/inbox?filter=unassigned', call => {
    if (call.path === '/api/projects') return {projects:[makeAgent('a','甲组'),makeAgent('b','乙组')]};
    if (call.path === '/api/messages/unassigned') return {messages:['周报甲','周报乙','月报丙'].map((text,i)=>({
      id:'msg-'+i,channel:'console',external_id:'sender',text,created_at:'2026-01-01',
    }))};
    if (call.path === '/api/messages/assign') return {};
  });
  const single = await screen.findByRole('combobox',{name:'指派给智能体'});
  expect(single).toHaveValue('');
  expect(screen.getByRole('combobox',{name:'批量指派目标'})).toHaveValue('');
  await user.type(screen.getByRole('searchbox'),'周报');
  await user.click(screen.getByRole('button',{name:/周报甲/}));
  await user.selectOptions(screen.getByRole('combobox',{name:'批量指派目标'}),'b');
  expect(screen.getByRole('button',{name:/2.*乙组/})).toBeEnabled();
  await user.click(screen.getByRole('button',{name:/2.*乙组/}));
  const confirmation = within(screen.getByRole('dialog'));
  expect(confirmation.getByText('周报甲')).toBeVisible();
  expect(confirmation.getByText('周报乙')).toBeVisible();
  expect(confirmation.queryByText('月报丙')).toBeNull();
  await user.click(confirmation.getByRole('button',{name:/2.*乙组/}));
  expect(calls).toContainEqual({path:'/api/messages/assign',method:'POST',body:{ids:['msg-0','msg-1'],project_id:'b'}});
});

test('a bookmarked resolved card opens in the history queue that contains it', async () => {
  open('#/inbox?item=decision:done', call => {
    if (call.path === '/api/approvals') return { approvals:[{
      id:'done', task_title:'昨日拍板', state:'answered', mode:'blocking',
      questions:[{question:'发布？',options:['是']}], answers:['是'], answered_via:'owner', created_at:'2026-01-01',
    }] };
  });
  expect(await screen.findByRole('heading',{name:'昨日拍板'})).toBeVisible();
  expect(screen.getByRole('tab',{name:/已处理 \/ 历史/})).toHaveAttribute('aria-selected','true');
});

test('a rejected review batch keeps the selected decisions available for another attempt', async () => {
  const { user } = open('#/inbox?filter=ai', call => {
    if (call.path === '/api/approvals') return {approvals:[{
      id:'decision', task_title:'确认采样范围', state:'answered', answered_via:'router', questions:[],
      answers:['抽查近两轮'], decided_at:new Date().toISOString(),
    }]};
    if (call.path === '/api/inbox/review') throw new Error('结论已经变更');
  });
  const box = await screen.findByRole('checkbox', {name:/选择 确认采样范围/});
  await user.click(box);
  await user.click(screen.getByRole('button', {name:'标为已阅'}));
  expect(await screen.findByRole('alert')).toHaveTextContent('结论已经变更');
  expect(box).toBeChecked();
  expect(screen.queryByRole('button', {name:'撤销'})).toBeNull();
});

test('confirming selected notifications freezes the checked subset and leaves other failures alone', async () => {
  const failures = ['午报','晚报','周报'].map((title, i) => ({
    id:'notice-' + i, task_title:title, payload_json:'{}', created_at:'2026-01-01', error:'unknown',
  }));
  const { user, calls } = open('#/inbox', call => {
    if (call.path === '/api/overview') return {counts:{}, outbox:{failures}};
    if (call.path === '/api/outbox/confirm-all') return {};
  });
  await user.click(await screen.findByRole('checkbox', {name:'选择 午报'}));
  await user.click(screen.getByRole('checkbox', {name:'选择 周报'}));
  const bar = within(screen.getByRole('toolbar'));
  await user.click(bar.getByRole('button', {name:'确认这 2 条'}));
  const confirmation = within(screen.getByRole('dialog'));
  expect(confirmation.getByText('午报')).toBeVisible();
  expect(confirmation.getByText('周报')).toBeVisible();
  expect(confirmation.queryByText('晚报')).toBeNull();
  await user.click(confirmation.getByRole('button', {name:'确认收到'}));
  expect(calls).toContainEqual({method:'POST',path:'/api/outbox/confirm-all',body:{ids:['notice-0','notice-2']}});
});


test.each(['done', 'abandoned'])('a stale open decision on a %s task opens as history without an answer form', async task_state => {
  open('#/inbox?item=decision:stale', call => {
    if (call.path === '/api/approvals') return { approvals: [{
      id: 'stale', task_id: 'finished', task_state, task_title: '交接完成', state: 'open',
      questions: [{ question: '需要改期吗？' }], created_at: '2026-01-01',
    }] };
  });
  expect(await screen.findByRole('heading', { name: '交接完成' })).toBeVisible();
  expect(screen.getByRole('tab', { name: /已处理 \/ 历史/ })).toHaveAttribute('aria-selected', 'true');
  const detail = within(document.querySelector<HTMLElement>('[data-slot="v1-inbox-decision-detail"]')!);
  expect(detail.getByText('需要改期吗？')).toBeVisible();
  expect(detail.queryByRole('textbox')).toBeNull();
  expect(detail.queryByRole('button', {name: /提交/})).toBeNull();
});

test('triage toolbar stays inside the queue column without offering disabled bulk-read on pending items, and scope switches reset unassigned drafts', async () => {
  const { user } = open('#/v1/inbox', (call) => {
    if (call.path === '/api/projects') return { projects: [makeAgent('a-1', '甲组'), makeAgent('a-2', '乙组')] };
    if (call.path === '/api/approvals') {
      return {
        approvals: ['一', '二', '三'].map((n, i) => ({
          id: 'ap-' + i,
          project_id: 'a-1',
          project_name: '甲组',
          task_id: null,
          task_title: '待确认事项 ' + n,
          state: 'open',
          mode: 'blocking',
          questions: [{ question: '问题 ' + n, options: ['同意', '拒绝'] }],
          created_at: '2026-12-08T01:0' + i + ':00Z',
        })),
      };
    }
    if (call.path === '/api/messages/unassigned') {
      return {
        messages: ['来件甲', '来件乙'].map((text, i) => ({
          id: 'u-' + i,
          channel: 'wecom',
          external_id: 'sender',
          text,
          state: 'unassigned',
          created_at: '2026-12-08T01:0' + i + ':00Z',
        })),
      };
    }
    return undefined;
  });

  for (const label of ['选择 待确认事项 一', '选择 待确认事项 二', '选择 待确认事项 三']) {
    await user.click(await screen.findByRole('checkbox', { name: label }));
  }
  const queue = document.querySelector<HTMLElement>('[data-slot="v1-inbox-queue"]')!;
  const detail = document.querySelector<HTMLElement>('[data-slot="v1-inbox-detail"]')!;
  const toolbar = queue.querySelector<HTMLElement>('[data-slot="triage-toolbar"]');
  expect(toolbar).not.toBeNull();
  expect(detail.querySelector('[data-slot="triage-toolbar"]')).toBeNull();
  expect(detail.querySelector('[data-slot="inspector-actions"]')).not.toBeNull();
  expect(within(toolbar!).queryByRole('button', { name: '标为已阅' })).toBeNull();
  expect(within(toolbar!).getByRole('button', { name: '稍后提醒' })).toBeEnabled();

  await user.click(screen.getByRole('button', { name: /待指派来件/ }));
  const single = await screen.findByRole('combobox', { name: '指派给智能体' });
  const bulk = screen.getByRole('combobox', { name: '批量指派目标' });
  await user.selectOptions(single, 'a-2');
  await user.selectOptions(bulk, 'a-1');
  expect(single).toHaveValue('a-2');
  expect(bulk).toHaveValue('a-1');

  await user.type(screen.getByRole('searchbox'), '来件');
  await waitFor(() => {
    expect(screen.getByRole('combobox', { name: '指派给智能体' })).toHaveValue('');
    expect(screen.getByRole('combobox', { name: '批量指派目标' })).toHaveValue('');
  });
});

test('inbox approval answer and delivery rework pass expected_model_version from rendered snapshots', async () => {
  const answerBodies: Record<string, unknown>[] = [];
  const reworkBodies: Record<string, unknown>[] = [];
  const { user } = open('#/v1/inbox', (call) => {
    if (call.path === '/api/projects') return { projects: [makeAgent('a-1', '甲组')] };
    if (call.path === '/api/approvals') {
      return {
        approvals: [{
          id: 'ap-cas-1',
          project_id: 'a-1',
          project_name: '甲组',
          task_id: 't-ap-1',
          task_title: '带模型版本的审批',
          task_state: 'waiting_person',
          task_model_version: 3,
          state: 'open',
          mode: 'blocking',
          questions: [{ question: '批准发布吗？', options: ['批准', '暂缓'] }],
          created_at: '2026-12-08T01:00:00Z',
        }],
      };
    }
    if (call.path === '/api/tasks?top=1') {
      return {
        tasks: [{
          id: 't-del-1',
          project_id: 'a-1',
          title: '待验收交付',
          state: 'ready',
          revision: 2,
          attention_owner: 'owner',
          owner_accept_required: 1,
          created_at: '2026-12-08T00:00:00Z',
          updated_at: '2026-12-08T01:00:00Z',
        }],
        children: [],
        ended_totals: {},
      };
    }
    if (call.path === '/api/tasks/t-del-1') {
      return {
        task: { id: 't-del-1', project_id: 'a-1', title: '待验收交付', state: 'ready', goal: '生成交付', revision: 2, created_at: '2026-12-08T00:00:00Z', updated_at: '2026-12-08T01:00:00Z' },
        work: { id: 't-del-1', title: '待验收交付', state: 'ready' },
        children: [],
        runs: [{ id: 'r-1', task_id: 't-del-1', task_revision: 2, state: 'ended', exit_kind: 'done', host: 'h1', login_id: null, session_ref: null, executor: 'claude', receipt: { status: 'done', summary: '完成' }, error: null, created_at: '2026-12-08T00:00:00Z', started_at: '2026-12-08T00:01:00Z', ended_at: '2026-12-08T00:02:00Z' }],
        inputs: [],
        approvals: [],
        deliverables: [],
        releases: { version: '0.2', last: null, intent: null, attempting: false, fetch: null, packages: [] },
        worker_model: { executor: 'claude', model: 'sonnet-next', effort: 'medium' },
        worker_model_version: 5,
      };
    }
    if (call.method === 'POST' && call.path === '/api/approvals/ap-cas-1/answer') {
      answerBodies.push(call.body as Record<string, unknown>);
      return { status: 'answered' };
    }
    if (call.method === 'POST' && call.path === '/api/tasks/t-del-1/rework') {
      reworkBodies.push(call.body as Record<string, unknown>);
      return { id: 'inp-rework-1' };
    }
    return undefined;
  });

  // 1. Answer approval -> sends expected_model_version: 3 from card.task_model_version.
  await user.click(await screen.findByText('批准'));
  await user.click(screen.getByRole('button', { name: '提交决定' }));
  await waitFor(() => expect(answerBodies).toHaveLength(1));
  expect(answerBodies[0]).toMatchObject({ answers: ['批准'], expected_model_version: 3 });

  // 2. Switch to delivery item -> rework sends expected_model_version: 5 from detail.worker_model_version.
  await user.click(screen.getByRole('button', { name: /待验收交付/ }));
  const reworkBox = await screen.findByLabelText('返工说明');
  await user.type(reworkBox, '请补充边界测试');
  await user.click(screen.getByRole('button', { name: '打回返工' }));
  await waitFor(() => expect(reworkBodies).toHaveLength(1));
  expect(reworkBodies[0]).toMatchObject({ note: '请补充边界测试', revision: 2, expected_model_version: 5 });
});
