// Layout changes used to replace the active textarea and send the next keystroke to offset zero.
// Fixed-height drafts used to hide wrapped lines and leave an empty second row after sending.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { expect, test as base, type Locator } from '@playwright/test';

type Stage = {
  project: string;
  running: string;
  work: string;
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
  await box.press(process.platform === 'darwin' ? 'Meta+ArrowDown' : 'Control+End');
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

const test = base.extend<{ stage: Stage }>({
  stage: async ({}, use) => {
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
      await use(stage);
    } finally {
      child.stdin.end();
      if (child.exitCode === null) await once(child, 'exit');
    }
  },
});

test('chat and follow-up drafts grow to the viewport cap, keep the caret visible and collapse after sending', async ({ browser, stage }) => {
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
});

test('a late workspace measurement cannot move the next keystroke to the start of a task draft', async ({ page, stage }) => {
  await page.setViewportSize({ width: 390, height: 640 });
  await page.addInitScript(() => {
    // Hold only the workspace measurement. Textarea sizing and the rest of the UI stay live.
    window.ResizeObserver = class extends ResizeObserver {
      constructor(callback: ResizeObserverCallback) {
        super((entries, observer) => {
          if (entries[0].target.matches('[data-slot="v1-work-page"]')) {
            window.addEventListener('measure-work', () => {
              callback(entries, observer);
              callback(entries, observer);
            }, { once: true });
            document.body.dataset.measured = 'true';
          } else callback(entries, observer);
        });
      }
    };
  });
  await page.goto(stage.url + stage.login);
  await page.getByRole('button', { name: '进入' }).click();
  await page.goto(stage.url + '/#/agents/' + stage.wave2.chatId + '/work?task=' + stage.wave2.cardId);
  const box = page.getByRole('textbox', { name: /向该线程补充/ });
  const draft = Array.from({ length: 40 }, (_, i) => '核对第' + i + '行').join('\n');
  await box.fill(draft);
  await box.press(process.platform === 'darwin' ? 'Meta+ArrowDown' : 'Control+End');
  await expect(page.locator('body')).toHaveAttribute('data-measured', 'true');
  await expect(box).toHaveJSProperty('selectionEnd', draft.length);
  const original = await box.elementHandle();
  await page.evaluate(() => window.dispatchEvent(new Event('measure-work')));
  await expect(page.locator('dialog:modal textarea')).toBeVisible();
  const state = await box.evaluate((node, old) => [node === old, node === document.activeElement,
    (node as HTMLTextAreaElement).selectionEnd], original);
  await box.press('x');
  expect({ state, value: await box.inputValue() }).toEqual({ state: [true, true, draft.length], value: draft + 'x' });
});

