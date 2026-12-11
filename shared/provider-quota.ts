// Only definite capacity errors can transfer a chat to another login. A bare HTTP 429,
// RESOURCE_EXHAUSTED or a generic "quota" diagnostic can also mean short-term throttling.
const HARD_LIMIT_CODES = new Set(['usage_limit_reached', 'model_requires_usage_credits', 'insufficient_quota',
  'usageLimitExceeded', 'insufficientCredits']);
const HARD_LIMIT_TEXT = /\b(?:usage limit (?:reached|exceeded)|(?:hit|reached) your (?:session |weekly |usage )?limit|insufficient (?:usage )?credits|(?:daily|weekly|monthly|subscription) quota (?:has been )?exhausted|insufficient_quota)\b/i;
const SHORT_RATE = /requests?\s*per\s*(?:minute|second)|tokens?\s*per\s*(?:minute|second)|\b(?:rpm|tpm|rps)\b/i;

export function hardQuotaError(code: unknown, message: unknown): boolean {
  if (typeof code === 'string' && HARD_LIMIT_CODES.has(code)) return true;
  return typeof message === 'string' && !SHORT_RATE.test(message) && HARD_LIMIT_TEXT.test(message);
}

// Antigravity names both the exhausted model allowance and its reset window. A
// capacity problem alone can mean temporary provider overload.
const GEMINI_MODEL_RESET = /\bYou have exhausted your capacity on this model\.\s+Your quota will reset after\s+(?:\d+(?:\.\d+)?(?:ms|[dhms]))+\b/i;

const GEMINI_RESET_BANNER = new RegExp(
  '^\\s*⚠\\s*' + GEMINI_MODEL_RESET.source + '\\.?'
  + '(?:\\s*\\(RESOURCE_EXHAUSTED \\(code 429\\):[^\\n]*\\))?\\s*$', 'i',
);

export function geminiModelQuotaBanner(text: string): boolean {
  return GEMINI_RESET_BANNER.test(text);
}

export function geminiHardQuota(code: unknown, message: unknown): boolean {
  return hardQuotaError(code, message) || (typeof message === 'string' && !SHORT_RATE.test(message) && GEMINI_MODEL_RESET.test(message));
}

export function hardQuotaResult(event: Record<string, unknown>): boolean {
  return event.is_error === true && event.api_error_status !== 401 && event.api_error_status !== 403 && (event.error_kind === 'quota'
    || hardQuotaError(event.api_error, event.result));
}
