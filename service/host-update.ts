// Host automatic update check & Console-confirmed safe one-click upgrade.
//
// Periodically queries GitHub Releases for stable server tags (`v<major>.<minor>.<patch>` with a
// `tycho.tar.gz` asset), strictly ignoring desktop releases (`app-v*`), drafts, and prereleases.
// Checking is read-only and never auto-upgrades without explicit owner confirmation from the Console.
// Applying an update verifies SHA-256, inspects the archive's declared `tycho.ledger` version
// (requiring an explicit second confirmation if the ledger schema advances), writes a verified
// pre-upgrade backup, and hands off to the out-of-cgroup `upgradeStarter` (`tycho update --from ... --automatic`)
// so the host performs graceful drain, health verification, and automatic rollback on startup failure.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { backupSnapshotObjects } from './snapshot-object-backup.ts';
import { backup, DatabaseSync } from 'node:sqlite';
import { autostartManages } from '../cli/install.ts';
import { launcherPath } from '../cli/launcher.ts';
import { prefixOf } from '../cli/paths.ts';
import { realSystem } from '../cli/system.ts';
import { upgradeRunning, type UpgradeStarter } from '../cli/upgrade.ts';
import { SCHEMA_VERSION, verifySnapshot } from './db.ts';
import { InputError } from './errors.ts';
import {
  readReleaseIntent,
  readReleaseResult,
  writeReleaseIntent,
  writeReleaseResult,
  type ReleaseIntent,
  type ReleaseResult,
} from './releases.ts';

export const DEFAULT_HOST_RELEASE_REPO = 'XaineChaeson/tycho';
const SERVER_TAG_RE = /^v(\d+\.\d+\.\d+)$/;
const DESKTOP_ASSET_VER_RE = /^Tycho-(\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?)-(windows-x64-portable\.exe|windows-x64-setup\.exe|macos-universal\.dmg|linux-x86_64\.AppImage|linux-amd64\.deb)$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const FETCH_TIMEOUT_MS = 15_000;
const DOWNLOAD_TIMEOUT_MS = 180_000;
const INITIAL_CHECK_DELAY_MS = 15_000;
const MAX_PRE_UPGRADE_BACKUPS = 3;

export interface GitHubReleaseAssetItem {
  name?: unknown;
  browser_download_url?: unknown;
  size?: unknown;
  digest?: unknown;
}

export interface GitHubReleaseApiItem {
  tag_name?: unknown;
  draft?: unknown;
  prerelease?: unknown;
  published_at?: unknown;
  html_url?: unknown;
  body?: unknown;
  assets?: unknown;
}

export interface HostReleaseInfo {
  version: string;
  tag: string;
  published_at: string | null;
  url: string | null;
  notes: string;
  asset_name: string;
  download_url: string;
  bytes: number;
  sha256: string | null;
  checksums_url: string | null;
}

export interface DesktopAssetSummary {
  name: string;
  url: string;
  bytes: number;
  sha256?: string | null;
}

export interface DesktopReleaseSummary {
  shell_version: string;
  release_tag: string;
  release_url: string | null;
  published_at: string | null;
  notes?: string | null;
  checksums_url?: string | null;
  assets: {
    windows_portable?: DesktopAssetSummary;
    windows_setup?: DesktopAssetSummary;
    macos_dmg?: DesktopAssetSummary;
    linux_appimage?: DesktopAssetSummary;
    linux_deb?: DesktopAssetSummary;
  };
}

export interface DesktopHostArtifact {
  filename: string;
  sha256: string;
  size: number;
  url: string;
  installer_filename?: string;
  installer_sha256?: string;
  installer_url?: string;
}

export interface DesktopHostLatestManifest {
  version: string;
  published_at: string | null;
  notes: string | null;
  artifact?: DesktopHostArtifact | null;
  platforms: Record<string, DesktopHostArtifact>;
}

export interface HostUpdateStatus {
  current_version: string;
  current_ledger: number;
  installed: boolean;
  autostart_managed: boolean;
  autostart_reason: string | null;
  update_available: boolean;
  checking: boolean;
  last_checked_at: string | null;
  check_error: string | null;
  latest: Omit<HostReleaseInfo, 'download_url' | 'checksums_url'> | null;
  desktop?: DesktopReleaseSummary | null;
  upgrading: boolean;
  last_result: ReleaseResult | null;
  intent: ReleaseIntent | null;
}

