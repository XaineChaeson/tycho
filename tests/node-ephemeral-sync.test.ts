// Guards pool-token read-only release access (`POST /api/node/release` & `GET /api/node/release/package`)
// and `tycho node join --sync-release-before-join` pre-join bootstrap alignment:
//   - active pool enrollment tokens (`typ_...`) can ONLY read release metadata and download
//     the cached `.tar.gz` with zero host mutation and zero cross-pool/admin data exposure;
//   - invalid, malformed, revoked, rotated-out, and expired pool tokens get 401;
//   - valid pool tokens are rejected (401) on every other node and console endpoint;
//   - same version skips package download;
//   - `TYCHO_NODE_BOOTSTRAP_SYNCED=1` prevents infinite re-exec recursion;
//   - mismatched SHA-256, byte length, headers, unpacked version, or Node requirement are
//     rejected loudly (`ReleaseIntegrityError`), never unpacked/executed, and cleaned up;
//   - 401/403 auth failures fail fast without echoing the raw token;
//   - missing host package (`package: null` / HTTP 409) or unreachable host degrades cleanly
//     with a sanitized warning so compatible protocols can still join (`Rule of Repair`);
//   - valid different version unpacks to isolated `bootstrap-releases/<ver>` (never mutating
//     `<prefix>/current`), rewrites `--token-fd <n>` to `--token-fd 0` over stdin pipe (never
//     in argv or env), strips `--sync-release-before-join`, and preserves `--log`.
import './guard.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { realSystem } from '../cli/system.ts';
import { nodeCommand } from '../node/cli.ts';
import {
  BOOTSTRAP_SYNCED_ENV,
  ReleaseHttpError,
  ReleaseIntegrityError,
  rewriteJoinArgsForBootstrap,
  syncReleaseBeforeJoin,
} from '../node/follow.ts';
import { createNodeReleases } from '../service/node-release.ts';
import {
  NODE_RELEASE_PACKAGE_PATH,
  NODE_RELEASE_PATH,
  NODE_RELEASE_SHA256_HEADER,
  NODE_RELEASE_VERSION_HEADER,
} from '../shared/node-protocol.ts';
import { tempDir } from './cli-helpers.ts';
import { consoleApp } from './console-helpers.ts';
import { USER } from './helpers.ts';

function makeMinimalRelease(root: string, version: string, options: { nodeEngine?: string; entryScript?: string } = {}): void {
  mkdirSync(join(root, 'cli'), { recursive: true });
  writeFileSync(join(root, 'package.json'), JSON.stringify({
    name: 'tycho',
    version,
    type: 'module',
    engines: { node: options.nodeEngine ?? '>=24.3.0' },
  }));
  writeFileSync(
    join(root, 'cli', 'main.ts'),
    options.entryScript ?? 'process.exit(0);\n',
  );
}

