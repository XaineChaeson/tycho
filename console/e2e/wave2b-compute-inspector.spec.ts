// Guards the Accounts & Nodes single-focus workspace with production-scale dirty data:
// - Zero 50/50 side-by-side cramming across all four tabs (Accounts & Slots, Machine Nodes, Compute Pools, Usage & Performance)
// - Semantic colored 5h/7d quota health bars (>40% emerald, 20-40% amber, <20% coral red)
// - Full-width colSpan sub-row grid for 7-endpoint merged accounts with unbroken hostnames
// - Corrected online machine denominator excluding destroyed pool tombstones
// - Collapsed pool destroyed-history disclosures hiding 20+ tombstones & long external UUID noise
// - Multi-hue 6-series OKLCH usage charts, zero bare ULIDs, zero horizontal overflow across 2560/1920/1440/390 light & dark
// - P1-1: Zero control overlap, zero internal table overflow, and accurate edge elementFromPoint hits at 1060/1100px desktop and 390px minFont=20
// - P1-2: Unbroken full host/pool names (scrollWidth <= clientWidth) on all 7 merged member cards at 390px dark touch + minimumFontSize=20
// - P1-3: >= 40x40px coarse-pointer touch targets on every concurrency stepper button (- / +) across account rows and member cards.
// - Executor upgrades: a node hold cannot disable unrelated machines or let a mobile batch button cover another column.
import { computeFleetMachineCounts } from '../../shared/logical-accounts.ts';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { chromium, expect, test, type Locator, type Page } from '@playwright/test';

const widths = [[2560, 1440], [1920, 1080], [1440, 900], [390, 844]] as const;
const uid = (n: number) => '01M9DGGHPYEVSH4XMGZE' + String(n).padStart(6, '0');
const bareId = /\b[0-9A-HJKMNP-TV-Z]{26}\b/;

async function authenticate(page: Page, stage: { url: string; login: string }) {
  const link = new URL(stage.login, stage.url);
  const response = await page.request.post(new URL('/login', stage.url).href, {
    headers: { Origin: link.origin }, form: { credential: link.hash.slice(1) }, maxRedirects: 0,
  });
  expect(response.status()).toBe(303);
}

const MEMBER_HOSTS = [
  'WS-OFFICE-ALPHA',
  'devubuntu-node',
  'VM-0-6-debian',
  'StudioHost01',
  'MacBookM5.local',
] as const;

const POOL_NAMES = ['研究集群算力池', '生产工作空间算力池'] as const;

// Capture only synthetic views. CI keeps browser access inside the loopback namespace.
async function captureComputeView(page: Page, view: 'accounts' | 'machines' | 'quota' | 'readback' | 'quota-end', theme: string) {
  const size = page.viewportSize()!;
  if (![1440, 1920, 390].includes(size.width)) return;
  await page.evaluate(() => document.fonts.ready);
  await expect(page.locator('body')).not.toContainText(bareId);
  const name = ['compute', view, theme, size.width, size.height].join('-') + '.png';
  const png = await page.screenshot({ path: test.info().outputPath(name), animations: 'disabled', scale: 'css' });
  expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([size.width, size.height]);
  console.log('Compute capture', name, png.length, 'bytes');
}

test('mobile Codex upgrades show the node hold and submit only eligible machines', async () => {
  const service = spawn(process.execPath, ['console/e2e/config-parity-stage.mjs'], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)), stdio: ['pipe', 'pipe', 'inherit'],
  });
  const exited = once(service, 'exit');
  const browser = await chromium.launch({ args: ['--blink-settings=minimumFontSize=20'] });
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, locale: 'zh-CN' });
    const [line] = await once(createInterface({ input: service.stdout }), 'line');
    const stage = JSON.parse(line);
    await denseDirtyData(page);
    await page.route('**/api/executors/updates', route => route.fulfill({ json: {
      admission: { host_block: null, unverified_by_machine: { [MEMBER_HOSTS[0]]: 1 } },
      upstream: { codex: { latest: '0.177.3' } }, policy: { enabled: false }, jobs: [],
      active_by_key: {
        [MEMBER_HOSTS[1] + '/claude']: { state: 'waiting_idle', wait_reason: 'occupied', blocker: 'codex' },
        [MEMBER_HOSTS[2] + '/claude']: { state: 'reconciling', wait_reason: 'receipt' },
      },
    } }));
    await page.route('**/api/executors/updates/run', route => route.fulfill({ json: { queued: [{}, {}, {}] } }));
    await authenticate(page, stage);
    await page.goto(stage.url + '/#/compute?tab=machines');

    const fleet = page.getByRole('region', { name: '机器与执行器版本' });
    const batch = fleet.getByRole('button', { name: '升级落后节点（3）' });
    const held = fleet.getByRole('row', { name: new RegExp(MEMBER_HOSTS[0]) });
    await expect(held.getByText('1 个轮次待核实')).toBeVisible();
    await expect(held.getByRole('button', { name: /Codex/ })).toBeDisabled();
    await expect(fleet.getByRole('button', { name: '发起升级 ' + MEMBER_HOSTS[1] + ' · Codex' })).toBeEnabled();
    await expect(fleet.getByRole('button', { name: '发起升级 ' + MEMBER_HOSTS[3] + ' · Codex' })).toHaveCount(0);
    await expect(batch).toBeEnabled();
    const geometry = await batch.evaluate(button => {
      const cell = button.closest('th')!.getBoundingClientRect();
      const box = button.getBoundingClientRect();
      return { fits: box.right <= cell.right && box.bottom <= cell.bottom, target: Math.min(box.width, box.height) };
    });
    expect(geometry.fits).toBe(true);
    expect(geometry.target).toBeGreaterThanOrEqual(40);

    const waiting = fleet.getByText('Codex 正在使用共用位置，结束后自动升级。');
    await expect(waiting).toBeVisible();
    await expect(fleet.getByText('正在核对原节点的安装回执，不会重复安装。')).toBeVisible();
    if (process.env.TYCHO_FLEET_SHOTS) {
      for (const [width, height] of [[390, 844], [1440, 900], [1920, 1080]] as const) {
        await page.setViewportSize({ width, height });
        // Keep the first version column clear of the sticky machine column on touch screens.
        await waiting.evaluate(el => el.scrollIntoView({ block: 'center', inline: 'nearest' }));
        await page.evaluate(() => document.fonts.ready);
        expect(await fleet.innerText()).not.toMatch(bareId);
        await page.screenshot({ path: join(process.env.TYCHO_FLEET_SHOTS, 'fleet-' + width + '.png') });
      }
      await page.setViewportSize({ width: 390, height: 844 });
    }
    const request = page.waitForRequest(req => req.url().endsWith('/api/executors/updates/run'));
    await batch.tap();
    const dialog = page.getByRole('dialog', { name: '升级执行器 Codex？' });
    await expect(dialog).toContainText(MEMBER_HOSTS[1]);
    await expect(dialog).not.toContainText(MEMBER_HOSTS[0]);
    await dialog.getByRole('button', { name: '确认升级' }).tap();
    expect((await request).postDataJSON()).toEqual({
      executor: 'codex', machine_ids: [MEMBER_HOSTS[1], MEMBER_HOSTS[2], MEMBER_HOSTS[4]], outdated_only: true,
      target_version: '0.177.3', approvals: [1, 2, 4].map(i => [uid(100 + i), 'codex-cli 0.172.0', null]),
    });
  } finally {
    await browser.close();
    service.stdin.end();
    await exited;
  }
});

