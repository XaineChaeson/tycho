// Prevent Host retry callbacks, draft chunks or terminal SSE delivery from escaping their ledger attempt.
import './guard.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { test } from 'node:test';
import { createClient } from '../node/client.ts';
import type { Stream } from '../service/http-stream.ts';
import { createLeadProcessStore } from '../service/lead-process-store.ts';
import { createLeadTurnAuth } from '../service/lead-turn-auth.ts';
import { createNodes } from '../service/nodes.ts';
import { createRemoteLeadTurns } from '../service/remote-lead-turns.ts';
import type { RemoteLeadTurnRunner } from '../service/session-host.ts';
import type { LeadProcessSnapshot } from '../shared/lead-process.ts';
import type { NodeLeadTurnOutputResult } from '../shared/node-protocol.ts';
import { consoleApp } from './console-helpers.ts';
import { NODES_TUNED, USER } from './helpers.ts';
import { setup, until } from './session-host-fixture.ts';
import { withFakeAdapters } from './wp2-fixture.ts';
import { fakeLead } from './wp2-lead-driver.ts';
import { leadTestEnv } from './wp2-lead-shim.ts';

function watchTurn() {
  let stream: Stream | undefined;
  const terminals: [number | undefined, boolean][] = [];
  const drafts: string[] = [];
  const store = createLeadProcessStore({ publish: (event, data) => stream?.publish(event, data) });
  const publish: Stream['publish'] = (event, data) => {
    const row = data as { external_id: string; project_id: string; direction: string; text: string; final: number };
    if (event === 'message' && row.direction === 'out' && row.final) {
      const snapshot = store.snapshot({ messageId: row.external_id.slice(6), projectId: row.project_id, leadId: null });
      terminals.push([snapshot.attempt_seq, snapshot.ended]);
    }
    if (event === 'delta') drafts.push(row.text);
    stream?.publish(event, data);
  };
  return { store, publish, terminals, drafts, connect(s: Stream) { stream = s; } };
}

test('local retry publishes a single committed reply only after process settlement', async t => {
  const { store, publish, terminals } = watchTurn();
  const { host, send, settled, f, outbound } = setup(t, { FAKE_CLAUDE_NETWORK_WORD: 'FLAKE' }, {
    leadProcess: store, publish, transientRetryDelaysMs: [5],
  });
  process.env.FAKE_CLAUDE_NETWORK_ONCE = join(f.dir, 'flaked');
  await host.start(1);
  const id = send('FLAKE');
  assert.equal(await settled(id), 'processed');
  assert.equal(f.ledger.getMessage(id).attempt_seq, 2);
  assert.deepEqual(terminals, [[2, true]]);
  assert.equal(outbound().length, 1);
  for (const attemptSeq of [1, 2]) {
    assert.equal(store.settleTurnAndPublish(id, { attemptSeq, finalReplyPresent: true }, assert.fail).published, false);
  }
});

test('Host request parser keeps tools through 600 real stream chunks and exposes results only on demand', t =>
  withFakeAdapters(async () => {
    const { store, publish } = watchTurn();
    const parse = fakeLead.parseLine;
    t.mock.method(fakeLead, 'parseLine', (line: string) => {
      const raw = JSON.parse(line);
      if (raw.type === 'stream_event') return [{ kind: 'text', text: raw.event.delta.text }];
      if (raw.type === 'fixture_end') return [{ kind: 'tool.end', id: 'fixture-1', isError: false, output: { text: 'only-on-demand' } }];
      return parse(line);
    });
    const child = `
      const emit = value => console.log(JSON.stringify(value));
      require('node:readline').createInterface({input:process.stdin}).on('line', raw => {
        if (JSON.parse(raw).type !== 'user') return;
        emit({type:'system', subtype:'init', tools:[], session_id:process.argv[2]});
        emit({type:'fixture_event', operation:'observe'});
        emit({type:'fixture_end'});
        for (let n=0; n<600; n++) emit({type:'stream_event',event:{type:'content_block_delta',delta:{type:'text_delta',text:'x'}}});
        emit({type:'result', is_error:false, result:'done'});
      });
    `;
    const { host, settled, f } = setup(t, {}, {
      launchWith: async () => ({ executor: 'fake-full', claude: [process.execPath, '-e', child, '--'] }),
      leadProcess: store, publish, hostLogin: () => null, toolNames: [],
    });
    const app = await consoleApp(t, { f, leadProcess: store });
    try {
      await host.start(app.port);
      const { id } = f.ledger.receiveMessage({ channel: 'console', actor: 'console', externalId: 'long', projectId: f.projectId, text: '长回答' });
      assert.equal(await settled(id), 'processed');
      const url = `/api/messages/${id}/process`;
      const snap = await (await app.get(url)).json() as LeadProcessSnapshot;
      assert.equal(snap.dropped, 0);
      assert.deepEqual(snap.events.map(e => e.event.kind), ['tool.start', 'tool.end', 'text']);
      assert.doesNotMatch(JSON.stringify(snap), /only-on-demand/);
      assert.match(await (await app.get(url + '?call=fixture-1')).text(), /only-on-demand/);
    } finally { await host.stop(); }
  }));

