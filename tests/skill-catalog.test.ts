// What this file guards: the native skills/ directory contract dispatch and the node mirror
// count on (docs/design/knowledge-and-skills.md §3, §4.1). A SKILL.md parsed with the wrong name,
// description or body; a `<!-- tycho-ledger: ... -->` comment read as an ownership claim (nothing
// writes skills from ledger entries any more); a registry binding normalized or validated to the
// wrong scope; a directory skill offered to a project or machine its binding excludes, or withheld
// from one it includes; a revision that does not move when the content or the loading mode does;
// the fitting report disagreeing with the sections over the same skills, or reporting a budget it
// did not measure; and one round's skills handed over differently from the
// way this file renders them — a second copy of a skill the machine already mirrors, a Task-named
// skill dropped without being said to be missing, a catalog line pointing at a file the snapshot
// did not write, or a budget that shortened the material without saying so.
import './guard.ts';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test, type TestContext } from 'node:test';
import { DEFAULT_SKILL_BINDING, type DirectorySkill, type SkillRegistryMap } from '../shared/skill-catalog.ts';
import { InputError } from '../service/errors.ts';
import { DEFAULT_WIKI_LIMITS, type WikiLimits } from '../service/wiki-limits.ts';
import {
  applicableDirectorySkills,
  fitSkillsForRound,
  MAX_SKILL_FILE_BYTES,
  parseSkillMarkdown,
  parseSkillRegistry,
  revisionForDirectorySkill,
  revisionFromHash,
  routerSkillsCatalog,
  scanSkillDirectory,
  skillSections,
  slugForLedgerEntry,
  validateSkillBinding,
} from '../service/skill-catalog.ts';

const utf8 = (text: string): number => Buffer.byteLength(text, 'utf8');

