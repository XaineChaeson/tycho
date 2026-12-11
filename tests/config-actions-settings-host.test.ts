// Guards the Wave B1 contract: the 169-key compile-time risk table (16 L0 + 15 L1 auto +
// 83 L1 manual + 38 L2 diff + 17 L2 security card), the one policy-routed `setting.update`
// action (direct / approve / card fail-closed / reset / CAS / snapshot revert), the L0 theme
// and language-pack actions with their one-click undo, and all 8 host-operations actions
// forwarding to the injected existing executors.
import './guard.ts';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { ConfigConflict } from '../service/errors.ts';
import { createConfigProposals } from '../service/config-proposals.ts';
import { createConfigActions, type HostOpsServices } from '../service/config-actions/index.ts';
import { SETTING_RISK_POLICIES, SETTING_UPDATE_ACTION_ID, settingPolicy } from '../service/config-actions/settings.ts';
import { openLedger } from '../service/ledger.ts';
import { createSettings, SETTINGS } from '../service/settings.ts';
import { listDirectoryLocales } from '../service/locales.ts';
import { listDirectoryThemes } from '../service/themes.ts';
import { claudeTier, memoryLogins } from './helpers.ts';

const UPDATE = SETTING_UPDATE_ACTION_ID;

function setup(t: TestContext, options: { ops?: HostOpsServices } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-cfg-b1-'));
  const ledger = openLedger(join(dir, 'ledger.db'));
  t.after(() => {
    ledger.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  const ctx = { actor: 'test' };
  const settings = createSettings({ ledger });
  ledger.joinMachine({ id: 'm1', host: 'm1', nodeId: 'n1', tokenHash: 'h1', platform: 'linux', source: null, ephemeral: false }, ctx);
  ledger.putAccount({ id: 'acc-codex', name: 'codex 账号', executor: 'codex', tiers: { standard: claudeTier('/x') } }, ctx, 'cred-1');
  const project = ledger.createProject({ name: 'alpha', loginMode: 'all' }, ctx);
  const logins = memoryLogins({
    'acc-codex': { id: 'acc-codex', name: 'codex 账号', executor: 'codex', tiers: { standard: claudeTier('/x') } },
  });
  const liveLogins = {
    get: (id: string) => ledger.getAccount(id) ?? ledger.getMachineLoginById(id) ?? logins.get(id),
    list: () => [...ledger.listAccounts(), ...ledger.listMachineLogins()],
  };
  const proposals = createConfigProposals({
    ledger, settings, logins: liveLogins, connected: () => true,
    ops: { ...(options.ops ?? {}), dataDir: dir },
  });
  const propose = (actionId: string, params: Record<string, unknown>, reason = 'test') =>
    proposals.proposeAction({ actionId, params, projectId: project, actor: 'router', reason });
  return { dir, ledger, settings, proposals, project, propose };
}

test('SETTING_RISK_POLICIES exhaustively covers all 169 settings with the exact tier distribution and no L2 auto-apply', () => {
  const keys = Object.keys(SETTINGS) as (keyof typeof SETTINGS)[];
  assert.equal(keys.length, 169);
  assert.deepEqual(SETTING_RISK_POLICIES['wiki.consolidationEnabled'], SETTING_RISK_POLICIES['wiki.consolidationIntervalMs']);
  assert.deepEqual(Object.keys(SETTING_RISK_POLICIES).sort(), [...keys].sort());

  const groups = { direct: 0, l1Auto: 0, l1Manual: 0, l2Diff: 0, l2Card: 0 };
  for (const key of keys) {
    const policy = SETTING_RISK_POLICIES[key];
    if (policy.delivery === 'direct') groups.direct += 1;
    else if (policy.riskLevel === 'L1' && policy.allowAgentAutoApply) groups.l1Auto += 1;
    else if (policy.riskLevel === 'L1') groups.l1Manual += 1;
    else if (policy.delivery === 'action_card') groups.l2Card += 1;
    else groups.l2Diff += 1;
    if (policy.riskLevel === 'L2') {
      assert.equal(policy.allowAgentAutoApply, false, `${key} is L2 and must never auto-apply`);
    }
    if (policy.delivery === 'action_card') {
      assert.equal(policy.riskLevel, 'L2', `${key} security card must be L2`);
      assert.equal(policy.redirectCardKind, 'security_setting_change');
    }
    if ('restart' in SETTINGS[key] && SETTINGS[key].restart === true) {
      assert.equal(settingPolicy(key).requiresRestart, true, `${key} must carry requiresRestart`);
    }
  }
  assert.deepEqual(groups, { direct: 16, l1Auto: 15, l1Manual: 83, l2Diff: 38, l2Card: 17 });

  const actions = createConfigActions();
  const ids = new Set(actions.map((action) => action.actionId));
  assert.ok(ids.has(UPDATE));
  for (const id of ['host.pause.set', 'host.restore.confirm', 'host.backup.trigger', 'host.router.restart',
    'host.release.launch', 'host.update.check', 'host.update.apply', 'host.replay.run',
    'ui.theme.save', 'ui.theme.delete', 'ui.locale_pack.save', 'ui.locale_pack.delete']) {
    assert.ok(ids.has(id), `missing action ${id}`);
  }
  for (const action of actions) {
    if (action.riskLevel === 'L2') assert.equal(action.allowAgentAutoApply, false, `${action.actionId} L2 auto-apply`);
  }
});

test('setting.update routes by key policy: L0 direct, L1 approve, L2 diff, card fail-closed, reset, CAS and snapshot revert', (t) => {
  const s = setup(t);
  assert.equal(s.settings.get('config.agentAutoApply'), false);

  // L0 direct: applied at once, and one-click rollback restores the previous value.
  const direct = s.propose(UPDATE, { key: 'push.remindMax', value: 7 });
  assert.equal(direct.proposal.status, 'direct_applied');
  assert.equal(direct.proposal.risk_level, 'L0');
  assert.equal(s.settings.get('push.remindMax'), 7);
  s.proposals.revert(direct.proposal.id, { actor: 'owner' });
  assert.equal(s.settings.get('push.remindMax'), SETTINGS['push.remindMax'].default);

  // L1 auto: a pending diff until the owner approves (agent auto-apply is off).
  const l1 = s.propose(UPDATE, { key: 'quota.warnPercent', value: 75 });
  assert.equal(l1.proposal.status, 'pending');
  assert.equal(l1.proposal.risk_level, 'L1');
  assert.equal(l1.proposal.before_text, '剩 ≤ 15%');
  assert.equal(l1.proposal.after_text, '剩 ≤ 25%');
  assert.equal(s.settings.get('quota.warnPercent'), 85);
  s.proposals.approve(l1.proposal.id, { actor: 'owner' });
  assert.equal(s.settings.get('quota.warnPercent'), 75);
  s.proposals.revert(l1.proposal.id, { actor: 'owner' });
  assert.equal(s.settings.get('quota.warnPercent'), 85);

  // L1 manual stays pending even when the owner enabled safe auto-apply.
  s.settings.set('config.agentAutoApply', true, { actor: 'owner' });
  const manual = s.propose(UPDATE, { key: 'router.turnTimeoutMs', value: 45 * 60_000 });
  assert.equal(manual.proposal.status, 'pending');
  s.settings.set('config.agentAutoApply', false, { actor: 'owner' });

  // A restart-bound setting carries the restart flag.
  const restart = s.propose(UPDATE, { key: 'http.port', value: 9000 });
  assert.equal(restart.proposal.status, 'pending');
  assert.equal(restart.proposal.risk_level, 'L2');
  assert.equal(restart.proposal.requires_restart, true);

  // `reset: true` puts the default back, and undo re-applies the explicit value.
  const reset = s.propose(UPDATE, { key: 'push.digestWindowMs', value: 60_000 });
  assert.equal(reset.proposal.status, 'direct_applied');
  const restored = s.propose(UPDATE, { key: 'push.digestWindowMs', reset: true });
  assert.equal(restored.proposal.status, 'direct_applied');
  assert.equal(s.settings.get('push.digestWindowMs'), SETTINGS['push.digestWindowMs'].default);

  // CAS: a stale config_version is refused, the live version is accepted.
  assert.throws(
    () => s.propose(UPDATE, { key: 'quota.warnPercent', value: 70, config_version: 'stale' }),
    (error: unknown) => error instanceof ConfigConflict,
  );
  const live = s.propose(UPDATE, { key: 'quota.warnPercent', value: 70, config_version: JSON.stringify(85) });
  assert.equal(live.proposal.status, 'pending');

  // The 17 security-boundary keys fail closed and point at the security card.
  const cardKeys = Object.keys(SETTING_RISK_POLICIES).filter((key) => SETTING_RISK_POLICIES[key as keyof typeof SETTINGS].delivery === 'action_card');
  assert.equal(cardKeys.length, 17);
  for (const key of cardKeys) {
    assert.throws(
      () => s.propose(UPDATE, { key, value: '1' }),
      /安全护栏拒绝.*security_setting_change/,
      `${key} must be refused`,
    );
  }

  // The transitional legacy change alias reaches the same action.
  const legacy = s.proposals.propose({ projectId: s.project, actor: 'router', reason: 'legacy', change: { kind: 'global_setting', key: 'quota.warnPercent', value: 80 } });
  assert.equal(legacy.proposal.action_id, UPDATE);
  assert.equal(legacy.proposal.status, 'pending');
});

test('theme and language-pack actions are L0 direct and one-click reversible', (t) => {
  const s = setup(t);
  const theme = { id: 'wave-b1-theme', name: 'Wave B1', tokens: { '--canvas': '#101820' } };

  const saved = s.propose('ui.theme.save', { theme });
  assert.equal(saved.proposal.status, 'direct_applied');
  assert.equal(saved.proposal.risk_level, 'L0');
  assert.equal(listDirectoryThemes(s.dir)[0]?.id, 'wave-b1-theme');
  s.proposals.revert(saved.proposal.id, { actor: 'owner' });
  assert.equal(listDirectoryThemes(s.dir).length, 0, 'installing a new theme is undone by deleting it');

  // Updating an existing pack restores the exact previous pack on undo.
  const first = s.propose('ui.theme.save', { theme }).proposal;
  s.proposals.revert(first.id, { actor: 'owner' });
  s.propose('ui.theme.save', { theme: { ...theme, name: 'Original' } });
  const updated = s.propose('ui.theme.save', { theme: { ...theme, name: 'Updated' } });
  assert.equal(listDirectoryThemes(s.dir)[0]?.name, 'Updated');
  s.proposals.revert(updated.proposal.id, { actor: 'owner' });
  assert.equal(listDirectoryThemes(s.dir)[0]?.name, 'Original');

  const removed = s.propose('ui.theme.delete', { id: 'wave-b1-theme' });
  assert.equal(removed.proposal.status, 'direct_applied');
  assert.equal(listDirectoryThemes(s.dir).length, 0);
  s.proposals.revert(removed.proposal.id, { actor: 'owner' });
  assert.equal(listDirectoryThemes(s.dir)[0]?.name, 'Original', 'deleting a theme is undone by restoring it');

  const pack = { id: 'xx', name: 'Wave B1 Language', nativeName: 'Wave B1 Language', messages: { 'sh.test.hello': 'hello' } };
  const locale = s.propose('ui.locale_pack.save', { pack });
  assert.equal(locale.proposal.status, 'direct_applied');
  assert.ok(listDirectoryLocales(s.dir).some((each) => each.id === 'xx'));
  s.proposals.revert(locale.proposal.id, { actor: 'owner' });
  assert.equal(listDirectoryLocales(s.dir).length, 0, 'installing a new language pack is undone by deleting it');
});

test('all 8 host-op actions forward to the injected executors, keep L2 approval, and roll back pause', async (t) => {
  const calls: string[] = [];
  const ops: HostOpsServices = {
    backup: { trigger: async () => { calls.push('backup'); return { ok: true }; } },
    routerRestart: async () => { calls.push('router'); },
    releaseLaunch: (runId, chosen) => { calls.push(`release:${runId}:${chosen.name}`); return { started: true, version: '1.4.0' }; },
    hostUpdate: {
      status: () => ({ current_version: '1.3.1', current_ledger: 69, latest: { version: '1.4.0' }, last_checked_at: null }),
      checkNow: async () => { calls.push('update.check'); return {}; },
      applyUpdate: async (input) => { calls.push(`update.apply:${input.version}`); return { started: true }; },
    },
    updateTargetLedger: () => 70,
    replay: () => ({ run: async () => { calls.push('replay'); return {}; } }),
    log: () => {},
  };
  const s = setup(t, { ops });
  const tick = () => new Promise((resolve) => setImmediate(resolve));

  // L2 pause: owner approval writes the ledger gate, and one-click undo restores it.
  const pause = s.propose('host.pause.set', { paused: true });
  assert.equal(pause.proposal.status, 'pending');
  assert.equal(pause.proposal.risk_level, 'L2');
  assert.equal(s.ledger.dispatchConditions().paused, false);
  s.proposals.approve(pause.proposal.id, { actor: 'owner' });
  assert.equal(s.ledger.dispatchConditions().paused, true);
  s.proposals.revert(pause.proposal.id, { actor: 'owner' });
  assert.equal(s.ledger.dispatchConditions().paused, false);

  // L2 restore-confirm: approval clears the restore mark.
  s.ledger.sealRestore('backup-before-test.db');
  assert.ok(s.ledger.getRestore());
  const restore = s.propose('host.restore.confirm', {});
  assert.equal(restore.proposal.status, 'pending');
  s.proposals.approve(restore.proposal.id, { actor: 'owner' });
  assert.equal(s.ledger.getRestore(), null);

  // L1 backup auto-applies when the owner allowed safe auto-apply.
  s.settings.set('config.agentAutoApply', true, { actor: 'owner' });
  const backup = s.propose('host.backup.trigger', {});
  assert.equal(backup.proposal.status, 'auto_applied');
  await tick();
  assert.ok(calls.includes('backup'));
  s.settings.set('config.agentAutoApply', false, { actor: 'owner' });

  // L2 router restart and release launch wait for the owner, then call the executors.
  for (const [action, params, expected] of [
    ['host.router.restart', {}, 'router'],
    ['host.release.launch', { run_id: '01M9RUN000000000000000001', name: 'tycho-1.4.0.tar.gz', sha256: 'a'.repeat(64), bytes: 100 }, 'release:01M9RUN000000000000000001:tycho-1.4.0.tar.gz'],
  ] as const) {
    const proposed = s.propose(action, params as Record<string, unknown>);
    assert.equal(proposed.proposal.status, 'pending');
    s.proposals.approve(proposed.proposal.id, { actor: 'owner' });
    await tick();
    assert.ok(calls.includes(expected), `${action} must call ${expected}`);
  }

  // L0 update check applies directly; L2 update apply shows the version/ledger diff and waits.
  const check = s.propose('host.update.check', {});
  assert.equal(check.proposal.status, 'direct_applied');
  await tick();
  assert.ok(calls.includes('update.check'));
  const apply = s.propose('host.update.apply', { allow_ledger_migration: true });
  assert.equal(apply.proposal.status, 'pending');
  assert.ok(apply.proposal.diff.some((item) => item.label === '账本迁移' && /含账本迁移/.test(item.after_text ?? '')));
  s.proposals.approve(apply.proposal.id, { actor: 'owner' });
  await tick();
  assert.ok(calls.includes('update.apply:1.4.0'));

  // L1 replay stays manual and forwards the frozen case.
  const replay = s.propose('host.replay.run', { case: { schema: 'frozen-case' } });
  assert.equal(replay.proposal.status, 'pending');
  s.proposals.approve(replay.proposal.id, { actor: 'owner' });
  await tick();
  assert.ok(calls.includes('replay'));
});
