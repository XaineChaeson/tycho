// A decision must be durable before its response ends, even if waking the session blocks or fails.
import './guard.ts';
import assert from 'node:assert/strict';
import { ServerResponse } from 'node:http';
import { test } from 'node:test';
import { DECIDE_ABANDON_OPTION, DECIDE_ACCEPT_OPTION } from '../shared/review.ts';
import { consoleApp } from './console-helpers.ts';
import { USER } from './helpers.ts';

async function exactJson(response: Response, status: number): Promise<string> {
  assert.equal(response.status, status);
  const text = await response.text();
  assert.equal(response.headers.get('content-length'), String(Buffer.byteLength(text)));
  assert.equal(response.headers.get('transfer-encoding'), null);
  return text;
}

for (const kind of ['project', 'worker', 'accept', 'abandon'] as const) {
  test(`the ${kind} decision commits once and ends the response before waking the session`, async (t) => {
    const kicked = Promise.withResolvers<void>();
    let kicks = 0;
    let ended = false;
    let statusAtEnd: string | undefined;
    let endedAtKick = false;
    const { f, post } = await consoleApp(t, {
      session: { kick: () => {
        kicks++;
        endedAtKick = ended;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 40);
        kicked.resolve();
      } },
    });
    const task = kind === 'project' ? null : f.queuedTask();
    const questions = [{ question: '怎么处理？', options: [DECIDE_ACCEPT_OPTION, DECIDE_ABANDON_OPTION] }];
    const id = task === null
      ? f.ledger.openProjectDecision(f.projectId, { questions, mode: 'blocking' }, USER).id
      : f.ledger.openApproval(task.id, questions, USER);
    if (kind === 'accept' || kind === 'abandon') {
      f.force('UPDATE approval SET review_task_id = ? WHERE id = ?', 'legacy-review', id);
    }
    const end = ServerResponse.prototype.end;
    t.mock.method(ServerResponse.prototype, 'end', function (this: ServerResponse, ...args: unknown[]) {
      const result: ServerResponse = Reflect.apply(end, this, args);
      if (this.statusCode === 200) {
        statusAtEnd = f.peek<{ state: string }>('SELECT state FROM approval WHERE id = ?', id)[0]?.state;
        ended = this.writableEnded;
      }
      return result;
    });
    const answer = kind === 'accept' ? DECIDE_ACCEPT_OPTION : kind === 'abandon' ? DECIDE_ABANDON_OPTION : '继续';
    const replies = await Promise.all([1, 2].map(() => post(`/api/approvals/${id}/answer`, { answers: [answer] })));
    const ok = await exactJson(replies.find((reply) => reply.status === 200)!, 200);
    const conflict = await exactJson(replies.find((reply) => reply.status === 409)!, 409);
    assert.deepEqual(JSON.parse(conflict), { error: '问题已关闭' });
    assert.equal(statusAtEnd, 'answered');
    await kicked.promise;
    assert.equal(endedAtKick, true);
    assert.equal(kicks, 1);

    if (kind === 'project') {
      assert.equal(ok, '{"status":"accepted"}');
      const messages = f.peek<{ state: string }>('SELECT state FROM message WHERE external_id = ?', `approval_answer:${id}`);
      assert.deepEqual(messages.map(({ state }) => state), ['received']);
    } else if (kind === 'worker') {
      assert.equal(Buffer.byteLength(ok), 61);
      assert.equal(f.peek<{ state: string }>('SELECT state FROM task WHERE id = ?', task!.id)[0]?.state, 'queued');
      assert.equal(f.ledger.listActiveRuns().length, 0);
    } else {
      assert.equal(JSON.parse(ok).action, kind === 'accept' ? 'accept_without_review' : 'abandon');
      assert.equal(f.task(task!.id).state, kind === 'accept' ? 'done' : 'abandoned');
    }
  });
}

for (const failure of ['throw', 'reject'] as const) {
  test(`a wakeup can ${failure} after a successfully committed answer`, async (t) => {
    const logged = Promise.withResolvers<string>();
    const { f, post } = await consoleApp(t, {
      log: logged.resolve,
      session: { kick: () => {
        const error = new Error('test wakeup failed');
        if (failure === 'throw') throw error;
        return Promise.reject(error);
      } },
    });
    const { id } = f.ledger.openProjectDecision(f.projectId, {
      mode: 'blocking', questions: [{ question: '继续？' }],
    }, USER);
    await exactJson(await post(`/api/approvals/${id}/answer`, { answers: ['是'] }), 200);
    assert.match(await logged.promise, /test wakeup failed/);
    assert.equal(f.ledger.getApprovalCard(id)?.state, 'answered');
  });
}

test('shutdown between end and wakeup leaves the decision recoverable', async (t) => {
  let kicks = 0;
  const closed = Promise.withResolvers<void>();
  const { f, http, post } = await consoleApp(t, { session: { kick: () => { kicks++; } } });
  const { id } = f.ledger.openProjectDecision(f.projectId, {
    mode: 'blocking', questions: [{ question: '继续？' }],
  }, USER);
  const end = ServerResponse.prototype.end;
  t.mock.method(ServerResponse.prototype, 'end', function (this: ServerResponse, ...args: unknown[]) {
    if (this.statusCode === 200) queueMicrotask(() => { void http.close().then(closed.resolve, closed.reject); });
    return Reflect.apply(end, this, args);
  });
  await post(`/api/approvals/${id}/answer`, { answers: ['是'] }).catch(() => { /* shutdown may close the socket */ });
  await closed.promise;
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(kicks, 0);
  const reopened = f.open();
  assert.equal(reopened.getApprovalCard(id)?.state, 'answered');
  assert.deepEqual(reopened.scopesWaiting(), [{ projectId: f.projectId, leadId: null }]);
});

test('JSON reports its UTF-8 byte length and SSE remains open ended', async (t) => {
  const { get, post } = await consoleApp(t);
  await exactJson(await get('/api/state'), 200);
  await exactJson(await get('/api/no-such-route', {}), 401);
  assert.equal(await exactJson(await get('/icons/unknown.png', {}), 404), '{"error":"没有这个资源"}');
  assert.equal(await exactJson(await get('/api/no-such-route'), 404), '{"error":"没有这个接口"}');
  assert.equal(await exactJson(await post('/api/approvals/missing/answer', {}), 400), '{"error":"缺少 answers"}');
  const events = await get('/api/stream');
  assert.match(events.headers.get('content-type') ?? '', /^text\/event-stream/);
  assert.equal(events.headers.get('content-length'), null);
  await events.body!.cancel();
});
