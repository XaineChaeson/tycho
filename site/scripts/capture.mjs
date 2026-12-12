// Capture release illustrations from the same static Console used by the published demo.
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';
import { serve } from './serve.mjs';
import { checkDemoVersion } from './contracts.mjs';

const [mode, source, destination] = process.argv.slice(2);
if (!['illustrations', 'matrix'].includes(mode) || !source || !destination) {
  throw Error('Usage: node site/scripts/capture.mjs illustrations|matrix DIST OUTPUT');
}
const out = resolve(destination);
const { url, close } = await serve(resolve(source));
const browser = await chromium.launch({ channel: 'msedge' });
const matrix = [];
const viewports = { desktop: [1440, 900], wide: [1920, 1080], mobile: [390, 844] };

async function photograph(lang, theme, size, name, path, ready, prepare) {
  const [width, height] = viewports[size];
  const context = await browser.newContext({
    viewport: { width, height }, colorScheme: theme, deviceScaleFactor: 1,
    locale: lang === 'zh' ? 'zh-CN' : 'en-US', hasTouch: size === 'mobile', reducedMotion: 'reduce',
  });
  try {
    const page = await context.newPage();
    const failures = [];
    page.on('request', request => {
      const target = new URL(request.url());
      if (target.origin !== new URL(url).origin || target.pathname.startsWith('/api/')) failures.push('external request');
    });
    page.on('pageerror', error => failures.push(error.message));
    page.on('response', response => { if (response.status() >= 400) failures.push('HTTP ' + response.status()); });
    await page.goto(url + path);
    await page.locator(ready).first().waitFor();
    if (prepare) await prepare(page);
    await page.evaluate(async () => {
      await document.fonts.ready;
      await Promise.all(Array.from(document.images).filter(img => img.loading !== 'lazy' && img.currentSrc).map(img => img.decode()));
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    });
    const metrics = await page.evaluate(() => ({
      width: document.documentElement.scrollWidth,
      ids: (document.body.innerText.match(/\b[0-7][0-9A-HJKMNP-TV-Z]{25}\b/g) ?? []).length,
    }));
    assert.deepEqual(failures, [], name);
    assert.ok(metrics.width <= width, name + ' horizontal overflow');
    assert.equal(metrics.ids, 0, name + ' exposes a raw ID');
    const directory = mode === 'illustrations' ? join(out, lang) : out;
    await mkdir(directory, { recursive: true });
    if (mode === 'illustrations') {
      const cdp = await context.newCDPSession(page);
      const { data } = await cdp.send('Page.captureScreenshot', { format: 'webp', quality: 92 });
      await writeFile(join(directory, name + '.webp'), Buffer.from(data, 'base64'));
    } else {
      const file = [lang, size, theme, name].join('-') + '.png';
      await page.screenshot({ path: join(directory, file), animations: 'disabled' });
      matrix.push({ file, lang, width, height, theme, surface: name });
    }
    console.log(lang, size, theme, name);
  } finally {
    await context.close();
  }
}

try {
  for (const lang of ['en', 'zh']) {
    const scene = JSON.parse(await readFile(join(source, 'demo', 'scene-' + lang + '.json'), 'utf8'));
    const { seedMap, projectId } = scene;
    checkDemoVersion(seedMap);
    const chat = seedMap['/api/projects'].projects.find(p => p.name === (lang === 'en' ? 'Daily companion' : '养生小天才'));
    const vault = seedMap['/api/wiki'].vaults.find(v => v.name === 'Acme Domain Wiki');
    const demo = 'demo/?lang=' + lang + '#';
    const graph = '[data-slot="dispatch-graph"]';
    const title = lang === 'en' ? 'Cap webhook retry backoff' : '修复 webhooks/retry.ts 指数退避抖动上限';
    const readyTask = page => page.getByText(title, { exact: true }).first().waitFor();
    if (mode === 'illustrations') {
      for (const [name, route, ready, size, theme, prepare] of [
        ['dispatch', '/dispatch', graph, 'desktop', 'light', readyTask],
        ['swimlanes', '/dispatch?view=timeline', '[data-slot="v1-timeline-panel"]', 'wide', 'dark', readyTask],
        ['context', '/agents/' + projectId + '/wiki', '[data-slot="v1-wiki-context-budget"]', 'desktop', 'light'],
        ['wiki-access', '/wiki?tab=access&vault=' + vault.id, '[data-slot="v1-wiki-access"] .permission-agent', 'wide', 'light',
          async page => { await page.locator('.permission-agent').filter({ hasText: 'ty' }).last().click(); await page.locator('.permission-title:visible').filter({hasText: /^domains$/}).first().waitFor(); }],
        ['system', '/system/notifications', '[data-slot="v1-system-notifications"]', 'desktop', 'dark'],
        ['inbox', '/inbox', '[data-slot="v1-inbox-detail"]', 'wide', 'light',
          page => page.getByText(lang === 'en' ? 'Approve the staging rollout' : '灰度上线与 #eng-ops 群播报确认', {exact:true}).first().waitFor()],
        ['mobile-chat', '/agents/' + chat.id + '/chat', '[data-slot="v1-msg-agent"]', 'mobile', 'dark'],
        ['schedule', '/schedule', 'main', 'desktop', 'light',
          page => page.getByText(lang === 'en' ? 'Recheck retries after the canary' : '复查灰度部署的重试率', {exact:true}).first().waitFor()],
      ]) await photograph(lang, theme, size, name, demo + route, ready, prepare);
    } else {
      for (const size of Object.keys(viewports)) for (const theme of ['light', 'dark']) {
        await photograph(lang, theme, size, 'home', lang + '/', 'h1');
        await photograph(lang, theme, size, 'docs', lang + '/tutorial/first-run/', 'article, .sl-markdown-content');
        if (size === 'mobile') await photograph(lang, theme, size, 'demo', demo + '/agents/' + chat.id + '/chat', '[data-slot="v1-msg-agent"]');
        else await photograph(lang, theme, size, 'demo', demo + '/dispatch', graph, readyTask);
      }
    }
  }
  if (mode === 'matrix') await writeFile(join(out, 'matrix.json'), JSON.stringify({browser:'Microsoft Edge', version: browser.version(), captures: matrix}, null, 2));
} finally {
  await browser.close();
  await close();
}
