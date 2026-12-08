// A restricted probe must not blame the service, echo host data, or initialize an installation.
import './guard.ts';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { test } from 'node:test';
import { observeWorkerHost } from '../node/service-observation.ts';
import { runCli } from '../cli/main.ts';
import { stage } from './cli-helpers.ts';

test('读取权限受限和服务管理器确认失败分别报告，只输出固定字段', async () => {
  const result = await observeWorkerHost('', async role => {
    if (role === 'host') throw Object.assign(new Error('PRIVATE'), { code: 'EPERM' });
    return { observed_at: new Date().toISOString(), services: [
      { role, manager: 'systemd', entry: 'PRIVATE', installed: true, enabled: true, running: false,
        failed: true, main_pid: null, env: 'PRIVATE' },
    ] };
  });
  assert.equal(result.host, 'permission_limited');
  assert.equal(result.node, 'service_failed');
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE/);
  for (const raw of [null, {}, { services: Array(3).fill({ failed: true }) }]) {
    assert.equal((await observeWorkerHost('', async () => raw)).node, 'unknown');
  }
});

test('status --json 无需打开账本或创建身份，输出有界', async t => {
  const s = stage(t);
  const before = readdirSync(s.dir, { recursive: true });
  assert.equal(await runCli(['status', '--json'], s.cli), 0);
  assert.deepEqual(readdirSync(s.dir, { recursive: true }), before);
  assert.deepEqual(Object.keys(JSON.parse(s.out[0]!)).sort(), ['host', 'node', 'observed_at']);
  assert.ok(Buffer.byteLength(s.out[0]!) < 256);
});
