// Guards that an outage banner quoted inside ordinary prose is never thrown away as a provider
// failure, and that a bare "invalid api key" or "429" is never read as something worth retrying:
// the shared matcher answers "does this text look like a network outage", and only the callers
// may decide that auth or quota outranks that answer.
import './guard.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { isGeminiInlineErrorBanner, isTransientNetworkError } from '../shared/transient-error.ts';

test('isTransientNetworkError recognises every recorded provider and socket wording', () => {
  const transient = [
    'There was a network issue connecting to the server',
    'Our servers are experiencing high traffic right now',
    'workspace routing discovery timed out',
    'workspace routing discovery failed',
    'read ECONNRESET',
    'connect ETIMEDOUT 1.2.3.4:443',
    'connect ECONNREFUSED 127.0.0.1:8799',
    'getaddrinfo ENOTFOUND api.example.com',
    'getaddrinfo EAI_AGAIN api.example.com',
    'write EPIPE',
    'socket hang up',
    'fetch failed',
    'network error',
    'network timeout',
    'network issue',
    'TLS connection closed',
    'TLS handshake failure',
    'received GOAWAY',
    'UNAVAILABLE',
    'HTTP 502',
    'status 503',
    '504 Gateway Time-out',
    'bad gateway',
    'service unavailable',
    'gateway timeout',
    'upstream connect error or disconnect/reset before headers',
  ];
  for (const text of transient) assert.equal(isTransientNetworkError(text), true, text);
});

test('isTransientNetworkError is case-insensitive and does not decide auth or quota', () => {
  for (const text of ['econnreset', 'Socket Hang Up', 'FETCH FAILED', 'Bad Gateway', 'unavailable', 'Network Error']) {
    assert.equal(isTransientNetworkError(text), true, text);
  }
  // These two end a round as auth/quota and must be classified by the caller before this matcher
  // is consulted; the matcher itself refusing them is what keeps that priority honest.
  assert.equal(isTransientNetworkError('invalid api key'), false);
  assert.equal(isTransientNetworkError('429 Too Many Requests'), false);
  assert.equal(isTransientNetworkError('402 Payment Required'), false);
  assert.equal(isTransientNetworkError(''), false);
  assert.equal(isTransientNetworkError('a plain answer with no outage wording'), false);
});

test('isGeminiInlineErrorBanner matches only the standalone banner, never quoted prose', () => {
  const banners = [
    '⚠ There was a network issue connecting to the server, please try again.',
    '\n  ⚠ Our servers are experiencing high traffic right now, please try again in a minute.\n ',
    '⚠ There was a network issue connecting to the server, please try again. (UNAVAILABLE (code 503): The service is unavailable)',
    '⚠ Our servers are experiencing high traffic right now, please try again in a minute. (UNAVAILABLE (code 503): upstream connect error)',
  ];
  for (const text of banners) assert.equal(isGeminiInlineErrorBanner(text), true, JSON.stringify(text));

  const prose = [
    '例如报错 ⚠ There was a network issue connecting to the server, please try again. 这种情况要重试',
    'The banner reads: ⚠ Our servers are experiencing high traffic right now, please try again in a minute.',
    '⚠ 你好',
    '⚠ There was a network issue connecting to the server, please try again. And then it recovered.',
    '',
    '   ',
  ];
  for (const text of prose) assert.equal(isGeminiInlineErrorBanner(text), false, JSON.stringify(text));
});
