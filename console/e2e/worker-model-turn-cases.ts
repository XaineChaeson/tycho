// Real-browser regression for Worker model selection effective-turn transparency,
// queued-input frozen model display, draft/focus preservation, and rapid task switching.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';

const REPO = fileURLToPath(new URL('../..', import.meta.url));
const BARE_ULID_RE = /\b01[0-9A-HJKMNP-TV-Z]{24}\b/;

interface Stage {
  url: string;
  login: string;
  projectId: string;
  w0TaskId: string;
  runningTaskId: string;
  queuedMixedTaskId: string;
  explicitQueuedTaskId: string;
  switchTaskId: string;
}

async function startStage(): Promise<{ stage: Stage; stop: () => Promise<void> }> {
  const child = spawn(process.execPath, ['console/e2e/worker-model-stage.mjs'], {
    cwd: REPO,
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const closed = once(child, 'close');
  let stage: Stage | undefined;
  for await (const line of createInterface({ input: child.stdout })) {
    if (line.startsWith('{')) {
      stage = JSON.parse(line) as Stage;
      break;
    }
  }
  if (!stage) throw new Error('worker-model-stage failed to start');
  return {
    stage,
    stop: async () => {
      child.stdin.end();
      await closed;
    },
  };
}

test('Worker model picker shows effective turn, preserves draft/focus, labels queued inputs, and isolates rapid task switches', async ({ page }) => {
  const { stage, stop } = await startStage();
  const errors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(msg.text());
  });
  page.on('pageerror', (err) => errors.push(String(err)));
  await page.context().route('**/*', (route) => {
    const url = new URL(route.request().url());
    if (['127.0.0.1', 'localhost', '::1', '[::1]'].includes(url.hostname) || url.protocol === 'data:' || url.protocol === 'blob:') {
      return route.continue();
    }
    errors.push(`Blocked non-loopback browser request: ${url.origin}${url.pathname}`);
    return route.abort('blockedbyclient');
  });

  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(stage.url + stage.login);
    await page.getByRole('button', { name: '进入', exact: true }).click();
    await page.waitForSelector('[data-ui="v1"]');

    const taskUrl = (id: string) => `${stage.url}/#/agents/${encodeURIComponent(stage.projectId)}/work?view=list&task=${encodeURIComponent(id)}&tab=live`;
    const inspector = page.locator('[data-slot="v1-work-inspector"]');
    const picker = inspector.locator('button[aria-label^="选择执行器和模型"]');
    const composer = inspector.locator('textarea');

    // Changing the next input alone must leave the queued round at its default.
    await page.goto(taskUrl(stage.w0TaskId));
    await expect(picker).toContainText('下一条补充');
    await expect(picker).toContainText('沿用默认');
    await expect(inspector.locator('[data-slot="worker-round-effect"]')).toContainText('已排队轮次：沿用默认');

    const w0Draft = '请等第一轮结束后，再用 model-B 复核边界';
    await composer.fill(w0Draft);
    await expect(composer).toHaveValue(w0Draft);

    await picker.click();
    await expect(page.getByText(/仅改选不会改动已排队轮次；当前轮次尚无补充输入，若在启动前发送首条补充，将按新选择执行/)).toBeVisible();
    await expect(page.locator('[data-slot="worker-effect-summary"]')).toContainText('沿用默认（未发补充前）');
    await page.getByRole('button', { name: 'model-B', exact: true }).click();
    await page.getByRole('button', { name: '默认强度', exact: true }).click();

    await expect(picker).toContainText('claude · model-B');
    const w0Effect = inspector.locator('[data-slot="worker-round-effect"]');
    await expect(w0Effect).toContainText('待派发按默认；启动前发补充将按此新选执行');
    await expect(composer).toHaveValue(w0Draft);

    // Keyboard Esc returns focus to trigger without clearing draft.
    await picker.click();
    await expect(page.getByRole('button', { name: 'model-B', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await page.keyboard.press('Escape');
    await expect(picker).toBeFocused();
    await expect(composer).toHaveValue(w0Draft);

    // Sending a follow-up before launch on an unlocked default queue adopts model-B and locks the head input!
    await inspector.getByRole('button', { name: '发送补充' }).click();
    await expect(composer).toHaveValue('');
    await expect(inspector.locator('[data-slot="queued-input-model"]').first()).toHaveText('claude · model-B');
    await picker.click();
    await page.getByRole('button', { name: 'model-A', exact: true }).click();
    await page.getByRole('button', { name: '默认强度', exact: true }).click();
    await expect(w0Effect).toContainText('队头输入：claude · model-B（不受此项影响）');

    // Re-type draft on W0 for rapid-switch verification below.
    await composer.fill(w0Draft);

    // 1b. Explicitly locked queued task (A/high): appending a B/medium input before launch must keep queued round locked at A/high!
    await page.goto(taskUrl(stage.explicitQueuedTaskId));
    const expEffect = inspector.locator('[data-slot="worker-round-effect"]');
    await expect(picker).toContainText('claude · model-B · medium');
    await expect(expEffect).toContainText('已排队轮次：claude · model-A · high（不受此项影响）');
    await composer.fill('显式锁定任务启动前追加异选 B/medium');
    await inspector.getByRole('button', { name: '发送补充' }).click();
    await expect(inspector.locator('[data-slot="queued-input-model"]').first()).toHaveText('claude · model-B · medium');
    await expect(expEffect).toContainText('已排队轮次：claude · model-A · high（不受此项影响）');

    // Zero bare internal ULIDs visible in inspector.
    expect((await inspector.innerText()).match(BARE_ULID_RE)).toBeNull();

    // 2. Running multi-round task with heterogeneous queued inputs: shows running round model & per-input frozen models.
    await page.goto(taskUrl(stage.runningTaskId));
    await expect(picker).toContainText('codex · codex-C · medium');
    await expect(inspector.locator('[data-slot="worker-round-effect"]')).toContainText('当前第 2 轮：claude · model-A · high（不受此项影响）');
    const queuedModels = inspector.locator('[data-slot="queued-input-model"]');
    await expect(queuedModels).toHaveCount(2);
    await expect(queuedModels.nth(0)).toHaveText('沿用默认');
    await expect(queuedModels.nth(1)).toHaveText('claude · model-B · medium');
    expect((await inspector.innerText()).match(BARE_ULID_RE)).toBeNull();

    // 3. Rapid task switching preserves each task's own draft and selection cleanly.
    const switchDraft = '对照任务的独立草稿';
    await page.goto(taskUrl(stage.switchTaskId));
    await expect(picker).toContainText('codex · codex-C · medium');
    await composer.fill(switchDraft);

    await page.goto(taskUrl(stage.w0TaskId));
    await expect(picker).toContainText('claude · model-A');
    await expect(composer).toHaveValue(w0Draft);

    await page.goto(taskUrl(stage.switchTaskId));
    await expect(picker).toContainText('codex · codex-C · medium');
    await expect(composer).toHaveValue(switchDraft);

    expect(errors).toEqual([]);
  } finally {
    await stop();
  }
});
