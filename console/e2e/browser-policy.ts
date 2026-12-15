import '../../tests/loopback.ts';
import { browserChannel } from '../../scripts/browser-preflight.ts';
import { browserBoundary } from '../../scripts/browser-boundary.ts';
import { chromium } from '@playwright/test';
export { chromium };
export { browserBoundary, outsideLoopback } from '../../scripts/browser-boundary.ts';

// Some smoke cases instantiate Chromium directly rather than using the
// browser fixture. Install the same policy at both launch sites.
const wrapped = Symbol.for('tycho.test.browser.loopback');
if (!(wrapped in chromium)) {
  const launch = chromium.launch.bind(chromium);
  chromium.launch = async (options = {}) => {
    if (options.executablePath || options.ignoreDefaultArgs || (options.channel && options.channel !== 'chromium')
      || options.args?.some(arg => /^--(?:user-data-dir|profile-directory|remote-debugging)/.test(arg))) {
      throw new Error('禁止自行选择浏览器或个人配置');
    }
    if (options.proxy || options.args?.some(arg => /^--(?:no-proxy|proxy-|host-resolver-rules)/.test(arg))) {
      throw new Error('浏览器测试禁止替换回环代理');
    }
    const boundary = await browserBoundary();
    try {
      const browser = await launch({ ...options, channel: browserChannel ?? options.channel, env: boundary.env, args: [...(options.args ?? []), ...boundary.args] });
      browser.once('disconnected', boundary.close);
      const newContext = browser.newContext.bind(browser);
      browser.newContext = async (contextOptions = {}) => {
        if (contextOptions.proxy) throw new Error('浏览器测试禁止指定代理');
        return newContext({ ...contextOptions, serviceWorkers: 'block' });
      };
      return browser;
    } catch (error) {
      boundary.close();
      throw error;
    }
  };
  Object.defineProperty(chromium, wrapped, { value: true });
}
