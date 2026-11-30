import assert from 'node:assert/strict';
import test from 'node:test';
import { renameSyncWithRetry, renameWithRetry } from '../shared/fs-retry.ts';

test('renameWithRetry recovers from transient Windows EPERM/EBUSY/EACCES locks and fails fast on ENOENT', async () => {
  let calls = 0;
  await renameWithRetry('/tmp/a', '/tmp/b', {
    delaysMs: [1, 1, 1],
    renameFn: () => {
      calls += 1;
      if (calls === 1) throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
      if (calls === 2) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
    },
  });
  assert.equal(calls, 3);

  let nonTransientCalls = 0;
  await assert.rejects(
    renameWithRetry('/tmp/a', '/tmp/b', {
      delaysMs: [1, 1, 1],
      renameFn: () => {
        nonTransientCalls += 1;
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      },
    }),
    /ENOENT/,
  );
  assert.equal(nonTransientCalls, 1);

  let syncCalls = 0;
  renameSyncWithRetry('/tmp/a', '/tmp/b', {
    delaysMs: [1, 1],
    renameFn: () => {
      syncCalls += 1;
      if (syncCalls === 1) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
    },
  });
  assert.equal(syncCalls, 2);
});
