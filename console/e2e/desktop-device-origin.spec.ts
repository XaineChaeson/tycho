// Real-browser Playwright E2E suite for Tycho Desktop device identity, in-app local execution
// opt-in/approval/rejection/disable, browser non-inference hint, two alternating desktop devices
// in the same topic, and Settings -> Security revocation against a real isolated Host service.
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test';

interface Stage {
  url: string;
  project: string;
  login: string;
  extraLogins: string[];
  demo: { directAgentId: string; tyAgentId: string };
}

const REPO = fileURLToPath(new URL('../..', import.meta.url));
const DESK = { width: 1440, height: 900 };
const BARE_ULID_RE = /\b01[0-9A-HJKMNP-TV-Z]{24}\b/;
const HEX32_RE = /\b[0-9a-f]{32}\b/;

let service: ChildProcess | undefined;
let stage: Stage;
let browser: Browser | undefined;

async function startStage(): Promise<Stage> {
  const child = spawn(process.execPath, ['tests/console-stage.ts'], { cwd: REPO, stdio: ['pipe', 'pipe', 'inherit'] });
  service = child;
  for await (const line of createInterface({ input: child.stdout! })) {
    if (line.startsWith('{')) return JSON.parse(line) as Stage;
  }
  throw new Error(`stage service exited early with code ${child.exitCode}`);
}

function hmacProof(installSecret: string, action: string, ticket: string, installId: string): string {
  const secretHash = createHash('sha256').update(installSecret).digest('hex');
  return createHmac('sha256', secretHash).update(`tycho-desktop-v1:${action}:${ticket}:${installId}`).digest('hex');
}

