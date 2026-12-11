// Catches raw project IDs, discarded anchors and long links clipping at the browser's minimum font size.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';
import type { ProjectKnowledgeAccess } from '../../shared/collaboration';

for (const theme of ['light', 'dark'] as const) {
  test.describe('Wiki links · ' + theme, () => {
    const mobile = theme === 'dark';
    test('opens a titled project reference at its section', async ({ playwright, channel }) => {
      const browser = await playwright.chromium.launch({channel, args: mobile ? ['--blink-settings=minimumFontSize=20'] : []});
      const page = await browser.newPage({
        viewport: mobile ? {width:390, height:844} : {width:1440, height:900},
        colorScheme:theme, reducedMotion:'reduce', hasTouch:mobile,
      });
      const child = spawn(process.execPath, ['tests/console-stage.ts'], {
        cwd:fileURLToPath(new URL('../..', import.meta.url)), stdio:['pipe','pipe','inherit'],
      });
      try {
        const lines = createInterface({input:child.stdout});
        const first = await lines[Symbol.asyncIterator]().next();
        if (first.done) throw Error('隔离服务未就绪');
        const stage = JSON.parse(first.value) as {url:string; project:string; login:string};
        await page.goto(stage.url + stage.login);
        await page.locator('#enter button').click();
        await page.waitForURL('**/#/dispatch');
        const access: ProjectKnowledgeAccess = await (await page.request.get(stage.url + '/api/projects/' + stage.project + '/collaboration')).json();
        const vault = access.wiki_vaults.find(v => v.name === '试跑知识库')!;
        const room = 'projects/' + stage.project + '/';
        const target = room + 'prod-snapshots-and-tasks';
        const title = '生产冻结快照防护与数据字典发布运维：交班前核对任务与恢复记录';
        const section = '恢复检查';
        const source = '生产快照交接手册';
        const notes = [
          {path:target + '.md', body:'# ' + title + '\n\n## ' + section + '\n\n核对最近一次恢复记录，再登记本班结论。'},
          {path:room + 'handover.md', body:'# ' + source + '\n\n## 交班前\n\n先阅读 [[' + target + ']]。\n\n需要复查时，直接打开 [[' + target + '#' + section + ']]。\n\n## 相关记录\n\n旧版记录：[[' + room + 'previous-handover]]。'},
        ];
        for (const note of notes) {
          const response = await page.request.post(stage.url + '/api/wiki/vaults/' + vault.id + '/pages', {
            headers:{Origin:stage.url}, data:{path:note.path, new_content:note.body, rationale:'记录交班要求'},
          });
          expect(response.ok(), await response.text()).toBe(true);
        }
        const route = mobile ? '/agents/' + stage.project + '/wiki' : '/wiki';
        await page.goto(stage.url + '/#' + route + '?' + new URLSearchParams({vault:vault.id,page:room + 'handover'}));
        const article = page.getByRole('article');
        const link = article.getByRole('link', {name:title, exact:true});
        await expect(link).toBeVisible();
        await expect(article).not.toContainText(/[0-9A-HJKMNP-TV-Z]{26}/);
        await page.evaluate(() => document.fonts.ready);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
        const layout = await link.evaluate(el => {
          const body = el.closest('.prose')!;
          const content = body.getBoundingClientRect();
          const rects = Array.from(el.getClientRects());
          return {rows:rects.length, fits:rects.every(r => r.left >= content.left - 1 && r.right <= content.right + 1),
            size:parseFloat(getComputedStyle(el).fontSize)};
        });
        expect(layout.fits).toBe(true);
        if (mobile) {
          expect(layout.size).toBeGreaterThanOrEqual(20);
          expect(layout.rows).toBeGreaterThan(1);
        }
        if (process.env.TYCHO_WIKI_SHOTS) {
          await page.screenshot({path:join(process.env.TYCHO_WIKI_SHOTS, 'wiki-wikilink-title-' + (mobile ? 'dark-390' : 'light') + '.png')});
        }
        await link.click();
        await expect(article.getByRole('heading', {name:title})).toBeVisible();
        await page.goBack();
        await article.getByRole('link', {name:title + ' · ' + section}).click();
        await expect(article.getByRole('heading',{name:section})).toBeFocused();
      } finally {
        await browser.close();
        if (child.exitCode === null && !child.signalCode) {
          const stopped = once(child,'close');
          child.stdin.end();
          await stopped;
        }
      }
    });
  });
}
