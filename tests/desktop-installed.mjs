// CI only. A disposable loopback proxy denies the bootstrap API and supplies a login form
// and a page driver. The installed WebView, Rust bridge and node protocol are unmodified.
import './guard.ts';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { writeFileSync, mkdirSync, mkdtempSync, cpSync, readFileSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { join, resolve } from 'node:path';
import { desktopRound } from './desktop-cli-round.ts';
import { until } from './node-run-fixture.ts';

assert.equal(process.env.GITHUB_ACTIONS, 'true');
assert.equal(process.env.RUNNER_ENVIRONMENT, 'github-hosted');
assert.ok(['darwin', 'win32'].includes(process.platform));
const dist = mkdtempSync(join(process.env.RUNNER_TEMP, 'console-'));
cpSync(resolve('console/dist'), dist, { recursive: true });
const index = join(dist, 'index.html');
writeFileSync(index, readFileSync(index, 'utf8').replace('</body>', '<script src="/probe.js"></script></body>'));
const dest = resolve('desktop-evidence');
mkdirSync(dest, { recursive: true });
const events = [];
const counts = { downloads: 0, links: 0, joins: 0 };
let app, target, login, project, settled = false;
const path = '/' + randomBytes(16).toString('hex');
const start = performance.now();
function record(step, evidence) {
  events.push({ step, ms: Math.round(performance.now() - start), ...counts, evidence });
  writeFileSync(join(dest, 'native.json'), JSON.stringify(events, null, 2));
}
function capture(step) {
  const out = join(dest, step + '.png');
  try {
    if (process.platform === 'darwin') execFileSync('/usr/sbin/screencapture', ['-x', out], { timeout: 5000 });
    else execFileSync('powershell.exe', ['-NoProfile', '-Command', `
      Add-Type -AssemblyName System.Windows.Forms,System.Drawing
      $r=[System.Windows.Forms.Screen]::PrimaryScreen.Bounds
      $b=New-Object System.Drawing.Bitmap($r.Width,$r.Height)
      $g=[System.Drawing.Graphics]::FromImage($b)
      $g.CopyFromScreen(0,0,0,0,$r.Size)
      $b.Save($env:PROBE_IMAGE,[System.Drawing.Imaging.ImageFormat]::Png)
    `], { env: { ...process.env, PROBE_IMAGE: out }, timeout: 10000 });
  } catch { record('capture-unavailable'); }
}
const proxy = createServer((req, res) => {
  if (req.url === path && login) {
    res.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store' });
    res.end(`<form method="post" action="/login"><input type="hidden" name="credential" value="${login}"></form><script>document.forms[0].submit()</script>`);
    login = undefined;
    return;
  }
  if (req.url === '/settled') return res.end(String(settled));
  if (/^\/step\/(candidate|management|online|reconnected|chat|writable|submitting|sent|revoked|error)$/.test(req.url)) {
    const step = req.url.split('/').pop();
    record(step);
    if (['candidate', 'management', 'sent', 'error'].includes(step)) capture(step);
    return res.end('ok');
  }
  if (req.url.startsWith('/api/desktop/runtime/')) {
    counts.downloads++;
    res.writeHead(503);
    return res.end();
  }
  if (req.url === '/api/desktop/device/link-existing') counts.links++;
  if (req.url === '/api/node/join') counts.joins++;
  if (req.url.startsWith('/api/desktop/latest')) return res.end('{"version":null}');
  const headers = { ...req.headers, host: '127.0.0.1:' + target };
  if (headers.origin === origin) headers.origin = 'http://' + headers.host;
  const upstream = request({ hostname: '127.0.0.1', port: target, path: req.url, headers, method: req.method },
    reply => { res.writeHead(reply.statusCode, reply.headers); reply.pipe(res); });
  res.on('close', () => upstream.destroy());
  upstream.on('error', () => res.destroy());
  req.pipe(upstream);
});
proxy.listen(0, '127.0.0.1');
await once(proxy, 'listening');
const origin = 'http://127.0.0.1:' + proxy.address().port;
let b;
try {
  b = await desktopRound(dist, port => { target = port; return origin; });
  project = b.project;
  record('cli-preflight-completed', b.preflight);
  const before = counts.joins;
  login = b.host.auth.createLink().credential;
  writeFileSync(join(dist, 'probe.js'), `(async () => {
    const step = name => fetch('/step/' + name, { method: 'POST' });
    const wait = read => new Promise((resolve, reject) => {
      const end = performance.now() + 45000;
      function check() {
        const value = read();
        if (value) resolve(value);
        else if (performance.now() > end) reject(Error('timeout'));
        else setTimeout(check, 100);
      }
      check();
    });
    const el = selector => document.querySelector(selector);
    const trigger = stage => el('[data-desktop-stage="' + stage + '"]');
    try {
      if (!window.__TYCHO_DESKTOP_SCAN__) throw Error('not installed');
      if (!sessionStorage.getItem('linked')) {
        (await wait(() => trigger('candidate'))).click();
        const consent = () => el('dialog[open] [data-slot="link-existing"]:not(:disabled)');
        await wait(consent);
        await step('candidate');
        (await wait(() => [...document.querySelectorAll('dialog[open] button')]
          .find(b => /^(只聊天和管理|Chat and manage only)$/i.test(b.innerText.trim())))).click();
        await wait(() => !el('dialog[open]') && trigger('candidate'));
        const initial = (await (await fetch('/api/desktop/device')).json()).device;
        if (initial.execution_opt_in || initial.machine_uid || initial.execution_state !== 'console_only') throw Error('management');
        await step('management');
        trigger('candidate').click();
        (await wait(consent)).click();
        await wait(() => trigger('ready'));
        await step('online');
        sessionStorage.setItem('linked','1');
        location.reload();
        return;
      }
      await wait(() => trigger('ready') && window.__TYCHO_DESKTOP_DEVICE_STATE__?.stage === 'ready');
      await step('reconnected');
      location.hash = '/agents/${project}/chat';
      const form = '[data-slot="v1-chat-composer"]';
      await wait(() => el(form));
      await step('chat');
      // Chat renders before topic metadata and the live draft are attached. Input sent
      // to the disabled field is discarded when the live draft takes over.
      await wait(() => el('[data-slot="composer-origin-hint"][data-origin-state="ready"]'));
      const box = await wait(() => el(form + ' [role="combobox"] textarea:enabled:not([readonly])'));
      await step('writable');
      box.focus();
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(box,'在本机写入临时标记');
      box.dispatchEvent(new Event('input',{bubbles:true}));
      const send = await wait(() => el(form + ' button[type="submit"]:enabled'));
      await step('submitting');
      send.click();
      await wait(() => el('[data-slot="message-origin-badge"][data-origin-state="ready"]'));
      await step('sent');
      while (await (await fetch('/settled',{cache:'no-store'})).text() !== 'true') await new Promise(r => setTimeout(r,200));
      const device = (await (await fetch('/api/desktop/device')).json()).device;
      const reply = await fetch('/api/desktop/devices/' + device.install_id + '/revoke', {
        method:'POST', headers:{'content-type':'application/json'}, body:'{}'
      });
      if (!reply.ok) throw Error('revoke');
      await step('revoked');
    } catch { await step('error'); }
  })();`);
  const profile = join(b.home, '.tycho');
  // Both hosted desktops can have a 1024x768 screen, including system bars.
  writeFileSync(join(profile, 'desktop.json'), JSON.stringify({ server_url: origin + path, width: 970, height: 620 }));
  const env = { ...process.env, HOME: b.home, USERPROFILE: b.home, TYCHO_DESKTOP_HOME: profile,
    LOCALAPPDATA: join(b.home, 'AppData/Local'), APPDATA: join(b.home, 'AppData/Roaming'),
    TYCHO_PREFIX: join(b.home, 'empty'), TYCHO_DESKTOP_IGNORE_PATH_NODE: '1',
    TYCHO_NODE_SUMS_URL: origin + '/blocked', TYCHO_NODE_DIST_URL: origin + '/blocked' };
  delete env.TYCHO_DATA;
  for (const d of [env.LOCALAPPDATA, env.APPDATA]) mkdirSync(d, { recursive: true });
  app = spawn(process.argv[2], [], { env, stdio: 'ignore' });
  app.on('error', () => record('error'));
  record('desktop-start');
  const observed = step => until(() => {
    if (app.exitCode !== null || events.some(e => e.step === 'error')) throw Error('WebView check failed');
    return events.some(e => e.step === step);
  }, step, 120000);
  await observed('management');
  assert.equal(events.find(e => e.step === 'management').links, 0);
  b.verify();
  await observed('sent');
  const delivery = await b.dispatch();
  assert.deepEqual(delivery, b.preflight);
  record('receipt-and-marker', delivery);
  settled = true;
  await observed('revoked');
  b.verify();
  assert.equal(counts.downloads, 0);
  assert.equal(counts.links, 1);
  assert.equal(counts.joins, before);
  assert.equal(b.host.ledger.listDesktopClients().filter(c => !c.revoked_at).length, 0);
  record('cli-still-connected');
} finally {
  app?.kill();
  await b?.stop();
  proxy.closeAllConnections();
  proxy.close();
}