test('node follow binds the confirmation to the linked machine on touch and desktop', async ({ browser }) => {
  const service = spawn(process.execPath, ['console/e2e/config-parity-stage.mjs'], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)), stdio: ['pipe', 'pipe', 'inherit'],
  });
  const exited = once(service, 'exit');
  try {
    const [line] = await once(createInterface({ input: service.stdout }), 'line');
    const stage = JSON.parse(line);
    const context = await browser.newContext({ locale: 'zh-CN', reducedMotion: 'reduce', hasTouch: true });
    const login = await context.newPage();
    await authenticate(login, stage);
    await login.close();
    for (const theme of ['light','dark'] as const) {
      const page = await context.newPage();
      const sent: unknown[] = [];
      let done = false;
      await page.addInitScript(mode => localStorage.setItem('tycho.theme', mode), theme);
      await page.route('**/api/executors/updates', route => route.fulfill({json:{
        admission:{host_block:null,unverified_by_machine:{}}, policy:{enabled:false}, upstream:{}, jobs:[], active_by_key:{},
      }}));
      await page.route('**/api/machines', async route => {
        const data = await (await route.fetch()).json();
        const base = data.machines[0];
        const machines = ['east','west'].map((id,i) => ({
          ...base, id, uid:'uid-'+id, host:id, note:null, active_runs:i, pool_id:null, lifecycle:'active', logins:[],
          node:{...base.node, ends:null, connected:true, reported_runs:i, reported_unknown:0, ephemeral:false, auto_update:true,
            release_check:'ticket-'+id, release:{ version:done && !i ? '1.7.1' : '1.7.0', at:new Date().toISOString(),
              upgrade:i ? {state:'waiting', target:'1.7.1', detail:'', sample:{workers:1,worker_gate:'local',commands:1,command_kinds:['state']}}
                : done ? null : {state:'failed',target:'1.7.1',detail:'磁盘空间不足'} } },
        }));
        await route.fulfill({json:{ ...data, host_version:'1.7.1', machines, fleet_counts:computeFleetMachineCounts(machines), pools:[] }});
      });
      await page.route('**/api/machines/*/follow-release', async route => {
        sent.push(route.request().postDataJSON());
        done = true;
        await route.fulfill({status:202,json:{state:'waiting',target:'1.7.1'}});
      });
      await page.goto(stage.url+'/#/compute?tab=machines&machine=east');
      const east = page.locator('[data-machine-id="east"]');
      const west = page.locator('[data-machine-id="west"]');
      await expect(page.locator('[data-machines-summary]')).toContainText('2/2');
      await expect(east).toHaveAttribute('data-link-target','');
      await expect(west.getByText(/state/)).toBeVisible();
      for (const [width,height] of [[1440,900],[1920,1080],[390,844]] as const) {
        await page.setViewportSize({width,height});
        const action = east.getByRole('button',{name:'重试升级'});
        await action.scrollIntoViewIfNeeded();
        await page.evaluate(()=>document.fonts.ready);
        expect(await east.evaluate(e=>e.scrollWidth<=e.clientWidth+1)).toBeTruthy();
        const capture = async (name:string) => {
          if (process.env.TYCHO_SHOTS) await page.screenshot({path:join(process.env.TYCHO_SHOTS,`node-${theme}-${width}-${name}.png`),animations:'disabled'});
        };
        expect(await action.evaluate(el=>el.getBoundingClientRect().height)).toBeGreaterThanOrEqual(44);
        await expect(east.getByRole('button', { name: '接替旧设备' })).toBeVisible();
        await expect(east.getByRole('button', { name: '单独退役' })).toBeVisible();
        await captureComputeView(page, 'machines', theme);
        await capture('list');
        await action.click();
        const dialog = page.getByRole('dialog',{name:/升级.*east/});
        await expect(dialog.getByRole('button',{name:'取消'})).toBeFocused();
        await expect(dialog).toContainText('1.7.0 → 1.7.1');
        expect(await dialog.evaluate(e=>e.scrollWidth<=e.clientWidth+1)).toBeTruthy();
        if (width === 390) expect(await dialog.getByRole('button',{name:'取消'}).evaluate(el=>el.getBoundingClientRect().height)).toBeGreaterThanOrEqual(44);
        await capture('confirm');
        if(width!==390) await page.keyboard.press('Escape');
        else await dialog.getByRole('button',{name:'重试升级'}).click();
        await expect(dialog).toBeHidden();
      }
      await expect(east.getByText('已与主机同版')).toBeVisible();
      await west.getByRole('button',{name:'立即升级'}).click();
      await expect(page.getByRole('dialog')).toContainText('等待原轮结束');
      await page.keyboard.press('Escape');
      expect(sent).toEqual([{confirm:true,uid:'uid-east',ticket:'ticket-east',version:'1.7.0',target:'1.7.1'}]);
      await page.close();
    }
    await context.close();
  } finally {
    service.stdin.end();
    await exited;
  }
});

async function resolveRgb(locator: Locator): Promise<[number, number, number]> {
  return locator.evaluate((el) => {
    const raw = getComputedStyle(el).backgroundColor;
    const canvas = document.createElement('canvas');
    canvas.width = 1;
    canvas.height = 1;
    const ctx = canvas.getContext('2d')!;
    ctx.fillStyle = raw;
    ctx.fillRect(0, 0, 1, 1);
    const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
    return [r!, g!, b!] as [number, number, number];
  });
}

function chromaSpread([r, g, b]: readonly [number, number, number]): number {
  return Math.max(r, g, b) - Math.min(r, g, b);
}

