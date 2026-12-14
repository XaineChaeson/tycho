// Compare built revisions without borrowing a running Host, user data or vendor sessions.
import './browser-policy.ts';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir, loadavg, cpus, release } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

const root = resolve(process.argv[2] ?? '.');
const count = Number(process.argv[3] ?? 20);
const mode = process.env.TYCHO_MEASURE ?? 'browser';
assert(['browser', 'http', 'catalog'].includes(mode));
assert(Number.isInteger(count) && count > 0);
const scratch = mkdtempSync(join(tmpdir(), 'tycho-read-'));
process.env.TYCHO_PREFIX = join(scratch, 'prefix');
process.env.TYCHO_DATA = join(scratch, 'data');
const load = file => import(pathToFileURL(join(root, file)));
await load('tests/guard.ts');
const { stage, signIn, LOGIN } = await load('tests/stage.ts');
console.log = console.error;
const cleanup = [];
const fixture = stage({ after: fn => cleanup.push(fn) }, { own: LOGIN });
const user = { actor: 'test' };
const result = { node: process.version, system: [process.platform, release(), cpus()[0].model], load: [loadavg()], samples: [] };

function seed({ ledger, tools, machines }) {
  const light = ledger.createProject({ name: '日程助理', machines: [] }, user);
  const dev = ledger.createProject({ name: '发布值班', logins: [LOGIN.id], spawnMachines: true,
    sources: [{ kind: 'repo', url: 'https://example.test/team.git' }] }, user);
  ledger.setProjectGrants(dev, ['accept', 'integrate', 'release'], user);
  ledger.createLead(dev, { name: '质量检查', charter: '核对交接' }, user);
  const catalogs = () => [light, dev].map(projectId => JSON.stringify(tools.list({ projectId, leadId: null })));
  const initial = catalogs();
  let segment;
  ledger.transaction(() => {
    for (const projectId of [light, dev]) {
      segment = ledger.ensureSegment(projectId).id;
      for (let i = 1; i <= 120; i++) {
        const label = projectId === dev ? '发布' : '会议';
        const msg = ledger.receiveMessage({ projectId, actor: 'console', channel: 'console',
          externalId: label + i, text: `请核对第 ${i} 期${label}安排。` });
        assert.equal(ledger.takeNextTurn(projectId).message.id, msg.id);
        ledger.writeOutbound({ channel: 'console', text: `**${label}记录 ${i}** 已核对。\n\n- 已确认交接时间\n- 已更新值班清单`, final: true, replyTo: msg.id });
        ledger.finishMessage(msg.id, 'processed');
      }
    }
  });
  const add = (title, parentId) => ledger.createTask({ title, goal: '复核交接清单', projectId: dev, parentId }, user);
  const ids = [];
  ledger.transaction(() => {
    const machine = machines.get(LOGIN.machine);
    for (let i = 1; i <= 1200; i++) {
      const task = add('旧版复盘 ' + i);
      if (i > 12) {
        ledger.abandonTask(task.id, '版本更替', user);
        continue;
      }
      ledger.queueTask(task.id, user);
      const run = ledger.createRun(task.id, { login: LOGIN, machine, expectedRevision: task.revision,
        snapshot: { executor: LOGIN.executor, tier: 'standard', machine_uid: machine.uid, timeout_ms: 60000 } }, user);
      ledger.markRunRunning(run.id);
      ledger.settleRun(run.id, 0, { status: 'done', summary: '已复核' }, i <= 6 ? { sessionRef: 'mock-' + i } : {});
      ledger.acceptTask(task.id, '通过', user, { withoutReview: true });
    }
    // Drain settlement notices before the fake lead can add replies to the measured history.
    for (let turn; (turn = ledger.takeNextTurn(dev));) {
      for (const message of [turn.message, ...turn.attached]) ledger.finishMessage(message.id, 'processed');
    }
    for (let i = 1; i <= 272; i++) {
      const task = add('交付核验 ' + i, i > 256 ? ids[0] : undefined);
      ledger.queueTask(task.id, user);
      ledger.holdTask(task.id, '等待核验', user);
      ids.push(task.id);
    }
  });
  result.catalogs = initial.map((json, i) => ({ tools: JSON.parse(json).length, bytes: Buffer.byteLength(json),
    equal: 0, comparisons: count }));
  for (let j = 0; j < count; j++) {
    ledger.updateTask(ids[1], { title: '交付核验 2 · 轮次 ' + j }, user);
    catalogs().forEach((json, i) => { if (initial[i] === json) result.catalogs[i].equal++; });
  }
  return { light, dev, segment, ids };
}

