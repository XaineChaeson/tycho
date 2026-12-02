import './guard.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { configCommand } from '../cli/config.ts';
import { realSystem } from '../cli/system.ts';
import type { Cli } from '../cli/system.ts';
import { compressReceiptForWakeup, compressUpstreamText } from '../service/ledger.ts';
import { createSettings, SETTINGS, settingVisibility } from '../service/settings.ts';
import { consoleApp, SHUTDOWN_TOKEN } from './console-helpers.ts';
import { fixture, USER } from './helpers.ts';

function fakeCli(dataDir: string, out: string[], err: string[]): Cli {
  const sys = realSystem();
  return {
    system: {
      ...sys,
      env: { ...sys.env, TYCHO_DATA: dataDir },
    },
    appRoot: process.cwd(),
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    timing: { pollMs: 20, stopWaitMs: 500, startWaitMs: 500 },
  };
}

test('settings visibility hides internal keys from default Console /api/settings while exposing them via ?include_internal=1 and ops token', async (t) => {
  const { get, send } = await consoleApp(t);

  // Sanity: we have standard, advanced, and internal keys registered.
  assert.equal(settingVisibility('ui.locale'), 'standard');
  assert.equal(settingVisibility('lead.dormantAfterDays'), 'advanced');
  assert.equal(settingVisibility('lead.softMaxActive'), 'internal');
  assert.equal(settingVisibility('context.receiptSummaryMaxChars'), 'internal');

  const defaultBody = await (await get('/api/settings')).json() as { settings: { key: string; visibility: string }[] };
  assert.ok(defaultBody.settings.some((s) => s.key === 'lead.dormantAfterDays'));
  assert.ok(defaultBody.settings.some((s) => s.key === 'thread.warmTtlHours'));
  assert.equal(
    defaultBody.settings.some((s) => s.visibility === 'internal'),
    false,
    '默认控制台设置页绝不渲染 internal 参数',
  );
  assert.equal(defaultBody.settings.some((s) => s.key === 'context.receiptSummaryMaxChars'), false);

  const allBody = await (await get('/api/settings?include_internal=1')).json() as { settings: { key: string; visibility: string }[] };
  assert.ok(allBody.settings.some((s) => s.key === 'context.receiptSummaryMaxChars' && s.visibility === 'internal'));
  assert.equal(allBody.settings.length, Object.keys(SETTINGS).filter((key) => key !== 'dispatch.order.light' && key !== 'dispatch.order.standard').length);

  // Ops CLI token can read, override, and reset internal settings without browser session cookie.
  const tokenHeaders = { Authorization: `Bearer ${SHUTDOWN_TOKEN}` };
  const opsGet = await get('/api/settings?include_internal=1', tokenHeaders);
  assert.equal(opsGet.status, 200);
  const opsPut = await send('PUT', '/api/settings/context.receiptSummaryMaxChars', { value: 900 }, tokenHeaders);
  assert.equal(opsPut.status, 200);
  const updated = await (await get('/api/settings?include_internal=1', tokenHeaders)).json() as { settings: { key: string; value: unknown; overridden: boolean }[] };
  const entry = updated.settings.find((s) => s.key === 'context.receiptSummaryMaxChars')!;
  assert.equal(entry.value, 900);
  assert.equal(entry.overridden, true);

  const opsReset = await send('DELETE', '/api/settings/context.receiptSummaryMaxChars', undefined, tokenHeaders);
  assert.equal(opsReset.status, 200);
  const reset = await (await get('/api/settings?include_internal=1', tokenHeaders)).json() as { settings: { key: string; value: unknown; overridden: boolean }[] };
  assert.equal(reset.settings.find((s) => s.key === 'context.receiptSummaryMaxChars')!.value, SETTINGS['context.receiptSummaryMaxChars'].default);
  assert.equal(reset.settings.find((s) => s.key === 'context.receiptSummaryMaxChars')!.overridden, false);
});

