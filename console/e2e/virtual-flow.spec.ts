// Real-Chromium verification for VirtualFlowRows across Agent Worklines (shared multi-section scroll),
// Global Dispatch List, and Swimlanes: off-screen spacer discipline, getItemKey height isolation under
// SSE prepend/reorder, dynamic scrollMargin tracking across preceding-section expansion/collapse,
// history pagination, keyboard crossing mount boundaries, Esc focus return, real back/forward, and 390px mobile.
import './dispatch-scope-cases';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import { extname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { expect, test, type Page } from '@playwright/test';


const repoRoot = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const shotsDir = process.env.TYCHO_VFLOW_SHOTS;

const STAGE_SCRIPT = `
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';

const rootTmp = mkdtempSync(join(tmpdir(), 'tycho-vflow-stage-'));
process.env.TYCHO_DATA = join(rootTmp, 'data');
process.env.TYCHO_PREFIX = join(rootTmp, 'prefix');
mkdirSync(process.env.TYCHO_DATA, { recursive: true });
mkdirSync(process.env.TYCHO_PREFIX, { recursive: true });

await import(${JSON.stringify(pathToFileURL(join(repoRoot, 'tests/guard.ts')).href)});
const { openLedger } = await import(${JSON.stringify(pathToFileURL(join(repoRoot, 'service/ledger.ts')).href)});
const { startService } = await import(${JSON.stringify(pathToFileURL(join(repoRoot, 'service/main.ts')).href)});
const { fakeRemote } = await import(${JSON.stringify(pathToFileURL(join(repoRoot, 'tests/fake-remote.ts')).href)});

const dataDir = process.env.TYCHO_DATA;
const remote = fakeRemote();
const USER = { actor: 'owner' };
const MIN = 60_000;
const HOUR = 3600_000;
const now = Date.now();
const iso = (ms) => new Date(ms).toISOString();
const machineId = 'vflow-node-01';

const ledgerInit = openLedger(join(dataDir, 'ledger.db'));
let projectId = '';
let firstAttnId = '';
let loginId = '';
const taskClocks = [];
const runClocks = [];

try {
  ledgerInit.joinMachine({
    id: machineId,
    host: machineId,
    nodeId: 'node-vflow',
    tokenHash: 'hash-vflow',
    local: true,
    platform: 'darwin',
    source: null,
    ephemeral: false,
  }, USER);
  const machine = ledgerInit.getMachine(machineId);
  ledgerInit.putMachineLogin({
    id: 'login-codex',
    name: '主力 Codex',
    executor: 'codex',
    machine: machineId,
    tiers: {},
    maxRuns: 16,
  }, USER);
  const login = ledgerInit.getMachineLogin(machineId, 'codex');
  loginId = login.id;
  projectId = ledgerInit.createProject({ name: '虚拟化压测库', category: '工程', logins: [login.id] }, USER);

  // 65 attention tasks (waiting_person), created oldest->newest so A-00 is row 0 (with 16 children + settled runs).
  for (let i = 64; i >= 0; i--) {
    const label = String(i).padStart(2, '0');
    const created = ledgerInit.createTask({
      projectId,
      title: \`待确认项 A-\${label} 核查虚拟化边界\`,
      goal: \`核查待确认虚拟化行 A-\${label}\`,
      tier: 'standard',
    }, USER);
    const id = created.id;
    ledgerInit.queueTask(id, USER);
    if (i === 0) firstAttnId = id;
    const t = now - (i + 2) * MIN;
    // Keep more than 50 lanes inside the one-hour zoom, even before the SSE insertion.
    if (i < 52) {
      const run = ledgerInit.createRun(id, {
        login,
        machine,
        expectedRevision: created.revision,
        snapshot: { executor: 'codex', tier: 'standard', brief: \`待确认行 A-\${label}\`, timeout_ms: 60_000 },
      }, USER);
      ledgerInit.markRunRunning(run.id);
      ledgerInit.settleRun(run.id, 0, {
        status: 'waiting',
        ask: [{ question: \`请确认 A-\${label} 变更范围\` }],
        summary: \`A-\${label} 已准备就绪等待确认\`,
        artifacts: [],
      });
      runClocks.push({ id: run.id, created: t - 5 * MIN, started: t - 4 * MIN, ended: t });
    }
    taskClocks.push({ id, created: t - 5 * MIN, closed: null, state: 'waiting_person' });
  }

  // 16 child tasks under A-00 (mirrors real Wave 2A batch expansion, shifting following sections by >700px).
  for (let c = 15; c >= 0; c--) {
    const label = String(c + 1).padStart(2, '0');
    const child = ledgerInit.createTask({
      projectId,
      parentId: firstAttnId,
      title: \`子任务 A-00-C\${label}\`,
      goal: \`A-00 子步骤 \${label}\`,
      tier: 'standard',
    }, USER);
    ledgerInit.queueTask(child.id, USER);
    const t = now - (c + 2) * 10_000;
    taskClocks.push({ id: child.id, created: t - MIN, closed: null, state: 'waiting_person' });
  }

  // 75 active tasks (queued; created oldest->newest so B-00 is row 0) — >50 so active section is simultaneously virtualized.
  for (let i = 74; i >= 0; i--) {
    const label = String(i).padStart(2, '0');
    const created = ledgerInit.createTask({
      projectId,
      title: \`活跃线程 B-\${label} 执行队列任务\`,
      goal: \`执行 B-\${label}\`,
      tier: 'standard',
    }, USER);
    ledgerInit.queueTask(created.id, USER);
    const t = now - (100 + i) * MIN;
    taskClocks.push({ id: created.id, created: t, closed: null, state: 'queued' });
  }

  // 65 cold history tasks (done, >72h ago) so window=all paginates 50 + 15 and virtualizes v1-work-history.
  for (let i = 64; i >= 0; i--) {
    const label = String(i).padStart(2, '0');
    const created = ledgerInit.createTask({
      projectId,
      title: \`冷历史 H-\${label} 已归档交付\`,
      goal: \`历史交付 H-\${label}\`,
      tier: 'standard',
    }, USER);
    const id = created.id;
    ledgerInit.queueTask(id, USER);
    const t = now - (75 + i) * HOUR;
    const run = ledgerInit.createRun(id, {
      login,
      machine,
      expectedRevision: created.revision,
      snapshot: { executor: 'codex', tier: 'standard', brief: \`历史 H-\${label}\`, timeout_ms: 60_000 },
    }, USER);
    ledgerInit.markRunRunning(run.id);
    ledgerInit.settleRun(run.id, 0, { status: 'done', summary: \`完成 H-\${label}\`, artifacts: [] });
    if (ledgerInit.getTask(id).state === 'ready') ledgerInit.acceptTask(id, '已验收', USER);
    runClocks.push({ id: run.id, created: t - 10 * MIN, started: t - 9 * MIN, ended: t });
    taskClocks.push({ id, created: t - 10 * MIN, closed: t, state: 'done' });
  }
} finally {
  ledgerInit.close();
}

const db = new DatabaseSync(join(dataDir, 'ledger.db'));
try {
  const updTask = db.prepare('UPDATE task SET state = ?, created_at = ?, closed_at = ? WHERE id = ?');
  const updRun = db.prepare('UPDATE run SET created_at = ?, started_at = ?, ended_at = ? WHERE id = ?');
  db.exec('BEGIN');
  for (const row of taskClocks) {
    updTask.run(row.state, iso(row.created), row.closed ? iso(row.closed) : null, row.id);
  }
  for (const row of runClocks) {
    updRun.run(iso(row.created), iso(row.started), row.ended ? iso(row.ended) : null, row.id);
  }
  db.prepare('UPDATE machine SET last_seen_at = ? WHERE id = ?').run(iso(now), machineId);
  db.exec('COMMIT');
} finally {
  db.close();
}

const fakeClaude = ${JSON.stringify(join(repoRoot, 'tests/fake-claude.mjs'))};
Object.assign(process.env, { FAKE_CLAUDE_LOG: join(dataDir, 'fake.log'), FAKE_CLAUDE_TOOLS: '[]' });
const service = await startService({
  dataDir,
  port: 0,
  claude: [process.execPath, fakeClaude],
  connect: remote.connect,
  dispatchIntervalMs: 600_000,
  watchIntervalMs: 600_000,
  outboxIntervalMs: 600_000,
});

const link = service.auth.createLink();
process.stdout.write(JSON.stringify({
  url: 'http://127.0.0.1:' + service.port,
  login: '/login#' + link.credential,
  projectId,
  firstAttnId,
}) + '\\n');

// Listen for stdin commands ('insert_attention' -> live SSE insertion at top of attention section).
const rl = createInterface({ input: process.stdin });
for await (const line of rl) {
  const cmd = line.trim();
  if (cmd === 'insert_attention') {
    const machine = service.ledger.getMachine(machineId);
    const login = service.ledger.getMachineLogin(machineId, 'codex');
    const createdNew = service.ledger.createTask({
      projectId,
      title: 'SSE实时置顶待确认项 NEW-00',
      goal: '实时插入验证 getItemKey 高度不串位',
      tier: 'standard',
    }, USER);
    service.ledger.queueTask(createdNew.id, USER);
    const run = service.ledger.createRun(createdNew.id, {
      login,
      machine,
      expectedRevision: createdNew.revision,
      snapshot: { executor: 'codex', tier: 'standard', brief: '实时新增等待确认', timeout_ms: 60_000 },
    }, USER);
    service.ledger.markRunRunning(run.id);
    service.ledger.settleRun(run.id, 0, {
      status: 'waiting',
      ask: [{ question: '请确认实时插入项' }],
      summary: '实时新增已完成准备',
      artifacts: [],
    });
    process.stdout.write(JSON.stringify({ inserted: createdNew.id }) + '\\n');
  }
}

await service.stop();
rmSync(rootTmp, { recursive: true, force: true });
`;

async function snap(page: Page, name: string) {
  if (!shotsDir) return;
  mkdirSync(shotsDir, { recursive: true });
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  await page.screenshot({ path: join(shotsDir, name), animations: 'disabled' });
}

async function settleScroll(page: Page, scrollSelector: string, y: number) {
  await page.locator(scrollSelector).evaluate((el, pos) => { el.scrollTop = pos; }, y);
  await page.evaluate(() => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))));
}

