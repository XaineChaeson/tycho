// A hosted lead can wait for delivery while the rest of the project continues.
// Switching leads must keep the composer in place during a read and release an acknowledged send.
import { act, screen, waitFor, within } from '@testing-library/react';
import { expect, test } from 'vitest';
import type { Approval, ProjectLead } from '@/lib/types';
import { deferred, IDLE_STATE, open, shellStream, type Call, type Handler } from '@/test/harness';

const PROJECT = {
  id: 'p1',
  name: '核心平台',
  paused_at: null,
  archived_at: null,
  moving: 1,
  waiting: 0,
  unfinished: 1,
  logins: [],
  login_mode: 'all',
  pool: [],
  machines: [],
  machines_gone: 0,
  sources: [],
  grants: ['accept'],
  router: { account: null, tier: null },
};

function makeLead(over: Partial<ProjectLead> = {}): ProjectLead {
  return {
    id: 'lead-ops',
    created_at: '2026-11-20T00:00:00.000Z',
    updated_at: '2026-11-30T00:00:00.000Z',
    project_id: 'p1',
    name: '告警值守',
    charter: '处理线上告警与巡检',
    state: 'active',
    pinned: false,
    dormant_after_days: null,
    effective_dormant_days: 14,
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
    last_active_at: '2026-11-30T00:00:00.000Z',
    dormant_at: null,
    retired_at: null,
    retire_reason: null,
    active_tasks: 1,
    open_decisions: 0,
    pending_messages: 0,
    host_machine_uid: null,
    busy: null,
    offline_reason: null,
    ...over,
  };
}

function projectBaseHandler(leads: ProjectLead[], extra: Handler = () => undefined): Handler {
  return (call: Call) => {
    const parsed = new URL(call.path, 'http://test.local');
    const pathname = parsed.pathname;
    if (call.method === 'GET' && pathname === '/api/state') return IDLE_STATE;
    if (call.method === 'GET' && pathname === '/api/projects') return { projects: [PROJECT] };
    if (call.method === 'GET' && pathname === '/api/projects/p1/leads') return { leads };
    if (call.method === 'GET' && pathname === '/api/projects/p1/conversation') {
      const leadParam = parsed.searchParams.get('lead');
      const segId = leadParam === 'lead-ops' ? 'seg-ops' : leadParam === 'lead-old' ? 'seg-old' : 'seg-root';
      return {
        project: { id: 'p1', name: '核心平台' },
        segments: [{ id: segId, seq: 1, state: 'current', created_at: '2026-11-30T00:00:00Z', closed_at: null }],
        segment: segId,
        writable: true,
        contexts: [],
        legacy: 0,
        busy: null,
      };
    }
    if (call.method === 'GET' && pathname === '/api/messages') {
      const seg = parsed.searchParams.get('segment');
      if (seg === 'seg-ops') {
        return {
          messages: [{
            id: 'm-lead', direction: 'in', channel: 'console', actor: 'console',
            text: '排查集群报警', state: 'processed', at: '2026-11-30T09:00:00.000Z',
            project_id: 'p1', lead_id: 'lead-ops', segment_id: 'seg-ops',
          }],
        };
      }
      if (seg === 'seg-old') {
        return { messages: [] };
      }
      return {
        messages: [{
          id: 'm-root', direction: 'in', channel: 'console', actor: 'console',
          text: '项目全局规划', state: 'processed', at: '2026-11-30T08:00:00.000Z',
          project_id: 'p1', lead_id: null, segment_id: 'seg-root',
        }],
      };
    }
    if (call.method === 'GET' && pathname === '/api/tasks') {
      return {
        tasks: [
          { id: 't-root', title: '总控任务', state: 'running', role_id: 'implement', lead_id: null, project_id: 'p1', updated_at: '2026-11-30T08:00:00.000Z' },
          { id: 't-ops', title: '告警排查任务', state: 'running', role_id: 'implement', lead_id: 'lead-ops', project_id: 'p1', updated_at: '2026-11-30T09:00:00.000Z' },
        ],
      };
    }
    if (call.method === 'GET' && pathname === '/api/approvals') return { approvals: [] };
    if (call.method === 'GET' && pathname === '/api/accounts') return { accounts: [], executors: ['claude'], permission_modes: ['default'] };
    if (call.method === 'GET' && pathname === '/api/machines') return { machines: [{ id: 'win-box', uid: 'uid-win', host: 'win-box', note: null, node: { connected: true } }] };
    return extra(call);
  };
}

test('0-lead project renders without the Domain Lead channel bar (zero visual overhead)', async () => {
  open('#/projects/p1', projectBaseHandler([]));
  expect(await screen.findByText('项目全局规划')).toBeInTheDocument();
  expect(screen.queryByRole('tablist', { name: '项目对话频道切换' })).toBeNull();
});