export type HostUpdateApplyResult =
  | {
      started: false;
      requires_migration_confirm: true;
      version: string;
      current_ledger: number;
      target_ledger: number;
      basis: string | null;
      sha256: string;
      bytes: number;
    }
  | {
      started: boolean;
      requires_migration_confirm?: false;
      version: string;
      sha256: string;
      bytes: number;
      backup_path: string | null;
    };

export interface TarballPackageManifest {
  version: string | null;
  ledger: number | null;
  basis: string | null;
  projectHome: number | null;
}

export function parseStableServerTag(tag: string): string | null {
  const match = SERVER_TAG_RE.exec(tag.trim());
  return match ? match[1]! : null;
}

export function compareSemver(a: string, b: string): number {
  const pa = a.split('.').map((n) => Number.parseInt(n, 10));
  const pb = b.split('.').map((n) => Number.parseInt(n, 10));
  if (pa.length !== 3 || pb.length !== 3 || pa.some(Number.isNaN) || pb.some(Number.isNaN)) {
    return a.localeCompare(b);
  }
  for (let i = 0; i < 3; i += 1) {
    if (pa[i]! !== pb[i]!) return pa[i]! - pb[i]!;
  }
  return 0;
}

export function isNewerSemver(candidate: string, current: string): boolean {
  if (!/^\d+\.\d+\.\d+$/.test(candidate) || !/^\d+\.\d+\.\d+$/.test(current)) return false;
  return compareSemver(candidate, current) > 0;
}

export function parseSha256Sums(content: string, assetName = 'tycho.tar.gz'): string | null {
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = /^([0-9a-f]{64})\s+\*?(.+)$/i.exec(line);
    if (!match) continue;
    const [, hash, file] = match;
    if (file!.trim() === assetName || file!.trim().endsWith(`/${assetName}`)) {
      return hash!.toLowerCase();
    }
  }
  return null;
}

function digestSha256(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  const value = trimmed.startsWith('sha256:') ? trimmed.slice('sha256:'.length) : trimmed;
  return SHA256_HEX_RE.test(value) ? value.toLowerCase() : null;
}

export function pickLatestStableServerRelease(releases: readonly GitHubReleaseApiItem[]): HostReleaseInfo | null {
  const candidates: HostReleaseInfo[] = [];
  for (const item of releases) {
    if (!item || item.draft === true || item.prerelease === true) continue;
    if (typeof item.tag_name !== 'string') continue;
    const version = parseStableServerTag(item.tag_name);
    if (version === null) continue;
    const assets = Array.isArray(item.assets) ? (item.assets as GitHubReleaseAssetItem[]) : [];
    const tarball = assets.find((asset) => asset?.name === 'tycho.tar.gz' && typeof asset.browser_download_url === 'string');
    if (!tarball) continue;
    const checksums = assets.find((asset) => asset?.name === 'SHA256SUMS' && typeof asset.browser_download_url === 'string');
    candidates.push({
      version,
      tag: item.tag_name,
      published_at: typeof item.published_at === 'string' ? item.published_at : null,
      url: typeof item.html_url === 'string' ? item.html_url : null,
      notes: typeof item.body === 'string' ? item.body.trim() : '',
      asset_name: 'tycho.tar.gz',
      download_url: tarball.browser_download_url as string,
      bytes: typeof tarball.size === 'number' && Number.isFinite(tarball.size) ? tarball.size : 0,
      sha256: digestSha256(tarball.digest),
      checksums_url: typeof checksums?.browser_download_url === 'string' ? checksums.browser_download_url : null,
    });
  }
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => compareSemver(b.version, a.version));
  return candidates[0]!;
}

