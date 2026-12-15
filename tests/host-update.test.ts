// A lost launcher must not free the authorized installation for another update.
import './guard.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { SCHEMA_VERSION } from '../service/db.ts';
import {
  compareSemver,
  createHostUpdateService,
  parseSha256Sums,
  parseStableServerTag,
  pickLatestDesktopRelease,
  pickLatestStableServerRelease,
  type GitHubReleaseApiItem,
} from '../service/host-update.ts';
import { claimLock } from '../service/lock.ts';
import { openLedger } from '../service/ledger.ts';
import { readReleaseIntent } from '../service/releases.ts';
import { launcherPath } from '../cli/launcher.ts';
import { layoutOf } from '../cli/paths.ts';
import { upgradeArgs } from '../cli/upgrade.ts';

test('parseStableServerTag and pickLatestStableServerRelease strictly ignore desktop app-v* tags, drafts, and prereleases', () => {
  assert.equal(parseStableServerTag('v0.2.24'), '0.2.24');
  assert.equal(parseStableServerTag('app-v0.2.24'), null);
  assert.equal(parseStableServerTag('v0.2.24-rc.1'), null);
  assert.equal(parseStableServerTag('v0.2'), null);

  assert.ok(compareSemver('0.2.24', '0.2.23') > 0);
  assert.ok(compareSemver('0.10.0', '0.2.99') > 0);

  const releases: GitHubReleaseApiItem[] = [
    {
      tag_name: 'app-v0.9.99',
      draft: false,
      prerelease: false,
      assets: [{ name: 'tycho.tar.gz', browser_download_url: 'https://example.invalid/desktop.tar.gz', size: 100 }],
    },
    {
      tag_name: 'v0.3.0',
      draft: true,
      prerelease: false,
      assets: [{ name: 'tycho.tar.gz', browser_download_url: 'https://example.invalid/draft.tar.gz', size: 100 }],
    },
    {
      tag_name: 'v0.2.25',
      draft: false,
      prerelease: true,
      assets: [{ name: 'tycho.tar.gz', browser_download_url: 'https://example.invalid/pre.tar.gz', size: 100 }],
    },
    {
      tag_name: 'v0.2.24',
      draft: false,
      prerelease: false,
      published_at: '2026-11-29T12:00:00Z',
      html_url: 'https://github.com/XaineChaeson/tycho/releases/tag/v0.2.24',
      body: '## Highlights\n- Safe Host one-click upgrade',
      assets: [
        { name: 'tycho.tar.gz', browser_download_url: 'https://example.invalid/v0.2.24/tycho.tar.gz', size: 4200, digest: `sha256:${'a'.repeat(64)}` },
      ],
    },
    {
      tag_name: 'v0.2.23',
      draft: false,
      prerelease: false,
      assets: [
        { name: 'tycho.tar.gz', browser_download_url: 'https://example.invalid/v0.2.23/tycho.tar.gz', size: 4000, digest: `sha256:${'b'.repeat(64)}` },
      ],
    },
  ];

  const picked = pickLatestStableServerRelease(releases);
  assert.ok(picked);
  assert.equal(picked.version, '0.2.24');
  assert.equal(picked.tag, 'v0.2.24');
  assert.equal(picked.sha256, 'a'.repeat(64));
  assert.equal(picked.bytes, 4200);
});

test('parseSha256Sums extracts matching sha256 digest for tycho.tar.gz', () => {
  const hash = '0123456789abcdef'.repeat(4);
  const content = [
    `${'f'.repeat(64)}  other.tar.gz`,
    `${hash}  tycho.tar.gz`,
  ].join('\n');
  assert.equal(parseSha256Sums(content, 'tycho.tar.gz'), hash);
  assert.equal(parseSha256Sums(content, 'missing.tar.gz'), null);
});

test('upgradeArgs forwards --allow-ledger-migration only when explicitly confirmed', () => {
  const base = { launcher: '/bin/tycho', packageFile: '/tmp/tycho.tar.gz', version: '0.2.25', sha256: 'a'.repeat(64), dataDir: '/data' };
  assert.equal(upgradeArgs(base).includes('--allow-ledger-migration'), false);
  assert.equal(upgradeArgs({ ...base, allowLedgerMigration: true }).includes('--allow-ledger-migration'), true);
});

