// Guards the documented Nginx upstream, Host listener selection and external device session.
import './guard.ts';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { freePort } from './helpers.ts';
import { signIn, stage } from './stage.ts';

test('Nginx and the setup instructions select the dedicated reverse proxy listener', () => {
  const guide = readFileSync(new URL('../docs/guide/remote-access.md', import.meta.url), 'utf8');
  const port = /http\.reverseProxyPort`[^\n]*?`(\d+)`/.exec(guide)?.[1];
  assert.ok(port && port !== '8787');
  assert.equal(/proxy_pass http:\/\/127\.0\.0\.1:(\d+);/.exec(guide)?.[1], port);
});

test('configured reverse proxy serves only outside routes and issues an origin-bound device session', async t => {
  const s = stage(t);
  const port = await freePort();
  const origin = 'https://tycho.example';
  const host = await s.start({}, { settings: { 'http.reverseProxyPort': port, 'http.publicUrl': origin } });
  const owner = await signIn(host);
  const base = 'http://127.0.0.1:' + port;
  const post = (path: string, headers: Record<string, string>) =>
    fetch(base + path, { method: 'POST', headers, redirect: 'manual' });
  const request = await post('/login/device', { Origin: origin });
  assert.equal(request.status, 303);
  const pending = request.headers.getSetCookie()[0]!.split(';')[0]!;
  const wait = () => fetch(base + '/login/device', { headers: { Cookie: pending }, redirect: 'manual' });
  const code = /<h1>(\d{6})<\/h1>/.exec(await (await wait()).text())?.[1];
  assert.ok(code);
  assert.equal((await owner.post('/api/admissions/approve', { kind: 'device', code })).status, 200);
  const admitted = await wait();
  assert.equal(admitted.status, 303);
  const session = admitted.headers.getSetCookie().find(value => value.startsWith('tycho='));
  assert.ok(session);
  for (const attribute of ['Secure', 'HttpOnly', 'SameSite=Lax']) assert.ok(session.split('; ').includes(attribute));
  const Cookie = session.split(';')[0]!;
  assert.equal((await post('/api/login-links', { Cookie, Origin: origin })).status, 404);
  const state = (url: string, cookie: string) => fetch(url + '/api/state', { headers: { Cookie: cookie } });
  assert.equal((await state(base, Cookie)).status, 200);
  assert.equal((await state(base, owner.cookie)).status, 401);
  assert.equal((await state(owner.base, Cookie)).status, 401);
  assert.equal((await post('/api/logout', { Cookie })).status, 403);
  assert.equal((await post('/api/logout', { Cookie, Origin: base })).status, 403);
  assert.ok((await post('/api/logout', { Cookie, Origin: origin })).ok);
  assert.equal((await state(base, Cookie)).status, 401);
});
