// Measures the production bundle against a disposable ledger. Run after build:console.
import './browser-policy.ts';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { chromium } from 'playwright';
import { once } from 'node:events';
const browser = await chromium.launch({ channel: process.platform === 'win32' ? 'msedge' : undefined });
const stage = spawn(process.execPath, ['tests/console-stage.ts'], {
  stdio: ['pipe', 'pipe', 'inherit'],
  env: { ...process.env, TYCHO_WAVE2_STAGE: '1' },
});
try {
  const lines = createInterface({ input: stage.stdout });
  const [line] = await once(lines, 'line');
  const seed = JSON.parse(line);
  const page = await browser.newPage({ viewport: { width: 1728, height: 980 } });
  page.setDefaultTimeout(15000);
  await page.addInitScript(() => {
    const Native = window.EventSource;
    window.EventSource = class extends Native {
      constructor(...args) {
        super(...args);
        window.stageFrames = [];
        this.addEventListener('changed', event => window.stageFrames.push(JSON.parse(event.data)));
      }
    };
  });
  await page.goto(seed.url + seed.login);
  await page.getByRole('button', { name: '进入', exact: true }).click();
  await page.waitForURL(/#\/dispatch/);
  const href = '#/agents/' + seed.wave2.chatId + '/chat';
  await page.goto(seed.url + '/' + href);
  await page.locator('[data-slot="v1-msg-agent"]').first().waitFor();
  let reads = [];
  page.on('response', async res => {
    const url = new URL(res.url());
    if (!url.pathname.startsWith('/api/') || res.request().resourceType() !== 'fetch' || res.request().method() !== 'GET') return;
    const batch = reads;
    try {
      batch.push({ url: url.pathname + url.search, bytes: (await res.body()).length });
    } catch {
      // A navigation can cancel requests. Count only completed response bodies.
    }
  });
  const start = performance.now();
  await page.reload();
  await page.locator('[data-slot="v1-msg-agent"]').first().waitFor();
  const coldMs = performance.now() - start;
  await page.waitForTimeout(1100);
  const summarize = batch => ({
    count: batch.length,
    decodedBytes: batch.reduce((bytes, response) => bytes + response.bytes, 0),
    urls: batch.map(response => response.url),
  });
  const cold = summarize(reads);
  await page.locator('a[href="#/dispatch"]:visible').first().click();
  await page.getByRole('heading', { name: '派发态势', exact: true }).waitFor();
  await page.waitForTimeout(600);
  const link = page.locator('a[href="' + href + '"]:visible').first();
  await link.hover();
  await page.waitForTimeout(400);
  reads = [];
  const hot = await page.evaluate(async href => {
    const start = performance.now();
    const visible = () => [...document.querySelectorAll('[data-slot="v1-msg-agent"]')].some(e => e.getClientRects().length);
    const ready = new Promise(resolve => {
      const observer = new MutationObserver(() => {
        if (visible()) {
          observer.disconnect();
          resolve(performance.now() - start);
        }
      });
      observer.observe(document.body, { childList: true, subtree: true, attributes: true });
    });
    [...document.querySelectorAll('a')].find(e => e.getAttribute('href') === href && e.getClientRects().length).click();
    return ready;
  }, href);
  await page.waitForTimeout(800);
  const hotReads = summarize(reads);
  reads = [];
  await page.evaluate(async id => {
    window.stageFrames = [];
    const res = await fetch('/api/tasks/' + id + '/feedback', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'reuse' }),
    });
    if (!res.ok) throw new Error('stage feedback failed: ' + res.status);
  }, seed.wave2.cardId);
  await page.waitForFunction(() => window.stageFrames.some(frame => frame.domains?.includes('tasks')));
  await page.waitForTimeout(900);
  const frames = await page.evaluate(() => window.stageFrames);
  console.log(JSON.stringify({ coldMs, cold, hotMs: hot, hot: hotReads, changed: summarize(reads), frames }));
} finally {
  await browser.close();
  if (stage.exitCode === null) {
    const stopped = once(stage, 'exit');
    stage.stdin.end();
    await stopped;
  }
}
