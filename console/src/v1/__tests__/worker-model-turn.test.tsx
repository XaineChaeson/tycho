// Worker model selection must explicitly separate current/queued rounds, queued inputs,
// and next-input choices while preserving drafts, focus, and rapid task-switch ownership.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { expect, test } from 'vitest';
import { serve } from '@/test/harness';
import { ChatChoice } from '../chat/chat-choice';
import { QueuedInputCard } from '../task-inputs';
import type { TaskInput } from '@/lib/types';

const TASK_A_URL = '/api/tasks/task-a/chat-model';
const TASK_B_URL = '/api/tasks/task-b/chat-model';

function picker() {
  return screen.getByRole('button', { name: /选择执行器和模型/ });
}

test('W0 queued task explicitly separates already-queued default round from next-input selection (closed and open)', async () => {
  const query = new QueryClient();
  let selection: unknown = null;
  const { calls } = serve((call) => {
    if (call.path !== TASK_A_URL) return;
    if (call.method === 'PUT') selection = (call.body as { selection: unknown }).selection;
    return {
      selection,
      requested: selection ?? {},
      inherited: {},
      groups: [{ executor: 'claude', models: [{ id: 'model-B', efforts: ['medium', 'high'] }] }],
      models: [],
      problem: null,
      worker_effect: {
        scope: 'next_input',
        queued_round: { selection: null, input_count: 0, source: 'queue', locked: false },
      },
    };
  });

  const user = userEvent.setup();
  render(
    <QueryClientProvider client={query}>
      <ChatChoice
        url={TASK_A_URL}
        workerContext={{
          queuedRound: { selection: null, input_count: 0, source: 'queue', locked: false },
          queuedInputCount: 0,
        }}
      />
    </QueryClientProvider>,
  );

  await waitFor(() => expect(picker()).toHaveTextContent('下一条补充'));
  expect(picker()).toHaveTextContent('沿用默认');
  expect(screen.getByText(/已排队轮次：沿用默认/)).toBeVisible();

  await user.click(picker());
  expect(await screen.findByText(/仅改选不会改动已排队轮次；当前轮次尚无补充输入，若在启动前发送首条补充，将按新选择执行/)).toBeVisible();
  await user.click(screen.getByRole('button', { name: 'model-B' }));
  expect(screen.getByRole('button', { name: 'high' })).toBeVisible();
  expect(calls).toHaveLength(0);
  await user.click(screen.getByRole('button', { name: '默认强度' }));
  expect(calls).toHaveLength(1);

  await waitFor(() => expect(picker()).toHaveTextContent('claude · model-B'));
  const notice = screen.getByRole('status');
  expect(notice).toHaveTextContent('待派发按默认；启动前发补充将按此新选执行');
});

test('explicitly locked queue/resume round and pre-existing head input state they stay unchanged', async () => {
  const query = new QueryClient();
  serve((call) => {
    if (call.path !== TASK_A_URL) return;
    return {
      selection: { executor: 'claude', model: 'model-B', effort: 'medium' },
      requested: { executor: 'claude', model: 'model-B', effort: 'medium' },
      inherited: {},
      groups: [{ executor: 'claude', models: [{ id: 'model-B', efforts: ['medium'] }] }],
      models: [],
      problem: null,
    };
  });

  const { rerender } = render(
    <QueryClientProvider client={query}>
      <ChatChoice
        url={TASK_A_URL}
        workerContext={{
          queuedRound: { selection: { executor: 'claude', model: 'model-A', effort: 'high' }, input_count: 0, source: 'resume', locked: true },
          queuedInputCount: 0,
        }}
      />
    </QueryClientProvider>,
  );

  await waitFor(() => expect(picker()).toHaveTextContent('claude · model-B · medium'));
  expect(screen.getByRole('status')).toHaveTextContent('已排队轮次：claude · model-A · high（不受此项影响）');

  rerender(
    <QueryClientProvider client={query}>
      <ChatChoice
        url={TASK_A_URL}
        workerContext={{
          queuedRound: { selection: { executor: 'claude', model: 'model-A', effort: 'high' }, input_count: 1, source: 'input', locked: true },
          queuedInputCount: 1,
        }}
      />
    </QueryClientProvider>,
  );
  expect(screen.getByRole('status')).toHaveTextContent('队头输入：claude · model-A · high（不受此项影响）');
});

