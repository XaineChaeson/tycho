// Page routes alone miss redirected requests, service workers and traffic
// initiated by Chromium itself. A fresh local sink never forwards any bytes.
import '../../tests/loopback.ts';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from '@playwright/test';

export function outsideLoopback(url: URL): boolean {
  return ['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol)
    && !['127.0.0.1', '[::1]'].includes(url.hostname);
}

export async function browserBoundary(source: NodeJS.ProcessEnv = process.env) {
  const deny = createServer(socket => socket.destroy());
  deny.listen(0, '127.0.0.1');
  await once(deny, 'listening');
  const address = deny.address();
  if (!address || typeof address === 'string') {
    deny.close();
    throw new Error('浏览器测试的回环代理启动失败');
  }
  const home = mkdtempSync(join(tmpdir(), 'tycho-browser-'));
  // Edge resolves Windows known folders before accepting a temporary debug profile.
  const local = join(home, 'AppData', 'Local');
  const roaming = join(home, 'AppData', 'Roaming');
  mkdirSync(local, { recursive: true });
  mkdirSync(roaming, { recursive: true });
  const env: Record<string, string> = {
    HOME: home, USERPROFILE: home, APPDATA: roaming, LOCALAPPDATA: local,
    XDG_CONFIG_HOME: home, XDG_CACHE_HOME: home, TMP: home, TEMP: home, TMPDIR: home,
  };
  for (const key of ['PATH', 'SystemRoot', 'SystemDrive', 'WINDIR', 'COMSPEC', 'PATHEXT',
    'LANG', 'LC_ALL', 'DISPLAY', 'WAYLAND_DISPLAY', 'XDG_RUNTIME_DIR', 'LD_LIBRARY_PATH']) {
    if (source[key]) env[key] = source[key];
  }
  return {
    env,
    port: address.port,
    args: [
      '--proxy-server=http://127.0.0.1:' + address.port,
      '--proxy-bypass-list=<-loopback>;127.0.0.1;[::1]',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE [::1]',
      // Avoid a driver-owned DX cache surviving the isolated Edge profile.
      ...(process.platform === 'win32' ? ['--use-angle=swiftshader'] : []),
      '--disable-background-networking', '--disable-component-update', '--disable-sync',
      '--disable-domain-reliability', '--disable-quic', '--dns-prefetch-disable',
      '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
    ],
    close() {
      deny.close();
      rmSync(home, { force: true, recursive: true, maxRetries: 5 });
    },
  };
}

// Some smoke cases instantiate Chromium directly rather than using the
// browser fixture. Install the same policy at both launch sites.
const wrapped = Symbol.for('tycho.test.browser.loopback');
if (!(wrapped in chromium)) {
  const launch = chromium.launch.bind(chromium);
  chromium.launch = async (options = {}) => {
    if (options.proxy || options.args?.some(arg => /^--(?:no-proxy|proxy-|host-resolver-rules)/.test(arg))) {
      throw new Error('浏览器测试禁止替换回环代理');
    }
    const boundary = await browserBoundary();
    try {
      const browser = await launch({ ...options, env: boundary.env, args: [...(options.args ?? []), ...boundary.args] });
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