async function openSignedInContext(
  browserInst: Browser,
  loginPath: string,
  desktopMock?: {
    installId: string;
    installSecret: string;
    deviceLabel: string;
    platform: string;
    arch: string;
    nodeId: string;
    onEnable?: (ticket: string, mode: string, boot: string | undefined, page: Page) => Promise<void>;
  },
): Promise<{ context: BrowserContext; page: Page; problems: string[] }> {
  const context = await browserInst.newContext({ baseURL: stage.url, viewport: DESK });
  const problems: string[] = [];
  // Strict loopback-only browser guard: refuse any accidental outbound network request in E2E.
  await context.route('**/*', (route) => {
    const reqUrl = route.request().url();
    if (reqUrl.startsWith('data:') || reqUrl.startsWith('blob:') || reqUrl.startsWith('about:')) {
      return route.continue();
    }
    try {
      const parsed = new URL(reqUrl);
      if (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '[::1]') {
        return route.continue();
      }
    } catch {
      // Fall through to abort invalid URLs.
    }
    problems.push(`Blocked non-loopback browser request: ${reqUrl}`);
    return route.abort('blockedbyclient');
  });
  const page = await context.newPage();
  page.on('console', (msg) => {
    if (msg.type() === 'error') problems.push(`${msg.location().url} ${msg.text()}`);
  });
  page.on('pageerror', (err) => problems.push(String(err)));

  if (desktopMock) {
    // Expose strictly narrow native callbacks outside WebView; ZERO secrets ever enter WebView JS!
    await page.exposeFunction('__pwDesktopBind__', async (ticket: string) => {
      const res = await fetch(`${stage.url}/api/desktop/bind/complete`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          ticket,
          install_id: desktopMock.installId,
          install_secret: desktopMock.installSecret,
          device_label: desktopMock.deviceLabel,
          platform: desktopMock.platform,
          arch: desktopMock.arch,
          app_version: '0.2.6',
        }),
      });
      if (!res.ok) throw new Error(`bind failed: ${res.status}`);
      const data = (await res.json()) as { device: { device_label: string; execution_state: string; machine_id: string | null } };
      await page.evaluate((payload) => {
        (window as unknown as { __TYCHO_DESKTOP_SET_DEVICE__?: (v: unknown) => void }).__TYCHO_DESKTOP_SET_DEVICE__?.(payload);
      }, {
        stage: data.device.execution_state,
        bound: true,
        device_label: data.device.device_label,
        platform: desktopMock.platform,
        arch: desktopMock.arch,
        app_version: '0.2.6',
        existing_node_detected: false,
        join_code: null,
        join_machine_name: null,
        join_expires_at: null,
        machine_id: data.device.machine_id,
        error: null,
        updated_at: Math.floor(Date.now() / 1000),
      });
    });

    await page.exposeFunction('__pwDesktopEnable__', async (ticket: string, mode: string, boot?: string) => {
      if (desktopMock.onEnable) {
        await desktopMock.onEnable(ticket, mode, boot, page);
      }
    });

    await page.exposeFunction('__pwDesktopDisable__', async () => {
      await page.evaluate((label) => {
        (window as unknown as { __TYCHO_DESKTOP_SET_DEVICE__?: (v: unknown) => void }).__TYCHO_DESKTOP_SET_DEVICE__?.({
          stage: 'console_only',
          bound: true,
          device_label: label,
          platform: 'win32',
          arch: 'x64',
          app_version: '0.2.6',
          existing_node_detected: false,
          join_code: null,
          join_machine_name: null,
          join_expires_at: null,
          machine_id: null,
          error: null,
          updated_at: Math.floor(Date.now() / 1000),
        });
      }, desktopMock.deviceLabel);
    });

    await page.addInitScript(() => {
      const w = window as unknown as Record<string, unknown>;
      w.__TYCHO_DESKTOP__ = true;
      w.__TYCHO_DESKTOP_VERSION__ = '0.2.6';
      w.__TYCHO_DESKTOP_DEVICE_STATE__ = null;
      w.__TYCHO_DESKTOP_BIND__ = (ticket: string) => {
        void (w.__pwDesktopBind__ as (t: string) => Promise<void>)(ticket);
      };
      w.__TYCHO_DESKTOP_ENABLE_EXECUTION__ = (ticket: string, mode: string, boot?: string) => {
        void (w.__pwDesktopEnable__ as (t: string, m: string, b?: string) => Promise<void>)(ticket, mode, boot);
      };
      w.__TYCHO_DESKTOP_RETRY_EXECUTION__ = (ticket: string, boot?: string) => {
        void (w.__pwDesktopEnable__ as (t: string, m: string, b?: string) => Promise<void>)(ticket, 'retry', boot);
      };
      w.__TYCHO_DESKTOP_DISABLE_EXECUTION__ = () => {
        void (w.__pwDesktopDisable__ as () => Promise<void>)();
      };
      w.__TYCHO_DESKTOP_SET_DEVICE__ = (state: unknown) => {
        w.__TYCHO_DESKTOP_DEVICE_STATE__ = state || null;
        window.dispatchEvent(new CustomEvent('tycho-desktop-device', { detail: state || null }));
      };
    });
  }

  await page.goto(loginPath);
  await page.getByRole('button', { name: '进入' }).click();
  await expect(page).toHaveURL(/#\/dispatch$/);
  return { context, page, problems };
}

test.describe.configure({ mode: 'serial' });

test.beforeAll(async ({ playwright }) => {
  browser = await playwright.chromium.launch();
  stage = await startStage();
});

test.afterAll(async () => {
  await browser?.close();
  if (!service || service.exitCode !== null) return;
  service.stdin!.end();
  await Promise.race([once(service, 'exit'), new Promise((resolve) => setTimeout(resolve, 15_000))]);
  if (service.exitCode === null) service.kill();
});