test('an active hosted turn under verification gets a waiting notice', async () => {
  const lead = makeLead({
    placement_mode: 'machine', placement_machines: ['win-box'], busy: 'm-lead', remote_status_unknown: true,
  });
  const { user } = open('#/projects/p1', projectBaseHandler([lead]));
  await user.click(await screen.findByRole('tab', { name: /告警值守/ }));
  const verifying = await screen.findByText('托管回合状态核实中');
  expect(verifying.closest('[aria-live="polite"]')).toHaveTextContent('正在重查同一个回合');
  expect(screen.queryByText('托管机器离线')).not.toBeInTheDocument();
});

test('an undelivered remote turn offers only its own retry and clears on recovery', async () => {
  const lead = makeLead({ placement_mode: 'machine', placement_machines: ['win-box'] });
  const next = '2026-12-03T03:52:30.000Z';
  const pending = { kind: 'retrying', message: '消息尚未送达 win-box', next_retry_at: next, attempts: 2 };
  let notice: typeof pending | null = pending;
  const base = projectBaseHandler([lead]);
  const { user, calls } = open('#/projects/p1?lead=lead-ops', (call) => {
    if (call.path === '/api/projects/p1/leads') return { leads: [{ ...lead, remote_notice: notice }] };
    if (call.path === '/api/state') return {
      ...IDLE_STATE,
      router: { ...IDLE_STATE.router, projects: [{ project_id: 'p1', lead_id: lead.id, error: null, remote_notice: notice }] },
    };
    if (call.path === '/api/projects/p1/leads/lead-ops/retry' && call.method === 'POST') {
      notice = null;
      return { lead };
    }
    return base(call);
  });

  const retry = await screen.findByRole('button', { name: '立即重试本分管' });
  const card = retry.closest('[data-tone="waiting"]')!;
  expect(card).toHaveTextContent(pending.message);
  expect(card.querySelector('time')).toHaveAttribute('datetime', next);
  expect(within(card as HTMLElement).getByRole('link', { name: '前往机器页检查' })).toHaveAttribute('href', '#/machines');
  expect(screen.queryByText(/负责人已停摆/)).toBeNull();
  expect(screen.queryByRole('button', { name: '重启负责人' })).toBeNull();
  await user.click(retry);
  await waitFor(() => expect(screen.queryByText(pending.message)).toBeNull());
  expect(calls).toEqual([{ path: '/api/projects/p1/leads/lead-ops/retry', method: 'POST', body: {} }]);
});

test('N-lead project switches channels and wakes dormant lead', async () => {
  const calls: Call[] = [];
  const leads: ProjectLead[] = [
    makeLead({ id: 'lead-ops', name: '告警值守', state: 'active', active_tasks: 1 }),
    makeLead({ id: 'lead-old', name: '历史迁移', state: 'dormant', dormant_at: '2026-11-15T00:00:00.000Z', active_tasks: 0 }),
  ];

  const { user } = open('#/projects/p1', projectBaseHandler(leads, (call) => {
    calls.push(call);
    if (call.method === 'POST' && call.path === '/api/projects/p1/leads/lead-old/activate') {
      leads[1] = { ...leads[1]!, state: 'active', dormant_at: null };
      return { lead: leads[1] };
    }
    return undefined;
  }));

  const bar = await screen.findByRole('tablist', { name: '项目对话频道切换' });
  expect(within(bar).getByRole('tab', { name: /总负责人/ })).toHaveAttribute('aria-selected', 'true');
  expect(await screen.findByText('项目全局规划')).toBeInTheDocument();

  // Switch to active Domain Lead "告警值守".
  await user.click(within(bar).getByRole('tab', { name: /告警值守/ }));
  expect(await screen.findByText('排查集群报警')).toBeInTheDocument();
  expect(within(bar).getByRole('tab', { name: /告警值守/ })).toHaveAttribute('aria-selected', 'true');

  // Switch to dormant lead via dormant dropdown menu and click wake button.
  await user.click(within(bar).getByRole('button', { name: /休眠/ }));
  await user.click(await screen.findByRole('menuitem', { name: /历史迁移/ }));
  const wakeBtn = await screen.findByRole('button', { name: '立即唤醒' });
  await user.click(wakeBtn);

  await waitFor(() => {
    expect(calls.some((c) => c.method === 'POST' && c.path === '/api/projects/p1/leads/lead-old/activate')).toBe(true);
  });
});

