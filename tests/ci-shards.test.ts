// 防止拆组漏跑、退出码丢失、错树或跳过的检查被汇总放行。
import './guard.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { globSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { jobs, plan, verify, checkBrowser } from '../scripts/ci-shards.ts';
import { changes, selectTests, poolSize, runChecks } from '../scripts/preflight.ts';

test('与默认入口同集，稳定、互斥，不吞新文件', () => {
  const files = globSync('tests/*.test.ts').map(f => f.replaceAll('\\', '/'));
  const first = plan();
  const server = first.server1.concat(first.server2, first.server3);
  assert.deepEqual([...server].sort(), files.sort());
  assert.equal(first.server2[0], 'tests/backup-rotation.test.ts');
  assert.deepEqual(plan(), first);
  assert.ok([first.server1, first.server2, first.server3].every(group => group.length > 0));
  const specs = first.browser1.concat(first.browser2, first.browser3);
  assert.equal(specs.length, 37);
  assert.equal(createHash('sha256').update([...specs].sort().join('\n')).digest('hex'), '5e1b00134b663d06ef3b556ce9544d843058a1019c15cdae9f4181839e839ad7');
  assert.ok(first.browser3.includes('wave2b-compute-inspector.spec.ts'));
});

test('汇总拒绝缺项、跳过、取消、失败、缺证明和混用提交或树', () => {
  const good = Object.fromEntries(jobs.map(job => [job, { result: 'success', outputs: { proof: job + ':head:tree' } }]));
  verify(good, 'head:tree');
  for (const job of jobs) {
    const { [job]: removed, ...rest } = good;
    assert.throws(() => verify(rest, 'head:tree'));
    for (const result of ['skipped', 'cancelled', 'failure', '']) {
      assert.throws(() => verify({ ...good, [job]: { ...removed, result } }, 'head:tree'));
    }
    for (const proof of ['', job + ':wrong:tree', job + ':head:other', 'other:head:tree']) {
      assert.throws(() => verify({ ...good, [job]: { result: 'success', outputs: { proof } } }, 'head:tree'));
    }
  }
});

test('浏览器少文件、少场景、跳过或重试均不可通过', () => {
  const report = { suites: [{ file: 'a.spec.ts' }], stats: { expected: 2, skipped: 0, unexpected: 0, flaky: 0 } };
  checkBrowser(report, ['a.spec.ts'], 2);
  assert.throws(() => checkBrowser(report, ['b.spec.ts'], 2));
  assert.throws(() => checkBrowser(report, ['a.spec.ts'], 3));
  for (const key of ['skipped', 'unexpected', 'flaky']) {
    assert.throws(() => checkBrowser({ ...report, stats: { ...report.stats, [key]: 1 } }, ['a.spec.ts'], 2));
  }
});