async function denseDirtyData(page: Page) {
  const nowIso = new Date().toISOString();
  const in3h = new Date(Date.now() + 3 * 3600_000).toISOString();
  const in4d = new Date(Date.now() + 4 * 86400_000).toISOString();

  const codexId = uid(1);
  const claudeWarnId = uid(2);
  const claudeGatewayId = uid(3);
  const claudeRejectedId = uid(4);
  const dshOfflineId = uid(5);

  const accounts = [
    {
      name: '主力 Codex',
      id: codexId,
      executor: 'codex',
      credential: 'set',
      signed_in: true,
      max_runs: 4,
      can_route: true,
      tiers: {},
      queued_tasks: 0,
      status: {
        active_runs: 1,
        max_runs: 4,
        rest: null,
        usage: [
          { window: 'five_hour', used: 0.18, resets_at: in3h, at: nowIso },
          { window: 'seven_day', used: 0.84, resets_at: in4d, at: nowIso },
        ],
      },
    },
    {
      name: '研发 Claude',
      id: claudeWarnId,
      executor: 'claude',
      credential: 'set',
      signed_in: true,
      max_runs: 3,
      can_route: true,
      tiers: {},
      queued_tasks: 0,
      status: {
        active_runs: 0,
        max_runs: 3,
        rest: null,
        usage: [
          { window: 'five_hour', used: 0.68, resets_at: in3h, at: nowIso },
          { window: 'seven_day', used: 0.36, resets_at: in4d, at: nowIso },
        ],
      },
    },
    {
      name: '网关中转 Claude',
      id: claudeGatewayId,
      executor: 'claude',
      credential: 'set',
      signed_in: true,
      max_runs: 6,
      can_route: true,
      tiers: {},
      queued_tasks: 0,
      status: {
        active_runs: 2,
        max_runs: 6,
        rest: null,
        usage: [
          { window: 'gateway_unlimited:team:$506.14', used: 0, at: nowIso },
        ],
      },
    },
    {
      name: '值班备用 Claude',
      id: claudeRejectedId,
      executor: 'claude',
      credential: 'rejected',
      signed_in: false,
      max_runs: 2,
      can_route: true,
      tiers: {},
      queued_tasks: 0,
      status: {
        active_runs: 0,
        max_runs: 2,
        rest: null,
        rejected: true,
        usage: [],
      },
    },
  ];

  // 7-endpoint merged Gemini local/pool subscription (`5h: 97%` emerald, `7d: 13%` coral red).
  const gemLogin = (id: string, name: string, active: number, cap: number) => ({
    id,
    name,
    configured: true,
    signed_in: true,
    executor: 'gemini',
    account_label: 'operator@example.com',
    max_runs: cap,
    status: {
      active_runs: active,
      rest: null,
      usage: [
        { window: 'five_hour', used: 0.03, resets_at: in3h, at: nowIso },
        { window: 'seven_day', used: 0.87, resets_at: in4d, at: nowIso },
      ],
    },
  });

  const dshLogin = {
    id: dshOfflineId,
    name: 'StudioHost01/dsh',
    configured: true,
    signed_in: true,
    executor: 'dsh',
    account_label: 'billing@example.com',
    max_runs: 2,
    status: {
      active_runs: 0,
      rest: null,
      usage: [
        { window: 'balance:CNY:539.84', used: 0, at: nowIso },
      ],
    },
  };

  const gemMemberIds = Array.from({ length: 5 }, (_, i) => uid(50 + i));
  const poolLogins = [
    {
      id: 'pool:pool-research:gemini',
      name: `${POOL_NAMES[0]}/gemini`,
      pool_id: 'pool-research',
      pool_name: POOL_NAMES[0],
      executor: 'gemini',
      project_ids: null,
      permission_mode: null,
      timeout_ms: null,
      max_runs: 4,
      can_route: false,
      tiers: {},
      account_label: 'operator@example.com',
      plan_label: 'Ultra',
      route_label: null,
      identity_mixed: false,
      member_count: 1,
      online_members: 1,
      signed_in_members: 1,
      queued_tasks: 0,
      status: {
        active_runs: 1,
        max_runs: 4,
        rest: null,
        usage: [
          { window: 'five_hour', used: 0.03, resets_at: in3h, at: nowIso },
          { window: 'seven_day', used: 0.87, resets_at: in4d, at: nowIso },
        ],
      },
    },
    {
      id: 'pool:pool-prod:gemini',
      name: `${POOL_NAMES[1]}/gemini`,
      pool_id: 'pool-prod',
      pool_name: POOL_NAMES[1],
      executor: 'gemini',
      project_ids: null,
      permission_mode: null,
      timeout_ms: null,
      max_runs: 2,
      can_route: false,
      tiers: {},
      account_label: 'operator@example.com',
      plan_label: 'Ultra',
      route_label: null,
      identity_mixed: false,
      member_count: 1,
      online_members: 0,
      signed_in_members: 1,
      queued_tasks: 0,
      status: {
        active_runs: 0,
        max_runs: 2,
        rest: null,
        usage: [
          { window: 'five_hour', used: 0.03, resets_at: in3h, at: nowIso },
          { window: 'seven_day', used: 0.87, resets_at: in4d, at: nowIso },
        ],
      },
    },
  ];

  await page.route('**/api/accounts', (route) => route.fulfill({
    json: {
      accounts,
      pool_logins: poolLogins,
      login_groups: [[...gemMemberIds, ...poolLogins.map(login => login.id)]],
      dispatch_config_version: 'v-132',
      executors: ['claude', 'codex', 'gemini', 'dsh'],
      permission_modes: {},
      tier_forms: {},
      credential_executors: ['claude', 'codex'],
      account_logins: { claude: [{ way: 'page', available: true }], codex: [{ way: 'device', available: true }] },
      dispatch_slots: {
        standard: { p1: [codexId, gemMemberIds[0]!, claudeGatewayId], p2: [claudeWarnId], off: [claudeRejectedId, dshOfflineId] },
        light: { p1: [claudeWarnId, gemMemberIds[0]!], p2: [codexId, claudeGatewayId], off: [claudeRejectedId, dshOfflineId] },
      },
    },
  }));

  await page.route('**/api/quota', (route) => route.fulfill({ json: { logins: [], stale_ms: 60_000 } }));

  await page.route('**/api/config-proposals', (route) => route.fulfill({
    json: {
      agent_auto_apply: false,
      proposals: [
        {
          id: uid(900),
          created_at: nowIso,
          scope: 'global',
          project_id: null,
          project_name: null,
          proposer: '平台总控',
          status: 'pending',
          summary: '标准档将主力 Codex 设为首选并分摊至网关中转 Claude',
          reason: '近期 7d 额度消耗不均，建议分摊标准档并发压力。',
          before_text: '标准档 P1：主力 Codex\n标准档 P2：研发 Claude',
          after_text: '标准档 P1：主力 Codex、网关中转 Claude\n标准档 P2：研发 Claude',
          decided_at: null,
          decided_by: null,
          decision_note: null,
        },
      ],
    },
  }));

  await page.route('**/api/settings?include_internal=1', (route) => route.fulfill({
    json: {
      settings: [
        { key: 'quota.warnPercent', group: 'accounts', title: '', help: '', type: 'number', default: 85, value: 85, restart: false, stored: false, overridden: false, updated_at: null, updated_by: null },
        { key: 'dispatch.maxRunsPerMachine', group: 'dispatch', title: '', help: '', type: 'number', default: 0, value: 0, restart: false, stored: false, overridden: false, updated_at: null, updated_by: null },
        {
          key: 'dispatch.presets',
          group: 'dispatch',
          title: '',
          help: '',
          type: 'presets',
          default: {},
          value: {
            'fast-review': { tier: 'light', prefer_executor: 'codex' },
            'deep-build': { tier: 'standard', prefer_executor: 'claude' },
          },
          restart: false,
          stored: true,
          overridden: true,
          updated_at: nowIso,
          updated_by: 'owner',
        },
      ],
      deployment: [],
      wecom: { secret_set: false },
      router: { state: 'idle' },
    },
  }));

  await page.route('**/api/executors/updates', route => route.fulfill({ json: {
    policy: { enabled: false, intervalHours: 24, windowStartHour: 1, windowEndHour: 5, executors: {} },
    upstream: {}, jobs: [], active_by_key: {},
    admission: { host_block: null, unverified_by_machine: {} },
  } }));
  // The transport, authentication and initial shape come from the running service. Subsequent
  // SSE invalidations reuse the same fixture instead of racing an upstream GET with teardown.
  let machineFixture: Promise<{ machines: Record<string, any>[]; pools: Record<string, any>[] }> | undefined;
  await page.route('**/api/machines', async (route) => {
    machineFixture ??= route.fetch().then(response => response.json());
    const original = await machineFixture;
    const base = original.machines[0]!;
    const basePool = original.pools[0]!;

    const permanent = MEMBER_HOSTS.map((host, i) => ({
      ...base,
      id: host,
      uid: uid(100 + i),
      host,
      note: null,
      pool_id: null,
      lifecycle: 'active',
      references: { project_count: 3, folder_source_count: 5, sole_machine_project_count: 0 },
      active_runs: i === 0 ? 2 : i === 1 ? 1 : 0,
      unfinished_tasks: [],
      logins: i === 3
        ? [gemLogin(gemMemberIds[i]!, `${host}/gemini`, 0, 2), dshLogin]
        : [gemLogin(gemMemberIds[i]!, `${host}/gemini`, i === 0 ? 1 : 0, i === 1 ? 2 : 3)],
      node: {
        ...base.node,
        connected: i !== 3,
        platform: i === 4 ? 'darwin' : i === 0 ? 'win32' : 'linux',
        reported_runs: i === 0 ? 2 : i === 1 ? 1 : 0,
        reported_unknown: 0,
        bounded_output: 1,
        output: { unknown_sources: 0, capacity: { available_runs: 8, reserved_bytes: 0 } },
        ends: null,
        executors: {
          executors: [
            { executor: 'codex', installed: true, version: i === 0 ? 'codex-cli 0.170.0' : 'codex-cli 0.172.0', logged_in: true, update_supported: true },
            { executor: 'claude', installed: true, version: '2.1.332 (Claude Code)', logged_in: true, update_supported: true },
            { executor: 'gemini', installed: true, version: '1.5.27', logged_in: true, update_supported: true },
            { executor: 'dsh', installed: i === 3, version: 'dsh 0.2.2-rc.5', logged_in: i === 3, update_supported: false },
          ],
        },
      },
    }));

    const poolOnline = {
      ...base,
      id: 'research-worker-01',
      uid: uid(200),
      host: 'research-worker-01',
      note: null,
      pool_id: 'pool-research',
      lifecycle: 'active',
      external_id: 'inst-uuid-8f9c2a1b-4d3e-4123-9a8b-776655443322',
      active_runs: 1,
      unfinished_tasks: [],
      logins: [],
      node: {
        ...base.node,
        connected: true,
        ephemeral: true,
        reported_runs: 1,
        reported_unknown: 0,
        bounded_output: 1,
        output: { unknown_sources: 0, capacity: { available_runs: 4, reserved_bytes: 0 } },
        ends: null,
      },
    };

    const poolRetiring = [1, 2].map((n) => ({
      ...base,
      id: `research-worker-retiring-0${n}`,
      uid: uid(210 + n),
      host: `research-worker-retiring-0${n}`,
      note: null,
      pool_id: 'pool-research',
      lifecycle: 'draining',
      external_id: `inst-uuid-retire0${n}-aa11-bb22-cc33-dd4455667788`,
      active_runs: 0,
      unfinished_tasks: [],
      logins: [],
      node: {
        ...base.node,
        connected: n === 1,
        ephemeral: true,
        reported_runs: 0,
        reported_unknown: 0,
        ends: {
          material: { live: 0, live_until: null, ended_at: null, ended_why: null },
          drain_at: nowIso,
          evidence_at: null,
          left_at: null,
          left_reason: null,
          destroyed_at: null,
          destroyed_by: null,
          retained_at: null,
          retained_by: null,
          lost_rounds: 0,
        },
      },
    }));

    const poolRetained = {
      ...base,
      id: 'prod-worker-kept-01',
      uid: uid(220),
      host: 'prod-worker-kept-01',
      note: null,
      pool_id: 'pool-prod',
      lifecycle: 'retired',
      external_id: 'inst-uuid-kept-1122-3344-5566-77889900aabb',
      active_runs: 0,
      unfinished_tasks: [],
      logins: [],
      node: {
        ...base.node,
        connected: false,
        ephemeral: true,
        reported_runs: 0,
        reported_unknown: 0,
        ends: {
          material: { live: 0, live_until: null, ended_at: null, ended_why: null },
          drain_at: null,
          evidence_at: null,
          left_at: nowIso,
          left_reason: 'leave',
          destroyed_at: null,
          destroyed_by: null,
          retained_at: nowIso,
          retained_by: 'owner',
          lost_rounds: 0,
        },
      },
    };

    // 22 destroyed tombstones in Research Pool + 6 destroyed tombstones in Prod Pool = 28 total tombstones.
    const destroyedTombstones = [
      ...Array.from({ length: 22 }, (_, i) => ({ poolId: 'pool-research', prefix: 'research-dead', idx: i + 1 })),
      ...Array.from({ length: 6 }, (_, i) => ({ poolId: 'pool-prod', prefix: 'prod-dead', idx: i + 1 })),
    ].map((item, k) => ({
      ...base,
      id: `${item.prefix}-${String(item.idx).padStart(2, '0')}`,
      uid: uid(300 + k),
      host: `${item.prefix}-${String(item.idx).padStart(2, '0')}`,
      note: null,
      pool_id: item.poolId,
      lifecycle: 'retired',
      external_id: `inst-uuid-dead-${String(k + 1).padStart(2, '0')}-9988-7766-5544-33221100ffee`,
      active_runs: 0,
      unfinished_tasks: [],
      logins: [],
      node: {
        ...base.node,
        connected: false,
        ephemeral: true,
        reported_runs: 0,
        reported_unknown: 0,
        ends: {
          material: { live: 0, live_until: null, ended_at: null, ended_why: null },
          drain_at: null,
          evidence_at: null,
          left_at: nowIso,
          left_reason: 'destroyed',
          destroyed_at: nowIso,
          destroyed_by: 'owner',
          retained_at: null,
          retained_by: null,
          lost_rounds: 0,
        },
      },
    }));

    const pools = [
      {
        ...basePool,
        id: 'pool-research',
        name: POOL_NAMES[0],
        description: '用于长程研究、实验评测与批量并行验证的弹性算力池。',
        total_nodes: 1,
        online_nodes: 1,
        idle_nodes: 0,
        busy_nodes: 1,
        max_nodes: 8,
        compute: null,
        provider: null,
      },
      {
        ...basePool,
        id: 'pool-prod',
        name: POOL_NAMES[1],
        description: '按需拉起的生产工作空间构建池。',
        total_nodes: 0,
        online_nodes: 0,
        idle_nodes: 0,
        busy_nodes: 0,
        max_nodes: 4,
        compute: null,
        provider: null,
      },
    ];

    await route.fulfill({
      json: {
        machines: [...permanent, poolOnline, ...poolRetiring, poolRetained, ...destroyedTombstones],
        pools,
        invites: [],
      },
    });
  });

  await page.route('**/api/usage?**', async (route) => {
    const url = new URL(route.request().url());
    const from = url.searchParams.get('from')!;
    const offset = Number(url.searchParams.get('tz')) * 60_000;
    const projectIds = ['platform', 'console', 'mobile', 'analytics', 'docs', 'qa'];
    const projectNames: Record<string, string> = {
      platform: '平台核心',
      console: '前端控制台',
      mobile: '移动端构建',
      analytics: '数据分析',
      docs: '文档维护',
      qa: '夜间验收',
    };
    const weights = [
      [14, 10, 8, 6, 4, 3],
      [18, 12, 7, 5, 6, 4],
      [12, 15, 9, 8, 5, 3],
      [20, 14, 11, 7, 6, 5],
      [16, 11, 10, 9, 4, 6],
      [22, 16, 12, 8, 7, 5],
      [15, 13, 8, 6, 5, 4],
    ];
    const usage = weights.flatMap((dayCounts, d) => projectIds.map((project_id, j) => {
      const n = dayCounts[j]!;
      return {
        day: new Date(Date.parse(from) + offset + d * 86_400_000).toISOString().slice(0, 10),
        source: 'run',
        project_id,
        executor: ['claude', 'codex', 'gemini', 'claude', 'codex', 'gemini'][j],
        tier: j % 2 === 0 ? 'standard' : 'light',
        login_id: [codexId, claudeWarnId, claudeGatewayId, gemMemberIds[0]!, codexId, claudeWarnId][j],
        units: n,
        input: n * (6 - j) * 28_000,
        output: n * (6 - j) * 3_400,
        cache_read: n * 12_000,
        cache_write: n * 2_000,
        unpriced: 0,
        list_cost_usd: Number((n * (0.45 + j * 0.12)).toFixed(2)),
        without_usage: 0,
        duration_ms: n * 48_000,
      };
    }));
    const top_tasks = [
      { task_id: 'task-demo-1', project_id: 'platform', title: '重构多端算力调度器与熔断回归', units: 18, input: 1_940_000, output: 185_000, cache_read: 620_000, cache_write: 80_000, list_cost_usd: 14.8, unpriced: 0 },
      { task_id: 'task-demo-2', project_id: 'console', title: '控制台账号与机器单焦点全宽重塑', units: 14, input: 1_420_000, output: 142_000, cache_read: 480_000, cache_write: 60_000, list_cost_usd: 10.6, unpriced: 0 },
      { task_id: 'task-demo-3', project_id: 'mobile', title: 'iOS / Android 触屏暗色灯箱适配', units: 9, input: 860_000, output: 94_000, cache_read: 210_000, cache_write: 30_000, list_cost_usd: 6.4, unpriced: 0 },
    ];
    await route.fulfill({
      json: {
        from,
        to: url.searchParams.get('to'),
        usage,
        units: usage,
        top_tasks,
        names: { projects: projectNames, roles: {}, logins: {} },
      },
    });
  });
}