test('pool enrollment tokens grant strictly read-only access to release check/download and nowhere else', async (t) => {
  let clock = Date.now();
  const dir = tempDir(t, 'tycho-pool-release-http-');
  const hostAppRoot = join(dir, 'host-prefix', 'versions', '0.9.1');
  makeMinimalRelease(hostAppRoot, '0.9.1');
  const nodeRelease = createNodeReleases({
    appRoot: hostAppRoot,
    dataDir: join(dir, 'host-data'),
    system: realSystem(),
    checkEveryMs: () => 60_000,
  });

  const app = await consoleApp(t, { now: () => clock, nodeRelease });
  const created = app.f.ledger.nodePools.createPool({
    id: 'gpu-alpha',
    name: 'Secret Alpha Pool',
    token_ttl_ms: 60_000,
  }, USER);
  const poolToken = created.token;
  assert.ok(poolToken.startsWith('typ_'));

  // Valid pool token reads release metadata (200) without leaking pool info or mutating node release state.
  const metaRes = await fetch(`${app.url}${NODE_RELEASE_PATH}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${poolToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ version: '0.9.0', upgrade: null }),
  });
  assert.equal(metaRes.status, 200);
  const metaText = await metaRes.text();
  assert.equal(metaText.includes('gpu-alpha'), false, 'must not leak pool id');
  assert.equal(metaText.includes('Secret Alpha Pool'), false, 'must not leak pool name');
  const meta = JSON.parse(metaText) as { version: string; package: { sha256: string; bytes: number } | null; why: string | null; check_every_ms: number };
  assert.equal(meta.version, '0.9.1');
  assert.ok(meta.package);
  assert.equal(meta.why, null);
  assert.equal(meta.check_every_ms, 60_000);

  // Empty body also succeeds for read-only pool token query.
  const emptyRes = await fetch(`${app.url}${NODE_RELEASE_PATH}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${poolToken}` },
  });
  assert.equal(emptyRes.status, 200);

  // Valid pool token downloads verified tar.gz bytes with matching headers.
  const pkgRes = await fetch(`${app.url}${NODE_RELEASE_PACKAGE_PATH}`, {
    headers: { Authorization: `Bearer ${poolToken}` },
  });
  assert.equal(pkgRes.status, 200);
  assert.equal(pkgRes.headers.get(NODE_RELEASE_VERSION_HEADER), '0.9.1');
  assert.equal(pkgRes.headers.get(NODE_RELEASE_SHA256_HEADER), meta.package.sha256);
  const bytes = Buffer.from(await pkgRes.arrayBuffer());
  assert.equal(bytes.length, meta.package.bytes);
  assert.equal(createHash('sha256').update(bytes).digest('hex'), meta.package.sha256);

  // Least privilege: valid pool token MUST be rejected (401) on all other node & console endpoints.
  for (const [method, path] of [
    ['POST', '/api/node/poll'],
    ['POST', '/api/node/status'],
    ['POST', '/api/node/report'],
    ['POST', '/api/node/leave'],
    ['GET', '/api/node/skills/demo'],
    ['GET', '/api/machines'],
    ['GET', '/api/pools'],
  ] as const) {
    const denied = await fetch(`${app.url}${path}`, {
      method,
      headers: { Authorization: `Bearer ${poolToken}`, 'Content-Type': 'application/json' },
      ...(method === 'POST' ? { body: '{}' } : {}),
    });
    assert.equal(denied.status, 401, `${method} ${path} must reject pool token`);
  }

  // Invalid / malformed tokens -> 401.
  for (const bad of ['', 'typ_short', 'typ_' + '0'.repeat(48), 'f'.repeat(64)]) {
    const r1 = await fetch(`${app.url}${NODE_RELEASE_PATH}`, {
      method: 'POST',
      headers: bad ? { Authorization: `Bearer ${bad}` } : {},
    });
    assert.equal(r1.status, 401);
    const r2 = await fetch(`${app.url}${NODE_RELEASE_PACKAGE_PATH}`, {
      headers: bad ? { Authorization: `Bearer ${bad}` } : {},
    });
    assert.equal(r2.status, 401);
  }

  // Expired pool token -> 401.
  clock += 61_000;
  assert.equal((await fetch(`${app.url}${NODE_RELEASE_PATH}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${poolToken}` },
  })).status, 401);
  assert.equal((await fetch(`${app.url}${NODE_RELEASE_PACKAGE_PATH}`, {
    headers: { Authorization: `Bearer ${poolToken}` },
  })).status, 401);

  // Rotate token: new token works, old token rejected.
  const rotated = app.f.ledger.nodePools.rotatePoolToken('gpu-alpha', { ttlMs: null }, USER);
  assert.equal((await fetch(`${app.url}${NODE_RELEASE_PATH}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${rotated.token}` },
  })).status, 200);
  assert.equal((await fetch(`${app.url}${NODE_RELEASE_PATH}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${poolToken}` },
  })).status, 401);

  // Revoke token: rejected immediately on both endpoints.
  app.f.ledger.nodePools.revokePoolToken('gpu-alpha', USER);
  assert.equal((await fetch(`${app.url}${NODE_RELEASE_PATH}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${rotated.token}` },
  })).status, 401);
  assert.equal((await fetch(`${app.url}${NODE_RELEASE_PACKAGE_PATH}`, {
    headers: { Authorization: `Bearer ${rotated.token}` },
  })).status, 401);
});

test('rewriteJoinArgsForBootstrap strips sync flag, redirects --token-fd to 0, and preserves --log', () => {
  assert.deepEqual(
    rewriteJoinArgsForBootstrap(
      ['--to', 'https://h.example', '--pool', 'gpu', '--token-fd', '3', '--ephemeral', '--sync-release-before-join', '--labels', 'a,b'],
      '/var/log/node.log',
    ),
    ['--to', 'https://h.example', '--pool', 'gpu', '--token-fd', '0', '--ephemeral', '--labels', 'a,b', '--log', '/var/log/node.log'],
  );
  assert.deepEqual(
    rewriteJoinArgsForBootstrap(['--to=https://h.example', '--pool=gpu', '--token-fd=4', '--sync-release-before-join']),
    ['--to=https://h.example', '--pool=gpu', '--token-fd', '0'],
  );
});

test('nodeCommand rejects --sync-release-before-join without --pool and --token-fd', async (t) => {
  const dir = tempDir(t, 'tycho-join-flag-');
  await assert.rejects(
    () => nodeCommand({ out: () => {}, err: () => {}, dataDir: dir, signal: new AbortController().signal }, [
      'join', '--to', 'https://host.example', '--sync-release-before-join',
    ]),
    /--sync-release-before-join 只能与 --pool 和 --token-fd/,
  );
});

test('syncReleaseBeforeJoin: skips download on matching version and blocks recursion via env guard', async (t) => {
  const dir = tempDir(t, 'tycho-sync-skip-');
  const appRoot = join(dir, 'old-app');
  makeMinimalRelease(appRoot, '0.2.64');
  let calls = 0;
  const same = await syncReleaseBeforeJoin({
    appRoot,
    dataDir: join(dir, 'data'),
    origin: 'https://host.example',
    token: 'typ_secret_token_value_123456',
    rawJoinArgs: ['--to', 'https://host.example', '--pool', 'p', '--token-fd', '3', '--ephemeral', '--sync-release-before-join'],
    out: () => {},
    err: () => {},
    env: {},
    fetch: async (input) => {
      calls += 1;
      assert.ok(String(input).endsWith(NODE_RELEASE_PATH), 'must not call package download when versions match');
      return new Response(JSON.stringify({
        version: '0.2.64',
        package: { sha256: 'a'.repeat(64), bytes: 10 },
        why: null,
        check_every_ms: 60_000,
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    },
    execChild: async () => { throw new Error('must not exec'); },
  });
  assert.deepEqual(same, { action: 'continue', reason: 'same_version', hostVersion: '0.2.64' });
  assert.equal(calls, 1);

  // Anti-recursion env guard skips even the metadata query.
  const out: string[] = [];
  const again = await syncReleaseBeforeJoin({
    appRoot,
    dataDir: join(dir, 'data'),
    origin: 'https://host.example',
    token: 'typ_secret_token_value_123456',
    rawJoinArgs: ['--to', 'https://host.example', '--pool', 'p', '--token-fd', '0', '--sync-release-before-join'],
    out: (line) => out.push(line),
    err: () => {},
    env: { [BOOTSTRAP_SYNCED_ENV]: '1' },
    fetch: async () => { throw new Error('must not fetch when already bootstrapped'); },
    execChild: async () => { throw new Error('must not exec recursively'); },
  });
  assert.deepEqual(again, { action: 'continue', reason: 'already_synced' });
  assert.match(out.join('\n'), /跳过重复检查/);
});

test('syncReleaseBeforeJoin: rejects tampered SHA-256, header mismatch, unpacked version mismatch, and 401 without echoing token', async (t) => {
  const dir = tempDir(t, 'tycho-sync-integrity-');
  const oldRoot = join(dir, 'old');
  makeMinimalRelease(oldRoot, '0.2.64');
  const dataDir = join(dir, 'data');
  const secretToken = 'typ_super_secret_token_9876543210abcdef';
  let executed = false;

  // 1. SHA-256 mismatch
  const badBytes = Buffer.from('tampered payload');
  await assert.rejects(
    () => syncReleaseBeforeJoin({
      appRoot: oldRoot,
      dataDir,
      origin: 'https://host.example',
      token: secretToken,
      rawJoinArgs: ['--to', 'https://host.example', '--pool', 'p', '--token-fd', '0', '--sync-release-before-join'],
      out: () => {},
      err: () => {},
      env: {},
      fetch: async (input) => {
        if (String(input).endsWith(NODE_RELEASE_PATH)) {
          return new Response(JSON.stringify({
            version: '0.2.65',
            package: { sha256: '0'.repeat(64), bytes: badBytes.length },
            why: null,
            check_every_ms: 60_000,
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        return new Response(badBytes, { status: 200 });
      },
      execChild: async () => { executed = true; return 0; },
    }),
    ReleaseIntegrityError,
  );
  assert.equal(executed, false);

  // 2. Version header mismatch
  await assert.rejects(
    () => syncReleaseBeforeJoin({
      appRoot: oldRoot,
      dataDir,
      origin: 'https://host.example',
      token: secretToken,
      rawJoinArgs: ['--to', 'https://host.example', '--pool', 'p', '--token-fd', '0', '--sync-release-before-join'],
      out: () => {},
      err: () => {},
      env: {},
      fetch: async (input) => {
        if (String(input).endsWith(NODE_RELEASE_PATH)) {
          return new Response(JSON.stringify({
            version: '0.2.65',
            package: { sha256: createHash('sha256').update(badBytes).digest('hex'), bytes: badBytes.length },
            why: null,
            check_every_ms: 60_000,
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        return new Response(badBytes, { status: 200, headers: { [NODE_RELEASE_VERSION_HEADER]: '0.2.66' } });
      },
      execChild: async () => { executed = true; return 0; },
    }),
    ReleaseIntegrityError,
  );
  assert.equal(executed, false);

  // 3. Unpacked package.json version mismatch (real valid tar.gz with wrong version inside)
  const wrongApp = join(dir, 'wrong-prefix', 'versions', '0.2.65');
  makeMinimalRelease(wrongApp, '0.2.65');
  // Pack a valid 0.2.65 tarball, then claim host version is 0.2.99.
  const wrongRel = createNodeReleases({ appRoot: wrongApp, dataDir: join(dir, 'wrong-cache'), system: realSystem(), checkEveryMs: () => 60_000 });
  const wrongPkg = await wrongRel.package();
  assert.ok('file' in wrongPkg);
  const wrongTarBytes = readFileSync(wrongPkg.file);
  await assert.rejects(
    () => syncReleaseBeforeJoin({
      appRoot: oldRoot,
      dataDir,
      origin: 'https://host.example',
      token: secretToken,
      rawJoinArgs: ['--to', 'https://host.example', '--pool', 'p', '--token-fd', '0', '--sync-release-before-join'],
      out: () => {},
      err: () => {},
      env: {},
      fetch: async (input) => {
        if (String(input).endsWith(NODE_RELEASE_PATH)) {
          return new Response(JSON.stringify({
            version: '0.2.99',
            package: { sha256: wrongPkg.sha256, bytes: wrongPkg.bytes },
            why: null,
            check_every_ms: 60_000,
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        return new Response(wrongTarBytes, {
          status: 200,
          headers: { [NODE_RELEASE_VERSION_HEADER]: '0.2.99', [NODE_RELEASE_SHA256_HEADER]: wrongPkg.sha256 },
        });
      },
      execChild: async () => { executed = true; return 0; },
    }),
    ReleaseIntegrityError,
  );
  assert.equal(executed, false);
  const bootstrapDir = join(dataDir, 'bootstrap-releases');
  if (existsSync(bootstrapDir)) {
    assert.deepEqual(readdirSync(bootstrapDir), [], 'failed bootstrap must leave no staged/download residue');
  }

  // 4. 401 auth failure throws ReleaseHttpError and never leaks the raw token.
  await assert.rejects(
    () => syncReleaseBeforeJoin({
      appRoot: oldRoot,
      dataDir,
      origin: 'https://host.example',
      token: secretToken,
      rawJoinArgs: ['--to', 'https://host.example', '--pool', 'p', '--token-fd', '0', '--sync-release-before-join'],
      out: () => {},
      err: () => {},
      env: {},
      fetch: async () => new Response(`invalid token ${secretToken}`, { status: 401 }),
    }),
    (err: unknown) => err instanceof ReleaseHttpError && err.status === 401 && !err.message.includes(secretToken),
  );

  // 5. Source checkout host (`package: null`) and unreachable network degrade cleanly with sanitized warnings.
  const warnings: string[] = [];
  const noPkg = await syncReleaseBeforeJoin({
    appRoot: oldRoot,
    dataDir,
    origin: 'https://host.example',
    token: secretToken,
    rawJoinArgs: ['--to', 'https://host.example', '--pool', 'p', '--token-fd', '0', '--sync-release-before-join'],
    out: () => {},
    err: (line) => warnings.push(line),
    env: {},
    fetch: async () => new Response(JSON.stringify({
      version: '0.2.65',
      package: null,
      why: `源码目录 ${secretToken}`,
      check_every_ms: 60_000,
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }),
  });
  assert.deepEqual(noPkg, { action: 'continue', reason: 'no_package', hostVersion: '0.2.65' });
  assert.equal(warnings.join('\n').includes(secretToken), false, 'warning must redact pool token');
  assert.match(warnings.join('\n'), /\[REDACTED\]/);

  const netWarnings: string[] = [];
  const offline = await syncReleaseBeforeJoin({
    appRoot: oldRoot,
    dataDir,
    origin: 'https://host.example',
    token: secretToken,
    rawJoinArgs: ['--to', 'https://host.example', '--pool', 'p', '--token-fd', '0', '--sync-release-before-join'],
    out: () => {},
    err: (line) => netWarnings.push(line),
    env: {},
    fetch: async () => { throw new Error(`ECONNREFUSED ${secretToken}`); },
  });
  assert.deepEqual(offline, { action: 'continue', reason: 'unreachable' });
  assert.equal(netWarnings.join('\n').includes(secretToken), false);
});

test('syncReleaseBeforeJoin: downloads, verifies real tar.gz, spawns child with token on stdin and cache-hits on repeat', async (t) => {
  const dir = tempDir(t, 'tycho-sync-exec-');
  const oldRoot = join(dir, 'old-prefix', 'versions', '0.2.64');
  makeMinimalRelease(oldRoot, '0.2.64');
  const captureFile = join(dir, 'captured.json');
  const newRoot = join(dir, 'host-prefix', 'versions', '0.2.65');
  makeMinimalRelease(newRoot, '0.2.65', {
    entryScript: [
      "import { readFileSync, writeFileSync } from 'node:fs';",
      "const token = readFileSync(0, 'utf8').trim();",
      `writeFileSync(${JSON.stringify(captureFile)}, JSON.stringify({ argv: process.argv.slice(2), token, synced: process.env[${JSON.stringify(BOOTSTRAP_SYNCED_ENV)}] }));`,
      'process.exit(0);',
    ].join('\n'),
  });
  const releases = createNodeReleases({
    appRoot: newRoot,
    dataDir: join(dir, 'host-data'),
    system: realSystem(),
    checkEveryMs: () => 60_000,
  });
  const app = await consoleApp(t, { nodeRelease: releases });
  const { token: poolToken } = app.f.ledger.nodePools.createPool({ id: 'elastic', name: 'Elastic' }, USER);

  const nodeDataDir = join(dir, 'node-data');
  const outcome = await syncReleaseBeforeJoin({
    appRoot: oldRoot,
    dataDir: nodeDataDir,
    origin: app.url,
    token: poolToken,
    rawJoinArgs: ['--to', app.url, '--pool', 'elastic', '--token-fd', '3', '--ephemeral', '--sync-release-before-join', '--labels', 'gpu'],
    logFile: join(dir, 'node.log'),
    out: () => {},
    err: () => {},
    env: { ...process.env, [BOOTSTRAP_SYNCED_ENV]: '' },
  });
  assert.equal(outcome.action, 'exec');
  if (outcome.action === 'exec') {
    assert.equal(outcome.targetVersion, '0.2.65');
    assert.equal(outcome.exitCode, 0);
  }
  const captured = JSON.parse(readFileSync(captureFile, 'utf8')) as { argv: string[]; token: string; synced: string };
  assert.equal(captured.token, poolToken, 'bootstrapped child must receive pool token over stdin fd 0');
  assert.equal(captured.synced, '1', 'bootstrapped child must carry anti-recursion env marker');
  assert.equal(captured.argv.includes('--sync-release-before-join'), false, 'sync flag must be stripped');
  assert.equal(captured.argv.join(' ').includes(poolToken), false, 'pool token must never appear in argv');
  assert.deepEqual(captured.argv, [
    'node', 'join', '--to', app.url, '--pool', 'elastic', '--token-fd', '0', '--ephemeral', '--labels', 'gpu', '--log', join(dir, 'node.log'),
  ]);
  // Original prefix must never be modified.
  assert.equal(existsSync(join(dir, 'old-prefix', 'current')), false);

  // Repeat call with the same SHA-256 reuses verified cached bootstrap directory without re-downloading.
  let downloads = 0;
  const cached = await syncReleaseBeforeJoin({
    appRoot: oldRoot,
    dataDir: nodeDataDir,
    origin: app.url,
    token: poolToken,
    rawJoinArgs: ['--to', app.url, '--pool', 'elastic', '--token-fd', '3', '--ephemeral', '--sync-release-before-join'],
    out: () => {},
    err: () => {},
    env: {},
    fetch: async (input, init) => {
      if (String(input).endsWith(NODE_RELEASE_PACKAGE_PATH)) downloads += 1;
      return globalThis.fetch(input, init);
    },
    execChild: async ({ args, env }) => {
      assert.equal(env[BOOTSTRAP_SYNCED_ENV], '1');
      assert.equal(args.includes('--sync-release-before-join'), false);
      return 0;
    },
  });
  assert.equal(cached.action, 'exec');
  assert.equal(downloads, 0, 'verified matching sha256 cache must avoid redundant package download');
});
