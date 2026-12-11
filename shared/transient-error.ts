import { geminiHardQuota, geminiModelQuotaBanner } from './provider-quota.ts';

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

// `agy acp` reports a provider failure as a message chunk of its own that is exactly the banner
// and nothing else. Two shapes are recorded, the second one carrying the ACP error behind it:
//
//   ⚠ There was a network issue connecting to the server, please try again.
//   ⚠ Our servers are experiencing high traffic right now, please try again in a minute.
//     (UNAVAILABLE (code 503): ...)
//   ⚠ INVALID_ARGUMENT (code 400): Request contains an invalid argument.
//
// Anchored on both ends, and on one line, on purpose. A member quoting or discussing the banner in
// ordinary prose (`例如报错 ⚠ There was a network issue...`) is a message like any other and must
// never be thrown away: it is somebody's actual answer. What anchoring cannot tell apart is an
// answer that *is* nothing but this shape — the provider's own wording and the member's are then
// the same text — and the chunk is the provider's own, so the shape is taken for what it says.
const GEMINI_INLINE_ERROR_BANNER = new RegExp(
  '^\\s*⚠\\s*(?:'
  + '(?<network>'
  + 'There was a network issue connecting to the server, please try again\\.'
  + '|Our servers are experiencing high traffic right now, please try again in a minute\\.'
  + ')'
  + '(?:\\s*\\([A-Za-z][A-Za-z0-9_]*\\s*\\(code\\s*[0-9]+\\)\\s*:[\\s\\S]*\\))?'
  + '|(?<status>[A-Za-z][A-Za-z0-9_]*)\\s*\\(code\\s*(?<code>[0-9]+)\\)\\s*:[^\\n]*'
  + ')\\s*$',
);

// The provider statuses that mean the link broke rather than the request being wrong. `INTERNAL`
// and `UNKNOWN` are here because that is what a proxy in front of the provider answers with when
// it cannot reach it; a status that is not one of these and not a 5xx is the provider's own
// refusal of the request, which the same request would meet again.
const GEMINI_NETWORK_STATUS = /^(?:UNAVAILABLE|DEADLINE_EXCEEDED|ABORTED|INTERNAL|UNKNOWN)$/;

export type GeminiInlineErrorKind = 'quota' | 'rate_limited' | 'transient_network' | 'request_rejected';

// Which of the two a banner is, or null when the text is not one. The two end a round differently:
// a broken link may simply be tried again, while a refused request is the provider's answer about
// the request itself — the session it was asked in is not necessarily usable afterwards, so the
// Host destroys that context instead of resuming it (service/session-host.ts).
export function geminiInlineErrorKind(text: string): GeminiInlineErrorKind | null {
  if (typeof text !== 'string' || text.trim() === '') return null;
  if (geminiModelQuotaBanner(text)) return 'quota';
  const match = GEMINI_INLINE_ERROR_BANNER.exec(text);
  if (!match) return null;
  if (match.groups?.network !== undefined) return 'transient_network';
  const status = (match.groups?.status ?? '').toUpperCase();
  const code = Number(match.groups?.code ?? '');
  if (code === 429 || status === 'RESOURCE_EXHAUSTED') return geminiHardQuota(status, text) ? 'quota' : 'rate_limited';
  if (code >= 500 && code <= 599) return 'transient_network';
  if (GEMINI_NETWORK_STATUS.test(status)) return 'transient_network';
  return 'request_rejected';
}

export function isGeminiInlineErrorBanner(text: string): boolean {
  return geminiInlineErrorKind(text) !== null;
}