test('Decision Board shows project · lead badge and triggers one-click revoke-merge on emergent advisory cards', async () => {
  const calls: Call[] = [];
  let approvals: Approval[] = [
    {
      id: 'dec-emergent',
      task_id: null,
      task_title: '已自主成立分管负责人：告警值守',
      project_id: 'p1',
      project_name: '核心平台',
      lead_id: 'lead-ops',
      lead_name: '告警值守',
      action: { kind: 'emergent_lead_created', lead_id: 'lead-ops', lead_name: '告警值守' },
      state: 'answered',
      mode: 'advisory',
      default_answers: ['保留该分管负责人'],
      auto_proceed_at: null,
      auto_proceeded_at: null,
      questions: [{ question: '已自主成立分管负责人「告警值守」，是否保留？', options: ['保留该分管负责人', '撤回并归并回项目总负责人'], recommend: 0 }],
      answers: ['保留该分管负责人'],
      answered_by: 'router',
      answered_via: 'advisory',
      decided_at: '2026-11-30T09:00:00.000Z',
      prior_answers: null,
      prior_answered_by: null,
      prior_answered_via: null,
      reviewed_at: null,
      reviewed_by: null,
      next_step: null,
      created_at: '2026-11-30T09:00:00.000Z',
    },
  ];

  const { user } = open('#/decisions', (call) => {
    calls.push(call);
    if (call.method === 'GET' && call.path === '/api/state') return IDLE_STATE;
    if (call.method === 'GET' && call.path === '/api/projects') return { projects: [PROJECT] };
    if (call.method === 'GET' && call.path === '/api/approvals') return { approvals };
    if (call.method === 'POST' && call.path === '/api/projects/p1/leads/lead-ops/revoke-merge') {
      approvals = [{ ...approvals[0]!, reviewed_at: '2026-11-30T09:05:00.000Z', reviewed_by: 'console' }];
      return { lead: makeLead({ state: 'retired' }), migrated_tasks: 0, migrated_messages: 0, unbound_triggers: 0, unbound_inbound: 0 };
    }
    return undefined;
  });

  const list = await screen.findByRole('listbox', { name: '决策索引列表' });
  expect(within(list).getByRole('option')).toHaveTextContent('核心平台 · 告警值守');

  const revokeBtn = await screen.findByRole('button', { name: /撤回并归并/ });
  await user.click(revokeBtn);

  await waitFor(() => {
    expect(calls.some((c) => c.method === 'POST' && c.path === '/api/projects/p1/leads/lead-ops/revoke-merge')).toBe(true);
  });
});

test('Project Settings Router tab renders Domain Leads panel and creates a new lead', async () => {
  const calls: Call[] = [];
  const leads: ProjectLead[] = [];

  const { user } = open('#/projects/p1/settings', projectBaseHandler(leads, (call) => {
    calls.push(call);
    if (call.method === 'POST' && call.path === '/api/projects/p1/leads') {
      const body = call.body as { name: string; charter: string };
      const created = makeLead({ id: 'lead-new', name: body.name, charter: body.charter });
      leads.push(created);
      return { lead: created };
    }
    return undefined;
  }));

  const article = await screen.findByRole('article', { name: '项目 核心平台' });
  await user.click(within(article).getByRole('tab', { name: '负责人与权限' }));

  const addBtn = await within(article).findByRole('button', { name: /新建分管负责人/ });
  await user.click(addBtn);

  const dialog = await screen.findByRole('dialog');
  expect(within(dialog).queryByText('节点本地权限')).toBeNull();
  await user.type(within(dialog).getByPlaceholderText(/告警值守/), '量化研究');
  await user.type(within(dialog).getByPlaceholderText(/明确负责哪些范围/), '负责因子回测与集群实验');

  // Switch from inherited project grants to custom per-lead grants and grant "并入主线" only for this lead.
  await user.click(within(dialog).getByRole('radio', { name: '自定义本分管授权' }));
  await user.click(within(dialog).getByRole('switch', { name: '并入主线' }));
  await user.click(within(dialog).getByRole('button', { name: '保存' }));

  await waitFor(() => {
    const postCall = calls.find((c) => c.method === 'POST' && c.path === '/api/projects/p1/leads');
    expect(postCall).toBeDefined();
    expect(postCall!.body).toMatchObject({
      name: '量化研究',
      charter: '负责因子回测与集群实验',
      grants_override: ['accept', 'integrate'],
    });
    expect(postCall!.body).not.toHaveProperty('local_access');
  });
});

