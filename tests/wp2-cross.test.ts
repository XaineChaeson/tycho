// Unknown or inherited ids must not imply an available login or automatic full access.
// These assertions deliberately exercise the WP4 and WP0 consumers without local shims.
import './guard.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registry } from '../adapters/registry.ts';
import { ownLoginHere } from '../service/executor-status.ts';
import { executionPermissionSummary } from '../shared/dispatch-slots.ts';

for (const executor of ['unknown-unregistered-exec', 'constructor', '__proto__', '']) {
  test('C-04 WP4 rejects an installed but unregistered login ' + JSON.stringify(executor), () => {
    assert.equal(registry.get(executor), undefined);
    for (const logged_in of [null, true, false]) {
      assert.equal(ownLoginHere({ executor, installed: true, version: null, logged_in }), false);
    }
  });

  test('C-04 WP0 never describes an unknown executor as full access ' + JSON.stringify(executor), () => {
    assert.equal(registry.get(executor), undefined);
    for (const mode of [null, 'danger-full-access', 'bypassPermissions']) {
      assert.equal(executionPermissionSummary(executor, mode).autoFullAccess, false);
    }
  });
}
