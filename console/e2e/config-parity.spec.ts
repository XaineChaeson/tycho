// A missing card, a lost ticket after a rejected completion, a name mismatch or replayed
// plaintext must fail through the same browser entry points used by the owner.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { expect, test as base, type Page } from '@playwright/test';
import { ACTION_CARD_KINDS } from '../../shared/config-parity';

const shots = process.env.TYCHO_C2_SHOTS;
type Stage = {url:string;projectId:string;code:string;command:(command:Record<string,unknown>)=>Promise<{title:string;id:string;count?:number;safe?:boolean;stored?:boolean}>};
const test = base.extend<{stage:Stage}>({
  stage:async ({page},use)=>{
    const host = spawn(process.execPath,['console/e2e/config-parity-stage.mjs'],{
      cwd:fileURLToPath(new URL('../..',import.meta.url)),stdio:['pipe','pipe','inherit'],
    });
    const lines = createInterface({input:host.stdout})[Symbol.asyncIterator]();
    async function next() {
      const result = await lines.next();
      if (result.done) throw Error('Isolated console stage closed');
      return JSON.parse(result.value);
    }
    try {
      const stage = await next();
      await page.goto(stage.url+stage.login);
      await page.getByRole('button',{name:'进入',exact:true}).click();
      await use({...stage,command:async command=>{
        host.stdin.write(JSON.stringify(command)+'\n');return next();
      }});
    } finally {
      await page.close();
      if (host.exitCode === null && !host.signalCode) {
        const closed = once(host,'close');host.stdin.end();await closed;
      }
    }
  },
});
// Pass the font stress flag at launch so the loopback policy can append its
// mandatory Chromium arguments without replacing this suite's setting.
test.use({browser: async ({playwright}, use) => {
  const browser = await playwright.chromium.launch({
    args: ['--blink-settings=minimumFontSize=20'],
  });
  try { await use(browser); } finally { await browser.close(); }
}});

async function capture(page: Page,name:string) {
  if (shots) await page.screenshot({path:join(shots,name+'.png'),animations:'disabled'});
}

// The registry accepts fixtures only in an actual node:test worker.
test('registered executor offers reach the add-account window through the real API', async () => {
  const child = spawn(process.execPath, ['--test', 'console/e2e/registry-browser.mjs'], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)), stdio: 'inherit',
  });
  expect((await once(child, 'close'))[0]).toBe(0);
});

