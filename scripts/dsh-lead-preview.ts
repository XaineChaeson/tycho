// Installs the pinned probe beside ordinary executors. The runtime loads only its separate command.
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { DSH_LEAD_COMMAND } from '../adapters/dsh-lead.ts';
import { launchOf } from '../node/launch.ts';

const repo = resolve(import.meta.dirname, '..');
const version = '0.2.2-rc.5';
const scope = 'node_modules/@deepseek-ai';
const packages = ['dsh', 'dsh-acp', 'dsh-mcp-client', 'dsh-scope'];
// Match the 68 exact dsh dependencies so npm need not unpack a copy under each one.
const dependencies = { '@deepseek-ai/dsh': version, '@deepseek-ai/dsh-scope': version, zod: '4.6.6' };
const patched = ['dsh-acp', 'dsh-mcp-client'];
const entry = `${scope}/dsh/lib/bin.js`;
const command = DSH_LEAD_COMMAND;
const driver = `bin/${command}`;
const manifest = 'dsh-lead-preview.json';

function run(bin: string, args: string[], cwd: string, env = process.env, quiet = false): string {
  const done = spawnSync(bin, args, { cwd, env, encoding: 'utf8', stdio: ['ignore', quiet ? 'pipe' : 'inherit', 'inherit'] });
  if (done.error) throw done.error;
  if (done.status !== 0) throw new Error(`${bin} 退出，状态 ${done.status ?? done.signal}`);
  return done.stdout?.trim() ?? '';
}

function npmEntry(): string {
  const nodeDir = dirname(process.execPath);
  const found = [join(nodeDir, 'node_modules/npm/bin/npm-cli.js'),
    resolve(nodeDir, '../lib/node_modules/npm/bin/npm-cli.js'), process.env.npm_execpath]
    .find(path => path !== undefined && existsSync(path));
  if (!found) throw new Error('未找到这份 Node.js 的 npm 程序');
  return found;
}

export function previewWindowsShim(script: string): string {
  return [
    '@SETLOCAL', '@SET "dp0=%~dp0"', '@IF EXIST "%dp0%\\node.exe" (',
    '  SET "_prog=%dp0%\\node.exe"', ') ELSE (', '  SET "_prog=node"', ')',
    'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%" "%dp0%\\' + script + '" %*',
    '',
  ].join('\r\n');
}

const digest = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');
const patchPath = (name: string) => join(repo, 'docs/spike/dsh-lead-preview', `${name}-${version}.patch`);
const patchDigests = () => Object.fromEntries(patched.map(name => [name, digest(patchPath(name))]));
const packageFiles = packages.map(name => `${scope}/${name}/package.json`);

function isolatedEnv(home: string) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(path|pathext|systemroot|windir|comspec|temp|tmp|tmpdir|lang|lc_all)$/i.test(key)));
  return { ...env, HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, DSH_HOME: join(home, 'dsh-home') };
}

function verifyVersions(prefix: string): void {
  for (const file of packageFiles) {
    const read = JSON.parse(readFileSync(join(prefix, file), 'utf8'));
    if (read.version !== version) throw new Error(`${file} 版本不符，预期 ${version}`);
  }
  const lock = JSON.parse(readFileSync(join(prefix, 'package-lock.json'), 'utf8'));
  if (Object.entries(dependencies).some(([name, pinned]) => lock.packages?.['']?.dependencies?.[name] !== pinned)
    || Object.keys(lock.packages ?? {}).some(name => name !== '' && !name.startsWith('node_modules/'))) {
    throw new Error('npm 锁文件必须使用固定版本和预览目录内的路径');
  }
  if (run(process.execPath, [join(prefix, entry), '--version'], prefix, isolatedEnv(prefix), true) !== version) {
    throw new Error('dsh 执行文件报告的版本不符');
  }
}

function fingerprint(prefix: string) {
  const launcher = process.platform === 'win32' ? [driver + '.mjs', driver + '.cmd'] : [driver];
  const files = ['package.json', 'package-lock.json', ...packageFiles, entry, ...patched.map(name => `${scope}/${name}/lib/index.js`), ...launcher];
  return { version, patches: patchDigests(), files: Object.fromEntries(files.map(file => [file, digest(join(prefix, file))])) };
}

function verify(prefix: string): void {
  const pinned = JSON.parse(readFileSync(join(prefix, manifest), 'utf8'));
  if (JSON.stringify(pinned) !== JSON.stringify(fingerprint(prefix))) throw new Error('负责人预览包与安装清单不符');
  verifyVersions(prefix);
  const path = join(prefix, 'bin') + delimiter + (process.env.PATH ?? '');
  const isolated = { ...isolatedEnv(prefix), PATH: path };
  const suffix = process.platform === 'win32' ? '.cmd' : '';
  const launch = launchOf([join(prefix, driver + suffix)], isolated);
  if (launch.verbatim || run(launch.command, [...launch.args, '--version'], prefix, isolated, true) !== version) {
    throw new Error('预览启动入口报告的版本不符');
  }
}