// Inspect visible rows inside a scroll container for overlap and blank viewport gaps.
async function probeViewportGeometry(
  page: Page,
  scrollSelector: string,
  rowSelector: string,
) {
  return page.evaluate(({ scrollSelector, rowSelector }) => {
    const scroller = document.querySelector<HTMLElement>(scrollSelector);
    if (!scroller) return { ok: false, reason: 'missing scroller', overlaps: [], gapPx: 9999, visibleCount: 0, mountedCount: 0, visibleIds: [] as string[] };
    const sr = scroller.getBoundingClientRect();
    const rows = [...scroller.querySelectorAll<HTMLElement>(rowSelector)];
    const rects = rows.map((el) => {
      // Measure the full virtual row wrapper `[data-index]` when present so an expanded inline stream
      // inside a row is counted as real row height rather than a gap between row headers.
      const boxEl = el.closest<HTMLElement>('[data-index]') ?? el;
      const r = boxEl.getBoundingClientRect();
      const id = el.querySelector<HTMLElement>('[data-task-open]')?.dataset.taskOpen ?? el.getAttribute('data-lane-id') ?? '';
      return { id, top: r.top, bottom: r.bottom, height: r.height };
    }).sort((a, b) => a.top - b.top);

    const overlaps: { prev: string; next: string; delta: number }[] = [];
    for (let i = 1; i < rects.length; i++) {
      const prev = rects[i - 1]!;
      const curr = rects[i]!;
      if (curr.top < prev.bottom - 1.5) {
        overlaps.push({ prev: prev.id, next: curr.id, delta: Math.round((curr.top - prev.bottom) * 10) / 10 });
      }
    }

    // Check coverage inside the scroll viewport (excluding sticky/section headers <= 36px).
    const vis = rects.filter((r) => r.bottom > sr.top + 36 && r.top < sr.bottom - 4);
    let maxGap = 0;
    if (vis.length === 0) {
      maxGap = Math.round(sr.height);
    } else {
      const topGap = vis[0]!.top - (sr.top + 36);
      if (topGap > 44) maxGap = Math.max(maxGap, Math.round(topGap));
      for (let i = 1; i < vis.length; i++) {
        const g = vis[i]!.top - vis[i - 1]!.bottom;
        if (g > 44) maxGap = Math.max(maxGap, Math.round(g));
      }
      const remainingScroll = scroller.scrollHeight - (scroller.scrollTop + scroller.clientHeight);
      if (remainingScroll > 120) {
        const botGap = sr.bottom - vis[vis.length - 1]!.bottom;
        if (botGap > 44) maxGap = Math.max(maxGap, Math.round(botGap));
      }
    }

    return {
      ok: overlaps.length === 0 && maxGap <= 44 && vis.length > 0,
      scrollTop: Math.round(scroller.scrollTop),
      scrollHeight: Math.round(scroller.scrollHeight),
      clientHeight: Math.round(scroller.clientHeight),
      mountedCount: rows.length,
      visibleCount: vis.length,
      overlaps,
      gapPx: maxGap,
      visibleIds: vis.map((v) => v.id),
    };
  }, { scrollSelector, rowSelector });
}