for (const [width, height] of widths) {
  for (const theme of ['light', 'dark'] as const) {
    test(`v1.3.2 Compute merged-accounts gate at ${width} × ${height} in ${theme}`, async ({ page }) => {
      const service = spawn(process.execPath, ['console/e2e/config-parity-stage.mjs'], {
        cwd: fileURLToPath(new URL('../..', import.meta.url)),
        stdio: ['pipe', 'pipe', 'inherit'],
      });
      const shot = async (filename: string) => {
        if (!process.env.TYCHO_COMPUTE_SHOTS) return;
        await page.evaluate(() => document.fonts.ready);
        await page.screenshot({ path: join(process.env.TYCHO_COMPUTE_SHOTS, filename), animations: 'disabled' });
      };
      try {
        const [line] = await once(createInterface({ input: service.stdout }), 'line');
        const stage = JSON.parse(line);
        await page.setViewportSize({ width, height });
        await page.addInitScript((mode) => localStorage.setItem('tycho.theme', mode), theme);
        await denseDirtyData(page);
        await authenticate(page, stage);
        await page.goto(stage.url + '/#/compute', { waitUntil: 'domcontentloaded' });

        // 1. Four single-focus tabs, zero 50/50 side-by-side cramming, corrected online denominator.
        const tabs = page.getByRole('tab');
        await expect(tabs).toHaveCount(4);
        await expect(page.locator('[data-slot="slot-matrix"]')).toHaveCount(0);

        const rows = page.locator('tr[data-account-key]');
        await expect(rows).toHaveCount(6);
        // 5 permanent (4 online) + 1 active pool (online) + 2 draining pool (offline) = 5/8; all 28 destroyed tombstones + 1 retained excluded.
        await expect(page.locator('[data-summary-online]')).toContainText('常驻机在线 4/5');
        await expect(page.locator('[data-summary-online]')).toContainText('池节点在线 1/3');
        await expect(page.locator('body')).not.toContainText(bareId);
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);

        await captureComputeView(page, 'accounts', theme);

        // Full-width table occupies >= 90% of its single-column content container at desktop sizes (zero 50/50 split).
        if (width >= 1440) {
          const contentBox = (await page.locator('[data-slot="v1-compute-accounts"] > div').boundingBox())!;
          const tableBox = (await rows.first().locator('xpath=ancestor::table').boundingBox())!;
          expect(tableBox.width / contentBox.width, 'Accounts table spans full content container without 50/50 cramming').toBeGreaterThanOrEqual(0.9);
          expect(tableBox.width, 'Accounts table uses generous desktop width').toBeGreaterThanOrEqual(1050);
        }

        // No duplicate P1/P2/off radio matrix in Accounts table; compact slot capsule links to Dispatch Slots.
        for (const row of await rows.all()) {
          await expect(row.getByRole('radio')).toHaveCount(0);
          await expect(row.locator('[data-slot-capsule]')).toHaveCount(1);
        }

        // Semantic quota colors: green (>40%), amber (20-40%), coral red (<20%) are genuinely distinct non-gray hues.
        const okRgb = await resolveRgb(page.locator('[data-quota-tone="success"] [data-quota-bar]').first());
        const warnRgb = await resolveRgb(page.locator('[data-quota-tone="waiting"] [data-quota-bar]').first());
        const dangerRgb = await resolveRgb(page.locator('[data-quota-tone="failed"] [data-quota-bar]').first());
        expect(chromaSpread(okRgb), `emerald bar colorful: ${okRgb}`).toBeGreaterThanOrEqual(40);
        expect(chromaSpread(warnRgb), `amber bar colorful: ${warnRgb}`).toBeGreaterThanOrEqual(40);
        expect(chromaSpread(dangerRgb), `coral red bar colorful: ${dangerRgb}`).toBeGreaterThanOrEqual(40);
        expect(new Set([okRgb.join(','), warnRgb.join(','), dangerRgb.join(',')]).size).toBe(3);

        if (width === 1920 && theme === 'light') await shot('1920-accounts-fullwidth-after.png');
        if (width === 390 && theme === 'light') await shot('390-mobile-compute-after.png');

        // 2. Expand 7-endpoint merged account into full-width colSpan sub-row grid with unbroken hostnames.
        const mergedRow = rows.filter({ hasText: 'operator@example.com' });
        await mergedRow.locator('[data-members-toggle]').click();
        const subrow = page.locator('tr.compute-members-subrow');
        await expect(subrow).toBeVisible();
        await expect(subrow.locator('td')).toHaveAttribute('colspan', '8');
        await expect(subrow.locator('[data-member-card]')).toHaveCount(7);
        if (width >= 1440) {
          const tableBox = (await rows.first().locator('xpath=ancestor::table').boundingBox())!;
          const subBox = (await subrow.boundingBox())!;
          expect(subBox.width, 'Members subrow spans full table width').toBeGreaterThanOrEqual(tableBox.width * 0.95);
          for (const nameEl of await subrow.locator('[data-member-name]').all()) {
            const box = (await nameEl.boundingBox())!;
            expect(box.height, 'Machine name must never wrap across broken lines').toBeLessThanOrEqual(26);
            if (width >= 1920) {
              expect(await nameEl.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
            }
          }
        }
        if (width === 1920 && theme === 'light') {
          await shot('1920-accounts-members-subrow-after.png');
          await shot('1920-accounts-regression-check.png');
        }
        if (width === 1920 && theme === 'dark') await shot('1920-dark-compute-after.png');

        // 3. Account detail inspector single editing surface + optimistic rollback on 500 error.
        await rows.filter({ hasText: '主力 Codex' }).getByRole('button', { name: '主力 Codex', exact: true }).click();
        const inspector = page.locator('[data-slot="sheet"][role="dialog"]');
        await expect(inspector).toBeVisible();
        const slotGroup = inspector.getByRole('radiogroup').first();
        const initialName = await slotGroup.locator(':checked').getAttribute('aria-label');
        let finish!: () => void;
        const release = new Promise<void>((resolve) => { finish = resolve; });
        await page.route('**/api/dispatch/slots', async (route) => {
          await release;
          await route.fulfill({ status: 500, json: { error: '保存失败，请重试' } });
        });
        const offRadio = slotGroup.getByRole('radio', { name: 'off', exact: true });
        await offRadio.click();
        try {
          await expect(offRadio).toBeChecked();
        } finally {
          finish();
        }
        await expect(inspector.getByRole('alert')).toBeVisible();
        await expect(slotGroup.getByRole('radio', { name: initialName!, exact: true })).toBeChecked();
        await page.unroute('**/api/dispatch/slots');
        await page.keyboard.press('Escape');
        await expect(inspector).toHaveCount(0);

        // 4. Dispatch Slots tab: full-width orchestration, 3-lane strip, pending proposal, dirty-draft leave guard.
        await page.getByRole('link', { name: '编辑调度槽位' }).click();
        await expect(page).toHaveURL(/edit=slots/);
        await expect(page.locator('.compute-slot-strip')).toBeHidden();
        await page.getByText('按槽位查看账号', { exact: true }).click();
        await expect(page.locator('.compute-slot-strip')).toBeVisible();
        await page.getByText('按槽位查看账号', { exact: true }).click();
        await expect(page.locator('[data-slot="v1-compute-proposals"]')).toContainText('标准档将主力 Codex 设为首选');
        await expect(page.locator('[data-slot="v1-compute-presets"]')).toHaveCount(0);
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
        if ((width === 1440 || width === 1920) && theme === 'light') await shot(width + '-account-slots.png');

        const policy = page.getByRole('radiogroup', { name: '主力 Codex standard' });
        const change = policy.getByRole('radio', { name: '后备' });
        await change.click();
        await tabs.filter({ hasText: '机器节点' }).click();
        const confirm = page.locator('dialog[open]');
        await confirm.getByRole('button', { name: '取消' }).click();
        await expect(change).toBeChecked();
        await tabs.filter({ hasText: '机器节点' }).click();
        await confirm.getByRole('button').last().click();

        // 5. Machine Nodes tab: full-width permanent machines console, zero pools cramped alongside, corrected count.
        await expect(page).toHaveURL(/tab=machines/);
        await expect(page.locator('[data-machine-id]')).toHaveCount(5);
        await expect(page.locator('[data-pool-id]')).toHaveCount(0);
        await expect(page.locator('body')).not.toContainText(bareId);
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
        const matrix = page.getByRole('table', { name: '机器与执行器版本' });
        await expect(matrix.getByRole('button', { name: '升级落后节点（1）' })).toBeEnabled();
        if ((width === 1440 || width === 1920) && theme === 'light') {
          await shot(width + '-machines.png');
          await matrix.getByRole('button', { name: '升级落后节点（1）' }).click();
          await expect(page.getByRole('dialog')).toContainText('WS-OFFICE-ALPHA');
          await expect(page.getByRole('dialog')).toContainText('0.172.0');
          await expect(page.getByRole('dialog')).not.toContainText('devubuntu-node');
          await shot(width + '-update-scope.png');
          const writes: unknown[] = [];
          await page.route('**/api/executors/updates/run', route => {
            writes.push(route.request().postDataJSON());
            return route.fulfill({ json: { queued: [{}] } });
          });
          await page.getByRole('dialog').getByRole('button', { name: '确认升级' }).click();
          await expect(page.getByRole('status').filter({ hasText: '已提交 1 个升级任务' })).toBeVisible();
          expect(writes).toEqual([{
            executor: 'codex', machine_ids: ['WS-OFFICE-ALPHA'], outdated_only: true,
            target_version: '0.172.0', approvals: [[uid(100), 'codex-cli 0.170.0', null]],
          }]);
          let savedPolicy = { enabled: false, intervalHours: 24, windowStartHour: 1, windowEndHour: 5, executors: {} };
          await page.route('**/api/executors/updates', route => route.fulfill({ json: {
            policy: savedPolicy, upstream: {}, jobs: [], active_by_key: {},
          } }));
          await page.route('**/api/executors/updates/policy', route => {
            savedPolicy = route.request().postDataJSON();
            return route.fulfill({ json: { policy: savedPolicy } });
          });
          const fleet = page.locator('[data-slot="v1-executor-fleet"]');
          await fleet.locator('summary').click();
          const autoCodex = fleet.getByRole('checkbox', { name: '自动更新 Codex' });
          await autoCodex.click();
          await expect(autoCodex).toBeChecked();
          await expect.poll(() => savedPolicy).toEqual({
            enabled: false, intervalHours: 24, windowStartHour: 1, windowEndHour: 5, executors: { codex: true },
          });
          await expect(fleet.getByRole('checkbox', { name: '自动更新 DSH' })).toBeDisabled();

        }

        // 6. Compute Pools tab: 28 destroyed tombstones collapsed by default, zero raw UUID prefix noise on scan rows.
        await tabs.filter({ hasText: '算力池' }).click();
        await expect(page).toHaveURL(/tab=pools/);
        await expect(page.locator('[data-pool-id]')).toHaveCount(2);
        await expect(page.locator('[data-pools-online-summary]')).toContainText('1/3');
        await expect(page.locator('[data-pool-id="pool-research"] [data-pool-online-ratio]')).toContainText('1/3');
        await expect(page.locator('[data-pool-id="pool-prod"] [data-pool-online-ratio]')).toContainText('0/0');
        const disclosures = page.locator('[data-slot="pool-destroyed-history"]');
        await expect(disclosures).toHaveCount(2);
        for (const d of await disclosures.all()) {
          expect(await d.evaluate((el) => (el as HTMLDetailsElement).open)).toBe(false);
        }
        await expect(page.locator('[data-pool-id="pool-research"]')).toContainText('历史实例（22）');
        await expect(page.locator('[data-pool-id="pool-prod"]')).toContainText('历史实例（7）');
        await expect(page.locator('[data-slot="v1-compute-pools"]')).not.toContainText('inst-uuid-', { useInnerText: true });
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
        if (width === 1920 && theme === 'light') await shot('1920-pools-clean-collapsed-after.png');

        // Expanding destroyed history reveals tombstones cleanly.
        await page.locator('[data-pool-id="pool-research"] [data-slot="pool-destroyed-history"] summary').click();
        await expect(page.locator('[data-pool-id="pool-research"] [data-pool-node-destroyed="true"]')).toHaveCount(22);

        // 7. Usage & Performance tab: full-width 6-hue OKLCH categorical charts.
        await tabs.filter({ hasText: '用量与性能' }).click();
        await expect(page).toHaveURL(/tab=usage/);
        const columns = page.locator('[data-day]');
        await expect(columns).toHaveCount(7);
        const swatches = page.locator('[data-series-swatch]');
        await expect(swatches).toHaveCount(6);
        const seriesRgbs = await Promise.all((await swatches.all()).map((s) => resolveRgb(s)));
        expect(new Set(seriesRgbs.map((c) => c.join(','))).size, '6 distinct categorical chart hues').toBe(6);
        for (const rgb of seriesRgbs) {
          expect(chromaSpread(rgb), `series hue must be colorful, not grayscale: ${rgb}`).toBeGreaterThanOrEqual(35);
        }
        for (const column of await columns.all()) {
          const col = (await column.boundingBox())!;
          const bar = (await column.locator(':scope > div').boundingBox())!;
          expect(bar.width).toBeGreaterThanOrEqual(width < 768 ? 12 : 24);
          expect(bar.width).toBeLessThanOrEqual(116);
          expect(bar.width / col.width).toBeGreaterThanOrEqual(0.42);
          expect(col.height).toBeGreaterThanOrEqual(180);
          expect(col.height).toBeLessThanOrEqual(320);
        }
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
        if (width === 1920 && theme === 'light') await shot('1920-usage-multicolor-charts-after.png');
      } finally {
        await page.close();
        if (service.exitCode === null) {
          const ended = once(service, 'exit');
          service.stdin.end();
          await ended;
        }
      }
    });
  }
}

