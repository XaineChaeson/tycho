// Fixed-height drafts used to hide wrapped lines and leave an empty second row after sending.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { expect, test, type Locator } from '@playwright/test';

type Stage = {
  url: string;
  login: string;
  wave2: { chatId: string; cardId: string };
};

async function checkDraft(box: Locator, send: Locator, viewportHeight: number) {
  await expect(box).toBeEditable();
  await box.fill('甲');
  const height = () => box.evaluate(node => node.getBoundingClientRect().height);
  await expect.poll(height).toBeGreaterThan(0);
  const compact = await height();
  expect(compact).toBeLessThanOrEqual(36);
  await box.press('Shift+Enter');
  await box.press('Shift+Enter');
  expect(await height()).toBeGreaterThan(compact + 20);
  await box.fill('等待确认'.repeat(140));
  expect(await height()).toBeGreaterThan(compact + 20);
  await box.fill(Array.from({ length: 40 }, (_, i) => '核对第' + i + '行').join('\n'));
  await box.press('ControlOrMeta+End');
  await box.press('End');
  await box.press('x');
  const cap = Math.min(260, viewportHeight * 0.34);
  expect(Math.abs(await height() - cap)).toBeLessThan(1);
  const layout = await box.evaluate(node => ({
    caretAtEnd: (node as HTMLTextAreaElement).selectionEnd === (node as HTMLTextAreaElement).value.length,
    belowCaret: parseFloat(getComputedStyle(node).paddingBottom)
      + (parseFloat(getComputedStyle(node).lineHeight) - parseFloat(getComputedStyle(node).fontSize)) / 2,
    overflow: getComputedStyle(node).overflowY,
    transition: getComputedStyle(node).transitionProperty,
    remaining: node.scrollHeight - node.clientHeight - node.scrollTop,
    hidden: node.scrollHeight - node.clientHeight,
  }));
  expect(layout.overflow).toBe('auto');
  expect(layout.transition).not.toMatch(/height|all/);
  expect(layout.hidden).toBeGreaterThan(0);
  expect(layout.caretAtEnd).toBe(true);
  expect(layout.remaining).toBeLessThanOrEqual(Math.ceil(layout.belowCaret));
  await send.click();
  await expect(box).toHaveValue('');
  await expect.poll(height).toBe(compact);
}

test('chat and follow-up drafts grow to the viewport cap, keep the caret visible and collapse after sending', async ({ playwright }) => {
  const browser = await playwright.chromium.launch(process.platform === 'win32' && !process.env.CI ? { channel: 'msedge' } : {});
  const child = spawn(process.execPath, ['tests/console-stage.ts'], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
    env: { ...process.env, TYCHO_WAVE2_STAGE: '1' },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  try {
    let stage: Stage | undefined;
    for await (const line of createInterface({ input: child.stdout })) {
      if (line.startsWith('{')) { stage = JSON.parse(line) as Stage; break; }
    }
    if (!stage) throw new Error('隔离服务未就绪');
    const { chatId, cardId } = stage.wave2;
    const page = await browser.newPage({ baseURL: stage.url });
    await page.goto(stage.login);
    await page.getByRole('button', { name: '进入' }).click();
    for (const viewport of [{width: 1280, height: 900}, {width: 390, height: 640}]) {
      await page.setViewportSize(viewport);
      await page.goto('/#/agents/' + chatId + '/chat');
      await checkDraft(page.getByRole('textbox', {name:/发消息给/}), page.getByRole('button', {name:'发送', exact:true}), viewport.height);
      await page.goto('/#/agents/' + chatId + '/work?task=' + cardId);
      const note = page.getByRole('textbox', {name:/向该线程补充/});
      await checkDraft(note, note.locator('xpath=ancestor::form').getByRole('button', {name:/发送补充|附说明并续跑/}), viewport.height);
    }

    // Emulate an engine without native field-sizing and resize the pane without editing the value.
    await page.addInitScript(() => {
      const supports = CSS.supports.bind(CSS);
      CSS.supports = (property, value?: string) => property === 'field-sizing'
        ? false : value === undefined ? supports(property) : supports(property, value);
    });
    await page.reload();
    await page.addStyleTag({ content: 'textarea { field-sizing: fixed !important; }' });
    await page.goto('/#/agents/' + chatId + '/chat');
    const fallback = page.getByRole('textbox', { name: /发消息给/ });
    await page.setViewportSize({ width: 1280, height: 900 });
    await fallback.fill('对齐窗口'.repeat(28));
    const wideHeight = await fallback.evaluate(node => node.clientHeight);
    await page.setViewportSize({ width: 390, height: 640 });
    await expect.poll(() => fallback.evaluate(node => node.clientHeight)).toBeGreaterThan(wideHeight);
    await checkDraft(fallback, page.getByRole('button', {name:'发送', exact:true}), 640);
  } finally {
    child.stdin.end();
    if (child.exitCode === null) await once(child, 'exit');
    await browser.close();
  }
});