test('real-browser VirtualFlowRows audit: multi-section shared scroll, dynamic heights, SSE prepend, pagination, keyboard, back/forward, and 390px', async ({ browser }) => {
  const server = spawn(process.execPath, ['--input-type=module', '-e', STAGE_SCRIPT], {
    cwd: repoRoot,
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const lines = createInterface({ input: server.stdout });
  const jsonQueue: unknown[] = [];
  const waiters: ((v: unknown) => void)[] = [];
  lines.on('line', (line) => {
    if (!line.startsWith('{')) return;
    const parsed = JSON.parse(line);
    const waiter = waiters.shift();
    if (waiter) waiter(parsed);
    else jsonQueue.push(parsed);
  });
  const nextJson = <T,>(): Promise<T> => {
    if (jsonQueue.length > 0) return Promise.resolve(jsonQueue.shift() as T);
    return new Promise<T>((resolve, reject) => {
      waiters.push((v) => resolve(v as T));
      server.once('exit', () => reject(new Error('Stage exited before emitting JSON')));
    });
  };

  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, colorScheme: 'light' });
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  try {
    const stage = await nextJson<{ url: string; login: string; projectId: string; firstAttnId: string }>();
    await page.goto(new URL(stage.login, stage.url).href);
    await page.getByRole('button', { name: '进入', exact: true }).click();
    await expect(page).toHaveURL(/#\/(dispatch|home|inbox|agents)/);

    // -------------------------------------------------------------------------
    // 1. Agent Worklines multi-section shared scroll container (65 attention + 75 active)
    // -------------------------------------------------------------------------
    await page.goto(`${stage.url}/#/agents/${stage.projectId}/work?view=list`);
    const workScrollSel = '[data-slot="v1-work-page"] .overflow-y-auto';
    await expect(page.locator('[data-slot="v1-work-attention"]')).toBeVisible();
    await expect(page.locator('[data-slot="v1-work-active"]')).toBeVisible();

    // Verify bounded DOM in BOTH sections (attention is visible; active starts >2600px below fold).
    await expect.poll(() => page.locator('[data-slot="v1-work-attention"] [data-slot="v1-work-row"]').count()).toBeGreaterThan(0);
    await expect.poll(() => page.locator('[data-slot="v1-work-attention"] [data-slot="v1-work-row"]').count()).toBeLessThan(40);
    await expect.poll(() => page.locator('[data-slot="v1-work-active"] [data-slot="v1-work-row"]').count()).toBeLessThan(20);

    // Dynamically expand 16 child tasks under A-00 AND 15 inline streams (>1,600px growth in preceding section!).
    // Before fixing dynamic scrollMargin, this left a 533px blank white hole below v1-work-active's header!
    await page.locator('[data-slot="v1-work-attention"] button[aria-label^="展开子任务"]').first().click();
    await expect(page.getByText('子任务 A-00-C01')).toBeVisible();
    for (let k = 0; k < 15; k++) {
      await page.locator('[data-slot="v1-work-attention"] [data-slot="v1-work-row"]').nth(k).getByRole('button', { name: '展开实时执行流' }).click();
    }
    await expect(page.locator('[data-slot="v1-inline-stream"]')).toHaveCount(15);
    await page.evaluate(() => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))));
    await snap(page, 'after-01-work-expanded-top-1440.png');

    // Scroll right to the v1-work-active section header anchor!
    const activeTargetY = await page.locator('[data-slot="v1-work-active"]').evaluate((sec) => {
      const scroller = sec.closest('.overflow-y-auto') as HTMLElement;
      return Math.max(0, Math.round(sec.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop) - 8);
    });
    await settleScroll(page, workScrollSel, activeTargetY);
    await snap(page, 'after-02-work-active-boundary-1440.png');
    const activeAnchor = await page.evaluate(() => {
      const sec = document.querySelector<HTMLElement>('[data-slot="v1-work-active"]')!;
      const header = sec.firstElementChild as HTMLElement;
      const firstActiveRow = sec.querySelector<HTMLElement>('[data-slot="v1-work-row"]');
      return {
        firstTitle: firstActiveRow?.textContent ?? '',
        gap: firstActiveRow ? Math.round(firstActiveRow.getBoundingClientRect().top - header.getBoundingClientRect().bottom) : 9999,
      };
    });
    expect(activeAnchor.firstTitle).toContain('活跃线程 B-00');
    expect(Math.abs(activeAnchor.gap)).toBeLessThanOrEqual(4);

    // Walk stepwise through the ENTIRE shared scroll container (top -> active middle -> bottom -> top)
    // verifying zero overlap, zero blank viewport gaps, and all 81 attention + 75 active IDs reachable in order!
    const seenAttention: string[] = [];
    const seenActive: string[] = [];
    const attnSet = new Set<string>();
    const activeSet = new Set<string>();
    const totalScroll = await page.locator(workScrollSel).evaluate((el) => el.scrollHeight - el.clientHeight);
    for (let pos = 0; pos <= totalScroll + 400; pos += 340) {
      const target = Math.min(pos, totalScroll);
      await settleScroll(page, workScrollSel, target);
      const probe = await probeViewportGeometry(page, workScrollSel, '[data-slot="v1-work-row"]');
      expect(probe.overlaps, `overlap at scrollTop=${target}`).toEqual([]);
      expect(probe.gapPx, `blank gap at scrollTop=${target} (mounted=${probe.mountedCount}, visible=${probe.visibleCount})`).toBeLessThanOrEqual(44);
      expect(probe.visibleCount, `empty viewport at scrollTop=${target}`).toBeGreaterThan(0);

      const sectionIds = await page.evaluate(() => ({
        attn: [...document.querySelectorAll<HTMLElement>('[data-slot="v1-work-attention"] [data-task-open]')].map((e) => e.dataset.taskOpen!),
        active: [...document.querySelectorAll<HTMLElement>('[data-slot="v1-work-active"] [data-task-open]')].map((e) => e.dataset.taskOpen!),
      }));
      for (const id of sectionIds.attn) if (!attnSet.has(id)) { attnSet.add(id); seenAttention.push(id); }
      for (const id of sectionIds.active) if (!activeSet.has(id)) { activeSet.add(id); seenActive.push(id); }
      if (target >= totalScroll) break;
    }
    expect(seenAttention.length).toBe(81); // 65 roots + 16 expanded children
    expect(seenActive.length).toBe(75);

    // Scroll back to top and verify row 0 (A-00) is intact.
    await settleScroll(page, workScrollSel, 0);
    await expect(page.locator('[data-slot="v1-work-attention"] [data-slot="v1-work-row"]').first()).toContainText('待确认项 A-00');

    // -------------------------------------------------------------------------
    // 2. Real SSE prepend while row 0 is expanded -> verify getItemKey keeps dynamic heights isolated!
    // -------------------------------------------------------------------------
    const expandedHeightBefore = await page.locator('[data-slot="v1-work-attention"] [data-index="0"]').evaluate((el) => el.getBoundingClientRect().height);
    expect(expandedHeightBefore).toBeGreaterThan(85);
    server.stdin.write('insert_attention\n');
    await nextJson<{ inserted: string }>();
    const pendingBtn = page.getByRole('button', { name: /新增 1 条任务/ });
    await expect(pendingBtn).toBeVisible({ timeout: 5000 });
    await pendingBtn.click();
    await expect(page.getByText('SSE实时置顶待确认项 NEW-00')).toBeVisible();
    await expect(page.locator('[data-slot="v1-work-attention"] [data-index="1"] [data-slot="v1-inline-stream"]')).toBeVisible();
    const heightsAfterSse = await page.evaluate(() => {
      const sec = document.querySelector<HTMLElement>('[data-slot="v1-work-attention"]')!;
      const idx0 = sec.querySelector<HTMLElement>('[data-index="0"]');
      const idx1 = sec.querySelector<HTMLElement>('[data-index="1"]');
      const r0 = idx0?.getBoundingClientRect();
      const r1 = idx1?.getBoundingClientRect();
      return {
        text0: idx0?.textContent ?? '',
        h0: r0 ? Math.round(r0.height) : 0,
        text1: idx1?.textContent ?? '',
        h1: r1 ? Math.round(r1.height) : 0,
        overlap: r0 && r1 ? Math.round((r1.top - r0.bottom) * 10) / 10 : -999,
      };
    });
    expect(heightsAfterSse.text0).toContain('NEW-00');
    expect(heightsAfterSse.h0).toBeLessThanOrEqual(64);
    expect(heightsAfterSse.text1).toContain('待确认项 A-00');
    expect(heightsAfterSse.h1).toBeGreaterThan(85);
    expect(heightsAfterSse.overlap).toBeGreaterThanOrEqual(-1.5);

    // -------------------------------------------------------------------------
    // 3. Filter collapses preceding section (`attention` disappears -> `active` moves to top) & restores cleanly
    // -------------------------------------------------------------------------
    await page.getByRole('button', { name: '筛选' }).click();
    const searchInput = page.getByRole('searchbox', { name: /搜索/ });
    await searchInput.fill('活跃线程 B-');
    await page.keyboard.press('Escape');
    await expect(page.locator('[data-slot="v1-work-attention"]')).toHaveCount(0);
    await expect(page.locator('[data-slot="v1-work-active"] [data-slot="v1-work-row"]').first()).toContainText('活跃线程 B-00');
    const filteredProbe = await probeViewportGeometry(page, workScrollSel, '[data-slot="v1-work-row"]');
    expect(filteredProbe.ok).toBe(true);

    // Clear filter so preceding attention section reappears above active.
    await page.getByRole('button', { name: '筛选' }).click();
    await page.getByRole('searchbox', { name: /搜索/ }).fill('');
    await page.keyboard.press('Escape');
    await expect(page.locator('[data-slot="v1-work-attention"]')).toBeVisible();

    // -------------------------------------------------------------------------
    // 4. Cold history pagination (`window=all` + Load More appends page 2 into virtualized history section)
    // -------------------------------------------------------------------------
    await page.locator('[data-slot="v1-work-scope-switch"]').getByRole('button', { name: '全部', exact: true }).click();
    await expect(page.locator('[data-slot="v1-work-history"]')).toBeVisible();
    await page.locator(workScrollSel).evaluate((el) => { el.scrollTop = el.scrollHeight; });
    const loadMoreBtn = page.getByRole('button', { name: /加载更多/ });
    await expect(loadMoreBtn).toBeVisible();
    await loadMoreBtn.click();
    await expect(loadMoreBtn).toHaveCount(0);
    await page.locator(workScrollSel).evaluate((el) => { el.scrollTop = el.scrollHeight; });
    await expect(page.getByText('冷历史 H-64')).toBeVisible();
    const histProbe = await probeViewportGeometry(page, workScrollSel, '[data-slot="v1-work-row"]');
    expect(histProbe.ok).toBe(true);

    // -------------------------------------------------------------------------
    // 5. Global Dispatch List (>140 rows): keyboard Tab crossing mount boundary + open detail + Esc focus return
    // -------------------------------------------------------------------------
    await page.goto(`${stage.url}/#/dispatch?view=list&agent=${stage.projectId}`);
    const dispatchScrollSel = '[data-slot="v1-dispatch-list"]';
    await expect(page.locator('[data-slot="v1-dispatch-row"]').first()).toBeVisible();
    const dispatchTopProbe = await probeViewportGeometry(page, dispatchScrollSel, '[data-slot="v1-dispatch-row"]');
    expect(dispatchTopProbe.ok).toBe(true);
    expect(dispatchTopProbe.mountedCount).toBeLessThan(45);

    const firstOpenBtn = page.locator('[data-slot="v1-dispatch-row"] [data-task-open]').first();
    await firstOpenBtn.focus();
    const visitedTasks = new Set<string>();
    for (let step = 0; step < 260; step++) {
      const id = await page.evaluate(() => document.activeElement?.getAttribute('data-task-open') ?? null);
      if (id) visitedTasks.add(id);
      if (visitedTasks.size >= 30 && id) break;
      await page.keyboard.press('Tab');
    }
    expect(visitedTasks.size).toBeGreaterThanOrEqual(30);
    const dispatchScrollAfterTab = await page.locator(dispatchScrollSel).evaluate((el) => el.scrollTop);
    expect(dispatchScrollAfterTab).toBeGreaterThan(200);
    const activeBeforeOpen = await page.evaluate(() => document.activeElement?.getAttribute('data-task-open'));
    expect(activeBeforeOpen).toBeTruthy();

    // Open detail via Enter from the scrolled row, move focus inside inspector, press Esc -> focus returns!
    await page.keyboard.press('Enter');
    const inspector = page.locator('[data-slot="v1-dispatch-inspector"]');
    await expect(inspector).toBeVisible();
    await inspector.locator('[data-slot="task-detail-close"]').focus();
    await page.keyboard.press('Escape');
    await expect(inspector).toHaveCount(0);
    const activeAfterEsc = await page.evaluate(() => document.activeElement?.getAttribute('data-task-open'));
    expect(activeAfterEsc).toBe(activeBeforeOpen);

    // -------------------------------------------------------------------------
    // 6. Swimlanes virtualization + real page.goBack() / page.goForward() + filter & focus restore
    // -------------------------------------------------------------------------
    await page.goto(`${stage.url}/#/dispatch?view=timeline&agent=${stage.projectId}&window=48h`);
    const laneScrollSel = '[data-slot="v1-timeline-panel"] .overflow-auto';
    await expect(page.locator('.execution-lane-row').first()).toBeVisible();
    const initialMountedLanes = await page.locator('.execution-lane-row').count();
    expect(initialMountedLanes).toBeGreaterThan(0);
    expect(initialMountedLanes).toBeLessThan(45);

    const laneMaxScroll = await page.locator(laneScrollSel).evaluate((el) => el.scrollHeight - el.clientHeight);
    expect(laneMaxScroll).toBeGreaterThan(1000);
    for (const frac of [0.5, 1, 0]) {
      await page.locator(laneScrollSel).evaluate((el, y) => { el.scrollTop = y; }, Math.round(laneMaxScroll * frac));
      if (frac === 1) await expect(page.locator('.execution-lane-row').last()).toBeInViewport({ ratio: 0.95 });
      if (frac === 0) await expect(page.locator('.execution-lane-row').first()).toBeInViewport({ ratio: 0.95 });
      await expect.poll(async () => (await probeViewportGeometry(page, laneScrollSel, '.execution-lane-row')).ok).toBe(true);
      const lp = await probeViewportGeometry(page, laneScrollSel, '.execution-lane-row');
      expect(lp.overlaps).toEqual([]);
      expect(lp.gapPx).toBeLessThanOrEqual(44);
      expect(lp.visibleCount).toBeGreaterThan(0);
    }

    // The time ruler must not cover the first row after keyboard or anchor navigation.
    const laneLabel = page.locator('.execution-lane-row .lane-label').first();
    await laneLabel.evaluate(el => el.scrollIntoView({ block: 'start' }));
    await expect.poll(() => laneLabel.evaluate(el => {
      const ruler = document.querySelector('.execution-ruler')!.getBoundingClientRect();
      const row = el.getBoundingClientRect();
      return row.top >= ruler.bottom - 1 && el.contains(document.elementFromPoint(row.left + row.width / 2, row.top + 3));
    })).toBe(true);

    // Real browser Back / Forward from Swimlanes run bar click:
    const liveRunBar = page.locator('.execution-round-btn').first();
    const laneTaskId = await liveRunBar.evaluate((el) => el.closest('[data-lane-id]')?.getAttribute('data-lane-id') ?? '');
    await liveRunBar.click();
    await expect(page).toHaveURL(/task=[^&]+/);
    await expect(page).toHaveURL(/run=[^&]+/);
    await expect(inspector).toBeVisible();
    await inspector.locator('[data-slot="task-detail-close"]').focus();

    await page.goBack();
    await expect(page).not.toHaveURL(/task=/);
    await expect(page).toHaveURL(/window=48h/);
    await expect(inspector).toHaveCount(0);
    const focusAfterBack = await page.evaluate(() => document.activeElement?.getAttribute('data-task-open'));
    expect(focusAfterBack).toBe(laneTaskId);

    await page.goForward();
    await expect(page).toHaveURL(/task=[^&]+/);
    await expect(page).toHaveURL(/run=[^&]+/);
    await expect(page).toHaveURL(/window=48h/);
    await expect(inspector).toBeVisible();

    // -------------------------------------------------------------------------
    // 7. 390px mobile viewport: zero horizontal overflow & virtual scroll health
    // -------------------------------------------------------------------------
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${stage.url}/#/dispatch?view=timeline&agent=${stage.projectId}`);
    const zoom = page.locator('[data-slot="v1-timeline-panel"] header button');
    await expect(zoom.first()).toBeVisible();
    expect(await zoom.evaluateAll(buttons => buttons.every(b => b.clientHeight >= 40 && b.clientWidth >= 40))).toBe(true);

    await page.goto(`${stage.url}/#/dispatch?view=list&agent=${stage.projectId}`);
    const row = page.locator('[data-slot="v1-dispatch-row"]').first();
    await expect(row).toBeVisible();
    expect(await row.locator('[data-task-open] span[title]').first().evaluate(title => title.clientWidth)).toBeGreaterThan(200);
    expect(await row.locator('button').evaluateAll(buttons => buttons.every(b => {
      const r = b.getBoundingClientRect();
      return r.width >= 40 && r.height >= 40;
    }))).toBe(true);
    await row.locator('[data-task-open]').click();
    await expect(inspector).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(inspector).toHaveCount(0);
    await expect(row.locator('[data-task-open]')).toBeFocused();

    await page.goto(`${stage.url}/#/agents/${stage.projectId}/work?view=list`);
    await expect(page.locator('[data-slot="v1-work-attention"] [data-slot="v1-work-row"]').first()).toBeVisible();
    await snap(page, 'vflow-work-mobile-390.png');
    const mobileOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(mobileOverflow).toBeLessThanOrEqual(1);
    const mobileProbe = await probeViewportGeometry(page, workScrollSel, '[data-slot="v1-work-row"]');
    expect(mobileProbe.ok).toBe(true);

    expect(pageErrors).toEqual([]);
  } finally {
    await page.close();
    const exited = server.exitCode === null ? once(server, 'exit') : undefined;
    server.stdin.end();
    await exited;
  }
});

