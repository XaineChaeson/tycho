// Recorded answers must retain Markdown structure and safe links on every decision reader.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { expect, test } from 'vitest';
import type { Approval } from '@/lib/types';
import { InboxDecisionDetail } from '@/v1/inbox/decision-detail';
import { ApprovalCard } from './approval-card';

const decision: Approval = {
  id: 'preview', task_id: null, task_title: '交接检查', state: 'answered',
  questions: [{ question: '如何**核对版本**？', about: '检查 `manifest`。' }],
  answers: ['**先核对版本。**\n\n1. 查看 `version`\n2. 确认发布窗口\n\n<img src="/unexpected.png">'],
  answered_by: 'router', answered_via: 'advisory',
  prior_answers: ['**旧计划**'], prior_answered_by: 'console',
};

test.each(['chat', 'inbox'])('%s renders questions, rationale, current and prior decisions as safe Markdown', (surface) => {
  const { container } = render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        {surface === 'chat' ? <ApprovalCard card={decision} /> : <InboxDecisionDetail card={decision} agentById={new Map()} />}
      </MemoryRouter>
    </QueryClientProvider>,
  );
  expect(screen.getByText('核对版本', { selector: 'strong' })).toBeVisible();
  expect(screen.getByText('manifest', { selector: 'code' })).toBeVisible();
  expect(screen.getByText('先核对版本。', { selector: 'strong' })).toBeVisible();
  expect(screen.getByText('version', { selector: 'ol > li code' })).toBeVisible();
  expect(screen.getByText('旧计划', { selector: 'strong' })).toBeVisible();
  expect(container.querySelector('img[src="/unexpected.png"]')).toBeNull();
  expect(screen.queryByRole('button', { name: '展开完整结论' })).toBeNull();
});