export function npmProgress() {
  const counts = { manifests: 0, tarballs: 0, unpacked: 0, scripts: 0, slowestFetchMs: 0, error: '' };
  return {
    observe(line: string) {
      if (/^npm http fetch GET /.test(line)) {
        const duration = / (\d{1,8})ms\b/.exec(line);
        if (duration) counts.slowestFetchMs = Math.max(counts.slowestFetchMs, Number(duration[1]));
        if (line.includes('.tgz ')) counts.tarballs++;
        else counts.manifests++;
      }
      if (/^npm timing reifyNode:/.test(line)) counts.unpacked++;
      if (/^npm info run \S+ (preinstall|install|postinstall) node_modules/.test(line)) counts.scripts++;
      const error = /^npm error code (E[A-Z0-9_]{1,30})$/.exec(line);
      if (error) counts.error = error[1];
    },
    snapshot: () => ({ ...counts }),
  };
}

async function npmInstall(scratch: string, home: string) {
  const start = Date.now();
  const progress = npmProgress();
  const report = (stage: string) => console.log(JSON.stringify({ stage, ms: Date.now() - start, ...progress.snapshot() }));
  report('npm-start');
  const child = spawn(process.execPath, [npmEntry(), 'install', '--no-audit', '--no-fund', '--ignore-scripts',
    '--timing', '--loglevel=info', '--no-color', '--no-progress', '--no-update-notifier',
    '--fetch-timeout', '60000', '--fetch-retries', '1',
    '--registry', 'https://registry.npmjs.org', '--userconfig', join(home, 'user.npmrc'),
    '--globalconfig', join(home, 'global.npmrc'), '--cache', join(home, 'cache')],
  { cwd: scratch, env: isolatedEnv(home), stdio: ['ignore', 'ignore', 'pipe'] });
  // Lifecycle output and npm diagnostics can contain arbitrary paths or environment data.
  createInterface({ input: child.stderr }).on('line', line => {
    progress.observe(line);
    const phase = /^npm timing (idealTree|reify:unpack|build:run:(?:preinstall|install|postinstall)|build|reify) Completed in (\d+)ms/.exec(line);
    if (phase) report(phase[1] + '=' + phase[2] + 'ms');
  });
  const pulse = setInterval(() => report('npm-progress'), 20_000);
  try {
    await new Promise<void>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code, signal) => code === 0 ? resolve() : reject(new Error('npm 退出，状态 ' + (code ?? signal))));
    });
  } finally {
    clearInterval(pulse);
    report('npm-exit');
  }
}

function timed(stage: string, work: () => void) {
  const start = Date.now();
  console.log(stage + ' start');
  try {
    work();
    console.log(stage + ' ok ' + (Date.now() - start) + 'ms');
  } catch (error) {
    console.log(stage + ' failed ' + (Date.now() - start) + 'ms');
    throw error;
  }
}

async function install(prefix: string): Promise<void> {
  if (existsSync(prefix)) throw new Error('请提供一个新的预览目录');
  const scratch = mkdtempSync(join(dirname(prefix), '.dsh-lead-stage-'));
  const npmHome = join(scratch, '.npm-home');
  try {
    mkdirSync(npmHome);
    writeFileSync(join(scratch, 'package.json'), JSON.stringify({ private: true, dependencies }) + '\n');
    await npmInstall(scratch, npmHome);
    timed('npm-cleanup', () => rmSync(npmHome, { recursive: true, force: true }));
    timed('cli-version', () => verifyVersions(scratch));
    timed('patch', () => {
      for (const name of patched) {
        const dir = join(scratch, scope, name);
        run('git', ['apply', '--check', patchPath(name)], dir);
        run('git', ['apply', patchPath(name)], dir);
      }
    });
    mkdirSync(join(scratch, 'bin'));
    const program = `#!/usr/bin/env node\nconst { runCli } = await import(new URL('../${entry}', import.meta.url));\nawait runCli();\n`;
    if (process.platform === 'win32') {
      writeFileSync(join(scratch, driver + '.mjs'), program);
      writeFileSync(join(scratch, driver + '.cmd'), previewWindowsShim(command + '.mjs'));
    } else {
      writeFileSync(join(scratch, driver), program, { mode: 0o755 });
    }
    writeFileSync(join(scratch, manifest), JSON.stringify(fingerprint(scratch), null, 2) + '\n');
    timed('launcher', () => verify(scratch));
    renameSync(scratch, prefix);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const [action, directory] = process.argv.slice(2);
  if (action === '--test') {
    const scratch = mkdtempSync(join(tmpdir(), 'tycho-dsh-lead-install-'));
    try {
      const prefix = directory ? resolve(directory) : join(scratch, 'preview');
      if (directory) verify(prefix);
      else await install(prefix);
      timed('acp-tests', () => run(process.execPath, ['scripts/test.ts', 'tests/dsh-router-protocol.test.ts', 'tests/dsh-native-lead.test.ts', 'tests/dsh-lead-echo.test.ts'], repo, {
        ...isolatedEnv(scratch), TYCHO_DISABLE_UPDATE_CHECK: '1', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
        TYCHO_TEST_DSH_LEAD_ENTRY: join(prefix, entry),
      }));
    } finally {
      timed('test-cleanup', () => rmSync(scratch, { recursive: true, force: true }));
    }
  } else if ((action === '--install' || action === '--verify') && directory) {
    const prefix = resolve(directory);
    if (action === '--install') await install(prefix);
    else verify(prefix);
    console.log(`${command} ${version} · ${join(prefix, 'bin')}`);
  } else {
    throw new Error('用法：node scripts/dsh-lead-preview.ts --install <新目录> | --verify <预览目录> | --test [预览目录]');
  }
}
