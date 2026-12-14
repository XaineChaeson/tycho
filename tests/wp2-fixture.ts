// Test-only, short-lived registrations. No built-in adapter is copied, aliased or replaced.
import './guard.ts';
import { registerTestAdapter } from '../adapters/registry.ts';
import { declareCapabilities } from '../adapters/capabilities.ts';
import type { Adapter } from '../adapters/types.ts';
import { REQUIRED_ISOLATION_SWITCHES } from '../service/execution-isolation.ts';
import { fakeLead } from './wp2-lead-driver.ts';
import { fakeSideAsk } from './wp2-side-driver.ts';

function fixture(id: string, roles: Adapter['roles'], controllerSupported: boolean): Adapter {
  const launch = () => ({ argv: [process.execPath, '-e', 'process.stdout.write("worker")'], env: {} });
  return {
    roles, ...(controllerSupported && { credential: () => ({ variable: 'WP2_FAKE_KEY' }), accountLogin: ['key'] as const }),
    get canRoute() { return this.roles.lead && !!this.lead; },
    leadAccess: { controllerSupported, readonlyEnforcement: roles.lead ? 'tool_sandbox' : 'none' },
    ...(roles.lead && { lead: fakeLead }),
    ...(roles.sideAsk && { sideAsk: fakeSideAsk }),
    routerSteer: controllerSupported ? { supported: true, protocol: 'fixture', minVersion: '1.0.0' } : { supported: false, reason: 'single turn' },
    isolation: controllerSupported
      ? { supported: true, mechanisms: ['linux_namespace'], requirements: REQUIRED_ISOLATION_SWITCHES, notes: ['test backend'] }
      : { supported: false, reason: 'no sandbox', requirements: [] },
    display: { displayName: id, loginHint: '测试登录', allowsAmbientRouterFallback: false, fallbackOrder: 100 },
    home: { dir: '.fixture' }, nativeSkills: null, manualResumePrefix: null,
    ambient: { env: { WP2_REMOVE: null }, pinned: ['WP2_REMOVE'] },
    probe: { command: id, version: ['--version'] },
    checkTier: () => undefined, checkRouterTier: () => undefined,
    resultReader: () => ({
      feedStdout() {}, feedStderr() {}, finish: exitCode => ({ finished: exitCode === 0 }),
    }),
    resumable: roles.lead, resume: launch, launch, parse: () => [], result: () => ({ finished: true }),
  };
}

export async function withFakeAdapters<T>(run: (ids: readonly string[]) => Promise<T>): Promise<T> {
  if (process.env.TYCHO_TEST_GUARD !== '1') throw new Error('Test process required');
  const entries = [
    fixture('fake-full', { worker: true, review: true, lead: true, sideAsk: true }, true),
    fixture('fake-worker-only', { worker: true, review: true, lead: false, sideAsk: false }, false),
    fixture('fake-readonly-lead', { worker: true, review: false, lead: true, sideAsk: true }, false),
  ];
  const keys = entries.map(a => a.probe!.command);
  const remove: (() => void)[] = [];
  try {
    entries.forEach((adapter, i) => remove.push(registerTestAdapter(keys[i], declareCapabilities(keys[i], adapter))));
    return await run(keys);
  } finally {
    for (const unregister of remove) unregister();
  }
}