test('running round and retry round display their locked model alongside next-input choice', async () => {
  const query = new QueryClient();
  serve((call) => {
    if (call.path !== TASK_A_URL) return;
    return {
      selection: { executor: 'claude', model: 'model-B', effort: 'medium' },
      requested: { executor: 'claude', model: 'model-B', effort: 'medium' },
      inherited: {},
      groups: [{ executor: 'claude', models: [{ id: 'model-B', efforts: ['medium'] }] }],
      models: [],
      problem: null,
    };
  });

  const { rerender } = render(
    <QueryClientProvider client={query}>
      <ChatChoice
        url={TASK_A_URL}
        workerContext={{
          liveRun: {
            round: 2,
            executor: 'claude',
            worker_receipt: { executor: 'claude', requested: { model: 'model-A', effort: 'high' }, confirmed: {} },
          },
          queuedRound: null,
          queuedInputCount: 1,
        }}
      />
    </QueryClientProvider>,
  );

  await waitFor(() => expect(picker()).toHaveTextContent('claude · model-B · medium'));
  expect(screen.getByRole('status')).toHaveTextContent('当前第 2 轮：claude · model-A · high');
  expect(screen.getByRole('status')).toHaveTextContent('不受此项影响');

  rerender(
    <QueryClientProvider client={query}>
      <ChatChoice
        url={TASK_A_URL}
        workerContext={{
          liveRun: null,
          queuedRound: { selection: { executor: 'claude', model: 'model-A', effort: 'high' }, input_count: 0, source: 'retry', locked: true },
          queuedInputCount: 0,
        }}
      />
    </QueryClientProvider>,
  );
  expect(screen.getByRole('status')).toHaveTextContent('重试轮次：claude · model-A · high');
  expect(screen.getByRole('status')).toHaveTextContent('不受此项影响');
});

test('rapid task switch prevents an in-flight PUT for task A from overwriting task B', async () => {
  const query = new QueryClient();
  let resolvePutA!: (value: unknown) => void;
  serve((call) => {
    if (call.path === TASK_A_URL && call.method === 'PUT') {
      return new Promise((resolve) => { resolvePutA = resolve; });
    }
    if (call.path === TASK_A_URL) {
      return {
        selection: null,
        requested: {},
        inherited: {},
        groups: [{ executor: 'claude', models: [{ id: 'model-B' }] }],
        models: [],
        problem: null,
      };
    }
    if (call.path === TASK_B_URL) {
      return {
        selection: { executor: 'codex', model: 'codex-C', effort: 'medium' },
        requested: { executor: 'codex', model: 'codex-C', effort: 'medium' },
        inherited: {},
        groups: [{ executor: 'codex', models: [{ id: 'codex-C', efforts: ['medium'] }] }],
        models: [],
        problem: null,
      };
    }
    return undefined;
  });

  const user = userEvent.setup();
  const { rerender } = render(
    <QueryClientProvider client={query}>
      <ChatChoice key="task-a" url={TASK_A_URL} workerContext={{ queuedRound: null, queuedInputCount: 0 }} />
    </QueryClientProvider>,
  );

  await user.click(picker());
  await user.click(await screen.findByRole('button', { name: 'model-B' }));

  // Switch immediately to task B while task A PUT is still pending.
  rerender(
    <QueryClientProvider client={query}>
      <ChatChoice key="task-b" url={TASK_B_URL} workerContext={{ queuedRound: null, queuedInputCount: 0 }} />
    </QueryClientProvider>,
  );

  await waitFor(() => expect(picker()).toHaveTextContent('codex · codex-C · medium'));

  // Now resolve task A's in-flight PUT — task B's picker must remain untouched!
  resolvePutA({
    selection: { executor: 'claude', model: 'model-B' },
    requested: { executor: 'claude', model: 'model-B' },
    inherited: {},
    groups: [{ executor: 'claude', models: [{ id: 'model-B' }] }],
    models: [],
    problem: null,
  });

  await waitFor(() => expect(picker()).toHaveTextContent('codex · codex-C · medium'));
  expect(picker()).not.toHaveTextContent('model-B');
});

