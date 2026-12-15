// Corrupt a disposable copy and require the same HTTP/browser gate used on the published preview to reject it.
import '../../scripts/browser-preflight.ts';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const site = resolve(import.meta.dirname, '..');
const copy = mkdtempSync(join(tmpdir(), 'tycho-docs-faults-'));
const cases = [
  { name: 'missing translation', path: 'en/tutorial/first-run/index.html', expected: 'Missing page en/tutorial/first-run/' },
  { name: 'broken bookmark', path: 'zh/how/operate-host/index.html', edit: s => s.replace('id="step-restore"', 'id="moved"'),
    expected: 'Missing fragment zh/how/operate-host/#step-restore' },
  { name: 'changed grant', path: 'en/reference/wiki/index.html', edit: s => s.replace(/(>write_wiki<[^\n]+\n[^\n]+>)write(<\/code>)/, '$1read$2'),
    expected: 'Wiki tool name or grant differs' },
  { name: 'unknown action claims success', path: 'demo/demo-engine.js', edit: s => s.replace(
    "return jsonRes({ error: 'This action is unavailable in the offline demo', code: 'demo_unsupported' }, 501);",
    'return jsonRes({ ok: true }, 200);'), expected: 'Unsupported demo request must return an explicit error' },
];
try {
  cpSync(join(site, 'dist'), copy, { recursive: true });
  for (const fault of cases) {
    const path = join(copy, fault.path);
    const original = readFileSync(path, 'utf8');
    if (fault.edit) {
      const changed = fault.edit(original);
      assert.notEqual(changed, original, 'Fault was not applied: ' + fault.name);
      writeFileSync(path, changed);
    } else {
      rmSync(path);
    }
    const result = spawnSync(process.execPath, [join(site, 'scripts/check.mjs')], { encoding: 'utf8',
      env: { ...process.env, TYCHO_DOCS_CHECK_DIST: copy, TYCHO_DOCS_SHOTS: '' } });
    assert.equal(result.status, 1, fault.name);
    assert.ok(result.stderr.includes(fault.expected), result.stderr);
    writeFileSync(path, original);
    console.log('Rejected: ' + fault.name);
  }
} finally {
  rmSync(copy, { recursive: true, force: true });
}
