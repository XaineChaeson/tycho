// Keep repository automation from selecting a personal browser, including on failed or repeated runs.
import './guard.ts';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import test from 'node:test';

const config = 'console/playwright.config.ts';
const check = 'site/scripts/check.mjs';
function probe(platform: string, entry: string, env: NodeJS.ProcessEnv = {}, ...args: string[]) {
  return new Promise<string>((resolve, reject) => {
    execFile(process.execPath, ['tests/browser-probe.mjs', platform, entry, ...args], {
      env: { ...process.env, CI: '', GITHUB_ACTIONS: '', TYCHO_CI_BROWSER: '', TYCHO_DOCS_BROWSER: '',
        PW_TEST_CONNECT_WS_ENDPOINT: '', PW_TEST_REUSE_CONTEXT: '', TYCHO_MEASURE: 'browser', ...env },
    }, (error, stdout, stderr) => {
      if (!error || !('code' in error) || error.code !== 1) return reject(Error(stdout + stderr));
      resolve(stdout + stderr);
    });
  });
}

for (const platform of ['darwin', 'win32', 'linux']) {
  test(platform + ' rejects implicit browser launches, including stale environment and reentry', async () => {
    const stale = { CI: 'true', GITHUB_ACTIONS: 'true' };
    for (const output of await Promise.all([probe(platform, config), probe(platform, check),
      probe(platform, config, stale), probe(platform, check, stale)])) {
      assert.doesNotMatch(output, /launch:|unexpected child/);
      assert.match(output, /Ego Lite/);
    }
  });
}

test('package scripts stop before any dependency, installation, build or test subprocess', async () => {
  for (const [dir, name] of [['console', 'e2e'], ['site', 'check']]) {
    const command = JSON.parse(readFileSync(dir + '/package.json', 'utf8')).scripts[name];
    assert.match(command, /^node \.\.\/scripts\/browser-preflight\.ts && /);
    const output = await probe('linux', 'scripts/browser-preflight.ts', { CI: 'true', PROBE_MISSING: '1' });
    assert.match(output, /Ego Lite/);
    assert.doesNotMatch(output, /launch:|missing Playwright|unexpected child/);
  }
});

test('CI needs an isolated Linux job and only selects bundled Chromium', async () => {
  const job = { CI: 'true', TYCHO_CI_BROWSER: 'chromium', PROBE_NET: 'isolated' };
  for (const entry of [config, check]) {
    const output = await probe('linux', entry, job);
    assert.match(output, /launch: bundled/);
    assert.match(output, /home cleaned/);
    for (const env of [{ PROBE_NET: 'external' }, { TYCHO_CI_BROWSER: 'msedge' }, { TYCHO_DOCS_BROWSER: 'chrome' }]) {
      const rejected = await probe('linux', entry, { ...job, ...env });
      assert.match(rejected, /Ego Lite/);
      assert.doesNotMatch(rejected, /launch:|unexpected child/);
    }
  }
});

test('explicit compatibility requests stay with one browser, never retry, install or persist', async () => {
  for (const name of ['chrome', 'msedge', 'chromium']) {
    const output = await probe('darwin', check, {}, '--compat-browser=' + name);
    assert.deepEqual(output.trim().split(/\r?\n/), [
      'launch: ' + (name === 'chromium' ? 'bundled' : name), 'synthetic launch failure', 'home cleaned',
    ]);
  }
  for (const args of [[], ['--compat-browser=ego'], ['--compat-browser=/tmp/chrome'],
    ['--compat-browser=chrome', '--compat-browser=msedge'], ['--compat-browser=chrome', '--user-data-dir=personal']]) {
    assert.match(await probe('darwin', check, {}, ...args), /Ego Lite/);
  }
  for (const env of [{ PW_TEST_CONNECT_WS_ENDPOINT: 'ws://127.0.0.1' }, { TYCHO_DOCS_BROWSER: 'msedge' }]) {
    assert.match(await probe('win32', check, env, '--compat-browser=msedge'), /Ego Lite/);
  }
  const missing = await probe('win32', check, { PROBE_MISSING: '1' }, '--compat-browser=msedge');
  assert.match(missing, /missing Playwright/);
  assert.doesNotMatch(missing, /launch:|unexpected child/);
  assert.match(await probe('win32', check), /Ego Lite/);
});

test('standalone tools and the demo cannot bypass the browser policy', async () => {
  for (const file of ['site/scripts/capture.mjs', 'site/scripts/check-failures.mjs', 'site/tests/demo-walkthrough.test.mjs',
    'console/e2e/measure-history.mjs', 'console/e2e/measure-navigation.mjs', 'console/e2e/measure-cold-dispatch.mjs',
    'console/e2e/registry-browser.mjs']) {
    const output = await probe('win32', file);
    assert.match(output, /Ego Lite/, file + ': ' + output);
    assert.doesNotMatch(output, /launch:|unexpected child/);
  }
  for (const file of readdirSync('console/e2e').filter(file => /\.(ts|mjs)$/.test(file))) {
    assert.doesNotMatch(readFileSync('console/e2e/' + file, 'utf8'), /msedge|preferEdge|launchPersistentContext|connectOverCDP/, file);
  }
});
