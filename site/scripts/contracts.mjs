import assert from 'node:assert/strict';

export const articles = ['tutorial/first-run', 'reference/wiki', 'reference/cli', 'reference/settings',
  'about/security', 'about/contributing', 'notes/releases'];

export function checkTranslations(keys) {
  const content = new Set(keys);
  for (const slug of articles) {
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

export function checkUnsupported({ status, body }) {
  assert.ok(status >= 400 && body.code === 'demo_unsupported', 'Unsupported demo request must return an explicit error');
}