test('createHostUpdateService verifies sha256, gates ledger migration with explicit confirm, runs pre-upgrade backup, and starts upgrade', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'tycho-host-update-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const prefix = join(root, 'app');
  const layout = layoutOf(prefix);
  const programDir = join(layout.versions, '0.2.23');
  const dataDir = join(root, 'host');
  mkdirSync(programDir, { recursive: true });
  mkdirSync(layout.bin, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(launcherPath(prefix, process.platform), '#!/bin/sh\n');

  writeFileSync(layout.current, '0.2.23');
  claimLock(join(dataDir, 'lock'), () => {});
  openLedger(join(dataDir, 'mock-backup.db')).close();
  const tarballBytes = Buffer.from('mock-tarball-payload-0.2.24');
  const tarballSha = createHash('sha256').update(tarballBytes).digest('hex');

  const fetchMock: typeof fetch = (async (url) => {
    const href = String(url);
    if (href.includes('/releases')) {
      return new Response(JSON.stringify([
        {
          tag_name: 'v0.2.24',
          draft: false,
          prerelease: false,
          published_at: '2026-11-29T13:00:00Z',
          html_url: 'https://github.com/XaineChaeson/tycho/releases/tag/v0.2.24',
          body: 'Release notes for 0.2.24',
          assets: [
            { name: 'tycho.tar.gz', browser_download_url: 'https://downloads.invalid/tycho.tar.gz', size: tarballBytes.length },
            { name: 'SHA256SUMS', browser_download_url: 'https://downloads.invalid/SHA256SUMS', size: 128 },
          ],
        },
      ]), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (href.endsWith('/SHA256SUMS')) {
      return new Response(`${tarballSha}  tycho.tar.gz\n`, { status: 200 });
    }
    if (href.endsWith('/tycho.tar.gz')) {
      return new Response(tarballBytes, { status: 200 });
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;

  const launched: Parameters<Parameters<typeof createHostUpdateService>[0]['startUpgrade']>[0][] = [];
  let backupCalls = 0;
  let backupBroken = true;
  let launchBroken = true;

  const service = createHostUpdateService({
    dataDir,
    programDir,
    currentVersion: () => '0.2.23',
    intervalMs: () => 0,
    fetchFn: fetchMock,
    autostartCheck: () => ({ managed: true }),
    inspectTarball: () => ({
      version: '0.2.24',
      ledger: SCHEMA_VERSION + 1,
      basis: '新增项目排序列（53 → 54）',
      projectHome: 1,
    }),
    runBackup: async () => {
      if (backupBroken) throw Object.assign(new Error('ENOSPC: backup unavailable'), { code: 'ENOSPC' });
      backupCalls += 1;
      return join(dataDir, 'mock-backup.db');
    },
    startUpgrade: (plan) => {
      if (launchBroken) return 'launcher unavailable';
      launched.push(plan);
      return null;
    },
    log: () => {},
  });

  const checked = await service.checkNow();
  assert.equal(checked.update_available, true);
  assert.equal(checked.latest?.version, '0.2.24');
  assert.equal(checked.latest?.sha256, tarballSha);
  assert.equal(checked.installed, true);
  assert.equal(checked.autostart_managed, true);

  // First apply without allowLedgerMigration must stop and require explicit migration confirmation.
  const first = await service.applyUpdate({ version: '0.2.24', allowLedgerMigration: false, actor: 'console' });
  assert.equal(first.started, false);
  assert.equal(first.requires_migration_confirm, true);
  if (first.requires_migration_confirm) {
    assert.equal(first.current_ledger, SCHEMA_VERSION);
    assert.equal(first.target_ledger, SCHEMA_VERSION + 1);
  }
  assert.equal(backupCalls, 0);
  assert.equal(launched.length, 0);

  // Second apply with allowLedgerMigration: true triggers pre-upgrade backup, writes intent, and launches upgrade.
  const confirmed = { version: '0.2.24', allowLedgerMigration: true, actor: 'console' };
  await assert.rejects(service.applyUpdate(confirmed), /ENOSPC/);
  assert.equal(readReleaseIntent(dataDir), null);
  assert.equal(launched.length, 0);
  assert.equal(readFileSync(layout.current, 'utf8'), '0.2.23');
  assert.equal(service.status().upgrading, false);
  backupBroken = false;
  await assert.rejects(service.applyUpdate(confirmed), /launcher unavailable/);
  assert.equal(service.status().upgrading, false);
  assert.equal(service.status().last_result?.ok, false);
  launchBroken = false;
  const pending = service.applyUpdate(confirmed);
  assert.equal(service.status().upgrading, true);
  assert.equal((await service.applyUpdate(confirmed)).started, false);
  const second = await pending;
  assert.equal(second.started, true);
  assert.equal(backupCalls, 2);
  assert.equal(launched.length, 1);
  assert.equal(launched[0]!.version, '0.2.24');
  assert.equal(launched[0]!.sha256, tarballSha);
  assert.equal(launched[0]!.allowLedgerMigration, true);

  const intent = readReleaseIntent(dataDir);
  assert.ok(intent);
  assert.equal(intent.run_id, 'host-update');
  assert.equal(intent.version, '0.2.24');
  assert.equal(intent.sha256, tarballSha);
  assert.ok(intent.attempt_id);
  assert.deepEqual(launched[0]!.taskRelease, { run_id: 'host-update', attempt_id: intent.attempt_id });
  const reopened = createHostUpdateService({
    dataDir, programDir, currentVersion: () => '0.2.23', intervalMs: () => 0,
    autostartCheck: () => ({ managed: true }), startUpgrade: () => assert.fail('重复启动'),
  });
  assert.equal(reopened.status().upgrading, true);
  assert.equal(reopened.status().handoff?.state, 'unclaimed');
  assert.equal((await reopened.applyUpdate(confirmed)).started, false);
});

test('pickLatestDesktopRelease extracts shell_version from unified v* releases without inflating carried-forward versions, and ignores legacy app-v*', () => {
  const unified = pickLatestDesktopRelease([
    {
      tag_name: 'v0.2.30',
      draft: false,
      prerelease: false,
      html_url: 'https://github.com/XaineChaeson/tycho/releases/tag/v0.2.30',
      published_at: '2026-11-30T10:00:00Z',
      assets: [
        { name: 'tycho.tar.gz', browser_download_url: 'https://example.invalid/v0.2.30/tycho.tar.gz', size: 9_000_000 },
        { name: 'Tycho-0.2.3-windows-x64-portable.exe', browser_download_url: 'https://example.invalid/v0.2.30/win.exe', size: 5_000_000 },
        { name: 'Tycho-0.2.3-macos-universal.dmg', browser_download_url: 'https://example.invalid/v0.2.30/mac.dmg', size: 6_000_000 },
      ],
    },
    {
      tag_name: 'v0.2.29',
      draft: false,
      prerelease: false,
      html_url: 'https://github.com/XaineChaeson/tycho/releases/tag/v0.2.29',
      assets: [
        { name: 'Tycho-0.2.3-windows-x64-portable.exe', browser_download_url: 'https://example.invalid/v0.2.29/win.exe', size: 5_000_000 },
      ],
    },
    {
      tag_name: 'app-v0.2.2',
      draft: false,
      prerelease: false,
      assets: [
        { name: 'Tycho-0.2.2-windows-x64-portable.exe', browser_download_url: 'https://example.invalid/app-v0.2.2/win.exe', size: 4_800_000 },
      ],
    },
  ]);
  assert.ok(unified);
  assert.equal(unified.shell_version, '0.2.3');
  assert.equal(unified.release_tag, 'v0.2.30');
  assert.equal(unified.assets.windows_portable?.url, 'https://example.invalid/v0.2.30/win.exe');
  assert.equal(unified.assets.macos_dmg?.name, 'Tycho-0.2.3-macos-universal.dmg');

  const legacyOnly = pickLatestDesktopRelease([
    {
      tag_name: 'v0.2.28',
      draft: false,
      prerelease: false,
      assets: [{ name: 'tycho.tar.gz', browser_download_url: 'https://example.invalid/v0.2.28/tycho.tar.gz', size: 9_000_000 }],
    },
    {
      tag_name: 'app-v0.2.2',
      draft: false,
      prerelease: false,
      html_url: 'https://github.com/XaineChaeson/tycho/releases/tag/app-v0.2.2',
      assets: [
        { name: 'Tycho-0.2.2-windows-x64-setup.exe', browser_download_url: 'https://example.invalid/app-v0.2.2/setup.exe', size: 4_900_000 },
      ],
    },
  ]);
  assert.equal(legacyOnly, null);
});

test('desktopLatestManifest and resolveDesktopDownload bridge unified v* desktop binaries with SHA-256 verification and caching', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'tycho-desktop-bridge-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const exeBytes = Buffer.from('mock-windows-portable-exe-0.2.4');
  const exeSha = createHash('sha256').update(exeBytes).digest('hex');
  const setupBytes = Buffer.from('mock-windows-setup-exe-0.2.4');
  const setupSha = createHash('sha256').update(setupBytes).digest('hex');
  let downloadHits = 0;

  const fetchMock: typeof fetch = (async (url) => {
    const href = String(url);
    if (href.includes('/releases')) {
      return new Response(JSON.stringify([
        {
          tag_name: 'v0.2.29',
          draft: false,
          prerelease: false,
          published_at: '2026-11-30T01:00:00Z',
          html_url: 'https://github.com/XaineChaeson/tycho/releases/tag/v0.2.29',
          body: 'Unified v0.2.29 release',
          assets: [
            { name: 'tycho.tar.gz', browser_download_url: 'https://example.invalid/v0.2.29/tycho.tar.gz', size: 9_000_000, digest: `sha256:${'a'.repeat(64)}` },
            { name: 'Tycho-0.2.4-windows-x64-portable.exe', browser_download_url: 'https://example.invalid/v0.2.29/portable.exe', size: exeBytes.length },
            { name: 'Tycho-0.2.4-windows-x64-setup.exe', browser_download_url: 'https://example.invalid/v0.2.29/setup.exe', size: setupBytes.length },
            { name: 'SHA256SUMS.txt', browser_download_url: 'https://example.invalid/v0.2.29/SHA256SUMS.txt', size: 256 },
          ],
        },
      ]), { status: 200 });
    }
    if (href.endsWith('/SHA256SUMS.txt')) {
      return new Response(`${exeSha}  Tycho-0.2.4-windows-x64-portable.exe\n${setupSha}  Tycho-0.2.4-windows-x64-setup.exe\n`, { status: 200 });
    }
    if (href.endsWith('/portable.exe')) {
      downloadHits += 1;
      return new Response(exeBytes, { status: 200 });
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;

  const service = createHostUpdateService({
    dataDir: root,
    programDir: root,
    currentVersion: () => '0.2.29',
    intervalMs: () => 0,
    fetchFn: fetchMock,
    startUpgrade: () => null,
    log: () => {},
  });

  const manifest = await service.desktopLatestManifest('windows-x64');
  assert.ok(manifest);
  assert.equal(manifest.version, '0.2.4');
  assert.equal(manifest.artifact?.filename, 'Tycho-0.2.4-windows-x64-portable.exe');
  assert.equal(manifest.artifact?.sha256, exeSha);
  assert.equal(manifest.artifact?.url, '/api/desktop/download/Tycho-0.2.4-windows-x64-portable.exe');
  assert.equal(manifest.artifact?.installer_filename, 'Tycho-0.2.4-windows-x64-setup.exe');
  assert.equal(manifest.artifact?.installer_sha256, setupSha);

  // Unregistered files are strictly refused
  assert.equal(await service.resolveDesktopDownload('evil.exe'), null);

  // First download fetches, verifies SHA-256, and caches; second call is a local cache hit
  const firstPath = await service.resolveDesktopDownload('Tycho-0.2.4-windows-x64-portable.exe');
  assert.ok(firstPath);
  assert.equal(downloadHits, 1);
  const secondPath = await service.resolveDesktopDownload('Tycho-0.2.4-windows-x64-portable.exe');
  assert.equal(secondPath, firstPath);
  assert.equal(downloadHits, 1);
});
