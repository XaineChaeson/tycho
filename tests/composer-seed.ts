// What the console's chat box needs to have something to offer: the skills, knowledge, Wiki
// pages and project files the `/` and `@` menus list. It is written as the owner's own changes,
// so each one takes effect at once and leaves no gate Task behind (knowledge-and-skills.md §2),
// and it is additive: the smoke suite's own fixtures are untouched.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { Ctx, Ledger } from '../service/ledger.ts';
import type { Proposer } from '../service/knowledge.ts';
import { writeProjectFileBytes } from '../service/project-files.ts';
import { COMPOSER_FIXTURE } from './composer-fixture.ts';

const OWNER: Ctx = { actor: 'console' };
const OWNER_SAYS: Proposer = { source: 'console', by: 'console', client: 'console', writers: [] };
const WHY = { when: '什么时候用', changes: '改了什么', generalizes: '依据和边界' };
const EVIDENCE = [{ source: 'file', location: 'console/README.md', excerpt: '控制台的引用补全。' }] as const;

// A 1×1 PNG: small, and the real magic bytes, so the menu shows it as an image rather than
// refusing it.
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==',
  'base64',
);

// What the seed managed to lay down, so the browser spec can say so rather than quietly assert
// nothing. The Wiki part needs `git` on PATH: a vault is indexed out of a real repository, and
// there is no second way to make one. The perf part is opt-in (`TYCHO_COMPOSER_PERF=1`) because
// two hundred entries cost every other stage run that does not look for them.
export interface ComposerSeedResult {
  wiki: boolean;
  wikiProblem?: string;
  perf: boolean;
}

export function seedComposerFixture(ledger: Ledger, { dataDir, projectId }: { dataDir: string; projectId: string }): ComposerSeedResult {
  const publish = (fields: { kind?: 'skill'; title: string; when_to_use: string; body: string; project_ids: string[] | null }): void => {
    ledger.propose({
      ...(fields.kind === undefined ? {} : { kind: fields.kind }),
      outputs: [{
        title: fields.title,
        when_to_use: fields.when_to_use,
        body: fields.body,
        project_ids: fields.project_ids,
        loading: 'on_demand',
        roles: [],
      }],
      why: WHY,
      evidence: [...EVIDENCE],
    }, { ...OWNER_SAYS }, OWNER);
  };

  publish({
    kind: 'skill',
    title: COMPOSER_FIXTURE.globalSkill,
    when_to_use: '每一次上线之前，按这份清单把该看的都看一遍。',
    body: '## 步骤\n\n1. 读一遍变更。\n2. 跑一遍检查。\n3. 写下结论和它依据的证据。',
    project_ids: null,
  });
  publish({
    kind: 'skill',
    title: COMPOSER_FIXTURE.projectSkill,
    when_to_use: '改动控制台的样式或布局时，用它把浅色深色和窄屏都过一遍。',
    body: '## 步骤\n\n1. 桌面浅色。\n2. 手机窄屏。\n3. 深色各页截图。',
    project_ids: [projectId],
  });
  publish({
    title: COMPOSER_FIXTURE.globalKnowledge,
    when_to_use: 'deployment guide · 要动到数据库或上线流程时先看这条。',
    body: '发布窗口是每个工作日的 10:00 到 16:00；窗口之外要上线得先问主人。',
    project_ids: null,
  });
  publish({
    title: COMPOSER_FIXTURE.projectKnowledge,
    when_to_use: '改这个项目的接口或数据形状之前先看这条。',
    body: '控制台只读服务端的投影；任何新字段先加在服务端，页面不自己拼。',
    project_ids: [projectId],
  });

  // Enough skills that the `/` menu has to be browsed rather than read at a glance: the review
  // found the list was cut off at six with no way past them.
  for (let index = 1; index <= COMPOSER_FIXTURE.extraSkills; index += 1) {
    publish({
      kind: 'skill',
      title: `${COMPOSER_FIXTURE.skillPrefix} ${String(index).padStart(2, '0')}`,
      when_to_use: `第 ${index} 条只有一句话的说明，窄屏上也要读得出来。`,
      body: `## 步骤\n\n第 ${index} 条。`,
      project_ids: [projectId],
    });
  }

  // Past the service's browse cap: the list a menu gets is truncated, and the two things that
  // make that survivable are "load more" and searching by name. Written in batches because one
  // change carries at most twenty outputs.
  const perf = process.env.TYCHO_COMPOSER_PERF === '1';
  if (perf) {
    for (let at = 0; at < COMPOSER_FIXTURE.perfSkills; at += 20) {
      const outputs = Array.from({ length: Math.min(20, COMPOSER_FIXTURE.perfSkills - at) }, (_unused, offset) => {
        const index = String(at + offset).padStart(3, '0');
        return {
          title: `${COMPOSER_FIXTURE.perfPrefix}-${index}`,
          when_to_use: `第 ${index} 条技能，浏览上限之外就得靠搜。`,
          body: `## 步骤\n\n${index}。`,
          project_ids: [projectId],
          loading: 'on_demand' as const,
          roles: [],
        };
      });
      ledger.propose({ kind: 'skill', outputs, why: WHY, evidence: [...EVIDENCE] }, { ...OWNER_SAYS }, OWNER);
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

  return { ...seedWikiVault(ledger, { dataDir, projectId }), perf };
}

// A Domain Wiki the project is granted: a real repository with one page, indexed through the
// same entry point the console uses. A vault is indexed out of a repository and there is no
// second way to make one, so a host without `git` gets no Wiki group — reported, not guessed at.
function seedWikiVault(ledger: Ledger, { dataDir, projectId }: { dataDir: string; projectId: string }): Omit<ComposerSeedResult, 'perf'> {
  const repo = join(dataDir, 'composer-wiki');
  try {
    mkdirSync(join(repo, 'docs'), { recursive: true });
    const page = join(repo, 'docs', 'deploy.md');
    writeFileSync(page, `---\nid: docs/deploy\ntitle: ${COMPOSER_FIXTURE.wikiPage}\nsummary: deployment guide\nowner: owner\nscope: release\nstatus: active\n---\n# ${COMPOSER_FIXTURE.wikiPage}\n\n上线之前照着做一遍。\n`, 'utf8');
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
    const { vault } = ledger.wiki.createVault({ name: COMPOSER_FIXTURE.wikiVault, repo_path: repo, branch: 'main' }, OWNER);
    ledger.wiki.grantProject(vault.id, { project_id: projectId, can_propose: false, path_prefixes: ['docs/'] }, OWNER);
    return { wiki: true };
  } catch (error) {
    return { wiki: false, wikiProblem: error instanceof Error ? error.message : String(error) };
  }
}
