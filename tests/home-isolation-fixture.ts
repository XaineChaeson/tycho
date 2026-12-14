// A fresh guard in the worker launches this same file in ordinary Node child processes.
import './guard.ts';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { join } from 'node:path';
import { isMainThread, workerData } from 'node:worker_threads';
import { defaultPrefix } from '../cli/paths.ts';
import { dataDirOf } from '../service/config.ts';
import { executorDirOf } from '../service/home-paths.ts';

function checkChild(first: string, scratch: string, mode: string): void {
  // On Windows libuv can copy USERPROFILE from the parent even with env: {}.
  // Exercise the intended OS fallback inside this disposable child.
  if (mode === 'missing') {
    delete process.env.USERPROFILE;
    delete process.env.HOME;
  }
  const account = userInfo().homedir;
  assert.notEqual(first, account);
  assert.equal(process.env.TYCHO_TEST_OWNER_HOME, first);
  if (mode === 'inherit') assert.equal(homedir(), first);
  if (mode === 'override') assert.equal(homedir(), scratch);
  if (mode === 'missing') assert.equal(homedir(), account);

  let current: string;
  try { current = homedir(); }
  catch (err) {
    // An explicitly empty Windows USERPROFILE can make libuv reject the lookup itself.
    assert.equal(process.platform, 'win32');
    assert.equal(mode, 'empty');
    assert.equal((err as { info?: { code?: string } }).info?.code, 'ENOENT');
    current = account;
  }
  for (const [read, name, dir] of [[dataDirOf, 'TYCHO_DATA', 'host'], [defaultPrefix, 'TYCHO_PREFIX', 'app']] as const) {
    if (mode !== 'override') assert.throws(() => read({}, current), new RegExp(name));
    for (const home of [first, account]) {
      assert.throws(() => read({ [name]: '' }, home), new RegExp(name));
      const target = join(home, '.tycho', dir);
      assert.throws(() => read({ [name]: target }, scratch), new RegExp(name));
    }
    assert.equal(read({}, scratch), join(scratch, '.tycho', dir));
    const path = read({ [name]: join(scratch, dir) }, account);
    assert.equal(path, join(scratch, dir));
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, 'ok'), dir);
  }
  for (const home of [first, account]) {
    assert.throws(() => executorDirOf({}, home, 'CODEX_HOME', '.codex'), /测试碰不到/);
  }
}

if (isMainThread) {
  checkChild(process.argv[2]!, process.argv[3]!, process.argv[4]!);
} else {
  const { first, scratch } = workerData;
  for (const [mode, env] of Object.entries({
    missing: {},
    empty: { HOME: '', USERPROFILE: '' },
    inherit: undefined,
    override: { HOME: scratch, USERPROFILE: scratch, TYCHO_TEST_OWNER_HOME: scratch },
  })) {
    const child = spawnSync(process.execPath, [import.meta.filename, first, scratch, mode], { env, encoding: 'utf8' });
    assert.ifError(child.error);
    assert.equal(child.status, 0, mode + '\n' + child.stderr);
  }
}
