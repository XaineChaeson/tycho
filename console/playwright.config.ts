import { defineConfig } from '@playwright/test';
import './e2e/browser-policy';

// Browser automation runs only inside the isolated CI job.
export default defineConfig({
  testDir: 'e2e',
  outputDir: 'e2e/.results',
  timeout: 120_000,
  workers: 1,
  reporter: [['list']],
});
