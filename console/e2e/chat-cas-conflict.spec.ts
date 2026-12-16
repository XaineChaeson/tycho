// Real two-tab browser E2E for Gap 1 & Gap 2:
// 1. Tab A composes draft + real uploaded attachment under user-seen snapshot v0 while Tab B
//    switches model (v0 -> v1); Tab A sends -> real HTTP 409 MODEL_SELECTION_STALE, 0 messages
//    committed, draft + attachment preserved, zero auto-resend; explicit "刷新核对" reveals
//    Tab B's model without auto-sending; manual resend commits once (201, X-Tycho-Model-Cas: verified).
// 2. Concurrent first-selection PUT /chat-model on a brand-new Domain Lead (zero pre-existing
//    router_segment) atomically establishes v1 for exactly one writer and rejects the other with 409.
import './worker-model-turn-cases';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page, type Request } from '@playwright/test';

const REPO = fileURLToPath(new URL('../..', import.meta.url));
const BARE_ULID_RE = /\b01[0-9A-HJKMNP-TV-Z]{24}\b/;

interface Stage {
  login: string;
  url: string;
  wave2: { chatId: string; traceLead: string };
}

interface ProbeSummary {
  label: string;
  viewport: string;
  theme: 'light' | 'dark';
  scrollWidth: number;
  innerWidth: number;
  overflowX: boolean;
  refusalVisible: boolean;
  refreshBtnHeight: number | null;
  refreshBtnHitOk: boolean | null;
  sendBtnHitOk: boolean;
  bareUlidFound: boolean;
  opacityOk: boolean;
}

async function runVisualProbe(page: Page, label: string, viewport: { width: number; height: number }, theme: 'light' | 'dark', expectRefusal: boolean): Promise<ProbeSummary> {
  await page.setViewportSize(viewport);
  await page.emulateMedia({ colorScheme: theme });
  await page.evaluate((mode) => {
    document.documentElement.setAttribute('data-theme', mode);
    localStorage.setItem('tycho.theme', mode);
  }, theme);
  await page.waitForTimeout(120);

  const metrics = await page.evaluate((checkRefusal) => {
    const sw = document.documentElement.scrollWidth;
    const iw = window.innerWidth;
    const composer = document.querySelector<HTMLElement>('[data-slot="v1-chat-composer"]');
    const refusal = document.querySelector<HTMLElement>('[data-slot="v1-chat-send-refusal"]');
    const refreshBtn = refusal?.querySelector<HTMLButtonElement>('button') ?? null;
    const sendBtn = composer?.querySelector<HTMLButtonElement>('button[type="submit"]') ?? null;
    const hitInside = (el: HTMLElement | null): boolean => {
      if (!el) return false;
      el.scrollIntoView({ block: 'nearest' });
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return false;
      const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return Boolean(top && (top === el || el.contains(top)));
    };
    const refreshRect = refreshBtn ? refreshBtn.getBoundingClientRect() : null;
    const refusalOpacity = refusal ? Number(getComputedStyle(refusal).opacity) : 1;
    const refreshOpacity = refreshBtn ? Number(getComputedStyle(refreshBtn).opacity) : 1;
    const chatRoot = document.querySelector<HTMLElement>('[data-slot="v1-chat-page"]');
    const visibleText = chatRoot?.innerText ?? '';
    return {
      scrollWidth: sw,
      innerWidth: iw,
      overflowX: sw > iw + 1,
      refusalVisible: Boolean(refusal && refusal.getBoundingClientRect().height > 0),
      refreshBtnHeight: refreshRect ? Math.round(refreshRect.height) : null,
      refreshBtnHitOk: checkRefusal ? hitInside(refreshBtn) : null,
      sendBtnHitOk: hitInside(sendBtn),
      visibleText,
      opacityOk: refusalOpacity >= 0.99 && refreshOpacity >= 0.99,
    };
  }, expectRefusal);

  const bareUlidFound = BARE_ULID_RE.test(metrics.visibleText);
  return {
    label,
    viewport: `${viewport.width}x${viewport.height}`,
    theme,
    scrollWidth: metrics.scrollWidth,
    innerWidth: metrics.innerWidth,
    overflowX: metrics.overflowX,
    refusalVisible: metrics.refusalVisible,
    refreshBtnHeight: metrics.refreshBtnHeight,
    refreshBtnHitOk: metrics.refreshBtnHitOk,
    sendBtnHitOk: metrics.sendBtnHitOk,
    bareUlidFound,
    opacityOk: metrics.opacityOk,
  };
}