async function assertAccountsRowGeometry(page: Page, viewportWidth: number) {
  const report = await page.evaluate((vw) => {
    const overlaps = (a: DOMRect, b: DOMRect) =>
      Math.min(a.right, b.right) > Math.max(a.left, b.left) + 0.5 &&
      Math.min(a.bottom, b.bottom) > Math.max(a.top, b.top) + 0.5;

    const hitCheck = (el: Element, label: string, errors: string[]) => {
      el.scrollIntoView({ block: 'center', inline: 'nearest' });
      const r = el.getBoundingClientRect();
      if (r.width < 6 || r.height < 6) {
        errors.push(`${label}: degenerate rect ${Math.round(r.width)}x${Math.round(r.height)}`);
        return;
      }
      const midY = (r.top + r.bottom) / 2;
      const probes: Array<[string, number, number]> = [
        ['left+2', r.left + 2, midY],
        ['center', (r.left + r.right) / 2, midY],
        ['right-2', r.right - 2, midY],
      ];
      for (const [edge, x, y] of probes) {
        const hit = document.elementFromPoint(x, y);
        if (!hit || !el.contains(hit)) {
          const got = hit
            ? `${hit.tagName.toLowerCase()}${hit.className && typeof hit.className === 'string' ? '.' + hit.className.trim().split(/\s+/).slice(0, 2).join('.') : ''}`
            : 'null';
          errors.push(`${label} [${edge} @ ${Math.round(x)},${Math.round(y)}] hit ${got} instead of self`);
        }
      }
    };

    const errors: string[] = [];
    if (document.documentElement.scrollWidth > vw) {
      errors.push(`page horizontal overflow: scrollWidth=${document.documentElement.scrollWidth} > ${vw}`);
    }
    const tableWrap = document.querySelector<HTMLElement>('.compute-account-table');
    if (!tableWrap) {
      errors.push('missing .compute-account-table');
      return { errors, rowCount: 0 };
    }
    if (tableWrap.scrollWidth > tableWrap.clientWidth) {
      errors.push(`.compute-account-table internal overflow: scrollWidth=${tableWrap.scrollWidth} > clientWidth=${tableWrap.clientWidth}`);
    }

    const rows = Array.from(tableWrap.querySelectorAll<HTMLTableRowElement>('tr[data-account-key]'));
    for (const row of rows) {
      const key = row.dataset.accountKey ?? 'unknown';
      const meters = row.querySelectorAll<HTMLElement>('[data-quota-meter]');
      if (meters.length >= 2) {
        const pct5h = meters[0]!.querySelector<HTMLElement>(':scope > div:first-child > span');
        const bar7d = meters[1]!.querySelector<HTMLElement>('[data-quota-bar]');
        if (pct5h && bar7d && overlaps(pct5h.getBoundingClientRect(), bar7d.getBoundingClientRect())) {
          errors.push(`${key}: 5h percentage overlaps 7d quota bar`);
        }
      }

      const capsule = row.querySelector<HTMLElement>('[data-slot-capsule]');
      const limitCtrl = row.querySelector<HTMLElement>('[data-members-toggle], .compute-cap-stepper');
      const statusBadge = row.querySelector<HTMLElement>('td[data-label="状态"] > div > :first-child');

      if (capsule && limitCtrl) {
        if (overlaps(capsule.getBoundingClientRect(), limitCtrl.getBoundingClientRect())) {
          errors.push(`${key}: slot capsule overlaps limit control`);
        }
        hitCheck(capsule, `${key}:slot-capsule`, errors);
        if (limitCtrl.matches('[data-members-toggle]')) {
          hitCheck(limitCtrl, `${key}:members-toggle`, errors);
        } else {
          for (const btn of limitCtrl.querySelectorAll<HTMLButtonElement>('button.compute-cap-step')) {
            hitCheck(btn, `${key}:stepper-btn(${btn.textContent?.trim()})`, errors);
          }
        }
      }

      if (limitCtrl && statusBadge) {
        if (overlaps(limitCtrl.getBoundingClientRect(), statusBadge.getBoundingClientRect())) {
          errors.push(`${key}: limit control overlaps status badge`);
        }
        hitCheck(statusBadge, `${key}:status-badge`, errors);
      }
    }

    return { errors, rowCount: rows.length };
  }, viewportWidth);

  expect(report.rowCount).toBe(6);
  expect(report.errors, `Account geometry violations at ${viewportWidth}px`).toEqual([]);
}

