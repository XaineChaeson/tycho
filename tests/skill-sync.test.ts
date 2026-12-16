// What this file guards: how one machine's executor skill directories come to hold the host's
// skills, and whether it reports them at all (docs/design/nodes.md §6, knowledge-and-skills.md §4.1).
// A tar+gzip bundle codec that lets a path escape, a symlink through, or a bomb through; a manifest
// that hands a machine a skill its binding excludes, or one whose only bound machine is gone; a
// mirror that overwrites the user's own directory or an external link, refetches an unchanged
// skill, prunes a live one, or swaps in a bundle whose digest does not match; a local-skill scan
// that leaks a body or a path; a project skill escaping into a shared HOME; a manifest cache that misses an edit; and a client whose
// `--home-projection`/`skills.enabled` decision is wrong, so it reports or writes where it must not.
import './guard.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test, type TestContext } from 'node:test';
import { gzipSync } from 'node:zlib';
import type { SkillRegistryMap } from '../shared/skill-catalog.ts';
import { NODE_PROTOCOL, type NodeSkillsManifest, type NodePollRequest } from '../shared/node-protocol.ts';import {
  buildMachineSkillsManifest,
  collectSkillBundleFiles,
  computeManifestDigest,
  computeSkillBundleDigest,
  createSkillsManifestCache,
  decodeTarGz,
  encodeTarGz,
  packAuthorizedSkillBundle,
} from '../service/skill-bundles.ts';
import { applicableDirectorySkills, fitSkillsForRound, scanSkillDirectory } from '../service/skill-catalog.ts';
import { defaultExecutorSkillDirs, scanLocalNonMirrorSkills, syncNodeSkills } from '../node/skill-sync.ts';
import { createClient, factsOf, identityOf } from '../node/client.ts';
import { nodeCommand } from '../node/cli.ts';

function makeTempDir(t: TestContext, prefix = 'tycho-skill-sync-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

const dirLinkType = (): 'junction' | 'dir' => (process.platform === 'win32' ? 'junction' : 'dir');

function buildRawTarGzEntry(opts: {
  name: string;
  prefix?: string;
  typeFlag?: string;
  data?: Buffer;
  mode?: number;
  paxPath?: string;
}): Buffer {
  const buildHeader = (h: { name: string; prefix?: string; typeFlag: string; size: number; mode: number }): Buffer => {
    const buf = Buffer.alloc(512);
    Buffer.from(h.name, 'utf8').copy(buf, 0, 0, 100);
    Buffer.from(`${(h.mode & 0o777).toString(8).padStart(7, '0')}\0`, 'ascii').copy(buf, 100);
    Buffer.from('0000000\0', 'ascii').copy(buf, 108);
    Buffer.from('0000000\0', 'ascii').copy(buf, 116);
    Buffer.from(`${h.size.toString(8).padStart(11, '0')}\0`, 'ascii').copy(buf, 124);
    Buffer.from('00000000000\0', 'ascii').copy(buf, 136);
    buf.fill(0x20, 148, 156);
    buf[156] = h.typeFlag.charCodeAt(0);
    Buffer.from('ustar\0', 'ascii').copy(buf, 257);
    Buffer.from('00', 'ascii').copy(buf, 263);
    if (h.prefix) Buffer.from(h.prefix, 'utf8').copy(buf, 345, 0, 155);
    let sum = 0;
    for (let i = 0; i < 512; i += 1) sum += buf[i]!;
    Buffer.from(`${sum.toString(8).padStart(6, '0')}\0 `, 'ascii').copy(buf, 148);
    return buf;
  };
  const pad = (b: Buffer): Buffer => {
    const rem = b.length % 512;
    return rem === 0 ? b : Buffer.concat([b, Buffer.alloc(512 - rem)]);
  };

  const parts: Buffer[] = [];
  if (opts.paxPath !== undefined) {
    const body = Buffer.from(` path=${opts.paxPath}\n`, 'utf8');
    let len = body.length + 1;
    while (String(len).length + body.length !== len) len = String(len).length + body.length;
    const paxData = Buffer.concat([Buffer.from(String(len), 'ascii'), body]);
    parts.push(buildHeader({ name: 'PaxHeader/0', typeFlag: 'x', size: paxData.length, mode: 0o644 }));
    parts.push(pad(paxData));
  }

  const data = opts.data ?? Buffer.alloc(0);
  parts.push(
    buildHeader({
      name: opts.name,
      prefix: opts.prefix,
      typeFlag: opts.typeFlag ?? '0',
      size: data.length,
      mode: opts.mode ?? 0o644,
    }),
  );
  if (data.length > 0) parts.push(pad(data));
  parts.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(parts));
}

