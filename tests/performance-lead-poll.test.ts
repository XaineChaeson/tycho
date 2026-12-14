// Guards a single passive sample per remote status check across reply and transport outcomes.
import './guard.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createLeadTurnAuth } from '../service/lead-turn-auth.ts';
import { createNodes, NodeAway, NodeCommandTimeout, NodeRefused } from '../service/nodes.ts';
import { createRemoteLeadTurns } from '../service/remote-lead-turns.ts';
import { fixture, NODES_TUNED, USER } from './helpers.ts';

test('status telemetry classifies valid replies, protocol damage and preflight separately', async (t) => {
  const f = fixture(t);
  const log: string[] = [];
  const real = createNodes({ ...NODES_TUNED, ledger: f.ledger, log: (line) => log.push(line) });
  const registration = real.register({ node_id: 'a1b2c3d4e5f60708', name: 'lead telemetry', hostname: 'remote', platform: 'test' });
  const machine = real.approve(registration.code, USER)!;
  const lead = f.ledger.createLead(f.projectId, {
    name: 'Telemetry lead', charter: 'Owner context', placement_mode: 'machine', placement_machines: [machine.uid],
  }, USER);
  const message = f.ledger.receiveMessage({
    projectId: f.projectId, leadId: lead.id, channel: 'internal', externalId: 'poll', actor: 'test', text: 'secret prompt',
  });
  const context = f.ledger.openContext({
    projectId: f.projectId, leadId: lead.id, segmentId: f.ledger.ensureSegment(f.projectId, lead.id).id,
    marker: 'marker', hostMachineUid: machine.uid, launch: {}, knowledge: [],
  });
  const outcomes = [
    'missing', 'running', 'invalid_response', 'running', 'timeout', 'running',
    'away', 'running', 'refused', 'running', 'preflight_disconnected', 'failed',
  ] as const;
  let next = 0;
  let sent = 0;
  const nodes: typeof real = {
    ...real,
    supportsLeadTurns: () => true,
    connected() {
      if (outcomes[next] !== 'preflight_disconnected') return true;
      next += 1;
      return false;
    },
    async send(_machine, command) {
      if (command.kind === 'lead_turn_start') return { turn_id: command.turn_id, started: true, pid: null };
      assert.equal(command.kind, 'lead_turn_status');
      sent += 1;
      const outcome = outcomes[next++];
      if (outcome === 'timeout') throw new NodeCommandTimeout('secret timeout', 'received');
      if (outcome === 'away') throw new NodeAway('secret connection');
      if (outcome === 'refused') throw new NodeRefused('secret refusal');
      if (outcome === 'invalid_response') return { turn_id: command.turn_id, state: 'completed', final_text: { secret: 'body' } };
      return { turn_id: command.turn_id, state: outcome, error: 'secret remote error' };
    },
  };
  const remote = createRemoteLeadTurns({
    ledger: f.ledger, nodes, leadTurnAuth: createLeadTurnAuth({ isMachineConnected: nodes.connected }),
    toolNamesFor: () => [], pollIntervalMs: 50, log: (line) => log.push(line),
  });
  const before = f.count('change');
  const result = await remote.runner.runTurn({
    projectId: f.projectId, leadId: lead.id, machineId: machine.id, machineUid: machine.uid, localAccess: 'readonly',
    context, message: f.ledger.getMessage(message.id), attached: [], material: null,
    knowledgeCatalog: '', inputText: 'secret input', prompt: 'secret prompt', spec: { claude: ['claude'], executor: 'claude' as const },
    turnTimeoutMs: 3_000, onDraft() {},
  });
  assert.equal(result.ok, false);
  assert.equal(sent, outcomes.length - 1);
  assert.equal(f.count('change'), before);
  const rows = f.peek<{ outcome: string; n: number; ms: number }>(
    'SELECT outcome,sum(n) AS n,sum(total_ms) AS ms FROM perf_lead_poll WHERE project_id=? GROUP BY outcome', f.projectId);
  assert.deepEqual(Object.fromEntries(rows.map(({ outcome, n }) => [outcome, n])),
    { missing: 1, running: 5, invalid_response: 1, timeout: 1, away: 1, refused: 1, preflight_disconnected: 1, failed: 1 });
  assert.equal(rows.find(({ outcome }) => outcome === 'preflight_disconnected')?.ms, 0);
  assert.doesNotMatch(JSON.stringify(rows) + log.join('\n'), /secret/);
});
