// Guards protocol 7 optional v1 managed lead-route negotiation, reverse-channel credential echo,
// strict raw JSON duplicate-key rejection, Node pre-credential validation/replay protection,
// and fail-closed revocation across Host (`service/{nodes,remote-lead-turns,http}.ts`) and
// Node (`node/{client,lead-turn}.ts`).
//
// Strictly isolated loopback-only synthetic fixtures & fake canary credentials; never touches
// real accounts, external providers, production roles, or non-loopback network addresses.
import './guard.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { registerTestAdapter } from '../adapters/registry.ts';
import { declareCapabilities } from '../adapters/capabilities.ts';
import type { Adapter, Provider, Tier } from '../adapters/types.ts';
import type { LeadLaunchContext } from '../adapters/lead-launch.ts';
import { createClient } from '../node/client.ts';
import type { HostProcesses } from '../node/hostprocess.ts';
import { createLeadTurnManager } from '../node/lead-turn.ts';
import { createLeadTurnAuth } from '../service/lead-turn-auth.ts';
import { createNodes } from '../service/nodes.ts';
import { createRemoteLeadTurns } from '../service/remote-lead-turns.ts';
import { SETTINGS } from '../service/settings.ts';
import type { RouterLaunch } from '../service/session-host.ts';
import {
  createLeadRoute,
  LeadRouteError,
  type LeadRoute,
  type LeadRouteStamp,
} from '../shared/lead-route.ts';
import {
  NODE_LEAD_TOOLS_PREFIX,
  NODE_PROTOCOL,
  type NodeCommand,
  type NodeFacts,
  type NodeLeadTurnCredentialAnswer,
  type NodeLeadTurnStart,
} from '../shared/node-protocol.ts';
import { consoleApp } from './console-helpers.ts';
import { fixture, NODES_TUNED, USER } from './helpers.ts';

const IDLE_PROCS: HostProcesses = {
  alive: () => false,
  startOf: async () => undefined,
  descendants: async () => [],
  tagged: async () => [],
  endTree: async () => {},
  endGroup: async () => {},
};

const FAKE_SECRET = 'sk-fake-canary-998877665544332211';
const FIXTURE_PATH = join(import.meta.dirname, 'fixtures', 'contracts', 'dsh-route-v1.json');
const FIXTURE = JSON.parse(readFileSync(FIXTURE_PATH, 'utf8')) as {
  routes: Record<string, LeadRoute>;
};
const ROUTE_A = FIXTURE.routes.A!;
const ROUTE_B = FIXTURE.routes.B!;
const ROUTE_PROTO = FIXTURE.routes.protocolOnly!;
const ROUTE_NO_EFFORT = FIXTURE.routes.noEffort!;

const TIER_HIGH: Tier = { kind: 'content', text: '{"provider":"tycho","model":"fixture-x","effort":"high"}\n' };
const TIER_LOW_Y: Tier = { kind: 'content', text: '{"provider":"tycho","model":"fixture-y","effort":"low"}\n' };

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

async function waitUntil(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(20);
  }
  throw new Error('等待条件超时');
}

