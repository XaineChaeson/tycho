import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, test } from 'vitest';
import type { Approval } from '@/lib/types';
import { deferred, FakeEventSource, holdClock, IDLE_STATE, open, pass, type Call, type Handler } from '@/test/harness';

const PROJECTS = [
  { id: 'p1', name: 'TY-cluster-alert-fix', paused_at: null, archived_at: null, moving: 1, waiting: 1, unfinished: 2, logins: [], login_mode: 'all', pool: [], machines: [], machines_gone: 0, sources: [] },
  { id: 'p2', name: 'tycho', paused_at: null, archived_at: null, moving: 0, waiting: 0, unfinished: 0, logins: [], login_mode: 'all', pool: [], machines: [], machines_gone: 0, sources: [] },
];

const futureIso = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();

function makeApprovals(): Approval[] {
  return [
    {
      id: 'dec-open',
      task_id: null,
      task_title: '工作空间团队环境区块布局',
      project_id: 'p1',
      project_name: 'TY-cluster-alert-fix',
      state: 'open',
      mode: 'default_timeout',
      default_answers: ['紧凑摘要卡'],
      auto_proceed_at: futureIso(25),
      auto_proceeded_at: null,
      questions: [{ question: '管理员工作空间详情页里的团队环境区块采用哪种？', options: ['紧凑摘要卡', '精简内嵌表'], recommend: 0 }],
      answers: null,
      answered_by: null,
      answered_via: null,
      decided_at: null,
      prior_answers: null,
      prior_answered_by: null,
      prior_answered_via: null,
      reviewed_at: null,
      reviewed_by: null,
      next_step: '确认后立即派发实现者改造工作空间详情页',
      created_at: '2026-11-30T08:00:00.000Z',
    },
    {
      id: 'dec-ai',
      task_id: null,
      task_title: '团队目录权限交互',
      project_id: 'p1',
      project_name: 'TY-cluster-alert-fix',
      state: 'answered',
      mode: 'advisory',
      default_answers: ['行内展开多列网格'],
      auto_proceed_at: null,
      auto_proceeded_at: null,
      questions: [{ question: '权限编辑采用哪种交互？', options: ['行内展开多列网格', '右侧抽屉'], recommend: 0 }],
      answers: ['行内展开多列网格'],
      answered_by: 'router',
      answered_via: 'advisory',
      decided_at: '2026-11-30T07:50:00.000Z',
      prior_answers: null,
      prior_answered_by: null,
      prior_answered_via: null,
      reviewed_at: null,
      reviewed_by: null,
      next_step: null,
      created_at: '2026-11-30T07:50:00.000Z',
    },
    {
      id: 'dec-timeout',
      task_id: 't1',
      task_title: '告警脱敏规则补测',
      project_id: 'p2',
      project_name: 'tycho',
      state: 'answered',
      mode: 'default_timeout',
      default_answers: ['补单测并合并'],
      auto_proceed_at: '2026-11-30T07:30:00.000Z',
      auto_proceeded_at: '2026-11-30T07:30:01.000Z',
      questions: [{ question: '是否直接合并？', options: ['补单测并合并', '暂不合并'], recommend: 0 }],
      answers: ['补单测并合并'],
      answered_by: 'auto',
      answered_via: 'timeout',
      decided_at: '2026-11-30T07:30:01.000Z',
      prior_answers: null,
      prior_answered_by: null,
      prior_answered_via: null,
      reviewed_at: null,
      reviewed_by: null,
      next_step: null,
      created_at: '2026-11-30T07:00:00.000Z',
    },
    {
      id: 'dec-owner',
      task_id: 't2',
      task_title: '是否立即上线',
      project_id: 'p1',
      project_name: 'TY-cluster-alert-fix',
      state: 'answered',
      mode: 'blocking',
      default_answers: null,
      auto_proceed_at: null,
      auto_proceeded_at: null,
      questions: [{ question: '允许立即升级生产门户吗？', options: ['立即升级', '延后'] }],
      answers: ['立即升级'],
      answered_by: 'console',
      answered_via: 'console',
      decided_at: '2026-11-30T07:10:00.000Z',
      prior_answers: null,
      prior_answered_by: null,
      prior_answered_via: null,
      reviewed_at: null,
      reviewed_by: null,
      next_step: null,
      created_at: '2026-11-30T07:05:00.000Z',
    },
  ];
}

