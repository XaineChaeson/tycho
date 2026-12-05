// An invalid stored tier must still block inheritance after its historical UI hint is removed.
import './guard.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { claudeAdapter } from '../adapters/claude.ts';
import { codexAdapter } from '../adapters/codex.ts';
import { prepareSnapshot } from '../runner/snapshot.ts';
import { claudeTier, codexTier, fixture, RUN_LIMIT_MS, USER, holdMachine, testMachine } from './helpers.ts';

// A ledger as the owner's is: a machine's own Codex login whose two tiers were profile names,
// and an account whose decide tier was a settings file, beside an execute tier of content.
function setup(t: TestContext) {
  const f = fixture(t);
  holdMachine(f.ledger, testMachine('cluster-1'), USER);
  f.ledger.putMachineLogin({ executor: 'codex', machine: 'cluster-1', tiers: { standard: codexTier('x') } }, USER);
  f.force(`UPDATE machine_login SET tiers_json = ? WHERE machine_id = 'cluster-1'`, JSON.stringify({ standard: { kind: 'ref', value: 'execute' }, light: { kind: 'ref', value: 'decide' } }));
  f.ledger.putAccount({ id: 'a1', name: 'a1', executor: 'claude', tiers: { standard: claudeTier('m') } }, USER, 'ref-a1');
  f.force(`UPDATE account SET tiers_json = ? WHERE id = 'a1'`, JSON.stringify({ standard: claudeTier('m'), light: { kind: 'ref', value: '/home/w/.claude/tiers/decide.json' } }));
  return f;
}

test('stored file references do not become effective tiers or get inherited defaults', (t) => {
  const f = setup(t);
  const own = f.ledger.getMachineLogin('cluster-1', 'codex')!;
  assert.deepEqual(Object.keys(own.tiers), []);
  assert.deepEqual(Object.keys(f.ledger.getAccount('a1')!.tiers), ['standard']);
  const task = f.ledger.createTask({ projectId: f.projectId, title: 't', goal: 'g' }, USER);
  assert.throws(
    () => prepareSnapshot(f.ledger.getTask(task.id), own, { claude: claudeAdapter, codex: codexAdapter }, { timeoutMs: RUN_LIMIT_MS }),
    /没有档位 standard/,
  );
});
