import './guard.ts';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { claudeAdapter } from '../adapters/claude.ts';
import { codexAdapter } from '../adapters/codex.ts';
import { dshAdapter } from '../adapters/dsh.ts';
import { compareVersions, tooOld } from '../adapters/version.ts';

const RO = join(import.meta.dirname, 'fixtures', 'readonly');
const json = (path: string): { argv: string[]; exit: number; changes?: string[] } => JSON.parse(readFileSync(join(RO, path), 'utf8'));
const text = (path: string): string => readFileSync(join(RO, path), 'utf8');
test('版本号比较工具保持可用，所有内置适配器均不设 minVersion 阻断', () => {
  const min = { version: '0.2.2-rc.1', lacks: '不认 --permission-mode' };
  assert.equal(text('probe/dsh-0.2.2-rc.1-win.version.stdout.txt').trim(), '0.2.2-rc.1');
  assert.equal(tooOld(min, '0.2.2-rc.1'), undefined);
  assert.equal(tooOld(min, '0.2.2'), undefined);
  assert.equal(tooOld(min, 'dsh 0.3.0'), undefined);
  assert.equal(tooOld(min, '0.2.1-rc.5'), '这一版用不了：不认 --permission-mode，升到 0.2.2-rc.1 以上');
  assert.equal(tooOld(min, '0.2.2-rc.0'), '这一版用不了：不认 --permission-mode，升到 0.2.2-rc.1 以上');
  assert.equal(tooOld(min, 'unknown'), undefined);
  const old = json('dsh/dsh-adapter-linux.fs.json');
  assert.equal(old.exit, 1);
  assert.match(text('dsh/dsh-adapter-linux.ndjson'), /unknown option '--permission-mode'/);
  assert.ok(compareVersions('0.2.2-rc.1', '0.2.2-rc.10') < 0);
  assert.ok(compareVersions('1.0.0', '0.9.9') > 0);
  assert.equal(dshAdapter.minVersion, undefined);
  assert.equal(codexAdapter.minVersion, undefined);
  assert.equal(claudeAdapter.minVersion, undefined);
});

test('档位内容放开原生权限/沙箱/审批键透传，只保留格式校验', () => {
  const claude = (body: unknown) => claudeAdapter.checkTier!({ kind: 'content', text: JSON.stringify(body) });
  assert.equal(claude({ model: 'm' }), undefined);
  assert.equal(claude({ model: 'm', permissions: { defaultMode: 'plan' } }), undefined);
  assert.equal(claude({ sandbox: { enabled: false } }), undefined);

  const codex = (body: string) => codexAdapter.checkTier!({ kind: 'content', text: body });
  assert.equal(codex('model=x\nmodel_reasoning_effort=high\n'), undefined);
  for (const key of ['sandbox_mode', 'approval_policy', 'sandbox_workspace_write.network_access', 'profiles.p.sandbox_mode', ' sandbox_permissions ', 'windows.sandbox']) {
    assert.equal(codex(`model=x\n${key}=1\n`), undefined, key);
  }
  assert.equal(codex('model=x\nwindows.sandbox="elevated"\n'), undefined);
  assert.equal(codex('model=x\nwindows={sandbox="elevated"}\n'), undefined);

  const dsh = (body: string) => dshAdapter.checkTier!({ kind: 'content', text: body });
  assert.equal(dsh('- id: agent-default-model\n  config:\n    model: m\n'), undefined);
  for (const id of ['sandbox-policy', 'approval', 'permission', 'sandbox', 'bash-sandbox', 'pwsh-sandbox']) {
    assert.equal(dsh(`- id: agent-default-model\n  config:\n    model: m\n- id: ${id}\n  config:\n    mode: danger-full-access\n`), undefined, id);
  }
  assert.equal(dsh(text('dsh/readonly.patch.linux.yml')), undefined);
});
