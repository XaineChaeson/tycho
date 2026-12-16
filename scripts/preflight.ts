// 防止漏看工作区、把定向检查当成全量通过，或中断后继续排入新命令。
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, globSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { availableParallelism, freemem, tmpdir } from 'node:os';
import { basename, join } from 'node:path';

const windows = process.platform === 'win32';
const contracts = ['ci-shards', 'test-gate', 'guard-env', 'docs-sync', 'backend-architecture', 'shared-contracts'];
export function changes(base: string, cwd = process.cwd()) {
  const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trimEnd();
  try {
    if (!/^[\w][\w./-]*$/.test(base)) return;
    const commit = git('merge-base', 'HEAD', base);
    // Include both sides of moves and edits that cancel each other between index and disk.
    const paths = [
      ...[[commit, 'HEAD'], ['--cached', 'HEAD'], ['HEAD']].map(args =>
        git('diff', '--no-renames', '--name-only', '-z', ...args, '--')),
      git('ls-files', '--others', '--exclude-standard', '-z'),
    ];
    return { commit, files: [...new Set(paths.flatMap(list => list.split('\0')).filter(Boolean))] };
  } catch { return; }
}

export function selectTests(changed?: string[]) {
  const selected = new Set<string>();
  const ui = new Set<string>();
  let broad = !changed?.length;
  for (const path of changed ?? []) {
    if (!existsSync(path)) { broad = true; continue; }
    if (/^(?:docs\/|README|CONTRIBUTING|AGENTS)/.test(path)) {
      selected.add('tests/docs-sync.test.ts');
    } else if (path === '.github/workflows/ci.yml' || path === 'scripts/preflight.ts') {
      selected.add('tests/ci-shards.test.ts');
    } else if (/^console\/src\/.+\.tsx?$/.test(path)) {
      const name = basename(path).replace(/(?:\.test)?\.tsx?$/, '');
      const matches = globSync('console/src/**/*.test.{ts,tsx}').filter(f => basename(f).replace(/\.test\.tsx?$/, '') === name);
      if (!matches.length) broad = true;
      for (const file of matches) ui.add(file.replaceAll('\\', '/').slice('console/'.length));
    } else if (/^(?:tests\/[\w.-]+\.test|(?:adapters|cli|service|runner|node|channels|scripts)\/[\w.-]+)\.ts$/.test(path)) {
      const file = 'tests/' + basename(path).replace(/(?:\.test)?\.ts$/, '.test.ts');
      if (file === 'tests/browser-launch.test.ts' || !existsSync(file)) broad = true;
      else selected.add(file);
    } else broad = true;
  }
  if (broad) for (const name of contracts) selected.add('tests/' + name + '.test.ts');
  return { broad, files: [...selected].sort(), ui: [...ui].sort() };
}

export function poolSize(cpus: number, free: number) {
  return cpus >= 4 && free >= 4 * 2 ** 30 ? 2 : 1;
}

type Check = { label: string; args: string[]; cwd?: string };

async function runOne(check: Check, signal: AbortSignal, base?: string) {
  const root = mkdtempSync(join(tmpdir(), 'ty-check-'));
  const home = join(root, 'home');
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home, TYCHO_DATA: join(root, 'data'),
    TYCHO_PREFIX: join(root, 'prefix'), TYCHO_DISABLE_UPDATE_CHECK: '1', DOCS_PR_BASE: base ?? '',
    GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: 'file', npm_config_offline: 'true' };
  if (windows) {
    env.APPDATA = join(home, 'AppData', 'Roaming');
    env.LOCALAPPDATA = join(home, 'AppData', 'Local');
  }
  delete env.TYCHO_TEST_COMMAND;
  const start = performance.now();
  try {
    for (const dir of [home, env.TYCHO_DATA!, env.TYCHO_PREFIX!, ...(windows ? [env.APPDATA!, env.LOCALAPPDATA!] : [])]) {
      mkdirSync(dir, { recursive: true });
    }
    const child = spawn(process.execPath, check.args, { cwd: check.cwd, env, stdio: 'inherit', detached: !windows });
    const cancel = () => {
      if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
      if (windows) {
        const result = spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true });
        if (result.status !== 0) child.kill();
      } else {
        try { process.kill(-child.pid, 'SIGTERM'); }
        catch (err) { if ((err as NodeJS.ErrnoException).code !== 'ESRCH') throw err; }
      }
    };
    signal.addEventListener('abort', cancel, { once: true });
    const code = await new Promise<number>(resolve => {
      child.once('error', err => { console.error(err); resolve(1); });
      child.once('close', (status, killed) => resolve(status ?? (killed === 'SIGINT' ? 130 : killed === 'SIGTERM' ? 143 : 1)));
    });
    signal.removeEventListener('abort', cancel);
    console.log('预验', check.label, '退出码', code, Math.round(performance.now() - start), 'ms');
    return code;
  } finally { rmSync(root, { recursive: true, force: true }); }
}

export async function runChecks(checks: Check[], limit: number, signal: AbortSignal, base?: string) {
  let next = 0;
  let failure = 0;
  async function worker() {
    while (!signal.aborted && next < checks.length) {
      const code = await runOne(checks[next++], signal, base).catch(err => { console.error(err); return 1; });
      failure ||= code;
    }
  }
  await Promise.all(Array.from({ length: limit }, worker));
  return signal.aborted ? Number(signal.reason) || 1 : failure;
}

if (import.meta.main) {
  const stop = new AbortController();
  process.on('SIGINT', () => stop.abort(130));
  process.on('SIGTERM', () => stop.abort(143));
  const base = process.env.DOCS_PR_BASE || 'origin/main';
  const diff = changes(base);
  const { files, ui, broad } = selectTests(diff?.files);
  const limit = poolSize(availableParallelism(), freemem());
  console.log('基准', diff?.commit ?? '不可用，文档差异留给 CI', broad ? '扩大到契约检查' : '定向检查', '并发', limit);
  console.log('测试文件', ...files, ...ui);
  console.log('仍需云端全量验收：服务端、控制台类型与单测、构建、浏览器、文档站、Windows、Rust。');
  const checks: Check[] = [
    { label: '类型', args: ['node_modules/typescript/bin/tsc', '-p', '.'] },
    { label: '架构', args: ['scripts/check-architecture.ts'] },
    { label: '文档参考', args: ['scripts/gen-docs-reference.ts', '--check'] },
    { label: '文档同步', args: ['scripts/check-docs-sync.ts'] },
    { label: '翻译', args: ['scripts/check-i18n.ts'] },
    { label: '公开内容', args: ['scripts/check-oss-hygiene.ts'] },
    { label: '许可', args: ['scripts/gen-third-party-notices.ts', '--check'] },
  ];
  if (files.length) checks.unshift({ label: '服务端', args: ['scripts/test.ts', '--test-concurrency=1', ...files] });
  if (ui.length) checks.push({ label: '控制台', cwd: 'console',
    args: ['--import', '../tests/guard.ts', 'node_modules/vitest/vitest.mjs', 'run', '--maxWorkers=1', ...ui] });
  process.exitCode = await runChecks(checks, limit, stop.signal, diff?.commit);
}
