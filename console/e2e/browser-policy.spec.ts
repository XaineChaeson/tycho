// Guard redirects and background traffic even when no page route can see them.
import { connect } from 'node:net';
import { once } from 'node:events';
import { chromium, expect, test } from '@playwright/test';
import { browserBoundary, outsideLoopback } from './browser-policy';

test('browser network boundary rejects remote origins and closes its local sink', async () => {
  for (const url of ['https://fixture.invalid/', 'http://127.0.0.1@fixture.invalid/', 'wss://[2001:db8::1]/']) {
    expect(outsideLoopback(new URL(url))).toBe(true);
  }
  expect(outsideLoopback(new URL('http://127.0.0.1:4567/'))).toBe(false);
  expect(Symbol.for('tycho.test.browser.loopback') in chromium).toBe(true);
  const boundary = await browserBoundary({ PATH: 'fixture', VENDOR_TOKEN: 'fixture', HTTPS_PROXY: 'fixture' });
  try {
    expect(boundary.env.PATH).toBe('fixture');
    expect(boundary.env.VENDOR_TOKEN).toBeUndefined();
    expect(boundary.env.HTTPS_PROXY).toBeUndefined();
    expect(boundary.env.HOME).toBeTruthy();
    expect(boundary.args).toContain('--proxy-server=http://127.0.0.1:' + boundary.port);
    expect(boundary.args).toContain('--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE [::1]');
    const socket = connect(boundary.port, '127.0.0.1');
    const closed = once(socket, 'close');
    await once(socket, 'connect');
    await closed;
    expect(socket.bytesRead).toBe(0);
    expect(socket.bytesWritten).toBe(0);
  } finally {
    boundary.close();
  }
});
