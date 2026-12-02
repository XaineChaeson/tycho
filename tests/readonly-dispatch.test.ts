import './guard.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { ADAPTERS } from '../adapters/all.ts';
import type { Account, Machine } from '../runner/snapshot.ts';
import { createAccounts } from '../service/accounts.ts';
import { createDispatcher } from '../service/dispatcher.ts';
import type { RunRow } from '../service/ledger.ts';
import type { NodeExecutorStatus } from '../shared/node-protocol.ts';
import { content, DISPATCH_TUNED, fixture, memoryLogins, memoryMachines, tuned, USER } from './helpers.ts';

const CODEX: Account = { id: 'cx', name: 'cx', executor: 'codex', tiers: { light: content('model=x\n'), standard: content('model=y\n') } };
// Machines that came back by themselves: an SSH machine reports nothing, ever.
const MACHINES: Record<string, Machine> = { m1: { id: 'm1', host: 'm1', nodeId: 'a1a1a1a1a1a1a1a1' }, m2: { id: 'm2', host: 'm2', nodeId: 'b2b2b2b2b2b2b2b2' } };
type Reports = Record<string, Record<string, NodeExecutorStatus | null>>;
const fine = (executor: string): NodeExecutorStatus =>
  ({ executor, installed: true, version: 'v', logged_in: true, credential: { adopted: true } });
function setUp(t: TestContext, accounts: Account[], reports: Reports) {
  const f = fixture(t);
  const machines = memoryMachines(MACHINES, f.ledger);
  const store = memoryLogins(Object.fromEntries(accounts.map((account) => [account.id, account])), f.ledger);
  f.ledger.setProjectLogins(f.projectId, accounts.map(({ id }) => id), USER);
  const launched: RunRow[] = [];
  const dispatcher = createDispatcher({ ...DISPATCH_TUNED,
    runTimeoutMs: tuned('run.timeoutMs'),
    ledger: f.ledger,
    runner: {
      findMachine: async (_account, offered) => offered[0],
      lostCandidates: () => [],
      presume: async () => 'unknown',
      sweep: async () => {},
      launch: async (run) => { launched.push(run); },
      watch: async () => {},
    },
    logins: store,
    machines,
    executors: ADAPTERS,
    reported: (machineId, executor) => reports[machineId]?.[executor] ?? null,
    log: () => {},
  });
  t.after(() => dispatcher.stop());
  const queued = () => {
    const task = f.ledger.createTask({ projectId: f.projectId, title: '看一看', goal: '查原因', acceptance: '交报告' }, USER);
    f.ledger.queueTask(task.id, USER);
    return task.id;
  };
  return { f, dispatcher, launched, queued };
}

test('已存的档位里含原生权限/沙箱设置时照常派发，仅语法错误才拒绝', async (t) => {
  const loose: Account = { ...CODEX, tiers: { standard: content('model=y\nsandbox_mode="danger-full-access"\n') } };
  const ok = setUp(t, [loose], { m1: { codex: fine('codex') } });
  ok.queued();
  await ok.dispatcher.tick();
  assert.equal(ok.launched.length, 1);

  const malformed: Account = { ...CODEX, tiers: { standard: content('model=y\nbroken_line\n') } };
  const bad = setUp(t, [malformed], { m1: { codex: fine('codex') } });
  const id = bad.queued();
  await bad.dispatcher.tick();
  assert.equal(bad.launched.length, 0);
  assert.equal(bad.f.task(id).state, 'held');
  assert.match(bad.f.task(id).reason!, /账号 cx 档位 standard 的内容用不了：.*第 2 行没有 =/);
});

test('保存账号时允许档位透传原生权限与沙箱设置，只拦截语法错误', (t) => {
  const f = fixture(t);
  const accounts = createAccounts({ ledger: f.ledger, executors: ADAPTERS, credentialExecutors: ['codex', 'claude'], dataDir: f.dir, log: () => {} });
  const cx = accounts.put({ name: 'cx2', executor: 'codex', credential: 'tok-cx2', tiers: { standard: { kind: 'content', text: 'model=y\napproval_policy="never"\n' } } }, USER);
  const cl = accounts.put({ name: 'cl2', executor: 'claude', credential: 'tok-cl2', tiers: { light: { kind: 'content', text: '{"permissions":{"defaultMode":"bypassPermissions"}}' } } }, USER);
  assert.ok(f.ledger.getAccount(cx.account.id));
  assert.ok(f.ledger.getAccount(cl.account.id));
  assert.throws(
    () => accounts.put({ name: 'bad', executor: 'claude', credential: 'tok-bad', tiers: { light: { kind: 'content', text: '{not-json' } } }, USER),
    /档位 light：不是合法的 JSON/,
  );
  assert.equal(f.ledger.getAccount('bad'), undefined);
});
