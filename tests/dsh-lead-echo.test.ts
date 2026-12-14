// The actual ACP candidate must pass the existing six-step relay without access to Host material.
import './guard.ts';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import { test } from 'node:test';
import { openProbeRelay } from '../node/provider-probe.ts';
import { probeFixture } from './provider-probe-fixture.ts';

const entry = process.env.TYCHO_TEST_DSH_LEAD_ENTRY;
test('registered ACP root and domain echo through the six-step disposable probe', { skip: !entry, timeout: 90_000 }, async t => {
  const f = await probeFixture(t);
  const g = await f.grant();
  const relay = await openProbeRelay(g.words, step => f.node.call(g.step(step)));
  t.after(() => relay.close());
  const candidate = spawn(process.execPath, [join(import.meta.dirname, 'dsh-lead-echo.ts'), entry!], {
    env: { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT, TMPDIR: process.env.TMPDIR, TEMP: process.env.TEMP },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  t.after(() => { if (candidate.exitCode === null) candidate.kill(); });
  const done = once(candidate, 'close');
  let output = '';
  for (const stream of [candidate.stdout, candidate.stderr]) stream.on('data', data => { output += data; });
  candidate.stdin.end(JSON.stringify({ url: relay.url, words: g.words }));
  const [code] = await done;
  assert(!output.includes(f.key));
  assert.equal(code, 0, 'steps=' + f.requests.length + ' ' + output);
  assert.equal(await relay.done, true);
  assert.equal(f.requests.length, 6);
  assert.deepEqual(f.requests.map(req => req.reasoning_effort), ['max', 'max', 'max', 'high', 'high', 'high']);
  assert(f.requests.every(req => !req.tools && !JSON.stringify(req.messages).includes('get_project')));
  await assert.rejects(f.node.call(g.step(6)));
});
