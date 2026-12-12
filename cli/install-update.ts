import { createHash } from 'node:crypto';
import { copyFileSync, cpSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { dataDirOf } from '../service/config.ts';
import { launchFailed } from '../service/release-handoff.ts';
import { readReleaseIntent, TASK_RELEASE_ENV, taskReleaseAttempt } from '../service/releases.ts';
import { pinnedVersions } from '../node/watch-runtime.ts';
import { archiveProblem } from './archive.ts';
import { fetchGitHubRelease } from './github-release.ts';
import { layoutOf, prefixOf, readCurrent } from './paths.ts';
import { said, tool, type Cli } from './system.ts';

// ---- update ----

export const NOT_INSTALLED = '这是源码目录里的 tycho，不是安装脚本装的那一份';

interface UpdateOptions {
  // Explicit GitHub release version; default selects the latest stable release.
  to?: string;
  // The digest the console confirmed the package by. Checked on the file as it is here
  // now: a package replaced or damaged since the click is not the one that was approved.
  expectSha256?: string;
  // The version the console confirmed: the package's own manifest has to say the same.
  expectVersion?: string;
  // Selected from GitHub or the console: only a release that
  // proves it leaves the ledger where it is goes this way (unless allowLedgerMigration is set).
  automatic?: boolean;
  allowLedgerMigration?: boolean;
}

const sha256Of = (file: string): string => createHash('sha256').update(readFileSync(file)).digest('hex');

export async function update(cli: Cli, from: string | undefined, options: UpdateOptions = {}): Promise<number> {
  const { system } = cli;
  const prefix = prefixOf(cli.appRoot);
  if (prefix === null) {
    cli.err(`${NOT_INSTALLED}：用 git pull 更新它。`);
    return 1;
  }
  const layout = layoutOf(prefix);
  const before = readCurrent(prefix);
  const data = dataDirOf(system.env, system.home);
  const attempt = taskReleaseAttempt(JSON.parse(system.env[TASK_RELEASE_ENV] || 'null'));
  const authorized = attempt && readReleaseIntent(data)?.handoff;
  const refuse = (why: string) => { if (authorized) launchFailed(data, prefix, attempt, why); };
  let expectVersion = options.expectVersion;
  let automatic = options.automatic === true;
  let onlyUpgrade = false;
  let githubVersion: string | undefined;
  // With this process's id in the name: another installer cleaning up leaves alone what
  // a live one is still unpacking.
  const staging = mkdtempSync(join(layout.versions, `.staging-${process.pid}-`));
  const download = `${staging}.tar.gz`;
  try {
    if (from !== undefined && statSync(from, { throwIfNoEntry: false })?.isDirectory()) {
      cpSync(from, staging, { recursive: true });
    } else {
      if (from === undefined) {
        const url = system.env.TYCHO_RELEASE_URL;
        if (url) {
          cli.out(`正在下载 ${url}`);
          const fetched = system.exec(tool(system, 'curl'), ['-fsSL', '-o', download, url], { timeoutMs: 180_000 });
          if (fetched.code !== 0) throw new Error(`下载 ${url} 没成功：${said(fetched)}。也可以先下载好，再用 tycho update --from <文件>。`);
        } else {
          cli.out(options.to === undefined ? '正在查询 GitHub 稳定发行版。' : `正在下载 GitHub 发行版 ${options.to}。`);
          const release = await fetchGitHubRelease(system, download, { version: options.to });
          githubVersion = release.version;
          if (expectVersion !== undefined && expectVersion !== release.version) throw new Error('GitHub 发行版本与确认的版本不一致，什么都没有解开。');
          expectVersion = release.version;
          automatic = true;
          onlyUpgrade = options.to === undefined;
        }
      } else if (existsSync(from)) {
        copyFileSync(from, download);
      } else {
        throw new Error(`找不到 ${from}。`);
      }
      // Before anything is unpacked: what is here now has to be the file the console
      // confirmed, not one that replaced it since.
      if (options.expectSha256 !== undefined) {
        const found = sha256Of(download);
        if (found !== options.expectSha256) {
          throw new Error(`这个包的内容和确认时的不一样（现在是 ${found.slice(0, 16)}…，确认的是 ${options.expectSha256.slice(0, 16)}…）：什么都没有解开。重新下载或重新验收这一轮，再上线。`);
        }
      }
      // By names relative to the versions directory: the tar that ships with Windows
      // takes its arguments in the system code page, which not every path survives.
      const problem = archiveProblem(system, basename(download), layout.versions);
      if (problem !== null) throw new Error(`${from ?? '下载的发布包'} 不能用：${problem}。什么都没有解开。`);
      const unpacked = system.exec(tool(system, 'tar'), ['-xzf', basename(download), '-C', basename(staging)], { cwd: layout.versions });
      if (unpacked.code !== 0) throw new Error(`解不开 ${from ?? '下载的发布包'}：${said(unpacked)}。`);
    }
    const entry = join(staging, 'cli', 'main.ts');
    if (!existsSync(entry) || !existsSync(join(staging, 'package.json'))) {
      throw new Error(`${from ?? '下载的文件'} 不是 tycho 的发布包。`);
    }
    // The new version installs itself: it knows its own launcher and service definition,
    // and it says how the install ended, before the switch or after it. What the console
    // confirmed travels with it: the version, and whether this is the automatic path.
    // Updating this copy must not change which installation the global command selects.
    const features = JSON.parse(readFileSync(join(staging, 'package.json'), 'utf8')).tycho;
    if (authorized && (features?.release_handoff !== 1 || !options.expectSha256 || !automatic || !existsSync(download))) {
      throw new Error('候选版本不能核实本次上线交接，请人工核实');
    }
    if (features?.node_watch_handoff !== 1 && pinnedVersions(prefix).size) throw new Error('旧版 Worker 还在使用运行目录，请等它结束');
    const installed = system.exec(system.execPath, [
      entry, 'install-self', '--prefix', prefix, '--node', system.execPath,
      ...(expectVersion === undefined ? [] : ['--expect-version', expectVersion]),
      ...(automatic ? ['--automatic'] : []),
      ...(onlyUpgrade ? ['--only-upgrade'] : []),
      ...(options.allowLedgerMigration === true ? ['--allow-ledger-migration'] : []),
    ], { env: { TYCHO_NO_MODIFY_PATH: '1', ...(authorized && { TYCHO_VERIFIED_RELEASE_SHA256: options.expectSha256! }) } });
    for (const line of installed.stdout.split('\n')) if (line.trim() !== '') cli.out(line.trimEnd());
    for (const line of installed.stderr.split('\n')) if (line.trim() !== '') cli.err(line.trimEnd());
    if (githubVersion !== undefined && installed.code !== 0) cli.err(`若需要人工上线，请先用 gh release download v${githubVersion} --repo github.com/XaineChaeson/tycho --pattern tycho.tar.gz 下载同版包，再用 tycho update --from tycho.tar.gz；账本变化前后数据的取舍见部署手册。`);
    if (installed.code !== 0) refuse('安装器未能接手');
    return installed.code === 0 ? 0 : 1;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    refuse(message);
    cli.err(`升级没有完成，仍在用 ${before ?? '原来的版本'}：${message}`);
    return 1;
  } finally {
    rmSync(staging, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    rmSync(download, { force: true });
  }
}
