import './guard.ts';
import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { DEFAULT_OUTPUT_POLICY } from '../node/capture.ts';
import { createClient } from '../node/client.ts';
import { createOutputPool } from '../node/output-pool.ts';
import { machineScope } from '../node/runbox.ts';
import { NODE_PROTOCOL, type NodePollRequest } from '../shared/node-protocol.ts';
import { tempDir } from './cli-helpers.ts';

async function pollInventory(dataDir: string, node_id: string) {
  const stop = new AbortController();
  const surveyed = Promise.withResolvers<void>();
  const reports: NonNullable<NodePollRequest['output']>[] = [];
  const client = createClient({
    dataDir, origin: 'http://127.0.0.1:1', token: 'f'.repeat(64),
    facts: { node_id, name: 'same-machine', hostname: 'same-machine', platform: 'test' },
    executors: { questions: [] },
    lookupEnv: async () => ({ env: process.env }),
    log: (line) => { if (line.includes('node_output phase=inventory')) surveyed.resolve(); },
    fetch: async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as NodePollRequest;
      reports.push(body.output!);
      if (reports.length === 1) await surveyed.promise;
      else stop.abort();
      return Response.json({ protocol: NODE_PROTOCOL, command: null });
    },
  });
  await client.run(stop.signal);
  assert.equal(reports.length, 2);
  return reports[1]!;
}

test('a newly registered identity polls and charges the previous identity reservation', async (t) => {
  const dataDir = tempDir(t);
  const root = join(machineScope(dataDir), 'output');
  const original = 'a'.repeat(32);
  const first = await pollInventory(dataDir, original);
  const pool = createOutputPool({ root, nodeId: original });
  const source = 'd'.repeat(64);
  const run_dir = 'tasks/old/runs/old';
  const spec = { version: 1 as const, source, raw_bytes: 32768, result_bytes: 16384 };
  assert.equal((await pool.reserve({ run_dir, spec }, DEFAULT_OUTPUT_POLICY, { bytes: 0 })).state, 'ready');
  const newId = 'b'.repeat(32);
  const second = await pollInventory(dataDir, newId);
  assert.ok(second.capacity.available_runs > 0);
  assert.ok(second.capacity.reserved_bytes > first.capacity.reserved_bytes);
  const newPool = createOutputPool({ root, nodeId: newId });
  const old = await newPool.readResult({ run_dir, source, offset: 0, bytes: 262144 });
  assert.ok(['missing', 'unavailable'].includes(old.state), 'new identity cannot read old result');
});

test('an unknown output-root file blocks admission without blocking normal Node heartbeat', async (t) => {
  const dataDir = tempDir(t);
  const nodeId = 'c'.repeat(32);
  assert.ok((await pollInventory(dataDir, nodeId)).capacity.available_runs > 0);
  const unknown = join(machineScope(dataDir), 'output', 'unknown-owner-file');
  writeFileSync(unknown, 'not ours');
  const { capacity } = await pollInventory(dataDir, nodeId);
  assert.equal(capacity.available_runs, 0);
  assert.match(capacity.issue!, /无法核实/);
  assert.equal(existsSync(unknown), true);
});
