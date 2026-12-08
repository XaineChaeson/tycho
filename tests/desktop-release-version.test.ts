// Changed desktop trees must use a version that installed clients recognize as newer.
import './guard.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isNewerDesktopVersion } from '../scripts/check-desktop-version.ts';

test('desktop releases compare the major, minor and patch as unsigned integers', () => {
  for (const [candidate, previous, expected] of [
    ['0.2.3', '0.2.4', false],
    ['0.2.4', '0.2.4', false],
    ['0.2.5', '0.2.4', true],
    ['0.2.10', '0.2.9', true],
    ['0.10.0', '0.9.99', true],
    ['1.0.0', '0.99.99', true],
    ['0.2.5', 'v0.2.5-rc.1', false],
    ['0.2.5-rc.1', 'app-v0.2.4+build', true],
    ['1.0.9007199254740993', '1.0.9007199254740992', true],
    ['18446744073709551616.0.0', '1.0.0', false],
    ['1.2', '1.1.0', false],
    ['1.2.0', 'invalid', false],
  ] as const) {
    assert.equal(isNewerDesktopVersion(candidate, previous), expected, candidate + ' vs ' + previous);
  }
});