function makeFakeExecutable(dir: string, cmdName: string, scriptBody: string): { binDir: string; envPath: string } {
  const binDir = join(dir, 'bin');
  mkdirSync(binDir, { recursive: true });
  const scriptPath = join(binDir, `${cmdName}.cjs`);
  writeFileSync(scriptPath, scriptBody, 'utf8');
  if (process.platform === 'win32') {
    writeFileSync(
      join(binDir, `${cmdName}.cmd`),
      `SET "_prog=%dp0%\\node.exe"\r\nSET "_prog=node"\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%" "%dp0%\\${cmdName}.cjs" %*\r\n`,
      'utf8',
    );
  } else {
    const exe = join(binDir, cmdName);
    writeFileSync(exe, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`, 'utf8');
    chmodSync(exe, 0o755);
  }
  const sep = process.platform === 'win32' ? ';' : ':';
  const envPath = `${binDir}${sep}${dirname(process.execPath)}${sep}${process.env.PATH ?? process.env.Path ?? ''}`;
  return { binDir, envPath };
}

function fakeRouteEchoScript(launchCounterFile: string): string {
  return `
const fs = require('node:fs');
const { createInterface } = require('node:readline');
fs.appendFileSync(${JSON.stringify(launchCounterFile)}, '1\\n');
const cfgIdx = process.argv.indexOf('--cfg');
const cfg = cfgIdx >= 0 ? JSON.parse(fs.readFileSync(process.argv[cfgIdx + 1], 'utf8')) : {};
const send = (x) => process.stdout.write(JSON.stringify(x) + '\\n');
send({ type: 'system', subtype: 'init', session_id: 'fake-v1-sess-1', executor_version: '1.0.0', model: cfg.model || 'fixture-x', effort: cfg.effort || 'high' });
createInterface({ input: process.stdin }).on('line', (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.type === 'control_request' && msg.request?.subtype === 'interrupt') {
    process.exit(0);
  }
  if (msg.type === 'user') {
    const hasSecret = Boolean(process.env.FAKE_V1_API_KEY);
    const rev = cfg.routeStamp ? cfg.routeStamp.revision.slice(0, 12) : 'none';
    const api = cfg.routeApi || 'none';
    const hasBaseUrl = cfg.hadBaseUrl === true;
    send({ type: 'result', is_error: false, result: 'ok:' + rev + ':' + api + ':secret=' + hasSecret + ':base=' + hasBaseUrl });
    process.exit(0);
  }
});
`;
}

function projectSyntheticProvider(provider: Provider, tier: Tier): Provider {
  const models = provider.models;
  if (provider.line !== 'custom' || typeof provider.api !== 'string' || typeof provider.baseURL !== 'string' || !Array.isArray(models)) {
    throw new LeadRouteError('invalid_structure');
  }
  let parsedTier: { model?: unknown; effort?: unknown };
  try {
    parsedTier = JSON.parse(tier.text) as { model?: unknown; effort?: unknown };
  } catch {
    throw new LeadRouteError('tier_mismatch');
  }
  const chosenModel = typeof parsedTier.model === 'string' ? parsedTier.model : '';
  const chosenEffort = typeof parsedTier.effort === 'string' ? parsedTier.effort : '';
  const cleanModels = models.map((m) => {
    const row = m as Record<string, unknown>;
    if (typeof row.id !== 'string') throw new LeadRouteError('invalid_structure');
    const out: Record<string, unknown> = { id: row.id };
    if (Array.isArray(row.efforts)) out.efforts = [...row.efforts];
    if (row.image === true) out.image = true;
    return out;
  });
  const hit = cleanModels.find((m) => m.id === chosenModel);
  if (!hit) throw new LeadRouteError('tier_mismatch');
  if (chosenEffort && (!Array.isArray(hit.efforts) || !(hit.efforts as unknown[]).includes(chosenEffort))) {
    throw new LeadRouteError('tier_mismatch');
  }
  // Intentionally drops any unknown extra fields (like `extra`) so verifyLeadRouteProjection
  // catches providers whose raw JSON smuggled fields silently stripped by `check`.
  return {
    line: 'custom',
    api: provider.api,
    baseURL: provider.baseURL,
    models: cleanModels,
  };
}

function registerSyntheticV1Adapter(
  t: TestContext,
  id: string,
  opts: { cmdName: string; onBuildLaunch?: (ctx: LeadLaunchContext) => void },
): () => void {
  const adapter: Adapter = {
    canRoute: true,
    roles: { worker: false, review: false, lead: true, sideAsk: false },
    leadAccess: { readonlyEnforcement: 'tool_sandbox', controllerSupported: false },
    routerSteer: { supported: false, reason: 'fixture' },
    ambient: { env: {}, pinned: [] },
    isolation: { supported: false, requirements: [], reason: 'fixture' },
    manualResumePrefix: null,
    home: { dir: '.fake-v1' },
    nativeSkills: null,
    tierForm: {
      format: 'json',
      fields: ['provider', 'model', 'effort'],
      efforts: ['low', 'high'],
      advanced: () => 0,
      parse: (text) => {
        try {
          const obj = JSON.parse(text) as { provider?: string; model?: string; effort?: string };
          return { provider: obj.provider ?? 'tycho', model: obj.model ?? '', effort: obj.effort ?? '' };
        } catch {
          return { provider: 'tycho', model: '', effort: '' };
        }
      },
      render: (vals) => JSON.stringify({ provider: 'tycho', model: vals.model, effort: vals.effort }) + '\n',
    },
    provider: {
      form: { key: { label: 'Key' }, lines: [] },
      check(input: unknown) {
        if (!input || typeof input !== 'object' || Array.isArray(input)) return { problem: 'invalid provider' };
        const rec = input as Record<string, unknown>;
        if (rec.line !== 'custom' || typeof rec.api !== 'string' || typeof rec.baseURL !== 'string' || !Array.isArray(rec.models)) {
          return { problem: 'invalid provider fields' };
        }
        // Simulates a `check()` that strips unknown top-level keys (such as `more`/`extra`),
        // testing that `verifyLeadRouteProjection` refuses silent acceptance of extra wire keys.
        return {
          provider: {
            line: rec.line,
            api: rec.api,
            baseURL: rec.baseURL,
            models: rec.models,
          },
        };
      },
      tierProblem: () => undefined,
      config: () => ({ file: 'route.json', text: '{}' }),
      route: () => 'tycho',
      models: (p) => (Array.isArray(p.models) ? (p.models as { id: string; efforts?: string[] }[]) : undefined),
      discover: () => undefined,
      leadRouteV1: (provider, tier) => projectSyntheticProvider(provider, tier),
    },
    checkRouterTier: tier => tier.text === TIER_HIGH.text || tier.text === TIER_LOW_Y.text ? undefined : "invalid tier",
    lead: {
      replyMode: 'legacy', verifyInstallation: () => true,
      locateCommand: () => [opts.cmdName],
      credentialEnvVar: () => 'FAKE_V1_API_KEY',
      buildLaunch(input) {
        opts.onBuildLaunch?.(input);
        return {
          command: input.argv[0]!,
          args: [...input.argv.slice(1), '--cfg', input.mcpConfigPath],
          env: {
            ...input.env,
            ...(input.token ? { FAKE_V1_API_KEY: input.token } : {}),
          },
          config: {
            routeStamp: input.route?.stamp,
            routeApi: input.route?.provider.api,
            hadBaseUrl: input.baseUrl !== undefined,
            model: input.model,
            effort: input.effort,
          },
        };
      },
      parseLine: () => [],
    },
    launch: () => { throw new Error('unused'); },
    resume: () => { throw new Error('unused'); },
    parse: () => [],
    result: () => ({ ok: false, finished: true, output: '' }),
  };
  const unregister = registerTestAdapter(id, declareCapabilities(id, adapter));
  t.after(unregister);
  return unregister;
}

function makeRoute(executor: string, loginId: string, provider: Provider): LeadRoute {
  const built = createLeadRoute({ executor, loginId, provider });
  assert.equal(built.ok, true);
  return built.value;
}

// These runner tests own settlement, normally done by SessionHost after runTurn returns.
const prior = new WeakMap<ReturnType<typeof fixture>, string>();
function claim(f: ReturnType<typeof fixture>, id: string) {
  const previous = prior.get(f);
  if (previous) f.ledger.finishMessage(previous, 'unverified');
  prior.set(f, id);
  const row = f.ledger.getMessage(id);
  const segment = f.ledger.ensureSegment(f.projectId, row.lead_id);
  const taken = f.ledger.takeNextTurn(f.projectId, segment.id, row.lead_id);
  assert.equal(taken?.message.id, id);
  return taken!.message;
}

function loginStore(f: ReturnType<typeof fixture>) {
  return { get: (id: string) => f.ledger.getAccount(id), list: () => f.ledger.listAccounts() };
}

function frozenSpec(f: ReturnType<typeof fixture>, route: LeadRoute): RouterLaunch {
  const { login_id: account, executor } = route.stamp;
  const { ledger, projectId } = f;
  if (account === 'login-1') {
    ledger.putAccount({ id: account, name: account, executor, provider: route.provider, tiers: { standard: TIER_HIGH } }, USER, 'fixture-ref');
    ledger.setProjectRouter(projectId, account, 'standard', USER);
    ledger.setProjectLogins(projectId, [account], USER, 'selected');
  }
  return { claude: [executor], executor, account, tier: TIER_HIGH, token: FAKE_SECRET, route,
    loginGeneration: ledger.quotaGeneration(account), credentialRef: ledger.accountCredentialRef(account) ?? undefined,
    loginVersion: ledger.loginConfigVersion(account), expectedStamp: route.stamp,
    launchReady: () => { throw new Error('already claimed'); },
    routeCurrent: (_, stamp) => !stamp || stamp.revision === route.stamp.revision };
}

test('nodes.ts tracks lead_route_v1 strictly per current registration online poll and clears on omission, disconnect, or re-registration', async (t) => {
  const f = fixture(t);
  let clock = 1_000_000;
  const nodes = createNodes({
    ...NODES_TUNED,
    ledger: f.ledger,
    now: () => clock,
    pollHoldMs: () => 50,
    commandTimeoutMs: () => 5_000,
    joinTtlMs: () => SETTINGS['node.joinTtlMs'].default,
    gapSlackMs: () => 500,
    log: () => {},
  });
  const facts: NodeFacts = { node_id: 'a1b2c3d4e5f60718', name: 'cap-box', hostname: 'cap-box', platform: 'linux' };
  const joined = nodes.approve(nodes.register(facts).code, USER)!;

  // Before polling: false by default.
  assert.equal(nodes.reportedCapabilities(joined.id).lead_route_v1, false);

  // Non-boolean truthy values must NOT activate lead_route_v1.
  for (const bad of ['true', 1, {}, null, false, undefined]) {
    await nodes.poll(joined.id, { runs: [], facts, capabilities: { lead_turns: true, lead_route_v1: bad } });
    assert.equal(nodes.reportedCapabilities(joined.id).lead_route_v1, false);
  }

  // Strict boolean true on online poll activates it.
  await nodes.poll(joined.id, { runs: [], facts, capabilities: { lead_turns: true, lead_route_v1: true } });
  assert.equal(nodes.reportedCapabilities(joined.id).lead_route_v1, true);

  // Subsequent poll omitting lead_route_v1 immediately clears it (never inherited across polls).
  await nodes.poll(joined.id, { runs: [], facts, capabilities: { lead_turns: true } });
  assert.equal(nodes.reportedCapabilities(joined.id).lead_route_v1, false);

  // Re-advertise, then expire gapSlack -> offline -> false immediately.
  await nodes.poll(joined.id, { runs: [], facts, capabilities: { lead_turns: true, lead_route_v1: true } });
  assert.equal(nodes.reportedCapabilities(joined.id).lead_route_v1, true);
  clock += 1_000;
  assert.equal(nodes.connected(joined.id), false);
  assert.equal(nodes.reportedCapabilities(joined.id).lead_route_v1, false);

  // Re-advertise, then re-register same machineId with new uid -> old registration capability does NOT carry over.
  await nodes.poll(joined.id, { runs: [], facts, capabilities: { lead_turns: true, lead_route_v1: true } });
  assert.equal(nodes.reportedCapabilities(joined.id).lead_route_v1, true);
  const mockReg = t.mock.method(f.ledger, 'getMachine', () => ({ ...joined, uid: 'new-reg-uid-999' }));
  assert.equal(nodes.reportedCapabilities(joined.id).lead_route_v1, false);
  mockReg.mock.restore();

  // Disconnect via abort clears capability.
  const abort = new AbortController();
  const held = nodes.poll(joined.id, { runs: [], facts, capabilities: { lead_turns: true, lead_route_v1: true } }, abort.signal);
  assert.equal(nodes.reportedCapabilities(joined.id).lead_route_v1, true);
  abort.abort();
  await held;
  assert.equal(nodes.reportedCapabilities(joined.id).lead_route_v1, false);
});

test('4-way Host/Node matrix: new+new v1 succeeds (A & B), new+old queues without downgrade/reroute, old+new refuses pre-credential, legacy preserves empty/{}/{protocol:7}', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-v1-matrix-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const execId = 'fake-v1-matrix';
  const counterFile = join(dir, 'launches.log');
  const { envPath } = makeFakeExecutable(dir, 'fake-v1-cli', fakeRouteEchoScript(counterFile));
  const seenContexts: LeadLaunchContext[] = [];
  registerSyntheticV1Adapter(t, execId, {
    cmdName: 'fake-v1-cli',
    onBuildLaunch: (ctx) => seenContexts.push(ctx),
  });

  const f = fixture(t);
  const logs: string[] = [];
  const log = (line: string) => logs.push(line);
  const tokNew = 'a'.repeat(64);
  const tokOld = 'b'.repeat(64);
  f.ledger.joinMachine({ id: 'new-node', host: 'new.local', nodeId: 'node-new-1', tokenHash: sha256(tokNew), platform: process.platform, source: null, ephemeral: false }, USER);
  f.ledger.joinMachine({ id: 'old-node', host: 'old.local', nodeId: 'node-old-1', tokenHash: sha256(tokOld), platform: process.platform, source: null, ephemeral: false }, USER);
  const newMach = f.ledger.getMachine('new-node')!;
  const oldMach = f.ledger.getMachine('old-node')!;
  const lead = f.ledger.createLead(f.projectId, {
    name: 'v1分管',
    charter: '测试线路',
    placement_mode: 'machine',
    placement_machines: [newMach.id, oldMach.id],
    offline_policy: 'queue',
    local_access: 'readonly',
  }, USER);

  const nodes = createNodes({
    ...NODES_TUNED,
    ledger: f.ledger,
    pollHoldMs: () => 200,
    commandTimeoutMs: () => 5_000,
    joinTtlMs: () => SETTINGS['node.joinTtlMs'].default,
    gapSlackMs: () => SETTINGS['node.gapSlackMs'].default,
    log,
  });
  const leadTurnAuth = createLeadTurnAuth({ isWritable: () => true, isMachineConnected: (id) => nodes.connected(id) });
  const remote = createRemoteLeadTurns({
    ledger: f.ledger,
    nodes,
    logins: loginStore(f),
    leadTurnAuth,
    toolNamesFor: () => ['get_project'],
    pollIntervalMs: 40,
    commandTimeoutMs: 5_000,
    log,
  });
  const app = await consoleApp(t, { f, nodes, leadTurnAuth, remoteLeadTurns: remote });

  // Connect real new node client (advertises lead_route_v1: true).
  const nodeData = join(dir, 'node-data');
  mkdirSync(nodeData, { recursive: true });
  const newFacts: NodeFacts = { node_id: 'node-new-1', name: 'new-node', platform: process.platform, hostname: 'new.local' };
  const client = createClient({
    executors: { questions: [] },
    dataDir: nodeData,
    origin: app.url,
    token: tokNew,
    facts: newFacts,
    procs: IDLE_PROCS,
    lookupEnv: async () => ({
      env: { ...process.env, PATH: envPath, ...(process.platform === 'win32' ? { Path: envPath, PATHEXT: '.CMD;.EXE;.BAT;.COM' } : {}) },
    }),
    log,
  });
  const clientAbort = new AbortController();
  const clientLoop = client.run(clientAbort.signal);
  t.after(async () => {
    clientAbort.abort();
    await clientLoop.catch(() => {});
  });
  await waitUntil(() => nodes.reportedCapabilities(newMach.id).lead_route_v1 === true);

  // Connect an old node (lead_turns: true, NO lead_route_v1).
  const oldFacts: NodeFacts = { node_id: 'node-old-1', name: 'old-node', platform: process.platform, hostname: 'old.local' };
  const oldPoll = await fetch(`${app.url}/api/node/poll`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${tokOld}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ protocol: NODE_PROTOCOL, cursor: null, runs: [], facts: oldFacts, capabilities: { lead_turns: true } }),
  });
  assert.equal(oldPoll.status, 200);
  assert.equal(nodes.supportsLeadTurns(oldMach.id), true);
  assert.equal(nodes.reportedCapabilities(oldMach.id).lead_route_v1, false);

  // A malformed capability report must never acquire a grant through last-key wins.
  const duplicate = await fetch(app.url + '/api/node/poll', {
    method: 'POST', headers: { Authorization: 'Bearer ' + tokOld, 'Content-Type': 'application/json' },
    body: '{"protocol":7,"runs":[],"capabilities":{"lead_route_v1":false,"lead_route_v1":true}}',
  });
  assert.equal(duplicate.status, 400);
  // 1) New Host + New Node (Route A and Route B with same baseURL).
  const routeA = makeRoute(execId, 'login-1', ROUTE_A.provider);
  const routeB = makeRoute(execId, 'login-1', ROUTE_B.provider);
  const seg = f.ledger.ensureSegment(f.projectId, lead.id);
  const ctx = f.ledger.openContext({
    segmentId: seg.id,
    projectId: f.projectId,
    leadId: lead.id,
    hostMachineUid: newMach.uid,
    marker: 'm-v1-ab',
    launch: {},
    knowledge: [],
  });
  for (const [label, route] of [['A', routeA], ['B', routeB]] as const) {
    const msg = claim(f, f.ledger.receiveMessage({
      projectId: f.projectId, leadId: lead.id, channel: 'console', externalId: `m-${label}`, actor: 'console', text: `run-${label}`,
    }).id);
    const spec = frozenSpec(f, route);
    const res = await remote.runner.runTurn({
      projectId: f.projectId,
      leadId: lead.id,
      machineId: newMach.id,
      machineUid: newMach.uid,
      localAccess: 'readonly',
      context: ctx,
      message: msg,
      attached: [],
      prompt: 'sys',
      material: null,
      knowledgeCatalog: '',
      inputText: `run-${label}`,
      spec,
      turnTimeoutMs: 15_000,
      onDraft: () => {},
    });
    assert.equal(res.ok, true, res.error ?? '');
    assert.equal(res.finalText, `ok:${route.stamp.revision.slice(0, 12)}:${route.provider.api}:secret=true:base=false`);
  }
  assert.equal(seenContexts.length, 2);
  assert.equal(seenContexts[0]!.baseUrl, undefined);
  assert.equal(seenContexts[0]!.route?.stamp.revision, routeA.stamp.revision);
  assert.equal(seenContexts[1]!.route?.stamp.revision, routeB.stamp.revision);
  assert.equal(readFileSync(counterFile, 'utf8').trim().split('\n').length, 2);

  // 2) New Host + Old Node -> MUST queue (notDelivered: true), zero command sent, zero auth minted, no downgrade/reroute!
  const msgOld = f.ledger.getMessage(f.ledger.receiveMessage({
    projectId: f.projectId, leadId: lead.id, channel: 'console', externalId: 'm-old-node', actor: 'console', text: 'queue-me',
  }).id);
  const queued = await remote.runner.runTurn({
    projectId: f.projectId,
    leadId: lead.id,
    machineId: oldMach.id,
    machineUid: oldMach.uid,
    localAccess: 'readonly',
    context: ctx,
    message: msgOld,
    attached: [],
    prompt: 'sys',
    material: null,
    knowledgeCatalog: '',
    inputText: 'queue-me',
    spec: frozenSpec(f, routeA),
    turnTimeoutMs: 5_000,
    onDraft: () => {},
  });
  assert.equal(queued.ok, false);
  assert.equal(queued.notDelivered, true);
  assert.equal(queued.toolsAdmitted, 0);
  assert.equal(leadTurnAuth.activeCount(), 0);
  assert.equal(readFileSync(counterFile, 'utf8').trim().split('\n').length, 2);

  // 3) Old Host + New Node -> v1 command missing lead_route stamp is refused BEFORE POST /credential!
  let credFetches = 0;
  const oldHostDir = join(dir, 'node-old-host');
  mkdirSync(oldHostDir, { recursive: true });
  const oldHostClient = createClient({
    executors: { questions: [] },
    dataDir: oldHostDir,
    origin: 'http://127.0.0.1:1',
    token: tokNew,
    facts: newFacts,
    procs: IDLE_PROCS,
    lookupEnv: async () => ({
      env: { ...process.env, PATH: envPath, ...(process.platform === 'win32' ? { Path: envPath, PATHEXT: '.CMD;.EXE;.BAT;.COM' } : {}) },
    }),
    fetch: (async (url: string | URL, init?: RequestInit) => {
      const s = String(url);
      if (s.includes('/api/node/poll')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { cursor?: string | null };
        if (!body.cursor) {
          const cmd: NodeLeadTurnStart = {
            id: 'cmd-old-host-1',
            kind: 'lead_turn_start',
            turn_id: 'turn-old-host-1',
            project_id: f.projectId,
            lead_id: lead.id,
            executor: execId as NodeLeadTurnStart['executor'],
            local_access: 'readonly',
            system_prompt: 'sys',
            input_text: 'hi',
            marker: 'm-old-host',
            tier_text: TIER_HIGH.text,
            tools_names: [],
            timeout_ms: 10_000,
          };
          return new Response(JSON.stringify({ protocol: NODE_PROTOCOL, command: cmd, look_every_ms: 60_000, models_timeout_ms: 30_000, quota_timeout_ms: 30_000, sign_ins: [] }), { status: 200 });
        }
        return new Response(JSON.stringify({ protocol: NODE_PROTOCOL, command: null, look_every_ms: 60_000, models_timeout_ms: 30_000, quota_timeout_ms: 30_000, sign_ins: [] }), { status: 200 });
      }
      if (s.includes('/credential')) {
        credFetches += 1;
        return new Response(JSON.stringify({ tools_token: 'tok', credential_env: 'FAKE_V1_API_KEY', credential_value: FAKE_SECRET, base_url: 'http://127.0.0.1:41991/v1' }), { status: 200 });
      }
      if (s.includes('/api/node/report')) {
        const rep = JSON.parse(String(init?.body ?? '{}')) as { ok: boolean; result?: { started: boolean; not_started_phase?: string; error?: string } };
        assert.equal(rep.ok, true);
        assert.equal(rep.result?.started, false);
        assert.equal(rep.result?.not_started_phase, 'executor');
        oldHostAbort.abort();
        return new Response(JSON.stringify({ accepted: true }), { status: 202 });
      }
      return new Response('{}', { status: 200 });
    }) as typeof globalThis.fetch,
    log,
  });
  const oldHostAbort = new AbortController();
  await oldHostClient.run(oldHostAbort.signal).catch(() => {});
  assert.equal(credFetches, 0, 'Old Host missing lead_route must refuse BEFORE POST /credential');
  assert.equal(readFileSync(counterFile, 'utf8').trim().split('\n').length, 2);

  // 4) Legacy driver on New Host accepts empty body, {}, and pre-v1 {"protocol":7}, while rejecting v1 echo & duplicate keys & nulls!
  const legacyLead = f.ledger.createLead(f.projectId, {
    name: 'legacy分管',
    charter: '测试旧驱动兼容',
    placement_mode: 'machine',
    placement_machines: [oldMach.id],
    offline_policy: 'queue',
    local_access: 'readonly',
  }, USER);
  const legacySeg = f.ledger.ensureSegment(f.projectId, legacyLead.id);
  const legacyCtx = f.ledger.openContext({
    segmentId: legacySeg.id,
    projectId: f.projectId,
    leadId: legacyLead.id,
    hostMachineUid: oldMach.uid,
    marker: 'm-legacy',
    launch: {},
    knowledge: [],
  });
  const legacyMsg = f.ledger.getMessage(f.ledger.receiveMessage({
    projectId: f.projectId, leadId: legacyLead.id, channel: 'console', externalId: 'm-legacy', actor: 'console', text: 'legacy',
  }).id);
  const oldPollWait = nodes.poll(oldMach.id, { runs: [], facts: oldFacts, capabilities: { lead_turns: true } });
  const legacyTurn = remote.runner.runTurn({
    projectId: f.projectId,
    leadId: legacyLead.id,
    machineId: oldMach.id,
    machineUid: oldMach.uid,
    localAccess: 'readonly',
    context: legacyCtx,
    message: legacyMsg,
    attached: [],
    prompt: 'sys',
    material: null,
    knowledgeCatalog: '',
    inputText: 'legacy',
    spec: { claude: ['claude'], executor: 'claude', token: 'legacy-tok' },
    turnTimeoutMs: 10_000,
    onDraft: () => {},
  });
  const legacyStart = await oldPollWait;
  assert.equal(legacyStart?.kind, 'lead_turn_start');
  assert.equal('lead_route' in legacyStart, false);

  const postCred = (rawBody: string) => fetch(`${app.url}/api/node/lead-turns/${encodeURIComponent(legacyStart.turn_id)}/credential`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${tokOld}`, 'Content-Type': 'application/json' },
    body: rawBody,
  });

  // Valid legacy bodies: empty, {}, and exact pre-v1 {"protocol":7}.
  for (const validBody of ['', '{}', JSON.stringify({ protocol: NODE_PROTOCOL })]) {
    const res = await postCred(validBody);
    assert.equal(res.status, 200, `legacy body ${validBody} should succeed`);
    const json = (await res.json()) as NodeLeadTurnCredentialAnswer;
    assert.equal(json.lead_route, undefined);
    assert.ok(json.tools_token.length >= 32);
  }
  // Invalid bodies on legacy turn: duplicate protocol key, null protocol, wrong protocol, extra keys, v1 echo.
  assert.equal((await postCred('{"protocol":7,"protocol":7}')).status, 400);
  assert.equal((await postCred('{"protocol":null}')).status, 400);
  assert.equal((await postCred('{"protocol":6}')).status, 400);
  assert.equal((await postCred('{"protocol":7,"lead_route":null}')).status, 400);
  assert.equal((await postCred(JSON.stringify({ lead_route: routeA.stamp, tier_text: TIER_HIGH.text }))).status, 409);

  nodes.report(oldMach.id, legacyStart.id, true, { turn_id: legacyStart.turn_id, started: false, error: 'done' });
  await legacyTurn;

  // Canary secret & URL must NEVER appear in logs.
  for (const line of logs) {
    assert.equal(line.includes(FAKE_SECRET), false, 'secret leaked in log');
    assert.equal(line.includes('127.0.0.1:41991'), false, 'route URL leaked in log');
  }
});

