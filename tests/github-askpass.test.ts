// Guards what the round's one-time helper answers (docs/design/code-sources.md §2). The host's
// token is for one endpoint: `https` on `github.com` itself, with its default port written out or
// left out. Everything else gets no answer at all — `http://`, a look-alike host, `www.`, another
// port — so the owner's token is never offered to a host it is not for.
//
// What this file is here to catch:
//   - a helper that answers on a substring (`github.com.evil.com` contains `github.com`), or that
//     ignores the scheme or the port;
//   - a helper git cannot run at all: the prompts below are asked through git's own credential
//     machinery, which is what a fetch does, not by calling the script by hand;
//   - and the port, which `git credential fill` leaves out of its prompt but a real fetch shows:
//     the prompts git produces for a fetch are asked of the script directly.
import './guard.ts';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, closeSync, existsSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { GITHUB_ASKPASS_SCRIPT } from '../shared/github-askpass.ts';
import { posixShell } from './posix-shell.ts';

const TOKEN = 'ghp_askpass_token_3d19';
const shell = posixShell();
const skip = shell === null ? '这台机器上找不到能跑 sh 脚本的 shell' : false;

// A shell this machine ships can be slow to fork the first time it is used (and git forks it
// itself when it asks the helper), so one round of nothing is paid here, where no answer is being
// asserted: what the tests below time is a shell that has already run.
if (shell !== null) spawnSync(shell, ['-c', 'true'], { stdio: 'ignore', windowsHide: true, timeout: 120_000 });

function withAskpass(t: { after: (fn: () => void) => void }): string {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-askpass-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'git-askpass.sh');
  writeFileSync(path, GITHUB_ASKPASS_SCRIPT);
  chmodSync(path, 0o700);
  return path;
}

// What git asks the helper, the way git asks it: `git credential fill` reads a request from its
// input and fills it through the askpass, which is the same machinery an HTTP fetch uses.
// `useHttpPath` is what puts the repository's path in the prompt, which is where a name like
// `username-tools` would otherwise be mistaken for the question.
function fill(t: { after: (fn: () => void) => void }, askpass: string, fields: Record<string, string>, useHttpPath = false): Record<string, string> {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-askpass-fill-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const input = join(dir, 'in.txt');
  const out = join(dir, 'out.txt');
  const err = join(dir, 'err.txt');
  writeFileSync(input, `${Object.entries(fields).map(([key, value]) => `${key}=${value}`).join('\n')}\n\n`);
  const fdIn = openSync(input, 'r');
  const fdOut = openSync(out, 'w');
  const fdErr = openSync(err, 'w');
  try {
    spawnSync('git', ['-c', 'credential.helper=', ...(useHttpPath ? ['-c', 'credential.useHttpPath=true'] : []), 'credential', 'fill'], {
      stdio: [fdIn, fdOut, fdErr],
      windowsHide: true,
      timeout: 120_000,
      env: { ...process.env, GIT_ASKPASS: askpass, GIT_TERMINAL_PROMPT: '0', TYCHO_GITHUB_TOKEN: TOKEN },
    });
  } finally {
    closeSync(fdIn);
    closeSync(fdOut);
    closeSync(fdErr);
  }
  const answer: Record<string, string> = {};
  for (const line of readFileSync(out, 'utf8').split(/\r?\n/)) {
    const at = line.indexOf('=');
    if (at > 0) answer[line.slice(0, at)] = line.slice(at + 1);
  }
  return answer;
}

// What the helper answers for one of the prompts git really makes, asked of the script itself (a
// fetch's prompt carries the port when it is not the scheme's own, and the path when
// `credential.useHttpPath` is on; `git credential fill` shows neither by default).
function answerFor(t: { after: (fn: () => void) => void }, askpass: string, prompt: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-askpass-ask-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const out = join(dir, 'out.txt');
  const err = join(dir, 'err.txt');
  const fdOut = openSync(out, 'w');
  const fdErr = openSync(err, 'w');
  try {
    spawnSync(shell!, [askpass, prompt], {
      stdio: ['ignore', fdOut, fdErr],
      windowsHide: true,
      timeout: 120_000,
      env: { ...process.env, TYCHO_GITHUB_TOKEN: TOKEN },
    });
  } finally {
    closeSync(fdOut);
    closeSync(fdErr);
  }
  return readFileSync(out, 'utf8').trim();
}

