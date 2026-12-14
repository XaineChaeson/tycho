// Offline evidence only. Never execute the inspected CLI or use its own manifest as a trust root.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { dshLeadHandshake } from '../adapters/dsh-lead.ts';
import { archiveProblem } from '../cli/archive.ts';
import { MANIFEST, readManifest } from '../cli/manifest.ts';
import { realSystem, tool } from '../cli/system.ts';
import { resolveExecutorUpdaterPlan } from '../node/executor-updater.ts';
import { locate } from '../node/locate.ts';
import { pack, releaseFiles, releaseVersionOf } from './pack.ts';

const repo = join(import.meta.dirname, '..');
const hash = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
const digest = (file: string) => hash(readFileSync(file));
const patches = {
  'dsh-acp-0.2.2-rc.5.patch': '26834e6f15337f5acc192fa80c36c801160cf20ab3e81d9a86def215cd8f97da',
  'dsh-mcp-client-0.2.2-rc.5.patch': '4a7a56844831c52804966a8105a7725ab675efef5e6bdfb4e43ef4f3c782a493',
};

export function checkMembers(names: string[]) {
  for (const name of names) {
    const allowed = /^(?:package\.json$|LICENSE$|THIRD_PARTY_NOTICES\.txt$|release\.json$|(?:adapters|channels|cli|console\/dist|node|runner|service|shared)\/)/;
    const excluded = /(?:^|\/)(?:\.|node_modules\/|(?:scripts|tests|docs|preview)\/|dsh-lead-preview(?:[./]|$))|\.patch$/i;
    assert.ok(allowed.test(name) && !excluded.test(name), '超出发行范围：' + name);
  }
}

// Compare the actual tree, including unlisted files. Only the POSIX npm bin may be a link.
function verifyTree(root: string, npmEntry?: string) {
  const found: Record<string, string> = Object.create(null);
  function walk(relative: string) {
    const path = join(root, relative);
    const stat = lstatSync(path);
    if (stat.isDirectory()) {
      for (const child of readdirSync(path)) walk(relative ? relative + '/' + child : child);
      return;
    }
    if (npmEntry && relative === 'bin/dsh') {
      assert.ok(stat.isSymbolicLink());
      assert.equal(readlinkSync(path), '../' + npmEntry);
      return;
    }
    assert.ok(stat.isFile() && stat.nlink === 1, '文件归属不明');
    if (relative !== MANIFEST) found[relative] = digest(path);
  }
  walk('');
  if (npmEntry) {
    assert.ok(found[npmEntry]);
    found['bin/dsh'] = found[npmEntry]!;
  }
  const files = readManifest(root);
  assert.ok(files);
  assert.deepEqual({ ...found }, files, '文件清单与实物不符');
  return files;
}

// Synthetic npm layout used only by tests. The pin is held by the test, outside the install.
export function inspectFixture(pin: {
  interpreter: string; interpreterSha256: string;
  prefix: string; manifest: string; version: string; bridgeSha256: string; extension: unknown;
}, env: NodeJS.ProcessEnv) {
  try {
    const { prefix, version, interpreter } = pin;
    assert.equal(realpathSync.native(interpreter), interpreter);
    assert.ok(lstatSync(interpreter).isFile());
    assert.equal(digest(interpreter), pin.interpreterSha256);
    assert.equal(realpathSync.native(prefix), prefix);
    const windows = process.platform === 'win32';
    const bin = windows ? 'dsh.cmd' : 'bin/dsh';
    const pkg = (windows ? '' : 'lib/') + 'node_modules/@deepseek-ai/dsh';
    const script = pkg + '/lib/bin.js';
    const entry = join(prefix, script);
    const files = verifyTree(prefix, windows ? undefined : script);
    assert.equal(digest(join(prefix, MANIFEST)), pin.manifest);
    const dependency = pkg + '/node_modules/example';
    const expected = [bin, script, pkg + '/package.json', 'package-lock.json', 'service/router-dsh.ts',
      dependency + '/index.js'];
    assert.deepEqual(Object.keys(files).sort(), expected.sort());
    assert.equal(files['service/router-dsh.ts'], pin.bridgeSha256);
    assert.ok(dshLeadHandshake({ _meta: { tychoLead: pin.extension } }));
    const selected = locate('dsh', { env, places: [], registry: () => undefined }).path;
    assert.equal(selected, join(prefix, bin));
    const plan = resolveExecutorUpdaterPlan('dsh', selected, env);
    assert.ok(plan.kind === 'run' && plan.method === 'npm-global' && plan.verifiedNpmPrefix === prefix);
    assert.equal(realpathSync.native(entry), entry);
    const read = (name: string) => JSON.parse(readFileSync(join(prefix, name), 'utf8'));
    const info = read(pkg + '/package.json');
    assert.equal(info.bin.dsh, 'lib/bin.js');
    assert.equal(info.version, version);
    assert.deepEqual(read('package-lock.json'), {
      lockfileVersion: 3, packages: { [pkg]: { version }, [dependency]: { version: '1.0.0' } },
    });
    return { entry, productionEligible: false as const };
  } catch {
    throw new Error('拒绝启动夹具：无法核实安装、入口、版本、依赖或桥');
  }
}

