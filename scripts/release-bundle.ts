// Both sources must describe exactly the bytes the frozen workflow would publish.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Authorization } from './promote-release.ts';
import { hashFile } from './release-state.ts';
import { compareVersions } from '../shared/version.ts';

export const sha = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
export const git = (...args: string[]) => execFileSync('git', ['--no-replace-objects', ...args], {
  cwd: resolve(import.meta.dirname, '..'), encoding: 'utf8', maxBuffer: 8 * 1024 * 1024,
});

export function product(auth: Authorization) {
  const show = (path: string) => git('show', auth.commit + ':' + path);
  const tree = git('rev-parse', auth.commit + ':desktop').trim();
  const version: string = JSON.parse(show('desktop/src-tauri/tauri.conf.json')).version;
  assert.match(tree, /^[0-9a-f]{40}$/);
  assert.match(version, /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/);
  const pkg = JSON.parse(show('package.json'));
  assert.equal(pkg.version, auth.version.split('.').slice(0, 2).join('.'));
  const prefix = 'Tycho-' + version + '-';
  const matrix = [
    { label: 'windows-x64', runner: 'windows-latest', step: 'Build Windows portable & NSIS installer',
      arch: ['x86_64'], args: '--bundles nsis', names: ['windows-x64-portable.exe', 'windows-x64-setup.exe'] },
    { label: 'macos-universal', runner: 'macos-latest', step: 'Build macOS universal DMG',
      arch: ['arm64', 'x86_64'], args: '--target universal-apple-darwin --bundles dmg', names: ['macos-universal.dmg'] },
    { label: 'linux-x64', runner: 'ubuntu-22.04', step: 'Build Linux AppImage & deb',
      arch: ['x86_64'], args: '--bundles appimage,deb', names: ['linux-x86_64.AppImage', 'linux-amd64.deb'] },
  ].map(row => ({ ...row, names: row.names.map(name => prefix + name) }));
  const desktop = matrix.flatMap(row => row.names).sort();
  const server = ['install.ps1', 'install.sh', 'tycho.tar.gz'];
  const names = [...desktop, ...server, 'desktop-manifest.json'].sort();
  return { version, tree, desktop, matrix, names, server, tag: 'v' + auth.version,
    pkg: { ...pkg, version: auth.version }, scripts: { 'install.ps1': sha(show('install/install.ps1')), 'install.sh': sha(show('install/install.sh')) } };
}
export type Product = ReturnType<typeof product>;

export function directory(path: string, expected: string[]) {
  assert(lstatSync(path).isDirectory() && realpathSync(path) === resolve(path), 'unsafe directory ' + path);
  assert.deepEqual(readdirSync(path).sort(), [...expected].sort(), 'unexpected inventory in ' + path);
}
export function regular(path: string) {
  const stat = lstatSync(path);
  assert(stat.isFile() && stat.nlink === 1 && stat.size > 0 && realpathSync(path) === resolve(path), 'expected a nonempty regular file ' + path);
  return path;
}
export function assetHashes(dir: string) {
  return Object.fromEntries(readdirSync(dir).sort().map(name => {
    assert(/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name), 'unexpected asset name');
    return [name, hashFile(regular(join(dir, name)))];
  }));
}

