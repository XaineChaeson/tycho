// Publishing the wrong language or loading the Console before a visitor asks breaks the entry path.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

for (const [lang, other] of [['zh', 'en'], ['en', 'zh']]) {
  test(`${lang} homepage serves static instructions and opens the Demo on demand`, async () => {
    const html = await readFile(new URL(`../dist/${lang}/index.html`, import.meta.url), 'utf8');
    assert.match(html, new RegExp(`<html[^>]*lang="${lang}(?:-[^"]+)?"`));
    assert.match(html, /<h1[ >]/);
    assert.match(html, /<figure[ >]/);
    assert.match(html, new RegExp(`href="/tycho/${lang}/tutorial/first-run/"`));
    assert.match(html, new RegExp(`href="/tycho/${other}/"`));
    assert.match(html, /<a\b[^>]*href="\/tycho\/demo\/(?:[?#][^"]*)?"/);
    assert.doesNotMatch(html, /<(?:iframe|script|link)\b[^>]*(?:src|href)="[^"]*(?:\/demo\/|demo-engine)/i);
  });
  test(`${lang} tutorial leads from a direct file to a delegated report`, async () => {
    const html = await readFile(new URL(`../dist/${lang}/tutorial/first-run/index.html`, import.meta.url), 'utf8');
    for (const cmd of ['tycho run --open', 'tycho node join', 'first-note.md']) {
      assert.ok(html.replace(/<[^>]+>/g, '').includes(cmd));
    }
    assert.match(html, lang === 'zh' ? /回执/ : /receipt/i);
  });
}