test('two-tab model conflict preserves draft & attachment without auto-resend, recovers via Refresh & Review, and serializes brand-new first selection', async ({ browser }) => {
  const artifactsDir = process.env.TYCHO_E2E_ARTIFACTS ?? '';
  const shotsDir = artifactsDir ? join(artifactsDir, 'screenshots') : '';
  const evidenceDir = artifactsDir ? join(artifactsDir, 'evidence') : '';
  if (shotsDir) mkdirSync(shotsDir, { recursive: true });
  if (evidenceDir) mkdirSync(evidenceDir, { recursive: true });

  const host = spawn(process.execPath, ['tests/console-stage.ts'], {
    cwd: REPO,
    env: { ...process.env, TYCHO_WAVE2_STAGE: '1', TYCHO_CHOICE_STAGE: '1', TYCHO_TRACE_STAGE: '1' },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const exit = once(host, 'exit');

  try {
    let stage: Stage | undefined;
    for await (const line of createInterface({ input: host.stdout })) {
      if (line.startsWith('{')) {
        stage = JSON.parse(line) as Stage;
        break;
      }
    }
    if (!stage) throw new Error('Missing chat stage');

    const context = await browser.newContext({ baseURL: stage.url, reducedMotion: 'reduce' });
    const consoleErrors: string[] = [];
    const externalRequests: string[] = [];

    // Strict browser-level loopback-only isolation guard.
    await context.route('**/*', (route) => {
      const url = new URL(route.request().url());
      if (['127.0.0.1', 'localhost', '::1', '[::1]'].includes(url.hostname) || url.protocol === 'data:' || url.protocol === 'blob:') {
        return route.continue();
      }
      externalRequests.push(`${route.request().method()} ${url.origin}${url.pathname}`);
      return route.abort('blockedbyclient');
    });

    const pageA = await context.newPage();
    const pageB = await context.newPage();
    for (const p of [pageA, pageB]) {
      p.on('console', (msg) => {
        if (msg.type() === 'error') consoleErrors.push(msg.text());
      });
      p.on('pageerror', (err) => consoleErrors.push(String(err)));
    }

    await pageA.setViewportSize({ width: 1440, height: 900 });
    await pageB.setViewportSize({ width: 1440, height: 900 });

    // Sign in once (session cookie shared by both tabs in context).
    await pageA.goto(stage.login);
    await pageA.getByRole('button', { name: '进入', exact: true }).click();
    await pageA.waitForSelector('[data-ui="v1"]');

    const chatPath = '/#/agents/' + encodeURIComponent(stage.wave2.chatId) + '/chat';
    await pageA.goto(chatPath);
    await pageB.goto(chatPath);

    const inputA = pageA.locator('[data-slot=v1-chat-composer] textarea');
    const pickerA = pageA.getByRole('button', { name: /选择执行器和模型/ });
    const pickerB = pageB.getByRole('button', { name: /选择执行器和模型/ });
    const logA = pageA.getByRole('log');

    await expect(pickerA).toContainText('跟随默认');
    await expect(pickerB).toContainText('跟随默认');

    // Tab A attaches a real file and types a draft under snapshot v0.
    const draftText = '请基于最新架构方案审阅安全隔离边界，保留这份草稿和附件。';
    await pageA.locator('[data-slot=v1-chat-composer] input[type="file"]').setInputFiles({
      name: 'spec-review.md',
      mimeType: 'text/markdown',
      buffer: Buffer.from('# Spec Review\nVerify isolation boundaries.\n', 'utf8'),
    });
    await expect(pageA.locator('[data-slot=v1-chat-composer]')).toContainText('spec-review.md');
    await inputA.fill(draftText);
    await expect(inputA).toHaveValue(draftText);

    // Delay ONLY background GET /conversation?meta_only=1 refreshes on Tab A while Tab B switches
    // model, simulating real SSE/network lag so Tab A genuinely clicks Send against its stale
    // user-seen v0 snapshot. POST /api/messages and PUT /chat-model go 100% directly to the server.
    let releaseMetaGate: () => void = () => {};
    let metaGate: Promise<void> | null = new Promise<void>((resolve) => {
      releaseMetaGate = resolve;
    });
    const metaPath = `/api/projects/${encodeURIComponent(stage.wave2.chatId)}/conversation?meta_only=1`;
    const metaUrl = new URL(metaPath, stage.url).href;
    const metaReads = new Map<Request, string>();
    pageA.on('request', (req) => {
      if (!metaGate || req.method() !== 'GET' || req.url() !== metaUrl) return;
      const source = req.headers()['x-test-cas-refresh'] === 'review' ? 'review' : 'background';
      metaReads.set(req, `${source}-${metaReads.size + 1}`);
      console.log('CAS', metaReads.get(req), 'start');
    });
    pageA.on('requestfinished', (req) => {
      if (metaReads.has(req)) console.log('CAS', metaReads.get(req), 'finished');
    });
    pageA.on('requestfailed', (req) => {
      if (metaReads.has(req)) console.log('CAS', metaReads.get(req), req.failure()?.errorText === 'net::ERR_ABORTED' ? 'aborted' : 'failed');
    });
    await pageA.route('**/conversation?meta_only=1*', async (route) => {
      if (metaGate) await metaGate;
      await route.continue();
    });

    // Capture real POST /api/messages packets from Tab A.
    const messagePackets: Array<{
      attempt: number;
      requestHeaders: Record<string, string>;
      requestBody: Record<string, unknown>;
      status: number;
      responseModelCas: string | null;
      responseBody: Record<string, unknown>;
    }> = [];
    pageA.on('response', async (res) => {
      const u = new URL(res.url());
      if (u.pathname === '/api/messages' && res.request().method() === 'POST') {
        const reqBody = res.request().postDataJSON() as Record<string, unknown>;
        let respBody: Record<string, unknown> = {};
        try { respBody = (await res.json()) as Record<string, unknown>; } catch { /* ignore */ }
        const reqHeaders = await res.request().allHeaders();
        messagePackets.push({
          attempt: messagePackets.length + 1,
          requestHeaders: {
            'x-tycho-message-request': reqHeaders['x-tycho-message-request'] ? '<redacted-op-key>' : '',
            'content-type': reqHeaders['content-type'] ?? '',
          },
          requestBody: {
            project_id: '<project>',
            topic: reqBody.topic ? '<segment>' : null,
            text: reqBody.text,
            expected_model_version: reqBody.expected_model_version,
            attachment_count: Array.isArray(reqBody.attachment_ids) ? reqBody.attachment_ids.length : 0,
          },
          status: res.status(),
          responseModelCas: res.headers()['x-tycho-model-cas'] ?? null,
          responseBody: {
            ...(typeof respBody.code === 'string' ? { code: respBody.code } : {}),
            ...(typeof respBody.error === 'string' ? { error: respBody.error } : {}),
            ...(typeof respBody.state === 'string' ? { state: respBody.state } : {}),
            ...(typeof respBody.id === 'string' ? { id: '<message-id>' } : {}),
          },
        });
      }
    });

    // Tab B switches model to fixture-A (v0 -> v1).
    await pickerB.click();
    const putBPromise = pageB.waitForResponse((r) => new URL(r.url()).pathname.endsWith('/chat-model') && r.request().method() === 'PUT');
    await pageB.getByRole('button', { name: 'fixture-A', exact: true }).click();
    const putBRes = await putBPromise;
    expect(putBRes.status()).toBe(200);
    expect(putBRes.headers()['x-tycho-model-cas']).toBe('verified');
    const putBJson = (await putBRes.json()) as { model_selection_version?: number };
    expect(putBJson.model_selection_version).toBe(1);
    await expect(pickerB).toContainText('fixture-A');

    // Tab A still sees "跟随默认" (v0) and clicks Send -> MUST get real 409 MODEL_SELECTION_STALE.
    await expect(pickerA).toContainText('跟随默认');
    const staleSendPromise = pageA.waitForResponse((r) => new URL(r.url()).pathname === '/api/messages' && r.request().method() === 'POST');
    await pageA.getByRole('button', { name: '发送', exact: true }).click();
    const staleRes = await staleSendPromise;
    expect(staleRes.status()).toBe(409);
    expect(staleRes.headers()['x-tycho-model-cas']).toBe('verified');
    const staleBody = (await staleRes.json()) as { code?: string };
    expect(staleBody.code).toBe('MODEL_SELECTION_STALE');

    // Verify conflict banner, draft + attachment preserved, 0 messages committed, ZERO auto-resend.
    const refusal = pageA.locator('[data-slot="v1-chat-send-refusal"]');
    await expect(refusal).toBeVisible();
    await expect(refusal).toHaveAttribute('data-conflict-code', 'MODEL_SELECTION_STALE');
    await expect(refusal).toContainText('当前话题模型已在别处更新');
    await expect(refusal.getByRole('button', { name: '刷新核对' })).toBeVisible();
    await expect(inputA).toHaveValue(draftText);
    await expect(pageA.locator('[data-slot=v1-chat-composer]')).toContainText('spec-review.md');
    await expect(logA.getByText(draftText, { exact: true })).toHaveCount(0);
    await pageA.waitForTimeout(250);
    expect(messagePackets).toHaveLength(1);

    // Multi-viewport + light/dark visual QA probes (and screenshots when TYCHO_E2E_ARTIFACTS is set).
    const probeResults: ProbeSummary[] = [];
    const matrix: Array<{ name: string; viewport: { width: number; height: number }; theme: 'light' | 'dark' }> = [
      { name: 'conflict-1440-light', viewport: { width: 1440, height: 900 }, theme: 'light' },
      { name: 'conflict-1440-dark', viewport: { width: 1440, height: 900 }, theme: 'dark' },
      { name: 'conflict-1920-light', viewport: { width: 1920, height: 1080 }, theme: 'light' },
      { name: 'conflict-1920-dark', viewport: { width: 1920, height: 1080 }, theme: 'dark' },
      { name: 'conflict-390-light', viewport: { width: 390, height: 844 }, theme: 'light' },
      { name: 'conflict-390-dark', viewport: { width: 390, height: 844 }, theme: 'dark' },
    ];
    for (const item of matrix) {
      const probe = await runVisualProbe(pageA, item.name, item.viewport, item.theme, true);
      probeResults.push(probe);
      expect(probe.overflowX, `${item.name} horizontal overflow`).toBe(false);
      expect(probe.refusalVisible, `${item.name} refusal visible`).toBe(true);
      expect(probe.refreshBtnHitOk, `${item.name} refresh button hit test`).toBe(true);
      expect(probe.sendBtnHitOk, `${item.name} send button hit test`).toBe(true);
      expect(probe.bareUlidFound, `${item.name} bare ULID leak`).toBe(false);
      expect(probe.opacityOk, `${item.name} contrast/opacity`).toBe(true);
      if (item.viewport.width <= 390) {
        expect(probe.refreshBtnHeight ?? 0, `${item.name} mobile touch target >= 40px`).toBeGreaterThanOrEqual(40);
      }
      if (shotsDir) {
        await pageA.screenshot({ path: join(shotsDir, `${item.name}.png`), fullPage: false });
      }
    }

    // Restore 1440x900 light, release delayed meta refresh gate, and click "刷新核对".
    await pageA.setViewportSize({ width: 1440, height: 900 });
    await pageA.emulateMedia({ colorScheme: 'light' });
    await pageA.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'));
    const refreshButton = refusal.getByRole('button', { name: '刷新核对' });
    // The picker is closed, so invalidating its disabled query only yields microtasks.
    // Mark the fetch during native click dispatch, before any queued SSE task can run.
    await refreshButton.evaluate((button, path) => {
      button.addEventListener('click', (event) => {
        const original = window.fetch;
        window.fetch = (input, init) => {
          if (event.eventPhase !== Event.NONE && input === path && (init?.method ?? 'GET') === 'GET') {
            const headers = new Headers(init?.headers);
            headers.set('x-test-cas-refresh', 'review');
            return original(input, { ...init, headers });
          }
          return original(input, init);
        };
        window.addEventListener('click', () => { window.fetch = original; }, { once: true });
      }, { once: true });
    }, metaPath);
    const refreshRequest = pageA.waitForRequest((req) => req.method() === 'GET'
      && req.url() === metaUrl && req.headers()['x-test-cas-refresh'] === 'review');
    await refreshButton.click();
    const request = await refreshRequest;
    metaGate = null;
    releaseMetaGate();
    const refreshed = await request.response();
    expect(refreshed).toBeTruthy();
    expect(refreshed!.ok()).toBe(true);
    expect(await refreshed!.finished()).toBeNull();
    const refreshedBody = (await refreshed!.json()) as { model_selection_version?: number; model_selection?: { model?: string } };
    expect(refreshedBody.model_selection_version).toBe(1);
    expect(refreshedBody.model_selection?.model).toBe('fixture-A');
    console.log('CAS', metaReads.get(request), 'body v1');

    // Picker now shows Tab B's model; draft + attachment remain intact; STILL zero auto-resend!
    await expect(pickerA).toContainText('fixture-A');
    await expect(refusal).toHaveCount(0);
    await expect(inputA).toHaveValue(draftText);
    await expect(pageA.locator('[data-slot=v1-chat-composer]')).toContainText('spec-review.md');
    expect(messagePackets).toHaveLength(1);

    if (shotsDir) {
      for (const item of [
        { name: 'recovered-1440-light', viewport: { width: 1440, height: 900 }, theme: 'light' as const },
        { name: 'recovered-1440-dark', viewport: { width: 1440, height: 900 }, theme: 'dark' as const },
        { name: 'recovered-390-light', viewport: { width: 390, height: 844 }, theme: 'light' as const },
      ]) {
        const probe = await runVisualProbe(pageA, item.name, item.viewport, item.theme, false);
        probeResults.push(probe);
        expect(probe.overflowX).toBe(false);
        expect(probe.sendBtnHitOk).toBe(true);
        expect(probe.bareUlidFound).toBe(false);
        await pageA.screenshot({ path: join(shotsDir, `${item.name}.png`), fullPage: false });
      }
      await pageA.setViewportSize({ width: 1440, height: 900 });
      await pageA.emulateMedia({ colorScheme: 'light' });
      await pageA.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'));
    }

    // User reviews fixture-A and manually clicks Send -> succeeds ONCE with expected_model_version: 1.
    const okSendPromise = pageA.waitForResponse((r) => new URL(r.url()).pathname === '/api/messages' && r.request().method() === 'POST');
    await pageA.getByRole('button', { name: '发送', exact: true }).click();
    const okRes = await okSendPromise;
    expect(okRes.status()).toBe(201);
    expect(okRes.headers()['x-tycho-model-cas']).toBe('verified');

    await expect(logA.getByText('回复：' + draftText.slice(0, 20), { exact: false })).toBeVisible();
    await expect(logA.getByText(draftText, { exact: true })).toHaveCount(1);
    await expect(logA.getByRole('button', { name: /预览 spec-review\.md/ })).toHaveCount(1);
    expect(messagePackets).toHaveLength(2);
    expect(messagePackets[0]!.requestBody.expected_model_version).toBe(0);
    expect(messagePackets[0]!.status).toBe(409);
    expect(messagePackets[1]!.requestBody.expected_model_version).toBe(1);
    expect(messagePackets[1]!.status).toBe(201);
    console.log('CAS', metaReads.get(request), 'picker verified, manual send v1 accepted');

    // Scenario 2 (Gap 2 in real HTTP stack): brand-new Domain Lead with zero pre-existing router_segment.
    const sameOrigin = { origin: new URL(stage.url).origin };
    const createLeadRes = await context.request.post(`/api/projects/${encodeURIComponent(stage.wave2.chatId)}/leads`, {
      headers: sameOrigin,
      data: { name: '全新分管CAS', charter: '验证无预设segment并发首写版本' },
    });
    expect(createLeadRes.ok(), await createLeadRes.text()).toBe(true);
    const createdLead = (await createLeadRes.json()) as { lead?: { id: string }; id?: string };
    const freshLeadId = createdLead.lead?.id ?? createdLead.id;
    expect(freshLeadId).toBeTruthy();

    const freshConv = (await (await context.request.get(
      `/api/projects/${encodeURIComponent(stage.wave2.chatId)}/conversation?lead=${encodeURIComponent(freshLeadId!)}&meta_only=1`,
    )).json()) as { segment: string | null; model_selection_version?: number };
    expect(freshConv.segment).toBeNull();
    expect(freshConv.model_selection_version).toBe(0);

    // Fire two concurrent first-selection PUTs with { topic: null, expected_model_version: 0 }.
    const chatModelUrl = `/api/projects/${encodeURIComponent(stage.wave2.chatId)}/chat-model?lead=${encodeURIComponent(freshLeadId!)}`;
    const [race1, race2] = await Promise.all([
      context.request.put(chatModelUrl, { headers: sameOrigin, data: { topic: null, selection: { executor: 'claude', model: 'fixture-A' }, expected_model_version: 0 } }),
      context.request.put(chatModelUrl, { headers: sameOrigin, data: { topic: null, selection: { executor: 'claude', model: 'fixture-B' }, expected_model_version: 0 } }),
    ]);
    const raceStatuses = [race1.status(), race2.status()].sort((a, b) => a - b);
    expect(raceStatuses).toEqual([200, 409]);
    const winner = race1.status() === 200 ? race1 : race2;
    const loser = race1.status() === 409 ? race1 : race2;
    const winnerJson = (await winner.json()) as { topic: string | null; model_selection_version?: number; model_cas?: string; selection?: { model?: string } };
    const loserJson = (await loser.json()) as { code?: string };
    expect(winner.headers()['x-tycho-model-cas']).toBe('verified');
    expect(winnerJson.topic).toBeTruthy();
    expect(winnerJson.model_selection_version).toBe(1);
    expect(loserJson.code).toBe('MODEL_SELECTION_STALE');

    // Strictly ZERO console/page errors and ZERO external network requests.
    // Note: Chromium logs a resource line on HTTP 409 responses; verify zero non-409 console/page errors.
    const unexpectedErrors = consoleErrors.filter((e) => !e.includes('409'));
    expect(unexpectedErrors).toEqual([]);
    expect(externalRequests).toEqual([]);

    if (evidenceDir) {
      writeFileSync(
        join(evidenceDir, 'two-tab-cas-recovery.json'),
        JSON.stringify({
          scenario: 'two_tab_chat_model_cas_and_brand_new_lead_first_write',
          externalRequestsBlocked: externalRequests.length,
          unexpectedConsoleErrors: unexpectedErrors.length,
          tabAMessagePackets: messagePackets,
          brandNewLeadConcurrentFirstWrite: {
            initialSegment: freshConv.segment,
            initialVersion: freshConv.model_selection_version,
            raceStatuses,
            winnerVersion: winnerJson.model_selection_version,
            winnerModel: winnerJson.selection?.model ?? null,
            winnerMaterializedTopic: Boolean(winnerJson.topic),
            winnerModelCas: winner.headers()['x-tycho-model-cas'] ?? null,
            loserCode: loserJson.code ?? null,
          },
          visualProbes: probeResults,
        }, null, 2),
        'utf8',
      );
    }

    await context.close();
  } finally {
    host.stdin.end();
    await exit;
  }
});

test('model and optional effort commit together from defaults on all three composers', async ({ page }, info) => {
  const child = spawn(process.execPath, ['console/e2e/subscription-stage.mjs', '--choices'], {
    cwd: REPO, stdio: ['pipe', 'pipe', 'inherit'],
  });
  const closed = once(child, 'close');
  try {
    let stage: { url: string; login: string; project: string; task: string; lead: string } | undefined;
    for await (const line of createInterface({ input: child.stdout })) {
      if (line.startsWith('{')) { stage = JSON.parse(line); break; }
    }
    if (!stage) throw new Error('Missing choice stage');
    await page.goto(stage.url + stage.login);
    await page.getByRole('button', { name: '进入', exact: true }).click();
    await page.waitForSelector('[data-ui="v1"]');
    const root = stage.url + '/#/agents/' + stage.project;
    const writes: Request[] = [];
    page.on('request', request => {
      if (request.method() === 'PUT' && new URL(request.url()).pathname.endsWith('/chat-model')) writes.push(request);
    });
    const picker = page.getByRole('button', { name: /选择执行器和模型/ });
    const row = page.getByRole('button', { name: 'choice-28', exact: true });
    const high = page.getByRole('button', { name: 'high', exact: true });
    for (const [role, path, width, height] of [
      ['root', '/chat', 1440, 900],
      ['lead', '/chat?lead=' + stage.lead, 1920, 1080],
      ['worker', '/work?view=list&task=' + stage.task + '&tab=live', 390, 844],
    ] as const) {
      await page.setViewportSize({ width, height });
      await page.goto(root + path);
      await expect(picker).toBeEnabled();
      const before = writes.length;
      for (const theme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme: theme });
        await page.evaluate(mode => document.documentElement.setAttribute('data-theme', mode), theme);
        await picker.click();
        await row.scrollIntoViewIfNeeded();
        await row.press('Enter');
        await expect(row).toHaveAttribute('aria-expanded', 'true');
        await page.keyboard.press('Tab');
        await expect(page.getByRole('button', { name: '默认强度', exact: true })).toBeFocused();
        await expect(high).toBeInViewport({ ratio: 1 });
        expect(writes).toHaveLength(before);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
        await page.screenshot({ path: info.outputPath('compute-choice-' + role + '-' + theme + '.png'), animations: 'disabled' });
        if (theme === 'light') {
          await page.keyboard.press('Escape');
          await expect(picker).toBeFocused();
        } else await high.click();
      }
      await expect(picker).toContainText('choice-28 · high');
      expect(writes).toHaveLength(before + 1);
      expect(writes[before]!.postDataJSON()).toMatchObject({
        expected_model_version: 0, selection: { executor: 'gemini', model: 'choice-28', effort: 'high' },
      });
      await page.reload();
      await expect(picker).toContainText('choice-28 · high');
    }
  } finally {
    child.stdin.end();
    await closed;
  }
});