async function measure(service) {
  const { ledger } = service;
  const { light, dev, segment, ids } = seed(service);
  if (mode === 'catalog') return process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  const api = await signIn(service);
  const read = async path => {
    const res = await api.get(path);
    assert.equal(res.status, 200);
    return res.json();
  };
  const listing = '/api/tasks?top=1';
  let single = 0, batch = 0;
  const original = {};
  for (const method of ['isTaskResumable', 'resumableTaskIds']) {
    const fn = original[method] = ledger[method];
    ledger[method] = function (...args) {
      if (method === 'isTaskResumable') single++; else batch++;
      return fn.apply(this, args);
    };
  }
  const pageData = await read(listing).finally(() => Object.assign(ledger, original));
  result.list = { single, batch, roots: pageData.tasks.length, children: pageData.children.length, ended: pageData.ended_counts[dev] };
  assert.equal(result.list.ended, 1200);
  assert.equal(result.list.roots, 270);
  assert.equal(result.list.children, 16);
  assert.equal(pageData.tasks.filter(task => task.state === 'held').length, 256);
  const detail = '/api/tasks/' + ids[0];
  const messages = '/api/messages?segment=' + segment + '&limit=50';
  const browser = mode === 'browser' ? await chromium.launch({ channel: 'msedge' }) : null;
  if (browser) {
    cleanup.push(() => browser.close());
    result.browser = browser.version();
  }
  const delimiter = api.cookie.indexOf('=');
  const name = api.cookie.slice(0, delimiter), value = api.cookie.slice(delimiter + 1);
  const viewport = { width: 1440, height: 900 };
  const chat = id => '#/agents/' + id + '/chat';
  const list = '#/dispatch?view=list';
  const rows = '[data-slot="v1-dispatch-row"]';
  const replies = '[data-slot="v1-msg-agent"]';
  for (let i = -1; i < count; i++) {
    const sample = {};
    const timed = async (key, fn) => {
      const start = performance.now();
      const data = await fn();
      sample[key] = +(performance.now() - start).toFixed(2);
      return data;
    };
    assert.equal((await timed('httpList', () => read(listing))).tasks.length, result.list.roots);
    assert.equal((await timed('httpDetail', () => read(detail))).children.length, 16);
    assert.equal((await timed('httpMessages', () => read(messages))).messages.length, 50);
    assert.equal((await timed('segment', () => ledger.listMessages({ segmentId: segment, limit: 50 }))).length, 50);
    if (!browser) {
      if (i >= 0) result.samples.push(sample);
      continue;
    }
    const context = await browser.newContext({ viewport, locale: 'zh-CN' });
    await context.addCookies([{ name, value, url: api.base }]);
    const page = await context.newPage();
    page.setDefaultTimeout(10000);
    await page.addInitScript(() => {
      window.EventSource = class extends EventSource {
        constructor(...args) {
          super(...args);
          this.addEventListener('open', () => { window.connected = true; });
          this.addEventListener('changed', () => { window.changed = true; });
        }
      };
    });
    const visible = async (selector, text) => {
      await page.waitForFunction(([selector, text]) => [...document.querySelectorAll(selector)]
        .some(el => el.textContent.includes(text) && el.getClientRects().length), [selector, text]);
      await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
    };
    const navigate = (key, hash, selector, text) => timed(key, async () => {
      await page.evaluate(hash => { location.hash = hash; }, hash);
      await visible(selector, text);
    });
    try {
      await timed('cold', async () => {
        await page.goto(api.base + '/' + list, { waitUntil: 'commit' });
        await visible(rows, '交付核验');
      });
      await navigate('history', chat(dev), replies, '发布记录 120');
      await navigate('switch', chat(light), replies, '会议记录 120');
      await navigate('back', chat(dev), replies, '发布记录 120');
      await navigate('dispatch', list, rows, '交付核验');
      const scroller = page.locator('[data-slot="v1-dispatch-list"]');
      const top = await page.locator(rows).first().locator('span[title^="交付核验"]').first().getAttribute('title');
      const scroll = async end => {
        await scroller.evaluate((el, end) => { el.scrollTop = end ? el.scrollHeight : 0; }, end);
        await page.waitForFunction(([rows, top, end]) => {
          const first = document.querySelector(rows)?.querySelector('span[title^="交付核验"]')?.title;
          return first && (first === top) !== end;
        }, [rows, top, end]);
        await visible(rows, '交付核验');
      };
      await timed('listEnd', () => scroll(true));
      await scroll(false);
      await page.waitForFunction(() => window.connected);
      const index = Number(top.match(/交付核验 (\d+)/)?.[1]);
      assert(index > 0, top);
      const updated = '交付核验 ' + index + ' · 已复查 ' + (i + 2);
      await page.evaluate(() => { window.changed = false; });
      await timed('sse', async () => {
        ledger.updateTask(ids[index - 1], { title: updated }, user);
        await page.waitForFunction(() => window.changed);
        await visible(rows, updated);
      });
      if (i >= 0) result.samples.push(sample);
      if (i === count - 1 && process.argv[4]) {
        for (const [width, height] of [[1440, 900], [1920, 1080], [390, 844]]) {
          await page.setViewportSize({ width, height });
          await visible(rows, updated);
          assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
          await page.screenshot({ path: join(process.argv[4], 'dispatch-' + width + '.png') });
        }
      }
    } catch (error) {
      console.error('Completed operations', Object.keys(sample));
      throw error;
    } finally {
      await context.close();
    }
  }
  result.load.push(loadavg());
  result.p50p95 = Object.fromEntries(Object.keys(result.samples[0]).map(key => {
    const sorted = result.samples.map(row => row[key]).sort((a, b) => a - b);
    return [key, [0.5, 0.95].map(p => sorted[Math.ceil(count * p) - 1])];
  }));
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
}

try {
  await measure(await fixture.start({ consoleDir: join(root, 'console/dist'), dispatchIntervalMs: 60000 }));
} finally {
  for (const fn of cleanup.reverse()) await fn();
  rmSync(scratch, { recursive: true, force: true });
}