test('task editing follows both breakpoints without stealing focus, crossing tasks or submitting twice', async ({ page, stage }) => {
  const { chatId, cardId } = stage.wave2;
  const box = page.getByRole('textbox', { name: /向该线程补充/ });
  const sheet = page.locator('dialog:modal');
  const send = box.locator('xpath=ancestor::form').locator('button[type=submit]');
  async function resize(width: number, height = 844) {
    await page.setViewportSize({ width, height });
    await expect(sheet).toHaveCount(width === 390 ? 1 : 0);
  }
  await page.goto(stage.url + stage.login);
  await page.getByRole('button', { name: '进入' }).click();
  const work = stage.url + '/#/agents/' + chatId + '/work?view=list&task=' + cardId;
  await page.goto(work);
  await box.fill('甲乙丙丁');
  await box.press('ArrowLeft');
  await box.press('Shift+ArrowLeft');
  await resize(390);
  await expect(box).toBeFocused();
  await expect(box).toHaveJSProperty('selectionDirection', 'backward');
  await page.keyboard.press('Shift+ArrowLeft');
  await page.keyboard.insertText('中');
  await expect(box).toHaveValue('甲中丁');
  await page.keyboard.press('Shift+ArrowRight');
  await resize(1440);
  await expect(box).toBeFocused();
  await expect(box).toHaveJSProperty('selectionDirection', 'forward');
  await page.keyboard.press('a');
  await expect(box).toHaveValue('甲中a');

  const abandon = page.locator('[data-slot="v1-work-inspector"]').getByRole('button', { name: '放弃任务' });
  const cancel = page.getByRole('button', { name: '取消', exact: true });
  const interrupt = page.locator('[data-slot="v1-work-row"]').getByRole('button', { name: '中断' });
  for (const action of [abandon, interrupt]) {
    await resize(1800);
    await action.click();
    await expect(cancel).toBeFocused();
    await page.setViewportSize({ width: 390, height: 844 });
    await expect.poll(() => page.locator('[data-slot="v1-work-inspector"]').evaluate(node => node.style.width)).toBe('100%');
    await expect(cancel).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(cancel).toHaveCount(0);
    await expect(sheet.locator('textarea')).toBeVisible();
    await abandon.click();
    await expect(cancel).toBeFocused();
    await page.setViewportSize({ width: 1440, height: 844 });
    await expect(cancel).toBeFocused();
    await cancel.click();
    await expect(sheet).toHaveCount(0);
  }

  await send.focus();
  await resize(390);
  await expect(send).toBeFocused();
  await resize(390, 480);
  await expect(send).toBeFocused();
  await expect(box).toBeInViewport();
  await page.keyboard.press('Escape');
  await expect(sheet).toHaveCount(0);
  await expect(page.locator('[data-task-open="' + cardId + '"]')).toBeFocused();

  const other = stage.url + '/#/agents/' + stage.project + '/work?task=';
  await page.goto(other + stage.running);
  await expect(box).toHaveValue('');
  await box.fill('另一个项目');
  await page.goto(other + stage.work);
  await expect(box).toHaveValue('');
  await page.goto(work);
  await expect(box).toHaveValue('甲中a');
  await expect(box).not.toBeFocused();

  const requests: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/tasks/' + cardId + '/inputs', async route => {
    requests.push(route.request().postDataJSON().text);
    await gate;
    await route.continue();
  });
  try {
    await send.click();
    await expect.poll(() => requests.length).toBe(1);
    await resize(1440);
    await expect(box).toBeDisabled();
    await expect(send).toBeDisabled();
    await send.evaluate(button => (button as HTMLButtonElement).form!.requestSubmit());
  } finally {
    release();
  }
  await expect(box).toHaveValue('');
  expect(requests).toEqual(['甲中a']);
});

test('Chinese composition spans dispatch layout changes and a shorter touch viewport', async ({ browser, stage }) => {
  const page = await browser.newPage({ baseURL: stage.url, viewport: { width: 1440, height: 900 }, hasTouch: true, isMobile: true });
  await page.goto(stage.login);
  await page.getByRole('button', { name: '进入' }).click();
  await page.goto('/#/dispatch?task=' + stage.wave2.cardId + '&tab=live');
  const box = page.getByRole('textbox', { name: /向该线程补充/ });
  await box.fill('前后');
  await box.press('ArrowLeft');
  const cdp = await page.context().newCDPSession(page);
  const sheet = page.locator('dialog:modal');
  for (const width of [390, 1440]) {
    await cdp.send('Input.imeSetComposition', { text: 'ni', selectionStart: 2, selectionEnd: 2 });
    await page.setViewportSize({ width, height: 844 });
    await expect(sheet).toHaveCount(width === 390 ? 1 : 0);
    if (width === 390) {
      await page.setViewportSize({ width, height: 460 });
      await expect(box).toBeInViewport({ ratio: 1 });
    }
    await expect(box).toBeFocused();
    await cdp.send('Input.insertText', { text: '你' });
    await expect(box).toHaveValue(width === 390 ? '前你后' : '前你你后');
  }
  // A different invoker was focused when the modal opened. Native close normally
  // returns to that button, which would commit the unfinished preedit text.
  await box.locator('xpath=ancestor::form').locator('button[type=submit]').focus();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(sheet).toHaveCount(1);
  for (const target of [box, sheet.getByRole('button', { name: '关闭检视器' }), sheet.locator('button[type=submit]')]) {
    expect.soft(await target.evaluate(node => Math.min(node.getBoundingClientRect().width, node.getBoundingClientRect().height))).toBeGreaterThanOrEqual(40);
  }
  await box.focus();
  await box.press(process.platform === 'darwin' ? 'Meta+ArrowDown' : 'Control+End');
  await cdp.send('Input.imeSetComposition', { text: 'ma', selectionStart: 2, selectionEnd: 2 });
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(sheet).toHaveCount(0);
  await cdp.send('Input.insertText', { text: '吗' });
  await expect(box).toHaveValue('前你你后吗');
  // Re-enter the draft after the picker disappears, before its queued focus return.
  await box.locator('xpath=ancestor::form').locator('button[aria-haspopup=dialog]').click();
  const picker = page.locator('[role=dialog][data-state=open]');
  await picker.evaluate(panel => {
    const draft = document.querySelector<HTMLTextAreaElement>('[data-slot="v1-dispatch-inspector"] textarea')!;
    const observer = new MutationObserver(() => {
      if (panel.isConnected) return;
      observer.disconnect();
      draft.focus();
    });
    observer.observe(document.body, { childList: true, subtree: true });
    panel.addEventListener('focusScope.autoFocusOnUnmount', () => { draft.dataset.pickerClosed = 'true'; });
  });
  await page.keyboard.press('Escape');
  await expect(box).toHaveAttribute('data-picker-closed', 'true');
  await expect(box).toBeFocused();
  await page.close();
});