test('reverse channel retry fences retained callbacks and closes the process before SSE, restart keeps just one final', t =>
  withFakeAdapters(async () => {
    const watch = watchTurn();
    const { store, publish, drafts, terminals } = watch;
    const { f, make, settled, outbound } = setup(t);
    const { ledger, projectId } = f;
    const nodes = createNodes({ ...NODES_TUNED, ledger, pollHoldMs: () => 2000, log() {} });
    const leadTurnAuth = createLeadTurnAuth({ isMachineConnected: nodes.connected });
    const remoteLeadTurns = createRemoteLeadTurns({ nodes, ledger, leadTurnAuth, toolNamesFor: () => [], pollIntervalMs: 50, log() {} });
    const app = await consoleApp(t, { f, nodes, leadTurnAuth, remoteLeadTurns, leadProcess: store });
    watch.connect(app.stream);
    const token = 'a'.repeat(64);
    const facts = { node_id: 'f4dca951230fa431', name: 'retry-node', platform: process.platform, hostname: 'retry-node' };
    ledger.joinMachine({ id: facts.name, host: facts.hostname, nodeId: facts.node_id, platform: facts.platform,
      tokenHash: createHash('sha256').update(token).digest('hex'), source: null, ephemeral: false }, USER);
    const machine = ledger.getMachine(facts.name)!;
    ledger.setProjectPlacement(projectId, { placement_mode: 'machine', placement_machines: [machine.uid] }, USER);
    const client = createClient({
      facts, token, dataDir: join(f.dir, 'node'), origin: app.url, log() {},
      procs: { alive: () => false, startOf: async () => undefined, descendants: async () => [], tagged: async () => [],
        endTree: async () => {}, endGroup: async () => {} },
      lookupEnv: async () => ({ env: leadTestEnv(f.dir), exclude: [] }),
    });
    const abort = new AbortController();
    const loop = client.run(abort.signal);
    let old: Parameters<RemoteLeadTurnRunner['runTurn']>[0] | undefined;
    const late = () => {
      old!.onDraft('old-draft');
      old!.onProcessEvents?.({ machineId: machine.id, turnId: 'old', events: [{ seq: 0, event: { kind: 'text', text: 'old-step' } }] });
    };
    const host = make({
      leadProcess: store, publish, hostLogin: () => null, transientRetryDelaysMs: [5],
      launchWith: async () => ({ executor: 'fake-full', claude: fakeLead.locateCommand() }),
      remoteLeadTurn: {
        ...remoteLeadTurns.runner,
        async runTurn(args) {
          if (!old) {
            old = args;
            return { ok: false, replied: false, error: 'There was a network issue connecting to the server', toolsAdmitted: 0 };
          }
          late();
          return remoteLeadTurns.runner.runTurn(args);
        },
      },
    });
    try {
      await until(() => nodes.supportsLeadTurns(machine.id), '节点声明支持托管');
      const response = await fetch(app.url + '/api/stream', { headers: app.browser, signal: AbortSignal.any([abort.signal, AbortSignal.timeout(30_000)]) });
      assert.equal(response.status, 200);
      await host.start(app.port);
      const { id } = ledger.receiveMessage({ channel: 'console', actor: 'console', externalId: 'remote', projectId, text: '远端回执' });
      assert.equal(await settled(id), 'processed');
      late();
      assert.deepEqual(drafts, []);
      assert.deepEqual(terminals, [[2, true]]);
      const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
      let frames = '';
      while (!frames.includes('fixture-readonly')) {
        const chunk = await reader.read();
        assert.ok(!chunk.done);
        frames += chunk.value;
      }
      assert.match(frames, /event: router_step\ndata: .*"attempt_seq":2/);
      assert.doesNotMatch(frames, /old-draft|old-step/);
      const url = `/api/messages/${id}/process`;
      const snap = await (await app.get(url + '?attempt=1&after=100')).json() as LeadProcessSnapshot;
      assert.equal(snap.ended, true);
      assert.equal(snap.attempt_seq, 2);
      assert.deepEqual(snap.events.map(e => e.event.kind), ['tool.start']);
      await reader.cancel();
      await host.stop();
      abort.abort();
      await loop;
      const reopened = f.open();
      const again = await consoleApp(t, { f: { ...f, ledger: reopened }, leadProcess: createLeadProcessStore() });
      const restarted = await (await again.get(url)).json() as LeadProcessSnapshot;
      assert.equal(restarted.attempt_seq, 2);
      assert.equal(restarted.available, false);
      assert.equal(restarted.ended, true);
      const history = await (await again.get(`/api/projects/${projectId}/conversation`)).json() as {
        messages: { direction: string; final: number; text: string }[];
      };
      assert.deepEqual(history.messages.filter(m => m.direction === 'out').map(m => [m.final, m.text]), [[1, 'fixture-readonly']]);
      assert.deepEqual(outbound().map(row => [row.final, row.text]), [[1, 'fixture-readonly']]);
    } finally {
      await host.stop();
      abort.abort();
      await loop;
    }
  }));

for (const cause of ['retry', 'clear']) {
  test(`in-flight remote output and late process events cannot outlive ${cause}`, async () => {
    const result = Promise.withResolvers<NodeLeadTurnOutputResult>();
    const store = createLeadProcessStore({ remoteOutputReader: () => result.promise });
    const scope = { messageId: 'message', projectId: 'private', leadId: null };
    store.beginTurn(scope, { attemptSeq: 1, remoteTurnId: 'first', machineId: 'node' });
    const reading = store.readResult(scope, 'tool');
    if (cause === 'clear') store.clearProject(scope.projectId);
    else store.beginTurn(scope, { attemptSeq: 2 });
    result.resolve({ turn_id: 'first', call_id: 'tool', found: true, output: { text: 'old-output' } });
    const returned = await reading;
    const events = store.recordRemoteBatch(scope, 'first', 'node', [{ seq: 0, event: { kind: 'text', text: 'old-title' } }], { attemptSeq: 1 });
    assert.deepEqual([returned.available, returned.output, events.length], [false, undefined, 0]);
    assert.deepEqual(store.snapshot(scope).events, []);
    if (cause === 'clear') {
      const final = store.settleTurnAndPublish(scope.messageId, { attemptSeq: 1, finalReplyPresent: true }, () => 'reply');
      assert.equal(final.published && final.cache_missing, true);
    }
  });
}
