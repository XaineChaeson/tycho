// Global entry refresh on node polls: retries retryable faults/conflicts without resending content
// or rescanning executors, short-circuits steady-state polls with 0 mutex opens, and forces
// recomputation on explicit `repair_entry` commands or content updates.
import './guard.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, unlinkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createClient } from '../node/client.ts';
import { applyEntry, entryTargets } from '../node/global-entry.ts';
import { withEntryMutex } from '../node/global-entry-mutex.ts';
import { questionsFrom } from '../node/executors.ts';
import { codexAdapter } from '../adapters/codex.ts';
import { NODE_PROTOCOL, type NodeEntryContent, type NodePollRequest } from '../shared/node-protocol.ts';
const A = 'a'.repeat(32), B = 'b'.repeat(32);
const content = (id: string, text: string | null): NodeEntryContent => ({ publisher: { id }, digest: id + ':' + text, revisions: text === null ? [] : ['k@1'], text });

test('normal polls self-heal conflicts/faults without resending content, short-circuit steady state, and honor repair_entry', { timeout: 15000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'tycho-entry-poll-refresh-')); const profile = join(root, 'profile'); mkdirSync(profile);
  const env = { CODEX_HOME: profile }, targets = entryTargets(['codex']);
  const apply = (id: string, text: string | null) => applyEntry(content(id, text), targets, { env, home: root });
  const path = join(profile, 'AGENTS.md'), mutex = join(profile, '.tycho-entry-mutex.sqlite');
  apply(A, 'foreign A');
  let hostContent = content(B, null), supplied = 0, scans = 0, polls = 0, mutexCalls = 0;
  let steadyMutexBefore = 0;
  let steadyMutexAfter = 0;
  let textAfterResync = '';
  let repairDone: Promise<void> | undefined;
  let resolveRepair: (() => void) | undefined;
  const reports: NodePollRequest[] = [], times: number[] = [], scanCounts: number[] = []; const stop = new AbortController();
  let held: DatabaseSync | undefined; let originalMutex: Buffer | undefined;
  t.after(() => { held?.close(); rmSync(root, { recursive: true, force: true }); });
  const client = createClient({
    dataDir: join(root, 'data'), origin: 'http://127.0.0.1:1', token: 'synthetic',
    facts: { node_id: 'synthetic', name: 'entry-refresh', platform: 'test', hostname: 'private-profile' }, log: () => {},
    entry: {
      env,
      home: root,
      withMutex: (dir, work) => {
        mutexCalls += 1;
        return withEntryMutex(dir, work);
      },
    },
    executors: { questions: questionsFrom({ codex: codexAdapter }), run: async argv => {
      scans++; return argv.length === 2 && argv[1] === '--version' ? { stdout: 'codex-cli 0.162.0\n', stderr: '', code: 0 } : { stdout: '', stderr: '', code: 1 };
    } },
    fetch: (async (url: string | URL, init?: RequestInit) => {
      if (String(url).endsWith('/api/node/report')) {
        resolveRepair?.();
        return new Response(JSON.stringify({ accepted: true }), { status: 202 });
      }
      if (!String(url).endsWith('/api/node/poll')) throw Error('unexpected external request');
      if (polls === 0) await client.look(); // Only the initial discovery already started by run().
      if (repairDone) {
        await repairDone;
        repairDone = undefined;
      }
      const body = JSON.parse(String(init?.body)) as NodePollRequest;
      reports.push(body); times.push(performance.now()); scanCounts.push(scans); polls++;
      let command: unknown = null;
      if (polls === 2) apply(A, null); // Foreign A withdraws; previous state was 'occupied', so next poll retries automatically.
      if (polls === 3) steadyMutexBefore = mutexCalls; // Now cleanly 'cleared' — next poll must short-circuit with 0 mutex calls.
      if (polls === 4) {
        steadyMutexAfter = mutexCalls;
        // Hold SQLite mutex while host delivers new own content -> fails with busy ('下轮'), then self-heals automatically on poll 6.
        held = new DatabaseSync(mutex); held.exec('BEGIN EXCLUSIVE');
        hostContent = content(B, 'own B');
      }
      if (polls === 5) { held!.exec('ROLLBACK'); held!.close(); held = undefined; }
      if (polls === 6) {
        // External file removal is force-reasserted by explicit `repair_entry` ('resync') even with unchanged digest.
        unlinkSync(path);
        repairDone = new Promise<void>((resolve) => { resolveRepair = resolve; });
        command = { id: 'cmd-resync', kind: 'repair_entry', executor: 'codex', action: 'resync', content: hostContent };
      }
      if (polls === 7) {
        textAfterResync = readFileSync(path, 'utf8');
        // Corrupt mutex while host delivers updated content -> fails visibly, preserves file, and self-heals on poll 9 once restored.
        originalMutex = readFileSync(mutex); writeFileSync(mutex, 'unknown coordination file');
        hostContent = content(B, 'own B2');
      }
      if (polls === 8) writeFileSync(mutex, originalMutex!);
      if (polls === 9) stop.abort();
      const entry = body.entry?.digest !== hostContent.digest ? hostContent : undefined;
      if (entry) supplied++;
      console.log(JSON.stringify({ event: 'normal-entry-poll', poll: polls, scans, mutexCalls, report: body.entry }));
      return new Response(JSON.stringify({ protocol: NODE_PROTOCOL, command, look_every_ms: 600000, ...(entry ? { entry } : {}) }), { status: 200 });
    }) as typeof fetch,
  });
  await client.run(stop.signal);
  const state = (poll: number) => reports[poll - 1]!.entry!.executors[0]!;
  assert.equal(state(2).state, 'occupied'); assert.equal(state(2).projection?.state, 'present');
  assert.equal(state(3).projection?.state, 'absent', 'foreign owner withdrew; retry from occupied observes cleared without host resending content');
  assert.equal(state(3).state, 'cleared');
  assert.equal(state(4).state, 'cleared');
  assert.equal(steadyMutexAfter, steadyMutexBefore, 'steady-state poll with unchanged digest must invoke withEntryMutex 0 times');
  assert.equal(state(5).state, 'failed'); assert.match(state(5).note!, /下轮/);
  assert.equal(state(6).state, 'written', 'failed busy write self-heals on the next normal poll without resending content');
  assert.equal(state(7).state, 'written', 'repair_entry resync reasserts externally removed entry');
  assert.ok(textAfterResync.endsWith('own B'));
  assert.equal(state(8).state, 'failed'); assert.equal(state(8).projection?.state, 'present');
  assert.equal(state(9).state, 'written', 'corrupt mutex self-heals on the next normal poll once restored without resending content');
  assert.ok(readFileSync(path, 'utf8').endsWith('own B2'));
  assert.equal(supplied, 3, 'unchanged content is not resent to retry observation');
  assert.ok(scanCounts.every(count => count === scanCounts[0]), 'normal entry refresh runs no additional executor commands');
  assert.ok(reports.slice(2).every(report => report.executors?.at === reports[1]!.executors?.at), 'no new heavy executor/account/model scan');
  assert.equal(reports[2]!.entry?.digest, reports[1]!.entry?.digest);
  console.log(JSON.stringify({ event: 'normal-entry-poll-timing', polls, supplied, scans, mutexCalls, elapsedMs: times.at(-1)! - times[0]! }));
});