function boardHandler(approvals: Approval[], calls: Call[]): Handler {
  return (call) => {
    if (call.path === '/api/state') return IDLE_STATE;
    if (call.path === '/api/projects') return { projects: PROJECTS };
    if (call.path === '/api/tasks?top=1') return { tasks: [], children: [] };
    if (call.path === '/api/approvals') return { approvals: [...approvals] };
    if (call.path === '/api/overview') {
      return {
        counts: { waiting: approvals.filter((a) => a.state === 'open').length, moving: 0, ready: 0, ai_decisions_7d: 2, ai_unreviewed: 2 },
        approvals: approvals.filter((a) => a.state === 'open'),
        recent_decisions: approvals.filter((a) => a.state === 'answered'),
        moving: [],
        recent: [],
        state: IDLE_STATE,
      };
    }
    if (call.path === '/api/approvals/dec-open/answer' && call.method === 'POST') {
      calls.push(call);
      const idx = approvals.findIndex((a) => a.id === 'dec-open');
      if (idx >= 0) {
        approvals[idx] = {
          ...approvals[idx]!,
          state: 'answered',
          answers: (call.body as { answers: unknown[] }).answers,
          answered_by: 'console',
          answered_via: 'console',
          decided_at: '2026-11-30T08:10:00.000Z',
        };
      }
      return { status: 'accepted' };
    }
    if (call.path === '/api/approvals/dec-ai/override' && call.method === 'POST') {
      calls.push(call);
      const idx = approvals.findIndex((a) => a.id === 'dec-ai');
      if (idx >= 0) {
        const prev = approvals[idx]!;
        approvals[idx] = {
          ...prev,
          prior_answers: prev.answers,
          prior_answered_by: prev.answered_by,
          prior_answered_via: prev.answered_via,
          answers: (call.body as { answers: unknown[] }).answers,
          answered_by: 'console',
          answered_via: 'console',
          decided_at: '2026-11-30T08:15:00.000Z',
          reviewed_at: '2026-11-30T08:15:00.000Z',
          reviewed_by: 'console',
        };
      }
      return { status: 'overridden', approval: approvals.find((a) => a.id === 'dec-ai') };
    }
    if (call.path === '/api/approvals/dec-timeout/review' && call.method === 'POST') {
      calls.push(call);
      const idx = approvals.findIndex((a) => a.id === 'dec-timeout');
      if (idx >= 0) {
        approvals[idx] = {
          ...approvals[idx]!,
          reviewed_at: '2026-11-30T08:12:00.000Z',
          reviewed_by: 'console',
        };
      }
      return { status: 'reviewed', approval: approvals.find((a) => a.id === 'dec-timeout') };
    }
    if (call.path === '/api/approvals/dec-open/close' && call.method === 'POST') {
      calls.push(call);
      const idx = approvals.findIndex((a) => a.id === 'dec-open');
      if (idx >= 0) approvals[idx] = { ...approvals[idx]!, state: 'closed' };
      return { status: 'closed' };
    }
    return undefined;
  };
}

test('Master-Detail Decision Board separates scannable index from focused detail pane, supports keyboard nav, review ack, and override', async () => {
  const user = userEvent.setup();
  const approvals = makeApprovals();
  const calls: Call[] = [];
  open('#/decisions', boardHandler(approvals, calls));

  // Left scannable index lists all 4 decisions; right detail pane shows ONLY the focused card (never stacked).
  const list = await screen.findByRole('listbox', { name: '决策索引列表' });
  const rows = within(list).getAllByRole('option');
  expect(rows).toHaveLength(4);
  expect(rows[0]).toHaveTextContent('工作空间团队环境区块布局');
  expect(rows[1]).toHaveTextContent('团队目录权限交互');
  expect(rows[2]).toHaveTextContent('告警脱敏规则补测');
  expect(rows[3]).toHaveTextContent('是否立即上线');

  // Only the first (open) card is rendered in the detail pane, displaying its next_step anchor.
  const openDetail = screen.getByRole('region', { name: '等你决定 · 工作空间团队环境区块布局' });
  expect(openDetail).toHaveTextContent('拍板后将：确认后立即派发实现者改造工作空间详情页');
  expect(screen.queryByRole('region', { name: '等你决定 · 团队目录权限交互' })).not.toBeInTheDocument();

  // Keyboard ArrowDown steps focus to the next row (dec-ai) cleanly.
  await user.keyboard('{ArrowDown}');
  const aiDetail = await screen.findByRole('region', { name: '等你决定 · 团队目录权限交互' });
  expect(aiDetail).toHaveTextContent('AI 自主敲定');
  expect(within(aiDetail).getByRole('button', { name: '确认无误' })).toBeInTheDocument();

  // Filter to "AI 待复核": shows only the 2 unreviewed AI/timeout decisions.
  await user.click(screen.getByRole('tab', { name: /AI 待复核/ }));
  const unreviewedRows = within(screen.getByRole('listbox', { name: '决策索引列表' })).getAllByRole('option');
  expect(unreviewedRows).toHaveLength(2);

  // Select the timeout item and click "确认无误" → Inbox Zero clears it from AI 待复核!
  await user.click(unreviewedRows[1]!);
  const timeoutDetail = await screen.findByRole('region', { name: '等你决定 · 告警脱敏规则补测' });
  await user.click(within(timeoutDetail).getByRole('button', { name: '确认无误' }));
  expect(calls).toContainEqual({
    path: '/api/approvals/dec-timeout/review',
    method: 'POST',
    body: {},
  });
  await waitFor(() => {
    expect(within(screen.getByRole('listbox', { name: '决策索引列表' })).getAllByRole('option')).toHaveLength(1);
  });

  // Override the remaining AI decision inline to "右侧抽屉".
  const remainingAi = await screen.findByRole('region', { name: '等你决定 · 团队目录权限交互' });
  await user.click(within(remainingAi).getByRole('button', { name: '修改结论' }));
  await user.click(within(remainingAi).getByRole('button', { name: '右侧抽屉' }));
  await user.click(within(remainingAi).getByRole('button', { name: '确认改选并通知负责人' }));

  expect(calls).toContainEqual({
    path: '/api/approvals/dec-ai/override',
    method: 'POST',
    body: { answers: ['右侧抽屉'] },
  });

  // Switch to "已改选" tab and verify original AI decision diff is preserved.
  await user.click(screen.getByRole('tab', { name: /已改选/ }));
  const overriddenCard = await screen.findByRole('region', { name: '等你决定 · 团队目录权限交互' });
  expect(overriddenCard).toHaveTextContent('主人已改选');
  expect(overriddenCard).toHaveTextContent('答：右侧抽屉');
  expect(overriddenCard).toHaveTextContent('原结论（AI 自主敲定）：行内展开多列网格');
});

