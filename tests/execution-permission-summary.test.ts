// Guard the shared description against unregistered executors, forged modes and missing Host declarations.
import './guard.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ADAPTERS } from '../adapters/all.ts';
import { loginConfig } from '../runner/snapshot.ts';
import { checkAccount, checkLoginSettings, createAccounts } from '../service/accounts.ts';
import { executionPermissionSummary } from '../shared/dispatch-slots.ts';
import { getActiveLocale, setActiveLocale, t } from '../shared/i18n.ts';
import { fixture } from './helpers.ts';

function unconfirmed(summary: ReturnType<typeof executionPermissionSummary>) {
  assert.deepEqual(summary, { mode: 'unknown', label: t('sh.dispatchSlots.perm.unknown'), autoFullAccess: false });
}

test('unregistered and inherited executor names cannot advertise a permission rejected by account validation', () => {
  for (const executor of ['unknown-unregistered-exec', 'constructor', '__proto__', 'toString', '', ' ']) {
    assert.throws(() => checkAccount({ executor, permissionMode: 'danger-full-access' }, ADAPTERS));
    for (const mode of [null, undefined, 'danger-full-access', 'bypassPermissions', 'read-only', '免审批']) {
      unconfirmed(executionPermissionSummary(executor, mode));
    }
  }
  for (const value of [null, undefined, ' codex', {}, ['codex']]) {
    unconfirmed(executionPermissionSummary(value as string, 'danger-full-access'));
  }
});

test('malformed values and modes from another executor cannot impersonate a trusted description', () => {
  for (const mode of ['', ' ', ' danger-full-access', 'danger-full-access\n', 'constructor', '__proto__',
    'bypassPermissions', '免审批', 1, {}, ['danger-full-access']]) {
    unconfirmed(executionPermissionSummary('codex', mode as string));
  }
  for (const executor of Object.keys(ADAPTERS)) {
    assert.throws(() => checkLoginSettings(executor, { permissionMode: 'forged' }, ADAPTERS, true));
    unconfirmed(executionPermissionSummary(executor, 'forged'));
  }
});

test('a supplied Host declaration can restrict a known default but cannot add new full access modes', () => {
  const inherited = Object.create({ codex: ['danger-full-access'] });
  const sparse = new Array<string>(1);
  Object.setPrototypeOf(sparse, ['danger-full-access']);
  unconfirmed(executionPermissionSummary('codex', null, { codex: sparse }));
  for (const modes of [null, undefined, {}, inherited, { codex: [] }, { codex: ['read-only'] }]) {
    unconfirmed(executionPermissionSummary('codex', null, modes));
    unconfirmed(executionPermissionSummary('codex', 'danger-full-access', modes));
  }
  unconfirmed(executionPermissionSummary('other', 'danger-full-access', { other: ['danger-full-access'] }));
  unconfirmed(executionPermissionSummary('codex', 'forged', { codex: ['forged'] }));
});

test('the real account catalogue and frozen login keep declared modes, without granting the displayed default', t => {
  const { ledger } = fixture(t);
  const modes = createAccounts({ ledger, executors: ADAPTERS }).permissionModes();
  for (const executor of ['claude', 'codex', 'gemini', 'dsh']) {
    const choices = modes[executor]!;
    assert.ok(choices?.length);
    const config = loginConfig({ id: 'sample', name: 'sample', executor, tiers: {} });
    const summary = executionPermissionSummary(config.executor, config.permission_mode, modes);
    assert.equal(summary.autoFullAccess, true);
    assert.deepEqual(summary, executionPermissionSummary(executor, undefined));
    assert.ok(choices.includes(summary.mode));
    assert.equal(config.permission_mode, null);
    for (const permissionMode of choices) {
      const settings = checkLoginSettings(executor, { permissionMode }, ADAPTERS, true);
      const frozen = loginConfig({ id: 'sample', name: 'sample', executor, ...settings });
      const result = executionPermissionSummary(frozen.executor, frozen.permission_mode, modes);
      assert.equal(result.mode, permissionMode);
      assert.equal(result.autoFullAccess, permissionMode === summary.mode);
      assert.deepEqual(result, executionPermissionSummary(executor, permissionMode));
    }
  }
});

test('the fallback label never includes untrusted text in either built-in language', t => {
  const original = getActiveLocale();
  t.after(() => setActiveLocale(original));
  for (const [locale, label] of [['en', 'Permissions unconfirmed'], ['zh-CN', '权限未确认']] as const) {
    setActiveLocale(locale);
    assert.equal(executionPermissionSummary('constructor', 'Full access').label, label);
    assert.equal(executionPermissionSummary('claude', '免审批').label, label);
  }
});
