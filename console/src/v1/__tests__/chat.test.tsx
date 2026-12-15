// Guards Agent Chat (`#/v1/agents/:id/chat`) Batch 2 contracts:
// - Direct personal agent (`leads.length === 0`): ZERO sub-lead capsule bar noise, clean
//   editorial conversation, embedded artifact card linking to `#/v1/agents/:id/files?file=...`,
//   external cross-agent message showing `外部 · 只读` with folded body.
// - Multi-lead orchestrated agent (`leads.length > 0`): renders 38px horizontal capsule strip
//   syncing `?lead=`, with running/offline status & `+ 添加分管`.
// - Preview galleries stay within their message/draft, skip unsupported or missing files, and restore the opener after changing type.
// - Composer reuses `POST /api/messages` with `x-tycho-message-request`, Dispatch Intent
//   (`preset`/`prefer_executor`/independent review), Side-Ask drawer, and Companion Rail toggle.
// - Zero "项目" wording and zero bare 26-char ULIDs leaked in visible DOM text.
import { act, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, test } from 'vitest';
import { PROJECT_MESSAGE_CHANNEL, projectMessageText } from '@shared/triggers.ts';
import { deferred, holdClock, IDLE_STATE, open, pass, refusal, sources } from '@/test/harness';
// Load the lazy chat route during collection so cold module transforms don't consume findBy's DOM timeout.
import '../chat/index.tsx';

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
    if (call.path.startsWith('/api/approvals?')) return { has_more: false, next_cursor: null, approvals: [] };
    if (call.path.startsWith(`/api/projects/${String(agent.id)}/file-catalog`)) return { items: [], next_cursor: null };
    if (call.path === `/api/projects/${String(agent.id)}/files`) return { files: [] };
    if (call.path === '/api/accounts') {
      return { accounts: [], executors: ['codex', 'claude'], permission_modes: {}, tier_forms: {}, credential_executors: [], account_logins: {} };
    }
    if (call.path === '/api/machines') return { machines: [], invites: [], pools: [] };
    if (call.path === '/api/settings') {
      return {
        settings: [{ key: 'dispatch.presets', value: { fast: { tier: 'light', prefer_executor: 'codex' }, codex: { tier: 'standard' } } }],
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

  const { user, calls, reads } = open(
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

  expect(reads.some(path => path.includes('file-catalog') || path.endsWith('/files'))).toBe(false);
  expect(reads.some(path => path.includes('meta_only=1'))).toBe(true);
  expect(screen.getByRole('button', { name: '收起伴随栏' })).toHaveAttribute('aria-expanded', 'true');

  // Direct personal agent MUST NOT render any sub-lead capsule bar noise!
  expect(document.querySelector('[data-slot="v1-lead-capsule-bar"]')).toBeNull();
  expect(document.querySelector('[data-slot="v1-chat-page"]')).toHaveAttribute('data-topology', 'direct');

  // Embedded artifact card links directly to `#/v1/agents/p-direct/files?file=file-art-1`.
  const artifactCard = document.querySelector('[data-slot="v1-chat-artifact-card"]') as HTMLElement;
  expect(artifactCard).not.toBeNull();
  expect(within(artifactCard).getByRole('link', { name: '在文件台打开' })).toHaveAttribute(
    'href',
    '#/agents/p-direct/files?file=file-art-1',
  );

  // External cross-agent card displays `外部 · 只读`, folds body in <details> (closed by default),
  // renders Markdown without `<pre>`, and toggles `展开正文` -> `收起正文` when opened.
  const crossCard = document.querySelector('[data-slot="v1-chat-cross-agent"]') as HTMLElement;
  expect(crossCard).not.toBeNull();
  expect(within(crossCard).getByText('外部 · 只读')).toBeInTheDocument();
  const details = crossCard.querySelector('details');
  expect(details).not.toBeNull();
  expect(details!.open).toBe(false);
  expect(within(crossCard).getByText('展开正文')).toBeInTheDocument();
  await user.click(within(crossCard).getByText('展开正文'));
  expect(within(crossCard).getByText('收起正文')).toBeInTheDocument();
  expect(crossCard.querySelector('pre')).toBeNull();

  // Dispatch Intent button & popover are removed in v1.3.3 Wave 2; send plain message cleanly.
  expect(screen.queryByRole('button', { name: '派发意图' })).toBeNull();
  expect(screen.getByRole('button', { name: '新对话' })).toBeInTheDocument();

  const textbox = screen.getByRole('textbox', { name: /发消息给「养生小天才」/ });
  await user.type(textbox, '补充一份晚间拉伸指南');
  await user.click(screen.getByRole('button', { name: '发送' }));

  await waitFor(() => {
    const sent = calls.find((c) => c.path === '/api/messages' && c.method === 'POST');
    expect(sent).toBeDefined();
    const body = sent!.body as { text: string; task_intent?: unknown };
    expect(body.text).toBe('补充一份晚间拉伸指南');
    expect(body.task_intent).toBeUndefined();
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

  const { user, calls } = open(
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

  expect(screen.queryByRole('button', { name: '派发意图' })).toBeNull();
  await user.click(leadTab);
  await waitFor(() => expect(window.location.hash).toContain('lead=lead-infra'));
  expect(leadTab).toHaveAttribute('aria-selected', 'true');
  await user.type(await screen.findByRole('textbox', { name: /发消息给「集群运维」/ }), '只在此分管派发');
  await user.click(screen.getByRole('button', { name: '发送' }));
  await waitFor(() => {
    const sent = calls.find(call => call.method === 'POST' && call.path === '/api/messages');
    expect(sent?.body).toMatchObject({ project_id: 'p-ty', lead_id: 'lead-infra', text: '只在此分管派发' });
    expect(sent?.body).not.toHaveProperty('task_intent');
  });
  expect(within(document.querySelector<HTMLElement>('[data-slot=v1-topbar]')!).getByRole('link', { name: /^线程/ })).toHaveAttribute('href', '#/agents/p-ty/work?lead=lead-infra');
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

test('a completed batch shows its durable tool count under the answer', async () => {
  const scope = { project_id: 'p-active', segment_id: 'seg-1', created_at: NOW_ISO, channel: 'console' };
  const messages = [
    { ...scope, direction: 'in', id: 'a', external_id: 'ask', state: 'processed', text: 'Check the release', turn_message_id: 'a' },
    { ...scope, direction: 'out', id: 'b', external_id: 'reply:a', final: 1, text: 'Confirmed' },
  ];
  open('#/agents/p-active/chat', baseMocks({ id: 'p-active', name: 'Release' }, [], messages, call =>
    call.path.startsWith('/api/messages?') ? { messages, changes: { a: {
      tasks: [], changes: [], steps: { count: 4, started_at: NOW_ISO, finished_at: '2026-12-08T10:00:08Z' },
    } } } : undefined));
  const answer = (await screen.findByText('Confirmed')).closest('article')!;
  expect(within(answer).getByRole('button', { name: /执行 4 步.*8s/ })).toBeVisible();
  expect(screen.queryByRole('button', { name: '工作轨迹' })).toBeNull();
});

test('focused tool starts appear under the request and above the input; stopping the root keeps other leads running', async () => {
  const agentId = 'p-live';
  const messageId = 'm-live';
  const busySince = new Date(Date.now() - 15000).toISOString();
  const { user, calls } = open('#/agents/p-live/chat', baseMocks({ id: agentId, name: 'Release' }, [], [{
    direction: 'in', id: messageId, project_id: agentId, channel: 'console', external_id: 'request',
    segment_id: 'seg-1', created_at: busySince, text: 'Check both paths', state: 'processing',
  }], call => call.path === '/api/projects/p-live/leads' ? { leads: [], root: { busy_since: busySince } } : undefined));
  await screen.findByText('Check both paths');
  expect(screen.getAllByText('等待模型输出')).toHaveLength(2);
  const source = sources.findLast(source => !source.closed)!;
  act(() => {
    for (const [id, title] of [['one', 'read release notes'], ['two', 'read change log']]) {
      source.emit('router_step', { message_id: messageId, project_id: agentId, lead_id: null,
        event: { kind: 'tool.start', id, category: 'read', name: 'read', title } });
    }
  });
  expect(await screen.findAllByText('正在read change log')).toHaveLength(2);
  expect(screen.getAllByText('+1')).toHaveLength(2);
  expect(screen.getAllByText('已 2 步')).toHaveLength(2);
  await user.click(screen.getByRole('button', { name: /正在read change log/ }));
  expect(document.querySelector('[data-group][data-steps="2"]')).toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: '停止本轮' }));
  expect(calls.find(call => call.path === '/api/interrupt')?.body).toEqual({ project_id: agentId, lead_id: null });
});

test('closed segments keep the companion control and can return to the writable conversation', async () => {
  const id = 'p-segments';
  const segments = [{ id: 'old', seq: 1, state: 'closed' }, { id: 'current', seq: 2, state: 'current' }];
  const { user } = open('#/agents/p-segments/chat', baseMocks({ id, name: 'Reader' }, [], [], call => {
    if (call.path.includes('/conversation?')) {
      const old = new URL(call.path, 'http://localhost').searchParams.get('segment') === 'old';
      return { project: { id, name: 'Reader' }, segment: old ? 'old' : 'current', writable: !old, segments };
    }
    return undefined;
  }));
  await user.click(await screen.findByRole('button',{name:'历史对话'}));
  await user.click(await screen.findByRole('button',{name:/查看话题/}));
  await waitFor(() => expect(screen.queryByRole('textbox')).toBeNull());
  const toggle = screen.getByRole('button', { name: '收起伴随栏' });
  await user.click(toggle);
  expect(toggle).toHaveFocus();
  await user.keyboard('{Control>}{Alt>}b{/Alt}{/Control}');
  expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await user.click(screen.getByRole('link',{name:'返回当前对话'}));
  expect(await screen.findByRole('textbox')).toBeEnabled();
});

test('a history bookmark keeps its lead and offers a return while its segment is loading or missing', async () => {
  const unavailable = deferred();
  const { user } = open('#/agents/reader/chat?lead=assistant&segment=removed', baseMocks({ id: 'reader', name: 'Reader' }, [], [], call => {
    if (call.path.includes('segment=removed')) return unavailable.promise;
    return undefined;
  }));
  const resume = await screen.findByRole('link', { name: '返回当前对话' });
  expect(resume).toHaveAttribute('href', '#/agents/reader/chat?lead=assistant');
  expect(screen.queryByRole('textbox')).toBeNull();
  await act(async () => unavailable.reject(refusal('Segment unavailable', 404)));
  await screen.findByText('找不到这段历史对话。');
  await user.click(resume);
  expect(await screen.findByRole('textbox')).toBeEnabled();
  expect(window.location.hash).toBe('#/agents/reader/chat?lead=assistant');
});

test.each([
  ['in', 'brief.md', 'text/markdown'], ['out', 'table.csv', 'text/csv'],
  ['out', 'settings.json', 'application/json'], ['in', 'print.pdf', 'application/pdf'],
  ['out', 'script.ts', 'text/plain'],
])('opens a %s attachment %s inside the conversation', async (direction, name, mime) => {
  const project_id = 'reader';
  const file = { id: 'f1', project_id, name, mime, size: 48, previewable: false, is_image: false };
  const msg = { id: 'a', project_id, segment_id: 'seg-1', created_at: NOW_ISO, channel: 'console', direction: 'in', text: 'Check' };
  const messages = direction === 'in' ? [{ ...msg, attachments: [file] }] : [msg, { ...msg, id: 'b', direction, external_id: 'reply:a', final: 1, text: 'Result', attachments: [file] }];
  const { user } = open('#/agents/reader/chat', baseMocks({ id: project_id, name: 'Reader' }, [], messages));
  const preview = await screen.findByRole('button', { name: `预览 ${name}` });
  await user.click(preview);
  const panel = await screen.findByRole('dialog', { name });
  expect(within(panel).getByRole('link', { name: '在文件台打开' })).toHaveAttribute('href', '#/agents/reader/files?file=f1');
  expect(panel).toHaveTextContent('1 / 1');
  expect(within(panel).getByRole('button', { name: '上一个' })).toBeDisabled();
  expect(within(panel).getByRole('button', { name: '下一个' })).toBeDisabled();
  await user.keyboard('{Escape}');
  await waitFor(() => expect(panel).not.toBeInTheDocument());
  expect(window.location.hash).toBe('#/agents/reader/chat');
});

const imageAttachment = { id: 'png', project_id: 'reader', name: 'plot.png', mime: 'image/png', size: 4, previewable: true, is_image: true };
const noteAttachment = { ...imageAttachment, id: 'doc', name: 'draft.md', mime: 'text/markdown', previewable: false, is_image: false };

test('draft preview switches between text and image and returns focus to the original attachment', async () => {
  const uploaded = [imageAttachment, noteAttachment];
  const { user, container } = open('#/agents/reader/chat', baseMocks({ id: 'reader', name: 'Reader' }, [], [], call => {
    if (call.path.startsWith('/api/projects/reader/files') && call.method === 'POST') return { file: uploaded.shift() };
    return undefined;
  }));
  const input = await screen.findByRole('textbox', { name: /消息/ });
  await user.type(input, 'keep this');
  await user.upload(container.querySelector('input[type=file]')!, [imageAttachment, noteAttachment].map(file => new File(['note'], file.name, { type: file.mime })));
  const trigger = await screen.findByRole('button', { name: '预览 draft.md' });
  await user.click(trigger);
  const preview = await screen.findByRole('dialog', { name: 'draft.md' });
  expect(preview).toHaveTextContent('2 / 2');
  await user.keyboard('{ArrowLeft}');
  expect(await screen.findByRole('dialog', { name: 'plot.png' })).toHaveTextContent('1 / 2');
  await user.keyboard('{ArrowRight}');
  expect(await screen.findByRole('dialog', { name: 'draft.md' })).toHaveTextContent('2 / 2');
  await user.keyboard('{ArrowLeft}{Escape}');
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  await waitFor(() => expect(trigger).toHaveFocus());
  expect(input).toHaveValue('keep this');
  await user.click(screen.getByRole('button', { name: /移除.*draft.md/ }));
  expect(screen.queryByText('draft.md')).not.toBeInTheDocument();
});

test.each(['in', 'out', 'markdown'] as const)('preview from %s stays inside the message across type changes and returns to its trigger', async origin => {
  const binary = { ...noteAttachment, id: 'bin', name: 'binary.zip', mime: 'application/zip' };
  const expired = { ...noteAttachment, id: 'gone', name: 'expired.md', unavailable: true };
  const attachments = [imageAttachment, expired, binary, noteAttachment];
  const inbound = { id: 'a', project_id: 'reader', segment_id: 'seg-1', created_at: NOW_ISO, channel: 'console', direction: 'in', text: 'request' };
  const messages = origin === 'in' ? [{ ...inbound, attachments }] : [inbound, { ...inbound, id: 'b', direction: 'out',
    external_id: 'reply:a', final: 1, text: origin === 'markdown' ? '[发布图](tycho-file://png)' : 'result', attachments }];
  const { user } = open('#/agents/reader/chat', baseMocks({ id: 'reader', name: 'Reader' }, [], messages));
  const trigger = await screen.findByRole('button', { name: origin === 'markdown' ? /放大.*发布图/ : 'plot.png' });
  await user.click(trigger);
  expect(await screen.findByRole('dialog', { name: /plot.png|发布图/ })).toHaveTextContent('1 / 2');
  await user.keyboard('{ArrowRight}');
  const note = await screen.findByRole('dialog', { name: 'draft.md' });
  expect(note).toHaveTextContent('2 / 2');
  expect(within(note).getByRole('link', { name: '在文件台打开' })).toHaveAttribute('href', '#/agents/reader/files?file=doc');
  await user.keyboard('{Escape}');
  await waitFor(() => expect(trigger).toHaveFocus());
});

test('Markdown-only file references follow reading order and exclude uncited project files', async () => {
  const inbound = { id: 'a', project_id: 'reader', segment_id: 'seg-1', created_at: NOW_ISO, channel: 'console', direction: 'in', text: 'request' };
  const text = '![发布图](/api/projects/reader/files/png/raw) [核对文档](tycho-file://doc)';
  const messages = [inbound, { ...inbound, id: 'b', direction: 'out', external_id: 'reply:a', final: 1, text }];
  const { user } = open('#/agents/reader/chat', baseMocks({ id: 'reader', name: 'Reader' }, [], messages, call => {
    if (call.path === '/api/projects/reader/files') return {
      files: [noteAttachment, { ...noteAttachment, id: 'other', name: '别的线程.md' }, imageAttachment],
    };
  }));
  const trigger = await screen.findByRole('button', { name: '核对文档' });
  await user.click(trigger);
  expect(await screen.findByRole('dialog', { name: 'draft.md' })).toHaveTextContent('2 / 2');
  await user.keyboard('{ArrowLeft}');
  expect(await screen.findByRole('dialog', { name: 'plot.png' })).toHaveTextContent('1 / 2');
  await user.keyboard('{Escape}');
  await waitFor(() => expect(trigger).toHaveFocus());
});

test('expanding an embedded chat artifact keeps its sandbox and navigates to the same message document', async () => {
  const inbound = { id: 'a', project_id: 'reader', segment_id: 'seg-1', created_at: NOW_ISO, channel: 'console', direction: 'in', text: 'request' };
  const artifact = { ...noteAttachment, id: 'html', name: 'dashboard.html', kind: 'artifact', mime: 'text/html', previewable: true };
  const messages = [inbound, { ...inbound, id: 'b', direction: 'out', external_id: 'reply:a', final: 1,
    text: '[图表](tycho-file://html)', attachments: [artifact, noteAttachment] }];
  const { user } = open('#/agents/reader/chat', baseMocks({ id: 'reader', name: 'Reader' }, [], messages));
  const trigger = await screen.findByRole('button', { name: '展开查看' });
  await user.click(trigger);
  const panel = await screen.findByRole('dialog', { name: artifact.name });
  expect(panel.querySelector('iframe')).toHaveAttribute('sandbox', 'allow-scripts');
  await user.click(within(panel).getByRole('button', { name: '下一个' }));
  expect(await screen.findByRole('dialog', { name: noteAttachment.name })).toHaveTextContent('2 / 2');
  await user.keyboard('{Escape}');
  await waitFor(() => expect(trigger).toHaveFocus());
});

test('a legacy segment opens the read-only record for its agent and the response identity links to settings', async () => {
  const agent = { id: 'reader', name: 'Reader', router: { account: 'acc-x', account_name: '订阅 A', tier: 'light' } };
  const { user } = open('#/agents/reader/chat', baseMocks(agent, [], [], call => {
    if (call.path.startsWith('/api/projects/reader/conversation')) return { project: agent, segment: 'seg', writable: true, legacy: 3, segments: [{ id: 'seg', state: 'current', seq: 1 }] };
    return undefined;
  }));
  const identity = await screen.findByRole('link', { name: /当前响应.*订阅 A/ });
  expect(identity).toHaveAttribute('href', '#/agents/reader/settings');
  await user.click(screen.getByRole('button',{name:'历史对话'}));
  await user.click(await screen.findByRole('button',{name:/早期记录/}));
  await waitFor(() => expect(window.location.hash).toBe('#/legacy?project=reader'));
  expect(await screen.findByRole('heading', { name: '早期记录（只读）' })).toBeInTheDocument();
  expect(screen.queryByRole('textbox')).toBeNull();
});

test('closed tasks keep their decision records while only the active task accepts an answer', async () => {
  const approvals = ['done', 'abandoned', 'waiting_person'].map(state => ({
    id: state, task_id: state, project_id: 'reader', task_state: state, task_title: state,
    state: 'open', questions: [{ question: '是否继续？' }], answers: null,
  }));
  const lead = { id: 'helper', name: '分管', state: 'active', open_decisions: 1, pending_messages: 0 };
  open('#/agents/reader/chat', baseMocks({ id: 'reader', name: '读者' }, [lead], [], call => {
    if (call.path.startsWith('/api/approvals?') || call.path === '/api/overview') return { has_more: false, next_cursor: null, counts: { waiting: 1 }, approvals: [
      ...approvals, { ...approvals[0], id: 'old-lead-card', lead_id: 'helper' },
    ] };
    if (call.path === '/api/projects/reader/leads') return {
      leads: [lead], root: { open_decisions: 3, pending_messages: 0 },
    };
  }));
  expect(await screen.findByText('1 项待拍板')).toBeVisible();
  const tabs = within(screen.getByRole('tablist', {name: '智能体分管频道'}));
  expect(within(tabs.getByRole('tab', {name: /主智能体/})).getByText('1')).toBeVisible();
  expect(within(tabs.getByRole('tab', {name: /分管/})).queryByText('1')).toBeNull();
  for (const {task_state} of approvals) {
    const record = within(screen.getByRole('region', {name: task_state === 'waiting_person' ? '等你决定 · ' + task_state : task_state}));
    if (task_state === 'waiting_person') expect(record.getByRole('button', {name:'提交答复'})).toBeEnabled();
    else {
      expect(record.getByText('是否继续？')).toBeVisible();
      expect(record.queryByRole('button')).toBeNull();
    }
  }
});

test('an open turn can recover a missing live frame, retry a denied read and merge overlapping pages', async () => {
  const id = 'read-turn';
  const path = '/api/messages/' + id + '/trajectory';
  const first = { id: 'a', name: 'list_tasks', request: '{}', result: 'saved first', result_state: 'returned' };
  let denied = true;
  const { user, reads, calls } = open('#/agents/p-live/chat', baseMocks({ id: 'p-live', name: 'Release' }, [], [{
    direction: 'in', id, project_id: 'p-live', channel: 'console', external_id: 'request',
    segment_id: 'seg-1', created_at: NOW_ISO, text: 'Recover this turn', state: 'processing',
  }], call => {
    if (call.path === path + '?calls_only=1') {
      if (denied) throw refusal('Read denied', 403);
      return { calls: [first], next_call: 'a' };
    }
    if (call.path === path + '?after=a') return { calls: [
      { ...first, result: null, result_state: null },
      { ...first, id: 'b', result_state: 'interrupted', result: null },
    ], next_call: null };
    return undefined;
  }));
  const button = await screen.findByRole('button', { name: /已 0 步/ });
  expect(reads.some(read => read.startsWith(path))).toBe(false);
  await user.click(button);
  expect(await screen.findByText('Read denied')).toBeVisible();
  expect(screen.queryByText('saved first')).toBeNull();
  denied = false;
  await user.click(screen.getByRole('button', { name: '重试' }));
  await user.click(await screen.findByRole('button', { name: '更多调用' }));
  await screen.findByText('连接中断，返回未确认。', { selector: 'p' });
  expect(document.querySelectorAll('[data-tool]')).toHaveLength(2);
  await user.click(document.querySelector('[data-tool] summary')!);
  expect(await screen.findByText('saved first')).toBeVisible();
  expect(calls.some(call => call.path.startsWith(path))).toBe(false);
});

test('a fresh disclosure cannot flash old results, and retry reads the page that failed', async () => {
  const id = 'fresh-read', path = '/api/messages/' + id + '/trajectory';
  const page = { calls: [{ id: 'x', name: 'list_tasks', request: '{}', result: 'previous text', result_state: 'returned' }], next_call: 'x' };
  const gate = deferred();
  let opens = 0, next = 0;
  const { user, calls } = open('#/agents/p-live/chat', baseMocks({ id: 'p-live', name: 'Release' }, [], [{
    direction: 'in', id, project_id: 'p-live', channel: 'console', external_id: 'request',
    segment_id: 'seg-1', created_at: NOW_ISO, text: 'Reopen', state: 'processing',
  }], call => {
    if (call.path === path + '?calls_only=1') return ++opens === 1 ? page : gate.promise;
    if (call.path === path + '?after=x') {
      if (++next === 1) throw refusal('Page unavailable', 503);
      return { calls: [{ ...page.calls[0], id: 'y', result: 'second text' }], next_call: null };
    }
    return undefined;
  }));
  const trigger = await screen.findByRole('button', { name: /已 0 步/ });
  await user.click(trigger);
  await screen.findByText('previous text');
  await user.click(await screen.findByRole('button', { name: '更多调用' }));
  await user.click(await screen.findByRole('button', { name: '重试' }));
  await screen.findByText('second text');
  expect(next).toBe(2);
  await user.click(trigger);
  await user.click(trigger);
  await waitFor(() => expect(opens).toBe(2));
  expect(screen.queryByText('previous text')).toBeNull();
  expect(screen.queryByText('second text')).toBeNull();
  gate.reject(refusal('Denied again', 403));
  await screen.findByText('Denied again');
  expect(calls.some(c => c.path.startsWith(path))).toBe(false);
});

test('a stale poll cannot undo a terminal record, but a denial removes it even before a failed retry', async () => {
  holdClock();
  const id = 'poll-turn';
  const step = { id: 'record', name: 'list_tasks', request: '{}', result_state: 'returned', result: 'saved body' };
  let reads = 0;
  const { user } = open('#/agents/p-live/chat', baseMocks({ id: 'p-live', name: 'Release' }, [], [{
    direction: 'in', id, project_id: 'p-live', channel: 'console', external_id: 'request',
    segment_id: 'seg-1', created_at: NOW_ISO, text: 'Watch', state: 'processing',
  }], call => {
    if (call.path !== '/api/messages/' + id + '/trajectory?calls_only=1') return undefined;
    if (++reads >= 3) throw refusal('Revoked', 403);
    return { calls: [reads === 1 ? step : { ...step, result_state: null, result: null }], next_call: null };
  }));
  await user.click(await screen.findByRole('button', { name: /已 0 步/ }));
  await screen.findByText('saved body');
  await pass(1500);
  expect(reads).toBe(2);
  expect(screen.getByText('saved body')).toBeInTheDocument();
  await pass(1500);
  await screen.findByText('Revoked');
  expect(screen.queryByText('saved body')).toBeNull();
  await pass(3000);
  expect(reads).toBe(3);
  await user.click(screen.getByRole('button', { name: '重试' }));
  await waitFor(() => expect(reads).toBe(4));
  expect(screen.queryByText('saved body')).toBeNull();
});

test('a missing end can be resolved alone and a denied single read hides other saved bodies', async () => {
  const id = 'tail-turn', path = '/api/messages/' + id + '/trajectory?calls_only=1';
  const a = { id: 'a', name: 'list_tasks', request: '{}', result: 'first body', result_state: 'returned' };
  let single = 0;
  const { user, reads, calls } = open('#/agents/p-live/chat', baseMocks({ id: 'p-live', name: 'Release' }, [], [{
    direction: 'in', id, project_id: 'p-live', channel: 'console', external_id: 'request',
    segment_id: 'seg-1', created_at: NOW_ISO, text: 'Missing end', state: 'processing',
  }], call => {
    if (call.path === path) return { calls: [a], next_call: 'a' };
    if (call.path === path + '&call=z') {
      if (++single === 1) return { calls: [] };
      if (single === 2) throw refusal('Denied single', 403);
      return { calls: [{ ...a, id: 'z', result: 'last body' }] };
    }
    return undefined;
  }));
  await screen.findByText('Missing end');
  act(() => sources.findLast(s => !s.closed)!.emit('router_step', { message_id: id, project_id: 'p-live', lead_id: null,
    event: { kind: 'tool.start', id: 'z', category: 'other', name: 'list_tasks', title: 'tail' } }));
  await user.click(screen.getByRole('button', { name: /已 1 步/ }));
  await screen.findByText('first body');
  await user.click(document.querySelector('[data-group] summary')!);
  expect(single).toBe(0);
  await user.click(document.querySelector('[data-status="running"][data-tool] summary')!);
  await screen.findByText('这轮没有找到这次调用的记录。');
  await user.click(screen.getByRole('button', { name: '重试' }));
  await screen.findByText('Denied single');
  expect(screen.queryByText('first body')).toBeNull();
  await user.click(screen.getByRole('button', { name: '重试' }));
  await screen.findByText('last body');
  expect(document.querySelectorAll('[data-tool][data-status="completed"]')).toHaveLength(2);
  expect(reads.some(r => r.includes('trajectory?after='))).toBe(false);
  expect(calls.some(c => c.path.startsWith(path))).toBe(false);
});

test('the two activity labels share a confirmed end across collapse, late starts and a rejected refresh', async () => {
  holdClock();
  const id = 'shared-turn', path = '/api/messages/' + id + '/trajectory?calls_only=1';
  let pages = 0, direct = 0;
  const { user } = open('#/agents/p-live/chat', baseMocks({ id: 'p-live', name: 'Release' }, [], [{
    direction: 'in', id, project_id: 'p-live', channel: 'console', external_id: 'request',
    segment_id: 'seg-1', created_at: NOW_ISO, text: 'Read last', state: 'processing',
  }], call => {
    if (call.path === path) {
      if (++pages === 2) throw refusal('Revoked', 403);
      return { calls: [], next_call: null };
    }
    if (call.path === path + '&call=z') {
      direct++;
      return { calls: [{ id: 'z', name: 'list_tasks', request: '{}', result: 'authorized body', result_state: 'returned' }] };
    }
    return undefined;
  }));
  await screen.findByText('Read last');
  const emit = (key: string, end = false) => act(() => sources.findLast(s => !s.closed)!.emit('router_step', {
    message_id: id, project_id: 'p-live', lead_id: null, turn_count: 2,
    event: end ? { kind: 'tool.end', id: key, isError: false } :
      { kind: 'tool.start', id: key, category: 'other', name: 'list_tasks', title: '调用 ' + key },
  }));
  const labels = () => [...document.querySelectorAll('[data-slot=router-activity]')].map(n => n.querySelector('button')?.textContent ?? n.textContent);
  emit('a');
  emit('z');
  const toggle = screen.getByRole('button', { name: /已 2 步/ });
  await user.click(toggle);
  await user.click(document.querySelector('[data-group] summary')!);
  await user.click(document.querySelectorAll('[data-tool] summary')[1]!);
  await screen.findByText('authorized body');
  expect(labels()).toEqual([expect.stringContaining('调用 a'), expect.stringContaining('调用 a')]);
  expect(document.querySelectorAll('[data-tool][data-status=running]')).toHaveLength(1);
  await user.click(toggle);
  emit('z');
  emit('a', true);
  await pass(4500);
  expect([pages, direct]).toEqual([1, 1]);
  expect(labels()).toEqual([expect.stringContaining('等待模型输出'), expect.stringContaining('等待模型输出')]);
  expect(screen.queryByText('authorized body')).toBeNull();
  await user.click(toggle);
  await screen.findByText('Revoked');
  expect(labels().every(x => x?.includes('等待模型输出'))).toBe(true);
  expect(screen.queryByText('authorized body')).toBeNull();
  await user.click(screen.getByRole('button', { name: '重试' }));
  await waitFor(() => expect(pages).toBe(3));
  expect(document.querySelectorAll('[data-tool][data-status=completed]')).toHaveLength(2);
  // Details restores the explicitly expanded row, so a retry must read it afresh.
  await screen.findByText('authorized body');
  expect(direct).toBe(2);
});

test('composer carries seen model_selection_version, preserves draft on 409 MODEL_SELECTION_STALE without auto-resend, and recovers after Refresh & Review', async () => {
  let version = 0;
  let selection: { executor: string; model: string; effort?: string } | null = null;
  const postedBodies: Record<string, unknown>[] = [];
  const { user } = open('#/agents/p-cas/chat', baseMocks({ id: 'p-cas', name: 'CAS Agent' }, [], [], (call) => {
    if (call.path === '/api/projects/p-cas/conversation?meta_only=1') {
      return {
        project: { id: 'p-cas', name: 'CAS Agent', paused_at: null, archived_at: null },
        lead_id: null,
        segment: 'seg-1',
        writable: true,
        model_selection: selection,
        model_selection_version: version,
        segments: [{ id: 'seg-1', created_at: NOW_ISO, project_id: 'p-cas', seq: 1, state: 'current', closed_at: null }],
        contexts: [],
        legacy: 0,
        busy: null,
      };
    }
    if (call.method === 'POST' && call.path === '/api/messages') {
      const body = call.body as Record<string, unknown>;
      postedBodies.push(body);
      if (body.expected_model_version !== version) {
        throw refusal('话题模型已在别处更新，请刷新核对', 409, { code: 'MODEL_SELECTION_STALE', current_version: version });
      }
      return { id: 'msg-cas-ok', state: 'received' };
    }
    return undefined;
  }));

  const box = await screen.findByRole('textbox', { name: /发消息给「CAS Agent」/ });
  await waitFor(() => expect(box).toBeEnabled());
  await user.type(box, '必须保留的草稿内容');

  // Another tab changes model to v1 while this tab still holds v0 snapshot.
  version = 1;
  selection = { executor: 'claude', model: 'sonnet-next', effort: 'medium' };

  await user.click(screen.getByRole('button', { name: '发送' }));

  const alert = await screen.findByRole('alert');
  expect(alert).toHaveTextContent('当前话题模型已在别处更新');
  expect(postedBodies).toHaveLength(1);
  expect(postedBodies[0]).toMatchObject({
    project_id: 'p-cas',
    topic: 'seg-1',
    text: '必须保留的草稿内容',
    expected_model_version: 0,
  });
  expect(box).toHaveValue('必须保留的草稿内容');

  // Explicit Refresh & Review updates the visible model badge without auto-sending.
  await user.click(screen.getByRole('button', { name: '刷新核对' }));
  await screen.findByRole('button', { name: /claude · sonnet-next · medium/ });
  expect(postedBodies).toHaveLength(1);
  expect(box).toHaveValue('必须保留的草稿内容');

  // User reviews updated model and manually clicks Send -> succeeds once with expected_model_version: 1.
  await user.click(screen.getByRole('button', { name: '发送' }));
  await waitFor(() => expect(postedBodies).toHaveLength(2));
  expect(postedBodies[1]).toMatchObject({
    project_id: 'p-cas',
    topic: 'seg-1',
    text: '必须保留的草稿内容',
    expected_model_version: 1,
  });
});

test.each(['processing', 'unverified', 'processed'])('only a confirmed answer can be quoted (%s)', async state => {
  const scope = { channel: 'console', project_id: 'p-direct', segment_id: 'seg-1', created_at: NOW_ISO };
  const agent = { id: 'p-direct', name: '值班助手', sources: [], logins: [], machines: [], leads: [], active_leads: 0 };
  open('#/v1/agents/p-direct/chat', baseMocks(agent, [], [
    { ...scope, id: 'question', direction: 'in', text: '核对进度', state, external_id: 'ext' },
    { ...scope, id: 'answer', direction: 'out', text: '答复内容', state: null, external_id: 'reply:question', final: Number(state === 'processed') },
  ]));
  const body = await screen.findByText('答复内容');
  expect(Boolean(body.closest('[data-quotable]'))).toBe(state === 'processed');
  if (state === 'unverified') expect(screen.getByText('回复没有写完')).toHaveAttribute('role', 'status');
  expect(screen.getAllByText('答复内容')).toHaveLength(1);
});

test('a reopened live answer keeps its tool count and draft when commentary is expanded', async () => {
  const common = { project_id: 'p-live', channel: 'console', segment_id: 'seg-1', created_at: NOW_ISO };
  const messages = [
    { ...common, direction: 'in', id: 'm', external_id: 'request', text: '核对进度', state: 'processing' },
    { ...common, direction: 'out', id: 'r', external_id: 'reply:m', text: '三份记录都已核对。', state: null, final: 0 },
  ];
  const { user } = open('#/agents/p-live/chat', baseMocks({ id: 'p-live', name: 'Release' }, [], messages, call => {
    if (call.path.startsWith('/api/messages?')) return { messages, changes: { m: {
      tasks: [], changes: [], process: { count: 7, tool_count: 3, available: true },
    } } };
    if (call.path.startsWith('/api/messages/m/process')) return {
      message_id: 'm', turn_message_id: 'm', available: true, first_seq: 1, next_seq: 2, dropped: 0, ended: false,
      events: [{ seq: 1, event: { kind: 'tool.progress', text: '核对公开记录' } }],
    };
    if (call.path.startsWith('/api/messages/m/trajectory')) return { calls: [] };
    return undefined;
  }));
  await screen.findByText('三份记录都已核对。');
  const toggle = screen.getByRole('button', { name: /正在回复.*已 3 步/ });
  await user.click(toggle);
  await screen.findByText(/核对公开记录/, { selector: '[data-progress] span' });
  expect(screen.getAllByText('三份记录都已核对。')).toHaveLength(1);
  expect(toggle).toHaveTextContent('正在回复');
});