describe('USTAR/PAX tar+gzip codec', () => {
  test('round-trips nested subdirs, Chinese filenames, USTAR long paths (>100), and PAX ultra-long paths (>255)', () => {
    const ustarLongAsciiPath = `${'nested-guidance/'.repeat(7)}modern-web-guidance-checklist.md`; // > 100 and <= 255
    assert.ok(ustarLongAsciiPath.length > 100 && ustarLongAsciiPath.length <= 255);

    const paxUltraLongPath = `${'deep-dir-segment/'.repeat(16)}${'a'.repeat(110)}.txt`; // > 255 and segment > 100
    assert.ok(paxUltraLongPath.length > 255);

    const input = [
      { path: 'SKILL.md', data: Buffer.from('---\nname: Demo\n---\nHello\n', 'utf8'), mode: 0o644 },
      { path: 'scripts/tool.py', data: Buffer.from('#!/usr/bin/env python3\nprint("ok")\n', 'utf8'), mode: 0o755 },
      { path: 'references/中文目录/接口规范说明.md', data: Buffer.from('# 中文内容\n', 'utf8'), mode: 0o644 },
      { path: ustarLongAsciiPath, data: Buffer.from('long ascii content', 'utf8'), mode: 0o644 },
      { path: paxUltraLongPath, data: Buffer.from([0x00, 0x01, 0x02, 0xff, 0xfe]), mode: 0o600 },
      { path: 'empty.txt', data: Buffer.alloc(0), mode: 0o644 },
    ];

    const gz = encodeTarGz(input);
    const decoded = decodeTarGz(gz);

    assert.equal(decoded.length, input.length);
    for (let i = 0; i < input.length; i += 1) {
      assert.equal(decoded[i]!.path, input[i]!.path);
      assert.deepEqual(decoded[i]!.data, input[i]!.data);
      assert.equal(decoded[i]!.mode, input[i]!.mode);
    }
  });

  test('rejects path traversal, absolute paths, Windows drives, backslashes, NUL bytes, symlinks, hardlinks, devices, and bomb limits', () => {
    const badEntries = [
      { label: 'dotdot traversal', gz: buildRawTarGzEntry({ name: '../escape.txt', data: Buffer.from('x') }) },
      { label: 'nested dotdot', gz: buildRawTarGzEntry({ name: 'a/../../escape.txt', data: Buffer.from('x') }) },
      { label: 'unix absolute', gz: buildRawTarGzEntry({ name: '/etc/passwd', data: Buffer.from('x') }) },
      { label: 'windows drive', gz: buildRawTarGzEntry({ name: 'C:/Windows/win.ini', data: Buffer.from('x') }) },
      { label: 'backslash', gz: buildRawTarGzEntry({ name: 'a\\b.txt', data: Buffer.from('x') }) },
      { label: 'PAX NUL byte', gz: buildRawTarGzEntry({ name: 'safe.txt', paxPath: 'evil\0.txt', data: Buffer.from('x') }) },
      { label: 'PAX traversal', gz: buildRawTarGzEntry({ name: 'safe.txt', paxPath: '../pax-escape.txt', data: Buffer.from('x') }) },
      { label: 'symlink type 2', gz: buildRawTarGzEntry({ name: 'link', typeFlag: '2' }) },
      { label: 'hardlink type 1', gz: buildRawTarGzEntry({ name: 'hlink', typeFlag: '1' }) },
      { label: 'char device type 3', gz: buildRawTarGzEntry({ name: 'dev', typeFlag: '3' }) },
      { label: 'fifo type 6', gz: buildRawTarGzEntry({ name: 'fifo', typeFlag: '6' }) },
    ];

    for (const tc of badEntries) {
      assert.throws(() => decodeTarGz(tc.gz), `Expected decodeTarGz to reject ${tc.label}`);
    }

    // maxBytes & maxFiles enforcement
    const twoFilesGz = encodeTarGz([
      { path: 'a.txt', data: Buffer.alloc(600, 0x61) },
      { path: 'b.txt', data: Buffer.alloc(600, 0x62) },
    ]);
    assert.throws(() => decodeTarGz(twoFilesGz, { maxBytes: 1000 }), /max bytes/i);
    assert.throws(() => decodeTarGz(twoFilesGz, { maxFiles: 1 }), /max files/i);

    // Gzip bomb protection: 5 MiB of zeros compressed tiny, rejected by tight maxBytes/maxFiles
    const bombGz = gzipSync(Buffer.alloc(5 * 1024 * 1024));
    assert.throws(() => decodeTarGz(bombGz, { maxBytes: 4096, maxFiles: 4 }));
  });
});

// NTFS can assign adjacent directory IDs that round to the same JS Number.
test('native skill bundles retain cited cards when directory IDs exceed safe integer precision', t => {
  const root = makeTempDir(t);
  const ids = new Map([['notes', 10133099164464499n], ['references', 10133099164464501n]]);
  for (const name of ids.keys()) {
    mkdirSync(join(root, name));
    writeFileSync(join(root, name, 'check.md'), name);
  }
  writeFileSync(join(root, 'SKILL.md'), '[卡](references/check.md)');
  const original = fs.lstatSync;
  try {
    fs.lstatSync = ((path: string, options?: { bigint?: boolean }) => {
      const stat = original(path, options);
      const id = ids.get(path.split(/[\\/]/).at(-1)!);
      if (stat && id) stat.ino = options?.bigint ? id : Number(id);
      return stat;
    }) as typeof fs.lstatSync;
    syncBuiltinESMExports();
    assert.deepEqual(collectSkillBundleFiles(root).files.map(f => f.path),
      ['SKILL.md', 'notes/check.md', 'references/check.md']);
  } finally {
    fs.lstatSync = original;
    syncBuiltinESMExports();
  }
});

