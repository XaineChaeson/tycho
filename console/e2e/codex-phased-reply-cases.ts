// Reloading a draft or an archive must neither drop a fragment nor leak progress into the answer.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';

for (const mode of ['complete', 'cut', 'progress']) {
  test('Codex phased reply across refresh and settlement: ' + mode, async ({ page }, info) => {
    const host = spawn(process.execPath, ['tests/codex-reply-stage.ts', mode], {
      cwd: fileURLToPath(new URL('../..', import.meta.url)), stdio: ['pipe', 'pipe', 'inherit'],
    });
    const closed = once(host, 'close');
    try {
      let stage: { url: string; login: string; project: string } | undefined;
      for await (const line of createInterface({ input: host.stdout })) {
        if (line.startsWith('{')) { stage = JSON.parse(line); break; }
      }
      if (!stage) throw new Error('Missing synthetic reply fixture');
      await page.setViewportSize({width: 1440, height: 900});
      await page.goto(stage.url + stage.login);
      await page.getByRole('button', { name: '进入', exact: true }).click();
      await page.goto(stage.url + '/#/agents/' + stage.project + '/chat');
      const answer = page.locator('[data-slot="v1-msg-agent"]');
      const body = answer.locator('[data-message-id]');
      const first = '三份记录都已核对。';
      const term = '条件排序（Conditional Sort）';
      const open = '这是典型的**' + term;
      const explanation = '排序键为 \\(x_t\\)。先把需要补签的记录放到前面，再按登记时间排列。同一时间登记的记录沿用原来的先后顺序。这样就能直接看到待办，也能回到清单逐条核对。';
      const last = '第二项需要补签，另外两项已通过。';
      const full = [first, open + '**应用。', explanation, last].join('\n\n');
      const checkFormatted = async (final: boolean) => {
        await expect(body.locator('strong')).toHaveText(term);
        await expect(body.locator('annotation')).toHaveText('x_t');
        const paragraphs = await body.locator('p').evaluateAll(nodes => nodes.map(node => {
          const copy = node.cloneNode(true) as Element;
          const formula = copy.querySelector('.katex');
          if (formula) formula.replaceWith('\\(' + formula.querySelector('annotation')?.textContent + '\\)');
          return copy.textContent;
        }));
        expect(paragraphs).toEqual([first, '这是典型的' + term + '应用。', explanation, ...(final ? [last] : [])]);
        await expect(answer).not.toContainText('正在核对');
        await expect(page.locator('body')).not.toContainText('PRIVATE_SENTINEL');
      };
      const measurements: Record<string, unknown>[] = [];
      const capture = async (phase: string) => {
        for (const [width, height] of [[390, 844], [1920, 1080], [1440, 900]]) {
          await page.setViewportSize({ width, height });
          await expect(page.locator('#chat-companion')).toHaveCount(width === 390 ? 0 : 1);
          await page.evaluate(() => document.fonts.ready);
          const strong = body.locator('strong');
          await strong.scrollIntoViewIfNeeded();
          await expect(strong).toBeInViewport();
          const metrics = await strong.evaluate(el => ({
            pageWidth: document.documentElement.scrollWidth,
            weight: Number(getComputedStyle(el).fontWeight),
            normal: Number(getComputedStyle(el.parentElement!).fontWeight),
            lines: el.getClientRects().length,
            text: el.parentElement!.textContent,
          }));
          const name = 'reply-' + phase + '-' + width;
          await page.screenshot({ path: info.outputPath(name + '.png'), animations: 'disabled' });
          console.log(name, JSON.stringify(metrics));
          measurements.push({ phase, width, height, ...metrics });
          expect(metrics.pageWidth).toBeLessThanOrEqual(width);
          expect(metrics.weight).toBeGreaterThan(metrics.normal);
        }
      };
      const checkFinal = async () => {
        await expect(answer).toHaveCount(1);
        await expect(answer.locator('[data-quotable]')).toHaveCount(1);
        await checkFormatted(true);
        await expect(answer.getByRole('button', { name: /执行 3 步/ })).toBeVisible();
      };
      if (mode === 'progress') {
        await expect(page.getByText('该请求未完成，已提交的操作如下')).toBeVisible();
        await expect(answer).toHaveCount(0);
        return;
      }
      await expect(answer).toContainText(first);
      await expect(answer.locator('[data-quotable]')).toHaveCount(0);
      if (mode === 'complete') {
        await expect(body.locator('p')).toHaveText([first, open]);
        await expect(body.locator('strong')).toHaveCount(0);
        await page.screenshot({ path: info.outputPath('reply-open.png'), animations: 'disabled' });
      }
      await page.reload();
      await expect(answer).toContainText(first);
      if (mode === 'complete') {
        await expect(body.locator('p')).toHaveText([first, open]);
        host.stdin.write('format\n');
        await checkFormatted(false);
        await expect(answer.locator('[data-quotable]')).toHaveCount(0);
        await capture('live');
      }
      await page.getByRole('button', { name: /正在回复.*已 3 步/ }).click();
      await expect(page.locator('[data-progress]')).toContainText('正在核对三份记录');
      await expect(answer).not.toContainText('正在核对');
      host.stdin.write('release\n');
      if (mode === 'cut') {
        for (const reload of [false, true]) {
          if (reload) await page.reload();
          await expect(answer.getByText('回复没有写完', { exact: true })).toHaveAttribute('role', 'status');
          await expect(answer.locator('[data-quotable]')).toHaveCount(0);
          await expect(answer.getByRole('button', { name: /引用/ })).toHaveCount(0);
        }
        return;
      }
      await checkFinal();
      await capture('final');
      await answer.getByRole('button', { name: /执行 3 步/ }).click();
      const sheet = page.getByRole('dialog');
      await expect(sheet.locator('[data-progress]')).toHaveText('进度：正在核对三份记录');
      // The collapsed audit record retains the answer, but the open process view must not repeat it.
      await expect(sheet).not.toContainText(first, { useInnerText: true });
      await expect(sheet).not.toContainText(last, { useInnerText: true });
      await expect(sheet).not.toContainText('PRIVATE_SENTINEL');
      await page.screenshot({ path: info.outputPath('reply-process.png'), animations: 'disabled' });
      await page.keyboard.press('Escape');
      await expect(sheet).toHaveCount(0);
      await page.reload();
      await checkFinal();
      const history = await page.request.get(stage.url + '/api/messages?project=' + stage.project + '&limit=50');
      const saved = (await history.json()).messages.filter((row: { direction: string }) => row.direction === 'out');
      expect(saved).toMatchObject([{ text: full, final: 1 }]);
      await answer.getByRole('button', { name: '引用', exact: true }).click();
      const card = page.locator('[data-quote-card]');
      await card.locator('button[aria-expanded=false]').click();
      await card.locator('p').evaluate(el => window.getSelection()!.selectAllChildren(el));
      await page.keyboard.press('Control+c');
      const paste = card.locator('textarea');
      await paste.press('Control+v');
      await expect(paste).toHaveValue(full);
      writeFileSync(info.outputPath('reply-source.json'), JSON.stringify({
        fixture: 'synthetic Codex', saved: saved[0].text, pasted: await paste.inputValue(),
      }, null, 2));
      await card.getByRole('button', { name: '移除引用' }).click();
      await page.getByRole('button', { name: '新对话', exact: true }).click();
      await page.getByRole('button', { name: '开启新对话', exact: true }).click();
      await expect(answer).toHaveCount(0);
      await page.getByRole('button', { name: '历史对话' }).click();
      await page.getByRole('button', { name: /查看话题/ }).click();
      await expect(page.getByRole('link', { name: '返回当前对话' })).toBeVisible();
      await checkFinal();
      await page.reload();
      await checkFinal();
      await capture('history');
      writeFileSync(info.outputPath('reply-layout.json'), JSON.stringify(measurements, null, 2));
    } finally {
      host.stdin.end();
      await closed;
    }
  });
}