test('desktop auto-binds as console-only, runs real 6-digit admission + link + disable, and two devices alternate cleanly in one topic', async () => {
  const desktopA = {
    installId: randomBytes(16).toString('hex'),
    installSecret: randomBytes(32).toString('hex'),
    deviceLabel: 'WIN-OFFICE-01',
    platform: 'win32',
    arch: 'x64',
    nodeId: randomBytes(16).toString('hex'),
  };
  let joinSecretA = '';
  let enableTicketA = '';

  const sessionA = await openSignedInContext(browser!, stage.login, {
    ...desktopA,
    onEnable: async (ticket, _mode, _boot, page) => {
      enableTicketA = ticket;
      const joinRes = await fetch(`${stage.url}/api/node/join`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          protocol: 7,
          facts: { node_id: desktopA.nodeId, name: desktopA.deviceLabel, platform: 'win32', hostname: desktopA.deviceLabel },
        }),
      });
      expect(joinRes.status).toBe(201);
      const joinData = (await joinRes.json()) as { code: string; secret: string; expires_at: string };
      joinSecretA = joinData.secret;
      await page.evaluate((payload) => {
        (window as unknown as { __TYCHO_DESKTOP_SET_DEVICE__?: (v: unknown) => void }).__TYCHO_DESKTOP_SET_DEVICE__?.(payload);
      }, {
        stage: 'awaiting_confirm',
        bound: true,
        device_label: desktopA.deviceLabel,
        platform: 'win32',
        arch: 'x64',
        app_version: '0.2.6',
        existing_node_detected: false,
        join_code: joinData.code,
        join_machine_name: desktopA.deviceLabel,
        join_expires_at: joinData.expires_at,
        machine_id: null,
        error: null,
        updated_at: Math.floor(Date.now() / 1000),
      });
    },
  });

  // 1. Auto-bound in console-only mode; raw secrets & IDs never appear in DOM.
  const triggerA = sessionA.page.locator('[data-slot="desktop-device-trigger"]').first();
  await expect(triggerA).toBeVisible();
  await expect(triggerA).toContainText('WIN-OFFICE-01');
  await expect(triggerA).toHaveAttribute('data-desktop-stage', 'console_only');
  const bodyText = await sessionA.page.locator('body').innerText();
  expect(bodyText).not.toContain(desktopA.installId);
  expect(bodyText).not.toContain(desktopA.installSecret);
  expect(bodyText).not.toMatch(BARE_ULID_RE);

  // 2. Open Desktop dialog -> opt in -> receive real 6-digit code -> approve in-place -> link machine!
  await triggerA.click();
  const dialog = sessionA.page.locator('dialog[data-slot="desktop-execution-dialog"][open]');
  await expect(dialog).toBeVisible();
  // Browser-only visual evidence, distinct from the installed WebView gate.
  for (const [width, height] of [[390, 844], [1440, 900], [1920, 1080]] as const) {
    await sessionA.page.setViewportSize({ width, height });
    for (const theme of ['light', 'dark']) {
      await sessionA.page.evaluate(value => { document.documentElement.dataset.theme = value; }, theme);
      const join = dialog.getByRole('button', { name: '将这台电脑接入为节点' });
      await join.focus();
      await expect(join).toBeFocused();
      expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right <= innerWidth)).toBe(true);
      await sessionA.page.screenshot({ path: test.info().outputPath(`compute-desktop-${theme}-${width}-${height}.png`), animations: 'disabled' });
    }
  }
  await sessionA.page.setViewportSize(DESK);
  await dialog.getByRole('button', { name: '将这台电脑接入为节点' }).click();
  const codeBox = dialog.locator('[data-slot="desktop-join-code"]');
  await expect(codeBox).toBeVisible();
  const displayedCode = (await codeBox.innerText()).trim();
  expect(displayedCode).toMatch(/\d{6}/);
  expect(displayedCode).not.toContain(joinSecretA);

  await Promise.all([
    sessionA.page.waitForResponse((res) => res.url().includes('/api/admissions/approve') && res.status() === 200),
    dialog.getByRole('button', { name: '确认允许本机加入' }).click(),
  ]);
  // Simulate native Rust claiming the approved token & linking existing machine on Host.
  const claimRes = await fetch(`${stage.url}/api/node/join`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      protocol: 7,
      facts: { node_id: desktopA.nodeId, name: desktopA.deviceLabel, platform: 'win32', hostname: desktopA.deviceLabel },
      claim: { secret: joinSecretA },
    }),
  });
  expect(claimRes.status).toBe(200);
  const claimed = (await claimRes.json()) as { token: string; machine_id: string };
  const linkRes = await fetch(`${stage.url}/api/desktop/device/link-existing`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      ticket: enableTicketA,
      install_id: desktopA.installId,
      proof: hmacProof(desktopA.installSecret, 'enable_execution', enableTicketA, desktopA.installId),
      node_id: desktopA.nodeId,
      node_token: claimed.token,
    }),
  });
  expect(linkRes.status).toBe(200);
  await sessionA.page.evaluate((machineId) => {
    (window as unknown as { __TYCHO_DESKTOP_SET_DEVICE__?: (v: unknown) => void }).__TYCHO_DESKTOP_SET_DEVICE__?.({
      stage: 'offline',
      bound: true,
      device_label: 'WIN-OFFICE-01',
      platform: 'win32',
      arch: 'x64',
      app_version: '0.2.6',
      existing_node_detected: true,
      join_code: null,
      join_machine_name: null,
      join_expires_at: null,
      machine_id: machineId,
      error: null,
      updated_at: Math.floor(Date.now() / 1000),
    });
  }, claimed.machine_id);
  await expect(dialog).toContainText(claimed.machine_id);

  // Close modal via Escape key.
  await sessionA.page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();

  // 3. Open Chat on Desktop A and send a message referencing "本机".
  await sessionA.page.goto(`/#/agents/${stage.demo.directAgentId}/chat`);
  const composerA = sessionA.page.locator('[data-slot="v1-chat-composer"]');
  await expect(composerA.locator('[data-slot="composer-origin-hint"]')).toBeVisible();
  await composerA.getByRole('textbox').fill('第一条：在 WIN-OFFICE-01 本机跑一下检查');
  await composerA.getByRole('button', { name: '发送' }).click();
  await expect(sessionA.page.locator('[data-slot="message-origin-badge"]').filter({ hasText: 'WIN-OFFICE-01' }).first()).toBeVisible();

  // 4. Open a second Desktop B (console-only) on the SAME topic and send a second message.
  const desktopB = {
    installId: randomBytes(16).toString('hex'),
    installSecret: randomBytes(32).toString('hex'),
    deviceLabel: 'MAC-HOME-02',
    platform: 'darwin',
    arch: 'arm64',
    nodeId: randomBytes(16).toString('hex'),
  };
  const sessionB = await openSignedInContext(browser!, stage.extraLogins[0]!, desktopB);
  await expect(sessionB.page.locator('[data-slot="desktop-device-trigger"]').first()).toContainText('MAC-HOME-02');
  await sessionB.page.goto(`/#/agents/${stage.demo.directAgentId}/chat`);
  const composerB = sessionB.page.locator('[data-slot="v1-chat-composer"]');
  await composerB.getByRole('textbox').fill('第二条：在 MAC-HOME-02 本机核对构建');
  await composerB.getByRole('button', { name: '发送' }).click();
  // Both distinct per-message badges coexist cleanly in the same topic!
  await expect(sessionB.page.locator('[data-slot="message-origin-badge"]').filter({ hasText: 'WIN-OFFICE-01' }).first()).toBeVisible();
  await expect(sessionB.page.locator('[data-slot="message-origin-badge"]').filter({ hasText: 'MAC-HOME-02' }).first()).toBeVisible();

  // 5. Open a plain Browser session (NO __TYCHO_DESKTOP__): zero desktop chrome, calm "本机" hint.
  const sessionBrowser = await openSignedInContext(browser!, stage.extraLogins[1]!);
  await expect(sessionBrowser.page.locator('[data-slot="desktop-device-trigger"]')).toHaveCount(0);
  await sessionBrowser.page.goto(`/#/agents/${stage.demo.directAgentId}/chat`);
  const composerBrowser = sessionBrowser.page.locator('[data-slot="v1-chat-composer"]');
  await composerBrowser.getByRole('textbox').fill('在本机帮我看一下目录');
  await expect(composerBrowser.locator('[data-slot="composer-browser-local-hint"]')).toBeVisible();

  // 6. Settings -> Security shows both bound desktop installations, hides raw 32-hex IDs, and revokes MAC-HOME-02.
  await sessionA.page.goto('/#/system/security');
  const sec = sessionA.page.locator('[data-slot="bound-desktop-devices"]');
  await expect(sec).toBeVisible();
  await expect(sec).toContainText('WIN-OFFICE-01');
  await expect(sec).toContainText('MAC-HOME-02');
  const secText = await sec.innerText();
  expect(secText).not.toMatch(HEX32_RE);
  expect(secText).not.toMatch(BARE_ULID_RE);

  const macRow = sec.locator('[data-desktop-client-row="MAC-HOME-02"]');
  await macRow.getByRole('button', { name: '撤销绑定' }).click();
  const confirm = sessionA.page.locator('dialog.v1-dialog[open]');
  await expect(confirm).toBeVisible();
  // End B's live reads before deliberately invalidating its session. Keep the same
  // cookie jar for both sides of the check, including the two live reconnect URLs.
  await sessionB.page.close();
  expect((await sessionB.context.request.get('/api/desktop/device')).status()).toBe(200);
  expect((await sessionB.context.request.get('/api/state')).status()).toBe(200);
  await confirm.getByRole('button', { name: '确认撤销' }).click();
  await expect(macRow).toHaveCount(0);

  // O-01: MAC-HOME-02's previously bound console session MUST immediately return 401!
  const revokedSessionRes = await sessionB.context.request.get('/api/desktop/device');
  expect(revokedSessionRes.status()).toBe(401);
  expect((await sessionB.context.request.get('/api/state')).status()).toBe(401);
  expect((await sessionB.context.request.get('/api/stream')).status()).toBe(401);

  // O-01: Attempting to bind the revoked install_id on a fresh session returns 403 DEVICE_REVOKED (never resurrects).
  const freshChallenge = await sessionA.page.evaluate(async () => {
    const res = await fetch('/api/desktop/bind/challenge', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    return { status: res.status, data: (await res.json()) as { ticket?: string } };
  });
  expect(freshChallenge.status).toBe(201);
  const resurrectRes = await fetch(`${stage.url}/api/desktop/bind/complete`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      ticket: freshChallenge.data.ticket,
      install_id: desktopB.installId,
      proof: hmacProof(desktopB.installSecret, 'bind', freshChallenge.data.ticket!, desktopB.installId),
      device_label: desktopB.deviceLabel,
      platform: desktopB.platform,
      arch: desktopB.arch,
      app_version: '0.2.6',
    }),
  });
  expect(resurrectRes.status).toBe(409); // sessionA already bound to desktopA (SESSION_ALREADY_BOUND) or 403 DEVICE_REVOKED on unbound session
  const resurrectBody = (await resurrectRes.json()) as { error_code?: string };
  expect(resurrectBody.error_code).toBe('SESSION_ALREADY_BOUND');

  // Also prove 403 DEVICE_REVOKED on a fresh unbound browser session (sessionBrowser).
  const browserChallenge = await sessionBrowser.page.evaluate(async () => {
    const res = await fetch('/api/desktop/bind/challenge', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    return (await res.json()) as { ticket: string };
  });
  const revokedRes = await fetch(`${stage.url}/api/desktop/bind/complete`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      ticket: browserChallenge.ticket,
      install_id: desktopB.installId,
      proof: hmacProof(desktopB.installSecret, 'bind', browserChallenge.ticket, desktopB.installId),
      device_label: desktopB.deviceLabel,
      platform: desktopB.platform,
      arch: desktopB.arch,
      app_version: '0.2.6',
    }),
  });
  expect(revokedRes.status).toBe(403);
  const revokedBody = (await revokedRes.json()) as { error_code?: string };
  expect(revokedBody.error_code).toBe('DEVICE_REVOKED');

  // 7. Disable local execution on Desktop A via V1ConfirmDialog.
  await sessionA.page.locator('[data-slot="desktop-device-trigger"]').first().click();
  const dlgA = sessionA.page.locator('dialog[data-slot="desktop-execution-dialog"][open]');
  await dlgA.getByRole('button', { name: '解除本机关联' }).click();
  const confirmDisable = sessionA.page.locator('dialog.v1-dialog[open]').last();
  await confirmDisable.getByRole('button', { name: '确认解除' }).click();
  await expect(sessionA.page.locator('[data-slot="desktop-device-trigger"]').first()).toHaveAttribute('data-desktop-stage', 'console_only');

  expect(sessionA.problems).toEqual([]);
  expect(sessionB.problems).toEqual([]);
  expect(sessionBrowser.problems).toEqual([]);

  await sessionA.context.close();
  await sessionB.context.close();
  await sessionBrowser.context.close();
});
