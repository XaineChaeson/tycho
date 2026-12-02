import './guard.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import files from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { test } from 'node:test';
import { captureController, DEFAULT_OUTPUT_POLICY } from '../node/capture.ts';
import { createClient } from '../node/client.ts';
import { selectProcesses } from '../node/hostprocess.ts';
import { createOutputPool } from '../node/output-pool.ts';
import { machineScope } from '../node/runbox.ts';
import { NODE_PROTOCOL, type NodePollRequest, type NodeReportRequest } from '../shared/node-protocol.ts';
import { tempDir } from './cli-helpers.ts';

const NODE_ID = 'a'.repeat(32);
const SPEC = { version: 1 as const, raw_bytes: 32768, result_bytes: 16384 };

test('poll and lead status answer while large inventories and home deletion are blocked', { timeout: 30_000 }, async (t) => {
  const dataDir = tempDir(t);
  const root = join(machineScope(dataDir), 'output');
  const turns = join(dataDir, 'lead-turns');
  const oldHome = join(turns, 'codex-home-first');
  const oldest = new Date('2025-01-01T00:00:00Z');
  fs.mkdirSync(oldHome, { recursive: true });
  fs.utimesSync(oldHome, oldest, oldest);
  const pool = createOutputPool({ root, nodeId: NODE_ID });
  const firstSource = 'a'.repeat(64);
  const runDir = 'tasks/history/runs/1';
  assert.equal((await pool.reserve({ run_dir: runDir, spec: { ...SPEC, source: firstSource } }, DEFAULT_OUTPUT_POLICY, { bytes: 0 })).state, 'ready');
  const lease = JSON.parse(fs.readFileSync(join(root, firstSource, 'lease.json'), 'utf8'));
  const capture = JSON.parse(fs.readFileSync(join(root, firstSource, 'capture.json'), 'utf8'));
  for (let i = 0; i < 320; i += 1) {
    const source = i.toString(16).padStart(64, '0');
    const run_dir = `tasks/history/runs/old-${i}`;
    fs.mkdirSync(join(dataDir, run_dir), { recursive: true });
    fs.mkdirSync(join(turns, `gemini-home-history-${i}`));
    fs.mkdirSync(join(root, source));
    fs.writeFileSync(join(root, source, 'lease.json'), JSON.stringify({ ...lease, lease: { ...lease.lease, source, run_dir } }));
    fs.writeFileSync(join(root, source, 'capture.json'), JSON.stringify({ ...capture, source }));
  }

  const startedSurvey = Promise.withResolvers<void>();
  const startedRemoval = Promise.withResolvers<void>();
  const unblock = Promise.withResolvers<void>();
  const surveyed = Promise.withResolvers<void>();
  const reported = Promise.withResolvers<NodeReportRequest>();
  const readdir = files.readdir;
  const rm = files.rm;
  const readdirSync = fs.readdirSync;
  const syncReads: string[] = [];
  t.mock.method(files, 'readdir', (async (path: Parameters<typeof readdir>[0], ...args: []) => {
    if (path === root) {
      startedSurvey.resolve();
      await unblock.promise;
    }
    return readdir(path, ...args);
  }) as typeof readdir);
  t.mock.method(files, 'rm', async (path: Parameters<typeof rm>[0], options: Parameters<typeof rm>[1]) => {
    if (path === oldHome) {
      startedRemoval.resolve();
      await unblock.promise;
    }
    return rm(path, options);
  });
  t.mock.method(fs, 'readdirSync', ((path: Parameters<typeof readdirSync>[0], ...args: []) => {
    if (path === root || path === turns || path === join(dataDir, 'tasks')) syncReads.push(String(path));
    return readdirSync(path, ...args);
  }) as typeof readdirSync);
  syncBuiltinESMExports();

  const logs: string[] = [];
  const polls: NodePollRequest[] = [];
  const stop = new AbortController();
  const client = createClient({
    dataDir, origin: 'http://127.0.0.1:1', token: 'f'.repeat(64),
    facts: { node_id: NODE_ID, name: 'test', hostname: 'test', platform: 'test' },
    executors: { questions: [] }, lookupEnv: async () => ({ env: process.env }),
    log: (line) => {
      logs.push(line);
      if (line.includes('node_output phase=inventory')) surveyed.resolve();
    },
    fetch: async (url, init) => {
      if (String(url).endsWith('/api/node/report')) {
        reported.resolve(JSON.parse(String(init?.body)) as NodeReportRequest);
        return Response.json({ accepted: false }, { status: 202 });
      }
      polls.push(JSON.parse(String(init?.body)) as NodePollRequest);
      if (polls.length === 1) {
        await Promise.all([startedSurvey.promise, startedRemoval.promise]);
        return Response.json({ command: { kind: 'lead_turn_status', id: 'status-command', turn_id: 'original-turn' }, protocol: NODE_PROTOCOL });
      }
      if (polls.length === 2) {
        await reported.promise;
        unblock.resolve();
        await surveyed.promise;
      } else {
        stop.abort();
      }
      return Response.json({ command: null, protocol: NODE_PROTOCOL });
    },
  });
  try {
    await client.run(AbortSignal.any([stop.signal, AbortSignal.timeout(25_000)]));
    assert.equal(polls.length, 3);
    assert.equal(polls[0]!.output!.capacity.available_runs, 0);
    assert.equal(polls[0]!.output_survey_pending, true);
    assert.equal(polls[1]!.cursor, 'status-command');
    assert.equal(polls[1]!.output!.capacity.available_runs, 0);
    assert.ok(polls[2]!.output!.capacity.available_runs > 0);
    assert.equal(polls[2]!.output_survey_pending, undefined);
    assert.equal(polls[2]!.output!.references.items.length, 32);
    assert.deepEqual((await reported.promise).result, { state: 'missing', turn_id: 'original-turn' });
    assert.deepEqual(syncReads, []);
    assert.ok(logs.some((line) => /command_id=status-command .*turn_id=original-turn phase=report accepted:false/.test(line)));
    assert.ok(logs.some((line) => /node_output phase=inventory elapsed_ms=\d+ published=true/.test(line)));
  } finally {
    unblock.resolve();
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test('unverified capacity refuses new reservations while preserving existing leases', async (t) => {
  const dataDir = tempDir(t);
  const controller = captureController(dataDir, NODE_ID, selectProcesses(), () => {});
  const runDir = 'tasks/example/runs/1';
  const first = { ...SPEC, source: '1'.repeat(64) };
  assert.equal((await controller.prepare(runDir, first)).state, 'capacity');
  await controller.refresh();
  assert.equal((await controller.prepare(runDir, first)).state, 'ready');
  await controller.takePolicy({ ...DEFAULT_OUTPUT_POLICY, store_bytes: DEFAULT_OUTPUT_POLICY.store_bytes / 2 });
  assert.equal(controller.report().capacity.available_runs, 0);
  assert.equal((await controller.prepare(runDir, first)).state, 'ready');
  assert.equal((await controller.prepare(runDir, { ...SPEC, source: '2'.repeat(64) })).state, 'capacity');
});
