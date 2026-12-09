// Warm timing must include the same browser checks and artifact upload that a cold preview performs.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

test('production, cold and warm runs use the full publication action', () => {
  const workflow = readFileSync(new URL('../../.github/workflows/docs-preview.yml', import.meta.url), 'utf8');
  const calls = workflow.match(/uses: \.\/\.github\/actions\/publish-docs\b/g) ?? [];
  assert.equal(calls.length, 3);
  const action = readFileSync(new URL('../../.github/actions/publish-docs/action.yml', import.meta.url), 'utf8');
  const build = action.indexOf('npm run docs:site');
  const verify = action.indexOf('npm --prefix site run check');
  const upload = action.indexOf('uses: actions/upload-artifact');
  assert.ok(build >= 0 && verify > build && upload > verify);
});
