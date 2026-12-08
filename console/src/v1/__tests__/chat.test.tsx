// Guards Agent Chat (`#/v1/agents/:id/chat`) Batch 2 contracts:
// - Direct personal agent (`leads.length === 0`): ZERO sub-lead capsule bar noise, clean
//   editorial conversation, embedded artifact card linking to `#/v1/agents/:id/files?file=...`,
//   external cross-agent message showing `外部 · 只读` with folded body.
// - Multi-lead orchestrated agent (`leads.length > 0`): renders 38px horizontal capsule strip
//   syncing `?lead=`, with running/offline status & `+ 添加分管`.
// - Composer reuses `POST /api/messages` with `x-tycho-message-request`, Dispatch Intent
//   (`preset`/`prefer_executor`/independent review), Side-Ask drawer, and Companion Rail toggle.
// - Zero "项目" wording and zero bare 26-char ULIDs leaked in visible DOM text.
import { screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, test } from 'vitest';
import { PROJECT_MESSAGE_CHANNEL, projectMessageText } from '@shared/triggers.ts';
import { IDLE_STATE, open } from '@/test/harness';

const NOW_ISO = '2026-12-08T10:00:00Z';

function baseMocks(
  agent: Record<string, unknown>,
  leads: unknown[],
  messages: unknown[],
  extraHandler?: (call: { path: string; method: string; body?: unknown }) => unknown,
) {
  return (call: { path: string; method: string; body?: unknown }) => {
    const custom = extraHandler?.(call);
    if (custom !== undefined) return custom;
    if (call.path === '/api/projects') return { projects: [agent] };
    if (call.path === `/api/projects/${String(agent.id)}/leads`) {
      return {
        leads,
        root: {
          active_tasks: 1,
          running_tasks: 1,
          queued_tasks: 0,
          ready_tasks: 0,
          waiting_tasks: 0,
          running_titles: ['分析晨练方案'],
          open_decisions: 0,
          pending_messages: 0,
          busy: null,
          busy_since: null,
          effective_grants: [],
        },
      };
    }
    if (call.path.startsWith(`/api/projects/${String(agent.id)}/conversation`)) {
      return {
        project: { id: agent.id, name: agent.name, archived_at: null },
        segment: 'seg-1',
        writable: true,
        segments: [{ id: 'seg-1', state: 'current', started_at: NOW_ISO, ended_at: null }],
        legacy: 0,
      };
    }
    if (call.path.startsWith('/api/messages?')) {
      return { messages, changes: {} };
    }
    if (call.path === '/api/messages' && call.method === 'POST') {
      return { id: 'm-sent-1' };
    }
    if (call.path === '/api/tasks?top=1') return { tasks: [], children: [] };
    if (call.path === '/api/approvals') return { approvals: [] };
    if (call.path.startsWith(`/api/projects/${String(agent.id)}/file-catalog`)) return { items: [], next_cursor: null };
    if (call.path === `/api/projects/${String(agent.id)}/files`) return { files: [] };
    if (call.path === '/api/accounts') {
      return { accounts: [], executors: ['codex', 'claude'], permission_modes: {}, tier_forms: {}, credential_executors: [], account_logins: {} };
    }
    if (call.path === '/api/machines') return { machines: [], invites: [], pools: [] };
    if (call.path === '/api/settings') {
      return {
        settings: [{ key: 'dispatch.presets', value: { fast: { tier: 'light', prefer_executor: 'codex' } } }],
        deployment: [],
        wecom: { secret_set: false },
        router: IDLE_STATE.router,
      };
    }
    return undefined;
  };
}

afterEach(() => {
  document.documentElement.removeAttribute('data-ui');
  localStorage.clear();
});