test('第一组入口齐全但少了新增的公式场景时，报告仍须失败', t => {
  const dir = mkdtempSync(join(tmpdir(), 'ty-report-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'report.json');
  const suites = plan().browser1.map(file => ({ file }));
  assert.ok(suites.some(s => s.file === 'chat-image-activity.spec.ts'));
  for (const expected of [55, 54]) {
    writeFileSync(path, JSON.stringify({ suites, stats: { expected, skipped: 0, unexpected: 0, flaky: 0 } }));
    const result = spawnSync(process.execPath, ['scripts/ci-shards.ts', 'report', path], {
      env: { ...process.env, GITHUB_JOB: 'browser1' }, encoding: 'utf8',
    });
    assert.equal(result.status, expected === 55 ? 0 : 1, result.stderr);
  }
});

test('工作流保留隔离、原状态、截图和全量汇总', () => {
  const yaml = readFileSync('.github/workflows/ci.yml', 'utf8');
  assert.ok(yaml.includes('needs: [' + jobs.join(', ') + ']'));
  assert.match(yaml, /name: Server & Console \(Node 24\)\s+if: always\(\)/);
  assert.match(yaml, /ci-loopback\.sh npm test -- /);
  assert.ok(yaml.includes("fetch-depth: ${{ github.job == 'server2' && '0' || '2' }}"));
  assert.match(yaml, /ci-loopback\.sh --browser /);
  assert.ok(plan().browser2.includes('chat-history-return.spec.ts'));
  const uploads = yaml.split(/^\s*- name: /m).filter(step => step.includes("github.job == 'browser2'") && step.includes('actions/upload-artifact@'));
  assert.equal(uploads.length, 2);
  for (const step of uploads) {
    assert.match(step, /github\.job == 'browser2' && github\.event_name == 'pull_request'/);
    assert.match(step, /if-no-files-found: error/);
  }
  assert.ok(uploads.some(step => /name: context-views\s+path: .*\/context-shots\/\*\.png/.test(step)));
  assert.ok(uploads.some(step => /name: reply-views\s+path: console\/e2e\/\.results\/\*\/reply-\*\s+include-hidden-files: true/.test(step)));
  assert.match(yaml, /github\.job == 'browser3'.+pull_request'[\s\S]*name: compute-views\s+path: console\/e2e\/\.results\/\*\/compute-\*\.png/);
  assert.doesNotMatch(yaml, /continue-on-error/);
});

test('轮换独占一次 PID 隔离，任一批失败都不能签发分片证明', () => {
  const yaml = readFileSync('.github/workflows/ci.yml', 'utf8');
  const body = yaml.match(/name: Test server & CLI[\s\S]*?mapfile -t files[^\n]*\n([\s\S]*?)echo "proof=/)![1];
  assert.match(body, /tests\/backup-rotation\.test\.ts/);
  if (process.platform !== 'linux') return;
  const probe = `
    bash() {
      echo "$*"
      count=$((count+1))
      if [[ $count == "$fail" ]]; then return 7; fi
    }
    files=("$@")
    ${body}
    echo proof
  `;
  const { server1, server2, server3 } = plan();
  for (const [job, files] of Object.entries({ server1, server2, server3 })) {
    const batches = job === 'server2' ? [files.slice(0, 1), files.slice(1)] : [files];
    for (let fail = 0; fail <= batches.length; fail++) {
      const result = spawnSync('bash', ['-e', '-c', probe, 'probe', ...files], {
        env: { ...process.env, GITHUB_JOB: job, fail: String(fail) }, encoding: 'utf8',
      });
      assert.equal(result.status, fail ? 7 : 0, result.stderr);
      const lines = batches.slice(0, fail || batches.length).map(batch => 'scripts/ci-loopback.sh npm test -- ' + batch.join(' '));
      if (!fail) lines.push('proof');
      assert.deepEqual(result.stdout.trim().split('\n'), lines);
    }
  }
});

test('定向选择纳入新增文件，删除、共享、未知和无基准扩大检查', () => {
  const path = 'tests/ci-shards.test.ts';
  assert.deepEqual(selectTests([path]).files, [path]);
  assert.deepEqual(selectTests(['scripts/ci-shards.ts']).files, [path]);
  assert.deepEqual(selectTests(['console/src/build-version.ts']).ui, ['src/build-version.test.ts']);
  for (const changed of [undefined, [], ['tests/gone.test.ts', path], ['shared/types.ts'], ['unknown'], ['tests/browser-launch.test.ts']]) {
    const selected = selectTests(changed);
    assert.ok(selected.broad);
    assert.ok(selected.files.includes(path));
    assert.ok(!selected.files.includes('tests/browser-launch.test.ts'));
  }
  assert.equal(poolSize(1, 16 * 2 ** 30), 1);
  assert.equal(poolSize(16, 1024), 1);
  assert.equal(poolSize(16, 16 * 2 ** 30), 2);
});

test('差异保留提交、暂存改名两端、工作区删除与未跟踪路径', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'ty-diff-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.org', ...args], { cwd });
  const write = (name: string) => writeFileSync(join(cwd, name), 'test');
  git('init', '-q');
  write('old name');
  write('deleted');
  git('add', '.');
  git('commit', '-qm', 'base');
  const base = git('rev-parse', 'HEAD').toString().trim();
  write('committed');
  git('add', '.');
  git('commit', '-qm', 'next');
  git('mv', 'old name', 'new name');
  rmSync(join(cwd, 'deleted'));
  write('未跟踪');
  assert.deepEqual(changes(base, cwd)?.files.sort(), ['committed', 'deleted', 'new name', 'old name', '未跟踪']);
  assert.equal(changes('missing', cwd), undefined);
});

test('预验保留子进程非零状态，取消后不再启动后续项', async () => {
  const stop = new AbortController();
  const failure = { label: 'fixture', args: ['-e', 'process.exit(7)'] };
  assert.equal(await runChecks([failure], 1, stop.signal), 7);
  stop.abort(130);
  assert.equal(await runChecks([failure], 1, stop.signal), 130);
});
