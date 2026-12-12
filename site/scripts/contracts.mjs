import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { sections } from './catalog.mjs';

export const articles = sections.flatMap(([, , slugs]) => slugs);

export function checkTranslations(keys) {
  const content = new Set(keys);
  for (const slug of new Set([...articles, ...keys.map(key => key.slice(key.indexOf('/') + 1))])) {
    for (const lang of ['en', 'zh']) assert.ok(content.has(lang + '/' + slug), 'Missing ' + lang + '/' + slug);
  }
}

export function checkWikiFacts(rows, tools) {
  assert.deepEqual(rows.map(row => [row.name, row.grant]), tools.map(tool => [tool.name, tool.grant]), 'Wiki tool name or grant differs from the registry');
}

export function checkTarget(idsByPage, target) {
  const [path, fragment] = target.split('#');
  const ids = idsByPage.get(path);
  assert.ok(ids, 'Missing page ' + path);
  if (fragment) assert.ok(ids.has(fragment), 'Missing fragment ' + target);
}

export function checkDemoVersion(seedMap) {
  const changelog = readFileSync(new URL('../../CHANGELOG.md', import.meta.url), 'utf8');
  const version = /^## \[(\d+\.\d+\.\d+)\]/m.exec(changelog)?.[1];
  assert.ok(version, 'Missing release heading in CHANGELOG.md');
  assert.equal(seedMap['/api/state'].version, version);
  for (const machine of seedMap['/api/machines'].machines) assert.equal(machine.node.release.version, version);
}

export function checkUnsupported({ status, body }) {
  assert.ok(status >= 400 && body.code === 'demo_unsupported', 'Unsupported demo request must return an explicit error');
}
