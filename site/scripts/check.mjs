import assert from 'node:assert/strict';
import { globSync, mkdirSync, readFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { chromium } from 'playwright';
import { elements, attr } from './public-files.mjs';
import { parse } from 'parse5';
import { bookmarks } from './bookmarks.mjs';
import { articles, checkTranslations, checkWikiFacts, checkTarget, checkUnsupported } from './contracts.mjs';
import { wikiTools, projectTools } from './reference.mjs';
import { settingGroups } from './settings-reference.mjs';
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

const documents = new Map();
async function documentAt(path) {
  if (!documents.has(path)) {
    const response = await fetch(new URL(path, base));
    assert.equal(response.status, 200, 'Missing page ' + path);
    documents.set(path, elements(parse(await response.text())));
  }
  return documents.get(path);
}
async function verifyLinks() {
  const resources = new Set();
  const production = new URL('https://xainechaeson.github.io/tycho/');
  const routes = globSync('{en,zh,history}/**/index.html', { cwd: dist }).map(f => f.replaceAll('\\', '/').replace(/index\.html$/, ''));
  let count = 0;
  for (const route of routes) {
    const nodes = await documentAt(route);
    const actual = new URL(route, production);
    if (!route.startsWith('history/')) {
      const alternate = route.replace(/^(en|zh)/, m => m === 'en' ? 'zh' : 'en');
      assert.ok(nodes.some(n => attr(n, 'rel') === 'canonical' && new URL(attr(n, 'href'), actual).href === actual.href), route);
      assert.ok(nodes.some(n => attr(n, 'rel') === 'alternate' && new URL(attr(n, 'href'), actual).href === new URL(alternate, production).href), route);
      assert.doesNotMatch(nodes.filter(n => n.nodeName === 'p').map(n => n.childNodes.map(x => x.value || '').join('')).join(' '), /\b[0-7][0-9A-HJKMNP-TV-Z]{25}\b/);
    }
    for (const n of nodes) {
      for (const value of [attr(n, 'href'), attr(n, 'src'), ...((attr(n, 'srcset') || '').split(',').map(v => v.trim().split(' ')[0]))].filter(Boolean)) {
        const url = new URL(value, actual);
        if (url.origin !== production.origin) continue;
        assert.ok(url.pathname.startsWith(production.pathname), route + ' escapes base: ' + value);
        const path = url.pathname.slice(production.pathname.length);
        if (url.hash && !url.hash.startsWith('#/') && !path.startsWith('demo/')) {
          const id = decodeURIComponent(url.hash.slice(1));
          assert.ok((await documentAt(path)).some(el => attr(el, 'id') === id), route + ' broken link ' + path + '#' + id);
        }
        resources.add(path);
        count++;
      }
    }
  }
  for (const path of [...resources, 'search-index.json', 'notes/feed.xml', 'zh/feed.xml', 'en/feed.xml', 'assets/tycho-logo-512.png']) {
    const response = await fetch(new URL(path, base));
    assert.ok(response.ok, 'Missing asset or link ' + path);
    await response.arrayBuffer();
  }
  assert.equal((await fetch(base + 'unknown-page/')).status, 404);
  console.log('Crawled ' + routes.length + ' documents, ' + count + ' local links/assets and both language alternates');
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
  // Exercise each source redirect with a fragment and check the final browser URL.
  const tab = await context.newPage();
  await tab.route('**/*', route => route.request().resourceType() === 'document' ? route.continue() : route.abort());
  for (const { from, to, fragments: mapping } of bookmarks.pages) {
    if (from === to) continue;
    for (const [id, path] of [['', to], ...Object.entries(mapping)]) {
      const before = new URL(from + '?source=bookmark', base);
      before.hash = id;
      const after = new URL(path, base);
      after.search = before.search;
      await tab.goto(before.href, { waitUntil: 'commit' });
      await tab.waitForURL(after.href, { waitUntil: 'domcontentloaded', timeout: 6000 });
    }
  }
  await tab.close();
  console.log('Legacy bookmarks: 30 routes / 283 linked fragments verified');
}

const searchCases = {
  zh: [['六位码 放行','how/remote-access'], ['冷却','explain/dispatch'], ['http.reverseProxyPort','reference/settings/service'], ['read_wiki','reference/wiki'],
    ['写文件','tutorial/first-run'], ['彩色括号','how/trace-run'], ['tycho node help','reference/cli'], ['夜间免打扰','how/operate-host'],
    ['目录树三态授权','how/share-knowledge'], ['入站 签名','how/receive-messages'], ['回车换行','how/clients'], ['撤销批量操作','how/inbox']],
  en: [['approve a device','how/remote-access'], ['quota cooldown','explain/dispatch'], ['http.reverseProxyPort','reference/settings/service'], ['read_wiki','reference/wiki'],
    ['first-note.md','tutorial/first-run'], ['swimlane timeline','how/trace-run'], ['tycho node help','reference/cli'], ['quiet hours','how/operate-host'],
    ['directory grant','how/share-knowledge'], ['signed inbound','how/receive-messages'], ['quote a live reply','how/clients'], ['undo a batch action','how/inbox']],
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
  assert.ok(results.filter(row => row.rank > 0).length >= 11, JSON.stringify(results));
  for (const [i, result] of results.entries()) {
    if (i < 4) assert.ok(result.rank > 0, JSON.stringify(result));
    assert.ok(result.paths.every(path => path.startsWith('/tycho/' + lang + '/')));
  }
  for (const group of settingGroups) {
    const path = lang + '/reference/settings/' + group.id + '/';
    await page.goto(base + path);
    const settings = await page.locator('main tbody tr').evaluateAll(items => items.map(row =>
      Array.from(row.cells, cell => cell.textContent).slice(0, 3)));
    assert.deepEqual(settings, group.rows.map(([key, def]) => [key,
      def.choices ? def.type + ' (' + def.choices.join(', ') + ')' : def.type, JSON.stringify(def.default)]));
    keys.push(path.slice(0, -1));
  }
  await page.goto(base + lang + '/reference/mcp/');
  const project = await page.locator('main tbody tr').evaluateAll(rows => rows.map(row => row.cells[0].innerText));
  assert.deepEqual(project, projectTools().map(tool => tool.name));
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
    await page.evaluate(() => { location.hash = '/settings/dispatch.presets'; });
    await page.waitForURL(/#\/system\/settings$/);
    await page.locator('[data-setting-row="router.tier"]').waitFor();
    assert.equal(await page.locator('[data-setting-row="dispatch.presets"]').count(), 0);

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(base + 'demo/?lang=' + lang + '&go=project');
    const toggle = page.locator('[aria-controls="chat-companion"]');
    await toggle.click();
    const companion = page.locator('#chat-companion');
    await companion.getByRole('tab', { name: lang === 'en' ? 'Recent files' : '最近文件' }).click();
    const query = lang === 'en' ? 'notes' : '记录';
    await companion.getByRole('searchbox').fill(query);
    await page.keyboard.press('Control+k');
    await page.locator('[role="dialog"] [role="combobox"]:focus').waitFor();
    await page.keyboard.press('Escape');
    await companion.locator('input[type="search"]:focus').waitFor();
    assert.equal(await companion.getByRole('searchbox').inputValue(), query);
    await page.keyboard.press('Escape');
    await page.locator('[aria-controls="chat-companion"]:focus').waitFor();
    await page.setViewportSize({ width: 1440, height: 900 });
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
  checkTranslations([...(await checkLanguage('en')), ...(await checkLanguage('zh'))]);
  await checkDemo();
  await verifyBookmarks();
  await verifyLinks();
  await inspectLayouts();
} finally {
  await browser.close();
  await server.close();
}
