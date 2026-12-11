// Only definite capacity errors can transfer a chat to another login. A bare HTTP 429,
// RESOURCE_EXHAUSTED or a generic "quota" diagnostic can also mean short-term throttling.
export function hardQuotaError(code: unknown, message: unknown): boolean {
  return (typeof code === 'string' && ['usage_limit_reached', 'model_requires_usage_credits', 'insufficient_quota',
    'usageLimitExceeded', 'insufficientCredits'].includes(code))
    || (typeof message === 'string' && /\b(?:usage limit (?:reached|exceeded)|(?:hit|reached) your (?:session |weekly |usage )?limit|insufficient (?:usage )?credits|quota (?:has been )?exhausted|insufficient_quota)\b/i.test(message));
}

export function hardQuotaResult(event: Record<string, unknown>): boolean {
  return event.is_error === true && event.api_error_status !== 401 && event.api_error_status !== 403 && (event.error_kind === 'quota'
    || hardQuotaError(event.api_error, event.result));
}