async function checkBridge(root: string) {
  const url = (file: string) => pathToFileURL(join(root, file)).href;
  const { registry } = await import(url('adapters/registry.ts')) as typeof import('../adapters/registry.ts');
  const adapter = registry.get('dsh');
  assert.equal(adapter?.lead?.bridge, 'router-dsh.ts');
  assert.equal(adapter?.canRoute, false);
  assert.deepEqual((['worker', 'review', 'lead', 'sideAsk'] as const).map(role => registry.supports('dsh', role)),
    [true, true, false, false]);
  const bridge = await import(url('service/router-dsh.ts'));
  assert.equal(typeof bridge.dshSideAsk, 'function');
  const gates = await import(url('adapters/dsh-lead.ts')) as typeof import('../adapters/dsh-lead.ts');
  const init = { _meta: { tychoLead: { version: 1, receipts: true } } };
  const session = { _meta: { tychoLead: { tools: ['mcp__tycho__get_project'] } } };
  assert.ok(gates.dshLeadReady(init, session, ['get_project']));
  assert.ok(gates.dshSideAskReady(init, { _meta: { tychoLead: { tools: [] } } }));
  assert.ok(!gates.dshSideAskReady(init, session));
  assert.ok(!gates.dshLeadReady({}, session, ['get_project']));
  const { NODE_PROTOCOL } = await import(url('shared/node-protocol.ts'));
  const { SCHEMA_VERSION } = await import(url('service/db.ts'));
  assert.equal(NODE_PROTOCOL, 7);
  assert.equal(SCHEMA_VERSION, 72);
}

// Only pack a trusted checkout. No path to a downloaded archive or an installed executor.
export async function auditPack(root: string) {
  for (const [file, expected] of Object.entries(patches)) {
    assert.equal(digest(join(repo, 'docs/spike/dsh-lead-preview', file)), expected, file);
  }
  const scratch = mkdtempSync(join(tmpdir(), 'tycho-check-pack-'));
  try {
    const version = releaseVersionOf(root, 0);
    const options = { strictLicenses: true };
    const names = releaseFiles(root, options);
    checkMembers(names);
    const source = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
    assert.equal(source.tycho.ledger, 72);
    const expected = Object.fromEntries(names.map(name => [name, name === 'package.json'
      ? hash(JSON.stringify({ ...source, version }, null, 2) + '\n') : digest(join(root, name))]));
    const archive = basename(pack(root, scratch, version, options));
    const system = realSystem();
    assert.equal(archiveProblem(system, archive, scratch), null);
    const tar = (...args: string[]) => {
      const result = system.exec(tool(system, 'tar'), args, { cwd: scratch });
      assert.equal(result.code, 0, result.stderr);
      return result.stdout;
    };
    const listed = tar('-tzf', archive).split(/\r?\n/).filter(Boolean);
    checkMembers(listed);
    assert.deepEqual(listed.sort(), [...names, MANIFEST].sort());
    const unpacked = join(scratch, 'unpacked');
    mkdirSync(unpacked);
    tar('-xzf', archive, '-C', 'unpacked');
    const files = verifyTree(unpacked);
    assert.deepEqual(files, expected, '包与打包前的源码不符');
    for (const name of ['service/router-dsh.ts', 'adapters/dsh-lead.ts', 'adapters/dsh.ts', 'node/executor-updater.ts']) {
      assert.ok(files[name], name);
    }
    await checkBridge(unpacked);
    return { files: names.length, manifestSha256: digest(join(unpacked, MANIFEST)),
      bridgeSha256: files['service/router-dsh.ts'], productionEligible: false as const };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  assert.equal(process.argv.length, 2, '只检查当前检出，不能传入外部程序');
  console.log(JSON.stringify(await auditPack(repo), null, 2));
}