for (const width of [1060, 1100] as const) {
  test(`v1.3.2 P1-1 critical desktop width ${width} × 1000 has zero overlap, zero internal overflow and exact edge hit-testing`, async ({ page }) => {
    const service = spawn(process.execPath, ['console/e2e/config-parity-stage.mjs'], {
      cwd: fileURLToPath(new URL('../..', import.meta.url)),
      stdio: ['pipe', 'pipe', 'inherit'],
    });
    try {
      const [line] = await once(createInterface({ input: service.stdout }), 'line');
      const stage = JSON.parse(line);
      await page.setViewportSize({ width, height: 1000 });
      await page.addInitScript(() => localStorage.setItem('tycho.theme', 'light'));
      await denseDirtyData(page);
      await authenticate(page, stage);
      await page.goto(stage.url + '/#/compute', { waitUntil: 'domcontentloaded' });

      const rows = page.locator('tr[data-account-key]');
      await expect(rows).toHaveCount(6);
      await rows.filter({ hasText: 'operator@example.com' }).locator('[data-members-toggle]').click();
      const subrow = page.locator('tr.compute-members-subrow');
      await expect(subrow.locator('[data-member-card]')).toHaveCount(7);

      await assertAccountsRowGeometry(page, width);

      // All 7 member cards keep unbroken full hostnames without overlapping their steppers.
      const memberErrors = await subrow.evaluate((el) => {
        const errs: string[] = [];
        const overlaps = (a: DOMRect, b: DOMRect) =>
          Math.min(a.right, b.right) > Math.max(a.left, b.left) + 0.5 &&
          Math.min(a.bottom, b.bottom) > Math.max(a.top, b.top) + 0.5;
        for (const card of el.querySelectorAll<HTMLElement>('[data-member-card]')) {
          const name = card.querySelector<HTMLElement>('[data-member-name]');
          const stepper = card.querySelector<HTMLElement>('.compute-cap-stepper');
          if (!name || !stepper) {
            errs.push(`card ${card.dataset.memberCard}: missing name or stepper`);
            continue;
          }
          if (name.scrollWidth > name.clientWidth) {
            errs.push(`member "${name.textContent?.trim()}" truncated: ${name.scrollWidth} > ${name.clientWidth}`);
          }
          if (overlaps(name.getBoundingClientRect(), stepper.getBoundingClientRect())) {
            errs.push(`member "${name.textContent?.trim()}" overlaps stepper`);
          }
        }
        return errs;
      });
      expect(memberErrors).toEqual([]);

      if (process.env.TYCHO_COMPUTE_SHOTS) {
        await page.evaluate((vw) => {
          const scroller = document.querySelector<HTMLElement>('[data-slot="v1-compute-accounts"]');
          if (vw === 1060) {
            const merged = document.querySelector<HTMLElement>('tr[data-account-key]:has([data-members-toggle][aria-expanded="true"])');
            merged?.scrollIntoView({ block: 'center' });
          } else {
            scroller?.scrollTo(0, 0);
          }
          return document.fonts.ready;
        }, width);
        await page.screenshot({
          path: join(process.env.TYCHO_COMPUTE_SHOTS, `${width}-accounts-fixed.png`),
          animations: 'disabled',
        });
      }
    } finally {
      await page.close();
      if (service.exitCode === null) {
        const ended = once(service, 'exit');
        service.stdin.end();
        await ended;
      }
    }
  });
}

