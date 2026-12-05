// One place that says whether an executor's own words mean "the network between us and the
// provider broke, try again", as opposed to "your credentials are gone" or "your quota is
// used up". Those three end a round in three different ways: credentials and quota need the
// owner or a rest, a transient network failure may simply be tried again. Every caller asks
// `auth` and `quota` FIRST and only falls back to this reading, so a 401/403 or a 429 can
// never be mistaken for something worth silently retrying.
//
// The wordings are the ones recorded in `tests/fixtures/` and in the incidents that motivated
// this module: Claude Code's `There was a network issue connecting to the server`, Anthropic's
// overload notice, Gemini/`agy`'s `UNAVAILABLE (code 503)` banner, Codex's app-server
// reconnects, and the plain Node/undici socket errors underneath all of them.
const TRANSIENT_NETWORK = new RegExp(
  [
    'There was a network issue connecting to the server',
    'Our servers are experiencing high traffic right now',
    'workspace routing discovery (?:timed out|failed)',
    '\\bE(?:CONNRESET|TIMEDOUT|CONNREFUSED|NOTFOUND|AI_AGAIN|PIPE)\\b',
    'socket hang up',
    'fetch failed',
    'network (?:error|timeout|issue)',
    'TLS (?:connection|handshake)',
    '\\bGOAWAY\\b',
    '\\bUNAVAILABLE\\b',
    '\\b50[234]\\b',
    'bad gateway',
    'service unavailable',
    'gateway timeout',
    'upstream connect error',
  ].join('|'),
  'i',
);

export function isTransientNetworkError(text: string): boolean {
  if (typeof text !== 'string' || text === '') return false;
  return TRANSIENT_NETWORK.test(text);
}

// `agy acp` reports a provider outage as a message chunk of its own that is exactly this and
// nothing else, optionally carrying the ACP error behind it:
//
//   ⚠ There was a network issue connecting to the server, please try again.
//   ⚠ Our servers are experiencing high traffic right now, please try again in a minute.
//     (UNAVAILABLE (code 503): ...)
//
// Anchored on both ends on purpose. A member quoting or discussing the banner in ordinary prose
// (`例如报错 ⚠ There was a network issue...`) is a message like any other and must never be
// thrown away: it is somebody's actual answer.
const GEMINI_INLINE_ERROR_BANNER = new RegExp(
  '^\\s*⚠\\s*(?:'
  + 'There was a network issue connecting to the server, please try again\\.'
  + '|Our servers are experiencing high traffic right now, please try again in a minute\\.'
  + ')(?:\\s*\\(UNAVAILABLE \\(code 503\\):[\\s\\S]*\\))?\\s*$',
);

export function isGeminiInlineErrorBanner(text: string): boolean {
  if (typeof text !== 'string' || text.trim() === '') return false;
  return GEMINI_INLINE_ERROR_BANNER.test(text);
}
