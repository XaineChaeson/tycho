// Refuse before builds, servers and tests. CI=true and old shell preferences are not consent.
import { networkInterfaces } from 'node:os';
import { resolve } from 'node:path';

const guidance = '未运行浏览器测试。本机网页和视觉验收请用 Ego Lite，缺工具请报告未测项。完整自动化请查看隔离 CI。';
function selectBrowser(): 'chromium' | 'msedge' | 'chrome' {
  const { CI, TYCHO_CI_BROWSER, TYCHO_DOCS_BROWSER, PW_TEST_CONNECT_WS_ENDPOINT, PW_TEST_REUSE_CONTEXT } = process.env;
  if (PW_TEST_CONNECT_WS_ENDPOINT || PW_TEST_REUSE_CONTEXT || TYCHO_DOCS_BROWSER) {
    throw Error(guidance + ' 请清除旧浏览器选择和连接设置。');
  }
  const [, entry, ...args] = process.argv;
  if (TYCHO_CI_BROWSER) {
    // ci-loopback.sh sets the marker only after entering its new network namespace.
    if (process.platform === 'linux' && CI === 'true' && TYCHO_CI_BROWSER === 'chromium'
      && !args.some(arg => arg.startsWith('--compat-browser'))
      && /^\/tmp\/ty-ci\.[\w]+\/home$/.test(process.env.HOME ?? '')
      && Object.keys(networkInterfaces()).join() === 'lo') return 'chromium';
    throw Error(guidance);
  }

  // Only a direct, single invocation can request a compatibility check. Never propagate it to workers.
  const compatible = ['site/scripts/check.mjs', 'site/scripts/capture.mjs', 'console/e2e/registry-browser.mjs'];
  if (entry && compatible.some(path => resolve(import.meta.dirname, '..', path) === resolve(entry))) {
    const flags = args.filter(arg => arg.startsWith('--compat-browser'));
    if (flags.length === 1 && args.length === (entry.endsWith('capture.mjs') ? 4 : 1)) {
      for (const channel of ['msedge', 'chrome', 'chromium'] as const) {
        if (flags[0] === '--compat-browser=' + channel && args.at(-1) === flags[0]) return channel;
      }
    }
  }
  throw Error(guidance);
}

export const browserTarget = selectBrowser();
export const browserChannel = browserTarget === 'chromium' ? undefined : browserTarget;
