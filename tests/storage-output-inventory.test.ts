// Reject false cache candidates from incomplete output pages without treating pool metadata as a transfer.
import './guard.ts';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { captureController, DEFAULT_OUTPUT_POLICY } from '../node/capture.ts';
import { machineScope } from '../node/runbox.ts';
import { openOutputWriter } from '../node/output-store.ts';
import { createOutputPool } from '../node/output-pool.ts';
import { outputCost } from '../shared/node-output.ts';
import { selectProcesses } from '../node/hostprocess.ts';
import { createClientTransport } from '../node/client-transport.ts';
import { collectStorage } from '../node/storage-survey.ts';
import { createNodes } from '../service/nodes.ts';
import { outputReport } from '../service/node-output.ts';
import { machineOutputView } from '../service/node-space.ts';
import { projectStorage } from '../service/fleet-storage.ts';
import { DONE, fixture, NODES_TUNED, USER } from './helpers.ts';

async function setup(t: TestContext) {
  const f = fixture(t);
  const { ledger, projectId } = f;
  const { task, run } = f.runningRun();
  ledger.settleRun(run.id, 0, DONE);
  ledger.acceptTask(task.id, '通过', USER, { withoutReview: true });
  f.force("UPDATE task SET closed_at='2000-01-01T00:00:00.000Z' WHERE id=?", task.id);
  const data = join(f.dir, 'survey');
  const cache = join(data, 'tasks', task.id, 'codex-home', 'cache');
  mkdirSync(cache, { recursive: true });
  writeFileSync(join(cache, 'entry'), 'cache payload');
  const storage = await collectStorage(data, [{ task_id: task.id, run_id: run.id, alive: false }]);
  assert.equal(storage.partial, false);
  assert.equal(storage.rows[0]?.kind, 'cache');
  // Windows cannot attest allocated blocks. The measured control changes only the cache row.
  const measured = { ...storage, rows: storage.rows.map(row => ({ ...row, allocated: 4096 })) };
  const ctl = captureController(data, run.node_id!, selectProcesses());
  const nodes = createNodes({ ...NODES_TUNED, ledger, pollHoldMs: () => 1, log: () => {} });
  const transport = createClientTransport({ origin: 'http://127.0.0.1', token: 'fixture', fetch: async (_, init) => {
    const body = JSON.parse(String(init?.body));
    const command = await nodes.poll('h1', { runs: [], bounded_output: 1, output: outputReport(body.output),
      facts: { node_id: run.node_id!, name: 'h1', hostname: 'h1', platform: 'test' } });
    assert.equal(command, null);
    return new Response('{}');
  } });
  const view = () => projectStorage(ledger, ledger.listMachines(), nodes, { projectId }, Date.now())[0]!;
  async function send(output: unknown) {
    await transport.post('/api/node/poll', { bounded_output: 1, output });
    const before = f.dump();
    const result = view();
    assert.equal(result.reclaimable, null);
    assert.deepEqual(f.dump(), before);
    return result;
  }
  function page(survey: typeof storage = measured) {
    const { capacity, references, legacy, advance } = ctl.report();
    advance();
    return { capacity, references, legacy, storage: survey };
  }
  await ctl.refresh();
  return { ctl, data, storage, send, page, nodes };
}

test('native empty pool keeps its charged owner file and exposes only a measurable eligible cache', async t => {
  const { page, send, storage, nodes } = await setup(t);
  const empty = page();
  assert.ok(empty.capacity.reserved_bytes > 0 && empty.capacity.used_bytes > 0);
  assert.equal(empty.capacity.issue, undefined);
  assert.equal(empty.capacity.inventory?.pending, 0);
  assert.equal(empty.capacity.inventory?.released, 0);
  const candidate = await send(empty);
  assert.deepEqual(nodes.admissionCapacity('h1'), empty.capacity);
  const publicView = machineOutputView({ runOutputCaptureMeta: () => undefined },
    { id: 'h1', nodeId: empty.capacity.inventory!.node_id }, nodes.reportedOutput('h1'), true);
  assert.equal(publicView?.capacity.inventory, undefined);
  t.diagnostic(JSON.stringify({ capacity: empty.capacity, candidate }));
  assert.equal(candidate.candidate_allocated, 4096);
  const actual = await send(page(storage));
  t.diagnostic(JSON.stringify({ observed: actual.rows[0] }));
  assert.equal(actual.candidate_allocated, storage.rows[0]!.allocated);
  if (process.platform === 'win32') assert.equal(actual.rows[0]!.disposition, 'unknown');
  else assert.equal(actual.rows[0]!.disposition, 'candidate');
});

const source = 'c'.repeat(64);
const spec = { version: 1 as const, source, raw_bytes: 8192, result_bytes: 65536 };
const run_dir = 'tasks/other/runs/work';
const envelope = Buffer.from(JSON.stringify({ version: 1, source, state: 'ready', reading: { text: 'pending' } }));

