// Real-Edge verification for VirtualFlowRows across Agent Worklines (shared multi-section scroll),
// Global Dispatch List, and Swimlanes: off-screen spacer discipline, getItemKey height isolation under
// SSE prepend/reorder, dynamic scrollMargin tracking across preceding-section expansion/collapse,
// history pagination, keyboard crossing mount boundaries, Esc focus return, real back/forward, and 390px mobile.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { expect, test, type Page } from '@playwright/test';

const preferEdge = !process.env.CI && (process.platform === 'darwin' || process.platform === 'win32');
test.use({ channel: preferEdge ? 'msedge' : undefined });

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
    if (i < 4) {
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

test('real-Edge VirtualFlowRows audit: multi-section shared scroll, dynamic heights, SSE prepend, pagination, keyboard, back/forward, and 390px', async ({ browser }) => {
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
    await page.waitForTimeout(100);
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
    await page.waitForTimeout(100);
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
    // 6. Swimlanes (>140 rows) virtualization + real page.goBack() / page.goForward() + filter & focus restore
    // -------------------------------------------------------------------------
    await page.goto(`${stage.url}/#/dispatch?view=timeline&agent=${stage.projectId}&window=48h`);
    const laneScrollSel = '[data-slot="v1-timeline-panel"] .overflow-auto';
    await expect(page.locator('.execution-lane-row').first()).toBeVisible();
    const initialMountedLanes = await page.locator('.execution-lane-row').count();
    expect(initialMountedLanes).toBeGreaterThan(0);
    expect(initialMountedLanes).toBeLessThan(45);

    const laneMaxScroll = await page.locator(laneScrollSel).evaluate((el) => el.scrollHeight - el.clientHeight);
    for (const frac of [0.5, 1, 0]) {
      await page.locator(laneScrollSel).evaluate((el, y) => { el.scrollTop = y; }, Math.round(laneMaxScroll * frac));
      await page.waitForTimeout(60);
      const lp = await probeViewportGeometry(page, laneScrollSel, '.execution-lane-row');
      expect(lp.overlaps).toEqual([]);
      expect(lp.gapPx).toBeLessThanOrEqual(44);
      expect(lp.visibleCount).toBeGreaterThan(0);
    }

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