describe('buildMachineSkillsManifest & packAuthorizedSkillBundle', () => {
  test('enforces per-machine authorization for directory skills', (t) => {
    const root = makeTempDir(t);
    const skillsDir = join(root, 'skills');
    const externalGlobal = join(root, 'external-global-skill');
    const outsideSecret = join(root, 'outside-secret.txt');
    mkdirSync(skillsDir, { recursive: true });
    mkdirSync(externalGlobal, { recursive: true });
    writeFileSync(outsideSecret, 'TOP SECRET', 'utf8');

    const writeSkill = (slug: string, skillMd: string, extras?: Record<string, string>) => {
      const dir = join(skillsDir, slug);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'SKILL.md'), skillMd, 'utf8');
      for (const [rel, content] of Object.entries(extras ?? {})) {
        const p = join(dir, ...rel.split('/'));
        mkdirSync(join(p, '..'), { recursive: true });
        writeFileSync(p, content, 'utf8');
      }
    };

    // 1. Company-only skill with nested scripts & references + ignored .git / node_modules
    writeSkill(
      'company-deploy',
      '---\nname: Company Deploy\ndescription: Internal deploy flow\n---\nRun scripts/tool.py\n',
      {
        'scripts/tool.py': 'print("company v1")\n',
        'references/doc.md': '# Internal Docs\n',
        '.git/HEAD': 'ref: refs/heads/main\n',
        'node_modules/pkg/index.js': 'module.exports = 1;\n',
        '.DS_Store': 'junk',
      },
    );

    // 2. Home-only skill
    writeSkill('home-homelab', '---\nname: Home Lab\ndescription: Home cluster ops\n---\nManage home NAS\n');

    // 3. Global skill mounted via top-level junction/symlink
    writeFileSync(join(externalGlobal, 'SKILL.md'), '---\nname: Global Web\ndescription: Modern web guidance\n---\nWeb rules\n', 'utf8');
    mkdirSync(join(externalGlobal, 'references'), { recursive: true });
    writeFileSync(join(externalGlobal, 'references', '中文规范.md'), '# 前端规范\n', 'utf8');
    symlinkSync(externalGlobal, join(skillsDir, 'global-web'), dirLinkType());

    // 4. Disabled global skill (must never be distributed)
    writeSkill('disabled-skill', '---\nname: Disabled\ndescription: Off\n---\nBody\n');

    // 5. Fail-closed skill (machine_ids: [])
    writeSkill('orphan-machine-skill', '---\nname: Orphan\ndescription: Bound to deleted machine\n---\nBody\n');

    const registry: SkillRegistryMap = {
      'company-deploy': { enabled: true, loading: 'on_demand', project_ids: null, machine_ids: ['work-pc'] },
      'home-homelab': { enabled: true, loading: 'on_demand', project_ids: null, machine_ids: ['home-linux'] },
      'global-web': { enabled: true, loading: 'on_demand', project_ids: null, machine_ids: null },
      'disabled-skill': { enabled: false, loading: 'on_demand', project_ids: null, machine_ids: null },
      'orphan-machine-skill': { enabled: true, loading: 'on_demand', project_ids: null, machine_ids: [] },
    };

    // Empty/null skillsDir yields stable empty manifest
    const emptyManifest = buildMachineSkillsManifest({
      skillsDir: null,
      registry,
      machineId: 'work-pc',
    });
    assert.deepEqual(emptyManifest.items, []);
    assert.equal(emptyManifest.digest, computeManifestDigest([]));

    // Company machine manifest
    const workManifest = buildMachineSkillsManifest({
      skillsDir,
      registry,
      machineId: 'work-pc',
    });
    assert.deepEqual(
      workManifest.items.map((i) => i.slug),
      ['company-deploy', 'global-web'],
    );

    // Home machine manifest (strictly isolated from company skills, disabled and fail-closed ones)
    const homeManifest = buildMachineSkillsManifest({
      skillsDir,
      registry,
      machineId: 'home-linux',
    });
    assert.deepEqual(
      homeManifest.items.map((i) => i.slug),
      ['global-web', 'home-homelab'],
    );

    // Pack authorization checks
    assert.equal(
      packAuthorizedSkillBundle({
        skillsDir,
        registry,
        machineId: 'home-linux',
        slug: 'company-deploy',
      }),
      null,
    );
    assert.equal(
      packAuthorizedSkillBundle({
        skillsDir,
        registry,
        machineId: 'work-pc',
        slug: 'home-homelab',
      }),
      null,
    );
    assert.equal(
      packAuthorizedSkillBundle({
        skillsDir,
        registry,
        machineId: 'work-pc',
        slug: 'disabled-skill',
      }),
      null,
    );
    assert.equal(
      packAuthorizedSkillBundle({
        skillsDir,
        registry,
        machineId: 'work-pc',
        slug: 'orphan-machine-skill',
      }),
      null,
      'an empty machine list is fail-closed, never "every machine"',
    );
    assert.equal(
      packAuthorizedSkillBundle({
        skillsDir,
        registry,
        machineId: 'work-pc',
        slug: '../escape',
      }),
      null,
    );

    // Multi-file bundle packs scripts/ and references/, skips .git/node_modules/.DS_Store
    const packedCompany = packAuthorizedSkillBundle({
      skillsDir,
      registry,
      machineId: 'work-pc',
      slug: 'company-deploy',
    });
    assert.ok(packedCompany);
    const decodedCompany = decodeTarGz(packedCompany.tarGz);
    assert.deepEqual(
      decodedCompany.map((f) => f.path),
      ['SKILL.md', 'references/doc.md', 'scripts/tool.py'],
    );
    assert.equal(
      packedCompany.digest,
      workManifest.items.find((i) => i.slug === 'company-deploy')!.digest,
    );

    // Top-level junction skill packs cleanly with Chinese nested files
    const packedGlobal = packAuthorizedSkillBundle({
      skillsDir,
      registry,
      machineId: 'home-linux',
      slug: 'global-web',
    });
    assert.ok(packedGlobal);
    assert.deepEqual(
      decodeTarGz(packedGlobal.tarGz).map((f) => f.path),
      ['SKILL.md', 'references/中文规范.md'],
    );

    // Nested file modification changes digest
    const digestBefore = collectSkillBundleFiles(join(skillsDir, 'company-deploy')).digest;
    writeFileSync(join(skillsDir, 'company-deploy', 'scripts', 'tool.py'), 'print("company v2")\n', 'utf8');
    const digestAfter = collectSkillBundleFiles(join(skillsDir, 'company-deploy')).digest;
    assert.notEqual(digestAfter, digestBefore);
  });

  test('collectSkillBundleFiles skips nested symlinks that escape skillRootDir', (t) => {
    const root = makeTempDir(t);
    const skillDir = join(root, 'my-skill');
    const outsideDir = join(root, 'outside');
    mkdirSync(skillDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(join(skillDir, 'SKILL.md'), '---\nname: Safe\n---\nBody\n', 'utf8');
    writeFileSync(join(outsideDir, 'secret.txt'), 'secret data', 'utf8');
    symlinkSync(outsideDir, join(skillDir, 'escape-dir'), dirLinkType());

    const collected = collectSkillBundleFiles(skillDir);
    assert.deepEqual(
      collected.files.map((f) => f.path),
      ['SKILL.md'],
    );
  });
});