test('reservation, writing and interrupted delivery block candidates even after the reference page advances', async t => {
  const { ctl, page, send } = await setup(t);
  const old = page();
  const held = await ctl.prepare(run_dir, spec);
  assert.equal(held.state, 'ready');
  assert.equal((await send(page())).candidate_allocated, null);
  await ctl.refresh(true);
  const reserved = page();
  assert.equal(reserved.capacity.reserved_bytes - old.capacity.reserved_bytes, outputCost(spec.raw_bytes, spec.result_bytes));
  assert.equal((await send(reserved)).candidate_allocated, null);
  assert.equal((await send(old)).status, 'unavailable');
  const writer = await openOutputWriter(held.lease);
  writer.feed('stdout', Buffer.from('active'));
  await ctl.refresh(true);
  assert.equal((await send(page())).candidate_allocated, null);
  await writer.finish(envelope, 'ready');
  const first = await ctl.pool.readResult({ source, run_dir, offset: 0, bytes: 1 });
  assert.equal(first.state, 'ready');
  assert.equal(Buffer.from(first.base64, 'base64').length, 1);
  await ctl.refresh(true);
  const sealed = page();
  assert.equal(sealed.references.items[0]?.phase, 'sealed');
  assert.equal((await send(sealed)).candidate_allocated, null);
  const next = page();
  assert.deepEqual(next.references.items, []);
  assert.equal(next.capacity.inventory?.pending, 1);
  assert.equal((await send(next)).rows[0]?.reason, 'output_pending');
  assert.deepEqual(Buffer.from((await ctl.pool.readResult({ source, run_dir, offset: 0, bytes: 1024 })).base64, 'base64'), envelope);
  await ctl.pool.release(source);
  await ctl.refresh(true);
  const released = page();
  assert.ok(released.capacity.reserved_bytes > old.capacity.reserved_bytes);
  assert.equal(released.capacity.inventory?.released, 1);
  assert.equal((await send(released)).candidate_allocated, 4096);
  const dir = join(held.lease.root, source);
  assert.deepEqual(readdirSync(dir).sort(), ['lease.json', 'release.json', 'released.json']);
  renameSync(join(dir, 'release.json'), join(held.lease.root, '..', 'detached.json'));
  await ctl.refresh(true);
  assert.equal((await send(page())).candidate_allocated, null);
});

test('a release request still being written and a foreign lease cannot hide behind empty pages', async t => {
  const { ctl, send, page, data } = await setup(t);
  const held = await ctl.prepare(run_dir, spec);
  assert.equal(held.state, 'ready');
  const writer = await openOutputWriter(held.lease);
  await ctl.pool.release(source);
  await ctl.refresh(true);
  const pending = page();
  assert.equal((await ctl.pool.references()).items[0]?.phase, 'release_pending');
  assert.deepEqual(pending.references.items, []);
  assert.equal(pending.capacity.inventory?.pending, 1);
  assert.equal((await send(pending)).candidate_allocated, null);
  await writer.finish(envelope, 'ready');
  const foreign = createOutputPool({ root: join(machineScope(data), 'output'), nodeId: 'different' });
  const other = { ...spec, source: 'd'.repeat(64) };
  assert.equal((await foreign.reserve({ run_dir, spec: other }, DEFAULT_OUTPUT_POLICY, { bytes: 0 })).state, 'ready');
  await ctl.refresh(true);
  const mixed = page();
  assert.ok(mixed.capacity.other_node_reserved_bytes! > 0);
  assert.equal((await send(mixed)).candidate_allocated, null);
  assert.ok(await foreign.lease(other.source, run_dir));
});

test('missing proof, wrong registration, conflicting totals, incomplete pages and damaged inventory fail closed', async t => {
  const { page, send, ctl, data, nodes } = await setup(t);
  const original = page().capacity;
  const proof = original.inventory!;
  for (const change of [
    { inventory: undefined }, { inventory: { ...proof, node_id: 'replaced' } },
    { inventory: { ...proof, pending: undefined } }, { inventory: { ...proof, pending: -1 } },
    { inventory: { ...proof, released: -1 } }, { used_bytes: original.used_bytes + 1 },
    { external_bytes: 1 }, { sample: undefined }, { space: undefined }, { issue: 'failed' },
    { space: { ...original.space, at: Date.now() - 121000 } },
  ]) {
    const p = page();
    assert.equal((await send({ ...p, capacity: { ...p.capacity, ...change } })).candidate_allocated, null);
  }
  assert.equal((await send({ ...page(), references: { items: [], next: 'more' } })).candidate_allocated, null);
  assert.equal((await send({ ...page(), legacy: { items: [{ run_dir }] } })).candidate_allocated, null);
  assert.equal((await send(page())).candidate_allocated, 4096);
  const root = join(machineScope(data), 'output');
  const owner = join(root, 'owner.json');
  const body = readFileSync(owner);
  writeFileSync(owner, '{}');
  await ctl.refresh(true);
  assert.equal((await send(page())).candidate_allocated, null);
  assert.equal(nodes.admissionCapacity('h1')?.free_bytes, original.free_bytes);
  writeFileSync(owner, body);
  writeFileSync(join(root, 'unrecognized'), 'unknown');
  await ctl.refresh(true);
  assert.equal((await send(page())).candidate_allocated, null);
  assert.equal(readFileSync(join(root, 'unrecognized'), 'utf8'), 'unknown');
});