// Synthetic historical records must retain an unfamiliar executor's identity.
test('ordered process and model picker keep the original identity', async ({page, stage}) => {
  await stage.command({denseChat: true});
  const executor = 'fake-full';
  const selection = { executor, model: '演练标准档' };
  const writes: string[] = [];
  const chat = stage.url + '/#/agents/' + stage.projectId + '/chat';
  const draft = '核对本轮的执行记录';
  await page.route('**/api/messages?*', async route => {
    const response = await route.fetch();
    const data = await response.json();
    const last = data.messages.find((row: {text: string}) => row.text.startsWith('核对第 32 项'));
    if (last) {
      last.router_receipt = {executor, requested: selection, confirmed: selection};
      data.changes = {...data.changes, [last.id]: {changes: [], tasks: [],
        process: {count: 2, tool_count: 1, available: true}}};
    }
    await route.fulfill({response, json: data});
  });
  await page.route('**/api/messages/*/process', route => {
    const id = new URL(route.request().url()).pathname.split('/').at(-2);
    return route.fulfill({json: { message_id: id, turn_message_id: id, persisted: false,
      available: true, first_seq: 1, next_seq: 3, dropped: 0, ended: true, final_reply_present: true,
      events: [
        {seq: 1, source: 'native', event: {kind: 'tool.start', id: 'check', category: 'read', name: 'read', title: '核对交接清单'}},
        {seq: 2, source: 'native', event: {kind: 'tool.end', id: 'check', isError: false}},
      ] }});
  });
  await page.route('**/api/projects/*/chat-model', async route => {
    const models = [{id: selection.model}, {id: '演练轻量档', requiresEffort: true, efforts: ['low', 'high']}];
    await route.fulfill({json: {executor, selection, requested: selection, inherited: {}, problem: null, models,
      groups: [{executor, models}, {executor: 'fake-readonly-lead', models: [{id: '演练只读档'}]}]}});
  });
  page.on('request', r => {
    if (r.method() !== 'GET' && /\/api\/(?:messages|accounts|projects\/[^/]+\/chat-model)$/.test(r.url())) writes.push(r.method());
  });
  await page.goto(chat);
  const input = page.locator('[data-slot="v1-chat-composer"] textarea');
  await input.fill(draft);
  const receipt = page.locator('[data-slot="router-receipt"]');
  await receipt.locator('summary').click();
  await expect(receipt.getByText(executor, {exact: true})).toBeVisible();
  const trajectory = page.getByRole('button', {name: /执行 1 步/});
  await trajectory.click();
  await expect(page.locator('[data-tool]').filter({hasText: '核对交接清单'})).toHaveAttribute('data-status', 'completed');
  await page.keyboard.press('Escape');
  const dialog = page.getByRole('dialog');
  await expect(dialog).toHaveCount(0);
  await expect(trajectory).toBeFocused();
  const picker = page.getByRole('button', {name: /选择执行器和模型/});
  await picker.press('Enter');
  await expect(dialog.getByRole('button', {name: executor, exact: true})).toHaveAttribute('aria-pressed', 'true');
  await dialog.getByRole('button', {name: /演练轻量档/}).click();
  await expect(dialog.getByRole('button', {name: 'low', exact: true})).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(picker).toBeFocused();
  // Open the next control after the sheet leaves the DOM, before its deferred focus return.
  const nextTrigger = await picker.elementHandle();
  await trajectory.click();
  await expect(dialog).toBeVisible();
  await dialog.evaluate((sheet, trigger) => {
    if (!(trigger instanceof HTMLButtonElement)) throw new Error('missing model button');
    const observer = new MutationObserver(() => {
      if (sheet.isConnected) return;
      observer.disconnect();
      trigger.focus();
      trigger.click();
    });
    observer.observe(document.body, { childList: true, subtree: true });
  }, nextTrigger);
  await page.keyboard.press('Escape');
  await expect(dialog.getByRole('button', {name: executor, exact: true})).toHaveAttribute('aria-pressed', 'true');
  await page.keyboard.press('Escape');
  await expect(picker).toBeFocused();
  await expect(input).toHaveValue(draft);
  expect(writes).toEqual([]);
});