test('HTTP credential echo rejects missing echo, same-table tier swap, route swap, duplicate JSON keys, oversized body, and leak-free 400/409 errors', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-v1-echo-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const execId = 'fake-v1-echo';
  registerSyntheticV1Adapter(t, execId, { cmdName: 'fake-v1-cli' });

  const f = fixture(t);
  const tok = 'c'.repeat(64);
  f.ledger.joinMachine({ id: 'node-echo', host: 'echo.local', nodeId: 'node-echo-1', tokenHash: sha256(tok), platform: 'linux', source: null, ephemeral: false }, USER);
  const mach = f.ledger.getMachine('node-echo')!;
  f.ledger.setProjectPlacement(f.projectId, { placement_mode: 'machine', placement_machines: [mach.id], offline_policy: 'queue', local_access: 'readonly' }, USER);

  const nodes = createNodes({
    ...NODES_TUNED,
    ledger: f.ledger,
    pollHoldMs: () => 2_000,
    commandTimeoutMs: () => 5_000,
    joinTtlMs: () => SETTINGS['node.joinTtlMs'].default,
    gapSlackMs: () => SETTINGS['node.gapSlackMs'].default,
    log: () => {},
  });
  const auth = createLeadTurnAuth({ isWritable: () => true, isMachineConnected: (id) => nodes.connected(id) });
  const remote = createRemoteLeadTurns({ ledger: f.ledger, nodes, logins: loginStore(f), leadTurnAuth: auth, toolNamesFor: () => ['get_project'], log: () => {} });
  const app = await consoleApp(t, { f, nodes, leadTurnAuth: auth, remoteLeadTurns: remote });

  const routeA = makeRoute(execId, 'login-1', ROUTE_A.provider);
  const routeB = makeRoute(execId, 'login-1', ROUTE_B.provider);
  const facts: NodeFacts = { node_id: 'node-echo-1', name: 'node-echo', platform: 'linux', hostname: 'echo.local' };
  const poll = nodes.poll(mach.id, { runs: [], facts, capabilities: { lead_turns: true, lead_route_v1: true } });

  const seg = f.ledger.ensureSegment(f.projectId, null);
  const ctx = f.ledger.openContext({ segmentId: seg.id, projectId: f.projectId, leadId: null, hostMachineUid: mach.uid, marker: 'm-echo', launch: {}, knowledge: [] });
  const msg = claim(f, f.ledger.receiveMessage({ projectId: f.projectId, leadId: null, channel: 'console', externalId: 'm-e1', actor: 'console', text: 'check' }).id);

  // Use routeB (which lists both fixture-x/high and fixture-y/low) to test same-table tier swap!
  const request = {
    projectId: f.projectId, leadId: null, machineId: mach.id, machineUid: mach.uid, localAccess: 'readonly' as const,
    context: ctx, message: msg, attached: [], prompt: 'sys', material: null, knowledgeCatalog: '',
    inputText: 'check', spec: frozenSpec(f, routeB), turnTimeoutMs: 10_000, onDraft: () => {},
  };
  const missing = createRemoteLeadTurns({ ledger: f.ledger, nodes, leadTurnAuth: auth, toolNamesFor: () => [], log: () => {} });
  assert.equal((await missing.runner.runTurn(request)).notDelivered, true);
  for (const change of [{ expectedStamp: routeA.stamp }, { loginVersion: undefined }, { routeCurrent: undefined },
    { routeCurrent: () => false }, { baseUrl: ROUTE_A.provider.baseURL as string }]) {
    assert.equal((await remote.runner.runTurn({ ...request, spec: { ...request.spec, ...change } })).notDelivered, true);
  }
  const running = remote.runner.runTurn(request);
  const start = await poll;
  assert.equal(start?.kind, 'lead_turn_start');
  assert.deepEqual(start.lead_route, routeB.stamp);
  assert.equal(start.tier_text, TIER_HIGH.text);
  assert.equal(JSON.stringify(start).includes(FAKE_SECRET), false);
  assert.equal(JSON.stringify(start).includes('127.0.0.1:41991'), false);

  const postRaw = (raw: string) => fetch(`${app.url}/api/node/lead-turns/${encodeURIComponent(start.turn_id)}/credential`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' },
    body: raw,
  });

  // 1) Missing echo (empty, {}, {"protocol":7}) -> 409, zero secret.
  for (const body of ['', '{}', JSON.stringify({ protocol: NODE_PROTOCOL })]) {
    const r = await postRaw(body);
    const text = await r.text();
    assert.equal(r.status, 409);
    assert.equal(text.includes(FAKE_SECRET), false);
    assert.equal(text.includes('tools_token'), false);
  }
  // 2) Same-table tier swap (fixture-x/high -> fixture-y/low on same stamp B) -> 409, zero secret.
  {
    const r = await postRaw(JSON.stringify({ lead_route: routeB.stamp, tier_text: TIER_LOW_Y.text }));
    const text = await r.text();
    assert.equal(r.status, 409);
    assert.equal(text.includes(FAKE_SECRET), false);
    assert.equal(text.includes('fixture-y'), false);
  }
  // 3) Route stamp substitution (stamp A instead of stamp B) -> 409, zero secret.
  {
    const r = await postRaw(JSON.stringify({ lead_route: routeA.stamp, tier_text: TIER_HIGH.text }));
    const text = await r.text();
    assert.equal(r.status, 409);
    assert.equal(text.includes(FAKE_SECRET), false);
    assert.equal(text.includes(routeB.stamp.revision), false);
  }
  // 4) Duplicate JSON keys in raw request body -> 400 (cannot be collapsed by JSON.parse!).
  {
    const dup = `{"lead_route":${JSON.stringify(routeA.stamp)},"lead_route":${JSON.stringify(routeB.stamp)},"tier_text":${JSON.stringify(TIER_HIGH.text)}}`;
    const r = await postRaw(dup);
    assert.equal(r.status, 400);
    assert.equal((await r.text()).includes(FAKE_SECRET), false);
  }
  // 5) Explicit null / unknown version -> 400.
  assert.equal((await postRaw(JSON.stringify({ lead_route: null, tier_text: TIER_HIGH.text }))).status, 400);
  assert.equal((await postRaw(JSON.stringify({ lead_route: { ...routeB.stamp, v: 2 }, tier_text: TIER_HIGH.text }))).status, 400);

  // 6) Exact matching echo -> 200 with full lead_route and NO base_url/provider!
  {
    const r = await postRaw(JSON.stringify({ lead_route: routeB.stamp, tier_text: TIER_HIGH.text }));
    assert.equal(r.status, 200);
    const json = (await r.json()) as NodeLeadTurnCredentialAnswer;
    assert.deepEqual(json.lead_route, routeB);
    assert.equal(json.base_url, undefined);
    assert.equal(json.provider, undefined);
    assert.equal(json.credential_env, 'FAKE_V1_API_KEY');
    assert.equal(json.credential_value, FAKE_SECRET);
  }

  // 7) Oversized body (> LEAD_ROUTE_MAX_BYTES) -> 413 (close connection so server stops reading immediately).
  {
    const over = await fetch(`${app.url}/api/node/lead-turns/${encodeURIComponent(start.turn_id)}/credential`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json', Connection: 'close' },
      body: '{"a":"' + 'x'.repeat(260 * 1024) + '"}',
    });
    assert.equal(over.status, 413);
  }

  nodes.report(mach.id, start.id, true, { turn_id: start.turn_id, started: false, error: 'finished' });
  await running;
});

