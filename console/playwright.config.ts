import { defineConfig } from '@playwright/test';
import './e2e/browser-policy';

// A pre-existing browser would bypass the local launch restrictions.
if (process.env.PW_TEST_CONNECT_WS_ENDPOINT) throw new Error('控制台测试只允许启动本地隔离浏览器');

// The browser smoke test: a few minutes through the built console on a real service.
// It is not part of `npm test`; run it with `npm run e2e`, which builds the console first.
export default defineConfig({
  testDir: 'e2e',
  use: { channel: !process.env.CI && (process.platform === 'darwin' || process.platform === 'win32') ? 'msedge' : undefined },
  outputDir: 'e2e/.results',
  timeout: 120_000,
  workers: 1,
  reporter: [['list']],
});
