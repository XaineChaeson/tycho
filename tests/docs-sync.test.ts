// Guards reader-facing terminology, routes and the byte budget for repository instructions.
import './guard.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { checkAgentInstructions, checkChangedSurfaces, checkContracts, checkGuideRetiredSwitch, checkLibraryGuide, checkReadmeDefaults, checkRoutes, checkTerms, isUserDoc } from '../scripts/check-docs-sync.ts';

test('all current reader entry points, nested READMEs and Pages templates are checked', () => {
  for (const file of ['README.zh-CN.md', 'desktop/README.md', 'tests/fixtures/x/README.md',
    'docs/design/console.md', 'docs/deploy.md', 'docs/notes/next.md', 'CHANGELOG.md',
    'CONTRIBUTING.md', 'docs/guide/architecture.md', 'scripts/gen-demo-bundle.ts', 'site/src/pages/[lang]/index.astro']) {
    assert.ok(isUserDoc(file), file);
  }
  assert.equal(isUserDoc('service/ledger.ts'), false);
});

test('retired terms fail with a location, legitimate current terms and ordinary English pass', () => {
  for (const text of ['45° PCB 派发蓝图', 'dispatch blueprint', '9 套皮肤', '职能管理页', '四个工种',
    '`operate`', 'execute → decide', 'operate, execute and decide', 'dispatch.order.operate',
    '`/roles`', '`/api/roles`', '只读探针', 'read-only worker sandbox',
    '`curate_knowledge`', '`propose_learning`', '`propose_wiki_update`', '`list_project_refs`',
    '`read_project_ref`', '`get_working_context`', '`search_library`', '`read_library`',
    '`knowledge_client`', 'knowledge.externalEntry', '机器上的 global-entry 投影', '`cross_project_ref`',
    '`task_contract`', '`create_task_contract`', '`list_task_contracts`', '`deliver_task_contract`',
    '`block_task_contract`', '`clarify_task_contract`', '`project_messaging_policy`', '`#/settings/project-messaging`']) {
    assert.match(checkTerms('README.md', 'Title\n' + text).join('\n'), /README\.md:2:/, text);
  }
  assert.deepEqual(checkTerms('README.md', 'Execute the command to decide. `standard` / `light`, read-only diagnostics, ARIA role. `message_project` sends directly. `list_wiki` / `search_wiki` / `read_wiki` / `write_wiki`.'), []);
});

// The failure this guards: a reader is still taught that a Wiki write waits in a proposal queue, that
// a directory write policy or an auto-push switch governs it, or that a grant has to be allowed to
// propose. One active doc and one source-of-truth string must fail, and the evolution column may keep
// quoting what v65 did.
test('the retired Wiki approval track fails in an active doc and in a source-of-truth string, history stays exempt', () => {
  const active = [
    '写入按目录写策略决定：命中 `auto_commit` 即提交，设为 `propose` 的目录进审批队列。',
    '项目授权开启 `can_propose` 后可提交修订。',
    '`wiki_proposal` 表保存还没有落地的写入。',
    'CREATE TABLE IF NOT EXISTS wiki_proposal (id TEXT PRIMARY KEY);',
    '`default_write_policy` 与 `write_rules_json` 决定写策略。',
    '绑定远端并开启 `auto_push` 后自动推送。',
    'v64 的 `read_all_rooms` 是跨项目房间按需只读的开关。',
    '`tycho wiki proposals` / `tycho wiki approve` 是过渡命令。',
  ];
  for (const line of active) {
    assert.ok(checkTerms('README.zh-CN.md', 'Title\n' + line).length, line);
    assert.ok(checkTerms('site/src/pages/[lang]/index.astro', 'Title\n' + line).length, line);
  }
  const history = '<!-- historical -->\n' + active.join('\n') + '\n<!-- /historical -->';
  assert.deepEqual(checkTerms('docs/guide/operations.md', history), []);
  const note = 'docs/notes/2026-12-03-wiki-unification.md';
  assert.deepEqual(checkTerms(note, '---\nhistorical: true\n---\n`wiki_proposal` 与 `default_write_policy`'), []);
});

test('history is exempt only at its declared location, with balanced markers', () => {
  const note = 'docs/notes/2026-12-03-role-retirement.md';
  const front = '---\nhistorical: true\n---\n';
  assert.deepEqual(checkTerms(note, front + '职能管理页'), []);
  assert.deepEqual(checkTerms('docs/notes/2026-12-03-wiki-unification.md', front + '`curate_knowledge`'), []);
  for (const [file, content] of [['docs/design/console.md', front + '职能管理页'],
    ['docs/notes/2026-12-03-wiki-unification.md', '`curate_knowledge`'],
    [note, '职能管理页'], [note, '---\nhistorical: true\n职能管理页']]) {
    assert.ok(checkTerms(file!, content!).length);
  }
  const history = '<!-- historical -->\nold `decide` tier\n<!-- /historical -->';
  assert.deepEqual(checkTerms('CHANGELOG.md', history), []);
  assert.match(checkTerms('CHANGELOG.md', history + '\nPCB').join(), /:4:/);
  for (const bad of ['<!-- historical -->', '<!-- /historical -->', '<!-- historical -->\n' + history]) {
    assert.ok(checkTerms('CHANGELOG.md', bad).length);
  }
});

