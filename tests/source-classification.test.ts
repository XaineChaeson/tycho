// Prevents silent misattribution of git source-preparation failures as "missing permissions"
// when git produces empty output (ENOENT, timeout, signal, or silent non-zero exit).
import './guard.ts';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { classifyGitRunFailure, formatSourceGitFailure } from '../node/source-failure.ts';
import { boxOf } from '../node/runbox.ts';
import { prepareSource } from '../node/source.ts';

test('classifyGitRunFailure classifies launch, timeout, exit, and unknown cleanly', () => {
  const enoent = Object.assign(new Error('spawnSync git ENOENT'), { code: 'ENOENT' });
  assert.deepEqual(classifyGitRunFailure({ status: null, signal: null, error: enoent }), {
    category: 'launch',
    code: null,
    signal: null,
    errno: 'ENOENT',
  });

  const timedOut = Object.assign(new Error('spawnSync git ETIMEDOUT'), { code: 'ETIMEDOUT' });
  assert.deepEqual(classifyGitRunFailure({ status: null, signal: 'SIGTERM', error: timedOut }), {
    category: 'timeout',
    code: null,
    signal: 'SIGTERM',
    errno: 'ETIMEDOUT',
  });

  assert.deepEqual(classifyGitRunFailure({ status: 128, signal: null }), {
    category: 'exit',
    code: 128,
    signal: null,
  });

  assert.deepEqual(classifyGitRunFailure({ status: null, signal: 'SIGKILL' }), {
    category: 'unknown',
    code: null,
    signal: 'SIGKILL',
  });
});

test('formatSourceGitFailure never infers missing permissions from empty git output across all 4 categories', () => {
  const cases = [
    {
      label: 'launch',
      failure: { category: 'launch' as const, code: null, signal: null, errno: 'ENOENT' },
      expectMatch: /阶段 clone.*分类 launch.*错误码 ENOENT/,
    },
    {
      label: 'timeout',
      failure: { category: 'timeout' as const, code: null, signal: 'SIGTERM' as const, errno: 'ETIMEDOUT' },
      expectMatch: /阶段 clone.*分类 timeout.*超时/,
    },
    {
      label: 'exit',
      failure: { category: 'exit' as const, code: 128, signal: null },
      expectMatch: /阶段 clone.*分类 exit.*退出码 128.*不能推断为权限不足/,
    },
    {
      label: 'unknown',
      failure: { category: 'unknown' as const, code: null, signal: 'SIGKILL' as const },
      expectMatch: /阶段 clone.*分类 unknown.*信号 SIGKILL/,
    },
  ];
  for (const item of cases) {
    const text = formatSourceGitFailure('clone', 'https://user:secret@example.invalid/org/repo.git', 'https', '', item.failure);
    assert.match(text, item.expectMatch, item.label);
    assert.doesNotMatch(text, /多半是这台机器没有访问权限|缺少访问权限/, `${item.label} must not guess permissions`);
    assert.ok(!text.includes('secret'), `${item.label} must redact credentials in URL`);
  }
});

test('prepareSource reports launch classification when git cannot be spawned and never infers permissions', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-src-class-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const box = boxOf(dir, 'tasks/task-src-1/runs/run-src-1');
  mkdirSync(join(box.runDir, 'snapshot'), { recursive: true });
  writeFileSync(
    join(box.runDir, 'snapshot', 'source.json'),
    JSON.stringify({
      kind: 'repo',
      url: 'https://example.invalid/org/repo.git',
      binding_key: 'bind-1',
    }),
  );

  const prevPath = process.env.PATH;
  const prevComspec = process.env.ComSpec;
  process.env.PATH = join(dir, 'no-such-bin-dir');
  try {
    const result = prepareSource(box, false);
    assert.equal(typeof result, 'string');
    const message = result as string;
    assert.doesNotMatch(message, /没有访问权限|权限不足/, 'empty git launch failure must never infer missing permissions');
    assert.match(message, /分类 launch/, 'must carry structured launch failure category');
    assert.match(message, /阶段 clone/, 'must carry clone stage');
  } finally {
    process.env.PATH = prevPath;
    if (prevComspec !== undefined) process.env.ComSpec = prevComspec;
  }
});
