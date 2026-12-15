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
import { desktopRound, linkDesktop } from './desktop-cli-round.ts';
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
let app, target, login, project, phase = 'initial';
const bindResponses = [];
let path;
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
  if (req.url === '/phase') return res.end(phase);
  if (/^\/step\/(candidate|management|online|reconnected|chat|writable|submitting|sent|again|revoked|restart-rejected|unbound-sent|error)$/.test(req.url)) {
    const step = req.url.split('/').pop();
    record(step);
    if (['candidate', 'management', 'sent', 'restart-rejected', 'error'].includes(step)) capture(step);
    return res.end('ok');
  }
  if (req.url.startsWith('/api/desktop/runtime/') || req.url.startsWith('/blocked')) {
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
    reply => {
      if (phase === 'restart' && req.url === '/api/desktop/bind/complete') bindResponses.push(reply.statusCode);
      res.writeHead(reply.statusCode, reply.headers);
      reply.pipe(res);
    });
  res.on('close', () => upstream.destroy());
  upstream.on('error', () => res.destroy());
  req.pipe(upstream);
});
proxy.listen(0, '127.0.0.1');
await once(proxy, 'listening');
const origin = 'http://127.0.0.1:' + proxy.address().port;
async function closeApp() {
  const closed = once(app, 'close');
  assert.ok(app.kill());
  await closed;
}

let round;
try {
  round = await desktopRound(dist, port => { target = port; return origin; });
  project = round.project;
  record('cli-preflight-completed', round.preflight);
  const before = counts.joins;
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
      const phase = async () => (await fetch('/phase', {cache:'no-store'})).text();
      const sendHere = async () => {
        const response = await fetch('/api/messages', { method:'POST', headers:{'content-type':'application/json'},
          body: JSON.stringify({project_id:'${project}', text:'在本机写入临时标记'}) });
        if (response.status !== 201) throw Error('send');
      };
      if (await phase() === 'restart') {
        await wait(() => trigger('revoked') && window.__TYCHO_DESKTOP_DEVICE_STATE__?.stage === 'revoked');
        const current = await fetch('/api/desktop/device');
        if (!current.ok || (await current.json()).device !== null) throw Error('rebound');
        await step('restart-rejected');
        await sendHere();
        await step('unbound-sent');
        return;
      }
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
      while (await phase() !== 'peer-done') await new Promise(r => setTimeout(r,200));
      await sendHere();
      await step('again');
      while (await phase() !== 'revoke') await new Promise(r => setTimeout(r,200));
      const device = (await (await fetch('/api/desktop/device')).json()).device;
      const reply = await fetch('/api/desktop/devices/' + device.install_id + '/revoke', {
        method:'POST', headers:{'content-type':'application/json'}, body:'{}'
      });
      if (!reply.ok) throw Error('revoke');
      await step('revoked');
    } catch { await step('error'); }
  })();`);
  const profile = join(round.home, '.tycho');
  // Both hosted desktops can have a 1024x768 screen, including system bars.
  const env = { ...process.env, HOME: round.home, USERPROFILE: round.home, TYCHO_DESKTOP_HOME: profile,
    LOCALAPPDATA: join(round.home, 'AppData/Local'), APPDATA: join(round.home, 'AppData/Roaming'),
    TYCHO_PREFIX: join(round.home, 'empty'), TYCHO_DESKTOP_IGNORE_PATH_NODE: '1',
    TYCHO_NODE_SUMS_URL: origin + '/blocked', TYCHO_NODE_DIST_URL: origin + '/blocked' };
  delete env.TYCHO_DATA;
  for (const d of [env.LOCALAPPDATA, env.APPDATA]) mkdirSync(d, { recursive: true });
  function launch() {
    // The launcher persists only the origin. Restore the single-use login URL,
    // leaving the existing installation identity and WebView profile in place.
    path = '/' + randomBytes(16).toString('hex');
    login = round.host.auth.createLink().credential;
    writeFileSync(join(profile, 'desktop.json'), JSON.stringify({ server_url: origin + path, width: 970, height: 620 }));
    app = spawn(process.argv[2], [], { env, stdio: 'ignore' });
    app.on('error', () => record('error'));
    record(phase === 'restart' ? 'desktop-restart' : 'desktop-start');
  }
  launch();
  const observed = step => until(() => {
    if (app.exitCode !== null || app.signalCode !== null || events.some(e => e.step === 'error')) throw Error('WebView check failed');
    return events.some(e => e.step === step);
  }, step, 120000);
  await observed('management');
  assert.equal(events.find(e => e.step === 'management').links, 0);
  round.verify();
  await observed('sent');
  const { ledger } = round.host;
  const nextMessage = n => {
    const rows = ledger.listMessages({ limit: 50 })
      .filter(m => m.direction === 'in' && m.project_id === project && m.text === '在本机写入临时标记');
    assert.equal(rows.length, n);
    return rows.at(-1).id;
  };
  const firstId = nextMessage(1);
  const delivery = await round.dispatch(round.a, firstId);
  assert.deepEqual(delivery, round.preflight);
  assert.equal(counts.links, 1);
  record('receipt-and-marker', delivery);
  const install = ledger.readMessageOrigins([firstId]).get(firstId).install_id;
  const peer = await linkDesktop(round, round.b);
  const peerId = await peer.send();
  assert.equal(nextMessage(2), peerId);
  const other = await round.dispatch(round.b, peerId);
  assert.notEqual(other.target, delivery.target);
  record('peer-receipt', other);
  phase = 'peer-done';
  await observed('again');
  const lastId = nextMessage(3);
  const again = await round.dispatch(round.a, lastId);
  assert.deepEqual(again, delivery);
  record('original-receipt', again);
  phase = 'revoke';
  await observed('revoked');
  const verifyRevocation = () => {
    round.verify();
    assert.equal(counts.downloads, 0);
    assert.equal(counts.links, 2);
    assert.equal(counts.joins, before);
    const devices = ledger.listDesktopClients();
    assert.equal(devices.length, 2);
    const revoked = ledger.getDesktopClient(install);
    assert.ok(revoked?.revoked_at);
    assert.equal(revoked.execution_opt_in, false);
    assert.equal(revoked.machine_uid, null);
    assert.equal(revoked.node_id, null);
    assert.deepEqual(devices.filter(d => !d.revoked_at).map(d => d.machine_uid), [round.b.uid]);
  };
  verifyRevocation();
  await closeApp();
  record('desktop-exited');
  phase = 'restart';
  launch();
  await observed('unbound-sent');
  assert.ok(bindResponses.length && bindResponses.every(status => status === 403));
  verifyRevocation();
  await round.refuse(lastId);
  const fresh = nextMessage(4);
  assert.equal(ledger.readMessageOrigins([fresh]).get(fresh)?.kind, 'browser');
  await round.refuse(fresh);
  record('old-and-new-origin-refused', { bindResponses });
  const afterId = await peer.send();
  assert.equal(nextMessage(5), afterId);
  const after = await round.dispatch(round.b, afterId);
  assert.deepEqual(after, other);
  record('peer-after-revoke', after);
  await closeApp();
  verifyRevocation();
  record('cli-still-connected');
} finally {
  if (app?.pid && app.exitCode === null && app.signalCode === null) await closeApp();
  await round?.stop();
  proxy.closeAllConnections();
  proxy.close();
}