test('Node refuses duplicate JSON keys in credential response, tampered/substituted/extra-field/no-effort routes, ambiguous base_url, wrong credential_env, missing executable, and mutated replays', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-v1-node-def-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const execId = 'fake-v1-node';
  const counterFile = join(dir, 'launches.log');
  const { envPath } = makeFakeExecutable(dir, 'fake-v1-node-cli', fakeRouteEchoScript(counterFile));
  registerSyntheticV1Adapter(t, execId, { cmdName: 'fake-v1-node-cli' });

  const routeA = makeRoute(execId, 'login-1', ROUTE_A.provider);
  const routeB = makeRoute(execId, 'login-1', ROUTE_B.provider);
  const routeProto = makeRoute(execId, 'login-1', ROUTE_PROTO.provider);
  const routeNoEffort = makeRoute(execId, 'login-1', ROUTE_NO_EFFORT.provider);
  const extraFieldRoute = makeRoute(execId, 'login-1', { ...ROUTE_A.provider, extra: 'smuggled' });

  const runClientOnce = async (
    cmd: NodeLeadTurnStart,
    rawCredResponse: string,
    opts?: { missingBinary?: boolean },
  ) => {
    let credFetches = 0;
    let reported: { ok: boolean; result?: { started: boolean; not_started_phase?: string; error?: string }; error?: string } | undefined;
    const abort = new AbortController();
    const clientDataDir = join(dir, 'nd-' + Math.random().toString(36).slice(2));
    mkdirSync(clientDataDir, { recursive: true });
    const client = createClient({
      executors: { questions: [] },
      dataDir: clientDataDir,
      origin: 'http://127.0.0.1:1',
      token: 'd'.repeat(64),
      facts: { node_id: 'a1b2c3d4e5f60799', name: 'n-def', platform: process.platform, hostname: 'n-def' },
      procs: IDLE_PROCS,
      lookupEnv: async () => ({
        env: opts?.missingBinary
          ? { PATH: join(dir, 'empty-bin') }
          : { ...process.env, PATH: envPath, ...(process.platform === 'win32' ? { Path: envPath, PATHEXT: '.CMD;.EXE;.BAT;.COM' } : {}) },
      }),
      fetch: (async (url: string | URL, init?: RequestInit) => {
        const s = String(url);
        if (s.includes('/api/node/poll')) {
          const body = JSON.parse(String(init?.body ?? '{}')) as { cursor?: string | null };
          if (body.cursor) {
            await sleep(500, undefined, { signal: abort.signal }).catch(() => {});
            return new Response(JSON.stringify({
              protocol: NODE_PROTOCOL, command: null,
              look_every_ms: 60_000, models_timeout_ms: 30_000, quota_timeout_ms: 30_000, sign_ins: [],
            }), { status: 200 });
          }
          return new Response(JSON.stringify({
            protocol: NODE_PROTOCOL,
            command: cmd,
            look_every_ms: 60_000,
            models_timeout_ms: 30_000,
            quota_timeout_ms: 30_000,
            sign_ins: [],
          }), { status: 200 });
        }
        if (s.includes('/credential')) {
          credFetches += 1;
          return new Response(rawCredResponse, { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        if (s.includes('/api/node/report')) {
          reported = JSON.parse(String(init?.body ?? '{}'));
          abort.abort();
          return new Response(JSON.stringify({ accepted: true }), { status: 202 });
        }
        return new Response('{}', { status: 200 });
      }) as typeof globalThis.fetch,
      log: () => {},
    });
    await client.run(abort.signal).catch((e) => { throw e; });
    return { credFetches, reported };
  };

  const baseCmd = (turnId: string, stamp: LeadRouteStamp = routeA.stamp): NodeLeadTurnStart => ({
    id: `cmd-${turnId}`,
    kind: 'lead_turn_start',
    turn_id: turnId,
    project_id: 'proj-1',
    lead_id: null,
    executor: execId as NodeLeadTurnStart['executor'],
    local_access: 'readonly',
    system_prompt: 'sys',
    input_text: 'hi',
    marker: 'm-def',
    tier_text: TIER_HIGH.text,
    tools_names: [],
    timeout_ms: 10_000,
    lead_route: stamp,
  });

  // 1) Missing executable refuses BEFORE POST /credential!
  const missing = await runClientOnce(baseCmd('t-missing'), '{}', { missingBinary: true });
  assert.equal(missing.credFetches, 0, JSON.stringify(missing));
  assert.equal(missing.reported?.result?.started, false, JSON.stringify(missing));
  assert.equal(missing.reported?.result?.not_started_phase, 'executor');

  // 2) Duplicate JSON keys in raw credential response (e.g. duplicated baseURL inside provider) -> refused!
  const dupProviderRaw = `{"tools_token":"tok-1","credential_env":"FAKE_V1_API_KEY","credential_value":${JSON.stringify(FAKE_SECRET)},"lead_route":{"stamp":${JSON.stringify(routeA.stamp)},"provider":{"line":"custom","api":"openai-completions","baseURL":"http://127.0.0.1:41991/v1","baseURL":"http://127.0.0.1:41991/v1","models":[{"id":"fixture-x","efforts":["high"],"image":true}]}}}`;
  const badResponses: [string, NodeLeadTurnStart, string][] = [
    ['duplicate_key', baseCmd('t-dup'), dupProviderRaw],
    ['payload_substitution', baseCmd('t-sub'), JSON.stringify({ tools_token: 'tok', credential_env: 'FAKE_V1_API_KEY', credential_value: FAKE_SECRET, lead_route: routeProto })],
    ['stamp_tamper', baseCmd('t-tamper'), JSON.stringify({ tools_token: 'tok', credential_env: 'FAKE_V1_API_KEY', credential_value: FAKE_SECRET, lead_route: { stamp: routeA.stamp, provider: { ...ROUTE_A.provider, api: ROUTE_B.provider.api } } })],
    ['no_route_downgrade', baseCmd('t-noroute'), JSON.stringify({ tools_token: 'tok', credential_env: 'FAKE_V1_API_KEY', credential_value: FAKE_SECRET, base_url: 'http://127.0.0.1:41991/v1' })],
    ['ambiguous_base_url', baseCmd('t-ambig'), JSON.stringify({ tools_token: 'tok', credential_env: 'FAKE_V1_API_KEY', credential_value: FAKE_SECRET, lead_route: routeA, base_url: 'http://127.0.0.1:41991/v1' })],
    ['explicit_null_base_url', baseCmd('t-nullbase'), JSON.stringify({ tools_token: 'tok', credential_env: 'FAKE_V1_API_KEY', credential_value: FAKE_SECRET, lead_route: routeA, base_url: null })],
    ['extra_field_projection_mismatch', baseCmd('t-extra', extraFieldRoute.stamp), JSON.stringify({ tools_token: 'tok', credential_env: 'FAKE_V1_API_KEY', credential_value: FAKE_SECRET, lead_route: extraFieldRoute })],
    ['unlisted_effort', baseCmd('t-noeffort', routeNoEffort.stamp), JSON.stringify({ tools_token: 'tok', credential_env: 'FAKE_V1_API_KEY', credential_value: FAKE_SECRET, lead_route: routeNoEffort })],
    ['wrong_cred_env', baseCmd('t-badenv'), JSON.stringify({ tools_token: 'tok', credential_env: 'WRONG_API_KEY', credential_value: FAKE_SECRET, lead_route: routeA })],
    ['missing_cred_value', baseCmd('t-noval'), JSON.stringify({ tools_token: 'tok', credential_env: 'FAKE_V1_API_KEY', credential_value: '', lead_route: routeA })],
  ];

  for (const [label, cmd, raw] of badResponses) {
    const res = await runClientOnce(cmd, raw);
    assert.equal(res.credFetches, 1, `${label}: expected 1 cred fetch`);
    assert.equal(res.reported?.ok, true, `${label}: expected structured refusal report`);
    assert.equal(res.reported?.result?.started, false, `${label}: must refuse launch`);
    assert.equal(res.reported?.result?.not_started_phase, 'credential', `${label}: phase=credential`);
    assert.equal((res.reported?.result?.error ?? '').includes(FAKE_SECRET), false, `${label}: must not leak secret`);
  }
  assert.throws(() => readFileSync(counterFile, 'utf8'), 'zero processes should have launched across all refusals');

  // 3) Replay check on LeadTurnManager: exact replay returns original state without re-spawning; mutated replay refuses!
  const mgr = createLeadTurnManager({
    dataDir: join(dir, 'mgr-replay'),
    origin: 'http://127.0.0.1:1',
    lookupEnv: async () => ({ ...process.env, PATH: envPath, ...(process.platform === 'win32' ? { Path: envPath, PATHEXT: '.CMD;.EXE;.BAT;.COM' } : {}) }),
  });
  const firstCmd: NodeLeadTurnStart = { ...baseCmd('t-replay-1', routeA.stamp), attempt_seq: 3 };
  const validSecrets: NodeLeadTurnCredentialAnswer = {
    tools_token: 'tok-replay',
    credential_env: 'FAKE_V1_API_KEY',
    credential_value: FAKE_SECRET,
    lead_route: routeA,
  };
  const started = await mgr.start(firstCmd, validSecrets);
  assert.equal(started.started, true);
  // Identical replay -> returns original turn state, launch count stays 1!
  const sameReplay = await mgr.start({ ...firstCmd, id: 'cmd-replay-same' }, validSecrets);
  assert.equal(sameReplay.started, true);
  assert.equal(sameReplay.pid, started.pid);
  // Mutated stamp / tier / project / lead / marker / attempt_seq -> REFUSED!
  for (const mutated of [
    { ...firstCmd, lead_route: routeB.stamp },
    { ...firstCmd, tier_text: TIER_LOW_Y.text },
    { ...firstCmd, project_id: 'proj-other' },
    { ...firstCmd, lead_id: 'lead-other' },
    { ...firstCmd, marker: 'm-other' },
    { ...firstCmd, attempt_seq: 4 },
  ]) {
    const refused = await mgr.start(mutated, validSecrets);
    assert.equal(refused.started, false);
  }
  await waitUntil(() => mgr.status('t-replay-1').state === 'completed', 10_000);
  assert.equal(readFileSync(counterFile, 'utf8').trim().split('\n').length, 1, 'replay must never spawn a second process');
});

test('Revocation before/after credential pickup and before/after tool submission preserves admittedCount, blocks list/call, and stops cleanly on reconnect', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-v1-revoke-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const execId = 'fake-v1-revoke';
  registerSyntheticV1Adapter(t, execId, { cmdName: 'fake-v1-cli' });

  const f = fixture(t);
  const tok = 'e'.repeat(64);
  f.ledger.joinMachine({ id: 'rev-node', host: 'rev.local', nodeId: 'node-rev-1', tokenHash: sha256(tok), platform: 'linux', source: null, ephemeral: false }, USER);
  const mach = f.ledger.getMachine('rev-node')!;
  f.ledger.setProjectPlacement(f.projectId, { placement_mode: 'machine', placement_machines: [mach.id], offline_policy: 'queue', local_access: 'readonly' }, USER);

  let currentProvider: Provider = ROUTE_A.provider;
  const loginId = 'login-synth-v1';
  f.ledger.putAccount({
    id: loginId,
    name: 'SynthV1',
    executor: execId,
    provider: ROUTE_A.provider,
    tiers: { standard: TIER_HIGH },
  }, USER, 'cred-ref-1');
  const logins = {
    list: () => [{ id: loginId, name: 'SynthV1', executor: execId, provider: currentProvider, tiers: { standard: TIER_HIGH } }],
    get: (id: string) => (id === loginId ? { id: loginId, name: 'SynthV1', executor: execId, provider: currentProvider, tiers: { standard: TIER_HIGH } } : undefined),
  };
  f.ledger.setProjectRouter(f.projectId, loginId, 'standard', USER);
  f.ledger.setProjectLogins(f.projectId, [loginId], USER, 'selected');

  let nowMs = 2_000_000;
  const nodes = createNodes({
    ...NODES_TUNED,
    ledger: f.ledger,
    now: () => nowMs,
    pollHoldMs: () => 2_000,
    commandTimeoutMs: () => 5_000,
    joinTtlMs: () => SETTINGS['node.joinTtlMs'].default,
    gapSlackMs: () => SETTINGS['node.gapSlackMs'].default,
    log: () => {},
  });
  const auth = createLeadTurnAuth({ isWritable: () => true, isMachineConnected: (id) => nodes.connected(id), now: () => nowMs });
  const remote = createRemoteLeadTurns({
    ledger: f.ledger,
    nodes,
    logins,
    leadTurnAuth: auth,
    toolNamesFor: () => ['get_project'],
    pollIntervalMs: 40,
    commandTimeoutMs: 5_000,
    now: () => nowMs,
    log: () => {},
  });
  const app = await consoleApp(t, { f, nodes, leadTurnAuth: auth, remoteLeadTurns: remote });

  const facts: NodeFacts = { node_id: 'node-rev-1', name: 'rev-node', platform: 'linux', hostname: 'rev.local' };
  const routeA = makeRoute(execId, loginId, ROUTE_A.provider);
  const seg = f.ledger.ensureSegment(f.projectId, null);
  const ctx = f.ledger.openContext({ segmentId: seg.id, projectId: f.projectId, leadId: null, hostMachineUid: mach.uid, marker: 'm-rev', launch: {}, knowledge: [] });

  // A) Revoke BEFORE credential pickup via route change (A -> B on same baseURL) -> HTTP 409, zero secret, cannot resurrect even if reverted!
  {
    const poll = nodes.poll(mach.id, { runs: [], facts, capabilities: { lead_turns: true, lead_route_v1: true } });
    const msg = claim(f, f.ledger.receiveMessage({ projectId: f.projectId, leadId: null, channel: 'console', externalId: 'r-pre', actor: 'console', text: 'pre' }).id);
    const turn = remote.runner.runTurn({
      projectId: f.projectId, leadId: null, machineId: mach.id, machineUid: mach.uid, localAccess: 'readonly',
      context: ctx, message: msg, attached: [], prompt: 'sys', material: null, knowledgeCatalog: '', inputText: 'pre',
      spec: frozenSpec(f, routeA),
      turnTimeoutMs: 10_000, onDraft: () => {},
    });
    const start = await poll;
    assert.equal(start?.kind, 'lead_turn_start');
    // Mutate provider from A to B BEFORE pickup!
    currentProvider = ROUTE_B.provider;
    const res1 = await fetch(`${app.url}/api/node/lead-turns/${encodeURIComponent(start.turn_id)}/credential`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ lead_route: routeA.stamp, tier_text: TIER_HIGH.text }),
    });
    assert.equal(res1.status, 409);
    assert.equal((await res1.text()).includes(FAKE_SECRET), false);
    // Revert back to A -> MUST remain permanently revoked!
    currentProvider = ROUTE_A.provider;
    const res2 = await fetch(`${app.url}/api/node/lead-turns/${encodeURIComponent(start.turn_id)}/credential`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ lead_route: routeA.stamp, tier_text: TIER_HIGH.text }),
    });
    assert.equal(res2.status, 409);
    nodes.report(mach.id, start.id, true, { turn_id: start.turn_id, started: false, error: 'revoked' });
    const out = await turn;
    assert.equal(out.ok, false);
    assert.equal(out.toolsAdmitted, 0);
  }

  // B) Revoke AFTER credential pickup, BEFORE tools/list -> tools/list returns 401!
  {
    const poll = nodes.poll(mach.id, { runs: [], facts, capabilities: { lead_turns: true, lead_route_v1: true } });
    const msg = claim(f, f.ledger.receiveMessage({ projectId: f.projectId, leadId: null, channel: 'console', externalId: 'r-list', actor: 'console', text: 'list' }).id);
    const turn = remote.runner.runTurn({
      projectId: f.projectId, leadId: null, machineId: mach.id, machineUid: mach.uid, localAccess: 'readonly',
      context: ctx, message: msg, attached: [], prompt: 'sys', material: null, knowledgeCatalog: '', inputText: 'list',
      spec: frozenSpec(f, routeA),
      turnTimeoutMs: 10_000, onDraft: () => {},
    });
    const start = await poll;
    assert.equal(start?.kind, 'lead_turn_start');
    const pickup = await fetch(`${app.url}/api/node/lead-turns/${encodeURIComponent(start.turn_id)}/credential`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ lead_route: routeA.stamp, tier_text: TIER_HIGH.text }),
    });
    assert.equal(pickup.status, 200);
    const cred = (await pickup.json()) as NodeLeadTurnCredentialAnswer;

    // Route drifts to protocolOnly BEFORE tools/list -> tools/list MUST return 401!
    currentProvider = ROUTE_PROTO.provider;
    const listRes = await fetch(`${app.url}${NODE_LEAD_TOOLS_PREFIX}/list`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cred.tools_token}` },
    });
    assert.equal(listRes.status, 401);
    currentProvider = ROUTE_A.provider;
    nodes.report(mach.id, start.id, true, { turn_id: start.turn_id, started: false, error: 'revoked at list' });
    const out = await turn;
    assert.equal(out.toolsAdmitted, 0);
  }

  // C) Tool call succeeds (admittedCount=1), then stopTurn while offline preserves admittedCount=1, persists lead_stop, and delivers stop ONLY to original registration on reconnect!
  {
    const pollAbort = new AbortController();
    const poll = nodes.poll(mach.id, { runs: [], facts, capabilities: { lead_turns: true, lead_route_v1: true } }, pollAbort.signal);
    const msg = claim(f, f.ledger.receiveMessage({ projectId: f.projectId, leadId: null, channel: 'console', externalId: 'r-tool-stop', actor: 'console', text: 'tool' }).id);
    const turn = remote.runner.runTurn({
      projectId: f.projectId, leadId: null, machineId: mach.id, machineUid: mach.uid, localAccess: 'readonly',
      context: ctx, message: msg, attached: [], prompt: 'sys', material: null, knowledgeCatalog: '', inputText: 'tool',
      spec: frozenSpec(f, routeA),
      turnTimeoutMs: 15_000, onDraft: () => {},
    });
    const start = await poll;
    assert.equal(start?.kind, 'lead_turn_start');
    const pickup = await fetch(`${app.url}/api/node/lead-turns/${encodeURIComponent(start.turn_id)}/credential`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ lead_route: routeA.stamp, tier_text: TIER_HIGH.text }),
    });
    assert.equal(pickup.status, 200);
    const cred = (await pickup.json()) as NodeLeadTurnCredentialAnswer;

    // 1st tool call succeeds!
    const call1 = await fetch(`${app.url}${NODE_LEAD_TOOLS_PREFIX}/call`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cred.tools_token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'get_project', arguments: {} }),
    });
    assert.equal(call1.status, 200);
    assert.equal(((await call1.json()) as { isError?: boolean }).isError, undefined);

    nodes.report(mach.id, start.id, true, { turn_id: start.turn_id, started: true, pid: 4321 });

    // Simulate node disconnect, then stopTurn!
    nodes.leave(mach.id);
    await remote.stopTurn(f.projectId, null);

    // 2nd tool call after stopTurn MUST be rejected (401)!
    const call2 = await fetch(`${app.url}${NODE_LEAD_TOOLS_PREFIX}/call`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cred.tools_token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'get_project', arguments: {} }),
    });
    assert.equal(call2.status, 401);

    const out = await turn;
    assert.equal(out.ok, false);
    assert.equal(out.outcomeUnknown, true);
    assert.equal(out.toolsAdmitted, 1, 'stopTurn must preserve admittedCount before revoking token');
    // Pending stop MUST remain recorded in ledger for deferred delivery to original registration!
    assert.equal(f.ledger.leadStops.list().some((s) => s.turnId === start.turn_id && s.machineUid === mach.uid), true);

    // Reconnect original registration -> onNodePoll delivers lead_turn_stop for original turn_id!
    const reconnectPoll = nodes.poll(mach.id, { runs: [], facts, cursor: start.id, capabilities: { lead_turns: true, lead_route_v1: true } });
    remote.onNodePoll(mach.id);
    const stopCmd = await reconnectPoll;
    assert.equal(stopCmd?.kind, 'lead_turn_stop');
    assert.equal(stopCmd.turn_id, start.turn_id);
    nodes.report(mach.id, stopCmd.id, true, { stopped: true, state: 'interrupted' });
    await waitUntil(() => f.ledger.leadStops.list().length === 0);
  }
});

test('External origin on v1 driver suspends without issuing credentials or commands, and pause epoch invalidates pending pickup', async (t) => {
  const execId = 'fake-v1-ext';
  registerSyntheticV1Adapter(t, execId, { cmdName: 'fake-v1-cli' });

  const f = fixture(t);
  const tok = 'f'.repeat(64);
  f.ledger.joinMachine({ id: 'ext-node', host: 'ext.local', nodeId: 'node-ext-1', tokenHash: sha256(tok), platform: 'linux', source: null, ephemeral: false }, USER);
  const mach = f.ledger.getMachine('ext-node')!;
  f.ledger.setProjectPlacement(f.projectId, { placement_mode: 'machine', placement_machines: [mach.id], offline_policy: 'queue', local_access: 'readonly' }, USER);

  const nodes = createNodes({
    ...NODES_TUNED,
    ledger: f.ledger,
    pollHoldMs: () => 2_000,
    commandTimeoutMs: () => 5_000,
    joinTtlMs: () => SETTINGS['node.joinTtlMs'].default,
    gapSlackMs: () => SETTINGS['node.gapSlackMs'].default,
    log: () => {},
  });
  const auth = createLeadTurnAuth({ isWritable: () => true, isMachineConnected: (id) => nodes.connected(id) });
  const remote = createRemoteLeadTurns({ ledger: f.ledger, nodes, logins: loginStore(f), leadTurnAuth: auth, toolNamesFor: () => ['get_project'], log: () => {} });
  const app = await consoleApp(t, { f, nodes, leadTurnAuth: auth, remoteLeadTurns: remote });

  const facts: NodeFacts = { node_id: 'node-ext-1', name: 'ext-node', platform: 'linux', hostname: 'ext.local' };
  const routeA = makeRoute(execId, 'login-1', ROUTE_A.provider);
  const seg = f.ledger.ensureSegment(f.projectId, null);
  const ctx = f.ledger.openContext({ segmentId: seg.id, projectId: f.projectId, leadId: null, hostMachineUid: mach.uid, marker: 'm-ext', launch: {}, knowledge: [] });

  await nodes.poll(mach.id, { runs: [], facts, capabilities: { lead_turns: true, lead_route_v1: true } });

  // 1) External origin message on v1 driver MUST suspend without issuing token or sending command!
  f.ledger.setWhitelist({ console: ['console'], trigger: ['inbound:ext'] }, USER);
  const extMsg = claim(f, f.ledger.receiveMessage({
    projectId: f.projectId, leadId: null, channel: 'trigger', actor: 'inbound:ext', externalId: 'ext-1', text: 'external ask',
  }).id);
  const extRes = await remote.runner.runTurn({
    projectId: f.projectId, leadId: null, machineId: mach.id, machineUid: mach.uid, localAccess: 'readonly',
    context: ctx, message: extMsg, attached: [], prompt: 'sys', material: null, knowledgeCatalog: '', inputText: 'external ask',
    spec: frozenSpec(f, routeA),
    turnTimeoutMs: 5_000, onDraft: () => {},
  });
  assert.equal(extRes.ok, false);
  assert.equal(extRes.notDelivered, true);
  assert.equal(extRes.executionSuspended, true);
  assert.equal(auth.activeCount(), 0);

  // 2) Pause/resume epoch bump between lead_turn_start and credential pickup -> 409 even after unpausing!
  const poll = nodes.poll(mach.id, { runs: [], facts, capabilities: { lead_turns: true, lead_route_v1: true } });
  const ownerMsg = claim(f, f.ledger.receiveMessage({
    projectId: f.projectId, leadId: null, channel: 'console', actor: 'console', externalId: 'own-1', text: 'owner ask',
  }).id);
  const running = remote.runner.runTurn({
    projectId: f.projectId, leadId: null, machineId: mach.id, machineUid: mach.uid, localAccess: 'readonly',
    context: ctx, message: ownerMsg, attached: [], prompt: 'sys', material: null, knowledgeCatalog: '', inputText: 'owner ask',
    spec: frozenSpec(f, routeA),
    turnTimeoutMs: 10_000, onDraft: () => {},
  });
  const start = await poll;
  if (start?.kind !== 'lead_turn_start') {
    throw new Error(`runTurn returned early: ${JSON.stringify(await running)}, placement=${JSON.stringify(remote.shouldHandle(f.projectId, null))}, cap=${JSON.stringify(nodes.reportedCapabilities(mach.id))}, conn=${nodes.connected(mach.id)}`);
  }
  f.ledger.setPause(true, USER);
  f.ledger.setPause(false, USER);
  const res = await fetch(`${app.url}/api/node/lead-turns/${encodeURIComponent(start.turn_id)}/credential`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ lead_route: routeA.stamp, tier_text: TIER_HIGH.text }),
  });
  assert.equal(res.status, 409);
  nodes.report(mach.id, start.id, true, { turn_id: start.turn_id, started: false, error: 'paused' });
  await running;
});

test('Legacy driver on New Node refuses v1 lead_route in command or credential response, and bridge backend never advertises lead_route_v1', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-v1-legacy-node-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const execId = 'fake-v1-legref';
  registerSyntheticV1Adapter(t, execId, { cmdName: 'fake-v1-cli' });
  const routeA = makeRoute(execId, 'login-1', ROUTE_A.provider);

  // 1) Bridge backend (`options.backend`) MUST advertise `lead_route_v1: false` and `lead_turns: false`.
  let seenCaps: Record<string, unknown> | undefined;
  const bridgeAbort = new AbortController();
  const bridgeDir = join(dir, 'bridge-node');
  mkdirSync(bridgeDir, { recursive: true });
  const bridgeClient = createClient({
    executors: { questions: [] },
    dataDir: bridgeDir,
    origin: 'http://127.0.0.1:1',
    token: '1'.repeat(64),
    facts: { node_id: 'a1b2c3d4e5f60701', name: 'bridge-box', platform: 'linux', hostname: 'bridge' },
    procs: IDLE_PROCS,
    backend: {
      probe: async () => ({ at: new Date().toISOString(), executors: [] }),
      start: async () => ({ code: 2, confirmed: false, pid: null, started_at: null }),
      stop: async () => ({ alive: false }),
      state: async () => ({ started: false, launcher_alive: false, pid_alive: false, marked: false, exit: null, unknown: null }),
      aliveRuns: async () => [],
      artifacts: async () => [],
      readOutput: async () => ({ base64: '', size: 0, mtime: 0 }),
      dropRun: async () => {},
      dropTaskCode: async () => {},
    },
    fetch: (async (url: string | URL, init?: RequestInit) => {
      if (String(url).includes('/api/node/poll')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { capabilities?: Record<string, unknown> };
        seenCaps = body.capabilities;
        bridgeAbort.abort();
      }
      return new Response(JSON.stringify({ protocol: NODE_PROTOCOL, command: null, look_every_ms: 60_000, models_timeout_ms: 30_000, quota_timeout_ms: 30_000, sign_ins: [] }), { status: 200 });
    }) as typeof globalThis.fetch,
    log: () => {},
  });
  await bridgeClient.run(bridgeAbort.signal).catch(() => {});
  assert.equal(seenCaps?.lead_route_v1, false);
  assert.equal(seenCaps?.lead_turns, false);

  // 2) Legacy driver (`claude`) refuses command carrying `lead_route` (valid stamp or explicit null) BEFORE `/credential`!
  const mgr = createLeadTurnManager({
    dataDir: join(dir, 'mgr-leg'),
    origin: 'http://127.0.0.1:1',
    lookupEnv: async () => ({ ...process.env }),
    customRunner: async () => ({ ok: true, final_text: 'should-not-run' }),
  });
  const baseLegacyCmd: NodeLeadTurnStart = {
    id: 'cmd-leg-1',
    kind: 'lead_turn_start',
    turn_id: 'turn-leg-1',
    project_id: 'p1',
    lead_id: null,
    executor: 'claude',
    local_access: 'readonly',
    system_prompt: 'sys',
    input_text: 'hi',
    marker: 'm-leg',
    tools_names: [],
    timeout_ms: 10_000,
  };
  for (const badRoute of [routeA.stamp, null]) {
    const prep = await mgr.prepareStart({ ...baseLegacyCmd, lead_route: badRoute as unknown as LeadRouteStamp }, true);
    assert.equal(prep.kind, 'refuse');
  }
  // 3) Legacy driver (`claude`) refuses `/credential` response carrying `lead_route` (valid route or explicit null)!
  for (const badCred of [
    { tools_token: 'tok-leg', lead_route: routeA },
    { tools_token: 'tok-leg', lead_route: null as unknown as LeadRoute },
  ]) {
    const started = await mgr.start({ ...baseLegacyCmd, turn_id: 'turn-leg-cred-' + Math.random() }, badCred);
    assert.equal(started.started, false);
  }
});

test('Mid-flight capability loss, re-registration, pre/post-tool route drift, and attempt_seq bump fail closed and keep stop/admittedCount accurate', async (t) => {
  const execId = 'fake-v1-mid';
  registerSyntheticV1Adapter(t, execId, { cmdName: 'fake-v1-cli' });
  const f = fixture(t);
  const tok = '7'.repeat(64);
  f.ledger.joinMachine({ id: 'mid-node', host: 'mid.local', nodeId: 'node-mid-1', tokenHash: sha256(tok), platform: 'linux', source: null, ephemeral: false }, USER);
  const mach = f.ledger.getMachine('mid-node')!;
  f.ledger.setProjectPlacement(f.projectId, { placement_mode: 'machine', placement_machines: [mach.id], offline_policy: 'queue', local_access: 'readonly' }, USER);

  const loginId = 'login-mid-v1';
  let currentProvider: Provider = ROUTE_A.provider;
  f.ledger.putAccount({ id: loginId, name: 'MidV1', executor: execId, provider: ROUTE_A.provider, tiers: { standard: TIER_HIGH } }, USER, 'cred-mid-1');
  const logins = {
    list: () => [{ id: loginId, name: 'MidV1', executor: execId, provider: currentProvider, tiers: { standard: TIER_HIGH } }],
    get: (id: string) => (id === loginId ? { id: loginId, name: 'MidV1', executor: execId, provider: currentProvider, tiers: { standard: TIER_HIGH } } : undefined),
  };
  f.ledger.setProjectRouter(f.projectId, loginId, 'standard', USER);
  f.ledger.setProjectLogins(f.projectId, [loginId], USER, 'selected');

  const nodes = createNodes({
    ...NODES_TUNED,
    ledger: f.ledger,
    pollHoldMs: () => 2_000,
    commandTimeoutMs: () => 5_000,
    joinTtlMs: () => SETTINGS['node.joinTtlMs'].default,
    gapSlackMs: () => SETTINGS['node.gapSlackMs'].default,
    log: () => {},
  });
  const auth = createLeadTurnAuth({ isWritable: () => true, isMachineConnected: (id) => nodes.connected(id) });
  const remote = createRemoteLeadTurns({ ledger: f.ledger, nodes, logins, leadTurnAuth: auth, toolNamesFor: () => ['get_project'], pollIntervalMs: 40, commandTimeoutMs: 5_000, log: () => {} });
  const app = await consoleApp(t, { f, nodes, leadTurnAuth: auth, remoteLeadTurns: remote });
  const facts: NodeFacts = { node_id: 'node-mid-1', name: 'mid-node', platform: 'linux', hostname: 'mid.local' };
  const routeA = makeRoute(execId, loginId, ROUTE_A.provider);
  const seg = f.ledger.ensureSegment(f.projectId, null);
  const ctx = f.ledger.openContext({ segmentId: seg.id, projectId: f.projectId, leadId: null, hostMachineUid: mach.uid, marker: 'm-mid', launch: {}, knowledge: [] });

  const makeSpec = () => frozenSpec(f, routeA);

  // 1) Capability drops (poll omits lead_route_v1) between lead_turn_start and /credential -> 409!
  {
    const poll = nodes.poll(mach.id, { runs: [], facts, capabilities: { lead_turns: true, lead_route_v1: true } });
    const msg = claim(f, f.ledger.receiveMessage({ projectId: f.projectId, leadId: null, channel: 'console', externalId: 'mid-cap', actor: 'console', text: 'cap' }).id);
    const turn = remote.runner.runTurn({
      projectId: f.projectId, leadId: null, machineId: mach.id, machineUid: mach.uid, localAccess: 'readonly',
      context: ctx, message: msg, attached: [], prompt: 'sys', material: null, knowledgeCatalog: '', inputText: 'cap',
      spec: makeSpec(), turnTimeoutMs: 10_000, onDraft: () => {},
    });
    const start = await poll;
    assert.equal(start?.kind, 'lead_turn_start');
    const dropAbort = new AbortController();
    const dropPoll = nodes.poll(mach.id, { runs: [], facts, cursor: start.id, capabilities: { lead_turns: true } }, dropAbort.signal);
    const res = await fetch(`${app.url}/api/node/lead-turns/${encodeURIComponent(start.turn_id)}/credential`, {
      method: 'POST', headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ lead_route: routeA.stamp, tier_text: TIER_HIGH.text }),
    });
    assert.equal(res.status, 409);
    nodes.report(mach.id, start.id, true, { turn_id: start.turn_id, started: false, error: 'cap dropped' });
    dropAbort.abort();
    await dropPoll;
    assert.equal((await turn).toolsAdmitted, 0);
  }

  // 2) Re-registration mid-flight rejects /credential AND prevents deferred stop from reaching new registration!
  {
    const poll = nodes.poll(mach.id, { runs: [], facts, capabilities: { lead_turns: true, lead_route_v1: true } });
    const msg = claim(f, f.ledger.receiveMessage({ projectId: f.projectId, leadId: null, channel: 'console', externalId: 'mid-rereg', actor: 'console', text: 'rereg' }).id);
    const turn = remote.runner.runTurn({
      projectId: f.projectId, leadId: null, machineId: mach.id, machineUid: mach.uid, localAccess: 'readonly',
      context: ctx, message: msg, attached: [], prompt: 'sys', material: null, knowledgeCatalog: '', inputText: 'rereg',
      spec: makeSpec(), turnTimeoutMs: 10_000, onDraft: () => {},
    });
    const start = await poll;
    assert.equal(start?.kind, 'lead_turn_start');
    const regMock = t.mock.method(f.ledger, 'getMachine', () => ({ ...mach, uid: 'rereg-uid-2' }));
    const res = await fetch(`${app.url}/api/node/lead-turns/${encodeURIComponent(start.turn_id)}/credential`, {
      method: 'POST', headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ lead_route: routeA.stamp, tier_text: TIER_HIGH.text }),
    });
    assert.equal(res.status, 409);
    regMock.mock.restore();
    nodes.report(mach.id, start.id, true, { turn_id: start.turn_id, started: false, error: 'rereg' });
    await turn;
  }

  // 3) Route drift (catalogOnly / imageOnly) BEFORE 1st tool call -> isError: true, 0 router calls, toolsAdmitted=0;
  //    Route drift AFTER 1st tool call -> 2nd tool call rejected, toolsAdmitted=1 preserved!
  for (const stage of ['before-first-tool', 'after-first-tool'] as const) {
    currentProvider = ROUTE_A.provider;
    const poll = nodes.poll(mach.id, { runs: [], facts, capabilities: { lead_turns: true, lead_route_v1: true } });
    const msg = claim(f, f.ledger.receiveMessage({ projectId: f.projectId, leadId: null, channel: 'console', externalId: `mid-${stage}`, actor: 'console', text: stage }).id);
    const turn = remote.runner.runTurn({
      projectId: f.projectId, leadId: null, machineId: mach.id, machineUid: mach.uid, localAccess: 'readonly',
      context: ctx, message: msg, attached: [], prompt: 'sys', material: null, knowledgeCatalog: '', inputText: stage,
      spec: makeSpec(), turnTimeoutMs: 10_000, onDraft: () => {},
    });
    const start = await poll;
    assert.equal(start?.kind, 'lead_turn_start');
    const pickup = await fetch(`${app.url}/api/node/lead-turns/${encodeURIComponent(start.turn_id)}/credential`, {
      method: 'POST', headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ lead_route: routeA.stamp, tier_text: TIER_HIGH.text }),
    });
    assert.equal(pickup.status, 200);
    const cred = (await pickup.json()) as NodeLeadTurnCredentialAnswer;

    if (stage === 'before-first-tool') {
      currentProvider = FIXTURE.routes.imageOnly!.provider;
      const call = await fetch(`${app.url}${NODE_LEAD_TOOLS_PREFIX}/call`, {
        method: 'POST', headers: { Authorization: `Bearer ${cred.tools_token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'get_project', arguments: {} }),
      });
      assert.equal(((await call.json()) as { isError?: boolean }).isError, true);
      assert.equal(f.ledger.routerTurnTrace(f.projectId, msg.id, null).calls.length, 0);
    } else {
      const call1 = await fetch(`${app.url}${NODE_LEAD_TOOLS_PREFIX}/call`, {
        method: 'POST', headers: { Authorization: `Bearer ${cred.tools_token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'get_project', arguments: {} }),
      });
      assert.equal(((await call1.json()) as { isError?: boolean }).isError, undefined);
      // Drift to catalogOnly after 1st tool call -> 2nd tool call rejected, admittedCount stays 1!
      currentProvider = FIXTURE.routes.catalogOnly!.provider;
      const call2 = await fetch(`${app.url}${NODE_LEAD_TOOLS_PREFIX}/call`, {
        method: 'POST', headers: { Authorization: `Bearer ${cred.tools_token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'get_project', arguments: {} }),
      });
      assert.equal(((await call2.json()) as { isError?: boolean }).isError, true);
      assert.equal(f.ledger.routerTurnTrace(f.projectId, msg.id, null).calls.length, 1);
    }
    currentProvider = ROUTE_A.provider;
    nodes.report(mach.id, start.id, true, { turn_id: start.turn_id, started: false, error: 'revoked' });
    const out = await turn;
    assert.equal(out.toolsAdmitted, stage === 'before-first-tool' ? 0 : 1);
  }
});

