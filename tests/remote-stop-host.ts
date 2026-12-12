// A replacement Host must need nothing from this process once stop is committed.
import './guard.ts';
import assert from 'node:assert/strict';
import { writeSync } from 'node:fs';
import { join } from 'node:path';
import { mock } from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { recordInterrupts } from '../service/lead-stops.ts';
import { openLedger } from '../service/ledger.ts';
import { createLeadTurnAuth } from '../service/lead-turn-auth.ts';
import { createNodes } from '../service/nodes.ts';
import { createRemoteLeadTurns } from '../service/remote-lead-turns.ts';
import { createSessionHost } from '../service/session-host.ts';
import { NODES_TUNED, ROUTER_TUNED } from './helpers.ts';

const [dir, projectId, machineId, scope, cut, epoch] = process.argv.slice(2) as string[];
assert.ok(dir && projectId && machineId && scope && epoch);
const ledger = openLedger(join(dir, 'ledger.db'), {
  testHooks: { afterCommit(actions) {
    if (cut === 'before-send' && actions.includes('message.interrupt')) process.exit(77);
  } },
});
const leadId = scope === 'root' ? null : scope;
const machine = ledger.getMachine(machineId)!;
const nodes = createNodes({ ...NODES_TUNED, ledger, log() {} });
const auth = createLeadTurnAuth({ isMachineConnected: nodes.connected });
let sends = 0;
const remote = createRemoteLeadTurns({
  ledger, leadTurnAuth: auth, toolNamesFor: () => [], commandTimeoutMs: 10_000, log() {},
  now: () => Date.now(),
  nodes: { ...nodes, send(id, command, ...args) {
    if (command.kind === 'lead_turn_stop') sends++;
    return nodes.send(id, command, ...args);
  } },
});
const spec = { executor: 'claude' as const, claude: ['claude'], token: 'synthetic-only' };
const host = createSessionHost({
  ...ROUTER_TUNED, ledger, dataDir: dir, toolNames: [], launchWith: async () => spec,
  processes: { find: async () => [], kill: async () => assert.fail() },
  remoteLeadTurn: { ...remote.runner, resolveLaunch: async () => spec,
    shouldHandle: () => ({ mode: 'machine', machineId, machineUid: machine.uid, localAccess: 'readonly' }) },
  turnTimeoutMs: () => 30_000, log() {},
});
const poll = (cursor?: string) => nodes.poll(machineId, {
  facts: { node_id: machine.nodeId!, name: machineId, hostname: 'test', platform: 'test' },
  runs: [], capabilities: { lead_turns: true }, cursor,
});
mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Number(epoch) });
mock.method(performance, 'now', () => Date.now());
const first = poll();
await host.start(1);
const start = await first;
assert.equal(start?.kind, 'lead_turn_start');
assert.equal(start.lead_id, leadId);
nodes.report(machineId, start.id, true, { turn_id: start.turn_id, started: true });
const lost = await poll(start.id);
assert.equal(lost?.kind, 'lead_turn_status');
const token = remote.credentialForTurn(start.turn_id, machineId)!.tools_token;
writeSync(1, JSON.stringify({ turn: start.turn_id, lost: lost.id, token }));
assert.equal(recordInterrupts(ledger, host.status().projects, projectId, leadId, 'user', remote.recordStop), true);
assert.equal(host.interrupt(projectId, leadId), true);
assert.equal(auth.authenticate(token), undefined);
for (const ms of [2000, 2000, 6000]) {
  mock.timers.tick(ms);
  await nextTurn();
}
assert.equal(sends, 2);
assert.equal(remote.activeCount(), 0);
ledger.close();
