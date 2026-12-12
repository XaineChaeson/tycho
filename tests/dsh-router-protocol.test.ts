// Guards against accepting an unpatched dsh or a partial tool roster, and retrying an ambiguous result.
import './guard.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { dshLeadFailure, dshLeadReady } from '../adapters/dsh-lead.ts';
import { npmCmdScript } from '../node/launch.ts';
import { previewWindowsShim } from '../scripts/dsh-lead-preview.ts';

test('Windows can resolve the separate lead preview command directly to its Node entry', () => {
  assert.equal(npmCmdScript('C:\\preview\\bin\\dsh-lead-preview.cmd', () => previewWindowsShim('dsh-lead-preview.mjs')),
    'C:\\preview\\bin\\dsh-lead-preview.mjs');
});

test('only the negotiated native version and exact registered tool names may start a lead', () => {
  const protocol = { _meta: { tychoLead: { version: 1, receipts: true } } };
  const session = { _meta: { tychoLead: { tools: ['mcp__tycho__b', 'mcp__tycho__a'] } } };
  assert.equal(dshLeadReady(protocol, session, ['a', 'b']), true);
  assert.equal(dshLeadReady({}, session, ['a', 'b']), false);
  assert.equal(dshLeadReady({ _meta: { tychoLead: { version: 1 } } }, session, ['a', 'b']), false);
  assert.equal(dshLeadReady(protocol, {}, ['a', 'b']), false);
  assert.equal(dshLeadReady(protocol, session, ['a']), false);
  assert.equal(dshLeadReady(protocol, session, ['a', 'a']), false);
});

test('only native quota evidence with an explicit tool-activity observation can reach quota handling', () => {
  const failure = (code: string, status: number, toolActivity?: boolean) =>
    dshLeadFailure({ data: { tychoLeadCode: code, status, toolActivity } });
  assert.deepEqual(failure('AUTH', 401, false), {
    is_error: true, result: 'dsh authentication required', api_error_status: 401, tool_activity: false,
  });
  assert.equal(failure('QUOTA', 402, false).error_kind, 'quota');
  assert.equal(failure('QUOTA', 402, true).tool_activity, true);
  assert.equal(failure('QUOTA', 402).error_kind, undefined);
  assert.equal(failure('RATE_LIMIT', 429, false).error_kind, undefined);
  assert.equal(failure('QUOTA', 401, false).error_kind, undefined);
  assert.equal(dshLeadFailure({ message: 'usage limit reached; private metadata' }).result, 'dsh 回合未确认完成');
});