test('v1.3.2 P1-1/P1-2/P1-3 mobile dark coarse-pointer + minFont=20 keeps zero overlap, full 7 member names and >=40x40px steppers', async () => {
  const service = spawn(process.execPath, ['console/e2e/config-parity-stage.mjs'], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const browser = await chromium.launch({
    args: ['--blink-settings=minimumFontSize=20'],
  });
  try {
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
    });
    const page = await context.newPage();
    const [line] = await once(createInterface({ input: service.stdout }), 'line');
    const stage = JSON.parse(line);
    await page.addInitScript(() => localStorage.setItem('tycho.theme', 'dark'));
    await denseDirtyData(page);

    const capPuts: Array<{ url: string; body: unknown }> = [];
    await page.route('**/api/logins/*/max-runs', async (route) => {
      const body = route.request().postDataJSON();
      const loginId = decodeURIComponent(new URL(route.request().url()).pathname.split('/')[3]!);
      capPuts.push({ url: route.request().url(), body });
      await route.fulfill({ json: { login_id: loginId, max_runs: body.max_runs } });
    });

    await authenticate(page, stage);
    await page.goto(stage.url + '/#/compute', { waitUntil: 'domcontentloaded' });

    const rows = page.locator('tr[data-account-key]');
    await expect(rows).toHaveCount(6);

    // Prove real coarse pointer and minimumFontSize=20 are active.
    const envCheck = await page.evaluate(() => ({
      coarse: window.matchMedia('(pointer: coarse)').matches,
      cellFontPx: parseFloat(getComputedStyle(document.querySelector('tr[data-account-key] td')!).fontSize),
    }));
    expect(envCheck.coarse, 'real pointer: coarse media query active').toBe(true);
    expect(envCheck.cellFontPx, 'minimumFontSize=20 enforced by Blink').toBeGreaterThanOrEqual(20);

    // Expand 7-endpoint merged account.
    await rows.filter({ hasText: 'operator@example.com' }).locator('[data-members-toggle]').click();
    const subrow = page.locator('tr.compute-members-subrow');
    await expect(subrow.locator('[data-member-card]')).toHaveCount(7);

    // P1-1: Zero collision, zero internal horizontal overflow, exact edge elementFromPoint hits.
    await assertAccountsRowGeometry(page, 390);

    // P1-2 & P1-3: Full untruncated names on all 7 member cards, stepper wrapped onto second row,
    // and every concurrency stepper -/+ button >= 40x40px across account rows and 7 member cards.
    const memberAndTouchReport = await page.evaluate(() => {
      const errors: string[] = [];
      const overlaps = (a: DOMRect, b: DOMRect) =>
        Math.min(a.right, b.right) > Math.max(a.left, b.left) + 0.5 &&
        Math.min(a.bottom, b.bottom) > Math.max(a.top, b.top) + 0.5;

      const cards = Array.from(document.querySelectorAll<HTMLElement>('tr.compute-members-subrow [data-member-card]'));
      const names: string[] = [];
      for (const card of cards) {
        const nameEl = card.querySelector<HTMLElement>('[data-member-name]');
        const stepper = card.querySelector<HTMLElement>('.compute-cap-stepper');
        if (!nameEl || !stepper) {
          errors.push(`card ${card.dataset.memberCard}: missing name or stepper`);
          continue;
        }
        const text = nameEl.textContent?.trim() ?? '';
        names.push(text);
        if (nameEl.scrollWidth > nameEl.clientWidth) {
          errors.push(`P1-2 truncated member name "${text}": scrollWidth=${nameEl.scrollWidth} > clientWidth=${nameEl.clientWidth}`);
        }
        const nameRect = nameEl.getBoundingClientRect();
        const stepperRect = stepper.getBoundingClientRect();
        if (overlaps(nameRect, stepperRect)) {
          errors.push(`P1-2 overlap between member name "${text}" and stepper`);
        }
        if (stepperRect.top < nameRect.bottom - 1) {
          errors.push(`P1-2 stepper for "${text}" did not wrap below member identity (stepper.top=${Math.round(stepperRect.top)} < name.bottom=${Math.round(nameRect.bottom)})`);
        }
      }

      const stepButtons = Array.from(document.querySelectorAll<HTMLButtonElement>('.compute-account-table button.compute-cap-step'));
      for (const btn of stepButtons) {
        const r = btn.getBoundingClientRect();
        const label = btn.getAttribute('aria-label') ?? btn.textContent?.trim() ?? 'step';
        if (r.width < 40 || r.height < 40) {
          errors.push(`P1-3 touch target too small for "${label}": ${Math.round(r.width)}x${Math.round(r.height)} < 40x40`);
        }
      }

      // Verify adjacent controls inside every stepper (-, input, +) do not overlap each other.
      for (const stepper of document.querySelectorAll<HTMLElement>('.compute-account-table .compute-cap-stepper')) {
        const kids = Array.from(stepper.children) as HTMLElement[];
        for (let i = 0; i < kids.length; i++) {
          for (let j = i + 1; j < kids.length; j++) {
            if (overlaps(kids[i]!.getBoundingClientRect(), kids[j]!.getBoundingClientRect())) {
              errors.push(`P1-3 stepper children overlap inside ${stepper.textContent?.trim()}`);
            }
          }
        }
      }

      return { errors, names, stepButtonCount: stepButtons.length };
    });

    expect(memberAndTouchReport.names).toEqual([...MEMBER_HOSTS, ...POOL_NAMES]);
    expect(memberAndTouchReport.stepButtonCount).toBe((5 + 7) * 2);
    expect(memberAndTouchReport.errors).toEqual([]);

    // Verify stepper on expanded member card is genuinely clickable and issues PUT.
    const firstMemberPlus = subrow
      .locator('[data-member-card]')
      .filter({ hasText: 'WS-OFFICE-ALPHA' })
      .getByRole('button', { name: '增加 WS-OFFICE-ALPHA 并发上限' });
    await firstMemberPlus.click();
    await expect.poll(() => capPuts.length).toBeGreaterThanOrEqual(1);
    expect(capPuts[0]!.body).toEqual({ max_runs: 4 });

    if (process.env.TYCHO_COMPUTE_SHOTS) {
      // Frame operator@example.com controls + expanded 7-member cards (showing P1-1, P1-2, P1-3 together).
      await page.evaluate(() => {
        const merged = document.querySelector<HTMLElement>('tr[data-account-key]:has([data-members-toggle][aria-expanded="true"])');
        const scroller = document.querySelector<HTMLElement>('[data-slot="v1-compute-accounts"]');
        if (merged && scroller) {
          const offset = merged.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;
          scroller.scrollTo(0, Math.max(0, offset + 120));
        }
        return document.fonts.ready;
      });
      await page.screenshot({
        path: join(process.env.TYCHO_COMPUTE_SHOTS, '390-dark-minfont20-fixed.png'),
        animations: 'disabled',
      });
    }

    await page.getByRole('tab', { name: '机器节点' }).click();
    const offline = page.locator('[data-machine-id]').filter({ hasText: MEMBER_HOSTS[3] });
    await expect(offline.getByRole('button', { name: '单独退役' })).toBeVisible();
    const heading = offline.locator(':scope > div').first();
    expect(await heading.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  } finally {
    await browser.close();
    if (service.exitCode === null) {
      const ended = once(service, 'exit');
      service.stdin.end();
      await ended;
    }
  }
});

