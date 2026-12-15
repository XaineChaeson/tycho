// Exercise real grants, placement, binding and session code without a supplier or a native candidate.
import './guard.ts';
import { readFileSync } from 'node:fs';
import type { TestContext } from 'node:test';
import { claudeAdapter } from '../adapters/claude.ts';
import { dshAdapter } from '../adapters/dsh.ts';
import type { LeadRoute } from '../shared/lead-route.ts';
import type { RouterLaunch } from '../service/session-host.ts';
import { managedLauncher } from '../service/router-model.ts';
import { routerScopeChoice, routerTargetReader } from '../service/router-target-reader.ts';
import { join } from 'node:path';
import { setup } from './session-host-fixture.ts';
import { USER, content, tune } from './helpers.ts';

export const routes: Record<string, LeadRoute> =
  JSON.parse(readFileSync(new URL('./fixtures/contracts/dsh-route-v1.json', import.meta.url), 'utf8')).routes;
const FAKE = join(import.meta.dirname, 'host-lead-route-process.mjs');
export const secret = 'fixture-only-secret';
export const account = routes.A.stamp.login_id;
export const tier = content(dshAdapter.tierForm!.render({ provider: 'tycho', model: 'fixture-x', effort: 'high' }, ''));

export function world(t: TestContext, extra: NonNullable<Parameters<typeof setup>[2]> = {}) {
  const { lead, roles, provider, checkRouterTier, sideAsk } = dshAdapter;
  t.after(() => { Object.assign(dshAdapter, { lead, roles, provider, checkRouterTier, sideAsk }); });
  const builds: string[] = [];
  Object.assign(dshAdapter, {
    roles: { ...roles, lead: true, sideAsk: true }, checkRouterTier: () => undefined,
    lead: { ...claudeAdapter.lead, verifyInstallation: () => true, verifyRemoteInstallation: () => true, buildLaunch(input: Parameters<NonNullable<typeof lead>['buildLaunch']>[0]) {
      if (!input.route || 'baseUrl' in input) throw new Error('invalid launch');
      builds.push(input.route.stamp.revision);
      return {
        command: process.execPath, env: input.env, config: {},
        args: [FAKE, input.marker, input.model!, input.effort!, ...(input.resume ? ['--resume'] : [])],
      };
    } },
    provider: { ...provider, leadRouteV1(line: LeadRoute['provider']) {
      if (!provider!.models(line)?.[0].efforts?.includes('high')) throw new Error(secret);
      return line;
    } },
  });
  let launch: ReturnType<typeof managedLauncher>;
  const launchWith = async (project?: string, leadId: string | null = null): Promise<RouterLaunch> =>
    project ? launch(project, leadId) : { claude: [] };
  const harness = setup(t, {}, { launchWith, ...extra });
  const { ledger, projectId } = harness.f;
  ledger.joinMachine({ id: 'here', host: 'here', nodeId: 'here', platform: 'linux', local: true,
    tokenHash: 'fixture-local', ephemeral: false, source: null }, USER);
  const save = (line = routes.A, id = account, credential = 'test-ref', name = id) =>
    ledger.putAccount({ id, name, executor: 'dsh', provider: line.provider, tiers: { standard: tier } }, USER, credential);
  save();
  tune(ledger, 'router.account', account);
  tune(ledger, 'router.tier', 'standard');
  const logins = { get: (id: string) => ledger.getAccount(id), list: () => ledger.listAccounts() };
  const nodes = {
    reportedExecutors: () => ({ at: new Date().toISOString(), executors: [
      { executor: 'dsh', installed: true, version: '1.0.0', logged_in: true, credential: { adopted: true } },
    ] }),
    reportedCapabilities: () => ({ controller_turns: false, lead_turns: true, lead_route_v1: true, independent_review: false, task_cache_prune: false, github_https_fetch: false }),
    connected: () => true, supportsLeadTurns: () => true,
  };
  const reads: string[] = [];
  const source = {
    ledger, logins, nodes, choice: (id: string, leadId: string | null) => routerScopeChoice(ledger, id, leadId),
    target: routerTargetReader(ledger, logins, nodes), locate: () => ({ command: process.execPath, args: [FAKE] }),
    credential: async (id: string) => { reads.push(id); return { ref: ledger.accountCredentialRef(id)!, value: secret }; },
  };
  launch = managedLauncher(source);
  return { ...harness, launch, launchWith, source, reads, builds, save, ledger, projectId };
}