test('desktop keyboard and accessibility tree reach the editor, and an open picker follows the sheet', async ({ page, stage }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(stage.url + stage.login);
  await page.getByRole('button', { name: '进入' }).click();
  await page.goto(stage.url + '/#/agents/' + stage.wave2.chatId + '/work?view=list&task=' + stage.wave2.cardId);
  const box = page.getByRole('textbox', { name: /向该线程补充/ });
  const trigger = box.locator('xpath=ancestor::form').locator('button[aria-haspopup=dialog]');
  const panel = page.locator('[role=dialog][data-state=open]');
  const cdp = await page.context().newCDPSession(page);
  await trigger.focus();
  await page.keyboard.press('Tab');
  await expect(box).toBeFocused();
  const { nodes } = await cdp.send('Accessibility.getFullAXTree');
  expect(nodes.some(n => !n.ignored && n.role?.value === 'textbox' && n.properties?.some(p => p.name === 'focused' && p.value.value))).toBe(true);
  await page.keyboard.insertText('键盘草稿');
  await page.keyboard.press('Shift+Tab');
  await expect(trigger).toBeFocused();
  await page.keyboard.press('Enter');
  for (const width of [1440, 720, 390, 720, 1920, 390, 1440]) {
    await page.setViewportSize({ width, height: 844 });
    await expect(page.locator('dialog:modal')).toHaveCount(width <= 720 ? 1 : 0);
    await expect(panel.locator('button').first()).toBeVisible();
    await expect(panel).toBeInViewport({ ratio: 1 });
    await expect.poll(() => panel.evaluate(el => {
      const { left, right, top, bottom } = el.getBoundingClientRect();
      return [left + 16, right - 16].every(x => [top + 16, bottom - 16].every(y => el.contains(document.elementFromPoint(x, y))));
    })).toBe(true);
    await expect.soft(panel.locator(':focus')).toHaveCount(1);
  }
  await page.keyboard.press('Escape');
  await expect(panel).toHaveCount(0);
  await expect(trigger).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(box).toBeFocused();
  await expect(box).toHaveValue('键盘草稿');
  await trigger.click();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.locator('dialog:modal [role=dialog][data-state=open]')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(panel).toHaveCount(0);
  await expect(trigger).toBeFocused();
  await expect(box).toBeVisible();
});

test('the picker cannot reclaim focus after the user has moved to another control', async ({ page, stage }) => {
  await page.goto(stage.url + stage.login);
  await page.getByRole('button', { name: '进入' }).click();
  const base = stage.url + '/#/agents/' + stage.wave2.chatId;
  for (const route of ['/work?task=' + stage.wave2.cardId, '/chat']) {
    await page.goto(base + route);
    const box = page.getByRole('textbox', { name: route === '/chat' ? /发消息给/ : /向该线程补充/ });
    const form = box.locator('xpath=ancestor::form');
    await box.fill('保留输入');
    const trigger = form.locator('button[aria-haspopup=dialog]').filter({ hasText: /.+/ }).first();
    const panel = page.locator('[role=dialog][data-state=open]');
    await trigger.click();
    await expect(panel).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(trigger).toBeFocused();
    for (const target of [box, form.locator('button[type=submit]')]) {
      await trigger.click();
      await panel.evaluate((content, next) => {
        const removed = new MutationObserver(() => {
          if (content.isConnected) return;
          removed.disconnect();
          next.focus();
        });
        removed.observe(document.body, { childList: true, subtree: true });
        content.addEventListener('focusScope.autoFocusOnUnmount', () => { next.dataset.returned = 'yes'; });
      }, await target.elementHandle());
      await page.keyboard.press('Escape');
      await expect(target).toHaveAttribute('data-returned', 'yes');
      expect.soft(await target.evaluate(el => document.activeElement === el), route + ' ' + await target.evaluate(el => el.tagName)).toBe(true);
      await expect(box).toHaveValue('保留输入');
    }
  }
});