describe('defaultExecutorSkillDirs & syncNodeSkills', () => {
  test('defaultExecutorSkillDirs returns standard per-executor skill roots under home', () => {
    const fakeHome = join(tmpdir(), 'tycho-fake-home');
    const dirs = defaultExecutorSkillDirs(undefined, fakeHome);
    assert.deepEqual(dirs, [
      join(fakeHome, '.agents', 'skills'),
      join(fakeHome, '.claude', 'skills'),
      join(fakeHome, '.codex', 'skills'),
      join(fakeHome, '.gemini', 'config', 'skills'),
    ]);
  });

  test('performs initial sync, zero-fetch incremental sync, single-skill update, pruning, user/external link preservation, skipLinkDirs, and digest mismatch protection', async (t) => {
    const root = makeTempDir(t);
    const hostSkillsDir = join(root, 'host-skills');
    const mirrorDir = join(root, 'node-mirror');
    const execClaudeDir = join(root, 'exec-claude-skills');
    const execCodexDir = join(root, 'exec-codex-skills');
    const skippedHostDir = join(root, 'host-own-dir');
    const externalUserTarget = join(root, 'user-external-skill');

    mkdirSync(hostSkillsDir, { recursive: true });
    mkdirSync(execClaudeDir, { recursive: true });
    mkdirSync(execCodexDir, { recursive: true });
    mkdirSync(skippedHostDir, { recursive: true });
    mkdirSync(externalUserTarget, { recursive: true });

    const writeHostSkill = (slug: string, body: string, script: string) => {
      const dir = join(hostSkillsDir, slug);
      mkdirSync(join(dir, 'scripts'), { recursive: true });
      writeFileSync(join(dir, 'SKILL.md'), `---\nname: ${slug}\n---\n${body}\n`, 'utf8');
      writeFileSync(join(dir, 'scripts', 'run.py'), script, 'utf8');
    };

    writeHostSkill('alpha', 'Alpha v1', 'print("alpha1")');
    writeHostSkill('beta', 'Beta v1', 'print("beta1")');
    writeHostSkill('user-collision', 'Host copy', 'print("host")');
    writeHostSkill('ext-link-collision', 'Host ext copy', 'print("host-ext")');

    // Pre-existing user-owned real directory in execClaudeDir -> MUST be preserved!
    mkdirSync(join(execClaudeDir, 'user-collision'), { recursive: true });
    writeFileSync(join(execClaudeDir, 'user-collision', 'SKILL.md'), 'USER OWNED DO NOT TOUCH', 'utf8');

    // Pre-existing external junction in execClaudeDir -> MUST be preserved!
    writeFileSync(join(externalUserTarget, 'SKILL.md'), 'EXTERNAL USER SKILL', 'utf8');
    symlinkSync(externalUserTarget, join(execClaudeDir, 'ext-link-collision'), dirLinkType());

    const registry: SkillRegistryMap = {};
    const machineId = 'node-1';

    const buildManifest = () =>
      buildMachineSkillsManifest({
        skillsDir: hostSkillsDir,
        registry,
        machineId,
      });

    const fetched: string[] = [];
    const fetchBundle = async (slug: string): Promise<Buffer> => {
      fetched.push(slug);
      const packed = packAuthorizedSkillBundle({
        skillsDir: hostSkillsDir,
        registry,
        machineId,
        slug,
      });
      if (!packed) throw new Error(`Bundle not found: ${slug}`);
      return packed.tarGz;
    };

    const linkDirs = [execClaudeDir, execCodexDir, skippedHostDir];
    const skipLinkDirs = [skippedHostDir];

    // 1. Initial sync downloads all 4 bundles & links junctions
    const manifest1 = buildManifest();
    const report1 = await syncNodeSkills({
      mirrorDir,
      manifest: manifest1,
      fetchBundle,
      linkDirs,
      skipLinkDirs,
    });

    assert.equal(report1.error, undefined);
    assert.equal(report1.digest, manifest1.digest);
    assert.deepEqual(report1.synced, ['alpha', 'beta', 'ext-link-collision', 'user-collision']);
    assert.deepEqual(fetched.sort(), ['alpha', 'beta', 'ext-link-collision', 'user-collision']);

    // Verify mirror files extracted completely
    assert.equal(readFileSync(join(mirrorDir, 'alpha', 'scripts', 'run.py'), 'utf8'), 'print("alpha1")');
    assert.equal(readFileSync(join(mirrorDir, 'beta', 'scripts', 'run.py'), 'utf8'), 'print("beta1")');

    // Verify managed links created in execClaudeDir & execCodexDir, and skippedHostDir untouched
    assert.equal(lstatSync(join(execClaudeDir, 'alpha')).isSymbolicLink(), true);
    assert.equal(readFileSync(join(execClaudeDir, 'alpha', 'scripts', 'run.py'), 'utf8'), 'print("alpha1")');
    assert.equal(lstatSync(join(execCodexDir, 'beta')).isSymbolicLink(), true);
    assert.deepEqual(readdirSync(skippedHostDir), []);

    // Verify user-owned real directory & external user junction preserved and reported in skipped
    assert.equal(lstatSync(join(execClaudeDir, 'user-collision')).isSymbolicLink(), false);
    assert.equal(readFileSync(join(execClaudeDir, 'user-collision', 'SKILL.md'), 'utf8'), 'USER OWNED DO NOT TOUCH');
    assert.equal(lstatSync(join(execClaudeDir, 'ext-link-collision')).isSymbolicLink(), true);
    assert.equal(readFileSync(join(execClaudeDir, 'ext-link-collision', 'SKILL.md'), 'utf8'), 'EXTERNAL USER SKILL');
    const skippedReasons = new Map((report1.skipped ?? []).map((s) => [s.slug, s.reason]));
    assert.equal(skippedReasons.get('user-collision'), '本地已存在非托管目录，已保留');
    assert.equal(skippedReasons.get('ext-link-collision'), '本地已存在其他链接，已保留');

    // 2. Second sync with identical manifest calls fetchBundle 0 times
    fetched.length = 0;
    const report2 = await syncNodeSkills({
      mirrorDir,
      manifest: manifest1,
      fetchBundle,
      linkDirs,
      skipLinkDirs,
    });
    assert.equal(fetched.length, 0);
    assert.equal(report2.digest, manifest1.digest);
    assert.equal(report2.error, undefined);

    // 3. Updating ONLY 1 skill fetches ONLY that 1 slug
    fetched.length = 0;
    writeHostSkill('alpha', 'Alpha v2', 'print("alpha2")');
    const manifest3 = buildManifest();
    assert.notEqual(manifest3.digest, manifest1.digest);

    const report3 = await syncNodeSkills({
      mirrorDir,
      manifest: manifest3,
      fetchBundle,
      linkDirs,
      skipLinkDirs,
    });
    assert.deepEqual(fetched, ['alpha']);
    assert.equal(report3.digest, manifest3.digest);
    assert.equal(report3.error, undefined);
    assert.equal(readFileSync(join(mirrorDir, 'alpha', 'scripts', 'run.py'), 'utf8'), 'print("alpha2")');
    assert.equal(readFileSync(join(execClaudeDir, 'alpha', 'scripts', 'run.py'), 'utf8'), 'print("alpha2")');
    // No leftover .stage-* or .old-* temp directories in mirrorDir
    assert.equal(
      readdirSync(mirrorDir).some((n) => n.startsWith('.stage-') || n.startsWith('.old-')),
      false,
    );

    // 4. Digest mismatch refuses swap and preserves previous synced copy intact
    writeHostSkill('alpha', 'Alpha v3', 'print("alpha3")');
    const manifest4 = buildManifest();
    const report4 = await syncNodeSkills({
      mirrorDir,
      manifest: manifest4,
      fetchBundle: async (slug) => {
        if (slug === 'alpha') {
          // Return tampered bundle whose digest does not match manifest4
          return encodeTarGz([{ path: 'SKILL.md', data: Buffer.from('TAMPERED CONTENT', 'utf8') }]);
        }
        return fetchBundle(slug);
      },
      linkDirs,
      skipLinkDirs,
    });
    assert.ok(report4.error && report4.error.includes('摘要不匹配'));
    assert.notEqual(report4.digest, manifest4.digest);
    // Previous v2 copy in mirrorDir is completely preserved!
    assert.equal(readFileSync(join(mirrorDir, 'alpha', 'scripts', 'run.py'), 'utf8'), 'print("alpha2")');

    // 5. Removing skills prunes mirrorDir AND removes our managed junctions, while keeping user real dir & external junction untouched!
    rmSync(join(hostSkillsDir, 'beta'), { recursive: true, force: true });
    rmSync(join(hostSkillsDir, 'user-collision'), { recursive: true, force: true });
    rmSync(join(hostSkillsDir, 'ext-link-collision'), { recursive: true, force: true });
    // Restore alpha v2 so manifest matches cleanly
    writeHostSkill('alpha', 'Alpha v2', 'print("alpha2")');
    const manifest5 = buildManifest();
    assert.deepEqual(
      manifest5.items.map((i) => i.slug),
      ['alpha'],
    );

    fetched.length = 0;
    const report5 = await syncNodeSkills({
      mirrorDir,
      manifest: manifest5,
      fetchBundle,
      linkDirs,
      skipLinkDirs,
    });
    assert.equal(report5.error, undefined);
    assert.equal(report5.digest, manifest5.digest);
    assert.deepEqual(report5.synced, ['alpha']);
    assert.equal(fetched.length, 0);

    // Pruned from mirrorDir
    assert.equal(existsSync(join(mirrorDir, 'beta')), false);
    assert.equal(existsSync(join(mirrorDir, 'user-collision')), false);
    assert.equal(existsSync(join(mirrorDir, 'ext-link-collision')), false);

    // Managed junctions for removed skills deleted from executor dirs
    assert.equal(lstatSync(join(execClaudeDir, 'beta'), { throwIfNoEntry: false }), undefined);
    assert.equal(lstatSync(join(execCodexDir, 'beta'), { throwIfNoEntry: false }), undefined);
    assert.equal(lstatSync(join(execCodexDir, 'user-collision'), { throwIfNoEntry: false }), undefined);
    assert.equal(lstatSync(join(execCodexDir, 'ext-link-collision'), { throwIfNoEntry: false }), undefined);

    // User-owned real dir and external junction in execClaudeDir MUST still be completely intact!
    assert.equal(lstatSync(join(execClaudeDir, 'user-collision')).isSymbolicLink(), false);
    assert.equal(readFileSync(join(execClaudeDir, 'user-collision', 'SKILL.md'), 'utf8'), 'USER OWNED DO NOT TOUCH');
    assert.equal(lstatSync(join(execClaudeDir, 'ext-link-collision')).isSymbolicLink(), true);
    assert.equal(readFileSync(join(execClaudeDir, 'ext-link-collision', 'SKILL.md'), 'utf8'), 'EXTERNAL USER SKILL');
    // Still-active alpha junction remains intact
    assert.equal(lstatSync(join(execClaudeDir, 'alpha')).isSymbolicLink(), true);

    // 6. If the user replaces a previously managed junction with their own external junction,
    // subsequent sync MUST NOT overwrite or delete it (P1-3).
    const replacementExternal = join(root, 'replacement-external');
    mkdirSync(replacementExternal, { recursive: true });
    writeFileSync(join(replacementExternal, 'SKILL.md'), 'REPLACED BY USER', 'utf8');
    rmSync(join(execClaudeDir, 'alpha'), { force: true });
    symlinkSync(replacementExternal, join(execClaudeDir, 'alpha'), process.platform === 'win32' ? 'junction' : 'dir');

    const report6 = await syncNodeSkills({
      mirrorDir,
      manifest: manifest5,
      fetchBundle,
      linkDirs,
      skipLinkDirs,
    });
    assert.equal(report6.error, undefined);
    assert.equal(readFileSync(join(execClaudeDir, 'alpha', 'SKILL.md'), 'utf8'), 'REPLACED BY USER');
    assert.ok(report6.skipped?.some((entry) => entry.slug === 'alpha' && entry.reason.includes('其他链接')));
  });
});