// Extract the latest published Desktop Thin-Shell installers from GitHub Releases.
// Unified releases carry forward desktop installers when they have not changed.
// Shell version is parsed from the desktop asset filename (`Tycho-<shell_ver>-...`), so carrying
// forward unchanged desktop binaries into a newer `v0.2.x` release never inflates shell_version.
export function pickLatestDesktopRelease(releases: readonly GitHubReleaseApiItem[]): DesktopReleaseSummary | null {
  interface Candidate {
    summary: DesktopReleaseSummary;
    serverVersion: string;
  }
  const candidates: Candidate[] = [];
  for (const item of releases) {
    if (!item || item.draft === true || item.prerelease === true) continue;
    if (typeof item.tag_name !== 'string') continue;
    const serverVersion = parseStableServerTag(item.tag_name);
    if (serverVersion === null) continue;

    const rawAssets = Array.isArray(item.assets) ? (item.assets as GitHubReleaseAssetItem[]) : [];
    const assets: DesktopReleaseSummary['assets'] = {};
    let shellVersion: string | null = null;
    for (const asset of rawAssets) {
      if (!asset || typeof asset.name !== 'string' || typeof asset.browser_download_url !== 'string') continue;
      const match = DESKTOP_ASSET_VER_RE.exec(asset.name.trim());
      if (!match) continue;
      const [, ver, suffix] = match;
      const entry: DesktopAssetSummary = {
        name: asset.name.trim(),
        url: asset.browser_download_url,
        bytes: typeof asset.size === 'number' && Number.isFinite(asset.size) ? asset.size : 0,
        sha256: digestSha256(asset.digest),
      };
      let matched = false;
      if (suffix === 'windows-x64-portable.exe') { assets.windows_portable = entry; matched = true; }
      else if (suffix === 'windows-x64-setup.exe') { assets.windows_setup = entry; matched = true; }
      else if (suffix === 'macos-universal.dmg') { assets.macos_dmg = entry; matched = true; }
      else if (suffix === 'linux-x86_64.AppImage') { assets.linux_appimage = entry; matched = true; }
      else if (suffix === 'linux-amd64.deb') { assets.linux_deb = entry; matched = true; }
      if (matched && !shellVersion && ver) shellVersion = ver;
    }
    if (!shellVersion) continue;

    const checksums = rawAssets.find((asset) => (
      (asset?.name === 'SHA256SUMS.txt' || asset?.name === 'SHA256SUMS')
      && typeof asset.browser_download_url === 'string'
    ));

    candidates.push({
      summary: {
        shell_version: shellVersion,
        release_tag: item.tag_name,
        release_url: typeof item.html_url === 'string' ? item.html_url : null,
        published_at: typeof item.published_at === 'string' ? item.published_at : null,
        notes: typeof item.body === 'string' ? item.body.trim() : null,
        checksums_url: typeof checksums?.browser_download_url === 'string' ? checksums.browser_download_url : null,
        assets,
      },
      serverVersion,
    });
  }
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => {
    const coreA = a.summary.shell_version.split('-')[0]!;
    const coreB = b.summary.shell_version.split('-')[0]!;
    const shellDiff = compareSemver(coreB, coreA);
    if (shellDiff !== 0) return shellDiff;
    return compareSemver(b.serverVersion, a.serverVersion);
  });
  return candidates[0]!.summary;
}

