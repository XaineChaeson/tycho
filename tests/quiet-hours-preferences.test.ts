// Guards the six owner-facing notification preferences and the internal sweep boundary.
import './guard.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { settingVisibility } from '../service/settings.ts';

test('owners can change quiet hours and digest timing through standard settings', () => {
  for (const key of ['push.quietHoursEnabled', 'push.quietHoursStart', 'push.quietHoursEnd',
    'push.quietHoursUtcOffsetMinutes', 'push.quietHoursAllowUrgentBypass', 'push.digestWindowMs'] as const) {
    assert.equal(settingVisibility(key), 'standard', key);
  }
  for (const key of ['service.pushTickMs','outbox.giveUpAfterMs','outbox.retryFirstMs','outbox.retryMaxMs'] as const) {
    assert.equal(settingVisibility(key), 'internal', key);
  }
});
