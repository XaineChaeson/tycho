// One-shot integration evidence for the draft. All fixtures stay on loopback.
import './guard.ts';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('F53 isolated combination of read-only previews, rotation and rollback space guard', { skip: !process.env.CI || process.platform !== 'linux' }, t => {
  const dir = mkdtempSync(join(tmpdir(), 'rotation-combined-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8', env: {
    ...process.env, GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 'test@example.org', GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 'test@example.org',
  } }).trim();
  const base = '35c8ad274a6fa4a857a318a17aad0c71c9b3f3cd';
  let current = 'bfccdb282b22bae41f4c84d499340f8add564c2f';
  for (const p of ['b68f6fdb152d12c3b3be1723041a250758f06fb3', '96af2cdde571b447337ecfc319fa61f2fc74d38a']) {
    const tree = git('merge-tree', '--write-tree', current, p);
    current = git('commit-tree', tree, '-p', current, '-p', p, '-m', 'temporary combination');
  }
  if (git('rev-parse', current + '^{tree}') !== base) throw new Error('组合树变化');
  const target = git('rev-parse', 'HEAD');
  const merged = git('merge-tree', '--write-tree', target, current);
  t.diagnostic('F53 combined ' + base + ' + ' + target + ' = ' + merged);
  const archive = join(dir, 'combination.tar');
  git('archive', '--output', archive, merged);
  execFileSync('tar', ['-xf', archive, '-C', dir]);
  const run = (...args: string[]) => {
    try {
      const env = { ...process.env };
      delete env.NODE_TEST_CONTEXT;
      const result = execFileSync(process.execPath, args, { cwd: dir, env, encoding: 'utf8', stdio: ['ignore','pipe','pipe'], maxBuffer: 10_000_000 });
      if (!result.includes(args[0] === '--test' ? 'pass ' : 'scenarios 648')) throw new Error('没有测试结果 ' + result.slice(-500));
      t.diagnostic('F53 combined ' + result.slice(-420));
    } catch (e) {
      const err = e as { stdout: string; stderr: string };
      throw new Error(err.stdout.slice(-2000) + err.stderr.slice(-1200));
    }
  };
  run('--test', 'tests/storage-budget.test.ts', 'tests/space-diagnostics.test.ts', 'tests/release-promotion-host.test.ts');
  appendFileSync(join(dir, 'scripts/release-deploy.ts'), '\nexport { checkRollbackSpace };\n');
  writeFileSync(join(dir, 'peak.mjs'), `
    import './tests/guard.ts';
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    import { gzipSync } from 'node:zlib';
    import assert from 'node:assert/strict';
    import { checkRollbackSpace } from './scripts/release-deploy.ts';
    const prefix = process.cwd(), data = prefix + '/data', versions = prefix + '/versions';
    fs.mkdirSync(versions + '/1.7.0', {recursive:true});
    fs.writeFileSync(versions + '/1.7.0/package.json',JSON.stringify({name:'tycho',version:'1.7.0'}));
    const stat = fs.statSync, statfs = fs.statfsSync;
    let count = 0;
    for (const split of [false,true]) for (const d of [0,1,2,3,4,5]) for (const v of [0,1,2,3,4,5])
    for (const unpack of [1,2,3]) for (const restore of [1,2,3]) {
      fs.writeFileSync('ledger',Buffer.alloc(restore));
      fs.writeFileSync('archive',gzipSync(Buffer.alloc(unpack)));
      fs.statSync = (file,opts) => file === data || file === versions ? {dev: file === data || !split ? 1 : 2} : stat(file,opts);
      fs.statfsSync = file => file === data || file === versions ? {bavail:BigInt(file === data || !split ? d : v),bsize:1n} : statfs(file);
      syncBuiltinESMExports();
      const result = checkRollbackSpace({auth:{target:data},prefix,before:'1.7.0',backup:'ledger'},'archive');
      if (split ? d >= restore && v >= unpack : d >= restore + unpack) await result;
      else await assert.rejects(result,/回退空间不足/);
      count++;
    }
    console.log('F53 checkRollbackSpace scenarios', count);
  `);
  run('peak.mjs');
  run('--test', 'tests/backup-rotation.test.ts', 'tests/backup.test.ts');
});