test('Console URLs match implemented routes and agent tabs, including required parameters', () => {
  const routes = ['/', '/dispatch', '/agents/:id/:tab?', '/projects/:id/*', '/task/:id'];
  const tabs = ['chat', 'work', 'files', 'wiki', 'settings'];
  const check = (value: string) => checkRoutes('README.md', value, routes, tabs);
  for (const line of ['`/dispatch?status=running`', '[agent](#/agents/123/files)', '[project](#/projects/123/collaboration)', '`/api/tasks`', '`/task/:id`']) assert.deepEqual(check(line), []);
  for (const line of ['`/task`', '[x](#/missing)', '`/roles`', '`/agents/a/budget`', '`/projects/a/budget`', '[x](#/api/tasks)']) assert.ok(check(line).length, line);
});

test('each public change surface requires both READMEs and an applicable live Pages source', () => {
  const roots = ['README.md', 'README.zh-CN.md'];
  for (const [code, key] of [['console/src/v1/shell.tsx', 'how/clients'],
    ['service/library.ts', 'explain/memory'], ['install/install.sh', 'tutorial/first-run']]) {
    const docs = ['en', 'zh'].map(lang => 'site/src/content/docs/' + lang + '/' + key + '.md');
    assert.ok(checkChangedSurfaces([code!, ...roots, docs[0]!]).length);
    assert.ok(checkChangedSurfaces([code!, roots[0]!, ...docs]).length);
    assert.deepEqual(checkChangedSurfaces([code!, ...roots, ...docs]), []);
    assert.ok(checkChangedSurfaces([code!, ...roots, ...docs], [...roots]).length);
  }
  assert.deepEqual(checkChangedSurfaces(['console/src/v1/__tests__/shell.test.tsx', 'tests/ledger.test.ts']), []);
  assert.ok(checkChangedSurfaces(['service/library.ts', 'install/install.sh', ...roots, 'docs/guide/knowledge-and-skills.md']).length);
});

test('unknown tiers, wrong defaults and incorrect MCP grants fail independently', () => {
  const budget = '| Set a budget | Tasks default to `standard`. Choose `light`. |';
  const doc = budget + '\nCross-executor review is off by default.';
  const check = (source: string) => checkReadmeDefaults('README.md', source, 'standard', false);
  assert.deepEqual(check(doc), []);
  assert.ok(check(doc.replace('`light`', '`extra`')).length);
  assert.ok(check(doc.replace('default to `standard`', 'default to `light` or `standard`')).length);
  assert.ok(check(doc.replace('off by default', 'on by default')).length);

  const row = '| `read_library` | Reads an entry | `read` |';
  const tools = ['read_library:read'];
  assert.deepEqual(checkLibraryGuide(row, tools), []);
  for (const drift of ['', row.replace('`read`', '`propose`'), row.replace('read_library', 'unknown_tool')]) {
    assert.ok(checkLibraryGuide(drift, tools).length);
  }
});

test('published navigation, tier defaults, and MCP grants agree with source and a new task', () => {
  assert.deepEqual(checkContracts(), []);
});

// The failure this guards: the reader-facing guide still promising the owner a Wiki approval queue
// after the direct-write cutover, or that a project has to switch something on before it may read
// another room, when that reach is the ordinary one now. History keeps the ledger column and what
// v64 did; only the guide's own promise is scanned.
test('the knowledge guide cannot teach the retired Wiki approval flow or cross-room switch', () => {
  assert.deepEqual(checkGuideRetiredSwitch('| `read_wiki` | 常规回合可按需读本库任意页面 | `read` |'), []);
  assert.deepEqual(checkGuideRetiredSwitch('一次写入先过四道硬护栏，再成为一次 Git 提交；配了远端的库自动非强制推送并核验远端 ref。'), []);
  for (const gone of ['开启 `read_all_rooms` 后', '跨项目房间按需只读是另一个独立勾选', '跨房间只读',
    '修订提议', '待审批的修订', '在「修订提案」页一次「全部通过」',
    'a pending Wiki proposal waits for approval', 'the owner approves the revision'])
    assert.ok(checkGuideRetiredSwitch(gone).length, gone);
});

test('repository instructions fit the byte budget, including multibyte text', () => {
  const boundary = '文'.repeat(8666) + 'ab';
  assert.deepEqual(checkAgentInstructions(boundary), []);
  assert.match(checkAgentInstructions(boundary + 'c').join(), /AGENTS.md.*26001.*26000/);
});