test('Decision Board allows one-click proceed with recommendation on default_timeout open cards', async () => {
  const user = userEvent.setup();
  const approvals = makeApprovals();
  const calls: Call[] = [];
  open('#/decisions?filter=open', boardHandler(approvals, calls));

  const openCard = await screen.findByRole('region', { name: '等你决定 · 工作空间团队环境区块布局' });
  expect(openCard).toHaveTextContent('项目决策');
  expect(openCard).toHaveTextContent('按推荐项自动推进');
  await user.click(within(openCard).getByRole('button', { name: '按推荐项立即推进' }));

  expect(calls).toEqual([{
    path: '/api/approvals/dec-open/answer',
    method: 'POST',
    body: { answers: ['紧凑摘要卡'] },
  }]);
});

// What these two hold: the board does not wait for — nor start — the wide re-read
// (`overview`, `tasks?top=1`, `projects`, every page read) before it confirms an answered
// decision and moves to the next waiting one. While the stream is up, the `changed` the
// same commit sends is what keeps the rest in step; with the stream down, the one
// `approvals` read is the fallback — not the whole page again.

function secondOpenCard(): Approval {
  return {
    id: 'dec-open-2',
    task_id: null,
    task_title: '第二个待定决策',
    project_id: 'p1',
    project_name: 'TY-cluster-alert-fix',
    state: 'open',
    mode: 'blocking',
    default_answers: null,
    auto_proceed_at: null,
    auto_proceeded_at: null,
    questions: [{ question: '第二个问题？', options: ['甲', '乙'] }],
    answers: null,
    answered_by: null,
    answered_via: null,
    decided_at: null,
    prior_answers: null,
    prior_answered_by: null,
    prior_answered_via: null,
    reviewed_at: null,
    reviewed_by: null,
    next_step: null,
    // Older than the first open decision, which sorts newest-first: the board opens on it.
    created_at: '2026-11-30T07:00:00.000Z',
  };
}

test('answering a decision confirms it at once, moves to the next waiting one, and starts no wide re-read', async () => {
  holdClock();
  const approvals = makeApprovals();
  approvals.push(secondOpenCard());
  const posting = deferred();
  const app = open('#/decisions?filter=open', (call) => {
    if (call.path === '/api/approvals/dec-open/answer') return posting.promise;
    return boardHandler(approvals, [])(call);
  });
  const region = await screen.findByRole('region', { name: '等你决定 · 工作空间团队环境区块布局' });
  // The stream's own first read of the site is over before the click: what follows is the click's.
  await pass(300);
  await app.user.click(within(region).getByRole('button', { name: '精简内嵌表' }));
  const before = app.reads.length;
  await app.user.click(within(region).getByRole('button', { name: '提交答复' }));

  expect(within(region).getByRole('button', { name: '发送中' })).toBeDisabled();
  expect(app.calls).toEqual([{
    path: '/api/approvals/dec-open/answer',
    method: 'POST',
    body: { answers: ['精简内嵌表'] },
  }]);

  posting.resolve({ status: 'accepted' });
  await pass(0);
  // The next waiting decision is in front of the owner the moment the answer is in.
  expect(await screen.findByRole('region', { name: '等你决定 · 第二个待定决策' })).toBeInTheDocument();
  await pass(0);
  expect(app.reads.slice(before)).toEqual([]);
});

test('with the stream down, a confirmed decision is reconciled by the approvals read alone', async () => {
  FakeEventSource.autoOpen = false;
  const approvals = makeApprovals();
  const app = open('#/decisions?filter=open', boardHandler(approvals, []));
  const region = await screen.findByRole('region', { name: '等你决定 · 工作空间团队环境区块布局' });
  await app.user.click(within(region).getByRole('button', { name: '精简内嵌表' }));
  const before = app.reads.length;
  await app.user.click(within(region).getByRole('button', { name: '提交答复' }));

  await waitFor(() => expect(app.reads.slice(before)).toContain('/api/approvals'));
  expect(app.reads.slice(before).filter((path) => path !== '/api/approvals')).toEqual([]);
});