test('git 问一次凭据：只有 https + github.com 才拿到 x-access-token 与令牌', { skip }, (t) => {
  const askpass = withAskpass(t);
  // The one endpoint the token is for.
  const here = fill(t, askpass, { protocol: 'https', host: 'github.com' });
  assert.equal(here.username, 'x-access-token');
  assert.equal(here.password, TOKEN);
  // With `useHttpPath` the prompt carries the repository's path, and a repository may be called
  // `username-tools`: what git is asking for comes from the prompt's own prefix, not from a word in
  // the address, so the password is still the password.
  const withPath = fill(t, askpass, { protocol: 'https', host: 'github.com', path: 'org/username-tools.git' }, true);
  assert.equal(withPath.username, 'x-access-token');
  assert.equal(withPath.password, TOKEN);
  // Another scheme, another host: no answer at all, so no token is offered.
  assert.deepEqual(fill(t, askpass, { protocol: 'http', host: 'github.com' }), { protocol: 'http', host: 'github.com', username: '', password: '' });
  assert.deepEqual(fill(t, askpass, { protocol: 'https', host: 'github.com.evil.com' }), { protocol: 'https', host: 'github.com.evil.com', username: '', password: '' });
  assert.deepEqual(fill(t, askpass, { protocol: 'https', host: 'www.github.com' }), { protocol: 'https', host: 'www.github.com', username: '', password: '' });
  assert.deepEqual(fill(t, askpass, { protocol: 'https', host: 'github.com.evil.com', port: '443' }), { protocol: 'https', host: 'github.com.evil.com', username: '', password: '' });
});

test('fetch 的提示里带着端口与路径：默认端口照答，别的端口、别的端点、路径里的 @ 一律不答', { skip }, (t) => {
  const askpass = withAskpass(t);
  // The prompts git really makes for a fetch, including the port it shows when there is one.
  assert.equal(answerFor(t, askpass, "Username for 'https://github.com': "), 'x-access-token');
  assert.equal(answerFor(t, askpass, "Password for 'https://x-access-token@github.com': "), TOKEN);
  assert.equal(answerFor(t, askpass, "Username for 'https://github.com:443': "), 'x-access-token');
  assert.equal(answerFor(t, askpass, "Password for 'https://x-access-token@github.com:443': "), TOKEN);
  // A path is a path: it may hold `@`, and it may hold the words of the question. Neither decides.
  assert.equal(answerFor(t, askpass, "Password for 'https://x-access-token@github.com/org/username-tools.git': "), TOKEN);
  assert.equal(answerFor(t, askpass, "Username for 'https://github.com/org/username-tools.git': "), 'x-access-token');
  assert.equal(answerFor(t, askpass, "Password for 'https://x-access-token@github.com/Password for username/repo.git': "), TOKEN);
  assert.equal(answerFor(t, askpass, "Username for 'https://github.com/@evil.com/repo.git': "), 'x-access-token');
  // Everything else: nothing. A substring match, or one on the path, would answer these.
  for (const prompt of [
    "Username for 'http://github.com': ",
    "Username for 'http://github.com:80': ",
    "Username for 'https://github.com:8443': ",
    "Password for 'https://x-access-token@github.com:8443': ",
    "Username for 'https://github.com.evil.com': ",
    "Username for 'https://github.com.evil.com:443': ",
    "Username for 'https://www.github.com': ",
    "Username for 'https://user:secret@github.com:8443': ",
    // The address is the path's, not the authority's: an `@` after the first `/` names nothing.
    "Username for 'https://evil.com/@github.com/org/repo.git': ",
    "Password for 'https://evil.com/@github.com:443/repo.git': ",
    'Password: ',
    'Username for https://github.com: ',
  ]) {
    assert.equal(answerFor(t, askpass, prompt), '', prompt);
  }
});

test('这份 helper 的文本里没有令牌，它可以放在任何人读得到的地方', (t) => {
  const askpass = withAskpass(t);
  assert.equal(existsSync(askpass), true);
  const text = readFileSync(askpass, 'utf8');
  assert.equal(text.includes(TOKEN), false);
  assert.match(text, /TYCHO_GITHUB_TOKEN/);
  assert.match(text, /github\.com:443/);
});
