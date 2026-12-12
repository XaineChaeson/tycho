// Guards against raising a legacy ceiling, exempting new source, hiding a facade cycle, or leaving a setting unused or defined twice.
import './guard.ts';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { API } from 'typescript/unstable/sync';
import { test } from 'node:test';
import { checkSettingConsumers, checkBaselineChange, checkSloc, checkSplitCycles, runtimeImports, sourceSloc, checkOrchestrationExecutorBranches } from '../scripts/check-architecture.ts';

test('800 SLOC is inclusive and legacy ceilings must follow reductions', () => {
  const baseline = { 'node/old.ts': 901 };
  assert.deepEqual(checkSloc('service/new.ts', 800, baseline), []);
  assert.equal(checkSloc('service/new.ts', 801, baseline).length, 1);
  assert.equal(checkSloc('node/old.ts', 902, baseline).length, 1);
  assert.equal(checkSloc('node/old.ts', 900, baseline).length, 1);
  assert.deepEqual(checkSloc('node/old.ts', 901, baseline), []);
  assert.equal(checkSloc('console/src/page.tsx', 801, baseline).length, 1);
  assert.deepEqual(checkSloc('shared/node-protocol.ts', 901, baseline), []);
  assert.equal(checkSloc('shared/new-protocol.ts', 901, baseline).length, 1);
});

test('new helpers inherit the orchestration branch gate and cannot return through an intermediate module', () => {
  assert.equal(checkOrchestrationExecutorBranches('node/watch.ts', ["if (argv[0] === 'dsh') patch();"]).length, 1);
  assert.equal(checkOrchestrationExecutorBranches('runner/snapshot.ts', ["if (snapshot.executor === 'gemini') patch();"]).length, 1);
  assert.equal(checkOrchestrationExecutorBranches('node/run-survey.ts', ["if (executor === 'codex') return;"]).length, 1);
  const graph = new Map([
    ['service/run-state.ts', ['service/helper.ts']],
    ['service/helper.ts', ['service/ledger.ts']],
  ]);
  assert.match(checkSplitCycles(graph)[0]!.snippet, /run-state.ts.*helper.ts.*ledger.ts/);
  graph.set('service/helper.ts', ['service/run-state.ts']);
  assert.equal(checkSplitCycles(graph).length, 1);
  graph.set('service/helper.ts', []);
  assert.deepEqual(checkSplitCycles(graph), []);
});

test('the compiler distinguishes executable imports, literal content and comment-only lines', t => {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-split-gate-'));
  const api = new API();
  t.after(() => { api.close(); rmSync(dir, { recursive: true, force: true }); });
  const path = join(dir, 'source.ts');
  writeFileSync(path, [
    "import type { Row } from './facade.ts';",
    "export type { Row } from './facade.ts';",
    "export { value } from './helper.ts';",
    "import { type Shape } from './side-effect.ts';",
    "void import('./lazy.ts');",
    'void import(`./template.ts`);',
    "require('./common.cts');",
    'const query = `',
    '// literal, counted',
    '/* literal, counted */',
    '`;',
    '/* whole',
    'comment */ const answer = 42; // trailing',
    '',
    '  // only a comment',
  ].join('\n'));
  const config = join(dir, 'tsconfig.json');
  writeFileSync(config, JSON.stringify({ files: [path] }));
  const source = api.updateSnapshot({ openProjects: [config] }).getProjects()[0]!.program.getSourceFile(path)!;
  assert.equal(sourceSloc(source), 12);
  assert.deepEqual(runtimeImports(source).sort(), ['./common.cts', './helper.ts', './lazy.ts', './side-effect.ts', './template.ts']);
});

test('a baseline edit cannot grandfather a new file or undo an earlier reduction', () => {
  assert.equal(checkBaselineChange({ 'node/old.ts': 899 }, { 'node/old.ts': 900 }).length, 1);
  assert.equal(checkBaselineChange({}, { 'node/new.ts': 801 }).length, 1);
  assert.deepEqual(checkBaselineChange({ 'node/old.ts': 902 }, { 'node/old.ts': 901 }), []);
});

test('settings need real consumers and one default even when several sites read them', t => {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-settings-gate-'));
  const api = new API();
  t.after(() => { api.close(); rmSync(dir, { recursive: true, force: true }); });
  const path = join(dir, 'service.ts');
  writeFileSync(path, `
    // settings.get('test.orphan')
    const policy = { 'test.orphan': L1_AUTO };
    unrelated.get('test.orphan');
    const a = settings.get('test.ok');
    const b = tuned('test.ok');
    const c = settings.get('test.twice') ?? 100;
    const other = { 'test.duplicate': { type: 'integer', default: 1 } };
    settings.get('test.duplicate');
  `);
  const config = join(dir, 'tsconfig.json');
  writeFileSync(config, JSON.stringify({ files: [path] }));
  const source = api.updateSnapshot({ openProjects: [config] }).getProjects()[0]!.program.getSourceFile(path)!;
  const hits = checkSettingConsumers([{ file: 'service/example.ts', source }],
    ['test.ok', 'test.orphan', 'test.twice', 'test.duplicate']);
  assert.deepEqual(hits.map(hit => hit.snippet).sort(), [
    'duplicate default: test.duplicate', 'duplicate default: test.twice', 'no runtime consumer: test.orphan',
  ]);
});