test('Disconnect queries only original turn without resending start, timeout revokes & sends one-shot stop, and executable swap before launch refuses', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-v1-resil-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const execId = 'fake-v1-resil';
  const counterFile = join(dir, 'launches.log');
  const { binDir, envPath } = makeFakeExecutable(dir, 'fake-resil-cli', fakeRouteEchoScript(counterFile));
  registerSyntheticV1Adapter(t, execId, { cmdName: 'fake-resil-cli' });
  const routeA = makeRoute(execId, 'login-1', ROUTE_A.provider);

  // 1) TOCTOU executable swap between prepareStart and start refuses launch!
  {
    const mgr = createLeadTurnManager({
      dataDir: join(dir, 'mgr-toctou'),
      origin: 'http://127.0.0.1:1',
      lookupEnv: async () => ({ ...process.env, PATH: envPath, ...(process.platform === 'win32' ? { Path: envPath, PATHEXT: '.CMD;.EXE;.BAT;.COM' } : {}) }),
    });
    const cmd: NodeLeadTurnStart = {
      id: 'cmd-toctou', kind: 'lead_turn_start', turn_id: 'turn-toctou', project_id: 'p1', lead_id: null,
      executor: execId as NodeLeadTurnStart['executor'], local_access: 'readonly', system_prompt: 'sys',
      input_text: 'hi', marker: 'm-toctou', tier_text: TIER_HIGH.text, tools_names: [], timeout_ms: 10_000,
      lead_route: routeA.stamp,
    };
    const prep = await mgr.prepareStart(cmd, true);
    assert.equal(prep.kind, 'ready');
    // Modify executable file on disk between pre-check and start!
    const binPath = join(binDir, process.platform === 'win32' ? 'fake-resil-cli.cmd' : 'fake-resil-cli');
    writeFileSync(binPath, readFileSync(binPath, 'utf8') + '\n# tampered\n', 'utf8');
    if (process.platform !== 'win32') chmodSync(binPath, 0o755);
    const res = await mgr.start(cmd, { tools_token: 'tok', credential_env: 'FAKE_V1_API_KEY', credential_value: FAKE_SECRET, lead_route: routeA }, prep.prepared);
    assert.equal(res.started, false);
    assert.match(res.error ?? '', /安装文件在启动前已变化/);
    assert.throws(() => readFileSync(counterFile, 'utf8'), 'tampered executable must never spawn');
  }

  // 2) Disconnect mid-turn queries only original turn_id on reconnect (never resends lead_turn_start);
  //    timeout revokes auth, clears pending credential, sends one-shot lead_turn_stop, and returns outcomeUnknown!
  {
    const f = fixture(t);
    f.ledger.setWhitelist({ console: ['console'] }, USER);
    const tok = '8'.repeat(64);
    f.ledger.joinMachine({ id: 'res-node', host: 'res.local', nodeId: 'node-res-1', tokenHash: sha256(tok), platform: 'linux', source: null, ephemeral: false }, USER);
    const mach = f.ledger.getMachine('res-node')!;
    f.ledger.setProjectPlacement(f.projectId, { placement_mode: 'machine', placement_machines: [mach.id], offline_policy: 'queue', local_access: 'readonly' }, USER);

    const nodes = createNodes({
      ...NODES_TUNED,
      ledger: f.ledger,
      pollHoldMs: () => 2_000,
      commandTimeoutMs: () => 5_000,
      joinTtlMs: () => SETTINGS['node.joinTtlMs'].default,
      gapSlackMs: () => SETTINGS['node.gapSlackMs'].default,
      log: () => {},
    });
    const auth = createLeadTurnAuth({ isWritable: () => true, isMachineConnected: (id) => nodes.connected(id) });
    const remote = createRemoteLeadTurns({
      ledger: f.ledger, nodes, logins: loginStore(f), leadTurnAuth: auth, toolNamesFor: () => [],
      pollIntervalMs: 50, commandTimeoutMs: 2_000, log: () => {},
    });
    const facts: NodeFacts = { node_id: 'node-res-1', name: 'res-node', platform: 'linux', hostname: 'res.local' };
    const seg = f.ledger.ensureSegment(f.projectId, null);
    const ctx = f.ledger.openContext({ segmentId: seg.id, projectId: f.projectId, leadId: null, hostMachineUid: mach.uid, marker: 'm-res', launch: {}, knowledge: [] });

    // Disconnect + reconnect -> original turn queried by status, never resent!
    const msg1 = claim(f, f.ledger.receiveMessage({ projectId: f.projectId, leadId: null, channel: 'console', externalId: 'res-disc', actor: 'console', text: 'disc' }).id);
    const poll1 = nodes.poll(mach.id, { runs: [], facts, capabilities: { lead_turns: true, lead_route_v1: true } });
    const turn1 = remote.runner.runTurn({
      projectId: f.projectId, leadId: null, machineId: mach.id, machineUid: mach.uid, localAccess: 'readonly',
      context: ctx, message: msg1, attached: [], prompt: 'sys', material: null, knowledgeCatalog: '', inputText: 'disc',
      spec: frozenSpec(f, routeA),
      turnTimeoutMs: 10_000, onDraft: () => {},
    });
    const start1 = await poll1;
    assert.equal(start1?.kind, 'lead_turn_start');
    // Disconnect BEFORE reporting start result -> Host marks status unknown and NEVER resends start!
    nodes.leave(mach.id);
    await sleep(60);
    // Node reconnects -> receives lead_turn_status for original turn_id, NOT a second lead_turn_start!
    const poll2 = nodes.poll(mach.id, { runs: [], facts, cursor: start1.id, capabilities: { lead_turns: true, lead_route_v1: true } });
    const nextCmd = await poll2;
    assert.equal(nextCmd?.kind, 'lead_turn_status');
    assert.equal(nextCmd.turn_id, start1.turn_id);
    nodes.report(mach.id, nextCmd.id, true, { turn_id: start1.turn_id, state: 'completed', final_text: 'recovered' });
    const out1 = await turn1;
    assert.equal(out1.ok, true);
    assert.equal(out1.finalText, 'recovered');

    // Timeout -> revokes auth & pending cred, sends one-shot lead_turn_stop, preserves admittedCount!
    const msg2 = claim(f, f.ledger.receiveMessage({ projectId: f.projectId, leadId: null, channel: 'console', externalId: 'res-to', actor: 'console', text: 'timeout' }).id);
    const poll3 = nodes.poll(mach.id, { runs: [], facts, cursor: nextCmd.id, capabilities: { lead_turns: true, lead_route_v1: true } });
    const turn2 = remote.runner.runTurn({
      projectId: f.projectId, leadId: null, machineId: mach.id, machineUid: mach.uid, localAccess: 'readonly',
      context: ctx, message: msg2, attached: [], prompt: 'sys', material: null, knowledgeCatalog: '', inputText: 'timeout',
      spec: frozenSpec(f, routeA),
      turnTimeoutMs: 250, onDraft: () => {},
    });
    const start2 = await poll3;
    assert.equal(start2?.kind, 'lead_turn_start');
    assert.ok(remote.credentialForTurn(start2.turn_id, mach.id));
    auth.recordToolCall(start2.turn_id);
    nodes.report(mach.id, start2.id, true, { turn_id: start2.turn_id, started: true, pid: 7777 });
    // Keep polling and observe running -> timeout -> one-shot lead_turn_stop!
    let sawStop = false;
    let cursor = start2.id;
    const drainPolls = (async () => {
      while (!sawStop) {
        const c = await nodes.poll(mach.id, { runs: [], facts, cursor, capabilities: { lead_turns: true, lead_route_v1: true } });
        if (!c) break;
        cursor = c.id;
        if (c.kind === 'lead_turn_status') {
          nodes.report(mach.id, c.id, true, { turn_id: start2.turn_id, state: 'running', init_seen: true });
        } else if (c.kind === 'lead_turn_stop') {
          assert.equal(c.turn_id, start2.turn_id);
          sawStop = true;
          nodes.report(mach.id, c.id, true, { stopped: true, state: 'interrupted' });
        }
      }
    })();
    const out2 = await turn2;
    await drainPolls;
    assert.equal(out2.ok, false);
    assert.equal(out2.outcomeUnknown, true);
    assert.equal(out2.toolsAdmitted, 1);
    assert.equal(sawStop, true);
    assert.equal(auth.activeCount(), 0);
    assert.equal(remote.credentialForTurn(start2.turn_id, mach.id), null);
  }
});


