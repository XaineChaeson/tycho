export interface Receipt {
  status?: unknown;
  summary?: unknown;
  ask?: unknown;
  later?: unknown;
  [key: string]: unknown;
}

export function recognizedReceipt(receipt: Receipt | null): receipt is Receipt {
  return receipt !== null && (receipt.status === 'done' || receipt.status === 'failed' || receipt.status === 'waiting');
}

export function receiptExitConflict(code: number, reason?: string): string {
  const exit = `进程退出码 ${code}`;
  const detail = reason?.startsWith(exit) ? reason : `${exit}，${reason || '原因不明'}`;
  return `${detail}。已收到回执但未采用，请先核对原轮交付和外部操作，再决定是否继续`;
}

export interface CompressedSummary {
  text: string;
  truncated: boolean;
  original_chars: number;
}

// Bounds prose summaries injected into upstream Router / Domain Lead contexts so long
// Worker reports or verbose milestone updates never cause Context Rot. Full text always
// stays in `run.receipt_json` / `run_report` / `project_file` and is readable on demand.
export function compressUpstreamText(text: string, maxChars: number, hintTool = 'get_run_report'): CompressedSummary {
  const limit = Math.max(100, Math.floor(maxChars));
  const original = text.length;
  if (original <= limit) return { text, truncated: false, original_chars: original };
  const suffix = `…（已截断，原文共 ${original} 字符，完整正文请用 ${hintTool} 读取）`;
  const keep = Math.max(40, limit - suffix.length);
  return {
    text: `${text.slice(0, keep).trimEnd()}${suffix}`,
    truncated: true,
    original_chars: original,
  };
}

const PRESERVED_RECEIPT_KEYS = new Set(['status', 'pr', 'branch', 'commit', 'head', 'base', 'tag', 'version', 'report_ref']);

export function compressReceiptForWakeup(receipt: Receipt | null, runId: string, maxChars: number): Receipt | null {
  if (receipt === null) return null;
  const limit = Math.max(100, Math.floor(maxChars));
  let anyTruncated = false;
  let summaryOriginalChars: number | undefined;
  const out: Receipt = {};
  for (const [key, value] of Object.entries(receipt)) {
    if (typeof value === 'string' && !PRESERVED_RECEIPT_KEYS.has(key) && value.length > limit) {
      const compressed = compressUpstreamText(value, limit, 'get_run_report');
      out[key] = compressed.text;
      anyTruncated = true;
      if (key === 'summary') summaryOriginalChars = compressed.original_chars;
    } else {
      out[key] = value;
    }
  }
  if (!anyTruncated) return receipt;
  out.summary_truncated = true;
  if (summaryOriginalChars !== undefined) out.summary_original_chars = summaryOriginalChars;
  if (out.report_ref === undefined) out.report_ref = { run_id: runId, tool: 'get_run_report' };
  return out;
}

export function inferPlainProseSummary(finalReply: string): string {
  const firstParagraph = finalReply.trim().split(/\r?\n\s*\r?\n/)[0] ?? '';
  const firstLine = firstParagraph
    .split(/\r?\n/)
    .map((line) => line.replace(/^#+\s*/, '').trim())
    .find((line) => line.length > 0) ?? finalReply.trim();
  return firstLine.length > 200 ? `${firstLine.slice(0, 199)}…` : firstLine;
}
