// A missing translation, substituted grant, broken bookmark or simulated successful write must stop publication.
import assert from 'node:assert/strict';
import test from 'node:test';
import { articles, checkTranslations, checkWikiFacts, checkTarget, checkUnsupported } from '../scripts/contracts.mjs';

test('English content cannot fall back to the default locale', () => {
  const keys = articles.flatMap(key => ['en/' + key, 'zh/' + key]);
  assert.throws(() => checkTranslations(keys.filter(key => key !== 'en/tutorial/first-run')), /en\/tutorial\/first-run/);
});
test('a write tool cannot be published with a read grant', () => {
  const source = [{ name: 'write_wiki', grant: 'write' }];
  assert.throws(() => checkWikiFacts([{ name: 'write_wiki', grant: 'read' }], source), /grant|write_wiki/);
});
test('a route with a missing fragment fails even when its HTML exists', () => {
  assert.throws(() => checkTarget(new Map([['en/', new Set(['intro'])]]), 'en/#missing'), /missing/);
});
test('an unknown demo request must fail visibly', () => {
  assert.throws(() => checkUnsupported({ status: 200, body: { ok: true } }), /unsupported/i);
});