test('chat account card saves a custom dsh gateway and reopens the saved configuration', async ({ page, stage }) => {
  const key = `sk-${randomBytes(18).toString('hex')}`;
  await page.setViewportSize({ width: 1440, height: 900 });
  await stage.command({ denseChat: true });
  await page.goto(stage.url + '/#/agents/' + stage.projectId + '/chat');
  const composer = page.getByRole('textbox').last();
  const sent = page.waitForResponse((response) => response.url().endsWith('/api/messages') && response.request().method() === 'POST');
  await composer.fill('请为 dsh 添加自定义网关');
  await composer.press('Enter');
  expect((await sent).ok()).toBe(true);
  const { id } = await stage.command({ accountCard: true });
  const card = page.locator('[data-slot="secure-action-card"][data-state="open"]');
  await card.getByRole('button', { name: '开始办理' }).click();
  const form = page.locator('[data-slot="secure-action-card"][data-state="in_progress"]');
  const address = form.getByRole('textbox', { name: '地址' });
  const model = form.getByRole('textbox', { name: '第 1 个模型的名字' });
  const submit = form.getByRole('button', { name: '创建账号' });
  await expect(form.getByRole('radio', { name: /DeepSeek 官方/ })).toBeChecked();
  await expect(address).toHaveCount(0);
  await form.getByRole('radio', { name: /自定义线路/ }).check();
  await form.getByLabel('账号名称').fill('隔离测试网关');
  await address.fill('http://127.0.0.1:31459/v1');
  await form.getByRole('combobox', { name: '协议', exact: true }).selectOption('openai-completions');
  await submit.click();
  await expect(model).toBeFocused();
  await model.fill('fixture-model');
  await form.getByText('能看图', { exact: true }).click();
  await form.getByRole('button', { name: '再加一个模型' }).click();
  await form.getByRole('textbox', { name: '第 2 个模型的名字' }).fill('fixture-vision-fallback');
  await address.fill('http://127.0.0.1:31459/v1?mode=test');
  await form.getByLabel('API Key').fill(key);
  const refused = page.waitForResponse((response) => response.url().endsWith(`/${id}/submit`));
  await submit.click();
  const invalid = await refused;
  expect(invalid.status()).toBe(400);
  expect((await invalid.text()).includes(key)).toBe(false);
  await expect(form.getByRole('alert')).toContainText('线路地址请去掉查询参数和片段');
  await address.fill('http://127.0.0.1:31459/v1');
  await expect(form.getByLabel('API Key')).toHaveValue('');
  if (shots) {
    await form.evaluate((el) => el.scrollIntoView({ block: 'nearest' }));
    await capture(page, 'dsh-custom-1440x900');
    await page.setViewportSize({ width: 1920, height: 1080 });
    await address.press('Tab');
    await capture(page, 'dsh-custom-1920x1080');
  }
  await form.getByLabel('API Key').fill(key);
  const saved = page.waitForResponse((response) => response.url().endsWith(`/${id}/submit`));
  await submit.click();
  const result = await saved;
  expect(result.status()).toBe(200);
  expect((await result.text()).includes(key)).toBe(false);
  const ticket = (await result.request().allHeaders())['x-tycho-card-ticket'];
  const replay = await page.request.post(stage.url + `/api/action-cards/${id}/submit`, {
    data: result.request().postDataJSON(), headers: { Origin: stage.url, 'X-Tycho-Card-Ticket': ticket },
  });
  expect(replay.status()).toBe(409);
  await page.reload();
  await expect(page.locator('[data-slot="secure-action-card"][data-state="completed"]')).toBeVisible();
  expect((await page.locator('body').innerText()).includes(key)).toBe(false);
  const response = await page.request.get(stage.url + '/api/accounts');
  expect(response.ok()).toBe(true);
  const raw = await response.text();
  expect(raw.includes(key)).toBe(false);
  expect(JSON.parse(raw).accounts).toContainEqual(expect.objectContaining({
    name: '隔离测试网关', provider: { line: 'custom', baseURL: 'http://127.0.0.1:31459/v1', api: 'openai-completions',
      models: [{ id: 'fixture-model', image: true }, { id: 'fixture-vision-fallback' }] },
  }));
  expect(await stage.command({ checkCredential: key })).toEqual({ count: 1, safe: true, stored: true });

  await stage.command({ seed: 'account_create_api_key' });
  const oldCard = page.locator('[data-slot="secure-action-card"][data-state="open"]');
  await oldCard.getByRole('button', { name: '开始办理' }).click();
  await form.getByLabel('执行器').selectOption('dsh');
  await expect(form.getByRole('radio', { name: /DeepSeek 官方/ })).toBeChecked();
  await expect(address).toHaveCount(0);
  await form.getByLabel('账号名称').fill('隔离官方线路');
  await form.getByLabel('API Key').fill(key);
  await submit.click();
  await expect(page.locator('[data-slot="secure-action-card"][data-state="completed"]')).toHaveCount(2);
  const accounts = await (await page.request.get(stage.url + '/api/accounts')).json();
  expect(accounts.accounts).toContainEqual(expect.objectContaining({ name: '隔离官方线路', provider: { line: 'official' } }));
});

