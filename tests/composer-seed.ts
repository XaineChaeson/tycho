// What the console's chat box needs to have something to offer: the directory skills, Wiki
// pages, project files and pools the `/` and `@` menus list. Skills live in the host's own skills
// directory with a registry binding, knowledge is a Wiki page, and the seed is additive: the
// smoke suite's own fixtures are untouched.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Ctx, Ledger } from '../service/ledger.ts';
import { writeProjectFileBytes } from '../service/project-files.ts';
import { COMPOSER_FIXTURE } from './composer-fixture.ts';

const OWNER: Ctx = { actor: 'console' };

// A 1×1 PNG: small, and the real magic bytes, so the menu shows it as an image rather than
// refusing it.
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==',
  'base64',
);

// What the seed managed to lay down, so the browser spec can say so rather than quietly assert
// nothing. The Wiki part needs `git` on PATH: a vault is indexed out of a real repository, and
// there is no second way to make one. The perf part is opt-in (`TYCHO_COMPOSER_PERF=1`) because
// two hundred skills cost every other stage run that does not look for them.
export interface ComposerSeedResult {
  wiki: boolean;
  wikiProblem?: string;
  perf: boolean;
}

export async function seedComposerFixture(ledger: Ledger, { dataDir, projectId }: { dataDir: string; projectId: string }): Promise<ComposerSeedResult> {
  const skillsDir = ledger.skillsDirPath() ?? join(dataDir, 'skills');
  const writeSkill = (slug: string, name: string, description: string, projectIds: string[] | null): void => {
    const file = join(skillsDir, slug, 'SKILL.md');
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `---\nname: ${name}\ndescription: ${description}\n---\n\n## 步骤\n\n照做。\n`);
    // The owner's own change, written through the one registry the dispatcher and the menu read.
    ledger.putSkillBinding(slug, { enabled: true, loading: 'on_demand', project_ids: projectIds, roles: [], machine_ids: null }, OWNER);
  };

  writeSkill(
    'release-checklist',
    COMPOSER_FIXTURE.globalSkill,
    '每一次上线之前，按这份清单把该看的都看一遍。',
    null,
  );
  writeSkill(
    'console-visual-regression',
    COMPOSER_FIXTURE.projectSkill,
    '改动控制台的样式或布局时，用它把浅色深色和窄屏都过一遍。',
    [projectId],
  );

  // Enough skills that the `/` menu has to be browsed rather than read at a glance: the review
  // found the list was cut off at six with no way past them.
  for (let index = 1; index <= COMPOSER_FIXTURE.extraSkills; index += 1) {
    const serial = String(index).padStart(2, '0');
    writeSkill(
      `routine-check-${serial}`,
      `${COMPOSER_FIXTURE.skillPrefix} ${serial}`,
      `第 ${index} 条只有一句话的说明，窄屏上也要读得出来。`,
      [projectId],
    );
  }

  // Past the service's browse cap: the list a menu gets is truncated, and the two things that
  // make that survivable are "load more" and searching by name.
  const perf = process.env.TYCHO_COMPOSER_PERF === '1';
  if (perf) {
    for (let index = 0; index < COMPOSER_FIXTURE.perfSkills; index += 1) {
      const serial = String(index).padStart(3, '0');
      writeSkill(
        `${COMPOSER_FIXTURE.perfPrefix}-${serial}`,
        `${COMPOSER_FIXTURE.perfPrefix}-${serial}`,
        `第 ${serial} 条技能，浏览上限之外就得靠搜。`,
        [projectId],
      );
    }
  }

  const file = (name: string, mime: string, bytes: Buffer, summary: string): void => {
    const row = ledger.createProjectFile({
      projectId,
      name,
      mime,
      size: bytes.byteLength,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      kind: 'doc',
      origin: 'owner',
      summary,
    });
    writeProjectFileBytes(dataDir, projectId, row.id, bytes);
  };

  file(COMPOSER_FIXTURE.docFile, 'text/markdown', Buffer.from('# 设计说明\n\n控制台的视觉变量都在 index.css 一处。\n', 'utf8'), '控制台的设计变量');
  file(COMPOSER_FIXTURE.imageFile, 'image/png', PNG, '控制台封面');

  ledger.nodePools?.createPool({
    id: 'pool-smoke',
    name: '弹性池 kr',
    description: '临时算力：按需开机器，做完就销毁。',
    project_ids: [projectId],
    max_nodes: 2,
  }, OWNER);

  return { ...await seedWikiVault(ledger, { dataDir, projectId }), perf };
}

// A Domain Wiki the project is granted: a real repository with the shared release page, the
// project's own interface note and the release manual, indexed through the same entry point the
// console uses. A vault is indexed out of a repository and there is no second way to make one, so
// a host without `git` gets no Wiki group — reported, not guessed at.
async function seedWikiVault(ledger: Ledger, { dataDir, projectId }: { dataDir: string; projectId: string }): Promise<Omit<ComposerSeedResult, 'perf'>> {
  const repo = join(dataDir, 'composer-wiki');
  const page = (path: string, title: string, summary: string, body: string, loading: 'resident' | 'on_demand' = 'on_demand'): void => {
    const full = join(repo, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, `---\nid: ${path.replace(/\.md$/, '')}\ntitle: ${title}\nsummary: ${summary}\nowner: owner\nscope: release\nstatus: active\nloading: ${loading}\n---\n# ${title}\n\n${body}\n`, 'utf8');
  };
  try {
    // One page of each loading: the menu says which pages ride whole and which are read on
    // demand, and a fixture with only one of the two could not show that it tells them apart.
    page('docs/deploy.md', COMPOSER_FIXTURE.wikiPage, 'deployment guide', '上线之前照着做一遍。', 'resident');
    page('global/release-window.md', COMPOSER_FIXTURE.globalKnowledge, '每次上线都适用', '发布窗口是每个工作日的 10:00 到 16:00。');
    page(`projects/${projectId}/console-api.md`, COMPOSER_FIXTURE.projectKnowledge, '这个项目的接口约定', '控制台只读服务端的投影。');
    const git = (...args: string[]): void => {
      execFileSync('git', ['-C', repo, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    };
    git('init', '-b', 'main');
    git('config', 'user.name', 'Tycho Smoke');
    git('config', 'user.email', 'smoke@test.local');
    git('add', '.');
    git('commit', '-m', 'composer seed');
  } catch (error) {
    return { wiki: false, wikiProblem: error instanceof Error ? error.message : String(error) };
  }
  try {
    const { vault } = await ledger.wiki.createVault({ name: COMPOSER_FIXTURE.wikiVault, repo_path: repo, branch: 'main' }, OWNER);
    await ledger.wiki.grantProject(vault.id, { project_id: projectId, can_propose: false, path_prefixes: ['docs/', 'global/', `projects/${projectId}/`] }, OWNER);
    return { wiki: true };
  } catch (error) {
    return { wiki: false, wikiProblem: error instanceof Error ? error.message : String(error) };
  }
}
