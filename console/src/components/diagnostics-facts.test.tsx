// Guards against eager diagnostic reads, missing execution evidence, a competence report
// for the wrong window, and a facts card that fetches or renders when it should stay quiet.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactElement } from 'react';
import { MemoryRouter } from 'react-router';
import { expect, test, vi } from 'vitest';
import type { RunDiagnosticsBundle } from '@shared/run-diagnostics.ts';
import type { TaskRunFacts } from '@shared/run-facts.ts';
import { holdClock, pass, serve, type Handler } from '@/test/harness';
import { RunDiagnosticsButton } from './run-diagnostics';
import { RunFactsCard } from './run-facts-card';

const AT = '2026-11-18T08:00:00.000Z';
const DIAGNOSTICS_PATH = '/api/runs/run-1/diagnostics';
const FACTS_PATH = '/api/tasks/task-1/facts';

function mount(component: ReactElement, handler: Handler) {
  const service = serve(handler);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(
    <QueryClientProvider client={client}>
      <MemoryRouter>{component}</MemoryRouter>
    </QueryClientProvider>,
  );
  return { ...service, ...view, user: userEvent.setup() };
}

test('the diagnostic sheet reads on demand and shows the recorded evidence and coverage gap', async () => {
  const bundle: RunDiagnosticsBundle = {
    schema_version: 1, generated_at: AT, platform_version: '0.1.811',
    run: {
      id: 'run-1', task_id: 'task-1', status: 'ended', executor: 'codex', tier: 'execute',
      login_id: 'login-1', node_id: null, started_at: AT, finished_at: AT, duration_ms: 0, error: null,
    },
    task: null, snapshot: null, trace: null,
    first_error: { source: 'diagnostic', message: '迁移检查超时', event_index: 4 },
    stderr: { head: [], tail: [] },
    tools: {
      total: 1, error_count: 0, unfinished_count: 1, by_category: { run: 1 }, failed_tools: [],
      unfinished_tools: [{ id: 'tool-1', name: 'shell', category: 'run', title: '检查迁移状态', event_index: 5 }],
    },
    models: { tier_model: null, reported_models: ['reported-model'] },
    coverage: { events_loaded: true, events_count: 2, dropped_before_index: 4, incomplete_reason: '较早事件已丢弃', stderr_loaded: false },
  };
  holdClock();
  const app = mount(<RunDiagnosticsButton runId="run-1" round={1} />, ({ path, method }) => {
    if (method === 'GET' && path === DIAGNOSTICS_PATH) return bundle;
  });
  await pass();
  const button = screen.getByRole('button', { name: '排查此轮' });
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(app.reads).toEqual([]);

  vi.useRealTimers();
  await app.user.click(button);

  const sheet = within(await screen.findByRole('dialog', { name: '第 1 轮诊断包' }));
  expect(await sheet.findByText('迁移检查超时')).toBeInTheDocument();
  expect(sheet.getByText('未结束工具（1）')).toBeInTheDocument();
  expect(sheet.getByRole('listitem')).toHaveTextContent('检查迁移状态');
  expect(sheet.getByText('reported-model')).toBeInTheDocument();
  expect(sheet.getByText('存在缺口')).toBeInTheDocument();
  expect(sheet.getByText('较早事件已丢弃')).toBeInTheDocument();
  expect(app.reads).toEqual([DIAGNOSTICS_PATH]);
});

const CLEAN_FACTS: TaskRunFacts = {
  task_id: 'task-1', project_id: 'proj-1', analyzed_runs: 1, failed_rounds: 0, escalations: 0,
  noteworthy: false, noteworthy_reasons: [], ping_pong: [], tool_repeats: [], error_facts: [],
};

test('a clean task still renders nothing after its facts are loaded', async () => {
  holdClock();
  const app = mount(<RunFactsCard taskId="task-1" projectId="proj-1" />, ({ path, method }) => {
    if (method === 'GET' && path === FACTS_PATH) return CLEAN_FACTS;
  });
  await pass();

  expect(app.reads).toEqual([FACTS_PATH]);
  expect(app.waiting(FACTS_PATH)).toBe(0);
  expect(app.container).toBeEmptyDOMElement();
});
