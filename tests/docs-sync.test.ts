import test from 'node:test';
import assert from 'node:assert/strict';
import { checkChangedSurfaces, checkContracts, checkGuideRetiredSwitch, checkLibraryGuide, checkReadmeDefaults, checkRoutes, checkTerms, isUserDoc } from '../scripts/check-docs-sync.ts';

test('all current reader entry points, nested READMEs and Pages templates are checked', () => {
  for (const file of ['README.zh-CN.md', 'desktop/README.md', 'tests/fixtures/x/README.md',
    'docs/design/console.md', 'docs/deploy.md', 'docs/notes/next.md', 'CHANGELOG.md',
    'CONTRIBUTING.md', 'docs/guide/architecture.md', 'scripts/gen-demo-bundle.ts', 'scripts/build-docs-site.ts']) {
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

test('Console URLs match implemented routes and project tabs, including required parameters', () => {
  const routes = ['/', '/projects/:id/:tab?', '/work', '/task/:id'];
  const tabs = ['collaboration', 'settings'];
  const check = (value: string) => checkRoutes('README.md', value, routes, tabs);
  for (const line of ['`/work?show=ended`', '[project](#/projects/123/collaboration)', '`/api/tasks`', '`/task/:id`']) assert.deepEqual(check(line), []);
  for (const line of ['`/task`', '[x](#/missing)', '`/roles`', '`/projects/a/budget`', '[x](#/api/tasks)']) assert.ok(check(line).length, line);
});

test('each public change surface requires both READMEs and an applicable live Pages source', () => {
  const roots = ['README.md', 'README.zh-CN.md'];
  for (const [code, doc] of [['console/src/components/shell.tsx', 'docs/clients.md'],
    ['service/library.ts', 'docs/guide/knowledge-and-skills.md'], ['install/install.sh', 'docs/guide/quickstart.md']]) {
    assert.ok(checkChangedSurfaces([code!, ...roots]).length);
    assert.ok(checkChangedSurfaces([code!, roots[0]!, doc!]).length);
    assert.deepEqual(checkChangedSurfaces([code!, ...roots, doc!]), []);
    assert.ok(checkChangedSurfaces([code!, ...roots, doc!], [...roots]).length);
  }
  assert.deepEqual(checkChangedSurfaces(['console/src/components/shell.test.tsx', 'tests/ledger.test.ts']), []);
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

// The failure this guards: the reader-facing guide promising the owner still has to switch something
// on before a project may read another room, when that reach is the ordinary one now. History keeps
// the ledger column and what v64 did; only the guide's own promise is scanned.
test('the knowledge guide cannot promise the retired cross-room switch', () => {
  assert.deepEqual(checkGuideRetiredSwitch('| `read_wiki` | 常规回合可按需读本库任意页面 | `read` |'), []);
  for (const gone of ['开启 `read_all_rooms` 后', '跨项目房间按需只读是另一个独立勾选', '跨房间只读'])
    assert.ok(checkGuideRetiredSwitch(gone).length, gone);
});
