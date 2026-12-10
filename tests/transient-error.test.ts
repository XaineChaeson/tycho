// Guards that an outage banner quoted inside ordinary prose is never thrown away as a provider
// failure, that a bare "invalid api key" or "429" is never read as something worth retrying, and
// that the provider's own refusal of a request is told apart from a link that broke: the shared
// matcher answers "does this text look like a network outage", and only the callers may decide
// that auth or quota outranks that answer.
import './guard.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { geminiInlineErrorKind, isGeminiInlineErrorBanner, isTransientNetworkError } from '../shared/transient-error.ts';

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

test('geminiInlineErrorKind tells a broken link from a request the provider refused', () => {
  const network = [
    '⚠ There was a network issue connecting to the server, please try again.',
    '⚠ Our servers are experiencing high traffic right now, please try again in a minute.',
    '⚠ Our servers are experiencing high traffic right now, please try again in a minute. (UNAVAILABLE (code 503): upstream connect error)',
    // A banner that names the status instead of the wording: UNAVAILABLE and a 5xx are the link.
    '⚠ UNAVAILABLE (code 503): The service is unavailable',
    '⚠ DEADLINE_EXCEEDED (code 504): Deadline exceeded',
    '⚠ INTERNAL (code 500): Internal error encountered.',
  ];
  for (const text of network) assert.equal(geminiInlineErrorKind(text), 'transient_network', JSON.stringify(text));

  // The recorded one that motivated this reading: the provider refuses the request itself, which
  // the same request would meet again — so the session that asked it must not be resumed.
  const refused = [
    '⚠ INVALID_ARGUMENT (code 400): Request contains an invalid argument.',
    '\n ⚠ FAILED_PRECONDITION (code 400): The request is not valid.\n',
    '⚠ PERMISSION_DENIED (code 403): The caller does not have permission',
  ];
  for (const text of refused) assert.equal(geminiInlineErrorKind(text), 'request_rejected', JSON.stringify(text));

  // Only a banner and nothing else: a member quoting one, or a sentence that merely begins with
  // the warning sign, is somebody's answer and is no failure at all. A banner is one line: a
  // message that goes on past it is prose about the banner, not the banner.
  const notABanner = [
    '例如报错 ⚠ INVALID_ARGUMENT (code 400): Request contains an invalid argument. 这种情况要重试',
    'The banner reads: ⚠ UNAVAILABLE (code 503): The service is unavailable',
    '⚠ INVALID_ARGUMENT (code 400): Request contains an invalid argument. And then it recovered.\n其实还能继续',
    '⚠ 你好',
    '⚠',
    '',
    '   ',
  ];
  for (const text of notABanner) assert.equal(geminiInlineErrorKind(text), null, JSON.stringify(text));
});
