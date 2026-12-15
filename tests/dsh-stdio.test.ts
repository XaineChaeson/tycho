// Prevent promoting ordinary ACP to lead access or treating an observed call as safe to replay.
import './guard.ts';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { dshLeadFailure, dshLeadHandshake, dshLeadReady, dshSideAskReady } from '../adapters/dsh-lead.ts';

const recording = JSON.parse(readFileSync(new URL('./fixtures/dsh/0.3.0-rc.2-macos/stdio.json', import.meta.url), 'utf8'));
const { init, failures } = recording;

test('official stdio initialize lacks lead capabilities even with a matching synthetic catalog', () => {
  assert.equal(init.protocolVersion, 1);
  assert.equal(dshLeadHandshake(init), false);
  const catalog = (tools: string[]) => ({ _meta: { tychoLead: { tools } } });
  assert.equal(dshLeadReady(init, catalog(['mcp__tycho__echo']), ['echo']), false);
  assert.equal(dshSideAskReady(init, catalog([])), false);
});

test('the same native failure can follow zero or one echo, and neither API proves an error class', () => {
  assert.deepEqual(failures.before, failures.after);
  for (const group of [failures.errors, failures.messages]) {
    assert.equal(group.length, 3);
    for (const error of group) {
      assert.equal(error.code, -32603);
      assert.equal(Object.hasOwn(error, 'data'), false);
      assert.deepEqual(dshLeadFailure(error), { is_error: true, result: 'dsh 回合未确认完成' });
    }
  }
});

test('observed activity never supplies a missing quota classification prerequisite', () => {
  const failure = dshLeadFailure({ data: { tychoLeadCode: 'QUOTA', status: 402 } }, true);
  assert.equal(failure.tool_activity, true);
  assert.equal(failure.error_kind, undefined);
});