function releaseBody(ref: string, ver: string, carry: string | null) {
  const shellNote = carry
    ? `v${ver}, unchanged — verified & carried forward from \`${carry}\``
    : `v${ver}, freshly built`;
  return [
    `## Tycho ${ref}`,
    "",
    `Unified release bundling **Tycho Host & Node Server (\`${ref}\`)** and **Tycho Desktop Thin-Shell (${shellNote})**.`,
    "",
    "### Host & Node — One-Line Install / Upgrade",
    "- **macOS / Linux**: `curl -fsSL https://github.com/XaineChaeson/tycho/releases/latest/download/install.sh | bash`",
    "- **Windows PowerShell**: `irm https://github.com/XaineChaeson/tycho/releases/latest/download/install.ps1 | iex`",
    "- **Existing Hosts**: Click the version pill in the top-left of your Tycho Console to open **Version & Updates** and run safe one-click upgrade.",
    "",
    `### Desktop Thin-Shell Client (\`v${ver}\`)`,
    "> Console UI is always served live from your Tycho Host; you only need to upgrade the desktop wrapper when native features change.",
    `- **Windows (Portable, zero install)**: \`Tycho-${ver}-windows-x64-portable.exe\``,
    `- **Windows (NSIS Installer)**: \`Tycho-${ver}-windows-x64-setup.exe\``,
    `- **macOS (Apple Silicon & Intel Universal)**: \`Tycho-${ver}-macos-universal.dmg\``,
    `- **Linux**: \`Tycho-${ver}-linux-x86_64.AppImage\` · \`Tycho-${ver}-linux-amd64.deb\``,
    "",
    "### Checksums & Docs",
    "- Verify all downloads against `SHA256SUMS` / `SHA256SUMS.txt`.",
    "- **Website & Docs**: https://xainechaeson.github.io/tycho/",
    "",
  ].join("\n");
}

function manifest(p: Product, built = p.tag, carry: string | null = null) {
  return JSON.stringify({ shell_version: p.version, desktop_tree_sha: p.tree, built_at_tag: built,
    carried_from_tag: carry, assets: p.desktop }, null, 2) + '\n';
}
const sums = ['SHA256SUMS', 'SHA256SUMS.txt'];
export function assemble(dir: string, p: Product) {
  const assets = join(dir, 'dist-release');
  const write = (name: string, bytes: string) => writeFileSync(join(assets, name), bytes, { flag: 'wx' });
  write('desktop-manifest.json', manifest(p));
  const hashes = assetHashes(assets);
  const list = p.names.map(name => hashes[name] + '  ' + name + '\n').join('');
  for (const name of sums) write(name, list);
  writeFileSync(join(dir, 'RELEASE_BODY.md'), releaseBody(p.tag, p.version, null), { flag: 'wx' });
}

export function verifyBundle(dir: string, p: Product, mixed: boolean) {
  directory(dir, ['RELEASE_BODY.md', 'dist-release']);
  const assets = join(dir, 'dist-release');
  directory(assets, [...p.names, ...sums]);
  const hashes = assetHashes(assets);
  const body = readFileSync(regular(join(dir, 'RELEASE_BODY.md')), 'utf8');
  const { carried_from_tag: carry, built_at_tag: built } = JSON.parse(readFileSync(join(assets, 'desktop-manifest.json'), 'utf8'));
  if (carry === null) assert.equal(built, p.tag);
  else {
    assert(!mixed, 'supplement cannot carry forward installers');
    for (const tag of [built, carry]) assert(typeof tag === 'string' && /^v\d+\.\d+\.\d+$/.test(tag));
    assert(compareVersions(built.slice(1), carry.slice(1)) <= 0 && compareVersions(carry.slice(1), p.tag.slice(1)) < 0);
  }
  assert.equal(hashes['desktop-manifest.json'], sha(manifest(p, built, carry)), 'desktop manifest mismatch');
  assert.equal(body, releaseBody(p.tag, p.version, carry), 'release notes mismatch');
  for (const [name, expected] of Object.entries(p.scripts)) assert.equal(hashes[name], expected, name + ' differs from product');
  assert.equal(hashes.SHA256SUMS, hashes['SHA256SUMS.txt']);
  const list = readFileSync(join(assets, 'SHA256SUMS'), 'utf8').split('\n');
  assert.equal(list.pop(), '');
  assert.deepEqual(list.sort(), p.names.map(name => hashes[name] + '  ' + name).sort(), 'invalid checksum inventory');
  const entry = (name: string) => execFileSync('tar', ['-xOf', join(assets, 'tycho.tar.gz'), name], { encoding: 'utf8' });
  const pkg = entry('package.json');
  assert.deepEqual(JSON.parse(pkg), p.pkg, 'wrong server package');
  assert.equal(JSON.parse(entry('release.json')).files['package.json'], sha(pkg), 'server manifest mismatch');
  return { hashes, bodySha256: sha(body) };
}