test('real-browser loopback revocation clears open quick-action dialogs across Worklines, Detail, and Dispatch without resurfacing or stale POST', async ({ browser }) => {
  const distDir = join(repoRoot, 'console/dist');
  const mime: Record<string, string> = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.json': 'application/json; charset=utf-8',
    '.woff2': 'font/woff2',
    '.png': 'image/png',
  };
  const nowIso = new Date().toISOString();
  const projects = [
    { id: 'p1', name: '机密项目一', category: '工程', archived_at: null, paused_at: null, waiting: 1, running: 1, leads: [], sources: [] },
    { id: 'p2', name: '普通项目二', category: '工程', archived_at: null, paused_at: null, waiting: 0, running: 1, leads: [], sources: [] },
  ];
  const doneTask = {
    id: 't-done-e2e',
    project_id: 'p1',
    parent_id: null,
    lead_id: null,
    lead_name: null,
    title: '端到端已完成机密归档任务',
    state: 'done',
    tier: 'standard',
    revision: 1,
    created_at: nowIso,
    updated_at: nowIso,
    finished_at: nowIso,
    closed_at: nowIso,
    thread_archived_at: null,
    summary: { dot: 'done', text: '已完成', counts: {}, leaf: true, ended_at: nowIso },
    assignment: { tier: 'standard', login_id: 'l1', login_name: '主力 Codex', executor: 'codex', machine_name: 'mbp-01', placed_by: 'order', is_live: false },
    run_spans: [],
  };
  const heldTask = {
    id: 't-held-e2e',
    project_id: 'p1',
    parent_id: null,
    lead_id: null,
    lead_name: null,
    title: '端到端详情待续跑机密任务',
    state: 'held',
    hold_kind: 'needs_owner_approval',
    attention_owner: 'owner',
    tier: 'standard',
    revision: 1,
    created_at: nowIso,
    updated_at: nowIso,
    finished_at: null,
    closed_at: null,
    summary: { dot: 'held', text: '待确认', counts: {}, leaf: true },
    assignment: { tier: 'standard', login_id: 'l1', login_name: '主力 Codex', executor: 'codex', machine_name: 'mbp-01', placed_by: 'order', is_live: false },
    run_spans: [],
  };
  const p2RunTask = {
    id: 't-p2-e2e',
    project_id: 'p2',
    parent_id: null,
    lead_id: null,
    lead_name: null,
    title: '二号项目活跃任务',
    state: 'running',
    tier: 'standard',
    revision: 1,
    created_at: nowIso,
    updated_at: nowIso,
    finished_at: null,
    closed_at: null,
    summary: { dot: 'running', text: '运行中', counts: {}, leaf: true },
    assignment: { tier: 'standard', login_id: 'l1', login_name: '主力 Codex', executor: 'codex', machine_name: 'mbp-01', placed_by: 'order', is_live: true },
    run_spans: [],
  };

  let tasksStatus: 200 | 403 | 401 = 200;
  let endedStatus: 200 | 403 = 200;
  let detailStatus: 200 | 403 = 200;
  let archiveFailOnce = true;
  let holdResumePost = false;
  let releaseResumePost: ((status: number, body: Record<string, unknown>) => void) | null = null;
  let nextResumeConflict = false;
  let deliveries: typeof heldTask[] | undefined;
  const postLog: { path: string; body: Record<string, unknown> }[] = [];
  const sseClients = new Set<ServerResponse>();
  const emitSse = (payload: Record<string, unknown>) => {
    const frame = `event: changed\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const res of sseClients) res.write(frame);
  };

  const srv = createServer((req, res) => {
    const u = new URL(req.url ?? '/', 'http://127.0.0.1');
    const path = u.pathname;
    const sendJson = (status: number, body: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(body));
    };
    if (path === '/api/stream') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
      res.write(': ok\n\n');
      sseClients.add(res);
      req.on('close', () => sseClients.delete(res));
      return;
    }
    if (req.method === 'POST') {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        let parsed: Record<string, unknown> = {};
        try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, unknown>; } catch { /* empty */ }
        postLog.push({ path, body: parsed });
        if (path === '/api/tasks/t-done-e2e/thread') {
          if (archiveFailOnce) { archiveFailOnce = false; return sendJson(500, { error: '端到端临时归档失败' }); }
          return sendJson(200, { ok: true });
        }
        if (path === '/api/tasks/t-held-e2e/resume') {
          if (holdResumePost) {
            holdResumePost = false;
            releaseResumePost = (st, body) => sendJson(st, body);
            return;
          }
          if (nextResumeConflict) {
            nextResumeConflict = false;
            return sendJson(409, { error: '排队输入模型冲突', code: 'MODEL_BATCH_CONFLICT' });
          }
          return sendJson(200, { ok: true });
        }
        return sendJson(200, { ok: true });
      });
      return;
    }
    if (path === '/login') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html><body><div id="mock-login">登录页</div></body></html>');
      return;
    }
    if (path === '/api/state') {
      return sendJson(200, { dispatch: { degraded: false, recovering: false, paused: false }, router: { alive: true, error: null, restarting: false, turn: null }, channels: { wecom: null }, launching_runs: [], restore: null });
    }
    if (path === '/api/projects') return sendJson(200, { projects });
    if (path === '/api/projects/p1/leads' || path === '/api/projects/p2/leads') return sendJson(200, { leads: [] });
    if (path === '/api/overview') return sendJson(200, { counts: { waiting: 1, moving: 1, ready: 0 }, approvals: [], moving: [p2RunTask], recent: [doneTask], state: { dispatch: { degraded: false, recovering: false, paused: false }, router: { alive: true, error: null, restarting: false, turn: null }, channels: { wecom: null }, launching_runs: [], restore: null } });
    if (path === '/api/summary') return sendJson(200, { since: nowIso, delivered: 0, running: 1, waiting: 1 });
    if (path === '/api/approvals') return sendJson(200, { approvals: [] });
    if (path === '/api/action-cards') return sendJson(200, { cards: [] });
    if (path === '/api/config-proposals') return sendJson(200, { proposals: [], agent_auto_apply: false });
    if (path === '/api/messages') return sendJson(200, { messages: [] });
    if (path === '/api/messages/unassigned') return sendJson(200, { messages: [] });
    if (path === '/api/inbox/history') return sendJson(200, { outbox: [], incidents: [] });
    if (path === '/api/node/joins') return sendJson(200, { joins: [] });
    if (path === '/api/machines') return sendJson(200, { machines: [], pools: [] });
    if (path === '/api/accounts') return sendJson(200, { logins: [], logical_accounts: [], machines: [], pools: [], executors: [] });
    if (path === '/api/quota') return sendJson(200, { logins: [], refreshed_at: nowIso });
    if (path === '/api/executors/updates') return sendJson(200, { machines: [], updated_at: nowIso });
    if (path === '/api/doctor') return sendJson(200, { checks: [] });
    if (path === '/api/skill-sources') return sendJson(200, { sources: [] });
    if (path === '/api/settings') return sendJson(200, { items: [], groups: [] });
    if (path === '/api/locales') return sendJson(200, { dir: null, active: 'zh-CN', locales: [] });
    if (path === '/api/tasks') {
      if (tasksStatus === 403) return sendJson(403, { error: '任务列表访问已撤销' });
      if (tasksStatus === 401) return sendJson(401, { error: '登录已失效' });
      return sendJson(200, { tasks: deliveries ?? [heldTask, p2RunTask], children: [] });
    }
    if (path === '/api/tasks/ended') {
      if (endedStatus === 403) return sendJson(403, { error: '历史访问已撤销' });
      const proj = u.searchParams.get('project');
      return sendJson(200, { works: !proj || proj === 'p1' ? [doneTask] : [], children: [], next: null, total: !proj || proj === 'p1' ? 1 : 0 });
    }
    if (path === '/api/tasks/t-held-e2e') {
      if (detailStatus === 403) return sendJson(403, { error: '任务详情访问已撤销' });
      return sendJson(200, {
        task: heldTask,
        work: heldTask,
        review: { of: null, verdict: null, reviews: [], needs_review: false, blocked: null, gate: null, escalations: [] },
        landable: null,
        dispatch_info: null,
        automation: { router_busy: false, resting_until: null, paused: false, degraded: false, degraded_reason: null, active_review: null },
        children: [],
        runs: [],
        inputs: [],
        worker_model: { executor: 'codex', model: 'gpt-5', effort: 'medium' },
        worker_model_version: 9,
        queued_round: null,
        releases: { packages: [], intent: null, last: null },
        deliverables: [],
        approvals: [],
        project_files: [],
        changes: [],
        events: [],
        summary: heldTask.summary,
      });
    }
    if (path === '/api/tasks/t-held-e2e/chat-model') {
      if (detailStatus === 403) return sendJson(403, { error: '模型访问已撤销' });
      return sendJson(200, { selection: { executor: 'codex', model: 'gpt-5', effort: 'medium' }, version: 9, groups: [], requested: {} });
    }
    if (path.startsWith('/api/')) return sendJson(200, {});

    const clean = path === '/' ? '/index.html' : path;
    const candidate = resolve(distDir, `.${clean}`);
    const filePath = candidate.startsWith(distDir) && existsSync(candidate) ? candidate : join(distDir, 'index.html');
    res.writeHead(200, { 'Content-Type': mime[extname(filePath)] ?? 'application/octet-stream' });
    res.end(readFileSync(filePath));
  });

  srv.listen(0, '127.0.0.1');
  await once(srv, 'listening');
  const addr = srv.address();
  const baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(String(err)));

  try {
    // 1. Agent Worklines: archive confirm + transient error -> 403 via SSE clears dialog/title/error; re-auth does NOT resurface.
    await page.goto(`${baseUrl}/#/agents/p1/work?view=list&window=all`);
    await expect(page.getByText('端到端已完成机密归档任务')).toBeVisible();
    await page.locator('[data-slot="v1-work-row"]', { hasText: '端到端已完成机密归档任务' }).getByRole('button', { name: '更多' }).click();
    await page.getByRole('menuitem', { name: '归档线程' }).click();
    const dlg = page.locator('dialog[open]');
    await expect(dlg).toBeVisible();
    await expect(dlg).toContainText('端到端已完成机密归档任务');
    await dlg.getByRole('button', { name: '归档线程' }).click();
    await expect(dlg).toContainText('端到端临时归档失败');
    expect(postLog).toHaveLength(1);

    tasksStatus = 403;
    emitSse({ domains: ['tasks'], project_id: 'p1' });
    await expect(dlg).toHaveCount(0);
    await expect(page.getByText('端到端已完成机密归档任务')).toHaveCount(0);
    await expect(page.getByText('端到端临时归档失败')).toHaveCount(0);
    expect(postLog).toHaveLength(1);

    tasksStatus = 200;
    emitSse({ domains: ['tasks'], project_id: 'p1' });
    await expect(page.getByText('端到端已完成机密归档任务')).toBeVisible();
    await expect(dlg).toHaveCount(0);

    // Long histories must never squeeze the current status underneath the round strip.
    await page.route('**/api/tasks/t-held-e2e', async route => {
      const response = await route.fetch();
      const runs = Array.from({ length: 100 }, (_, i) => ({
        id: 'history-' + i, state: 'ended', executor: 'codex', task_id: heldTask.id,
        created_at: nowIso, started_at: nowIso, ended_at: nowIso, exit_kind: 'completed',
      }));
      await route.fulfill({ response, json: { ...await response.json(), runs } });
    }, { times: 1 });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${baseUrl}/#/dispatch?view=list&task=t-held-e2e`);
    const rounds = page.locator('[data-slot="v1-cockpit-rounds"]');
    await expect(rounds.locator('[data-round-index]')).toHaveCount(100);
    const enlarged = await page.addStyleTag({ content: '[data-slot=v1-thread-cockpit] * { font-size: 20px !important }' });
    for (const font of [20, 0]) {
      if (!font) await enlarged.evaluate(el => el.parentNode?.removeChild(el));
      expect(await rounds.evaluate(el => {
        const nav = el.getBoundingClientRect();
        const identity = document.querySelector('[data-slot="v1-run-identity"]')!;
        return [...identity.children].every(child => child.getBoundingClientRect().bottom <= nav.top + 1)
          && el.scrollWidth > el.clientWidth;
      })).toBe(true);
    }
    await page.reload();

    // 2. TaskDetailPane: open resume confirm -> 403 -> 200 re-auth stays closed; in-flight POST revoked + late 409 ignored; fresh WP1 409 CAS works.
    await page.goto(`${baseUrl}/#/dispatch?view=list&task=t-held-e2e`);
    const inspector = page.locator('[data-slot="v1-dispatch-inspector"]');
    await expect(inspector).toBeVisible();
    await inspector.getByRole('button', { name: '恢复执行' }).click();
    await expect(dlg).toBeVisible();

    detailStatus = 403;
    emitSse({ domains: ['tasks'], project_id: 'p1' });
    await expect(dlg).toHaveCount(0);

    detailStatus = 200;
    emitSse({ domains: ['tasks'], project_id: 'p1' });
    await expect(inspector.getByRole('button', { name: '恢复执行' })).toBeVisible();
    await expect(dlg).toHaveCount(0);

    // In-flight POST while 403 hits -> no false cancellation error, late 409 ignored, fresh CAS still works.
    holdResumePost = true;
    await inspector.getByRole('button', { name: '恢复执行' }).click();
    await expect(dlg).toBeVisible();
    await dlg.getByRole('button', { name: '确认续跑' }).click();
    await expect.poll(() => Boolean(releaseResumePost)).toBe(true);

    detailStatus = 403;
    emitSse({ domains: ['tasks'], project_id: 'p1' });
    await expect(dlg).toHaveCount(0);
    const alertText = (await page.getByRole('alert').allTextContents()).join(' ');
    expect(alertText).not.toMatch(/取消|Abort/i);

    const late = page.waitForResponse(r => r.url().endsWith('/t-held-e2e/resume') && r.status() === 409);
    releaseResumePost!(409, { error: '迟到冲突', code: 'MODEL_BATCH_CONFLICT' });
    releaseResumePost = null;
    expect(await (await late).finished()).toBeNull();

    detailStatus = 200;
    emitSse({ domains: ['tasks'], project_id: 'p1' });
    await expect(inspector.getByRole('button', { name: '恢复执行' })).toBeVisible();
    await expect(dlg).toHaveCount(0);

    nextResumeConflict = true;
    await inspector.getByRole('button', { name: '恢复执行' }).click();
    await dlg.getByRole('button', { name: '确认续跑' }).click();
    await expect(dlg.getByRole('button', { name: '改为当前选择并继续' })).toBeVisible();
    await dlg.getByRole('button', { name: '改为当前选择并继续' }).click();
    await expect(dlg).toHaveCount(0);
    expect(postLog.at(-1)?.body).toMatchObject({ expected_model_version: 9, override_queued_inputs: true });

    // 3. Global Dispatch List: ended-history 403 + agent scope switch clears open confirmation dialog.
    await page.goto(`${baseUrl}/#/dispatch?view=list&window=all&agent=p1`);
    await expect(page.getByText('端到端详情待续跑机密任务')).toBeVisible();
    await page.locator('[data-slot="v1-dispatch-row"]', { hasText: '端到端详情待续跑机密任务' }).getByRole('button', { name: '续跑', exact: true }).click();
    await expect(dlg).toBeVisible();
    endedStatus = 403;
    emitSse({ domains: ['tasks'] });
    await expect(dlg).toHaveCount(0);
    await expect(page.getByRole('tab', { name: '列表' })).toBeFocused();

    endedStatus = 200;
    emitSse({ domains: ['tasks'] });
    await expect(page.getByText('历史访问已撤销')).toHaveCount(0);
    await page.locator('[data-slot="v1-dispatch-row"]', { hasText: '端到端详情待续跑机密任务' }).getByRole('button', { name: '续跑', exact: true }).click();
    await expect(dlg).toBeVisible();
    await page.goto(`${baseUrl}/#/dispatch?view=list&window=all&agent=p2`);
    await expect(page.getByText('二号项目活跃任务')).toBeVisible();
    await expect(dlg).toHaveCount(0);

    // A virtual slot can contain another delivery by the time the confirmation closes.
    deliveries = Array.from({ length: 1200 }, (_, i) => ({
      ...heldTask, id: `delivery-${i}`, title: `核对派发清单 ${i}`, state: 'ready',
      summary: { ...heldTask.summary, dot: 'ready', text: '待验收' },
      created_at: new Date(Date.now() - i * 1000).toISOString(),
    }));
    await page.goto(`${baseUrl}/#/dispatch?view=list&agent=p1`);
    await page.reload();
    const list = page.locator('[data-slot="v1-dispatch-list"]');
    const rows = list.locator('[data-slot="v1-dispatch-row"]');
    const title = rows.first().locator('[data-task-open]');
    await title.focus();
    const id = await title.getAttribute('data-task-open');
    const accept = rows.filter({ has: page.locator(`[data-task-open="${id}"]`) }).getByRole('button', { name: '验收', exact: true });
    const cancel = dlg.getByRole('button', { name: '取消' });
    const writes = () => postLog.filter(call => call.path.endsWith('/accept'));
    await page.keyboard.press('Tab');
    await expect(accept).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(cancel).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(dlg.getByRole('button', { name: '确认验收' })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(accept).toBeFocused();
    await page.keyboard.press('Enter');
    await cancel.click();
    await expect(accept).toBeFocused();
    expect(await rows.count()).toBeLessThan(50);
    await page.keyboard.press('Enter');
    await expect(cancel).toBeFocused();
    await list.evaluate(el => { el.scrollTop = el.scrollHeight / 2; });
    await expect(accept).toHaveCount(0);
    const offset = await list.evaluate(el => el.scrollTop);
    await page.keyboard.press('Escape');
    await expect(list).toBeFocused();
    expect(await list.evaluate(el => el.scrollTop)).toBe(offset);
    await page.keyboard.press('Tab');
    await expect(list.locator('[data-slot="v1-dispatch-row"] button:focus')).toBeInViewport({ ratio: 1 });
    expect(await list.evaluate(el => el.scrollTop)).toBe(offset);
    expect(await rows.count()).toBeLessThan(50);
    expect(writes()).toEqual([]);

    await list.evaluate(el => { el.scrollTop = 0; });
    await accept.focus();
    await list.evaluate(el => { el.scrollTop = el.scrollHeight; });
    await expect(accept).toHaveCount(0);
    await expect(list).toBeFocused();
    await list.evaluate(el => { el.scrollTop = 0; });
    await accept.click();
    await expect(cancel).toBeFocused();
    await page.keyboard.press('Tab');
    await page.keyboard.press('Enter');
    await page.keyboard.press('Enter');
    await expect(dlg).toHaveCount(0);
    expect(writes()).toEqual([{ path: `/api/tasks/${id}/accept`, body: {} }]);
    await page.route(`**/api/tasks/${id}/accept`, async route => {
      await route.fulfill({ status: 409, json: { error: '任务状态已更新，请重新核对。' } });
    });
    await accept.click();
    await dlg.getByRole('button', { name: '确认验收' }).click();
    await expect(dlg.getByRole('alert')).toContainText('任务状态已更新');
    await expect(cancel).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(accept).toBeFocused();
    deliveries = undefined;

    // 4. 401 session revocation redirects cleanly without leaving stale dialog behind.
    await page.goto(`${baseUrl}/#/agents/p1/work?view=list&window=all`);
    await page.reload();
    await expect(page.getByText('端到端已完成机密归档任务')).toBeVisible();
    await page.locator('[data-slot="v1-work-row"]', { hasText: '端到端已完成机密归档任务' }).getByRole('button', { name: '更多' }).click();
    await page.getByRole('menuitem', { name: '归档线程' }).click();
    await expect(dlg).toBeVisible();
    tasksStatus = 401;
    emitSse({ domains: ['tasks'], project_id: 'p1' });
    await expect(page).toHaveURL(/\/login$/);
    await expect(dlg).toHaveCount(0);

    expect(pageErrors).toEqual([]);
  } finally {
    await page.close();
    for (const res of sseClients) res.end();
    await new Promise<void>((r) => srv.close(() => r()));
  }
});