test('In-flight lead_turn_stop aborts credential pickup with zero launch, and client-level replays never re-fetch or misreport failed starts', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-v1-inflight-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const execId = 'fake-v1-inflight';
  const counterFile = join(dir, 'launches.log');
  const { binDir, envPath } = makeFakeExecutable(dir, 'fake-inflight-cli', fakeRouteEchoScript(counterFile));
  registerSyntheticV1Adapter(t, execId, { cmdName: 'fake-inflight-cli' });
  const routeA = makeRoute(execId, 'login-1', ROUTE_A.provider);
  const routeB = makeRoute(execId, 'login-1', ROUTE_B.provider);

  // 1) In-flight lead_turn_stop aborts a slow /credential fetch -> zero process spawn!
  {
    let credFetched = false;
    let credAborted = false;
    const reports = new Map<string, { ok: boolean; result?: Record<string, unknown> }>();
    const abort = new AbortController();
    const cmdStart: NodeLeadTurnStart = {
      id: 'cmd-stop-1', kind: 'lead_turn_start', turn_id: 'turn-abort-cred', project_id: 'p1', lead_id: null,
      executor: execId as NodeLeadTurnStart['executor'], local_access: 'readonly', system_prompt: 'sys',
      input_text: 'hi', marker: 'm-abort', tier_text: TIER_HIGH.text, tools_names: [], timeout_ms: 10_000,
      lead_route: routeA.stamp,
    };
    const cmdStop = { id: 'cmd-stop-2', kind: 'lead_turn_stop', turn_id: 'turn-abort-cred' };
    let pollIdx = 0;
    const dataDir = join(dir, 'nd-abort');
    mkdirSync(dataDir, { recursive: true });
    const client = createClient({
      executors: { questions: [] },
      dataDir, origin: 'http://127.0.0.1:1', token: 'a'.repeat(64),
      facts: { node_id: 'a1b2c3d4e5f607aa', name: 'n-abort', platform: process.platform, hostname: 'n-abort' },
      procs: IDLE_PROCS,
      lookupEnv: async () => ({ env: { ...process.env, PATH: envPath, ...(process.platform === 'win32' ? { Path: envPath, PATHEXT: '.CMD;.EXE;.BAT;.COM' } : {}) } }),
      fetch: (async (url: string | URL, init?: RequestInit) => {
        const s = String(url);
        if (s.includes('/api/node/poll')) {
          pollIdx += 1;
          if (pollIdx === 1) {
            return new Response(JSON.stringify({ protocol: NODE_PROTOCOL, command: cmdStart, look_every_ms: 60_000, models_timeout_ms: 30_000, quota_timeout_ms: 30_000, sign_ins: [] }), { status: 200 });
          }
          if (pollIdx === 2) {
            await waitUntil(() => credFetched, 5_000);
            return new Response(JSON.stringify({ protocol: NODE_PROTOCOL, command: cmdStop, look_every_ms: 60_000, models_timeout_ms: 30_000, quota_timeout_ms: 30_000, sign_ins: [] }), { status: 200 });
          }
          await sleep(500, undefined, { signal: abort.signal }).catch(() => {});
          return new Response(JSON.stringify({ protocol: NODE_PROTOCOL, command: null, look_every_ms: 60_000, models_timeout_ms: 30_000, quota_timeout_ms: 30_000, sign_ins: [] }), { status: 200 });
        }
        if (s.includes('/credential')) {
          credFetched = true;
          await new Promise<void>((_, reject) => {
            init?.signal?.addEventListener('abort', () => { credAborted = true; reject(new Error('aborted')); }, { once: true });
          });
        }
        if (s.includes('/api/node/report')) {
          const rep = JSON.parse(String(init?.body ?? '{}')) as { command_id: string; ok: boolean; result?: Record<string, unknown> };
          reports.set(rep.command_id, rep);
          if (reports.has('cmd-stop-1') && reports.has('cmd-stop-2')) abort.abort();
          return new Response(JSON.stringify({ accepted: true }), { status: 202 });
        }
        return new Response('{}', { status: 200 });
      }) as typeof globalThis.fetch,
      log: () => {},
    });
    await client.run(abort.signal);
    assert.equal(credAborted, true);
    assert.equal(reports.get('cmd-stop-1')?.result?.started, false);
    assert.equal(reports.get('cmd-stop-1')?.result?.not_started_phase, 'credential');
    assert.throws(() => readFileSync(counterFile, 'utf8'), 'aborted turn must never spawn');
  }

  // 2) Client-level exact replay and mutated replay NEVER call /credential a second time, and launch count stays 1!
  {
    let credFetches = 0;
    const reports = new Map<string, { ok: boolean; result?: Record<string, unknown> }>();
    const abort = new AbortController();
    const cmd1: NodeLeadTurnStart = {
      id: 'cmd-rep-1', kind: 'lead_turn_start', turn_id: 'turn-client-replay', attempt_seq: 1, project_id: 'p1', lead_id: null,
      executor: execId as NodeLeadTurnStart['executor'], local_access: 'readonly', system_prompt: 'sys',
      input_text: 'hi', marker: 'm-rep', tier_text: TIER_HIGH.text, tools_names: [], timeout_ms: 10_000,
      lead_route: routeA.stamp,
    };
    const cmdExact: NodeLeadTurnStart = { ...cmd1, id: 'cmd-rep-2' };
    const cmdMutated: NodeLeadTurnStart = { ...cmd1, id: 'cmd-rep-3', lead_route: routeB.stamp };
    let pollIdx = 0;
    const dataDir = join(dir, 'nd-rep');
    mkdirSync(dataDir, { recursive: true });
    const client = createClient({
      executors: { questions: [] },
      dataDir, origin: 'http://127.0.0.1:1', token: 'b'.repeat(64),
      facts: { node_id: 'a1b2c3d4e5f607bb', name: 'n-rep', platform: process.platform, hostname: 'n-rep' },
      procs: IDLE_PROCS,
      lookupEnv: async () => ({ env: { ...process.env, PATH: envPath, ...(process.platform === 'win32' ? { Path: envPath, PATHEXT: '.CMD;.EXE;.BAT;.COM' } : {}) } }),
      fetch: (async (url: string | URL, init?: RequestInit) => {
        const s = String(url);
        if (s.includes('/api/node/poll')) {
          pollIdx += 1;
          if (pollIdx === 1) return new Response(JSON.stringify({ protocol: NODE_PROTOCOL, command: cmd1, look_every_ms: 60_000, models_timeout_ms: 30_000, quota_timeout_ms: 30_000, sign_ins: [] }), { status: 200 });
          if (pollIdx === 2) {
            await waitUntil(() => reports.has('cmd-rep-1'), 5_000);
            return new Response(JSON.stringify({ protocol: NODE_PROTOCOL, command: cmdExact, look_every_ms: 60_000, models_timeout_ms: 30_000, quota_timeout_ms: 30_000, sign_ins: [] }), { status: 200 });
          }
          if (pollIdx === 3) {
            await waitUntil(() => reports.has('cmd-rep-2'), 5_000);
            return new Response(JSON.stringify({ protocol: NODE_PROTOCOL, command: cmdMutated, look_every_ms: 60_000, models_timeout_ms: 30_000, quota_timeout_ms: 30_000, sign_ins: [] }), { status: 200 });
          }
          await sleep(500, undefined, { signal: abort.signal }).catch(() => {});
          return new Response(JSON.stringify({ protocol: NODE_PROTOCOL, command: null, look_every_ms: 60_000, models_timeout_ms: 30_000, quota_timeout_ms: 30_000, sign_ins: [] }), { status: 200 });
        }
        if (s.includes('/credential')) {
          credFetches += 1;
          return new Response(JSON.stringify({
            tools_token: 'tok-rep', credential_env: 'FAKE_V1_API_KEY', credential_value: FAKE_SECRET, lead_route: routeA,
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        if (s.includes('/api/node/report')) {
          const rep = JSON.parse(String(init?.body ?? '{}')) as { command_id: string; ok: boolean; result?: Record<string, unknown> };
          reports.set(rep.command_id, rep);
          if (reports.has('cmd-rep-3')) abort.abort();
          return new Response(JSON.stringify({ accepted: true }), { status: 202 });
        }
        return new Response('{}', { status: 200 });
      }) as typeof globalThis.fetch,
      log: () => {},
    });
    await client.run(abort.signal);
    assert.equal(credFetches, 1, 'replays must be answered before /credential');
    assert.equal(reports.get('cmd-rep-1')?.result?.started, true);
    assert.equal(reports.get('cmd-rep-2')?.result?.started, true);
    assert.equal(reports.get('cmd-rep-2')?.result?.pid, reports.get('cmd-rep-1')?.result?.pid);
    assert.equal(reports.get('cmd-rep-3')?.result?.started, false);
    assert.equal(reports.get('cmd-rep-3')?.result?.not_started_phase, 'executor');
    await waitUntil(() => { try { return readFileSync(counterFile, 'utf8').trim().split('\n').length === 1; } catch { return false; } }, 5_000);
    assert.equal(readFileSync(counterFile, 'utf8').trim().split('\n').length, 1);
  }

  // 3) Replay of a turn that failed before spawning MUST return started: false (never falsely started: true)!
  {
    const mgr = createLeadTurnManager({
      dataDir: join(dir, 'mgr-failrep'), origin: 'http://127.0.0.1:1',
      lookupEnv: async () => ({ ...process.env, PATH: envPath, ...(process.platform === 'win32' ? { Path: envPath, PATHEXT: '.CMD;.EXE;.BAT;.COM' } : {}) }),
    });
    const cmd: NodeLeadTurnStart = {
      id: 'cmd-failrep', kind: 'lead_turn_start', turn_id: 'turn-failrep', project_id: 'p1', lead_id: null,
      executor: execId as NodeLeadTurnStart['executor'], local_access: 'readonly', system_prompt: 'sys',
      input_text: 'hi', marker: 'm-failrep', tier_text: TIER_HIGH.text, tools_names: [], timeout_ms: 10_000,
      lead_route: routeA.stamp,
    };
    const prep = await mgr.prepareStart(cmd, true);
    assert.equal(prep.kind, 'ready');
    const binPath = join(binDir, process.platform === 'win32' ? 'fake-inflight-cli.cmd' : 'fake-inflight-cli');
    writeFileSync(binPath, readFileSync(binPath, 'utf8') + '\n# changed\n', 'utf8');
    if (process.platform !== 'win32') chmodSync(binPath, 0o755);
    const first = await mgr.start(cmd, { tools_token: 'tok', credential_env: 'FAKE_V1_API_KEY', credential_value: FAKE_SECRET, lead_route: routeA }, prep.prepared);
    assert.equal(first.started, false);
    const replayPrep = await mgr.prepareStart({ ...cmd, id: 'cmd-failrep-2' }, true);
    assert.equal(replayPrep.kind, 'replay');
    assert.equal(replayPrep.result.started, false);
    const replayStart = await mgr.start({ ...cmd, id: 'cmd-failrep-3' }, { tools_token: 'tok', credential_env: 'FAKE_V1_API_KEY', credential_value: FAKE_SECRET, lead_route: routeA });
    assert.equal(replayStart.started, false);
  }
});

test('Controller refusal, role loss, grant/version/credentialRef/generation/attempt revocation, and deferred stop UID isolation', async (t) => {
  const execId = 'fake-v1-guards';
  let unregisterAdapter = registerSyntheticV1Adapter(t, execId, { cmdName: 'fake-v1-cli' });
  const f = fixture(t);
  const tok1 = 'c'.repeat(64);
  f.ledger.joinMachine({ id: 'grd-node', host: 'grd.local', nodeId: 'node-grd-1', tokenHash: sha256(tok1), platform: 'linux', source: null, ephemeral: false }, USER);
  const mach1 = f.ledger.getMachine('grd-node')!;
  f.ledger.setProjectPlacement(f.projectId, { placement_mode: 'machine', placement_machines: [mach1.id], offline_policy: 'queue', local_access: 'readonly' }, USER);

  const loginId = 'login-grd-v1';
  f.ledger.putAccount({ id: loginId, name: 'GrdV1', executor: execId, provider: ROUTE_A.provider, tiers: { standard: TIER_HIGH } }, USER, 'cred-grd-1');
  const logins = {
    list: () => [{ id: loginId, name: 'GrdV1', executor: execId, provider: ROUTE_A.provider, tiers: { standard: TIER_HIGH } }],
    get: (id: string) => (id === loginId ? { id: loginId, name: 'GrdV1', executor: execId, provider: ROUTE_A.provider, tiers: { standard: TIER_HIGH } } : undefined),
  };
  f.ledger.setProjectRouter(f.projectId, loginId, 'standard', USER);
  f.ledger.setProjectLogins(f.projectId, [loginId], USER, 'selected');

  const nodes = createNodes({
    ...NODES_TUNED,
    ledger: f.ledger,
    pollHoldMs: () => 2_000,
    commandTimeoutMs: () => 5_000,
    joinTtlMs: () => SETTINGS['node.joinTtlMs'].default,
    gapSlackMs: () => SETTINGS['node.gapSlackMs'].default,
    log: () => {},
  });
  const auth = createLeadTurnAuth({ isWritable: () => true, isMachineConnected: (id) => nodes.connected(id) });
  const remote = createRemoteLeadTurns({ ledger: f.ledger, nodes, logins, leadTurnAuth: auth, toolNamesFor: () => ['get_project'], pollIntervalMs: 40, commandTimeoutMs: 5_000, log: () => {} });
  const app = await consoleApp(t, { f, nodes, leadTurnAuth: auth, remoteLeadTurns: remote });
  const facts: NodeFacts = { node_id: 'node-grd-1', name: 'grd-node', platform: 'linux', hostname: 'grd.local' };
  const routeA = makeRoute(execId, loginId, ROUTE_A.provider);
  const seg = f.ledger.ensureSegment(f.projectId, null);
  const ctx = f.ledger.openContext({ segmentId: seg.id, projectId: f.projectId, leadId: null, hostMachineUid: mach1.uid, marker: 'm-grd', launch: {}, knowledge: [] });

  const makeSpec = () => frozenSpec(f, routeA);

  // 1) controller-not-supported on v1 driver with controllerSupported: false -> refused before token/command!
  await nodes.poll(mach1.id, { runs: [], facts, capabilities: { lead_turns: true, controller_turns: true, lead_route_v1: true } });
  const ctrlMsg = claim(f, f.ledger.receiveMessage({ projectId: f.projectId, leadId: null, channel: 'console', externalId: 'grd-ctrl', actor: 'console', text: 'ctrl' }).id);
  const ctrlRes = await remote.runner.runTurn({
    projectId: f.projectId, leadId: null, machineId: mach1.id, machineUid: mach1.uid, localAccess: 'controller',
    context: ctx, message: ctrlMsg, attached: [], prompt: 'sys', material: null, knowledgeCatalog: '', inputText: 'ctrl',
    spec: makeSpec(), turnTimeoutMs: 5_000, onDraft: () => {},
  });
  assert.equal(ctrlRes.ok, false);
  assert.equal(ctrlRes.notDelivered, true);
  assert.equal(auth.activeCount(), 0);

  // 2) Mid-flight revocations: loginConfigVersion, credentialRef, quotaGeneration, project login grant removal, role loss, attempt_seq bump!
  const revokeCases: [string, (msgId: string) => () => void][] = [
    ['loginVersion', () => {
      f.ledger.putAccount({ id: loginId, name: 'GrdV1-renamed', executor: execId, provider: ROUTE_A.provider, tiers: { standard: TIER_HIGH } }, USER, f.ledger.accountCredentialRef(loginId) ?? 'cred-grd-1');
      return () => {};
    }],
    ['credentialRef', () => {
      f.ledger.putAccount({ id: loginId, name: 'GrdV1', executor: execId, provider: ROUTE_A.provider, tiers: { standard: TIER_HIGH } }, USER, 'cred-grd-rotated');
      return () => {};
    }],
    ['quotaGeneration', () => {
      f.ledger.noteMachineIdentity(loginId, { quotaOwner: 'owner-rotated-2' });
      return () => {};
    }],
    ['projectLoginRevoked', () => {
      f.ledger.setProjectLogins(f.projectId, [], USER, 'selected');
      return () => { f.ledger.setProjectLogins(f.projectId, [loginId], USER, 'selected'); };
    }],
    ['roleLost', () => {
      unregisterAdapter();
      return () => { unregisterAdapter = registerSyntheticV1Adapter(t, execId, { cmdName: 'fake-v1-cli' }); };
    }],
    ['attemptSeqBump', (msgId) => {
      f.ledger.beginMessageAttempt(msgId);
      return () => {};
    }],
  ];

  for (const [label, mutate] of revokeCases) {
    const poll = nodes.poll(mach1.id, { runs: [], facts, capabilities: { lead_turns: true, lead_route_v1: true } });
    const msg = claim(f, f.ledger.receiveMessage({ projectId: f.projectId, leadId: null, channel: 'console', externalId: `grd-${label}`, actor: 'console', text: label }).id);
    const turn = remote.runner.runTurn({
      projectId: f.projectId, leadId: null, machineId: mach1.id, machineUid: mach1.uid, localAccess: 'readonly',
      context: ctx, message: msg, attached: [], prompt: 'sys', material: null, knowledgeCatalog: '', inputText: label,
      spec: makeSpec(), turnTimeoutMs: 10_000, onDraft: () => {},
    });
    const start = await poll;
    assert.equal(start?.kind, 'lead_turn_start', `${label}: expected lead_turn_start`);
    const restore = mutate(msg.id);
    try {
      const res = await fetch(`${app.url}/api/node/lead-turns/${encodeURIComponent(start.turn_id)}/credential`, {
        method: 'POST', headers: { Authorization: `Bearer ${tok1}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ lead_route: routeA.stamp, tier_text: TIER_HIGH.text }),
      });
      assert.equal(res.status, 409, `${label}: expected 409 on /credential after mutation`);
      assert.equal((await res.text()).includes(FAKE_SECRET), false, `${label}: zero secret leak`);
    } finally {
      restore();
    }
    nodes.report(mach1.id, start.id, true, { turn_id: start.turn_id, started: false, error: label });
    const out = await turn;
    assert.equal(out.toolsAdmitted, 0, `${label}: toolsAdmitted=0`);
  }

  // 3) Deferred lead_turn_stop MUST NOT be delivered to a re-registered machine sharing the same machineId!
  {
    const poll = nodes.poll(mach1.id, { runs: [], facts, capabilities: { lead_turns: true, lead_route_v1: true } });
    const msg = claim(f, f.ledger.receiveMessage({ projectId: f.projectId, leadId: null, channel: 'console', externalId: 'grd-rereg-stop', actor: 'console', text: 'stop' }).id);
    const turn = remote.runner.runTurn({
      projectId: f.projectId, leadId: null, machineId: mach1.id, machineUid: mach1.uid, localAccess: 'readonly',
      context: ctx, message: msg, attached: [], prompt: 'sys', material: null, knowledgeCatalog: '', inputText: 'stop',
      spec: makeSpec(), turnTimeoutMs: 15_000, onDraft: () => {},
    });
    const start = await poll;
    assert.equal(start?.kind, 'lead_turn_start');
    nodes.report(mach1.id, start.id, true, { turn_id: start.turn_id, started: true, pid: 5555 });
    nodes.leave(mach1.id);
    await remote.stopTurn(f.projectId, null);
    await turn;
    assert.equal(f.ledger.leadStops.list().some((s) => s.turnId === start.turn_id && s.machineUid === mach1.uid), true);

    // Delete & re-register same machineId under a brand-new UID -> onNodePoll MUST drop/not send old stop to new registration!
    f.ledger.deleteMachine(mach1.id, USER, { confirmed: true });
    f.ledger.joinMachine({ id: mach1.id, host: 'grd.local', nodeId: 'node-grd-2', tokenHash: sha256('9'.repeat(64)), platform: 'linux', source: null, ephemeral: false }, USER);
    const mach2 = f.ledger.getMachine(mach1.id)!;
    assert.notEqual(mach2.uid, mach1.uid);
    const newAbort = new AbortController();
    const newPoll = nodes.poll(mach2.id, { runs: [], facts: { ...facts, node_id: 'node-grd-2' }, capabilities: { lead_turns: true, lead_route_v1: true } }, newAbort.signal);
    remote.onNodePoll(mach2.id);
    await sleep(60);
    newAbort.abort();
    const received = await newPoll;
    assert.equal(received, null, 'deferred lead_turn_stop must never be sent to a re-registered machine UID');
  }
});
