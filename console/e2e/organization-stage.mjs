// Keep the real account, quota and project handlers. Only the machine report is synthetic.
import '../../tests/guard.ts';
import { resolve } from 'node:path';
import { consoleApp } from '../../tests/console-helpers.ts';
import { fixture, NODES_TUNED, USER } from '../../tests/helpers.ts';
import { createNodes } from '../../service/nodes.ts';

const cleanup = [];
const t = { after: fn => cleanup.unshift(fn) };
try {
  const f = fixture(t);
  const { ledger, projectId } = f;
  const local = ledger.getMachineLogin('h1', 'claude').id;
  const identity = { organizationId: '00000000-0000-0000-0000-000000000000', planLabel: 'Pro' };
  const nodes = { ...createNodes({ ...NODES_TUNED, ledger, log: () => {} }),
    connected: id => id === 'h1',
    reportedExecutors: () => ({ at: new Date().toISOString(), executors: [
      { executor: 'claude', installed: true, logged_in: true, identity },
    ] }),
  };
  const app = await consoleApp(t, { f, nodes, consoleDir: resolve('console/dist'), dataDir: f.dir });
  const name = '甲组 · 跨区域协同开发与持续交付质量验证专用托管登录';
  ledger.putAccount({ ...ledger.getAccount('t1'), name }, USER);
  app.accounts.setCredential('t1', 'fixture-only', USER);
  ledger.noteIdentity('t1', { ...identity, accountLabel: 'member-a' });
  ledger.noteIdentity(local, { ...identity, accountLabel: 'member-b' });
  ledger.setLoginAlias(local, '乙组 · 本机登录');
  ledger.setProjectLogins(projectId, [local], USER);
  f.runningRun();
  for (const tier of ['standard', 'light']) ledger.setTierDispatchSlots(tier, { p1: [], p2: [], off: ['t1'] });
  ledger.noteQuota(local, [
    { window: 'five_hour', used: .37, resetsAt: null },
    { window: 'Current week (all models)', used: .78, resetsAt: null },
  ], new Date().toISOString());
  if (process.argv.includes('--dense')) {
    const { executor, tiers } = ledger.getAccount('t1');
    for (let i = 1; i <= 30; i++) {
      const id = 'fixture-' + i;
      ledger.putAccount({ id, executor, tiers, name: i === 2 ? 'review-workstation-longunbrokenteamname-2026' : '工程账号 ' + i }, USER, 'fixture-ref-' + i);
      ledger.noteIdentity(id, { planLabel: i % 2 ? 'Free' : 'Pro', accountLabel: '同名成员', quotaOwner: 'v1:' + i.toString(16).padStart(64, '0') });
      if (i % 3) ledger.noteQuota(id, [{ window: 'five_hour', used: .37, resetsAt: null }], new Date().toISOString());
    }
  }
  console.log(JSON.stringify({ url: app.url, login: await app.newLink(), projectId, name, local }));
  for await (const _ of process.stdin) break;
} finally {
  for (const fn of cleanup) await fn();
}
