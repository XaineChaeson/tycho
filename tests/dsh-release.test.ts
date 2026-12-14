// Keep preview files out of Tycho and stop an unverified executor before simulated credential delivery.
import './guard.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, cpSync, linkSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { MANIFEST, sameRelease, writeManifest } from '../cli/manifest.ts';
import { rollbackDecision } from '../cli/release.ts';
import { resolveExecutorUpdaterPlan } from '../node/executor-updater.ts';
import { previewWindowsShim } from '../scripts/dsh-lead-preview.ts';
import { auditPack, inspectFixture, checkMembers } from '../scripts/check-dsh-release.ts';
import { releaseRoot, REPO, tempDir } from './cli-helpers.ts';

function put(path: string, text = '') {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, { mode: 0o755 });
}

test('实际打包、核验、解包、加载桥，排除补丁、安装脚本、预览树和测试', async t => {
  const root = releaseRoot(t);
  for (const name of ['LICENSE', 'THIRD_PARTY_NOTICES.txt']) copyFileSync(join(REPO, name), join(root, name));
  for (const name of ['docs/spike/dsh-lead-preview/acp.patch', 'scripts/dsh-lead-preview.ts',
    'preview/bin/dsh-lead-preview', 'preview/dsh-lead-preview.json', 'node/node_modules/@deepseek-ai/dsh/lib/bin.js']) {
    put(join(root, name));
  }
  const result = await auditPack(root);
  assert.equal(result.productionEligible, false);
  assert.ok(result.files > 0);
  for (const leak of ['scripts/install.ts', 'service/dsh-lead-preview.cmd', 'adapters/dsh-acp.patch',
    'node/node_modules/lib.js', 'console/dist/dsh-lead-preview.json', 'shared/preview/bin/dsh']) {
    assert.throws(() => checkMembers([leak]), /发行范围/, leak);
  }
});

const windows = process.platform === 'win32';
const moduleRoot = windows ? 'node_modules' : 'lib/node_modules';
const pkg = moduleRoot + '/@deepseek-ai/dsh';
const entry = pkg + '/lib/bin.js';
const dependency = pkg + '/node_modules/example/index.js';
const launcher = windows ? 'dsh.cmd' : 'bin/dsh';
const version = '0.0.0-fixture.1';
const bridge = 'service/router-dsh.ts';
const digest = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');

function fixture(t: TestContext) {
  const home = tempDir(t);
  const prefix = join(home, 'approved fixture');
  const bin = join(prefix, launcher);
  const worker = join(home, 'worker');
  const preview = join(home, 'preview');
  const metadata = { name: '@deepseek-ai/dsh', version, bin: { dsh: 'lib/bin.js' },
    repository: { url: 'git+https://github.com/deepseek-ai/deepseek-harness.git' } };
  put(join(prefix, pkg, 'package.json'), JSON.stringify(metadata));
  put(join(prefix, entry), '#!/usr/bin/env node\nthrow Error("禁止执行夹具");\n');
  put(join(prefix, dependency), 'export default 1');
  put(join(prefix, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: {
    [pkg]: { version }, [pkg + '/node_modules/example']: { version: '1.0.0' },
  } }));
  mkdirSync(join(prefix, 'service'));
  copyFileSync(join(REPO, bridge), join(prefix, bridge));
  if (windows) put(bin, previewWindowsShim(entry.replaceAll('/', '\\')));
  else {
    mkdirSync(dirname(bin));
    symlinkSync('../' + entry, bin);
  }
  // Hold the reference outside both trees, before changing any installed bytes.
  writeManifest(prefix);
  const interpreter = join(home, 'fixture-runtime');
  put(interpreter, 'synthetic runtime');
  const pin = { prefix, version, interpreter, interpreterSha256: digest(interpreter), manifest: digest(join(prefix, MANIFEST)),
    bridgeSha256: digest(join(REPO, bridge)), extension: { version: 1, receipts: true } };
  cpSync(prefix, worker, { recursive: true, verbatimSymlinks: true });
  put(join(preview, launcher), 'renamed preview');
  put(join(preview, 'dsh-lead-preview.json'), '{}');
  const env = { HOME: home, USERPROFILE: home, PATH: dirname(bin) };
  const calls: string[] = [];
  function simulate() {
    const checked = inspectFixture(pin, env);
    calls.push('模拟取密', checked.entry);
    return checked;
  }
  return { home, prefix, worker, preview, env, pin, bin, metadata, simulate, calls };
}

test('同一绝对入口通过夹具核验，生产始终关闭，Worker 仍只跟原前缀', t => {
  const f = fixture(t);
  assert.equal(f.simulate().productionEligible, false);
  assert.deepEqual(f.calls, ['模拟取密', join(f.prefix, entry)]);
  const plan = resolveExecutorUpdaterPlan('dsh', join(f.worker, launcher), f.env);
  assert.ok(plan.kind === 'run' && plan.verifiedNpmPrefix === f.worker);
  assert.ok(plan.argv.includes('@deepseek-ai/dsh@latest'));
  assert.equal(resolveExecutorUpdaterPlan('dsh', join(f.preview, launcher), f.env).kind, 'unsupported');
});

