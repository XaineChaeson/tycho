// Measure a real cold dispatch navigation with Brotli and report resource body sizes from Edge.
// Run from repository root after build:console. Pass a different built worktree to compare revisions.
import './browser-policy.ts';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { chromium } from 'playwright';

const stage = spawn(process.execPath, ['tests/console-stage.ts'], {
  cwd: process.argv[2] ?? process.cwd(), stdio: ['pipe', 'pipe', 'inherit'],
  env: { ...process.env, TYCHO_WAVE2_STAGE: '1' },
});
let browser;
try {
  const lines = createInterface({ input: stage.stdout });
  const [line] = await once(lines, 'line');
  const seed = JSON.parse(line);
  browser = await chromium.launch(process.platform === 'win32' ? { channel: 'msedge' } : {});
  const login = await browser.newPage();
  await login.goto(seed.url + seed.login);
  await login.getByRole('button', { name: '进入', exact: true }).click();
  await login.waitForURL(/#\/dispatch/);
  const cookies = await login.context().cookies();
  await login.close();
  const context = await browser.newContext({ locale: 'zh-CN', viewport: { width: 1440, height: 900 } });
  await context.addCookies(cookies);
  const page = await context.newPage();
  const encodings = new Map();
  page.on('response', response => encodings.set(new URL(response.url()).pathname, response.headers()['content-encoding'] ?? 'identity'));
  await page.goto(seed.url + '/#/dispatch');
  await page.locator('[data-slot="v1-dispatch-page"]').waitFor();
  // A subscribed event stream stays open. Wait for all script and stylesheet transfers instead.
  await page.waitForFunction(() => document.readyState === 'complete' && document.fonts.status === 'loaded');
  const entries = await page.evaluate(() => performance.getEntriesByType('resource').map(r => ({
    path: new URL(r.name).pathname, raw: r.decodedBodySize, br: r.encodedBodySize,
  })));
  const files = entries.filter(r => /\.(js|css)$/.test(r.path)).map(file => {
    const bytes = readFileSync(join(process.argv[2] ?? process.cwd(), 'console/dist', file.path));
    const encoding = encodings.get(file.path);
    if (file.raw !== bytes.length || !file.br || !['br', 'identity'].includes(encoding)) {
      throw Error('Unexpected encoded response: ' + file.path);
    }
    const markers = ['KaTeX parse error', 'KaTeX_AMS-Regular'].filter(marker => bytes.includes(marker));
    return { ...file, encoding, markers };
  });
  if (!files.length) throw Error('No scripts or stylesheets observed');
  const totals = files.reduce((sum, f) => ({ raw: sum.raw + f.raw, br: sum.br + f.br }), { raw: 0, br: 0 });
  console.log(JSON.stringify({ browser: browser.version(), totals, files,
    katexAssets: entries.filter(r => /katex/i.test(r.path)).map(r => r.path) }, null, 2));
} finally {
  await browser?.close();
  stage.stdin.end();
  if (stage.exitCode === null) await once(stage, 'exit');
}
