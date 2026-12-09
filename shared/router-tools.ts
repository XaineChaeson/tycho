// Human-readable diagnostics for Router MCP tool-list mismatches so global banners never
// expose raw `JSON.stringify` arrays while preserving raw tool payloads for diagnostic details.
import { t } from './i18n.ts';

const MCP_PREFIX_RE = /^mcp__[^_]+__/;
// Matches legacy pre-formatted router mismatch strings so banners sanitize them safely too.
const RAW_TOOLS_MISMATCH_RE = /^(?:负责人工具列表不符[，,]\s*已停止|Router tool list mismatch,\s*stopped)[：:]\s*(\[[\s\S]*\]|undefined|null)\s*$/; // i18n-ignore

export function hasTychoTools(actual: unknown, expected: readonly string[]): boolean {
  if (!Array.isArray(actual) || actual.some((name) => typeof name !== 'string')) return false;
  const reported = new Set<unknown>(actual);
  return expected.every((name) => reported.has(name));
}

function shortToolName(name: string): string {
  return name.replace(MCP_PREFIX_RE, '');
}

function summarizeToolNames(names: readonly string[], limit = 3): string {
  const unique = [...new Set(names.filter(Boolean))];
  const sep = t('sh.listSep');
  if (unique.length <= limit) return unique.join(sep);
  return t('sh.labels.router.toolsListMore', {
    items: unique.slice(0, limit).join(sep),
    count: unique.length,
  });
}

export function formatRouterToolsMismatch(actual: unknown, expected?: readonly string[]): string {
  if (!Array.isArray(actual) || actual.length === 0) {
    return t('sh.labels.router.toolsMismatchEmpty');
  }
  const reported = actual.filter((item): item is string => typeof item === 'string' && item.trim() !== '');
  if (reported.length === 0) {
    return t('sh.labels.router.toolsMismatchEmpty');
  }
  const actualSummary = summarizeToolNames(reported.map(shortToolName));
  if (expected && expected.length > 0) {
    const reportedSet = new Set(reported);
    const missing = expected.filter((name) => !reportedSet.has(name)).map(shortToolName);
    if (missing.length > 0) {
      return t('sh.labels.router.toolsMismatchDiff', {
        missingCount: missing.length,
        missing: summarizeToolNames(missing),
        actual: actualSummary,
      });
    }
  }
  return t('sh.labels.router.toolsMismatchReturned', { actual: actualSummary });
}

export function sanitizeRouterBannerError(error: string, detail?: string | null): { text: string; detail?: string } {
  const trimmedDetail = detail?.trim() || undefined;
  const match = RAW_TOOLS_MISMATCH_RE.exec(error.trim());
  if (!match) {
    return trimmedDetail ? { text: error, detail: trimmedDetail } : { text: error };
  }
  const rawPayload = match[1]!;
  let parsed: unknown = null;
  if (rawPayload !== 'undefined' && rawPayload !== 'null') {
    try {
      parsed = JSON.parse(rawPayload);
    } catch {
      parsed = null;
    }
  }
  return {
    text: formatRouterToolsMismatch(parsed),
    detail: trimmedDetail ?? rawPayload,
  };
}