test('decodeTarGz rejects Windows-illegal names, case-insensitive duplicates, and dangling PAX without EOF block', () => {
  const buildHeader = (name: string, size: number, typeFlag = '0'): Buffer => {
    const buf = Buffer.alloc(512);
    Buffer.from(name, 'utf8').copy(buf, 0, 0, 100);
    Buffer.from('0000644\0', 'ascii').copy(buf, 100);
    Buffer.from('0000000\0', 'ascii').copy(buf, 108);
    Buffer.from('0000000\0', 'ascii').copy(buf, 116);
    Buffer.from(`${size.toString(8).padStart(11, '0')}\0`, 'ascii').copy(buf, 124);
    Buffer.from('00000000000\0', 'ascii').copy(buf, 136);
    buf.fill(0x20, 148, 156);
    buf[156] = typeFlag.charCodeAt(0);
    Buffer.from('ustar\0', 'ascii').copy(buf, 257);
    Buffer.from('00', 'ascii').copy(buf, 263);
    let sum = 0;
    for (let i = 0; i < 512; i += 1) sum += buf[i]!;
    Buffer.from(`${sum.toString(8).padStart(6, '0')}\0 `, 'ascii').copy(buf, 148);
    return buf;
  };
  const pad512 = (b: Buffer): Buffer => {
    const rem = b.length % 512;
    return rem === 0 ? b : Buffer.concat([b, Buffer.alloc(512 - rem)]);
  };

  // Windows illegal character ':'
  const illegalTar = buildRawTarGzEntry({ name: 'bad:name.txt', data: Buffer.from('abc', 'utf8') });
  assert.throws(() => decodeTarGz(illegalTar), /forbidden character/i);

  // Case-insensitive duplicate paths
  const dupCaseTar = gzipSync(
    Buffer.concat([
      buildHeader('SKILL.md', 1, '0'),
      pad512(Buffer.from('A', 'utf8')),
      buildHeader('skill.md', 1, '0'),
      pad512(Buffer.from('B', 'utf8')),
      Buffer.alloc(1024),
    ]),
  );
  assert.throws(() => decodeTarGz(dupCaseTar), /Duplicate tar entry path/i);

  // Dangling PAX header at archive EOF (no trailing zero block)
  const paxPayload = Buffer.from('17 path=SKILL.md\n', 'utf8');
  const danglingPaxTar = gzipSync(
    Buffer.concat([
      buildHeader('PaxHeader/0', paxPayload.length, 'x'),
      pad512(paxPayload),
    ]),
  );
  assert.throws(() => decodeTarGz(danglingPaxTar), /dangling PAX header/i);
});

