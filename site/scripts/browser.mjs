// Use the same temporary home and loopback-only proxy as the Console suite.
import { browserChannel, browserTarget } from '../../scripts/browser-preflight.ts';
import { browserBoundary } from '../../scripts/browser-boundary.ts';

export { browserTarget };
export async function launchBrowser() {
  const { chromium } = await import('playwright');
  const boundary = await browserBoundary();
  try {
    const browser = await chromium.launch({ channel: browserChannel, env: boundary.env, args: boundary.args });
    browser.once('disconnected', boundary.close);
    return browser;
  } catch (error) {
    boundary.close();
    throw error;
  }
}
