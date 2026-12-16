// CI only. A disposable loopback proxy denies the bootstrap API and supplies a login form
// and a page driver. The installed WebView, Rust bridge and node protocol are unmodified.
import './guard.ts';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { writeFileSync, mkdirSync, mkdtempSync, cpSync, readFileSync } from 'node:fs';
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
let app, login, project, active, phase = 'preflight', revoke = false;
const bindResponses = [];
let path;
const start = performance.now();
function record(step, evidence) {
  events.push({ phase, step, ms: Math.round(performance.now() - start), ...counts, evidence });
  writeFileSync(join(dest, 'native.json'), JSON.stringify(events, null, 2));
}
function capture(step) {
  const out = join(dest, phase + '-' + step + '.png');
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
function intercept(req, res) {
  if (req.url === '/api/node/join') counts.joins++;
  if (req.url.startsWith('/api/desktop/runtime/') || req.url.startsWith('/blocked')) {
    counts.downloads++;
    res.writeHead(503).end();
    return true;
  }
  if (req.url === '/api/desktop/device/link-existing') counts.links++;
  if (req.url.startsWith('/api/desktop/latest')) {
    res.end('{"version":null}');
    return true;
  }
  if (active?.origin !== 'http://' + req.headers.host) return false;
  if (req.url === '/api/desktop/bind/complete') {
    const current = phase;
    res.on('finish', () => bindResponses.push({ phase: current, status: res.statusCode }));
  }
  if (req.url === path && login) {
    res.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store' });
    res.end(`<form method="post" action="/login"><input type="hidden" name="credential" value="${login}"></form><script>document.forms[0].submit()</script>`);
    login = undefined;
    return true;
  }
  if (req.url === '/phase') {
    res.end(revoke ? 'revoke' : phase);
    return true;
  }
  if (/^\/step\/(candidate|management|online|reconnected|chat|writable|submitting|sent|revoked|restart-rejected|unbound-sent|error)$/.test(req.url)) {
    const step = req.url.split('/').pop();
    record(step);
    if (['candidate', 'management', 'sent', 'restart-rejected', 'error'].includes(step)) capture(step);
    res.end('ok');
    return true;
  }
  return false;
}

async function closeApp() {
  const closed = once(app, 'close');
  assert.ok(app.kill());
  await closed;
  record('desktop-exited');
  active = undefined;
}

let round;
try {
  round = await desktopRound(dist, intercept);
  project = round.project;
  record('cli-preflight-completed', round.preflight);
  const before = counts.joins;
  writeFileSync(join(dist, 'probe.js'), `(async () => {
    const step = async name => {
      if (['candidate', 'management', 'sent', 'restart-rejected'].includes(name)) {
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      }
      await fetch('/step/' + name, { method: 'POST' });
    };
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
      const visit = await phase();
      if (visit === 'a-revoked') {
        await wait(() => trigger('revoked') && window.__TYCHO_DESKTOP_DEVICE_STATE__?.stage === 'revoked');
        const current = await fetch('/api/desktop/device');
        if (!current.ok || (await current.json()).device !== null) throw Error('rebound');
        await step('restart-rejected');
        await sendHere();
        await step('unbound-sent');
        return;
      }
      if (visit.endsWith('-first') && !sessionStorage.getItem(visit)) {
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
        sessionStorage.setItem(visit,'1');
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
      if (visit !== 'a-return') return;
      while (await phase() !== 'revoke') await new Promise(r => setTimeout(r,200));
      const device = (await (await fetch('/api/desktop/device')).json()).device;
      const reply = await fetch('/api/desktop/devices/' + device.install_id + '/revoke', {
        method:'POST', headers:{'content-type':'application/json'}, body:'{}'
      });
      if (!reply.ok) throw Error('revoke');
      await step('revoked');
    } catch { await step('error'); }
  })();`);
  // The shipped app allows only one instance. Close it completely on each
  // handoff. Both independent CLI nodes keep polling the same Host throughout.
  const { ledger } = round.host;
  const hash = value => createHash('sha256').update(value).digest('hex').slice(0, 12);
  const installs = new Set();
  const observed = step => until(() => {
    if (app.exitCode !== null || app.signalCode !== null || events.some(e => e.step === 'error')) throw Error('WebView check failed: ' + phase);
    return events.some(e => e.phase === phase && e.step === step);
  }, step, 120000);

  async function visit(client, name, n) {
    assert.ok(!active);
    active = client;
    phase = name;
    revoke = false;
    const { home, origin } = client;
    const profile = join(home, '.tycho');
    const env = { ...process.env, HOME: home, USERPROFILE: home, TYCHO_DESKTOP_HOME: profile,
      LOCALAPPDATA: join(home, 'AppData/Local'), APPDATA: join(home, 'AppData/Roaming'),
      WEBVIEW2_USER_DATA_FOLDER: join(home, 'webview'),
      TYCHO_PREFIX: join(home, 'empty'), TYCHO_DESKTOP_IGNORE_PATH_NODE: '1',
      TYCHO_NODE_SUMS_URL: origin + '/blocked', TYCHO_NODE_DIST_URL: origin + '/blocked' };
    delete env.TYCHO_DATA;
    for (const d of [env.LOCALAPPDATA, env.APPDATA]) mkdirSync(d, { recursive: true });
    path = '/' + randomBytes(16).toString('hex');
    login = round.host.auth.createLink().credential;
    writeFileSync(join(profile, 'desktop.json'), JSON.stringify({ server_url: origin + path, width: 970, height: 620 }));
    const priorLinks = counts.links;
    const first = name.endsWith('-first');
    const revoked = name === 'a-revoked';
    app = spawn(process.argv[2], [], { env, stdio: 'ignore' });
    app.on('error', () => record('error'));
    record('desktop-start');
    if (first) {
      await observed('management');
      assert.equal(events.find(e => e.phase === name && e.step === 'management').links, priorLinks);
      round.verify();
    }
    await observed(revoked ? 'unbound-sent' : 'sent');
    assert.equal(login === undefined, true);
    const replies = bindResponses.filter(r => r.phase === name).map(r => r.status);
    assert.ok(replies.length && replies.every(status => status === (revoked ? 403 : 200)), name + ' bind ' + replies);
    assert.equal(counts.links, priorLinks + Number(first));
    // The transcript can already contain a ready badge from the other device.
    // Require a new durable user message and its own installation proof.
    const id = await until(() => {
      const rows = ledger.listMessages({ limit: 50 })
        .filter(m => m.direction === 'in' && m.project_id === project && m.text === '在本机写入临时标记');
      assert.ok(rows.length <= n);
      return rows.length === n && rows.at(-1).id;
    }, name + ' 消息入账');
    const source = ledger.readMessageOrigins([id]).get(id);
    if (revoked) {
      assert.equal(source?.kind, 'browser');
      await round.refuse(id);
      record('new-origin-refused', { replies });
      return;
    }
    assert.equal(source?.kind, 'desktop');
    assert.ok(source.install_id);
    if (first) assert.ok(!installs.has(source.install_id));
    else assert.ok(installs.has(source.install_id));
    installs.add(source.install_id);
    assert.equal(ledger.listDesktopClients().length, installs.size);
    const delivery = await round.dispatch(client, id);
    record('receipt-and-marker', { ...delivery, installation: hash(source.install_id), message: hash(id), replies });
    return { id, delivery, install: source.install_id };
  }

  const first = await visit(round.a, 'a-first', 1);
  assert.deepEqual(first.delivery, round.preflight);
  await closeApp();
  const peer = await visit(round.b, 'b-first', 2);
  assert.notEqual(peer.delivery.target, first.delivery.target);
  await round.checkDisconnect(first.id);
  record('a-offline-refused-and-reconnected');
  await closeApp();
  const again = await visit(round.a, 'a-return', 3);
  assert.deepEqual(again.delivery, first.delivery);
  assert.equal(again.install, first.install);
  revoke = true;
  await observed('revoked');
  const verifyRevocation = () => {
    round.verify();
    assert.equal(counts.downloads, 0);
    assert.equal(counts.links, 2);
    assert.equal(counts.joins, before);
    const devices = ledger.listDesktopClients();
    assert.equal(devices.length, 2);
    const revoked = ledger.getDesktopClient(first.install);
    assert.ok(revoked?.revoked_at);
    assert.equal(revoked.execution_opt_in, false);
    assert.equal(revoked.machine_uid, null);
    assert.equal(revoked.node_id, null);
    assert.deepEqual(devices.filter(d => !d.revoked_at).map(d => d.machine_uid), [round.b.uid]);
  };
  verifyRevocation();
  await closeApp();
  await visit(round.a, 'a-revoked', 4);
  await round.refuse(again.id);
  record('old-origin-refused');
  verifyRevocation();
  await closeApp();
  const after = await visit(round.b, 'b-return', 5);
  assert.deepEqual(after.delivery, peer.delivery);
  assert.equal(after.install, peer.install);
  await closeApp();
  verifyRevocation();
  record('cli-still-connected');
} finally {
  if (app?.pid && app.exitCode === null && app.signalCode === null) await closeApp();
  await round?.stop();
}
