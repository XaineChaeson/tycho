// Missing reader paths or a bookmark sent back to the retired template must stop the Pages handoff.
import assert from 'node:assert/strict';
import test from 'node:test';
import { articles, checkTranslations } from '../scripts/contracts.mjs';
import { bookmarks } from '../scripts/bookmarks.mjs';

test('the two editions cover every task in the published navigation', () => {
  for (const key of ['how/remote-access', 'how/operate-host', 'how/schedule', 'explain/evidence', 'reference/extensions']) {
    assert.ok(articles.includes(key), key);
  }
  const keys = articles.flatMap(key => ['zh/' + key, 'en/' + key]);
  assert.throws(() => checkTranslations([...keys, 'zh/how/orphan']), /orphan/);
});
test('every old link reaches current documentation or a dated source note', () => {
  for (const page of bookmarks.pages) {
    for (const target of [page.to, ...Object.values(page.fragments)]) {
      assert.doesNotMatch(target, /^legacy\//);
    }
  }
});

test('published commands copy literally and the Chinese search displays Chinese results', async () => {
  const { readFile } = await import('node:fs/promises');
  for (const lang of ['en', 'zh']) {
    const html = await readFile(new URL('../dist/' + lang + '/how/remote-access/index.html', import.meta.url), 'utf8');
    assert.match(html, />tycho open --print</);
    assert.doesNotMatch(html, /href="http:\/\/127\.0\.0\.1:18788[^"]+/);
    if (lang === 'zh') {
      assert.match(html, /操作指南/);
      assert.match(html, /清除搜索/);
    }
  }
});
