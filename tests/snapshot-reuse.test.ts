// Prevent cache hits across tasks, stale permissions, partial writes and credential reuse.
import './guard.ts';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createClientTransport } from '../node/client-transport.ts';
import { writeSnapshotFile } from '../node/snapshot-file.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { transferScope } from '../service/snapshot-delivery.ts';
import { snapshotCache, snapshotReply } from '../runner/snapshot-transfer.ts';

test('negotiated hits verify the current manifest, missing or corrupt evidence refetches once', async () => {
  const files = ['brief.md', 'skills/a/SKILL.md', 'project-files/a', 'output.json', 'login.json'].map(path =>
    ({ path, text: path.repeat(100) }));
  const pack = { run_dir: 'tasks/a/runs/r', files };
  const scope = 'a'.repeat(64);
  assert.deepEqual(snapshotReply(pack, undefined, scope), pack);
  const fetch = snapshotCache();
  let calls = 0, hits = 0, corrupt = false, deny = false;
  const get = async (offer?: string) => {
    calls++;
    if (deny) throw new Error('revoked');
    const reply = snapshotReply(pack, offer, scope);
    for (const item of reply.files) if ('reuse' in item) {
      hits++;
      if (corrupt) item.reuse = 'b'.repeat(64);
    }
    return JSON.parse(JSON.stringify(reply));
  };
  assert.deepEqual((await fetch('a', get)).files, files);
  assert.equal(hits, 0);
  assert.deepEqual((await fetch('a', get)).files, files);
  assert.equal(hits, 3);
  const before = calls;
  corrupt = true;
  assert.deepEqual((await fetch('a', get)).files, files);
  assert.equal(calls, before + 2);
  corrupt = false;
  hits = 0;
  await fetch('b', get);
  assert.equal(hits, 0);
  const changed = async (offer?: string) => snapshotReply(pack, offer, 'c'.repeat(64));
  assert.deepEqual((await fetch('a', changed)).files, files);
  files.splice(1, 1);
  assert.deepEqual((await fetch('a', changed)).files, files);
  deny = true;
  await assert.rejects(fetch('a', get), /revoked/);
  assert.deepEqual((await fetch('a', async () => pack)).files, files);
});

test('a changed task, authorization, login, registration or workspace invalidates every reference', () => {
  const run = { task_id:'a', node_id:'node', login_id:'login' };
  const snapshot = { brief:'body', history:[], tier:'standard', tier_value:{kind:'content' as const,text:''}, timeout_ms:1, material_grant:'grant' };
  const base = transferScope(run, 'uid', snapshot);
  for (const scope of [
    transferScope({ ...run, task_id:'b' }, 'uid', snapshot),
    transferScope({ ...run, login_id:'other' }, 'uid', snapshot),
    transferScope({ ...run, node_id:'new' }, 'uid', snapshot),
    transferScope(run, 'new', snapshot),
    transferScope(run, 'uid', { ...snapshot, material_grant:'replaced' }),
    transferScope(run, 'uid', { ...snapshot, login_version:'replaced' }),
  ]) assert.notEqual(scope, base);
});

test('protocol 7 keeps independent bytes across disconnect, bad references, refused fallback and old peers', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'snapshot-transfer-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const files = [{path:'brief.md', text:'据实核对。'.repeat(200)},
    {path:'project-files/input', text:Buffer.alloc(1024, 0xfd).toString('base64'), encoding:'base64' as const}];
  const pack = {run_dir:'tasks/a/runs/b', files};
  const log: {phase:string; header:number; response:number; hits:number}[] = [];
  let phase = 'legacy';
  const server = createServer((req, res) => {
    const offer = req.headers['x-tycho-reuse']?.toString();
    const response = {protocol:7, ...snapshotReply(pack, phase === 'legacy' ? undefined : offer, 'a'.repeat(64))};
    let hits = 0;
    for (const file of response.files) if ('reuse' in file) {
      hits++;
      if (phase === 'bad' || phase === 'revoked') file.bytes++;
    }
    const wire = JSON.stringify(response);
    const entry = {phase, header:offer ? Buffer.byteLength('X-Tycho-Reuse: ' + offer + '\r\n') : 0, response:0, hits};
    log.push(entry);
    if (phase === 'revoked' && !offer) { res.writeHead(403).end(); return; }
    if (phase === 'disconnect') {
      res.writeHead(200, {'Content-Length':Buffer.byteLength(wire)});
      res.write('{', () => res.destroy());
      return;
    }
    entry.response = Buffer.byteLength(wire);
    res.end(wire);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const { get } = createClientTransport({origin:'http://127.0.0.1:' + address.port, token:'test'});
  const cache = snapshotCache();
  const load = (name: string) => {
    phase = name;
    return cache('a', offer => get('/snapshot', undefined, offer));
  };
  assert.deepEqual(await load('legacy'), pack);
  for (const name of ['cold', 'warm', 'bad', 'prime']) {
    const rebuilt = await load(name);
    assert.deepEqual(rebuilt, pack);
    for (const file of rebuilt.files) writeSnapshotFile(join(dir, name), file);
  }
  await assert.rejects(load('revoked'), {status:403});
  assert.deepEqual(await load('restored'), pack);
  await assert.rejects(load('disconnect'), /terminated|fetch failed|socket|reset|aborted/i);
  assert.deepEqual(await load('reconnect'), pack);
  assert.deepEqual(log.map(x => x.hits), [0,0,2,2,0,0,2,0,0,2,0]);
  for (const file of files) assert.deepEqual(readFileSync(join(dir, 'warm', file.path)), Buffer.from(file.text, file.encoding));
  t.diagnostic(JSON.stringify({platform:process.platform, snapshotTransfers:log}));
});