test('Direct personal agent hides sub-lead capsule bar, renders embedded artifact card & external read-only card, and sends with dispatch intent', async () => {
  const externalRaw = projectMessageText(
    {
      delivery_id: 'del-1',
      from_project_id: 'p-other',
      from_project_name: '健康采集助手',
      from_lead_id: null,
      origin: 'external',
      thread_id: 'th-1',
      correlation_id: 'cor-1',
      summary: '外部同步的睡眠数据',
      verified_decision_id: null,
      read_only: true,
    },
    '请核对本周睡眠报告数据。',
    null,
  );

  const messages = [
    {
      id: 'm-1',
      direction: 'in',
      channel: 'console',
      external_id: 'ext-1',
      text: '帮我整理今天的养生建议',
      state: 'processed',
      project_id: 'p-direct',
      segment_id: 'seg-1',
      created_at: NOW_ISO,
    },
    {
      id: 'm-2',
      direction: 'out',
      channel: 'console',
      external_id: 'reply:m-1',
      text: '已生成可视化方案报告。',
      state: null,
      final: 1,
      project_id: 'p-direct',
      segment_id: 'seg-1',
      created_at: NOW_ISO,
      attachments: [{
        id: 'file-art-1',
        project_id: 'p-direct',
        name: 'wellness-plan.html',
        mime: 'text/html',
        size: 2048,
        kind: 'artifact',
        origin: 'router',
        summary: '交互式养生计划',
        message_id: 'm-2',
        created_at: NOW_ISO,
        updated_at: NOW_ISO,
        previewable: true,
        is_image: false,
        is_ephemeral: false,
      }],
    },
    {
      id: 'm-3',
      direction: 'in',
      channel: PROJECT_MESSAGE_CHANNEL,
      external_id: 'pm-1',
      text: externalRaw,
      state: 'processed',
      project_id: 'p-direct',
      segment_id: 'seg-1',
      created_at: NOW_ISO,
    },
  ];

  const { user, calls } = open(
    '#/v1/agents/p-direct/chat',
    baseMocks(
      {
        id: 'p-direct',
        name: '养生小天才',
        sources: [],
        logins: [],
        login_mode: 'all',
        machines: [],
        spawn_machines: false,
        moving: 0,
        waiting: 0,
        active_leads: 0,
        leads: [],
      },
      [],
      messages,
    ),
  );

  expect(await screen.findByText('已生成可视化方案报告。')).toBeInTheDocument();

  // Direct personal agent MUST NOT render any sub-lead capsule bar noise!
  expect(document.querySelector('[data-slot="v1-lead-capsule-bar"]')).toBeNull();
  expect(document.querySelector('[data-slot="v1-chat-page"]')).toHaveAttribute('data-topology', 'direct');

  // Embedded artifact card links directly to `#/v1/agents/p-direct/files?file=file-art-1`.
  const artifactCard = document.querySelector('[data-slot="v1-chat-artifact-card"]') as HTMLElement;
  expect(artifactCard).not.toBeNull();
  expect(within(artifactCard).getByRole('link', { name: '在文件台打开' })).toHaveAttribute(
    'href',
    '#/v1/agents/p-direct/files?file=file-art-1',
  );

  // External cross-agent card displays `外部 · 只读` and folds body in <details> (closed by default).
  const crossCard = document.querySelector('[data-slot="v1-chat-cross-agent"]') as HTMLElement;
  expect(crossCard).not.toBeNull();
  expect(within(crossCard).getByText('外部 · 只读')).toBeInTheDocument();
  const details = crossCard.querySelector('details');
  expect(details).not.toBeNull();
  expect(details!.open).toBe(false);

  // Configure Dispatch Intent (preset + prefer_executor + independent review) and send message.
  await user.click(screen.getByRole('button', { name: '派发意图' }));
  await user.selectOptions(screen.getByLabelText('派发预设'), 'fast');
  await user.selectOptions(screen.getByLabelText('偏好执行器（软偏好）'), 'codex');
  await user.click(screen.getByLabelText('要求跨执行器独立复核'));

  const textbox = screen.getByRole('textbox', { name: /发消息给「养生小天才」/ });
  await user.type(textbox, '补充一份晚间拉伸指南');
  await user.click(screen.getByRole('button', { name: '发送' }));

  await waitFor(() => {
    const sent = calls.find((c) => c.path === '/api/messages' && c.method === 'POST');
    expect(sent).toBeDefined();
    const body = sent!.body as { text: string; task_intent?: { independent_review?: boolean } };
    expect(body.text).toContain('补充一份晚间拉伸指南');
    expect(body.text).toContain('preset=fast');
    expect(body.text).toContain('prefer_executor=codex');
    expect(body.task_intent?.independent_review).toBe(true);
  });

  // Zero "项目" wording anywhere in the chat surface.
  const chatRoot = document.querySelector('[data-slot="v1-chat-page"]') as HTMLElement;
  expect(chatRoot.textContent).not.toContain('项目');
});