type Fixture = ReturnType<typeof fixture>;
const faults: Record<string, (f: Fixture) => void> = {
  '缺外部摘要': f => { f.pin.manifest = ''; },
  '版本不明': f => withMetadata(f, { version: null }),
  '版本有误': f => withMetadata(f, { version: '0.0.0-fixture.2' }),
  '官方标识不符': f => withMetadata(f, { name: 'other' }),
  '解释器同长度替换': f => put(f.pin.interpreter, 'different runtime'),
  '解释器未登记': f => { f.pin.interpreterSha256 = ''; },
  '替换入口': f => put(join(f.prefix, entry), 'changed'),
  '依赖替换': f => put(join(f.prefix, dependency), 'changed'),
  '锁替换': f => put(join(f.prefix, 'package-lock.json'), '{}'),
  '新增未登记文件': f => put(join(f.prefix, 'node_modules/extra.js')),
  '入口不存在时不退到系统路径': f => { f.env.PATH = ''; },
  '预览混入固定清单': f => {
    put(join(f.prefix, 'dsh-lead-preview.json'), '{}');
    writeManifest(f.prefix);
    f.pin.manifest = digest(join(f.prefix, MANIFEST));
  },
  '缺依赖': f => rmSync(join(f.prefix, dependency)),
  '改依赖后重写本地清单': f => { put(join(f.prefix, dependency), 'changed'); writeManifest(f.prefix); },
  '预览改名抢 PATH': f => { f.env.PATH = dirname(join(f.preview, launcher)) + delimiter + f.env.PATH; },
  '同版本同字节 Worker 抢 PATH': f => { f.env.PATH = dirname(join(f.worker, launcher)) + delimiter + f.env.PATH; },
  '换成相同字节的硬链接': f => {
    rmSync(join(f.prefix, dependency));
    linkSync(join(f.worker, dependency), join(f.prefix, dependency));
  },
  '依赖目录指向相同内容的其他前缀': f => {
    const dir = dirname(join(f.prefix, dependency));
    rmSync(dir, { recursive: true });
    symlinkSync(dirname(join(f.worker, dependency)), dir, windows ? 'junction' : 'dir');
  },
  '旧桥即使在固定清单中也拒绝': f => {
    put(join(f.prefix, bridge), 'export const old = true;');
    writeManifest(f.prefix);
    f.pin.manifest = digest(join(f.prefix, MANIFEST));
  },
  '批准材料仍为旧协议': f => { f.pin.extension.version = 0; },
  '批准材料缺收讫能力': f => { f.pin.extension.receipts = false; },
  '启动器指向预览': f => {
    rmSync(f.bin);
    if (windows) put(f.bin, previewWindowsShim('..\\preview\\dsh.cmd'));
    else symlinkSync(join(f.preview, launcher), f.bin);
  },
};
function withMetadata(f: Fixture, changes: Record<string, unknown>) {
  put(join(f.prefix, pkg, 'package.json'), JSON.stringify({ ...f.metadata, ...changes }));
  writeManifest(f.prefix);
  f.pin.manifest = digest(join(f.prefix, MANIFEST));
}
if (!windows) faults['入口失去执行权限'] = f => chmodSync(join(f.prefix, entry), 0o644);
for (const [name, change] of Object.entries(faults)) {
  test(name + '，复验失败，模拟取密和启动均未发生', t => {
    const f = fixture(t);
    inspectFixture(f.pin, f.env);
    change(f);
    assert.throws(f.simulate, /拒绝/);
    assert.deepEqual(f.calls, []);
    assert.equal(readFileSync(join(f.worker, dependency), 'utf8'), 'export default 1');
  });
}

test('回退时账本不明或驱动尚在就不切换，同清单仍复核字节', t => {
  const f = fixture(t);
  const before = { known: true, version: 72, routers: [] } as const;
  const facts = { previous: '1.6.0', candidate: { running: false, pid: null }, driver: null, ledger: { before, now: before } };
  assert.equal(rollbackDecision({ ...facts, driver: { marker: 'fixture', pids: [42] } }, f.home).go, false);
  assert.equal(rollbackDecision({ ...facts, ledger: { before, now: { known: false, error: 'unknown' } } }, f.home).go, false);
  assert.equal(rollbackDecision(facts, f.home).go, true);
  put(join(f.prefix, dependency), 'changed');
  assert.equal(sameRelease(f.worker, f.prefix), true);
  assert.throws(f.simulate, /拒绝/);
  assert.deepEqual(f.calls, []);
});
