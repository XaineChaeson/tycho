// Keep version-blocked tasks actionable without turning a stale machine name into authority.
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { expect, test, type Locator } from '@playwright/test';

test('node version waits, exact destinations, restrictions and recovery', async ({ browser }) => {
  const child = spawn(process.execPath, ['tests/console-stage.ts'], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
    env: { ...process.env, TYCHO_WAVE2_STAGE: '1', TYCHO_WAIT_STAGE: '1' }, stdio: ['pipe', 'pipe', 'inherit'],
  });
  try {
    let stage: { url: string; login: string; wave2: { chatId: string; cardId: string } } | undefined;
    for await (const line of createInterface({ input: child.stdout })) {
      if (line.startsWith('{')) { stage = JSON.parse(line); break; }
    }
    if (!stage) throw new Error('隔离服务未就绪');
    const { chatId, cardId } = stage.wave2;
    const page = await browser.newPage({ baseURL: stage.url, timezoneId: 'Asia/Shanghai',
      viewport: { width: 1920, height: 1080 }, colorScheme: 'light', reducedMotion: 'reduce' });
    let mode = 'blocked';
    const reads = { list: 0, machines: 0, detail: 0, writes: 0 };
    const shot = async (name: string) => {
      if (process.env.TYCHO_VERSION_SHOTS) await page.screenshot({ path: join(process.env.TYCHO_VERSION_SHOTS, name + '.png'), animations: 'disabled' });
    };
    page.on('request', req => {
      if (req.method() !== 'GET' && /\/api\/(tasks|machines|projects)\//.test(req.url())) reads.writes++;
    });
    const queued = (i: number) => ({
      state: mode === 'recovered' ? 'running' : 'queued', reason: null, wake_at: null,
      login_id: i === 2 ? 'locked' : null, source: i === 1 ? { pinned: {kind: 'folder'} } : null,
      machine_id: i === 4 ? 'edge-b' : null, resumable: i === 3, latest_run: null,
      waiting: mode === 'recovered' ? null : {full: [], rest: null, no_machine: [], outdated: [i < 3 ? 'edge-a' : 'edge-b']},
    });
    await page.route('**/api/machines', async route => {
      reads.machines++;
      if (mode === 'denied') return route.fulfill({status:403,json:{error:'token=secret'}});
      const response = await route.fetch(), data = await response.json();
      data.host_version = mode === 'legacy' ? undefined : '1.7.2';
      data.machines = ['edge-a', 'edge-b'].map((id, i) => ({
        id, host:id, uid: (mode === 'replaced' ? 'new-' : 'registered-') + id, note:null, logins:[], active_runs:i ? 0 : 2,
        node:{ connected:true, ephemeral:false, auto_update:mode === 'legacy' ? undefined : !i, reported_runs:i ? 0 : 2, reported_unknown:0,
          release_check: !i && mode === 'blocked' ? 'ticket-a' : undefined,
          release:mode === 'legacy' ? null : {version: i ? '1.6.9' : '1.7.1', upgrade: i
            ? {target:'1.7.2',state:'failed',detail:'Error: /private token=secret'}
            : {target:'1.7.2',state:'waiting',detail:'待本机核实后换到 1.7.2', sample:{at:'2032-01-02T00:30:00Z', workers:2,
              worker_gate:'receipt', unknown:0, unowned:0, leads:0, rescan:0, commands:0, sign_ins:0}}}},
      }));
      await route.fulfill({response,json:data});
    });
    await page.route('**/api/tasks?top=1', async route => {
      reads.list++;
      const response = await route.fetch(), listing = await response.json();
      const original = listing.tasks.find((t: {id:string}) => t.id === cardId);
      Object.assign(original, queued(0), { summary:{leaf:true,dot:queued(0).state} });
      for (const [i, title] of ['校验归档工作目录', '重算统计记录', '续核导入进度', '整理月度交接说明',
        '汇总日报', '复核请求样本', '检查离线报表', '核对值班名单'].entries()) {
        const props = i < 4 ? queued(i + 1) : {state:'running', waiting:null};
        listing.tasks.push({...original, id:'demo-'+i, title, ...props, summary:{leaf:true,dot:props.state}});
      }
      await route.fulfill({response,json:listing});
    });
    await page.route('**/api/tasks/' + cardId, async route => {
      reads.detail++;
      if (mode === 'expired') return route.fulfill({status:403,json:{error:'token=secret'}});
      const response = await route.fetch(), data = await response.json();
      Object.assign(data.task, queued(0));
      await route.fulfill({response,json:data});
    });
    await page.addInitScript(() => {
      const Native = window.EventSource;
      window.EventSource = class extends Native {
        constructor(url: string | URL, init?: EventSourceInit) {
          super(url, init);
          window.addEventListener('fixture-changed', () => {
            if (this.readyState === Native.OPEN) this.dispatchEvent(new MessageEvent('changed', { data: '{"domain":"tasks"}' }));
          });
        }
      };
    });
    await page.goto(stage.login);
    await page.getByRole('button', {name:'进入'}).click();
    await expect(page.getByRole('heading', {name:'派发态势',exact:true})).toBeVisible();
    const chat = '/#/agents/' + chatId + '/chat';
    await page.goto(chat);
    const rail = page.locator('[data-slot=v1-chat-companion]');
    const receipt = page.locator('[data-slot=v1-chat-receipt-cards]').filter({has:page.locator('[data-task-open="'+cardId+'"]')});
    const item = rail.locator('[data-slot=v1-companion-work-item]').filter({has:page.locator('[data-task-open="'+cardId+'"]')});
    await expect(rail.locator('[data-task-open]')).toHaveCount(9);
    await expect(receipt).toBeVisible();
    await page.evaluate(()=>document.fonts.ready);
    await expect(item).toContainText('1.7.1 → 1.7.2');
    await shot('nine');
    await expect(rail.getByText('等待节点升级', {exact:true})).toHaveCount(5);
    await expect(receipt).toContainText('等待节点升级');
    await expect(rail.getByText(/执行中 ·/)).toHaveCount(4);
    await expect(rail).not.toContainText('secret');
    await expect(item).toContainText('命令收讫待核实 · 执行中 2');
    await expect(rail.getByRole('link',{name:/edge-a/})).toHaveCount(3);
    await expect(rail.getByRole('link',{name:/edge-b/})).toHaveCount(2);
    await expect(rail).toContainText('固定目录');
    await expect(rail).toContainText('指定登录');
    await expect(rail).toContainText('原会话');
    await expect(rail).toContainText('已固定机器');
    await expect(rail.getByRole('button',{name:'拟改派请求'})).toHaveCount(1);
    expect(reads.detail).toBe(0);
    console.log('nine ready', reads);
    await item.locator('[data-task-open]').press('Enter');
    const detail = page.locator('[data-slot=v1-work-inspector]');
    await expect(detail).toContainText('1.7.1 → 1.7.2');
    await shot('thread');
    async function readRegistration(link: Locator) {
      const response = page.waitForResponse(r => r.url().endsWith('/api/machines'));
      await link.click();
      expect((await response).ok()).toBe(true);
    }
    await readRegistration(detail.getByRole('link',{name:/edge-a/}));
    await expect(page.locator('[data-link-target]')).toHaveAttribute('data-machine-id','edge-a');
    const destination = page.locator('[data-slot=node-version-destination]');
    await expect(destination).toContainText('edge-a');
    await readRegistration(destination.getByRole('button',{name:'重新核实版本'}));
    await expect(destination).toContainText('命令收讫待核实 · 执行中 2');
    const upgrade = page.locator('[data-link-target] [data-slot=machine-release]');
    await upgrade.getByRole('button',{name:'立即升级'}).click();
    const review = page.getByRole('dialog',{name:/升级.*edge-a/});
    await expect(review).toContainText('1.7.1 → 1.7.2');
    await review.getByRole('button',{name:'取消'}).click();
    await expect(review).toBeHidden();
    expect(reads.writes).toBe(0);
    await shot('machine');
    mode = 'denied';
    await destination.getByRole('button',{name:'重新核实版本'}).click();
    await expect(page.getByText(/原机器登记已变化/)).toBeVisible();
    await expect(upgrade).toHaveCount(0);
    mode = 'blocked';
    await page.goto(chat);
    await readRegistration(rail.getByRole('link',{name:/edge-b/}).first());
    await expect(page.locator('[data-link-target]')).toHaveAttribute('data-machine-id','edge-b');
    await expect(destination).toContainText('自动跟版已关');
    await expect(destination).not.toContainText('secret');
    await page.goto(chat);
    await item.getByRole('button',{name:'拟改派请求'}).click();
    const input = page.locator('[data-slot=v1-chat-composer] textarea');
    await expect(input).toHaveValue(/请核实所附任务/);
    await expect(input).toBeFocused();
    await shot('request');
    await input.fill('保留手写内容');
    await item.getByRole('button',{name:'拟改派请求'}).click();
    await expect(item).toContainText('请先处理当前草稿');
    await expect(input).toHaveValue('保留手写内容');
    await input.fill('');
    mode = 'replaced';
    await readRegistration(receipt.getByRole('link',{name:/edge-a/}));
    await expect(page.getByText(/原机器登记已变化/)).toBeVisible();
    await expect(page.locator('[data-link-target]')).toHaveCount(0);
    await page.goto(chat);
    mode = 'expired';
    await item.getByRole('button',{name:'拟改派请求'}).click();
    await expect(item).toContainText('任务或权限已变');
    await expect(item.getByRole('button',{name:'拟改派请求'})).toHaveCount(0);
    await expect(input).toHaveValue('');
    mode = 'legacy';
    await page.reload();
    await expect(item).toContainText('自动跟版未知');
    await expect(item).toContainText('缺少版本报告');
    await page.emulateMedia({colorScheme:'dark'});
    await page.setViewportSize({width:1024,height:768});
    await expect(rail).toBeVisible();
    await shot('legacy');
    mode = 'denied';
    await page.reload();
    await expect(item).toContainText('无权读取机器');
    await expect(item.locator('a')).toHaveCount(0);
    await expect(item).not.toContainText('secret');
    await shot('denied');
    mode = 'recovered';
    await page.evaluate(() => window.dispatchEvent(new Event('fixture-changed')));
    await expect(rail.getByText(/执行中 ·/)).toHaveCount(9);
    await expect(receipt).toContainText('执行中');
    await expect(page.locator('[data-slot=version-options]')).toHaveCount(0);
    await shot('recovered');
    expect(reads.writes).toBe(0);
    console.log('version actions', reads);

    // A machine wait and pending decisions have independent destinations and permissions.
    mode = 'blocked';
    await page.route('**/api/approvals?*', route => {
      const query = new URL(route.request().url()).searchParams;
      if (query.get('project_id') !== chatId || query.get('lead_id') !== 'root' || query.get('state') !== 'open') return route.continue();
      const approvals = ['核对值班安排', '选择采样窗口', '确认交接范围'].map((task_title, i) => ({
        id: String(i + 1).padStart(26, '0'), project_id: chatId, task_id: null, lead_id: null, task_title, state: 'open',
        questions: [{ question: task_title + '后是否继续？', options: ['继续', '暂缓'] }],
      }));
      return route.fulfill({ json: { approvals, has_more: false, next_cursor: null } });
    });
    await page.reload();
    const strip = page.locator('[data-slot=v1-chat-pinned-decisions]');
    await expect(strip).toContainText('3 项待拍板');
    await expect(item.getByRole('button', { name: '拟改派请求' })).toBeVisible();
    const decision = strip.getByRole('button', { name: '确认交接范围' });
    const card = page.locator('[data-slot=approval-card]').filter({ hasText: '确认交接范围后是否继续' });
    const composer = page.locator('[data-slot=v1-chat-composer] textarea');
    // The loopback job keeps its log but has no attachment upload. Only export these synthetic frames on explicit request.
    const capture = spawnSync('git', ['show', '-s', '--format=%(trailers:key=Chat-Screenshots,valueonly)', 'HEAD^2'],
      { encoding: 'utf8' }).stdout?.trim() === 'yes';
    for (const [width, height] of [[1440, 900], [1920, 1080], [390, 844]] as const) {
      await page.setViewportSize({ width, height });
      for (const colorScheme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme });
        await decision.click();
        await expect(card).toBeFocused();
        await expect(card).toBeInViewport();
        await expect(composer).toBeInViewport();
        if (width > 1000) await expect(item).toContainText('1.7.1 → 1.7.2');
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
        const name = 'chat-wait-' + width + '-' + colorScheme;
        await shot(name);
        if (capture) {
          const frame = await page.screenshot({ type: 'jpeg', quality: 84, animations: 'disabled' });
          for (const chunk of frame.toString('base64').match(/.{1,4096}/g) ?? []) console.log(name, chunk);
        }
      }
    }
    expect(reads.writes).toBe(0);
    await page.close();
  } finally {
    child.stdin.end();
    if (child.exitCode === null) await once(child, 'exit');
  }
});