test('syncNodeSkills normalizes read-only 0o444 bundle files so Windows updates and pruning succeed', async (t) => {
  const root = makeTempDir(t);
  const mirrorDir = join(root, 'mirror');
  const filesV1 = [{ path: 'SKILL.md', data: Buffer.from('readonly v1', 'utf8'), mode: 0o444 }];
  const digestV1 = computeSkillBundleDigest(filesV1);
  const tarV1 = encodeTarGz(filesV1);
  const manifestV1 = {
    digest: computeManifestDigest([{ slug: 'ro-skill', digest: digestV1 }]),
    items: [{ slug: 'ro-skill', digest: digestV1, bytes: tarV1.length }],
  };

  const r1 = await syncNodeSkills({
    mirrorDir,
    manifest: manifestV1,
    fetchBundle: async () => tarV1,
  });
  assert.equal(r1.error, undefined);
  assert.equal(readFileSync(join(mirrorDir, 'ro-skill', 'SKILL.md'), 'utf8'), 'readonly v1');

  // Replace with v2 and then prune — neither may fail with EPERM on Windows
  const filesV2 = [{ path: 'SKILL.md', data: Buffer.from('readonly v2', 'utf8'), mode: 0o444 }];
  const digestV2 = computeSkillBundleDigest(filesV2);
  const tarV2 = encodeTarGz(filesV2);
  const manifestV2 = {
    digest: computeManifestDigest([{ slug: 'ro-skill', digest: digestV2 }]),
    items: [{ slug: 'ro-skill', digest: digestV2, bytes: tarV2.length }],
  };
  const r2 = await syncNodeSkills({
    mirrorDir,
    manifest: manifestV2,
    fetchBundle: async () => tarV2,
  });
  assert.equal(r2.error, undefined);
  assert.equal(readFileSync(join(mirrorDir, 'ro-skill', 'SKILL.md'), 'utf8'), 'readonly v2');

  const emptyManifest = { digest: computeManifestDigest([]), items: [] };
  const r3 = await syncNodeSkills({
    mirrorDir,
    manifest: emptyManifest,
    fetchBundle: async () => {
      throw new Error('should not fetch');
    },
  });
  assert.equal(r3.error, undefined);
  assert.equal(existsSync(join(mirrorDir, 'ro-skill')), false);
});

test('scanLocalNonMirrorSkills reports only non-mirror local skills metadata without leaking body or scripts', (t) => {
  const root = makeTempDir(t);
  const mirrorDir = join(root, 'mirror');
  const execDir = join(root, 'exec-skills');
  const externalSource = join(root, 'company-skills', 'corp-cluster');
  mkdirSync(join(mirrorDir, 'mirrored-skill'), { recursive: true });
  writeFileSync(join(mirrorDir, 'mirrored-skill', 'SKILL.md'), '---\nname: Mirrored\ndescription: From host\n---\nBody', 'utf8');

  mkdirSync(execDir, { recursive: true });
  // Host-mirrored junction -> MUST be excluded from local_skills
  symlinkSync(join(mirrorDir, 'mirrored-skill'), join(execDir, 'mirrored-skill'), dirLinkType());

  // Local real directory skill -> MUST be included (metadata only!)
  mkdirSync(join(execDir, 'local-real'), { recursive: true });
  writeFileSync(
    join(execDir, 'local-real', 'SKILL.md'),
    '---\nname: Local Real Skill\ndescription: |\n  Handles intranet tasks.\n  Second line.\n---\nSECRET_INTRANET_BODY_DO_NOT_LEAK\n',
    'utf8',
  );
  writeFileSync(join(execDir, 'local-real', 'secret.sh'), 'echo SECRET_SCRIPT', 'utf8');

  // External junction (e.g. shared demo-plugins) -> MUST be included (metadata only!)
  mkdirSync(externalSource, { recursive: true });
  writeFileSync(
    join(externalSource, 'SKILL.md'),
    '---\nname: corp-cluster\ndescription: "Manage company research cluster"\n---\nINTERNAL_CLUSTER_SECRET_URL\n',
    'utf8',
  );
  symlinkSync(externalSource, join(execDir, 'corp-cluster'), dirLinkType());

  const scanned = scanLocalNonMirrorSkills({ mirrorDir, linkDirs: [execDir] });
  assert.deepEqual(scanned, [
    { slug: 'corp-cluster', name: 'corp-cluster', description: 'Manage company research cluster' },
    { slug: 'local-real', name: 'Local Real Skill', description: 'Handles intranet tasks. Second line.' },
  ]);
  const serialized = JSON.stringify(scanned);
  assert.equal(serialized.includes('SECRET_INTRANET_BODY_DO_NOT_LEAK'), false);
  assert.equal(serialized.includes('INTERNAL_CLUSTER_SECRET_URL'), false);
  assert.equal(serialized.includes('SECRET_SCRIPT'), false);
});