test('organization-only members keep separate grants, slots and runs across account views', async () => {
  const browser = await chromium.launch({ args: ['--blink-settings=minimumFontSize=20'] });
  const host = spawn(process.execPath, ['console/e2e/organization-stage.mjs'], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)), stdio: ['pipe', 'pipe', 'inherit'],
  });
  const closed = once(host, 'close');
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' });
    const { value } = await createInterface({ input: host.stdout })[Symbol.asyncIterator]().next();
    const stage = JSON.parse(value!);
    await authenticate(page, stage);
    const data = await (await page.request.get(stage.url + '/api/accounts')).json();
    expect(data.logical_accounts.map((a: { member_login_ids: string[]; identity_verified: boolean }) =>
      [a.member_login_ids, a.identity_verified])).toEqual([[['t1'], false], [[stage.local], false]]);
    expect(data.router_subscriptions).toEqual([]);
    expect(data.logical_accounts.map((row: { quota_group: number }) => row.quota_group)).toEqual([0, 0]);
    await page.goto(stage.url + '/#/compute');
    const rows = page.locator('[data-account-key]');
    await expect(rows).toHaveCount(2);
    const trigger = page.locator('[data-slot="account-quota-trigger"]:visible').first();
    await trigger.click();
    const dialog = page.getByRole('dialog', { name: '账号与额度' });
    await expect(dialog).toContainText('2 个登录待确认');
    await expect(trigger).not.toHaveAccessibleName(/Claude\(2\)/);
    await expect(dialog.getByText('共享额度')).toHaveCount(2);
    await expect(rows.filter({ hasText: stage.name })).toContainText('自动派发已停用');
    await expect(dialog).toContainText('自动派发已停用');
    const entries = dialog.locator('.quota-account');
    await expect(entries).toHaveCount(2);
    for (const [name, slot] of [[stage.name, '停用'], ['乙组 · 本机登录', 'P2']]) {
      const row = rows.filter({ hasText: name });
      const item = entries.filter({ hasText: name });
      for (const surface of [row, item]) {
        for (const text of ['身份待确认', slot, '63%', '22%']) await expect(surface).toContainText(text);
      }
      await expect(item.getByRole('link', { name, exact: true })).toBeVisible();
      const gap = await item.locator('[data-slot="quota-provider"]').evaluate(el =>
        el.nextElementSibling!.getBoundingClientRect().left - el.getBoundingClientRect().right);
      expect(gap).toBeGreaterThan(0);
    }
    await expect(entries.filter({ hasText: '乙组' })).toContainText('在跑 1 轮');
    await expect(entries.filter({ hasText: stage.name })).not.toContainText('在跑');
    const adjust = dialog.getByRole('link', { name: '调槽位' });
    await adjust.focus();
    await expect(adjust).toBeFocused();
    await captureComputeView(page, 'quota', 'focus');
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/edit=slots/);
    await expect(rows.filter({ hasText: stage.name }).locator('[type=radio]:checked')).toHaveAccessibleName('停用');
    await expect(rows.filter({ hasText: '乙组' }).locator('[type=radio]:checked')).toHaveAccessibleName('后备');
    const change = rows.filter({ hasText: stage.name }).getByRole('radio', { name: '首选' });
    await change.focus();
    await page.keyboard.press('Space');
    await expect(change).toBeChecked();
    await page.getByRole('button', { name: '应用 1 项更改' }).click();
    await expect(page.getByText('调度设置已生效。')).toBeVisible();
    await trigger.click();
    const changed = entries.filter({ hasText: stage.name });
    await expect(changed).toContainText('标准 P1');
    await expect(changed).toContainText('轻量 停用');
    await expect(changed).not.toContainText('自动派发已停用');
    await captureComputeView(page, 'readback', 'light');
    await page.keyboard.press('Escape');
    await expect(trigger).toBeFocused();
    await page.goto(stage.url + '/#/agents/' + stage.projectId + '/settings?section=dispatch');
    for (const [name, checked] of [[stage.name, false], ['乙组 · 本机登录', true]] as const) {
      const group = page.locator('details').filter({ has: page.locator('summary').filter({ hasText: name }) });
      await expect(group.locator('summary')).toContainText('身份待确认');
      await group.locator('summary').click();
      await expect(group.getByRole('checkbox')).toBeChecked({ checked });
    }
  } finally {
    await browser.close();
    host.stdin.end();
    await closed;
  }
});

for (const [width, height, theme] of [[390, 844, 'light'], [390, 844, 'dark'], [1024, 768, 'light'], [1920, 1080, 'dark']] as const) {
  test('shared quota and long names at ' + width + ' ' + theme, async ({ browser }) => {
    const host = spawn(process.execPath, ['console/e2e/organization-stage.mjs', '--dense'], {
      cwd: fileURLToPath(new URL('../..', import.meta.url)), stdio: ['pipe', 'pipe', 'inherit'],
    });
    const closed = once(host, 'close');
    const page = await browser.newPage({ viewport: { width, height }, hasTouch: width === 390, colorScheme: theme, locale: 'zh-CN' });
    try {
      const [line] = await once(createInterface({ input: host.stdout }), 'line');
      const stage = JSON.parse(line);
      await authenticate(page, stage);
      await page.addInitScript(mode => localStorage.setItem('tycho.theme', mode), theme);
      const gets: string[] = [];
      page.on('request', r => {
        const path = new URL(r.url()).pathname;
        if (r.method() === 'GET' && ['/api/accounts','/api/machines','/api/quota'].includes(path)) gets.push(path);
      });
      await page.goto(stage.url + '/#/compute');
      const rows = page.locator('tr[data-account-key]');
      await expect(rows).toHaveCount(32);
      await expect(page.locator('.compute-summary')).toContainText('已核实 30 个账号');
      const trigger = page.locator('[data-slot="account-quota-trigger"]:visible').first();
      await trigger.click();
      const dialog = page.getByRole('dialog', { name: '账号与额度' });
      await expect(dialog.locator('.quota-account')).toHaveCount(32);
      await expect(dialog.getByText('共享额度')).toHaveCount(2);
      await expect(dialog).toContainText('在跑 1 轮');
      expect(gets).not.toContain('/api/quota');
      console.log('account-view reads', width, theme, JSON.stringify(gets));
      const list = dialog.locator('[data-slot="quota-list"]');
      expect(await list.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
      await captureComputeView(page, 'quota', theme);
      await list.evaluate(el => { el.scrollTop = el.scrollHeight / 2; });
      expect(await list.evaluate(el => el.scrollTop)).toBeGreaterThan(0);
      const last = list.locator('.quota-account').last().getByRole('link');
      await last.focus();
      await expect(last).toBeInViewport();
      await captureComputeView(page, 'quota-end', theme);
      await page.keyboard.press('Escape');
      await expect(dialog).toHaveCount(0);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    } finally {
      await page.close();
      host.stdin.end();
      await closed;
    }
  });
}
