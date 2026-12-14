// Keep the first home distinct from the account home even on CI where they normally coincide.
import './guard.ts';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Worker } from 'node:worker_threads';

test('临时主目录与系统登记目录不同，重建环境仍保护两处，只允许写入另选的临时目录', async t => {
  const root = mkdtempSync(join(tmpdir(), 'two-homes-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const first = join(root, 'first');
  const scratch = join(root, 'scratch');
  mkdirSync(scratch);
  for (const dir of ['host', 'app']) {
    const target = join(first, '.tycho', dir);
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, 'keep'), dir);
  }
  // A separate module cache lets the guard capture an independent initial identity.
  const worker = new Worker(new URL('./home-isolation-fixture.ts', import.meta.url), {
    env: { ...process.env, HOME: first, USERPROFILE: first, TYCHO_TEST_OWNER_HOME: first },
    workerData: { first, scratch },
  });
  const [code] = await once(worker, 'exit');
  assert.equal(code, 0);
  for (const dir of ['host', 'app']) {
    const target = join(first, '.tycho', dir);
    assert.deepEqual(readdirSync(target), ['keep']);
    assert.equal(readFileSync(join(target, 'keep'), 'utf8'), dir);
    assert.equal(readFileSync(join(scratch, dir, 'ok'), 'utf8'), dir);
  }
});
