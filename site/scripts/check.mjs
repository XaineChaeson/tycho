import assert from 'node:assert/strict';
import { mkdirSync, readFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { chromium } from 'playwright';
import { parse } from 'parse5';
import { bookmarks } from './bookmarks.mjs';
import { articles, checkTranslations, checkWikiFacts, checkTarget, checkUnsupported } from './contracts.mjs';
import { wikiTools, httpSettings } from './reference.mjs';
import { serve } from './serve.mjs';
import { RELEASE_DIRS, RELEASE_FILES } from '../../scripts/pack.ts';

const site = resolve(import.meta.dirname, '..');
const dist = resolve(process.env.TYCHO_DOCS_CHECK_DIST || join(site, 'dist'));
const shots = process.env.TYCHO_DOCS_SHOTS;
const browser = await chromium.launch({ channel: process.env.TYCHO_DOCS_BROWSER || (process.platform === 'darwin' ? 'msedge' : undefined) });
const server = await serve(dist);
const base = server.url;
const context = await browser.newContext({ reducedMotion: 'reduce', viewport: { width: 1440, height: 900 } });
const page = await context.newPage();

function elements(node, out = []) {
  if (node.tagName) out.push(node);
  for (const child of node.childNodes || []) elements(child, out);
  return out;
}
const attr = (node, name) => node.attrs.find(a => a.name === name)?.value;
const documents = new Map();
async function documentAt(path) {
  if (!documents.has(path)) {
    const response = await fetch(new URL(path, base));
    assert.equal(response.status, 200, 'Missing page ' + path);
    documents.set(path, elements(parse(await response.text())));
  }
  return documents.get(path);
}
async function verifyBookmarks() {
  assert.equal(bookmarks.pages.length, 30);
  const targets = new Map();
  let fragments = 0;
  for (const { from, to, fragments: mapping } of bookmarks.pages) {
    const source = await documentAt(from);
    if (from !== to) assert.equal(attr(source.find(el => attr(el, 'id') === 'destination'), 'href'), '/tycho/' + to);
    for (const [id, target] of Object.entries(mapping)) {
      fragments++;
      const group = source.find(el => attr(el, 'id') === id);
      assert.ok(group, 'Missing source fragment ' + from + '#' + id);
      assert.equal(attr(elements(group).find(el => el.tagName === 'a'), 'href'), '/tycho/' + target);
    }
    for (const target of [to, ...Object.values(mapping)]) {
      const path = target.split('#')[0];
      if (!targets.has(path)) targets.set(path, new Set((await documentAt(path)).map(el => attr(el, 'id')).filter(Boolean)));
      checkTarget(targets, target);
    }
  }
  assert.equal(fragments, 283);
  // Exercise URL decoding, fragments, search and old directory indexes in a browser.
  for (const [old, next] of [
    ['docs/', 'zh/tutorial/first-run/'],
    ['docs/security.html', 'en/about/security/'],
    ['?source=readme#fleet', bookmarks.pages[0].fragments.fleet.replace('#', '?source=readme#')],
    ['docs/settings.html#备份', 'legacy/docs/settings.html#备份'],
  ]) {
    await page.goto(new URL(old, base).href);
    await page.waitForURL(new URL(next, base).href);
  }
  console.log('Legacy bookmarks: 30 routes / 283 linked fragments verified');
}

const searchCases = {
  zh: [['六位码', 'reference/settings'], ['反代', 'reference/settings'], ['写文件', 'tutorial/first-run'],
    ['read_wiki', 'reference/wiki'], ['tycho node help', 'reference/cli'], ['报告安全', 'about/security']],
  en: [['six-digit', 'reference/settings'], ['reverse proxy', 'reference/settings'], ['first-note.md', 'tutorial/first-run'],
    ['read_wiki', 'reference/wiki'], ['tycho node help', 'reference/cli'], ['security', 'about/security']],
};
async function checkLanguage(lang) {
  const keys = [];
  for (const slug of articles) {
    const path = lang + '/' + slug + '/';
    const html = (await documentAt(path)).find(el => el.tagName === 'html');
    assert.equal(attr(html, 'lang'), lang === 'zh' ? 'zh-CN' : 'en', path);
    keys.push(path.slice(0, -1));
  }
  await page.goto(base + lang + '/reference/wiki/');
  const rows = await page.locator('main tbody tr').evaluateAll(items => items.map(row => ({
    name: row.cells[0].textContent, grant: row.cells[1].textContent,
  })));
  checkWikiFacts(rows, wikiTools());
  const results = await page.evaluate(async queries => {
    const index = await import('/tycho/pagefind/pagefind.js');
    const ranks = [];
    for (const [query, target] of queries) {
      const { results } = await index.search(query);
      const paths = await Promise.all(results.slice(0, 3).map(async item => (await item.data()).url));
      const locale = document.documentElement.lang.startsWith('zh') ? 'zh' : 'en';
      ranks.push({ query, rank: paths.indexOf('/tycho/' + locale + '/' + target + '/') + 1, paths });
    }
    return ranks;
  }, searchCases[lang]);
  console.log('Search ' + lang + ': ' + results.map(r => r.query + '=' + r.rank).join(', '));
  for (const result of results) {
    assert.ok(result.rank > 0, JSON.stringify(result));
    assert.ok(result.paths.every(path => path.startsWith('/tycho/' + lang + '/')));
  }
  await page.goto(base + lang + '/reference/settings/');
  const settings = await page.locator('main tbody tr').evaluateAll(items => items.map(row =>
    Array.from(row.cells, cell => cell.textContent).slice(0, 3)));
  assert.deepEqual(settings, httpSettings.map(([key, def]) => [key, def.type, JSON.stringify(def.default)]));
  return keys;
}

async function checkDemo() {
  const eager = [];
  const escaped = [];
  page.on('request', req => {
    const url = new URL(req.url());
    if (url.pathname.startsWith('/tycho/demo/')) eager.push(url.pathname);
    if (['https:', 'http:'].includes(url.protocol) && (url.origin !== new URL(base).origin || url.pathname.startsWith('/api/'))) escaped.push(url.pathname);
  });
  await page.goto(base + 'zh/');
  assert.deepEqual(eager, []);
  await page.locator('a[href*="/demo/"]').first().click();
  await page.locator('[data-slot="dispatch-graph"]').waitFor();
  await page.getByRole('tab', { name: '泳道时间线' }).click();
  await page.locator('[data-slot="v1-timeline-panel"]').waitFor();
  await page.getByRole('tab', { name: '派发图' }).click();
  assert.ok(eager.includes('/tycho/demo/demo-engine.js'));
  const probes = await page.evaluate(async () => {
    const probes = [];
    for (const [url, method] of [['/api/unlisted', 'GET'], ['/api/unlisted', 'POST'], ['https://example.invalid/api/state', 'GET']]) {
      const r = await fetch(url, { method });
      probes.push({ status: r.status, body: await r.json() });
    }
    return probes;
  });
  probes.forEach(checkUnsupported);
  assert.deepEqual(escaped, []);
  await page.locator('[data-slot="dispatch-graph"][data-layout="columns"] svg path').first().waitFor({ state: 'attached' });
  if (shots) await page.screenshot({ path: join(shots, 'demo-dispatch-1440.png') });
  for (const lang of ['en', 'zh']) {
    await page.goto(base + lang + '/');
    await page.locator('a[href*="/demo/"]').first().click();
    await page.locator('[data-slot="dispatch-graph"]').waitFor();
    assert.equal(await page.locator('html').getAttribute('lang'), lang === 'en' ? 'en' : 'zh-CN', 'Demo locale');
    assert.equal(await page.locator('#tycho-demo-reset').innerText(), lang === 'en' ? 'Reset' : '重置');
  }
  assert.deepEqual(escaped, []);
  console.log('Explicit Demo: real dispatch graph and timeline; 3 denied probes; zero host/API network requests');
}

async function inspectLayouts() {
  for (const [lang, width, height, theme, slug, file] of [
    ['zh', 1440, 900, 'light', '', 'zh-home-1440-light'],
    ['en', 1920, 1080, 'dark', '', 'en-home-1920-dark'],
    ['zh', 390, 844, 'dark', '', 'zh-home-390-dark'],
    ['en', 390, 844, 'light', 'tutorial/first-run/', 'en-tutorial-390-light'],
  ]) {
    await page.setViewportSize({ width, height });
    await page.emulateMedia({ colorScheme: theme });
    await page.goto(base + lang + '/' + slug);
    assert.ok(await page.locator('h1').isVisible());
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), file);
    if (shots) await page.screenshot({ path: join(shots, file + '.png') });
  }
}

try {
  if (shots) mkdirSync(shots, { recursive: true });
  assert.ok([...RELEASE_FILES, ...RELEASE_DIRS].every(path => path !== '.' && !/^site(?:\/|$)/.test(path)));
  assert.equal(JSON.parse(readFileSync(join(site, '../package.json'))).dependencies, undefined);
  await verifyBookmarks();
  checkTranslations([...(await checkLanguage('en')), ...(await checkLanguage('zh'))]);
  await checkDemo();
  await inspectLayouts();
} finally {
  await browser.close();
  await server.close();
}