export function inspectTarballPackage(tarFile: string): TarballPackageManifest {
  const readEntry = (name: string): string | null => {
    try {
      return execFileSync('tar', ['-xOf', tarFile, name], {
        encoding: 'utf8',
        windowsHide: true,
        maxBuffer: 2 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch {
      return null;
    }
  };
  const releaseRaw = readEntry('release.json') ?? readEntry('./release.json');
  const pkgRaw = readEntry('package.json') ?? readEntry('./package.json');
  const versionRaw = readEntry('VERSION') ?? readEntry('./VERSION');
  let releaseVersion: string | null = null;
  if (releaseRaw) {
    try {
      const parsed = JSON.parse(releaseRaw) as { version?: unknown };
      if (typeof parsed.version === 'string' && parsed.version.trim() !== '') releaseVersion = parsed.version.trim();
    } catch { /* fall through */ }
  }
  let pkgVersion: string | null = null;
  let ledger: number | null = null;
  let basis: string | null = null;
  let projectHome: number | null = null;
  if (pkgRaw) {
    try {
      const parsed = JSON.parse(pkgRaw) as {
        version?: unknown;
        tycho?: { ledger?: unknown; basis?: unknown; project_home?: unknown };
      };
      if (typeof parsed.version === 'string' && parsed.version.trim() !== '') pkgVersion = parsed.version.trim();
      if (Number.isInteger(parsed.tycho?.ledger)) ledger = parsed.tycho!.ledger as number;
      if (typeof parsed.tycho?.basis === 'string' && parsed.tycho.basis.trim() !== '') basis = parsed.tycho.basis.trim();
      if (parsed.tycho?.project_home === 1) projectHome = 1;
    } catch {
      // Malformed package.json leaves fields null and fails closed below.
    }
  }
  const version = releaseVersion || versionRaw?.trim() || pkgVersion;
  return { version: version && version.length > 0 ? version : null, ledger, basis, projectHome };
}

function sha256File(file: string): string {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

export async function createPreUpgradeLedgerBackup(dataDir: string, currentVersion: string): Promise<string> {
  const sourcePath = join(dataDir, 'ledger.db');
  const backupsDir = join(dataDir, 'host-updates', 'backups');
  mkdirSync(backupsDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const safeVersion = currentVersion.replace(/[^0-9A-Za-z._-]/g, '_');
  const target = join(backupsDir, `ledger-pre-upgrade-${stamp}-v${safeVersion}.db`);
  const partial = `${target}.partial`;
  try {
    const source = new DatabaseSync(sourcePath, { readOnly: true });
    try {
      await backup(source, partial, { rate: 2 ** 31 - 1 });
    } finally {
      source.close();
    }
    verifySnapshot(partial);
    await backupSnapshotObjects({ ledgerFile: partial, from: dataDir, to: backupsDir });
    renameSync(partial, target);
  } finally {
    rmSync(partial, { force: true });
  }
  // Keep only the most recent pre-upgrade safety snapshots.
  try {
    const entries = readdirSync(backupsDir)
      .filter((name) => name.startsWith('ledger-pre-upgrade-') && name.endsWith('.db'))
      .sort()
      .reverse();
    for (const stale of entries.slice(MAX_PRE_UPGRADE_BACKUPS)) {
      rmSync(join(backupsDir, stale), { force: true });
    }
  } catch {
    // Best-effort pruning only.
  }
  return target;
}

export interface HostUpdateOptions {
  dataDir: string;
  programDir: string;
  currentVersion: () => string;
  intervalMs: () => number;
  repo?: string;
  fetchFn?: typeof fetch;
  githubToken?: () => string | null;
  startUpgrade: UpgradeStarter;
  isUpgrading?: () => boolean;
  autostartCheck?: () => { managed: boolean; why?: string };
  inspectTarball?: (tarFile: string) => TarballPackageManifest;
  runBackup?: () => Promise<string | null>;
  noteAudit?: (action: string, actor: string, detail: Record<string, unknown>) => void;
  log?: (line: string) => void;
}

export function createHostUpdateService(options: HostUpdateOptions) {
  const repo = options.repo ?? DEFAULT_HOST_RELEASE_REPO;
  const fetchFn = options.fetchFn ?? fetch;
  const inspectTar = options.inspectTarball ?? inspectTarballPackage;
  const log = options.log ?? ((line: string) => console.error(line));

  let latest: HostReleaseInfo | null = null;
  let desktop: DesktopReleaseSummary | null = null;
  let lastCheckedAt: string | null = null;
  let checkError: string | null = null;
  let checking = false;
  let inFlightCheck: Promise<HostUpdateStatus> | null = null;
  let localLaunching = false;
  let timer: NodeJS.Timeout | null = null;
  let stopped = false;

  const isInstalled = (): boolean => prefixOf(options.programDir) !== null;

  const isUpgradingNow = (): boolean => {
    if (localLaunching) return true;
    if (options.isUpgrading?.()) return true;
    const prefix = prefixOf(options.programDir);
    return prefix !== null && upgradeRunning(prefix);
  };

  const autostartState = (): { managed: boolean; reason: string | null } => {
    if (!isInstalled()) return { managed: false, reason: '当前以源码目录运行，请通过 git pull 更新' };
    if (options.autostartCheck) {
      const check = options.autostartCheck();
      return { managed: check.managed, reason: check.managed ? null : (check.why ?? null) };
    }
    try {
      const check = autostartManages(realSystem(), options.programDir, options.dataDir);
      return { managed: check.managed, reason: check.managed ? null : check.why };
    } catch (err) {
      return { managed: false, reason: (err as Error).message };
    }
  };

  function status(): HostUpdateStatus {
    const currentVersion = options.currentVersion();
    const installed = isInstalled();
    const auto = autostartState();
    const updateAvailable = latest !== null && isNewerSemver(latest.version, currentVersion);
    return {
      current_version: currentVersion,
      current_ledger: SCHEMA_VERSION,
      installed,
      autostart_managed: auto.managed,
      autostart_reason: auto.reason,
      update_available: updateAvailable,
      checking,
      last_checked_at: lastCheckedAt,
      check_error: checkError,
      latest: latest === null
        ? null
        : {
            version: latest.version,
            tag: latest.tag,
            published_at: latest.published_at,
            url: latest.url,
            notes: latest.notes,
            asset_name: latest.asset_name,
            bytes: latest.bytes,
            sha256: latest.sha256,
          },
      desktop,
      upgrading: isUpgradingNow(),
      last_result: readReleaseResult(options.dataDir),
      intent: readReleaseIntent(options.dataDir),
    };
  }

  function requestHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      Accept: 'application/vnd.github+json',
      'User-Agent': `tycho-host-updater/${options.currentVersion()}`,
    };
    const token = options.githubToken?.();
    if (token && token.trim() !== '') {
      headers.Authorization = `Bearer ${token.trim()}`;
    }
    return headers;
  }

  async function resolveSha256(release: HostReleaseInfo): Promise<string | null> {
    if (release.sha256) return release.sha256;
    if (!release.checksums_url) return null;
    const response = await fetchFn(release.checksums_url, {
      headers: { 'User-Agent': `tycho-host-updater/${options.currentVersion()}` },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!response.ok) return null;
    const text = await response.text();
    return parseSha256Sums(text, release.asset_name);
  }

  async function runCheck(): Promise<HostUpdateStatus> {
    checking = true;
    try {
      const apiUrl = `https://api.github.com/repos/${repo}/releases?per_page=20`;
      const response = await fetchFn(apiUrl, {
        headers: requestHeaders(),
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (!response.ok) {
        throw new Error(`GitHub API 返回 HTTP ${response.status}`);
      }
      const items = (await response.json()) as GitHubReleaseApiItem[];
      if (!Array.isArray(items)) {
        throw new Error('GitHub Releases 返回格式异常');
      }
      const picked = pickLatestStableServerRelease(items);
      const pickedDesktop = pickLatestDesktopRelease(items);
      if (pickedDesktop) {
        const missingSha = Object.values(pickedDesktop.assets).some((a) => a && !a.sha256);
        if (missingSha && pickedDesktop.checksums_url) {
          try {
            const sumsResp = await fetchFn(pickedDesktop.checksums_url, {
              headers: { 'User-Agent': `tycho-host-updater/${options.currentVersion()}` },
              signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
            });
            if (sumsResp.ok) {
              const sumsText = await sumsResp.text();
              for (const asset of Object.values(pickedDesktop.assets)) {
                if (asset && !asset.sha256) {
                  asset.sha256 = parseSha256Sums(sumsText, asset.name);
                }
              }
            }
          } catch {
            // Keep partial digests; unresolved assets are excluded from /api/desktop/latest.
          }
        }
      }
      desktop = pickedDesktop;
      if (picked) {
        if (!picked.sha256 && picked.checksums_url) {
          try {
            picked.sha256 = await resolveSha256(picked);
          } catch {
            // Keep null; applyUpdate will retry or fail closed if checksum is missing.
          }
        }
        latest = picked;
      } else {
        latest = null;
      }
      lastCheckedAt = new Date().toISOString();
      checkError = null;
    } catch (err) {
      lastCheckedAt = new Date().toISOString();
      checkError = `检查更新失败：${(err as Error).message}`;
    } finally {
      checking = false;
      inFlightCheck = null;
    }
    return status();
  }

  function checkNow(): Promise<HostUpdateStatus> {
    if (inFlightCheck) return inFlightCheck;
    inFlightCheck = runCheck();
    return inFlightCheck;
  }

  async function downloadVerifiedPackage(release: HostReleaseInfo): Promise<{ file: string; sha256: string; bytes: number }> {
    const expectedSha = release.sha256 ?? (await resolveSha256(release));
    if (!expectedSha) {
      throw new InputError(`发行版 v${release.version} 缺少 SHA-256 校验摘要，出于安全原因拒绝自动安装。请核实后手工使用 tycho update --from 安装。`);
    }
    const dir = join(options.dataDir, 'host-updates', release.version);
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `tycho-${release.version}.tar.gz`);
    if (existsSync(file)) {
      const existingSha = sha256File(file);
      if (existingSha === expectedSha) {
        return { file, sha256: existingSha, bytes: statSync(file).size };
      }
      rmSync(file, { force: true });
    }
    const partial = `${file}.${process.pid}.partial`;
    const response = await fetchFn(release.download_url, {
      headers: { 'User-Agent': `tycho-host-updater/${options.currentVersion()}` },
      signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
    });
    if (!response.ok) {
      throw new Error(`下载发行版 v${release.version} 失败（HTTP ${response.status}）`);
    }
    const buffer = Buffer.from(await response.arrayBuffer());
    const actualSha = createHash('sha256').update(buffer).digest('hex');
    if (actualSha !== expectedSha) {
      throw new InputError(`下载的发布包 SHA-256 校验不匹配（预期 ${expectedSha.slice(0, 12)}…，实际 ${actualSha.slice(0, 12)}…），已中止升级`);
    }
    writeFileSync(partial, buffer);
    renameSync(partial, file);
    return { file, sha256: actualSha, bytes: buffer.length };
  }

  async function applyUpdate(input: {
    version?: string;
    allowLedgerMigration?: boolean;
    actor: string;
  }): Promise<HostUpdateApplyResult> {
    const prefix = prefixOf(options.programDir);
    if (prefix === null) {
      throw new InputError('这是源码目录里的 tycho，没有可切换的版本：请用 git pull 更新它');
    }
    const launcher = launcherPath(prefix, process.platform);
    if (!existsSync(launcher)) {
      throw new InputError(`${launcher} 不在：请重新运行一次安装脚本，或运行 tycho doctor 检查安装`);
    }
    const auto = autostartState();
    if (!auto.managed) {
      throw new InputError(
        `当前服务未由开机自启托管（${auto.reason ?? '未安装开机自启'}）：升级切换后需要开机自启自动拉起新版本并执行健康检查与失败回滚。`
        + '请先运行 tycho service install，再从控制台一键升级；或直接在终端执行 tycho update。',
      );
    }
    if (isUpgradingNow()) {
      const targetVersion = latest?.version ?? input.version ?? options.currentVersion();
      return {
        started: false,
        version: targetVersion,
        sha256: latest?.sha256 ?? '',
        bytes: latest?.bytes ?? 0,
        backup_path: null,
      };
    }

    localLaunching = true;
    let started = false;
    try {
      if (latest === null) {
        await checkNow();
      }
      if (latest === null) {
        throw new InputError(checkError ?? '未查询到可用的稳定服务器发行版，请先点击“检查更新”');
      }
      const target = latest;
      if (input.version !== undefined && input.version !== target.version) {
        throw new InputError(`目标版本已变化（请求 ${input.version}，当前最新 ${target.version}），请刷新后重新确认`);
      }
      const currentVersion = options.currentVersion();
      if (!isNewerSemver(target.version, currentVersion)) {
        throw new InputError(`当前已是最新版本 v${currentVersion}（最新稳定版 v${target.version}），无需升级`);
      }

      const pkg = await downloadVerifiedPackage(target);
      const manifest = inspectTar(pkg.file);
      if (manifest.version !== target.version) {
        throw new InputError(`发布包内声明的版本（${manifest.version ?? '未知'}）与目标版本 ${target.version} 不一致，已中止升级`);
      }
      if (manifest.ledger === null || manifest.basis === null) {
        throw new InputError(`发布包 v${target.version} 缺少账本版本声明（tycho.ledger / tycho.basis），拒绝自动升级`);
      }
      if (manifest.ledger < SCHEMA_VERSION) {
        throw new InputError(`发布包 v${target.version} 的账本版本（${manifest.ledger}）低于当前账本（${SCHEMA_VERSION}），不能降级切换`);
      }
      if (manifest.ledger > SCHEMA_VERSION && input.allowLedgerMigration !== true) {
        return {
          started: false,
          requires_migration_confirm: true,
          version: target.version,
          current_ledger: SCHEMA_VERSION,
          target_ledger: manifest.ledger,
          basis: manifest.basis,
          sha256: pkg.sha256,
          bytes: pkg.bytes,
        };
      }

      // Mandatory pre-upgrade backup before stopping or switching versions.
      let backupPath: string | null = null;
      if (options.runBackup) {
        backupPath = await options.runBackup();
      } else if (existsSync(join(options.dataDir, 'ledger.db'))) {
        backupPath = await createPreUpgradeLedgerBackup(options.dataDir, currentVersion);
      }

      options.noteAudit?.('host.update_launch', input.actor, {
        from: currentVersion,
        to: target.version,
        sha256: pkg.sha256,
        allow_ledger_migration: input.allowLedgerMigration === true,
        backup_path: backupPath,
      });

      writeReleaseIntent(options.dataDir, {
        at: new Date().toISOString(),
        run_id: 'host-update',
        name: `tycho-${target.version}.tar.gz`,
        version: target.version,
        sha256: pkg.sha256,
        bytes: pkg.bytes,
        file: pkg.file,
      });

      try {
        const trouble = options.startUpgrade({
          launcher,
          packageFile: pkg.file,
          version: target.version,
          sha256: pkg.sha256,
          dataDir: options.dataDir,
          ...(input.allowLedgerMigration === true ? { allowLedgerMigration: true } : {}),
        });
        if (trouble !== null) {
          throw new Error(`没能启动升级命令（${trouble}）：可在终端运行 tycho update --from ${pkg.file}`);
        }
      } catch (err) {
        writeReleaseResult(options.dataDir, {
          at: new Date().toISOString(), from: currentVersion, to: target.version,
          ok: false, verified: false, rolled_back: false, in_use: currentVersion, lines: [String(err)],
        });
        throw err;
      }
      started = true;
      log(`开始一键升级主机：v${currentVersion} → v${target.version}（包 ${pkg.file}）`);
      return {
        started: true,
        version: target.version,
        sha256: pkg.sha256,
        bytes: pkg.bytes,
        backup_path: backupPath,
      };
    } finally {
      if (!started) {
        localLaunching = false;
      }
    }
  }

  function scheduleNext(delayMs: number): void {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (stopped) return;
    if (!isInstalled() || process.env.TYCHO_DISABLE_UPDATE_CHECK === '1') return;
    const interval = options.intervalMs();
    if (interval <= 0) return;
    timer = setTimeout(() => {
      timer = null;
      if (stopped) return;
      void checkNow().finally(() => {
        const nextInterval = options.intervalMs();
        if (!stopped && nextInterval > 0) scheduleNext(nextInterval);
      });
    }, delayMs);
    timer.unref();
  }

  function start(): void {
    stopped = false;
    const interval = options.intervalMs();
    if (interval > 0) {
      scheduleNext(Math.min(INITIAL_CHECK_DELAY_MS, interval));
    }
  }

  function reschedule(): void {
    if (stopped) return;
    const interval = options.intervalMs();
    if (interval <= 0) {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      return;
    }
    scheduleNext(interval);
  }

  function stop(): void {
    stopped = true;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  }

  const inFlightDesktopDownloads = new Map<string, Promise<string>>();

  function desktopCacheDir(): string {
    return join(options.dataDir, 'desktop-releases', 'cache');
  }

  function buildDesktopPlatformEntry(
    primary: DesktopAssetSummary | undefined,
    installer?: DesktopAssetSummary,
  ): DesktopHostArtifact | null {
    if (!primary || !primary.sha256 || !SHA256_HEX_RE.test(primary.sha256)) return null;
    const hasInstaller = Boolean(installer && installer.sha256 && SHA256_HEX_RE.test(installer.sha256));
    return {
      filename: primary.name,
      sha256: primary.sha256.toLowerCase(),
      size: primary.bytes,
      url: `/api/desktop/download/${encodeURIComponent(primary.name)}`,
      ...(hasInstaller && installer ? {
        installer_filename: installer.name,
        installer_sha256: installer.sha256!.toLowerCase(),
        installer_url: `/api/desktop/download/${encodeURIComponent(installer.name)}`,
      } : {}),
    };
  }

  // Synthesize the Host `/api/desktop/latest` manifest from the unified GitHub Release so legacy
  // desktop clients (`v0.2.0`–`v0.2.3`, which only filter `app-v*` on GitHub directly) and
  // intranet clients seamlessly discover and 1-click upgrade to the unified desktop shell.
  async function desktopLatestManifest(platformKey?: string): Promise<DesktopHostLatestManifest | null> {
    if (!desktop && !lastCheckedAt) {
      await checkNow().catch(() => undefined);
    }
    if (!desktop) return null;
    const platforms: Record<string, DesktopHostArtifact> = {};
    const win = buildDesktopPlatformEntry(desktop.assets.windows_portable, desktop.assets.windows_setup);
    if (win) platforms['windows-x64'] = win;
    const mac = buildDesktopPlatformEntry(desktop.assets.macos_dmg);
    if (mac) platforms['macos-universal'] = mac;
    const lin = buildDesktopPlatformEntry(desktop.assets.linux_appimage, desktop.assets.linux_deb);
    if (lin) platforms['linux-x86_64'] = lin;
    if (Object.keys(platforms).length === 0) return null;
    return {
      version: desktop.shell_version,
      published_at: desktop.published_at,
      notes: desktop.notes ?? null,
      ...(platformKey ? { artifact: platforms[platformKey] ?? null } : {}),
      platforms,
    };
  }

  // On-demand, SHA-256-verified cache proxy for `/api/desktop/download/:name`, strictly allowlisted
  // to desktop installer filenames published in the current unified Release.
  async function resolveDesktopDownload(filename: string): Promise<string | null> {
    if (!desktop && !lastCheckedAt) {
      await checkNow().catch(() => undefined);
    }
    if (!desktop) return null;
    const matched = Object.values(desktop.assets).find((a) => a && a.name === filename);
    if (!matched || !matched.sha256 || !SHA256_HEX_RE.test(matched.sha256)) return null;
    const expectedSha = matched.sha256.toLowerCase();
    const cacheDir = desktopCacheDir();
    mkdirSync(cacheDir, { recursive: true });
    const targetPath = join(cacheDir, matched.name);
    if (existsSync(targetPath)) {
      try {
        if (sha256File(targetPath) === expectedSha) return targetPath;
      } catch { /* redownload */ }
      try { rmSync(targetPath, { force: true }); } catch { /* best effort */ }
    }
    const existing = inFlightDesktopDownloads.get(matched.name);
    if (existing) return existing;

    const job = (async () => {
      const partPath = `${targetPath}.${process.pid}.${Date.now()}.part`;
      try {
        const resp = await fetchFn(matched.url, {
          headers: { 'User-Agent': `tycho-host-updater/${options.currentVersion()}` },
          signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
        });
        if (!resp.ok) throw new Error(`下载桌面安装包失败（HTTP ${resp.status}）`);
        const buf = Buffer.from(await resp.arrayBuffer());
        const actualSha = createHash('sha256').update(buf).digest('hex');
        if (actualSha !== expectedSha) {
          throw new Error(`桌面安装包 SHA-256 校验不匹配（期望 ${expectedSha.slice(0, 12)}…，实际 ${actualSha.slice(0, 12)}…）`);
        }
        writeFileSync(partPath, buf);
        renameSync(partPath, targetPath);
        // Prune cached installers from older desktop shell versions.
        const keepNames = new Set(Object.values(desktop?.assets ?? {}).map((a) => a?.name).filter(Boolean));
        try {
          for (const entry of readdirSync(cacheDir)) {
            if (!keepNames.has(entry) && !entry.endsWith('.part')) {
              rmSync(join(cacheDir, entry), { force: true });
            }
          }
        } catch { /* best effort */ }
        return targetPath;
      } catch (err) {
        try { rmSync(partPath, { force: true }); } catch { /* best effort */ }
        throw err;
      }
    })();

    inFlightDesktopDownloads.set(matched.name, job);
    try {
      return await job;
    } finally {
      inFlightDesktopDownloads.delete(matched.name);
    }
  }

  return {
    status,
    isUpgrading: isUpgradingNow,
    checkNow,
    applyUpdate,
    desktopLatestManifest,
    resolveDesktopDownload,
    start,
    reschedule,
    stop,
  };
}

export type HostUpdateService = ReturnType<typeof createHostUpdateService>;
