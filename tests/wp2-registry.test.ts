// The shared registry must be authoritative, including when a held whitelist outlives a test registration.
import './guard.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ADAPTERS, EXECUTOR_IDS, registeredExecutors, workerRoleError, requireLeadAccess, requireSideAsk, isRouterExecutor } from '../adapters/access.ts';
import { registry, registerTestAdapter } from '../adapters/registry.ts';
import { withFakeAdapters } from './wp2-fixture.ts';
import { capabilities } from './fixtures/fake-adapter/capabilities.ts';

test('C-01/02 native declarations expose the same roles without granting dsh a lead', () => {
  for (const id of EXECUTOR_IDS) {
    for (const role of ['worker', 'review', 'lead', 'sideAsk'] as const) {
      assert.equal(registry.supports(id, role), ADAPTERS[id].roles[role], id + '/' + role);
    }
    assert.deepEqual(registry.isolationOf(id), ADAPTERS[id].isolation);
  }
  assert.equal(registry.supports('dsh', 'lead'), false);
});

test('C-01..04 registrations never mutate builtins, and removing a registration invalidates a held whitelist', async () => {
  const id = 'fake-full';
  const held = await withFakeAdapters(async ids => {
    assert.equal(Object.hasOwn(ADAPTERS, id), false);
    assert.equal(registry.supports(id, 'lead'), true);
    assert.throws(() => requireLeadAccess(id, 'controller', undefined), /ACCESS_MODE_UNSUPPORTED/);
    assert.equal(requireLeadAccess(id, 'controller'), registry.get(id)?.lead);
    const allowed = registeredExecutors(ids);
    assert.equal(workerRoleError(allowed, id, false), undefined);
    assert.equal(allowed[id].credential?.({}).variable, 'WP2_FAKE_KEY');
    assert.match(workerRoleError(registeredExecutors(), id, false)!, /EXECUTOR_UNKNOWN/);
    return allowed;
  });
  assert.equal(registry.get(id), undefined);
  assert.match(workerRoleError(held, id, false)!, /EXECUTOR_UNKNOWN/);
  assert.throws(() => requireLeadAccess(id, 'readonly'), /EXECUTOR_UNKNOWN/);
  await withFakeAdapters(async () => {
    assert.equal(registry.supports(id, 'worker'), true);
    assert.match(workerRoleError(held, id, false)!, /EXECUTOR_UNKNOWN/);
  });
});

test('C-01/03 shared-only drivers work, but a missing shared driver never falls back to a native one', () =>
  withFakeAdapters(async () => {
    const adapter = registry.get('fake-full')!;
    const id = 'shared-only';
    const remove = registerTestAdapter(id, {
      ...adapter, lead: undefined, sideAsk: undefined,
      capabilities: {
        ...capabilities, leadAccess: { readonlyEnforcement: 'tool_sandbox', controllerSupported: false },
        lead: {
          locateCommand: 'fixture', managedHomeTag: 'fixture',
          buildLaunch: ctx => ({ argv: ['fixture', ctx.access], env: {} }),
          parseLine: () => [{ channel: 'process', event: { kind: 'tool.start', id: 'x', name: 'read', title: '读取', category: 'read' } }],
        },
        sideAsk: {
          buildLaunch: ctx => ({ argv: ['fixture-side', ctx.prompt], env: {} }), parseOutput: raw => raw.trim(),
        },
      },
    });
    try {
      const driver = requireLeadAccess(id, 'readonly');
      assert.equal(driver.parseLine('{}')[0]?.kind, 'tool.start');
      assert.equal(requireLeadAccess(id, 'readonly'), driver);
      assert.throws(() => requireLeadAccess(id, 'controller', true), /ACCESS_MODE_UNSUPPORTED/);
      const side = requireSideAsk(id).buildLaunch({ workDir: '.', prompt: '核对' });
      assert.equal(side.command, 'fixture-side');
      assert.deepEqual(side.args, ['核对']);
    } finally { remove(); }
    const unregister = registerTestAdapter(id, { ...adapter, capabilities });
    try {
      assert.equal(isRouterExecutor(id), false);
      assert.throws(() => requireSideAsk(id), /CAPABILITY_UNSUPPORTED/);
    } finally { unregister(); }
  }));
