// Wave 4 Write-Route -> SSE Completeness Matrix:
// Opens a live `/api/stream` SSE connection and verifies that every core state-mutating HTTP
// endpoint emits a `changed` event so open browser tabs never drift silently out of sync.
import './guard.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { poolLoginId } from '../shared/node-pools.ts';
import { consoleApp } from './console-helpers.ts';
import { USER } from './helpers.ts';

interface SseFrame {
  event: string;
  data: string;
}

class SseProbe {
  #frames: SseFrame[] = [];
  #waiters: Array<() => void> = [];
  #controller = new AbortController();
  #done: Promise<void>;

  constructor(url: string, headers: Record<string, string>) {
    this.#done = this.#run(url, headers);
  }

  async #run(url: string, headers: Record<string, string>): Promise<void> {
    try {
      const response = await fetch(url, { headers, signal: this.#controller.signal });
      if (!response.ok || !response.body) return;
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let sep = buffer.indexOf('\n\n');
        while (sep !== -1) {
          const chunk = buffer.slice(0, sep);
          buffer = buffer.slice(sep + 2);
          let event = 'message';
          const dataLines: string[] = [];
          for (const rawLine of chunk.split(/\r?\n/)) {
            if (rawLine.startsWith(':')) continue;
            if (rawLine.startsWith('event:')) event = rawLine.slice(6).trim();
            else if (rawLine.startsWith('data:')) dataLines.push(rawLine.slice(5).trim());
          }
          if (dataLines.length > 0) {
            this.#frames.push({ event, data: dataLines.join('\n') });
            for (const notify of this.#waiters.splice(0)) notify();
          }
          sep = buffer.indexOf('\n\n');
        }
      }
    } catch {
      // Closed via AbortController on teardown.
    }
  }

  count(event: string): number {
    return this.#frames.filter((f) => f.event === event).length;
  }

  async waitForAtLeast(event: string, minCount: number, label: string, timeoutMs = 2000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (this.count(event) < minCount) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        assert.fail(`Expected SSE event "${event}" (count >= ${minCount}) after ${label}, got ${this.count(event)}`);
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, Math.min(remaining, 50));
        this.#waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  }

  async close(): Promise<void> {
    this.#controller.abort();
    await this.#done;
  }
}

test('every core mutation route emits an SSE changed event to connected clients', async (t) => {
  let hostCheckCount = 0;
  let storedPolicy: any = { enabled: false, intervalHours: 24, windowStartHour: 2, windowEndHour: 6, executors: {} };

  const app = await consoleApp(t, {
    hostUpdate: {
      status: () => ({
        current_version: '0.2.58',
        current_ledger: 58,
        installed: true,
        autostart_managed: true,
        autostart_reason: null,
        update_available: false,
        checking: false,
        last_checked_at: null,
        check_error: null,
        latest: null,
        desktop: null,
        upgrading: false,
        last_result: null,
        intent: null,
      }),
      checkNow: async () => {
        hostCheckCount += 1;
        return {
          current_version: '0.2.58',
          current_ledger: 58,
          installed: true,
          autostart_managed: true,
          autostart_reason: null,
          update_available: false,
          checking: false,
          last_checked_at: '2026-12-02T12:00:00.000Z',
          check_error: null,
          latest: null,
          desktop: null,
          upgrading: false,
          last_result: null,
          intent: null,
        };
      },
      applyUpdate: async () => ({
        started: false,
        requires_migration_confirm: false,
        version: '0.2.58',
        current_ledger: 58,
        target_ledger: 58,
        basis: 'test',
      }),
      reschedule: () => undefined,
      start: () => undefined,
      stop: () => undefined,
    } as any,
    executorUpdates: {
      status: () => ({ upstream: {}, policy: storedPolicy, jobs: [], active_by_key: {} }),
      setPolicy: (body: any) => {
        storedPolicy = app.f.ledger.setExecutorAutoUpdatePolicy({
          enabled: Boolean(body.enabled),
          intervalHours: Number(body.intervalHours ?? 24),
          windowStartHour: Number(body.windowStartHour ?? 2),
          windowEndHour: Number(body.windowEndHour ?? 6),
          executors: body.executors ?? {},
        });
        return storedPolicy;
      },
      checkUpstream: async () => ({}),
      startUpdate: () => { throw new Error('unused'); },
      start: () => undefined,
      stop: () => undefined,
    } as any,
  });

  const { f, url, browser, post, send } = app;
  const projectId = f.ledger.createProject({ name: 'SSE Matrix Proj' }, USER);
  const task = f.ledger.createTask({ projectId, title: 'SSE Task', goal: 'run', roleId: 'implement' }, USER);
  f.ledger.queueTask(task.id, USER);
  const approvalTask = f.ledger.createTask({ projectId, title: 'SSE Approval Task', goal: 'decide', roleId: 'implement' }, USER);
  f.ledger.queueTask(approvalTask.id, USER);
  const approval = f.ledger.openApproval(approvalTask.id, [{ question: 'Ship?', options: ['Yes', 'No'] }], USER);

  const probe = new SseProbe(`${url}/api/stream`, browser);
  t.after(() => probe.close());
  // Wait briefly for the EventSource connection to attach on the server.
  const attachDeadline = Date.now() + 2000;
  while (app.stream.size === 0 && Date.now() < attachDeadline) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.ok(app.stream.size >= 1, 'SSE probe must be attached to stream');

  async function expectChanged(label: string, action: () => Promise<Response>): Promise<void> {
    const before = probe.count('changed');
    const res = await action();
    assert.ok(res.ok, `${label} failed with HTTP ${res.status}: ${await res.clone().text()}`);
    await probe.waitForAtLeast('changed', before + 1, label);
  }

  await expectChanged('POST /api/tasks/:id/hold', () => post(`/api/tasks/${task.id}/hold`, { reason: 'pause check' }));
  await expectChanged('POST /api/tasks/:id/resume', () => post(`/api/tasks/${task.id}/resume`, {}));
  await expectChanged('POST /api/projects/:id/pause', () => post(`/api/projects/${projectId}/pause`, { paused: true }));
  await expectChanged('POST /api/projects/:id/unpause', () => post(`/api/projects/${projectId}/pause`, { paused: false }));

  await expectChanged('POST /api/pools', () => post('/api/pools', { id: 'sse-pool', name: 'SSE Pool', trust_local_executors: ['codex'] }));
  await expectChanged('PUT /api/pools/:id', () => send('PUT', '/api/pools/sse-pool', { name: 'SSE Pool v2' }));

  const plId = poolLoginId('sse-pool', 'codex');
  await expectChanged('PUT /api/dispatch/slots (initial)', () =>
    send('PUT', '/api/dispatch/slots', { tier: 'decide', p1: [plId], p2: [], off: [] }));
  // Moving plId from p1 to p2 keeps flat dispatch_order identical ([plId]) — ledger.setTierDispatchSlots
  // MUST still fire db.noteNews() -> SSE changed!
  await expectChanged('PUT /api/dispatch/slots (p1->p2 same flat order)', () =>
    send('PUT', '/api/dispatch/slots', { tier: 'decide', p1: [], p2: [plId], off: [] }));

  await expectChanged('PUT /api/logins/pool:*/max-runs', () =>
    send('PUT', `/api/logins/${encodeURIComponent(plId)}/max-runs`, { max_runs: 2 }));

  await expectChanged('POST /api/projects/:id/triggers', () =>
    post(`/api/projects/${projectId}/triggers`, {
      name: 'Hourly Check',
      source: 'schedule',
      schedule: { kind: 'every', every_ms: 3_600_000, anchor: '2026-12-02T00:00:00Z' },
      instruction: 'check status',
    }));

  await expectChanged('POST /api/approvals/:id/answer', () =>
    post(`/api/approvals/${approval}/answer`, { answers: ['Yes'] }));

  await expectChanged('POST /api/host/update/check', () => post('/api/host/update/check', {}));
  assert.equal(hostCheckCount, 1);

  await expectChanged('PUT /api/executors/updates/policy', () =>
    send('PUT', '/api/executors/updates/policy', { enabled: true, intervalHours: 12, windowStartHour: 1, windowEndHour: 5, executors: { codex: true } }));
});