test('QueuedInputCard renders each queued input frozen model when explicit selections exist', () => {
  const query = new QueryClient();
  const explicitInput: TaskInput = {
    id: 'inp-1',
    text: '用 B/medium 跑这条',
    state: 'queued',
    run_id: null,
    created_at: '2026-12-14T00:00:00Z',
    worker_model: { executor: 'claude', model: 'model-B', effort: 'medium' },
  };
  const defaultInput: TaskInput = {
    id: 'inp-2',
    text: '这条按默认',
    state: 'queued',
    run_id: null,
    created_at: '2026-12-14T00:00:01Z',
    worker_model: null,
  };

  render(
    <QueryClientProvider client={query}>
      <MemoryRouter>
        <QueuedInputCard taskId="task-a" input={explicitInput} showModel />
        <QueuedInputCard taskId="task-a" input={defaultInput} showModel />
      </MemoryRouter>
    </QueryClientProvider>,
  );

  expect(screen.getByText('claude · model-B · medium')).toBeVisible();
  expect(screen.getByText('沿用默认')).toBeVisible();
});

test('WP1 CAS expected_model_version: sends version on PUT and surfaces MODEL_SELECTION_STALE without losing state', async () => {
  const query = new QueryClient();
  let version = 2;
  let selection: unknown = { executor: 'claude', model: 'model-A', effort: 'high' };
  const putBodies: unknown[] = [];
  let staleCount = 0;

  serve((call) => {
    if (call.path !== TASK_A_URL) return;
    if (call.method === 'PUT') {
      putBodies.push(call.body);
      const body = call.body as { expected_model_version?: number; selection: unknown };
      if (body.expected_model_version !== version) {
        throw {
          status: 409,
          body: {
            error: '任务模型选择已变更',
            code: 'MODEL_SELECTION_STALE',
            detail: { expected_version: body.expected_model_version, current_version: version },
          },
        };
      }
      version += 1;
      selection = body.selection;
    }
    return {
      selection,
      requested: selection ?? {},
      inherited: {},
      model_selection_version: version,
      groups: [{ executor: 'claude', models: [{ id: 'model-A', efforts: ['high'] }, { id: 'model-B', efforts: ['medium'] }] }],
      models: [],
      problem: null,
      worker_effect: {
        scope: 'next_input',
        queued_round: { selection: { executor: 'claude', model: 'model-A', effort: 'high' }, input_count: 1, source: 'approval', locked: true },
      },
    };
  });

  const user = userEvent.setup();
  render(
    <QueryClientProvider client={query}>
      <ChatChoice
        url={TASK_A_URL}
        workerContext={{
          queuedRound: { selection: { executor: 'claude', model: 'model-A', effort: 'high' }, input_count: 1, source: 'approval', locked: true },
          queuedInputCount: 1,
          onVersionStale: () => { staleCount += 1; },
        }}
      />
    </QueryClientProvider>,
  );

  await waitFor(() => expect(picker()).toHaveTextContent('claude · model-A · high'));
  expect(screen.getByText(/决策回复轮次：claude · model-A · high/)).toBeVisible();

  await user.click(picker());
  // Simulate concurrent update from another tab bumping version to 3 before user clicks model-B.
  version = 3;
  selection = { executor: 'claude', model: 'model-B', effort: 'medium' };

  await user.click(screen.getByRole('button', { name: 'model-B' }));
  expect(putBodies).toHaveLength(0);
  await user.click(screen.getByRole('button', { name: '默认强度' }));
  await waitFor(() => expect(screen.getByText(/任务模型已在别处更新/)).toBeVisible());
  expect(putBodies[0]).toEqual({
    selection: { executor: 'claude', model: 'model-B' },
    expected_model_version: 2,
  });
  expect(staleCount).toBe(1);
});