test('syncNodeSkills reports explicit empty local_skills array when linkDirs are scanned and none found', async (t) => {
  const root = makeTempDir(t);
  const mirrorDir = join(root, 'mirror');
  const execDir = join(root, 'exec-skills');
  mkdirSync(execDir, { recursive: true });
  const manifest: NodeSkillsManifest = { digest: computeManifestDigest([]), items: [] };
  const scannedReport = await syncNodeSkills({
    mirrorDir,
    manifest,
    fetchBundle: async () => { throw new Error('unexpected fetch'); },
    linkDirs: [execDir],
  });
  assert.deepEqual(scannedReport.local_skills, []);
  const unscannedReport = await syncNodeSkills({
    mirrorDir,
    manifest,
    fetchBundle: async () => { throw new Error('unexpected fetch'); },
  });
  assert.equal('local_skills' in unscannedReport, false);
});

test('createSkillsManifestCache refreshes asynchronously off poll path after refreshMs and watches external symlinks', async (t) => {
  const root = makeTempDir(t);
  const skillsDir = join(root, 'skills');
  const extSkill = join(root, 'external-skill');
  mkdirSync(skillsDir, { recursive: true });
  mkdirSync(extSkill, { recursive: true });
  writeFileSync(join(extSkill, 'SKILL.md'), '---\nname: Ext\ndescription: External\n---\nv1\n', 'utf8');
  symlinkSync(extSkill, join(skillsDir, 'ext'), dirLinkType());

  let clock = 10_000;
  let scans = 0;
  let hashes = 0;
  const cache = createSkillsManifestCache({
    now: () => clock,
    refreshMs: () => 300_000,
    ops: {
      scan: (...args) => { scans += 1; return scanSkillDirectory(...args); },
      collect: (...args) => { hashes += 1; return collectSkillBundleFiles(...args); },
    },
  });
  t.after(() => cache.close());

  const query = {
    skillsDir,
    registry: { ext: { enabled: true, loading: 'on_demand' as const, project_ids: null, machine_ids: null } },
    skillsDiskRevision: 0,
    machineId: 'm1',
  };

  const m1 = cache.getForMachine(query);
  assert.equal(m1.items.length, 1);
  assert.equal(scans, 1);
  assert.equal(hashes, 1);

  // Within refreshMs: 0 scans & 0 hashes.
  clock += 299_000;
  assert.equal(cache.getForMachine(query).digest, m1.digest);
  assert.equal(scans, 1);
  assert.equal(hashes, 1);

  // Past refreshMs: serves cached manifest immediately (0 sync scans during call), refreshes on next tick.
  clock += 2_000;
  const nonBlocking = cache.getForMachine(query);
  assert.equal(nonBlocking.digest, m1.digest);
  assert.equal(scans, 1, 'fallback refresh must not block synchronous getForMachine call');

  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(scans, 2, 'single-flight background refresh completes asynchronously');

  // External symlink target modification invalidates via symlink watcher.
  writeFileSync(join(extSkill, 'SKILL.md'), '---\nname: Ext\ndescription: External\n---\nv2\n', 'utf8');
  const deadline = Date.now() + 5_000;
  let m2 = m1;
  while (Date.now() < deadline) {
    m2 = cache.getForMachine(query);
    if (m2.digest !== m1.digest) break;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.notEqual(m2.digest, m1.digest, 'editing an external symlinked skill must invalidate the cache');
});

// --- whether this machine reports and projects skills at all (node/cli.ts --home-projection) --
//
// `node/client.ts` decides it once: skills are reported to the host and mirrored into the
// executor skill directories only when `skills.enabled !== false`, the home projection is not
// 'none', and no SSH bridge backend is in play. The CLI resolves 'none' from `--ephemeral` and
// passes `--home-projection` straight through, so a change to either spelling silently stops a
// machine from reporting, or starts it writing skill mirrors into a home it was told not to touch.

async function waitFor(ready: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!ready()) {
    if (Date.now() >= deadline) throw new Error(`等不到：${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe('node client home projection decides skill reporting and projection', () => {
  // One client run against a stand-in host: the answer carries one skill bundle, and the poll
  // bodies are what the machine said about its own skills.
  async function probe(t: TestContext, options: { homeProjection?: 'manage' | 'none'; enabled?: boolean; repair?: boolean }) {
    const root = makeTempDir(t, 'tycho-home-projection-');
    const hostSkillsDir = join(root, 'host-skills');
    const dataDir = join(root, 'data');
    const linkDir = join(root, 'executor-skills');
    mkdirSync(join(hostSkillsDir, 'deploy'), { recursive: true });
    writeFileSync(join(hostSkillsDir, 'deploy', 'SKILL.md'), '---\nname: Deploy\ndescription: 要部署时\n---\n\n部署的步骤\n');
    mkdirSync(dataDir, { recursive: true });
    const registry: SkillRegistryMap = {
      deploy: { enabled: true, loading: 'on_demand', project_ids: null, machine_ids: null },
    };
    const manifest = buildMachineSkillsManifest({ skillsDir: hostSkillsDir, registry, machineId: 'm1' });
    const polls: NodePollRequest[] = [];
    const projected = join(linkDir, 'deploy', 'SKILL.md');
    let downloads = 0;
    let removed = false;
    if (options.repair) t.mock.timers.enable({ apis: ['Date'] });
    const stop = new AbortController();
    const client = createClient({
      dataDir,
      origin: 'http://127.0.0.1:9',
      token: 'a'.repeat(64),
      facts: factsOf(identityOf(dataDir), 'probe'),
      ...(options.homeProjection === undefined ? {} : { homeProjection: options.homeProjection }),
      skills: { linkDirs: [linkDir], ...(options.enabled === undefined ? {} : { enabled: options.enabled }) },
      executors: { questions: [] },
      log: () => {},
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('/api/node/skills/')) {
          downloads++;
          const packed = packAuthorizedSkillBundle({ skillsDir: hostSkillsDir, registry, machineId: 'm1', slug: 'deploy' });
          assert.ok(packed);
          return new Response(packed.tarGz, { status: 200 });
        }
        if (url.endsWith('/api/node/poll')) {
          const poll = JSON.parse(String(init?.body)) as NodePollRequest;
          polls.push(poll);
          if (options.repair && poll.skills?.digest === manifest.digest && !removed) {
            assert.ok(existsSync(projected));
            rmSync(join(linkDir, 'deploy'));
            removed = true;
            t.mock.timers.tick(60_001);
          } else if (options.repair ? removed && existsSync(projected) : polls.length >= 3) stop.abort();
          return Response.json({ protocol: NODE_PROTOCOL, command: null,
            ...(poll.skills?.digest === manifest.digest ? {} : { skills: manifest }),
          });
        }
        return new Response('{}', { status: 200 });
      }) as typeof globalThis.fetch,
    });
    await client.run(AbortSignal.any([stop.signal, AbortSignal.timeout(8000)]));
    return { polls, projected, downloads, removed };
  }

  test('with home projection on, every poll reports skills and the mirror reaches the executor skill dirs', async (t) => {
    const { polls, projected } = await probe(t, { homeProjection: 'manage' });
    assert.ok(polls.length > 0, '至少发出一次 poll');
    assert.ok(polls.every((poll) => poll.skills !== undefined), 'manage 时每次 poll 都上报技能');
    await waitFor(() => existsSync(projected), '技能包被投影到执行器技能目录');
    assert.match(readFileSync(projected, 'utf8'), /部署的步骤/);
  });

  test('periodic reconciliation restores a deleted link without a new host manifest', async (t) => {
    const { projected, downloads, removed } = await probe(t, { repair: true });
    assert.equal(removed, true);
    assert.ok(existsSync(projected));
    assert.equal(downloads, 1);
  });

  test('with --home-projection=none nothing is reported and nothing is projected', async (t) => {
    const { polls, projected } = await probe(t, { homeProjection: 'none' });
    assert.ok(polls.length > 0, '至少发出一次 poll');
    assert.ok(polls.every((poll) => !('skills' in poll)), 'none 时技能不上报');
    assert.ok(polls.every(poll => poll.capabilities?.worker_skill_delivery === 1));
    assert.equal(existsSync(projected), false, 'none 时不投影');
  });

  test('with skills.enabled=false no report and no projection even under home projection on', async (t) => {
    const { polls, projected } = await probe(t, { homeProjection: 'manage', enabled: false });
    assert.ok(polls.length > 0, '至少发出一次 poll');
    assert.ok(polls.every((poll) => !('skills' in poll)), '关掉技能时不上报');
    assert.equal(existsSync(projected), false, '关掉技能时不投影');
  });
});

// The CLI entry: the spellings `--home-projection` accepts. The value it resolves is handed to
// `createClient` (node/cli.ts `resident()`), whose decision the tests above cover with a stand-in
// `fetch`; driving the CLI's own client would run this machine's real executor probes, which a
// test must not do. What is asserted here is that nothing but manage/none gets through, and that
// `--ephemeral` does not relax that.
test('the CLI entry accepts only manage or none for --home-projection, --ephemeral included', async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'tycho-cli-home-projection-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const run = (args: string[]) => nodeCommand(
    { out: () => {}, err: () => {}, dataDir, signal: new AbortController().signal },
    ['join', '--to', 'http://127.0.0.1:1', ...args],
  );
  await assert.rejects(() => run(['--home-projection', 'always']), /--home-projection 只能是 manage 或 none/);
  await assert.rejects(() => run(['--ephemeral', '--home-projection', 'always']), /--home-projection 只能是 manage 或 none/);
  // A bare flag is not a mode either.
  await assert.rejects(() => run(['--home-projection']), /--home-projection 后面要跟一个值/);
});

test('a project skill leaves a shared node when it becomes restricted', async (t) => {
  const root = makeTempDir(t);
  const skillsDir = join(root, 'host');
  const slug = 'private-guide';
  mkdirSync(join(skillsDir, slug), { recursive: true });
  writeFileSync(join(skillsDir, slug, 'SKILL.md'), '# Guide\n\nPRIVATE_STEPS');
  const registry: SkillRegistryMap = { [slug]: { enabled: true, loading: 'on_demand', project_ids: null, machine_ids: null } };
  const query = { skillsDir, registry, machineId: 'shared' };
  const mirrorDir = join(root, 'mirror');
  const linkDir = join(root, 'executor');
  const userDir = join(root, 'user-executor');
  const local = join(root, 'local-guide');
  mkdirSync(local);
  mkdirSync(userDir);
  writeFileSync(join(local, 'SKILL.md'), 'LOCAL');
  symlinkSync(local, join(userDir, slug), dirLinkType());
  let downloads = 0;
  const fetchBundle = async () => {
    downloads++;
    const packed = packAuthorizedSkillBundle({ ...query, slug });
    assert.ok(packed);
    return packed.tarGz;
  };
  const sync = (manifest: NodeSkillsManifest) => syncNodeSkills({ manifest, mirrorDir, fetchBundle, linkDirs: [linkDir, userDir] });
  const global = buildMachineSkillsManifest(query);
  await sync(global);
  assert.ok(existsSync(join(linkDir, slug, 'SKILL.md')));
  rmSync(join(linkDir, slug));
  await sync(global);
  assert.equal(downloads, 1);
  assert.ok(existsSync(join(linkDir, slug, 'SKILL.md')));
  registry[slug]!.project_ids = ['A'];
  const restricted = buildMachineSkillsManifest(query);
  assert.deepEqual(restricted.items, []);
  const cache = createSkillsManifestCache();
  t.after(() => cache.close());
  assert.deepEqual(cache.getForMachine({ ...query, skillsDiskRevision: 0 }).items, []);
  assert.equal(packAuthorizedSkillBundle({ ...query, slug }), null);
  const carried = (projectId: string) => fitSkillsForRound({
    entries: applicableDirectorySkills(skillsDir, registry, projectId, 'shared'),
    projectName: projectId, limits: { entryBytes: 1000, briefBytes: 1000, snapshotBytes: 1000 },
  }).files;
  assert.match(carried('A')[0]!.text, /PRIVATE_STEPS/);
  assert.deepEqual(carried('B'), []);
  await sync(restricted);
  assert.equal(existsSync(join(mirrorDir, slug)), false);
  assert.equal(lstatSync(join(linkDir, slug), { throwIfNoEntry: false }), undefined);
  assert.equal(readFileSync(join(userDir, slug, 'SKILL.md'), 'utf8'), 'LOCAL');
  registry[slug]!.project_ids = [];
  assert.deepEqual(buildMachineSkillsManifest(query).items, []);
  assert.deepEqual(carried('A'), []);
});