for (const kind of ACTION_CARD_KINDS) {
  test(kind,async ({page,stage,context})=>{
    const {title,id} = await stage.command({seed:kind});
    const inbox = stage.url+'/#/inbox?filter=';
    const chat = stage.url+'/#/agents/'+stage.projectId+'/chat';
    const card = page.locator('[data-slot="secure-action-card"]').filter({hasText:title});
    await page.goto(inbox+'pending');
    await page.getByRole('button',{name:new RegExp(title)}).first().click();
    await expect(card).toHaveAttribute('data-state','open');
    await expect(card.locator('footer').getByRole('button',{name:'开始办理'})).toHaveAttribute('data-v1-btn','primary');
    await page.goto(chat);
    await card.getByRole('button',{name:'开始办理'}).click();
    await expect(card).toHaveAttribute('data-state','in_progress');
    let secret = '';
    const primary = card.locator('button[type=submit]');
    if (kind==='security_setting_change') await card.getByLabel('新的值').selectOption('false');
    if (kind==='passphrase_manage') await card.getByLabel('新口令').fill('fixture-owner-passphrase');
    if (kind==='account_create_api_key') {
      await card.getByLabel('账号名称').fill('轮值账号');
      await card.getByLabel('执行器').selectOption('codex');
      await card.getByLabel('API Key').fill('fixture-credential-for-account');
    }
    if (kind==='account_credential_rotate' || kind==='wecom_secret_set') await card.getByLabel('新密钥').fill('fixture-replacement-secret');
    if (kind==='admit_device_or_machine') {
      await card.getByLabel('接入类型').selectOption('device');
      await card.getByLabel('六位认领码').fill('123');
      await primary.click();
      await expect(card.locator('input:invalid')).toHaveCount(1);
      await card.getByLabel('六位认领码').fill(stage.code);
    }
    if (kind==='manage_console_sessions') await card.getByLabel('登录会话').selectOption('revoke_others');
    if (kind==='pool_create_with_token') {
      await card.getByLabel('算力池名称').fill('发布值班');
      await card.getByLabel('算力池标识').fill('release-watch');
    }
    if (kind==='machine_isolation_trust') await card.getByLabel('允许承接外部请求').selectOption('trust');
    if (kind==='destructive_delete') {
      const input=card.getByRole('textbox');
      await input.fill('夜班构建');
      await expect(primary).toBeDisabled();
      await expect(card.getByRole('alert')).toBeVisible();
      if (shots) {
        await card.evaluate(el=>el.scrollIntoView({block:'center'}));
        await card.screenshot({path:join(shots,'delete-confirmation.png')});
      }
      await input.fill('夜间构建');
    }

    const flow = ['oauth_login_claude','oauth_login_codex','machine_executor_sign_in','weixin_auth','github_auth'].includes(kind);
    if (flow) {
      if (kind==='github_auth' || kind==='weixin_auth') {
        await expect(card.getByRole('link')).toHaveAttribute('href',/#\/system\/channels\?connection=/);
      } else {
        await card.getByRole('button',{name:'开始登录'}).click();
        if (kind==='machine_executor_sign_in') await primary.click();
      }
      const verify = card.locator('footer').getByRole('button',{name:'核验并完成'});
      await expect(verify).toHaveAttribute('data-v1-btn','primary');
      const rejected=page.waitForResponse(r=>r.url().endsWith('/'+id+'/complete'));
      await verify.click();
      const first=await rejected;
      expect(first.ok()).toBe(false);
      const ticket=(await first.request().allHeaders())['x-tycho-card-ticket'];
      expect(ticket).toBeTruthy();
      const payload=first.request().postDataJSON();
      if (!['github_auth','weixin_auth'].includes(kind)) expect(payload.flow_session_id).toBeTruthy();
      else expect(payload).toEqual({});
      await expect(card.getByRole('alert').last()).toContainText('服务端未确认完成');
      if (shots && kind==='weixin_auth') await card.screenshot({path:join(shots,'weixin-progress.png')});
      await stage.command({finish:kind});
      const accepted=page.waitForResponse(r=>r.url().endsWith('/'+id+'/complete') && r.ok());
      await verify.click();
      expect((await (await accepted).request().allHeaders())['x-tycho-card-ticket']===ticket).toBe(true);
    } else {
      const submitted=page.waitForResponse(r=>r.url().endsWith('/'+id+'/submit'));
      await primary.click();
      const response=await submitted;
      expect(response.ok(),(await response.json()).error).toBe(true);
      expect(response.headers()['cache-control']).toBe('no-store');
      if (['pool_create_with_token','pool_token_manage','inbound_key_rotate'].includes(kind)) {
        secret=(await response.json()).one_time_secret;
        expect(typeof secret==='string' && secret.length>20).toBe(true);
        await expect(card.locator('code')).toHaveText(secret);
        const reveal = card.locator('section').filter({has:page.locator('code')});
        const boxStyle = await reveal.evaluate(el => {
          const {marginTop, borderTopWidth} = getComputedStyle(el);
          return {marginTop, borderTopWidth};
        });
        expect(parseFloat(boxStyle.marginTop)).toBeGreaterThan(0);
        expect(parseFloat(boxStyle.borderTopWidth)).toBeGreaterThan(0);
        await context.grantPermissions(['clipboard-read','clipboard-write'],{origin:stage.url});
        await card.getByRole('button',{name:'复制密钥'}).click();
        expect(await page.evaluate(async s=>(await navigator.clipboard.readText())===s,secret)).toBe(true);
        expect(await page.evaluate(s=>JSON.stringify([localStorage,sessionStorage,location.href]).includes(s) ||
          [...document.querySelectorAll('*')].some(el=>[...el.attributes].some(a=>a.value.includes(s))),secret)).toBe(false);
        if (shots && kind==='pool_create_with_token') await card.screenshot({path:join(shots,'pool-token-once.png')});
        await page.reload();
      }
    }
    await expect(card.locator('details')).toHaveJSProperty('open',false);
    await expect(card).toHaveAttribute('data-state','completed');
    if (secret) expect((await page.content()).includes(secret)).toBe(false);
    await page.goto(inbox+'history');
    await page.getByRole('button',{name:new RegExp(title)}).first().click();
    await expect(card.getByText(/主人已完成|主人已创建/)).toBeVisible();
    await expect(card.getByRole('button')).toHaveCount(0);
  });
}

for (const [theme,width,height] of [['light',1440,900],['dark',1920,1080],['light',1024,768],['light',390,844],['dark',390,844]] as const) {
  test.describe(theme+' '+width,()=>{
    test.use({colorScheme:theme,viewport:{width,height},isMobile:width===390,hasTouch:width===390});
    test('dense history and active confirmation fit the viewport',async({page,stage})=>{
      await stage.command({history:true});
      const {title}=await stage.command({seed:'destructive_delete'});
      await page.goto(stage.url+'/#/inbox?filter=history');
      const queue=page.locator('[data-slot="v1-inbox-queue"]');
      await expect(queue.getByRole('button').first()).toBeVisible();
      if (width===390) {
        for (const field of await page.locator('.triage-top button:visible,.triage-tools :is(select,input):visible').all()) {
          const box=await field.boundingBox();
          expect(box!.height).toBeGreaterThanOrEqual(40);
          expect(box!.width).toBeGreaterThanOrEqual(40);
        }
      }
      if (width>1024) {
        const detail=page.locator('[data-slot="v1-inbox-detail"]');
        await expect(detail.getByText('主人已取消', {exact:true})).toBeVisible();
      }
      await capture(page,'inbox-'+theme+'-'+width);
      const scroller = queue.locator('.triage-scroll');
      expect(await scroller.evaluate(el => { el.scrollTop = el.scrollHeight; return el.scrollTop; })).toBeGreaterThan(0);
      await page.getByRole('tab',{name:/待你处理/}).click();
      await expect(scroller).toHaveJSProperty('scrollTop', 0);
      await page.getByRole('button',{name:new RegExp(title)}).first().click();
      const card=page.locator('[data-slot="secure-action-card"]').filter({hasText:title});
      await card.getByRole('button',{name:'开始办理'}).click();
      await card.getByRole('textbox').fill('夜间');
      await card.getByRole('textbox').focus();
      await expect(card.getByRole('alert')).toBeVisible();
      expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
      for (const el of await card.locator('input,select,button').all()) {
        const box=await el.boundingBox();
        expect(box!.width).toBeGreaterThanOrEqual(40);expect(box!.height).toBeGreaterThanOrEqual(40);
      }
      expect(await card.innerText()).not.toMatch(/\b[0-9A-HJKMNP-TV-Z]{26}\b/);
      const ratios=await card.evaluate(el=>{
        const ctx=document.createElement('canvas').getContext('2d',{willReadFrequently:true})!;
        function luminance() {
          const [r,g,b]=Array.from(ctx.getImageData(0,0,1,1).data).map(byte=>{
            const channel=byte/255;
            return channel<=0.04045 ? channel/12.92 : ((channel+0.055)/1.055)**2.4;
          });
          return 0.2126*r!+0.7152*g!+0.0722*b!;
        }
        return [...el.querySelectorAll('label,p,button:not(:disabled)')].map(node=>{
          const ancestors=[];
          for (let n:Element|null=node;n;n=n.parentElement) ancestors.unshift(n);
          ctx.fillStyle='white';ctx.fillRect(0,0,1,1);
          for (const n of ancestors) {
            ctx.fillStyle=getComputedStyle(n).backgroundColor;ctx.fillRect(0,0,1,1);
          }
          const background=luminance();
          ctx.fillStyle=getComputedStyle(node).color;ctx.fillRect(0,0,1,1);
          const ink=luminance();
          return (Math.max(ink,background)+0.05)/(Math.min(ink,background)+0.05);
        });
      });
      expect(Math.min(...ratios)).toBeGreaterThanOrEqual(4.5);
      const geometry=await card.evaluate(el=>{
        const controls=Array.from(el.querySelectorAll('input,button,select'));
        const boxes=controls.map(c=>c.getBoundingClientRect());
        return boxes.every((a,i)=>boxes.every((b,j)=>i===j || a.right<=b.left || a.left>=b.right || a.bottom<=b.top || a.top>=b.bottom));
      });
      expect(geometry).toBe(true);
      await card.scrollIntoViewIfNeeded();
      await capture(page,'confirmation-'+theme+'-'+width);
    });
  });
}

test('inbox keeps a newly minted key available when its pending row is removed',async({page,stage})=>{
  const {title}=await stage.command({seed:'inbound_key_rotate'});
  await page.goto(stage.url+'/#/inbox?filter=pending');
  const row=page.getByRole('button',{name:new RegExp(title)}).first();
  await row.click();
  const card=page.locator('[data-slot="secure-action-card"]');
  await card.getByRole('button',{name:'开始办理'}).click();
  await card.getByRole('button',{name:'轮换并查看新密钥'}).click();
  const reveal=page.getByRole('dialog');
  await expect(reveal.locator('code')).toHaveCount(1);
  const key=await reveal.locator('code').innerText();
  expect(key.startsWith('whsec_')).toBe(true);
  await page.keyboard.press('Escape');
  await expect(reveal).toHaveCount(0);
  expect((await page.content()).includes(key)).toBe(false);
  await expect(row).toHaveCount(0);
});

test('switching between two scrollable inbox queues opens the first row', async ({page,stage}) => {
  await page.setViewportSize({width:1024,height:360});
  await stage.command({history:true});
  for (const kind of ['github_auth','weixin_auth','destructive_delete','passphrase_manage','account_create_api_key']) {
    await stage.command({seed:kind});
  }
  await page.goto(stage.url + '/#/inbox?filter=history');
  const queue = page.locator('.triage-scroll');
  for (const name of [/待你处理/, /历史/]) {
    await expect(queue.locator('.triage-row').first()).toBeVisible();
    expect(await queue.evaluate(el => { el.scrollTop = el.scrollHeight; return el.scrollTop; })).toBeGreaterThan(0);
    const tab = page.getByRole('tab',{name});
    await tab.click();
    await expect(tab).toHaveAttribute('aria-selected', 'true');
    await expect.poll(() => queue.evaluate(el => el.scrollHeight - el.clientHeight)).toBeGreaterThan(0);
    await expect(queue).toHaveJSProperty('scrollTop', 0);
  }
});

test('old proposals stay in history while new receipts scroll with the conversation', async ({page,stage,context}) => {
  await page.setViewportSize({width:1440,height:900});
  const shots = process.env.TYCHO_CHAT_TIMELINE_SHOTS;
  const old = await stage.command({chatHistory:true});
  const chat = stage.url + '/#/agents/' + stage.projectId + '/chat';
  const log = page.getByRole('log');
  const proposal = log.locator('[data-slot="config-proposal-card"]');
  const action = log.locator('[data-slot="secure-action-card"]');
  await page.goto(chat);
  await expect(log.locator(':scope > :last-child')).toContainText('今天的交接清单已核对完毕。');
  await expect(proposal).toHaveCount(0);
  if (shots) await page.screenshot({path:join(shots,'chat-clean-bottom-light.png')});

  await page.goto(stage.url + '/#/inbox?filter=history&item=proposal:' + old.id);
  let historyCard = page.locator('[data-slot="config-proposal-card"]');
  await expect(historyCard).toContainText(old.title);
  await expect(historyCard.getByRole('button',{name:'一键回滚'})).toBeVisible();
  await page.goto(stage.url + '/#/compute?tab=slots');
  const archive = page.locator('[data-slot="v1-compute-decided-proposals"]');
  await archive.locator('> summary').click();
  historyCard = archive.locator('[data-state="applied"]');
  await historyCard.locator('summary').click();
  await expect(historyCard.getByRole('button',{name:'一键回滚'})).toBeVisible();
  await expect(archive.locator('[data-state="rejected"]')).toBeVisible();

  await stage.command({pendingProposal:true});
  await stage.command({seed:'inbound_key_rotate'});
  await page.goto(chat);
  await expect(proposal).toHaveAttribute('data-state','pending');
  await expect(log.locator(':scope > :last-child')).toHaveAttribute('data-state','open');
  await action.getByRole('button',{name:'开始办理'}).click();
  await action.getByRole('button',{name:'轮换并查看新密钥'}).click();
  await expect(action.locator('code')).toBeVisible();
  await page.emulateMedia({colorScheme:'dark'});
  await context.grantPermissions(['clipboard-read','clipboard-write'],{origin:stage.url});
  await action.getByRole('button',{name:'复制密钥'}).click();
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  expect(copied === await action.locator('code').innerText()).toBe(true);
  if (shots) await page.screenshot({path:join(shots,'chat-pending-and-secret-dark.png'),animations:'disabled',
    style:'[data-slot="secure-action-card"] code {color:transparent !important;position:relative} [data-slot="secure-action-card"] code::after {content:"•••• •••• ••••";position:absolute;inset:0;color:var(--fg-secondary)}'});
  await action.getByRole('button',{name:'关闭',exact:true}).click();
  await expect(action.locator('code')).toHaveCount(0);
  await expect(log.locator(':scope > :last-child')).toHaveAttribute('data-state','pending');
  await proposal.getByRole('button',{name:/批准/}).click();
  await expect(proposal.locator('details')).toHaveJSProperty('open',false);
  await expect(proposal).toHaveAttribute('data-state','applied');

  const composer = page.locator('[data-slot="v1-chat-composer"]');
  const next = '请把刚确认的运行时限写入今天的交接记录。';
  await composer.locator('textarea').fill(next);
  const delivered = page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith('/messages') && r.ok());
  await composer.locator('textarea').press('Enter');
  await delivered;
  await stage.command({finishChat:true});
  await expect(log.locator(':scope > :last-child')).toContainText(next);
  await expect(proposal).toBeVisible();
  await expect(action).toHaveAttribute('data-state','completed');
  await page.emulateMedia({colorScheme:'light'});
  await page.setViewportSize({width:1920,height:1080});
  if (shots) await page.screenshot({path:join(shots,'chat-timeline-settled-light.png')});
  const topic = page.getByRole('button',{name:'历史对话'});
  await composer.getByRole('button',{name:'新对话',exact:true}).click();
  await page.getByRole('button',{name:'开启新对话',exact:true}).click();
  await expect(topic).toBeVisible();
  await expect(log).not.toContainText('今天的交接清单已核对完毕。');
  await expect(proposal).toHaveCount(0);
  await expect(action).toHaveCount(0);
});