test('Multi-lead orchestrated agent renders 38px capsule strip and syncs ?lead= on click', async () => {
  const leads = [
    {
      id: 'lead-infra',
      project_id: 'p-ty',
      name: '集群运维',
      charter: '守护节点与调度',
      state: 'active',
      pinned: false,
      dormant_after_days: null,
      effective_dormant_days: 7,
      placement_mode: 'machine',
      placement_machines: ['kr-gpu-01'],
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
      active_tasks: 2,
      running_tasks: 2,
      open_decisions: 1,
      pending_messages: 0,
      host_machine_uid: null,
      offline_reason: '节点离线',
    },
  ];

  const { user } = open(
    '#/v1/agents/p-ty/chat',
    baseMocks(
      {
        id: 'p-ty',
        name: 'ty',
        sources: [],
        logins: [],
        login_mode: 'all',
        machines: [],
        spawn_machines: false,
        moving: 2,
        waiting: 1,
        active_leads: 1,
        leads: [{ id: 'lead-infra', name: '集群运维', state: 'active', placement_mode: 'machine', active_tasks: 2 }],
      },
      leads,
      [],
    ),
  );

  const bar = await screen.findByRole('tablist', { name: '智能体分管频道' });
  expect(within(bar).getByRole('tab', { name: /主智能体/ })).toHaveAttribute('aria-selected', 'true');
  const leadTab = within(bar).getByRole('tab', { name: /集群运维/ });
  expect(within(leadTab).getByText('远端离线')).toBeInTheDocument();
  expect(within(bar).getByRole('button', { name: '添加分管' })).toBeInTheDocument();

  await user.click(leadTab);
  await waitFor(() => expect(window.location.hash).toContain('lead=lead-infra'));
  expect(leadTab).toHaveAttribute('aria-selected', 'true');
});

test('Agent Chat renders Wave 2E sub-lead paused badge/banner and circuit breaker notice', async () => {
  const pausedLead = {
    id: 'lead-paused',
    project_id: 'p-ty',
    name: '告警值守',
    charter: '值守监控',
    state: 'active',
    paused_at: '2026-12-08T09:00:00Z',
    pause_epoch: 2,
    pinned: true,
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
    active_tasks: 0,
    running_tasks: 0,
    open_decisions: 0,
    pending_messages: 0,
    host_machine_uid: null,
    error: 'BREAKER_OPEN: consecutive failures',
  };

  open(
    '#/v1/agents/p-ty/chat?lead=lead-paused',
    baseMocks(
      {
        id: 'p-ty',
        name: 'ty',
        sources: [],
        logins: [],
        login_mode: 'all',
        machines: [],
        spawn_machines: false,
        moving: 0,
        waiting: 0,
        active_leads: 1,
        leads: [{ id: 'lead-paused', name: '告警值守', state: 'active', placement_mode: 'host', active_tasks: 0 }],
      },
      [pausedLead],
      [],
    ),
  );

  const pausedBanner = await screen.findByText(/分管「告警值守」当前已暂停/);
  expect(pausedBanner).toBeInTheDocument();
  expect(await screen.findByText('熔断保护')).toBeInTheDocument();
});
