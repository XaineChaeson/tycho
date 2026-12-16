// A graph card, run report or scheduled wake that looks clickable must open its recorded detail.
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import test from 'node:test';
import { launchBrowser } from '../scripts/browser.mjs';
import { serve } from '../scripts/serve.mjs';

test('The browser opens the independent review, original run report and scheduled wake in both languages', async t => {
  const browser = await launchBrowser();
  const { url, close } = await serve(resolve(process.env.TYCHO_DOCS_CHECK_DIST ?? fileURLToPath(new URL('../dist', import.meta.url))));
  try {
    for (const lang of ['en', 'zh']) {
      const page = await browser.newPage({viewport:{width:1440,height:900}});
      const en = lang === 'en';
      const demo = url + 'demo/?lang=' + lang + '#';
      const escaped = [];
      page.on('request', request => {
        const target = new URL(request.url());
        if (target.origin !== new URL(url).origin || target.pathname.startsWith('/api/')) escaped.push(target.pathname);
      });
      await page.goto(demo + '/dispatch');
      const createGroup = page.getByRole('button', {name: en ? 'New group' : '新建分组', exact:true});
      await createGroup.waitFor();
      assert.equal(await createGroup.evaluate(el => getComputedStyle(el).opacity), '1');
      const scene = await (await page.request.get(url + 'demo/scene-' + lang + '.json')).json();
      await page.goto(demo + '/agents/' + scene.projectId + '/chat');
      const modelPicker = page.getByRole('button', { name: en ? /Choose executor and model/ : /选择执行器和模型/ });
      const follow = en ? 'Follow default' : '跟随默认';
      await modelPicker.getByText(follow, { exact: true }).waitFor();
      await modelPicker.click();
      const selected = scene.seedMap['/api/projects/' + scene.projectId + '/chat-model'].groups[0].models[0].id;
      await page.getByRole('button', { name: selected, exact: true }).click();
      await modelPicker.filter({ hasText: selected }).waitFor();
      await modelPicker.click();
      await page.getByRole('button', { name: follow, exact: true }).click();
      await modelPicker.getByText(follow, { exact: true }).waitFor();
      await page.getByRole('log').getByRole('button', { name: en ? /^1 steps/ : /^执行 1 步/ }).first().click();
      const tool = page.getByRole('dialog').locator('[data-tool]');
      await tool.locator('summary').click();
      await tool.getByText(en ? 'Task created to verify the retry cap.' : '已创建任务，等待核对重试上限。').waitFor();
      await page.keyboard.press('Escape');
      await page.goto(demo + '/dispatch');

      const [path, choices] = Object.entries(scene.seedMap).find(([key]) => /^\/api\/tasks\/[^/]+\/chat-model$/.test(key));
      const [probe] = Object.entries(scene.seedMap).find(([, value]) => value?.check?.key === 'demo');
      const checked = await page.evaluate(async path => {
        const before = await (await fetch(path)).json();
        const body = JSON.stringify({topic:before.topic, key:before.check.key});
        const after = await (await fetch(path, {method:'POST', body})).json();
        return [before.groups.length, after.groups.length, before.selection, after.selection];
      }, probe);
      assert.deepEqual(checked, [0, 1, null, null]);
      const group = choices.groups[0];
      const model = group.models.find(m => m.requiresEffort);
      const result = await page.evaluate(async ({ path, executor, model }) => {
        const put = effort => fetch(path, { method: 'PUT', body: JSON.stringify({ selection: { executor, model: model.id, effort } }) });
        const rejected = await put();
        const before = await (await fetch(path)).json();
        const saved = await (await put(model.efforts[0])).json();
        return [rejected.ok, before.selection, saved.selection];
      }, { path, executor: group.executor, model });
      assert.deepEqual(result, [false, null, { executor: group.executor, model: model.id, effort: model.efforts[0] }]);
      const graph = page.locator('[data-slot="dispatch-graph"]');
      const review = en ? 'Review retry compatibility' : '跨模型独立审阅 retry.ts 与向后兼容性';
      await graph.getByRole('button').filter({hasText:review}).click();
      const panel = page.locator('[data-slot="v1-dispatch-inspector"]');
      await panel.getByText(review, {exact:true}).first().waitFor();
      await page.goto(demo + '/dispatch');
      await page.locator('[data-slot="v1-topbar"] [data-slot="v1-work-scope-switch"]')
        .getByRole('button', { name: en ? 'All' : '全部', exact: true })
        .click();
      await page.getByRole('tab', { name: en ? 'List' : '列表', exact: true }).click();
      const rows = page.locator('[data-slot="v1-dispatch-row"] [data-task-open]');
      await rows.nth(1).waitFor();
      // The sample delivery is under review. Exercise the same confirmation with a running row.
      const action = page.locator('[data-slot="v1-dispatch-row"]').getByRole('button', { name: en ? 'Interrupt' : '中断', exact: true }).first();
      await action.press('Enter');
      const dialog = page.locator('dialog[open]');
      await dialog.getByRole('button', { name: en ? 'Cancel' : '取消' }).waitFor();
      await page.keyboard.press('Escape');
      await dialog.waitFor({ state: 'detached' });
      assert.ok(await action.evaluate(button => document.activeElement === button));
      const viewport = page.viewportSize();
      await page.setViewportSize({ width: 390, height: 844 });
      assert.ok(await rows.first().locator('span[title]').first().evaluate(el => el.clientWidth > 200));
      await page.setViewportSize(viewport);
      assert.equal(await page.getByRole('button', { name: /并入列表|Merge into list/ }).count(), 0);
      assert.equal(await page.locator('[data-slot="v1-topbar"] [data-scope-option="all"]').getAttribute('aria-pressed'), 'true');
      await page.getByRole('tab', { name: en ? 'Dispatch graph' : '派发图', exact: true }).click();
      const benchmark = en ? 'Benchmark 10k concurrent webhooks' : '补充 10k 并发 Webhook 压测基线';
      await graph.getByRole('button').filter({hasText:benchmark}).click();
      const report = panel.getByRole('button', {name:en ? /View report/ : /查看报告/});
      await report.click();
      // The receipt summary also mentions P99. Check the expanded report's visible prose.
      const paragraphs = report.locator('..').locator('p:visible');
      await paragraphs.filter({ hasText: /P99.{0,16}42\s?ms/i }).first().waitFor();
      const body = (await paragraphs.allInnerTexts()).join('\n');
      assert.match(body, en
        ? /Before cleanup.*successful run.*registered file.*same project.*required copy is missing.*on hold/
        : /清退前.*成功轮次.*登记文件.*转存到同一项目.*缺少必需的副本.*挂起/);
      t.diagnostic(`${lang} — ${body}`);
      await page.goto(demo + '/schedule?kind=wakes');
      const wake = en ? 'Recheck retries after the canary' : '复查灰度部署的重试率';
      await page.getByRole('link').filter({hasText:wake}).click();
      await page.waitForURL(/#\/agents\/[^/]+\/schedule\?.*wake=/);
      await page.getByText(en ? 'Recheck retries after an hour of canary traffic' : '等灰度流量积累一小时后复查重试率', {exact:true}).first().waitFor();
      const chat = demo + '/agents/' + scene.projectId + '/chat';
      const rollout = scene.seedMap['/api/approvals'].approvals.find(card =>
        card.project_id === scene.projectId && card.task_id && card.state === 'open');
      assert.ok(rollout?.lead_id);
      await page.goto(chat + '?lead=' + encodeURIComponent(rollout.lead_id));
      await page.locator('[data-slot="v1-chat-pinned-decisions"] button').filter({ hasText: rollout.task_title }).click();
      await page.locator('#approval-' + rollout.id + ':focus').waitFor();
      await page.goto(chat);
      const attachment = page.getByRole('log').getByRole('button', { name: en ? 'load test results' : '压测结果' });
      const example = page.getByRole('log').locator('[data-slot="v1-msg-agent"]').filter({ hasText: en ? 'Retry formula' : '重试公式' });
      await example.locator('.katex-display').waitFor();
      assert.deepEqual(await example.locator('annotation').allTextContents(), ['d_1', 'd_2=2d_1']);
      await attachment.click();
      await page.getByRole('dialog').getByText(/P99.*42 ms/).waitFor();
      const download = page.waitForEvent('download');
      await page.getByRole('dialog').locator('a[download]').click();
      assert.equal((await download).suggestedFilename(), 'webhook.txt');
      await page.keyboard.press('Escape');
      await attachment.and(page.locator(':focus')).waitFor();
      await page.goto(demo + '/inbox');
      await page.getByRole('tab', { name: en ? 'Handled by AI' : 'AI 已代办' }).click();
      const decision = page.getByRole('button', { name: en ? /Choose a staging baseline/ : /预发压测的对照版本/ });
      await decision.click();
      for (let cycle = 0; cycle < 2; cycle++) {
        await page.keyboard.press('e');
        await decision.waitFor({ state: 'hidden' });
        await page.getByRole('button', { name: en ? 'Undo' : '撤销', exact: true }).click();
        await decision.waitFor();
        assert.equal(await page.locator('.triage-tools [role=status]').innerText(), '');
        assert.equal(await page.getByRole('alert').filter({ hasText: en ? 'Refresh interrupted' : '列表刷新中断' }).count(), 0);
        assert.equal(await page.getByRole('button', { name: en ? 'Mark all as read' : '全部标为已阅', exact: true }).isEnabled(), true);
      }
      const history = page.getByRole('tab', {name: en ? /History/i : /历史/});
      await history.click();
      await page.getByRole('tab', {name: en ? /History/i : /历史/, selected:true}).waitFor();
      assert.equal(await page.locator('.triage-scroll').evaluate(el => el.scrollTop), 0);
      await page.getByRole('link', {name: en ? 'Daily companion' : '养生小天才', exact:true}).click();
      const picker = page.getByRole('button', {name: en ? 'Chat history' : '历史对话'});
      const previous = page.getByRole('button', {name: en ? /View topic/ : /查看话题/});
      const currentUrl = page.url();
      const composer = page.locator('[data-slot="v1-chat-composer"] textarea:enabled');
      const draft = en ? 'Plan tomorrow’s walk' : '安排明天的散步';
      await composer.fill(draft);
      if (en) {
        await picker.press('Enter');
        await previous.press('Enter');
      } else {
        await picker.click();
        await previous.click();
      }
      await page.getByText(en ? 'Yesterday I walked for half an hour.' : '昨天散步了半小时。', {exact:true}).waitFor();
      const resume = page.getByRole('link', {name: en ? 'Back to current chat' : '返回当前对话'});
      await resume.and(page.locator(':focus')).waitFor();
      if (en) await page.keyboard.press('Enter');
      else await resume.click();
      await composer.waitFor();
      assert.equal(await composer.inputValue(), draft);
      assert.equal(page.url(), currentUrl);
      const old = page.getByText(en ? 'Yesterday I walked for half an hour.' : '昨天散步了半小时。', {exact:true});
      for (const link of [true, false]) {
        await picker.click();
        await previous.click();
        const name = link ? (en ? /Link to current topic/ : /接到当前话题/) : (en ? /Unlink topic/ : /撤销接续/);
        await page.getByRole('button', {name}).click();
        await page.waitForURL(currentUrl);
        await composer.waitFor();
        await old.waitFor({state: link ? 'visible' : 'detached'});
        assert.equal(await composer.inputValue(), draft);
      }
      await page.goto(url + 'demo/?lang=' + lang + '&go=project');
      await example.locator('.katex-display').waitFor();
      const prompt = en ? 'Retry formula' : '重试公式';
      const errors = [];
      page.on('pageerror', error => errors.push(error.message));
      await page.evaluate(() => {
        const stream = new EventSource('/api/stream');
        window.retryEvents = [];
        stream.addEventListener('delta', event => window.retryEvents.push(JSON.parse(event.data)));
        stream.addEventListener('message', event => {
          const row = JSON.parse(event.data);
          if (row.direction === 'in' && row.state === 'processed') window.retryRequest = row;
          if (row.direction !== 'out' || !row.final) return;
          window.retryEvents.push(row);
          stream.close();
        });
      });
      await composer.fill(prompt);
      await page.locator('[data-slot="v1-chat-composer"] button[type=submit]').click();
      await page.waitForFunction(() => window.retryEvents.some(row => row.final));
      const [draftReply, finalReply] = await page.evaluate(() => window.retryEvents);
      const request = await page.evaluate(() => window.retryRequest);
      assert.equal(request.id, draftReply.reply_to);
      assert.equal(request.references, undefined);
      assert.ok(draftReply.text.endsWith('\\[T_6='));
      assert.equal(finalReply.id, draftReply.message_id);
      assert.ok(finalReply.text.startsWith(draftReply.text));
      assert.ok(finalReply.text.includes('\\(\\frac{\\)'));
      assert.deepEqual(errors, []);
      const answer = page.getByRole('log').locator('[data-message-id="' + finalReply.id + '"]');
      await answer.locator('.katex-error').waitFor();
      assert.equal(await answer.locator('.katex-error').textContent(), '\\frac{');
      const formula = answer.locator('.katex-display');
      await formula.waitFor();
      await page.setViewportSize({ width: 390, height: 844 });
      await page.evaluate(() => document.fonts.ready);
      assert.ok(await formula.evaluate(el => {
        el.scrollLeft = el.scrollWidth;
        return el.scrollLeft > 0 && document.documentElement.scrollWidth <= innerWidth;
      }));
      const rejected = await page.evaluate(async () => {
        const requests = [
          ['/api/state?uncaptured=1','GET'],
          ['/api/unlisted','POST'],
          ['/api/wiki/vaults/missing/revert','POST'],
          ['https://example.invalid/api/state','GET'],
        ];
        return Promise.all(requests.map(async ([path, method]) => (await fetch(path,{method})).ok));
      });
      assert.deepEqual(rejected, [false, false, false, false]);
      assert.equal(escaped.length, 0);
      await page.close();
    }
  } finally {
    await browser.close();
    await close();
  }
});