// A host-selected gateway stays editable, but a different destination must
// destroy the key input and require a new owner confirmation before submission.
test('authorized gateway card resets the key on route edits and recovers after refusal', async ({ page, stage }) => {
  await stage.command({ denseChat: true });
  await page.goto(stage.url + '/#/agents/' + stage.projectId + '/chat');
  const composer = page.locator('[data-slot="v1-chat-composer"] textarea');
  await composer.fill('使用构建网关另建一个账号');
  const sent = page.waitForResponse(r => r.url().endsWith('/api/messages') && r.request().method() === 'POST');
  await composer.press('Enter');
  expect((await sent).ok()).toBe(true);
  const { id } = await stage.command({ accountCard: 'gateway' });
  const card = page.locator('[data-slot="secure-action-card"]');
  await card.getByRole('button', { name: '开始办理' }).click();
  const route = card.getByRole('combobox', { name: '自定义网关', exact: true });
  const model = card.getByRole('textbox', { name: '第 1 个模型的名字' });
  const confirm = card.getByRole('checkbox', { name: /已核对/ });
  const password = card.getByLabel('API Key');
  const submit = card.getByRole('button', { name: '创建账号' });
  await expect(route).toHaveValue('0');
  await expect(card.getByLabel('账号名称')).not.toHaveValue('');
  await expect(card.getByRole('combobox', { name: '协议', exact: true })).toHaveValue('openai-responses');
  await expect(model).toHaveValue('fixture-0');
  await expect(password).toBeDisabled();
  await expect(submit).toBeDisabled();
  // A center hit alone misses the floating button hiding the end of a wrapped destination.
  const desktop = page.viewportSize()!;
  await page.setViewportSize({ width: 390, height: 844 });
  const scroll = page.locator('[data-scroll]').filter({ has: card });
  const jump = page.getByRole('button', { name: /^(回到底部|有新输出)$/ });
  await scroll.press('PageUp');
  await expect(jump).toBeVisible();
  await expect.poll(() => jump.evaluate(button =>
    button.getBoundingClientRect().top >= button.previousElementSibling!.getBoundingClientRect().bottom,
  )).toBe(true);
  await jump.click();
  await expect(jump).toBeHidden();
  await expect(scroll).toBeFocused();
  await page.setViewportSize(desktop);
  await confirm.focus();
  await confirm.press('Space');
  await password.fill(randomBytes(24).toString('hex'));
  await route.selectOption('1');
  await expect(confirm).not.toBeChecked();
  await expect(password).toHaveValue('');
  await expect(password).toBeDisabled();
  await expect(model).toHaveValue('fixture-1');
  await expect(card.getByText('http://127.0.0.1:31459/backup/v1', { exact: true })).toBeVisible();
  await model.fill('invalid model');
  await confirm.check();
  await password.fill(randomBytes(24).toString('hex'));
  const response = () => page.waitForResponse(r => r.url().endsWith('/' + id + '/submit'));
  const refused = response();
  await submit.click();
  expect((await refused).status()).toBe(400);
  await expect(card.getByRole('alert')).toBeFocused();
  await expect(password).toHaveValue('');
  await model.fill('edited');
  await confirm.check();
  await password.fill(randomBytes(24).toString('hex'));
  const saved = response();
  await submit.click();
  expect((await saved).status()).toBe(200);
  await expect(card).toHaveAttribute('data-state', 'completed');
  const accounts = (await (await page.request.get(stage.url + '/api/accounts')).json()).accounts;
  expect(accounts.filter((a: {executor:string}) => a.executor === 'dsh')).toHaveLength(3);
  expect(accounts).toContainEqual(expect.objectContaining({ provider: {
    line: 'custom', api: 'openai-responses', baseURL: 'http://127.0.0.1:31459/backup/v1', models: [{ id: 'edited' }],
  } }));
});
