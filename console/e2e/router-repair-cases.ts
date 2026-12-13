// A withdrawn target must keep its result reachable without pulling the user back or clipping focus.
// Prevents a lost install reply, a different login or a remount from starting authorization on its own.
// Also guards against unreachable settings links and undersized fields inside the lead sheet.
// Fast focus must keep the list painted and the install focus ring above the save bar.
// Tabbing into a tall candidate must expose the whole name in either direction.
// A focused installation failure must not grow underneath the save bar.
// Returning to a clipped placement select must reveal the field name as well as its value.
// The queued location must wrap, and an offscreen failure must be reachable without pulling focus.
// A single edit must read as singular and keep the save controls beside the edited column.
import { test, expect } from '@playwright/test';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test.describe('Repair on a touch screen', () => {
  test.use({ locale: 'zh-CN', hasTouch: true, viewport: { width: 390, height: 844 }, reducedMotion: 'reduce' });

  const repairs = ['success', 'wrong', 'unknown', 'inherit', 'changed', 'cancel', 'away', 'decline-away'];
  for (const role of ['router', 'lead']) for (const scenario of role === 'router' ? [...repairs, 'english', 'failure', 'offline', 'decline', 'decline-edge', 'decline-sliver', 'decline-moved', 'decline-tall'] : repairs) {
    const english = scenario === 'english' || scenario === 'offline';
    test(scenario === 'english' ? 'English save bar follows the settings column' : role + ' repairs an uninstalled executor in place: ' + scenario, async ({ page }) => {
      const temp = mkdtempSync(join(tmpdir(), 'tycho-repair-'));
      const child = fork(new URL('./router-repair-stage.mjs', import.meta.url), [role, scenario], {
        stdio: ['pipe', 'ignore', 'inherit', 'ipc'],
        env: { ...process.env, HOME: temp, TYCHO_DATA: temp, TYCHO_PREFIX: join(temp, 'prefix') },
      });
      const closed = once(child, 'close');
      try {
        const [{ url, login, project, lead, uid }] = await Promise.race([
          once(child, 'message'), closed.then(() => { throw Error('Repair stage exited during startup'); }),
        ]);
        const events: string[] = [];
        child.on('message', event => events.push(String(event)));
        const install = url + '/api/executors/updates/run';
        const requests: string[] = [];
        let signIn: Record<string, unknown> = {};
        page.on('request', r => {
          if (r.method() !== 'POST') return;
          if (r.url() === url + '/api/sign-ins') signIn = r.postDataJSON();
          if (r.url() === install || r.url() === url + '/api/sign-ins') requests.push(r.url());
        });
        await page.context().route('**/*', r => r.request().url().startsWith(url + '/') ? r.continue() : r.abort());
        await page.goto(url + login);
        const button = (name: string) => page.getByRole('button', { name, exact: true });
        await button(english ? 'Enter' : '进入').tap();
        await page.waitForURL(u => u.pathname === '/');
        const base = url + '/#/agents/' + project;
        await page.goto(base + '/settings?section=' + (lead ? 'team' : 'runtime'));
        if (scenario.startsWith('decline')) {
          if (lead) await button('编辑发布分管').tap();
          await page.addStyleTag({content:'.router-fields p[role=status] {font-size:20px}'});
          const pane = lead ? page.locator('[data-slot=sheet] > .overflow-y-auto') : page.locator('[data-slot=agent-settings-layout]');
          const policy = page.getByRole('combobox', {name:'候选机器全部离线时'});
          await policy.selectOption('fallback_host');
          const rows = page.locator('[data-slot=placement-fields] input[type=checkbox]');
          await expect(rows).toHaveCount(34);
          await rows.last().focus();
          await page.keyboard.press('Tab');
          const start = button('安装 Harness');
          await expect(start).toBeFocused();
          const edge = scenario === 'decline-edge';
          const sliver = scenario === 'decline-sliver';
          const moved = scenario === 'decline-moved';
          const tall = scenario === 'decline-tall';
          if (tall) await page.addStyleTag({content:'.router-fields p[tabindex="0"] {font-size:72px}'});
          const away = !edge && scenario !== 'decline';
          if (edge) await page.addStyleTag({content:'.router-fields p[tabindex="0"] {font-size:36px}'});
          if (edge) await start.evaluate(el => {
            const bottom = document.querySelector('[data-slot=agent-settings-layout]')!.getBoundingClientRect().bottom;
            el.closest('[data-slot=agent-settings-layout]')!.scrollTop += el.getBoundingClientRect().bottom - bottom + 5;
          });
          const pending = page.getByRole('status').filter({hasText:'正在提交安装请求'});
          const result = page.getByRole('status').filter({hasText:'原请求未获准安装'});
          const jump = button('查看本次结果');
          await page.route(install, async route => {
            await expect(pending).toBeFocused();
            if (away) await pane.evaluate(el => {el.scrollTop = 0;});
            if (moved) await page.locator('[data-slot=agent-settings-save-bar] button').first().focus();
            const ack = once(child,'message');
            child.send('revoke');
            await ack;
            await route.continue();
          });
          const response = page.waitForResponse(install);
          await page.keyboard.press('Enter');
          expect((await response).status()).toBe(400);
          await expect(result).toContainText('核对项目权限、登录和档位');
          if (away) {
            await expect.soft(result).not.toBeFocused();
            expect(await pane.evaluate(el => el.scrollTop)).toBe(0);
            if (moved) await expect(page.locator('[data-slot=agent-settings-save-bar] button').first()).toBeFocused();
            await expect(jump).toBeInViewport({ratio:1});
            if (sliver) {
              // The result, rather than its shorter predecessor, must remain reachable at 8px exposure.
              await result.evaluate(el => {
                const pane = el.closest('[data-slot=agent-settings-layout]')!;
                pane.scrollTop += el.getBoundingClientRect().top - pane.getBoundingClientRect().bottom + 8;
              });
              await expect(result).toBeInViewport({ratio:0.05});
              await expect(result).not.toBeInViewport({ratio:0.2});
              await expect(jump).toBeInViewport({ratio:1});
            }
            if (lead) await jump.tap();
            else {
              await page.locator('[data-slot=agent-settings-save-bar] button').last().focus();
              await page.keyboard.press('Tab');
              await expect(jump).toBeFocused();
              await page.keyboard.press('Enter');
            }
          }
          await expect(result).toBeFocused();
          await expect(jump).toHaveCount(0);
          await expect.poll(() => result.evaluate((el, oversized) => {
            const box = el.getBoundingClientRect();
            const pane = el.closest('[data-slot=agent-settings-layout], [data-slot=sheet] > .overflow-y-auto')!.getBoundingClientRect();
            const style = getComputedStyle(el);
            const ring = style.outlineStyle === 'none' ? 0 : parseFloat(style.outlineWidth) + parseFloat(style.outlineOffset);
            if (oversized) return box.height > pane.height && box.top < pane.top+32 ? box.top-pane.top-ring : -1;
            return Math.min(box.top-pane.top,pane.bottom-box.bottom)-ring;
          }, tall)).toBeGreaterThanOrEqual(0);
          await expect(policy).toHaveValue('fallback_host');
          expect(events).toEqual(['revoked']);
          expect(requests).toEqual([install]);
          return;
        }
        if (scenario === 'offline') {
          const badge = page.getByText('Waiting for a hosted machine', {exact:true});
          const tile = badge.locator('xpath=ancestor::dt/..');
          await expect.soft(tile).toContainText(/workstation-b.*offline.*resume/);
          await page.addStyleTag({content:'[data-slot=v1-agent-effective-runtime] dt span {font-size:20px}'});
          for (const width of [1440, 1920]) {
            await page.setViewportSize({width, height:900});
            expect.soft(await tile.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
          }
          return;
        }
        if (english) {
          const offline = page.getByRole('combobox', { name: 'When all pool machines are offline' });
          await offline.selectOption('fallback_host');
          const bar = page.locator('[data-slot="agent-settings-save-bar"]');
          const status = bar.getByRole('status');
          const apply = bar.getByRole('button').last();
          await expect.soft(status).toHaveText('1 unsaved change');
          await expect.soft(apply).toHaveText('Apply 1 change');
          await page.locator('select[name="router_tier"]').selectOption('standard');
          await expect(status).toHaveText('2 unsaved changes');
          await expect(apply).toHaveText('Apply 2 changes');
          for (const width of [390, 1440, 1920]) {
            await page.setViewportSize({ width, height: 900 });
            const panel = await page.locator('[data-slot="agent-settings-panel"]').boundingBox();
            const right = await apply.boundingBox();
            expect.soft((await status.boundingBox())!.x).toBeCloseTo(panel!.x, 0);
            expect.soft(right!.x + right!.width).toBeCloseTo(panel!.x + panel!.width, 0);
          }
          const account = page.locator('select[name="router_account"]');
          const ref = await account.locator('option').filter({ hasText: 'reader@example.test' }).getAttribute('value');
          await page.emulateMedia({reducedMotion:'no-preference'});
          await account.selectOption(ref!);
          await account.focus();
          await expect(account).toBeFocused();
          const focus = await account.evaluate(el => {
            const style = getComputedStyle(el);
            return {transition:style.transitionProperty, outline:parseFloat(style.outlineWidth)};
          });
          expect.soft(focus.transition).not.toMatch(/border|all/);
          expect.soft(focus.outline).toBeGreaterThan(0);
          await page.emulateMedia({reducedMotion:'reduce'});
          const start = button('Install and Authorize');
          await expect(start).toBeEnabled();
          await start.focus();
          await page.keyboard.press('Tab');
          await page.keyboard.press('Shift+Tab');
          await expect(start).toBeFocused();
          const selected = page.locator('[data-slot="placement-fields"] label:has(input:checked)');
          const background = () => selected.evaluate(el => getComputedStyle(el).backgroundColor);
          const emphasized = await background();
          const ring = await start.evaluate(el => {
            el.scrollIntoView({block:'end', behavior:'instant'});
            const rect = el.getBoundingClientRect();
            const style = getComputedStyle(el);
            const edge = document.querySelector('[data-slot="agent-settings-save-bar"]')!.getBoundingClientRect().top;
            const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.bottom - 1);
            return {visible:el.matches(':focus-visible'), hit:el.contains(hit),
              clearance:edge - rect.bottom - parseFloat(style.outlineWidth) - parseFloat(style.outlineOffset)};
          });
          expect(ring.visible && ring.hit).toBe(true);
          expect.soft(ring.clearance).toBeGreaterThanOrEqual(0);
          await account.focus();
          expect(await background()).not.toBe(emphasized);
          await page.setViewportSize({width:360, height:800});
          await page.evaluate(() => { document.documentElement.style.fontSize = '20px'; });
          const placement = page.locator('[data-slot="placement-fields"] label').first();
          const location = placement.locator('select');
          await offline.focus();
          await expect(offline).toBeInViewport({ratio:1});
          // Recreate a passive scroll with just the lower edge of the previous control showing.
          const exposed = await location.evaluate(el => {
            const pane = el.closest('[data-slot="agent-settings-layout"]')!;
            const top = pane.getBoundingClientRect().top;
            pane.scrollTop += el.getBoundingClientRect().bottom - top - 14;
            return el.getBoundingClientRect().bottom - top;
          });
          expect(Math.abs(exposed - 14)).toBeLessThan(1);
          await page.keyboard.press('Shift+Tab');
          await expect(location).toBeFocused();
          await expect(location).toBeInViewport({ratio:1});
          await expect(placement).toBeInViewport({ratio:1});
          const rows = page.locator('[data-slot="placement-fields"] input[type="checkbox"]');
          await expect(rows).toHaveCount(34);
          await page.addStyleTag({content:'[data-slot=placement-fields] label:has(input) {font-size:20px}'});
          const longName = rows.nth(18).locator('..');
          await expect(longName).toContainText('acceleratedReleaseEngineeringWorkstation');
          for (const reverse of [true, false]) {
            const neighbor = rows.nth(reverse ? 19 : 17);
            await neighbor.focus();
            await expect(neighbor).toBeInViewport({ratio:1});
            const before = await longName.evaluate((el, up) => {
              el.scrollIntoView({block:'center',behavior:'instant'});
              const pane = el.closest('fieldset')!.querySelector('div')!;
              const edge = pane.getBoundingClientRect();
              const box = el.getBoundingClientRect();
              pane.scrollTop += up ? box.top - edge.top + 52 : box.bottom - edge.bottom - 52;
              const clipped = el.getBoundingClientRect();
              return Math.max(edge.top - clipped.top, clipped.bottom - edge.bottom);
            }, reverse);
            expect(Math.abs(before - 52)).toBeLessThanOrEqual(1);
            await page.keyboard.press(reverse ? 'Shift+Tab' : 'Tab');
            await expect(rows.nth(18)).toBeFocused();
            await expect.soft(longName).toBeInViewport({ratio:1});
          }
          const list = await rows.evaluateAll(items => {
            const pane = items[0].closest('fieldset')!.querySelector('div')!;
            pane.scrollTop = pane.scrollHeight;
            (items.at(-1) as HTMLElement).focus();
            // Paint containment can leave a blank composited frame even when hit testing succeeds.
            const box = items.at(-1)!.getBoundingClientRect();
            return {paint:getComputedStyle(pane).contain, hit:document.elementFromPoint(box.x + 2, box.y + 2) === items.at(-1)};
          });
          expect(list.hit).toBe(true);
          expect(list.paint).not.toMatch(/strict|paint|content/);
          expect(requests).toEqual([]);
          return;
        }
        const edit = button('编辑发布分管');
        if (scenario === 'inherit') {
          const links = page.locator('[data-v1-agent-tab], [data-settings-section]');
          await expect(links).toHaveCount(13);
          for (const width of [360, 390, 1024, 1440]) {
            await page.setViewportSize({ width, height: 844 });
            const clipped = await links.evaluateAll(items => items.filter(el => {
              const box = el.getBoundingClientRect();
              const nav = el.closest('nav')!.getBoundingClientRect();
              return box.height < 40 || box.width < 40 || box.left < nav.left - 1 ||
                box.right > nav.right + 1 || el.scrollWidth > el.clientWidth + 1;
            }).map(el => el.textContent));
            expect.soft(clipped, 'Navigation at ' + width).toEqual([]);
            if (!lead) {
              const shortcuts = page.locator('[data-slot="v1-settings-runtime"] a');
              await expect(shortcuts).toHaveCount(4);
              const small = await shortcuts.evaluateAll(items => items.filter(el =>
                el.getBoundingClientRect().height < 40).map(el => el.textContent));
              expect.soft(small, 'Runtime links at ' + width).toEqual([]);
            }
          }
          await page.setViewportSize({ width: 390, height: 844 });
        }
        if (lead) await edit.tap();
        if (lead && scenario === 'inherit') {
          const editor = page.locator('[data-slot="v1-lead-editor"]');
          const advanced = editor.locator('details > summary').filter({ hasText: '托管、权限与派发' });
          await advanced.tap();
          const permissions = editor.getByRole('checkbox', { name: '单独设置交付权限' });
          await permissions.check();
          const inputs = editor.locator('summary:visible, input[name^="lead-"], details[open] label, details[open] select');
          expect.soft(await inputs.evaluateAll(items => items.filter(el => el.getBoundingClientRect().height < 40)
            .map(el => el.getAttribute('name') || el.tagName))).toEqual([]);
          await permissions.uncheck();
          await advanced.tap();
        }
        const account = page.locator('select[name="router_account"]');
        const option = account.locator('option').filter({ hasText: 'reader@example.test' });
        const ref = await option.getAttribute('value');
        const inherited = ['inherit', 'changed'].includes(scenario);
        const value = inherited ? '' : ref!;
        const source = page.locator('.router-fields').getByText(lead ? /继承项目总控/ : /继承全局设置/);
        const policy = page.getByRole('combobox', { name: '候选机器全部离线时' });
        if (inherited) {
          await expect(account).toHaveValue('');
          await expect(source).toContainText('reader@example.test');
          await expect(account).toHaveAccessibleDescription(/reader@example\.test/);
          await policy.selectOption('fallback_host');
        } else await account.selectOption(value);
        const start = button('安装并授权');
        await expect(start).toBeEnabled();
        await expect(page.getByText(/需你本人确认/)).toContainText('reader@example.test');
        if (scenario === 'unknown') await page.route(install, async route => {
          await route.fetch();
          await route.abort('failed');
        });
        await page.evaluate(() => {
          document.addEventListener('click', () => document.body.dataset.clicks = String(Number(document.body.dataset.clicks ?? 0) + 1));
        });
        const posted = page.waitForRequest(install);
        const response = scenario === 'unknown' ? null : page.waitForResponse(install);
        await start.tap();
        const body = (await posted).postDataJSON();
        expect(body.inherit).toEqual(inherited
          ? { source: lead ? 'project' : 'global', account: ref, tier: '', own: null, lead_id: lead }
          : undefined);
        expect(body).toMatchObject({
          machine_ids: ['workstation-b'], executor: 'codex', approvals: [[uid, null, 'a'.repeat(64), 'install', project]],
          authorize: { account: ref, mode: 'machine', access: 'readonly' },
        });
        await expect.poll(() => events).toEqual(['install']);
        if (scenario !== 'unknown') await expect(button('取消后续授权')).toBeVisible();
        if (scenario === 'away') {
          const status = page.getByRole('status').filter({hasText:'workstation-b'});
          await expect(status).toContainText('安装中');
          await expect(status).toBeFocused();
          const pane = lead ? page.locator('[data-slot=sheet] > .overflow-y-auto') : page.locator('[data-slot=agent-settings-layout]');
          await pane.evaluate(el => {el.scrollTop = 0;});
          await expect(status).not.toBeInViewport();
          child.send('failed');
          const jump = button('查看安装失败的机器');
          await expect(jump).toBeInViewport({ratio:1});
          await expect(status).toBeFocused();
          expect(await pane.evaluate(el => el.scrollTop)).toBe(0);
          await expect(account).toHaveValue(value);
          expect.soft(await jump.evaluate(el => innerHeight - el.getBoundingClientRect().bottom)).toBeGreaterThanOrEqual(4);
          await jump.tap();
          await expect(status).toBeFocused();
          await expect(status).toBeInViewport({ratio:1});
          await expect(jump).toHaveCount(0);
          await page.keyboard.press('Tab');
          await expect(start).toBeFocused();
          expect(requests).toEqual([install]);
          expect(events).toEqual(['install']);
          return;
        }
        if (scenario === 'failure') {
          const status = page.getByRole('status').filter({hasText:'workstation-b'});
          await page.addStyleTag({content:'.router-fields p[role=status] {font-size:20px}'});
          await expect(status).toContainText('安装中');
          await expect(status).toBeFocused();
          await status.evaluate(el => {
            const pane = el.closest('[data-slot="agent-settings-layout"]')!;
            pane.scrollTop += el.getBoundingClientRect().bottom - pane.getBoundingClientRect().bottom + 2;
          });
          await expect(status).toBeInViewport({ratio:1});
          // The first failure layout must be readable before the return link measures it.
          const first = await status.evaluateHandle(el => {
            let gap: number | undefined;
            const observer = new MutationObserver(() => {
              if (!el.textContent?.includes('上次安装未成功')) return;
              observer.disconnect();
              const pane = el.closest('[data-slot="agent-settings-layout"]')!;
              gap = pane.getBoundingClientRect().bottom - el.getBoundingClientRect().bottom;
            });
            observer.observe(el, {subtree:true, childList:true, characterData:true});
            return () => gap;
          });
          child.send('failed');
          await expect(status).toContainText('上次安装未成功');
          await expect(status).toBeFocused();
          await expect(status).toBeInViewport({ratio:1});
          await expect(button('查看安装失败的机器')).toHaveCount(0);
          expect(await first.evaluate(read => read())).toBeGreaterThanOrEqual(4);
          expect(requests).toEqual([install]);
          expect(events).toEqual(['install']);
          return;
        }
        if (scenario === 'cancel') {
          const status = page.getByRole('status').filter({ hasText: 'workstation-b' });
          await page.addStyleTag({ content: '.router-fields p[role=status] { font-size: 20px }' });
          const progress = status.getByText('安装中', { exact: true });
          await expect(progress).toBeVisible();
          await button('取消后续授权').tap();
          await expect(status).toBeFocused();
          await expect(status).toContainText('不再自动打开授权');
          expect(await progress.evaluate(el => {
            const word = document.createRange();
            word.selectNodeContents(el);
            return word.getClientRects().length;
          })).toBe(1);
          child.send('installed');
          await expect(button('在此机授权')).toBeEnabled();
          expect(requests).toEqual([install]);
          expect(events).toEqual(['install']);
          return;
        }
        child.send('installed');
        if (scenario === 'changed') {
          await expect(source).toContainText('other@example.test');
          await expect(button('在此机授权')).toBeVisible();
          await expect(account).toHaveValue('');
          await expect(policy).toHaveValue('fallback_host');
          expect(requests).toEqual([install]);
          expect(events).toEqual(['install']);
          const candidate = page.getByRole('checkbox', {name:/workstation-b/});
          const save = lead ? button('保存') : page.locator('[data-slot="agent-settings-save-bar"] button').last();
          await candidate.uncheck();
          await expect(save).toBeDisabled();
          await expect(page.getByRole('status').filter({hasText:'请至少勾选一台候选机器。'}).first()).toBeVisible();
          if (lead) {
            const footer = page.getByRole('dialog').locator('footer');
            await footer.locator('span[role=status], button').evaluateAll(elements => {
              for (const element of elements) (element as HTMLElement).style.fontSize = '20px';
            });
            const cancel = footer.getByRole('button', {name:'取消'});
            expect((await save.boundingBox())!.y).toBeCloseTo((await cancel.boundingBox())!.y, 0);
          }
          await candidate.check();
          await expect(save).toBeEnabled();
          await expect(policy).toHaveValue('fallback_host');
          return;
        }
        if (scenario === 'unknown') {
          await expect.poll(async () => {
            const status = await page.request.get(url + '/api/executors/updates');
            return (await status.json()).jobs[0]?.state;
          }).toBe('succeeded');
          await button('重新核对').tap();
          await expect(button('在此机授权')).toBeVisible();
          await expect(account).toHaveValue(value);
          expect(requests).toEqual([install]);
          expect(events).toEqual(['install']);
          return;
        }
        const result = await (await response!).json();
        expect(result.authorize_job).toBeTruthy();
        expect(result.queued).toMatchObject([{ id: result.authorize_job, machine_uid: uid, executor: 'codex' }]);
        await expect(page.getByText('TEST-ONLY', { exact: true })).toBeVisible();
        await expect(page.getByText('请使用「reader@example.test」授权。')).toBeVisible();
        await expect(page.locator('body')).toHaveAttribute('data-clicks', '1');
        expect(events).toEqual(['install', 'sign-in']);
        const { install_once, ...scope } = signIn;
        expect(Boolean(result.authorize_once) && install_once === result.authorize_once).toBe(true);
        expect(scope).toMatchObject({
          project_id: project, machine_uid: uid, machine: 'workstation-b', executor: 'codex', install_job: result.authorize_job,
        });
        child.send(scenario === 'wrong' ? 'wrong' : 'success');
        if (scenario === 'wrong') {
          await expect(button('替换本机登录')).toBeVisible();
          await expect(account).toHaveValue(value);
          expect(requests).toEqual([install, url + '/api/sign-ins']);
          return;
        }
        const verified = page.getByText(/已核实所选账号/);
        await expect(verified).toContainText('2.1.0');
        await expect(verified).toBeFocused();
        await expect(account).toHaveValue(value);
        const save = lead ? button('保存') : page.locator('[data-slot="agent-settings-save-bar"] button').last();
        await save.tap();
        await expect(save).toBeHidden();
        await page.reload();
        if (lead) await edit.tap();
        await expect(account).toHaveValue(value);
        if (inherited) {
          await expect(source).toContainText('reader@example.test');
          await expect(policy).toHaveValue('fallback_host');
        }
        if (lead) {
          await page.getByText('托管、权限与派发', {exact:true}).tap();
          for (const name of ['单独设置交付权限', '常驻置顶（不自动转入休眠）']) {
            const row = page.getByRole('checkbox', {name, exact:true}).locator('..');
            await row.scrollIntoViewIfNeeded();
            await expect(row).toBeVisible();
            expect(await row.evaluate(el => el.getBoundingClientRect().height)).toBeGreaterThanOrEqual(40);
          }
        }
        await page.goto(base + '/chat' + (lead ? '?lead=' + lead : ''));
        for (const state of ['新会话', '续接']) {
          const composer = page.locator('[data-slot="v1-chat-composer"]');
          await composer.locator('textarea').fill('核对本机登录 ' + state);
          await composer.getByRole('button', { name: '发送', exact: true }).tap();
          await expect(page.getByText('workstation-b · codex · reader@example.test · ' + state, { exact: true }).first()).toBeVisible();
          await page.reload();
        }
        expect(requests).toEqual([install, url + '/api/sign-ins']);
        expect(events).toEqual(['install', 'sign-in', '新会话', '续接']);
      } finally {
        child.stdin!.end();
        await closed;
        rmSync(temp, { recursive: true, force: true });
      }
    });
  }
});