test('Team Presence Strip surfaces running workers, thinking/inbox backlog, idle/offline states, and Lead Identity Strip', async () => {
  const leads: ProjectLead[] = [
    makeLead({
      id: 'lead-run',
      name: '线上数据服务',
      charter: '负责全站数据字典与周期对账',
      running_tasks: 2,
      active_tasks: 2,
      open_decisions: 1,
      effective_grants: ['accept'],
      running_titles: ['全站采样排查'],
    }),
    makeLead({
      id: 'lead-think',
      name: '集群运维',
      charter: '负责集群平台维护',
      busy: 'msg-1',
      busy_since: new Date(Date.now() - 125_000).toISOString(),
      pending_messages: 2,
      effective_grants: ['accept', 'integrate'],
    }),
    makeLead({
      id: 'lead-off',
      name: '量化内核',
      placement_mode: 'machine',
      placement_machines: ['ws-1'],
      offline_reason: '托管机器离线（ws-1）',
    }),
  ];

  const { user } = open('#/projects/p1', projectBaseHandler(leads));
  const tablist = await screen.findByRole('tablist', { name: '项目对话频道切换' });
  const runTab = within(tablist).getByRole('tab', { name: /线上数据服务/ });
  expect(runTab).toHaveAttribute('data-presence', 'running');
  expect(runTab).toHaveTextContent('2 运行中');
  expect(runTab).toHaveTextContent('1 待拍板');

  const thinkTab = within(tablist).getByRole('tab', { name: /集群运维/ });
  expect(thinkTab).toHaveAttribute('data-presence', 'thinking');
  expect(thinkTab).toHaveTextContent(/思考中/);
  expect(thinkTab).toHaveTextContent('2 待消费');

  const offTab = within(tablist).getByRole('tab', { name: /量化内核/ });
  expect(offTab).toHaveAttribute('data-presence', 'offline');
  expect(offTab).toHaveTextContent('托管离线');

  await user.click(runTab);
  const strip = await waitFor(() => {
    const el = document.querySelector('[data-slot="lead-identity-strip"]');
    expect(el).not.toBeNull();
    return el as HTMLElement;
  });
  expect(within(strip).getByText('负责全站数据字典与周期对账')).toBeInTheDocument();
  expect(within(strip).getByText(/交付授权：验收/)).toBeInTheDocument();
});

test('switching leads keeps a disabled composer in place, withholds it for read-only, and releases a send acknowledged off-tab', async () => {
  const base = projectBaseHandler([makeLead(), makeLead({ id: 'lead-old', name: '历史迁移' })]);
  const root = deferred();
  const readonly = deferred();
  const ack = deferred();
  let posts = 0;
  const sentRow = {
    id: 'sent', direction: 'in', channel: 'console', external_id: 'sent-external', text: '给告警值守的新消息',
    state: 'received', segment_id: null, project_id: 'p1', lead_id: 'lead-ops',
  };
  let served = false;
  const { user, calls } = open('#/projects/p1?lead=lead-ops', (call) => {
    if (call.path === '/api/projects/p1/conversation' && !served) return root.promise;
    if (call.path === '/api/projects/p1/conversation?lead=lead-old') return readonly.promise;
    if (call.path === '/api/messages' && call.method === 'POST') return posts++ === 0 ? ack.promise : { id: 'next' };
    return base(call);
  });
  await screen.findByText('排查集群报警');
  const box = () => screen.getByRole('textbox', { name: '给负责人发消息' });
  const input = box();
  await user.type(input, '给告警值守的新消息{Enter}');
  expect(input).toHaveAttribute('readonly');
  await user.click(screen.getByRole('tab', { name: /总负责人/ }));
  expect(box()).toBe(input);
  expect(input).toBeDisabled();
  expect(input).toHaveValue('');
  await act(async () => { ack.resolve({ id: 'sent' }); });
  served = true;
  await act(async () => { root.resolve(base({ path: '/api/projects/p1/conversation', method: 'GET', body: undefined })); });
  await screen.findByText('项目全局规划');
  await user.click(screen.getByRole('tab', { name: /告警值守/ }));
  expect(box()).toBe(input);
  expect(input).toBeEnabled();
  expect(input).not.toHaveAttribute('readonly');
  expect(await screen.findByText(sentRow.text)).toBeInTheDocument();
  await act(async () => { shellStream().emit('message', sentRow); });
  expect(screen.getAllByText(sentRow.text)).toHaveLength(1);
  await user.type(input, '下一条{Enter}');
  expect(calls.filter((call) => call.path === '/api/messages')).toHaveLength(2);

  await user.click(screen.getByRole('tab', { name: /历史迁移/ }));
  expect(box()).toBe(input);
  expect(input).toBeDisabled();
  await act(async () => {
    readonly.resolve({
      ...base({ path: '/api/projects/p1/conversation?lead=lead-old', method: 'GET', body: undefined }) as object,
      writable: false,
    });
  });
  await waitFor(() => expect(input).not.toBeInTheDocument());
});