function makeTempDir(t: TestContext, prefix = 'tycho-skill-catalog-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

const dirLinkType = (): 'junction' | 'dir' => (process.platform === 'win32' ? 'junction' : 'dir');

// One directory skill as `scanSkillDirectory` builds it, for the pure effective-context tests.
function directorySkill(overrides: Partial<DirectorySkill> & Pick<DirectorySkill, 'slug'>): DirectorySkill {
  const slug = overrides.slug;
  return {
    id: `dir-${slug}`,
    name: slug,
    description: `什么时候用 ${slug}`,
    body: `## ${slug} 的步骤\n\n1. 做这件事`,
    bytes: 0,
    sha256: 'abcdef123456',
    rel_path: `skills/${slug}/SKILL.md`,
    binding: { ...DEFAULT_SKILL_BINDING },
    managed_ledger_id: null,
    ...overrides,
  };
}

describe('parseSkillMarkdown', () => {
  test('parses single-line unquoted and quoted frontmatter fields', () => {
    const raw = [
      '---',
      'name: "deploy: \\"prod\\" helper"',
      "description: 'Use when it''s release day'",
      '---',
      '',
      '# Steps',
      'Run the checklist.',
    ].join('\n');

    const parsed = parseSkillMarkdown(raw, 'fallback');
    assert.equal(parsed.name, 'deploy: "prod" helper');
    assert.equal(parsed.description, "Use when it's release day");
    assert.equal(parsed.body, '# Steps\nRun the checklist.');
  });

  test('parses YAML folded (>- / >) and literal (| / |-) multiline descriptions', () => {
    const folded = [
      '---',
      'name: release-skill',
      'description: >-',
      '  First line of folded',
      '  description text.',
      '',
      '  Second paragraph.',
      'license: MIT',
      '---',
      'Body content here.',
    ].join('\r\n');

    const parsedFolded = parseSkillMarkdown(folded, 'fallback');
    assert.equal(parsedFolded.name, 'release-skill');
    assert.equal(parsedFolded.description, 'First line of folded description text.\nSecond paragraph.');
    assert.equal(parsedFolded.body, 'Body content here.');

    const literal = [
      '---',
      'name: lit-skill',
      'description: |-',
      '  Line one',
      '  Line two',
      '---',
      'Body.',
    ].join('\n');

    const parsedLiteral = parseSkillMarkdown(literal, 'fallback');
    assert.equal(parsedLiteral.name, 'lit-skill');
    assert.equal(parsedLiteral.description, 'Line one\nLine two');
  });

  test('falls back to fallbackName and first prose line (clipped to 300 chars) when no frontmatter', () => {
    const longProse = '甲'.repeat(350);
    const raw = `\uFEFF# Heading Only\n\n${longProse}\n\n---\nMore text`;
    const parsed = parseSkillMarkdown(raw, 'my-skill');
    assert.equal(parsed.name, 'my-skill');
    assert.equal(parsed.description.length, 300);
    assert.equal(parsed.description, `${'甲'.repeat(299)}…`);

    const headingOnly = '# Only Heading\n## Subheading';
    const parsedHeadingOnly = parseSkillMarkdown(headingOnly, 'only-heading');
    assert.equal(parsedHeadingOnly.name, 'only-heading');
    assert.equal(parsedHeadingOnly.description, 'only-heading');
  });

  test('leaves a tycho-ledger comment as ordinary text: nothing owns a directory skill any more', () => {
    // A file written by the retired materializer still carries the marker; it must be read as the
    // skill's own body (and as nothing else), never as a claim that a ledger entry owns the file.
    const bodyTop = [
      '---',
      'name: "Managed Skill"',
      'description: "From ledger"',
      '---',
      '<!-- tycho-ledger: 01JABCDEF123@4 -->',
      '',
      '## 按什么顺序',
      '1. 执行构建',
    ].join('\n');
    const parsed1 = parseSkillMarkdown(bodyTop, 'managed');
    assert.equal(parsed1.body, '<!-- tycho-ledger: 01JABCDEF123@4 -->\n\n## 按什么顺序\n1. 执行构建');

    // A marker before the frontmatter means there is no frontmatter at the top: the whole file is
    // the body, and the name falls back to the directory name.
    const fileTop = [
      '<!-- tycho-ledger: k_top_99@2 -->',
      '---',
      'name: top-skill',
      '---',
      'Actual body.',
    ].join('\n');
    const parsed2 = parseSkillMarkdown(fileTop, 'top');
    assert.equal(parsed2.name, 'top');
    assert.match(parsed2.body, /tycho-ledger: k_top_99@2/);

    // Mentioning the marker format inside a YAML description stays the description.
    const yamlDescMention = [
      '---',
      'name: yaml-docs-skill',
      'description: |',
      '  Explains <!-- tycho-ledger: fake-fm@1 --> format.',
      '---',
      'Body.',
    ].join('\n');
    assert.equal(parseSkillMarkdown(yamlDescMention, 'yaml-docs').body, 'Body.');
  });

  test('revisionForDirectorySkill changes when loading switches between on_demand and resident', () => {
    const revOnDemand = revisionForDirectorySkill('abcdef123456', 'on_demand');
    const revResident = revisionForDirectorySkill('abcdef123456', 'resident');
    assert.notEqual(revOnDemand, revResident);
    assert.equal(revisionForDirectorySkill('abcdef123456', 'on_demand'), revOnDemand, 'same content and mode is the same revision');
  });
});

describe('scanSkillDirectory', () => {
  test('returns empty scan without throwing when skillsDir does not exist', (t) => {
    const root = makeTempDir(t);
    const missing = join(root, 'does-not-exist');
    const scan = scanSkillDirectory(missing, {});
    assert.deepEqual(scan, { dir: missing, skills: [], ignored: [] });
  });

  test('scans real dirs and directory junctions, ignores legacy folders, broken junctions, and oversized files', (t) => {
    const root = makeTempDir(t);
    const skillsDir = join(root, 'skills');
    const externalDir = join(root, 'external-skill');
    const tempBrokenTarget = join(root, 'will-delete');
    mkdirSync(skillsDir, { recursive: true });
    mkdirSync(externalDir, { recursive: true });
    mkdirSync(tempBrokenTarget, { recursive: true });

    // 1. Standard real skill dir with sibling scripts/ (which must not be counted in bytes)
    const alphaDir = join(skillsDir, 'alpha-tool');
    mkdirSync(join(alphaDir, 'scripts'), { recursive: true });
    const alphaRaw = '---\nname: Alpha Tool\ndescription: Run alpha checks\n---\nAlpha body 中文\n';
    writeFileSync(join(alphaDir, 'SKILL.md'), alphaRaw, 'utf8');
    writeFileSync(join(alphaDir, 'scripts', 'big.sh'), 'x'.repeat(10000), 'utf8');

    // 2. Directory Junction (Windows) / symlink (POSIX) pointing to external skill
    writeFileSync(join(externalDir, 'SKILL.md'), '---\nname: Mounted Skill\ndescription: Via junction\n---\nMounted body\n', 'utf8');
    symlinkSync(externalDir, join(skillsDir, 'mounted-skill'), dirLinkType());

    // 3. Broken Directory Junction
    symlinkSync(tempBrokenTarget, join(skillsDir, 'broken-link'), dirLinkType());
    rmSync(tempBrokenTarget, { recursive: true, force: true });

    // 4. Legacy folder without SKILL.md (e.g. tycho/release.md)
    mkdirSync(join(skillsDir, 'tycho'), { recursive: true });
    writeFileSync(join(skillsDir, 'tycho', 'release.md'), '# Legacy release doc', 'utf8');

    // 5. Top-level .md file (ignored with reason) and plain .txt file (silently skipped)
    writeFileSync(join(skillsDir, 'stray.md'), '# Stray', 'utf8');
    writeFileSync(join(skillsDir, 'notes.txt'), 'ignored silently', 'utf8');

    // 6. Hidden dot-directory (silently skipped)
    mkdirSync(join(skillsDir, '.trash'), { recursive: true });
    writeFileSync(join(skillsDir, '.trash', 'SKILL.md'), '# Deleted', 'utf8');

    // 7. Oversized SKILL.md (> 256 KiB)
    mkdirSync(join(skillsDir, 'huge-skill'), { recursive: true });
    writeFileSync(join(skillsDir, 'huge-skill', 'SKILL.md'), 'a'.repeat(MAX_SKILL_FILE_BYTES + 10), 'utf8');

    // 8. A file left by the retired materializer still carries its marker; the scan must not read
    //    it as a ledger-owned skill.
    mkdirSync(join(skillsDir, 'legacy-copy'), { recursive: true });
    writeFileSync(join(skillsDir, 'legacy-copy', 'SKILL.md'), '---\nname: Legacy Copy\ndescription: Managed before\n---\n<!-- tycho-ledger: k_1@3 -->\n\nBody L\n', 'utf8');

    const registry: SkillRegistryMap = {
      'mounted-skill': { enabled: true, loading: 'resident', project_ids: ['p1'], roles: ['implement'], machine_ids: null },
    };

    const scan = scanSkillDirectory(skillsDir, registry);
    assert.equal(scan.dir, skillsDir);
    assert.equal(scan.skills.length, 3);

    const alpha = scan.skills.find((s) => s.slug === 'alpha-tool')!;
    assert.ok(alpha);
    assert.equal(alpha.id, 'dir-alpha-tool');
    assert.equal(alpha.name, 'Alpha Tool');
    assert.equal(alpha.description, 'Run alpha checks');
    assert.equal(alpha.body, 'Alpha body 中文');
    assert.equal(alpha.bytes, Buffer.byteLength('Alpha body 中文', 'utf8'));
    assert.equal(alpha.sha256.length, 12);
    assert.equal(alpha.rel_path, 'skills/alpha-tool/SKILL.md');
    assert.deepEqual(alpha.binding, DEFAULT_SKILL_BINDING);
    assert.equal(alpha.managed_ledger_id, null);

    // Deterministic sha256 across scans
    const scan2 = scanSkillDirectory(skillsDir, registry);
    assert.equal(scan2.skills.find((s) => s.slug === 'alpha-tool')!.sha256, alpha.sha256);

    const mounted = scan.skills.find((s) => s.slug === 'mounted-skill')!;
    assert.ok(mounted);
    assert.equal(mounted.id, 'dir-mounted-skill');
    assert.equal(mounted.name, 'Mounted Skill');
    assert.equal(mounted.body, 'Mounted body');
    assert.deepEqual(mounted.binding, registry['mounted-skill']);

    const legacy = scan.skills.find((s) => s.slug === 'legacy-copy')!;
    assert.equal(legacy.managed_ledger_id, null, 'the marker is ordinary body text now');
    assert.match(legacy.body, /tycho-ledger: k_1@3/);

    // Check ignored reasons
    const ignoredMap = new Map(scan.ignored.map((item) => [item.name, item.reason]));
    assert.equal(ignoredMap.get('broken-link'), '链接目标不存在或无法读取');
    assert.equal(ignoredMap.get('tycho'), '目录内缺少 SKILL.md（已忽略）');
    assert.equal(ignoredMap.get('stray.md'), '非标准技能目录（需为 <技能名>/SKILL.md）');
    assert.ok(ignoredMap.get('huge-skill')?.includes('256 KiB'));
    assert.equal(ignoredMap.has('notes.txt'), false);
    assert.equal(ignoredMap.has('.trash'), false);
  });
});

describe('registry validation & applicableDirectorySkills', () => {
  test('parseSkillRegistry tolerates malformed inputs and normalizes entries', () => {
    assert.deepEqual(parseSkillRegistry(null), {});
    assert.deepEqual(parseSkillRegistry(undefined), {});
    assert.deepEqual(parseSkillRegistry(['bad']), {});

    const parsed = parseSkillRegistry({
      good: { enabled: false, loading: 'resident', project_ids: ['p2', 'p1', 'p2'], roles: ['review', 'implement', 'review'] },
      partial: { enabled: 'not-bool', loading: 'unknown', project_ids: [], roles: null },
      '../escape': { enabled: true, loading: 'on_demand', project_ids: null, roles: [] },
      badVal: 'string',
    });
    assert.deepEqual(parsed.good, { enabled: false, loading: 'resident', project_ids: ['p1', 'p2'], roles: ['implement', 'review'], machine_ids: null });
    assert.deepEqual(parsed.partial, DEFAULT_SKILL_BINDING);
    assert.equal(Object.hasOwn(parsed, '../escape'), false);
    assert.equal(Object.hasOwn(parsed, 'badVal'), false);
  });

  test('validateSkillBinding validates fields, deduplicates IDs, and throws InputError on invalid input', () => {
    const projects = ['p1', 'p2'];
    const machines = ['work-pc', 'home-linux'];

    const valid = validateSkillBinding(
      { enabled: true, loading: 'resident', project_ids: ['p2', 'p1', 'p2'], machine_ids: ['work-pc', 'work-pc'] },
      projects,
      machines,
    );
    assert.deepEqual(valid, { enabled: true, loading: 'resident', project_ids: ['p1', 'p2'], roles: [], machine_ids: ['work-pc'] });

    const validGlobal = validateSkillBinding(
      { enabled: false, loading: 'on_demand', project_ids: null, roles: [] },
      projects,
      machines,
    );
    assert.deepEqual(validGlobal, { enabled: false, loading: 'on_demand', project_ids: null, roles: [], machine_ids: null });

    assert.throws(() => validateSkillBinding(null, projects, machines), InputError);
    assert.throws(() => validateSkillBinding({ enabled: 'yes', loading: 'on_demand', project_ids: null, roles: [] }, projects, machines), InputError);
    assert.throws(() => validateSkillBinding({ enabled: true, loading: 'eager', project_ids: null, roles: [] }, projects, machines), InputError);
    assert.throws(() => validateSkillBinding({ enabled: true, loading: 'on_demand', project_ids: [], roles: [] }, projects, machines), InputError);
    assert.throws(() => validateSkillBinding({ enabled: true, loading: 'on_demand', project_ids: ['p999'], roles: [] }, projects, machines), InputError);
    assert.throws(() => validateSkillBinding({ enabled: true, loading: 'on_demand', project_ids: null, roles: ['unknown-role'] }, projects, machines), InputError);
    assert.throws(() => validateSkillBinding({ enabled: true, loading: 'on_demand', project_ids: null, roles: [], machine_ids: [] }, projects, machines), InputError);
    assert.throws(() => validateSkillBinding({ enabled: true, loading: 'on_demand', project_ids: null, roles: [], machine_ids: ['missing-box'] }, projects, machines), InputError);
  });

  test('applicableDirectorySkills filters by scope and enabled, sorts deterministically, and tracks content edits via revision', (t) => {
    const root = makeTempDir(t);
    const skillsDir = join(root, 'skills');
    const writeSkill = (slug: string, content: string) => {
      mkdirSync(join(skillsDir, slug), { recursive: true });
      writeFileSync(join(skillsDir, slug, 'SKILL.md'), content, 'utf8');
    };

    writeSkill('global-any', '---\nname: Global Any\ndescription: Always\n---\nBody G1\n');
    writeSkill('global-review', '---\nname: Global Review\ndescription: For review\n---\nBody G2\n');
    writeSkill('proj-any', '---\nname: Proj Any\ndescription: For p1\n---\nBody P1\n');
    writeSkill('proj-impl', '---\nname: Proj Impl\ndescription: For p1 impl\n---\nBody P2\n');
    writeSkill('disabled-one', '---\nname: Disabled\ndescription: Off\n---\nBody D\n');
    // The ownership marker means nothing now: a file that carries it is a skill like any other.
    writeSkill('legacy-copy', '---\nname: Legacy Copy\ndescription: Managed before\n---\n<!-- tycho-ledger: k_1@3 -->\n\nBody L\n');

    const registry: SkillRegistryMap = {
      'global-review': { enabled: true, loading: 'resident', project_ids: null, roles: ['review'], machine_ids: null },
      'proj-any': { enabled: true, loading: 'on_demand', project_ids: ['p1'], roles: [], machine_ids: null },
      'proj-impl': { enabled: true, loading: 'resident', project_ids: ['p1'], roles: ['implement'], machine_ids: ['work-pc'] },
      'disabled-one': { enabled: false, loading: 'on_demand', project_ids: null, roles: [], machine_ids: null },
    };

    const idsOf = (skills: readonly DirectorySkill[]) => skills.map((each) => each.id);
    const loadingOf = (skills: readonly DirectorySkill[], id: string) => skills.find((each) => each.id === id)!.binding.loading;

    // Legacy role metadata does not narrow effective project or machine scope.
    const work = applicableDirectorySkills(skillsDir, registry, 'p1', 'work-pc');
    assert.deepEqual(
      idsOf(work),
      ['dir-global-any', 'dir-global-review', 'dir-legacy-copy', 'dir-proj-any', 'dir-proj-impl'],
    );
    assert.equal(loadingOf(work, 'dir-global-any'), 'on_demand');
    assert.equal(loadingOf(work, 'dir-proj-impl'), 'resident');

    assert.deepEqual(idsOf(applicableDirectorySkills(skillsDir, registry, 'p1', 'home-linux')),
      ['dir-global-any', 'dir-global-review', 'dir-legacy-copy', 'dir-proj-any']);
    const otherProject = applicableDirectorySkills(skillsDir, registry, 'p2', 'work-pc');
    assert.deepEqual(
      idsOf(otherProject),
      ['dir-global-any', 'dir-global-review', 'dir-legacy-copy'],
    );

    const globalOnly = applicableDirectorySkills(skillsDir, registry, null, null);
    assert.deepEqual(idsOf(globalOnly), ['dir-global-any', 'dir-global-review', 'dir-legacy-copy']);

    // Revision is deterministic while unchanged, and changes when SKILL.md is edited on disk
    const revBefore = revisionForDirectorySkill(work[0]!.sha256, work[0]!.binding.loading);
    assert.ok(Number.isInteger(revBefore) && revBefore > 0);
    const again = applicableDirectorySkills(skillsDir, registry, 'p1', 'work-pc')[0]!;
    assert.equal(revisionForDirectorySkill(again.sha256, again.binding.loading), revBefore);

    writeSkill('global-any', '---\nname: Global Any\ndescription: Always\n---\nBody G1 updated!\n');
    const revAfter = (() => {
      const each = applicableDirectorySkills(skillsDir, registry, 'p1', 'work-pc')[0]!;
      return revisionForDirectorySkill(each.sha256, each.binding.loading);
    })();
    assert.notEqual(revAfter, revBefore);
    assert.equal(revisionFromHash('0000000abcdef'), 1);
  });
});

describe('slugForLedgerEntry', () => {
  test('handles ASCII, Chinese titles, and Windows reserved names', () => {
    assert.equal(slugForLedgerEntry('Deploy Production Checklist', '01JXYZ987654'), 'deploy-production-checklist');
    assert.equal(slugForLedgerEntry('发布流程核对', '01JXYZ987654'), 'tycho-k-987654');
    assert.equal(slugForLedgerEntry('CON', '01JXYZ987654'), 'tycho-k-987654');
  });
});

describe('fitSkillsForRound diagnostics', () => {
  test('reports what each skill of the scope became and the bytes it cost', () => {
    const residentGlobal = directorySkill({
      slug: 'core-rules',
      name: '全局规范',
      description: '每轮遵守',
      body: '所有改动必须附带测试。',
      binding: { ...DEFAULT_SKILL_BINDING, loading: 'resident' },
    });
    const onDemandProject = directorySkill({
      slug: 'db-migrate',
      name: '数据库迁移',
      description: '改 schema 时',
      body: '迁移脚本必须向前兼容。',
      binding: { ...DEFAULT_SKILL_BINDING, loading: 'on_demand', project_ids: ['p1'] },
    });
    const named = directorySkill({
      slug: 'named-one',
      name: '被点名的技能',
      description: '构建前',
      body: '## 按什么顺序\n1. npm run typecheck',
      binding: { ...DEFAULT_SKILL_BINDING, loading: 'on_demand' },
    });
    const entries = [residentGlobal, onDemandProject, named];
    const namedIds = ['dir-named-one'];
    const fitted = fitSkillsForRound({
      entries, projectName: 'Tycho', named: namedIds, limits: DEFAULT_WIKI_LIMITS, diagnostics: true,
    });
    const modeOf = new Map(fitted.diagnostics!.entries.map((entry) => [entry.id, entry.effective_mode]));
    assert.equal(modeOf.get('dir-core-rules'), 'resident');
    assert.equal(modeOf.get('dir-named-one'), 'resident', '点名后正文进说明');
    assert.equal(modeOf.get('dir-db-migrate'), 'snapshot_file', '按需且没人点名时正文随快照送出');

    // Single source of truth: the report's bytes are the sections and files a round is handed.
    assert.equal(fitted.diagnostics!.brief_bytes, Buffer.byteLength(fitted.sections, 'utf8'));
    assert.equal(fitted.diagnostics!.brief_limit_bytes, DEFAULT_WIKI_LIMITS.briefBytes);
    assert.equal(fitted.diagnostics!.snapshot_bytes, fitted.files.reduce((sum, file) => sum + Buffer.byteLength(file.text, 'utf8'), 0));
    assert.ok(fitted.diagnostics!.snapshot_bytes > 0);
    assert.equal(fitted.diagnostics!.snapshot_limit_bytes, DEFAULT_WIKI_LIMITS.snapshotBytes);

    // A round never asks for the report: the snapshot records what was delivered.
    assert.equal(fitSkillsForRound({ entries, projectName: 'Tycho', named: namedIds, limits: DEFAULT_WIKI_LIMITS }).diagnostics, undefined);

    // A body over the per-entry cap is clipped, and says so with the bytes it had and has.
    const big = directorySkill({ slug: 'big', name: '大技能', body: 'x'.repeat(500), binding: { ...DEFAULT_SKILL_BINDING, loading: 'resident' } });
    const clipped = fitSkillsForRound({ entries: [big], projectName: 'Tycho', limits: { ...DEFAULT_WIKI_LIMITS, entryBytes: 64 }, diagnostics: true });
    assert.equal(clipped.diagnostics!.entries[0]!.effective_mode, 'clipped');
    assert.equal(clipped.diagnostics!.entries[0]!.raw_bytes, 500);
    assert.ok(clipped.diagnostics!.entries[0]!.fitted_bytes < 500);

    // A skill the machine already mirrors is named, not copied.
    const deploy = directorySkill({ slug: 'deploy', name: '部署', binding: { ...DEFAULT_SKILL_BINDING, loading: 'on_demand' } });
    const synced = fitSkillsForRound({
      entries: [deploy], projectName: 'Tycho', named: ['dir-deploy'], nativeSyncedIds: new Set(['dir-deploy']),
      limits: DEFAULT_WIKI_LIMITS, diagnostics: true,
    });
    assert.equal(synced.diagnostics!.entries[0]!.effective_mode, 'native_synced');
    assert.equal(synced.diagnostics!.snapshot_bytes, 0);

    // A tight brief folds a resident body to a catalog line, and a tight snapshot leaves the rest
    // as catalog lines whose text is not attached.
    const tight = fitSkillsForRound({
      entries, projectName: 'Tycho', named: [], limits: { ...DEFAULT_WIKI_LIMITS, briefBytes: 60, snapshotBytes: 1 }, diagnostics: true,
    });
    const tightModeOf = new Map(tight.diagnostics!.entries.map((entry) => [entry.id, entry]));
    assert.equal(tightModeOf.get('dir-core-rules')!.effective_mode, 'folded_to_catalog');
    assert.equal(tightModeOf.get('dir-db-migrate')!.effective_mode, 'catalog');
    assert.match(tightModeOf.get('dir-db-migrate')!.reason ?? '', /快照预算不够/);
    assert.equal(tight.files.length, 0, '快照放不下的正文不假装写了文件');
  });

  test('a scope with no skill still reports its empty fitting', () => {
    const fitted = fitSkillsForRound({ entries: [], projectName: 'Tycho', limits: DEFAULT_WIKI_LIMITS, diagnostics: true });
    assert.deepEqual(fitted.diagnostics, {
      brief_bytes: 0, brief_limit_bytes: DEFAULT_WIKI_LIMITS.briefBytes,
      snapshot_bytes: 0, snapshot_limit_bytes: DEFAULT_WIKI_LIMITS.snapshotBytes, entries: [],
    });
  });
});

describe('one round\u2019s skills', () => {
  const limits = DEFAULT_WIKI_LIMITS;
  const resident = (overrides: Partial<DirectorySkill> & Pick<DirectorySkill, 'slug'>): DirectorySkill =>
    directorySkill({ ...overrides, binding: { ...DEFAULT_SKILL_BINDING, loading: 'resident', ...overrides.binding, project_ids: overrides.binding?.project_ids ?? null } });

  test('names an on-demand skill the machine already mirrors in one line, and still gives a resident one its text', () => {
    const held: DirectorySkill = directorySkill({ slug: 'deploy', name: '部署' });
    const rule = resident({ slug: 'core-rules', name: '全局规范', body: '所有改动必须附带测试。' });
    const sections = skillSections([rule, held], 'Tycho', ['dir-deploy'], { nativeSyncedIds: new Set(['dir-core-rules', 'dir-deploy']) });

    assert.match(sections, /## 全局技能/);
    assert.match(sections, /所有改动必须附带测试。/, '常驻技能的正文每轮都要在说明里');
    assert.match(sections, /## 指定技能/);
    assert.match(sections, /本技能已同步至本机执行器技能目录，请直接按原生技能调用并遵循。/);
    assert.doesNotMatch(sections, /### 部署/, '点名且本机已有：不再贴一遍正文');
    assert.doesNotMatch(sections, /## 技能/, '本机已有的按需技能不再重复列目录');

    // Folded by budget: it keeps its own binding's citation, and becomes a catalog line.
    const folded = skillSections([rule], 'Tycho', [], { foldedIds: new Set(['dir-core-rules']) });
    assert.match(folded, /## 技能/);
    assert.doesNotMatch(folded, /## 全局技能/);
    assert.match(folded, new RegExp(`dir-core-rules@${revisionForDirectorySkill(rule.sha256, 'resident')}）`));
  });

  test('reports a Task-named skill the scope does not hold, and carries the ones it does', () => {
    const deploy = directorySkill({ slug: 'deploy', name: '部署' });
    const migrate = directorySkill({ slug: 'migrate', name: '迁移' });
    const fitted = fitSkillsForRound({ entries: [deploy, migrate], projectName: 'Tycho', named: ['dir-deploy', 'dir-gone'], limits });
    assert.deepEqual(fitted.missing, ['dir-gone']);
    // The named one comes as its text; the one nobody named as a catalog line the snapshot backs.
    assert.match(fitted.sections, /## 指定技能/);
    assert.match(fitted.sections, /dir-deploy@\d+/);
    assert.match(fitted.sections, /正文：本文件同目录的 `skills\/migrate\/SKILL\.md`/);
    assert.deepEqual(fitted.files.map(({ path }) => path), ['skills/migrate/SKILL.md']);

    // A scope that holds nothing says the named ones are missing, and carries nothing else.
    const empty = fitSkillsForRound({ entries: [], projectName: 'Tycho', named: ['dir-gone'], limits });
    assert.deepEqual(empty, { sections: '', files: [], missing: ['dir-gone'] });
  });

  test('does not copy a skill the target machine holds natively', () => {
    const deploy = directorySkill({ slug: 'deploy', name: '部署' });
    const synced = new Set(['dir-deploy']);
    const listed = fitSkillsForRound({ entries: [deploy], projectName: 'Tycho', limits, nativeSyncedIds: synced });
    assert.deepEqual(listed.files, []);
    assert.doesNotMatch(listed.sections, /## 技能/);

    const named = fitSkillsForRound({ entries: [deploy], projectName: 'Tycho', named: ['dir-deploy'], limits, nativeSyncedIds: synced });
    assert.match(named.sections, /请直接按原生技能调用并遵循/);
    assert.deepEqual(named.files, [], '机器上已有，就不重复拷贝全文到快照');
  });

  test('cuts a single body over the per-body cap and says who cut it', () => {
    const big = directorySkill({ slug: 'big', name: '很大的技能', body: '甲'.repeat(400) });
    const fitted = fitSkillsForRound({ entries: [big], projectName: 'Tycho', limits: { ...limits, entryBytes: 100 } });
    assert.match(fitted.sections, /dir-big@\d+ 正文超出单条上限，已由 Tycho 截断/);
    assert.match(fitted.files[0]!.text, /…（Tycho 已截断）/);
    assert.ok(utf8(fitted.files[0]!.text) < 400, '落成快照的正文也按单条上限裁');
  });

  test('folds the longest resident body when the brief does not fit, and still carries it as a file', () => {
    const long = resident({ slug: 'long', name: '长技能', sha256: 'aaaaaaa123456', body: `# 长技能\n\n${'LONG_STEPS'.repeat(400)}\n` });
    const short = resident({ slug: 'short', name: '短技能', sha256: 'bbbbbbb123456', body: '# 短技能\n\nSHORT_STEPS\n' });
    const fitted = fitSkillsForRound({ entries: [long, short], projectName: 'Tycho', limits: { ...limits, briefBytes: 600 } });

    assert.match(fitted.sections, /常驻技能超出说明上限，已将 dir-long@\d+ 转为按需目录/);
    assert.match(fitted.sections, /SHORT_STEPS/, '还放得下的常驻技能照旧给全文');
    assert.ok(utf8(fitted.sections) <= 600, '说明不超过一个预算');
    assert.deepEqual(fitted.files.map(({ path }) => path), ['skills/long/SKILL.md']);
    assert.match(fitted.files[0]!.text, /LONG_STEPS/);
    assert.deepEqual(fitted.missing, []);
  });

  test('leaves out a text the snapshot budget cannot hold, and its catalog line says so', () => {
    const skill = directorySkill({ slug: 'on-demand', name: '按需技能' });
    const fitted = fitSkillsForRound({ entries: [skill], projectName: 'Tycho', limits: { ...limits, snapshotBytes: 1 } });
    assert.deepEqual(fitted.files, []);
    assert.match(fitted.sections, /快照体积受限，正文未附带/);
    assert.doesNotMatch(fitted.sections, /正文：本文件同目录/, '不留指不到文件的目录行');
  });

  test('renders the Router\u2019s catalog of what a project may name', () => {
    const global = directorySkill({ slug: 'core-rules', name: '全局规范', description: '每轮遵守' });
    const mine = directorySkill({
      slug: 'db-migrate', name: '数据库迁移', description: '改 schema 时',
      binding: { ...DEFAULT_SKILL_BINDING, loading: 'resident', project_ids: ['p1'], machine_ids: ['work-pc'] },
    });
    const catalog = routerSkillsCatalog([mine, global]);
    assert.match(catalog, /^\[tycho 技能\] 技能目录（建任务用 skill_ids 点名；正文随这一轮发给执行器）：/);
    assert.match(catalog, /\n- 数据库迁移（dir-db-migrate@\d+，常驻，每轮全文进说明）：改 schema 时 \[仅限机器: work-pc\]$/m);
    assert.match(catalog, /\n- 全局规范（dir-core-rules@\d+，按需，点名后进说明）：每轮遵守$/m);
    assert.equal(routerSkillsCatalog([]), '');
  });
});