test('tycho config CLI lists, reads, parses human durations, sets, and resets settings offline against ledger.db', async (t) => {
  const f = fixture(t);
  const out: string[] = [];
  const err: string[] = [];
  const cli = fakeCli(f.dir, out, err);

  assert.equal(await configCommand(cli, ['list', '--json']), 0);
  const defaultList = (JSON.parse(out.join('\n')) as { settings: { key: string; visibility: string }[] }).settings;
  assert.equal(defaultList.some((s) => s.visibility === 'internal'), false);

  out.length = 0;
  assert.equal(await configCommand(cli, ['list', '--internal', '--json']), 0);
  const fullList = (JSON.parse(out.join('\n')) as { settings: { key: string; visibility: string }[] }).settings;
  assert.ok(fullList.some((s) => s.key === 'router.controlTimeoutMs' && s.visibility === 'internal'));

  // Set duration using human shorthand (`20s` -> 20000 ms) and integer days (`7`).
  out.length = 0;
  assert.equal(await configCommand(cli, ['set', 'router.controlTimeoutMs', '20s']), 0);
  out.length = 0;
  assert.equal(await configCommand(cli, ['get', 'router.controlTimeoutMs', '--json']), 0);
  const got = JSON.parse(out.join('\n')) as { key: string; value: number; overridden: boolean };
  assert.equal(got.value, 20_000);
  assert.equal(got.overridden, true);

  out.length = 0;
  assert.equal(await configCommand(cli, ['set', 'lead.dormantAfterDays', '7']), 0);
  out.length = 0;
  assert.equal(await configCommand(cli, ['get', 'lead.dormantAfterDays']), 0);
  assert.match(out[0]!, /lead\.dormantAfterDays = 7/);

  out.length = 0;
  assert.equal(await configCommand(cli, ['reset', 'router.controlTimeoutMs']), 0);
  out.length = 0;
  assert.equal(await configCommand(cli, ['get', 'router.controlTimeoutMs', '--json']), 0);
  assert.equal((JSON.parse(out.join('\n')) as { overridden: boolean }).overridden, false);
  assert.deepEqual(err, []);
});

test('full-chain receipt compression bounds wakeup payload while keeping full raw receipt_json in SQLite', (t) => {
  const f = fixture(t);
  createSettings({ ledger: f.ledger }).set('context.receiptSummaryMaxChars', 300, USER);

  // Short receipt stays identical (backward-compatible).
  const shortReceipt = { status: 'done', summary: '简短结论' };
  assert.deepEqual(compressReceiptForWakeup(shortReceipt, 'run-short', 300), shortReceipt);

  // Long prose compresses deterministically and points to get_run_report.
  const longProse = '详细分析报告内容。'.repeat(120);
  const compressed = compressUpstreamText(longProse, 300, 'get_run_report(run_id="r1")');
  assert.equal(compressed.truncated, true);
  assert.ok(compressed.text.length <= 360);
  assert.match(compressed.text, /get_run_report/);

  // Real settlement path: wakeup internal message is compressed, DB run.receipt_json stays 100% raw.
  const { run } = f.runningRun();
  f.ledger.settleRun(run.id, 0, {
    status: 'done',
    summary: longProse,
    artifacts: [{ kind: 'report', ref: 'analysis.md' }],
  });

  const savedRun = f.ledger.getRun(run.id);
  const rawReceipt = JSON.parse(savedRun.receipt_json!) as { summary: string };
  assert.equal(rawReceipt.summary, longProse, '原始 receipt_json 必须完整保留在账本中');

  const internalMsgs = f.ledger.listMessages({ projectId: f.projectId, limit: 20 })
    .filter((m) => m.channel === 'internal' && m.text.includes(run.task_id));
  assert.equal(internalMsgs.length, 1);
  const jsonStart = internalMsgs[0]!.text.indexOf('{');
  const payload = JSON.parse(internalMsgs[0]!.text.slice(jsonStart)) as {
    receipt: { summary: string; summary_truncated?: boolean; summary_original_chars?: number; report_ref?: { run_id: string; tool: string } };
  };
  assert.equal(payload.receipt.summary_truncated, true);
  assert.equal(payload.receipt.summary_original_chars, longProse.length);
  assert.deepEqual(payload.receipt.report_ref, { run_id: run.id, tool: 'get_run_report' });
  assert.ok(payload.receipt.summary.length < longProse.length);
});
