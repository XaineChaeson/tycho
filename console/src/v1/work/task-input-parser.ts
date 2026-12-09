// Parses `task_input.text` once at the presentation boundary: recognizes structured approval Q&A
// JSON payloads written by `ledger.answerApproval` / `auto_proceed` (direct arrays, single objects,
// wrapped payloads, fenced JSON blocks, or double-encoded JSON strings) and normalizes escaped
// newline prose safely so raw JSON brackets and literal `\n` sequences never leak into the UI.
import { goalPreview } from '@/lib/timeline';

export interface ParsedQaItem {
  question: string;
  context?: string;
  answer: string;
  autoProceeded?: boolean;
}

export type ParsedTaskInput =
  | {
      kind: 'approval_qa';
      items: ParsedQaItem[];
      prefix?: string;
      suffix?: string;
      totalChars: number;
      isLong: boolean;
    }
  | {
      kind: 'markdown';
      text: string;
      preview: string;
      totalChars: number;
      isLong: boolean;
    };

const LONG_INPUT_CHARS = 300;
const LONG_INPUT_LINES = 6;
const FENCED_JSON_RE = /```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// Converts double-escaped `\n` / `\r\n` / `\t` markers outside inline or fenced code into real
// whitespace while leaving Windows file paths (e.g. `D:\node`, `\new\file`) untouched.
export function normalizeEscapedProse(raw: string): string {
  if (!raw.includes('\\n') && !raw.includes('\\r') && !raw.includes('\\t')) return raw;
  const hasRealNewline = raw.includes('\n');
  const hasExplicitEscapedBreak = /\\r\\n|\\n\\n|\\n(?:\s*(?:\d+\.|[-*+]|#{1,6}\s|\*\*))/.test(raw);
  if (hasRealNewline && !hasExplicitEscapedBreak) return raw;

  // Split around fenced code blocks and inline code spans so literal escapes inside code survive.
  const segments = raw.split(/(```[\s\S]*?```|`[^`\n]+`)/g);
  return segments
    .map((segment, index) => {
      if (index % 2 === 1) return segment;
      return segment
        .replace(/\\r\\n/g, '\n')
        .replace(/(^|[^:\\/A-Za-z0-9_])\\n/g, '$1\n')
        .replace(/\\n(?=\s*(?:\n|\d+\.|[-*+]|#{1,6}\s|\*\*|[\u4e00-\u9fff]|$))/g, '\n')
        .replace(/\\t/g, '  ');
    })
    .join('');
}

function stringifyAnswer(value: unknown): string {
  if (typeof value === 'string') return normalizeEscapedProse(value).trim();
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) {
    return value
      .map((item) => stringifyAnswer(item))
      .filter(Boolean)
      .join('\n');
  }
  if (isRecord(value)) {
    const picked = value.answer ?? value.text ?? value.value ?? value.label;
    if (picked !== undefined) return stringifyAnswer(picked);
    try {
      return JSON.stringify(value, null, 2);
    } catch {
      return String(value);
    }
  }
  return '';
}

function toQaItem(entry: unknown): ParsedQaItem | null {
  if (!isRecord(entry)) return null;
  const rawQuestion = typeof entry.question === 'string'
    ? entry.question
    : typeof entry.prompt === 'string'
      ? entry.prompt
      : null;
  if (!rawQuestion || !rawQuestion.trim()) return null;
  if (!('answer' in entry) && !('reply' in entry) && !('response' in entry)) return null;

  const rawAnswer = 'answer' in entry ? entry.answer : 'reply' in entry ? entry.reply : entry.response;
  const rawContext = typeof entry.context === 'string'
    ? entry.context
    : typeof entry.about === 'string'
      ? entry.about
      : undefined;

  const question = normalizeEscapedProse(rawQuestion).trim();
  const context = rawContext ? normalizeEscapedProse(rawContext).trim() || undefined : undefined;
  const answer = stringifyAnswer(rawAnswer);
  const autoProceeded = entry.auto_proceeded === true || entry.autoProceeded === true ? true : undefined;

  return {
    question,
    ...(context ? { context } : {}),
    answer,
    ...(autoProceeded ? { autoProceeded } : {}),
  };
}

function extractQaItems(parsed: unknown): ParsedQaItem[] | null {
  if (typeof parsed === 'string') {
    const nested = tryJsonParse(parsed);
    return nested === undefined ? null : extractQaItems(nested);
  }
  if (Array.isArray(parsed)) {
    if (parsed.length === 0) return null;
    const items = parsed.map(toQaItem);
    return items.every((item): item is ParsedQaItem => item !== null) ? items : null;
  }
  if (isRecord(parsed)) {
    const single = toQaItem(parsed);
    if (single) return [single];
    for (const key of ['answers', 'qa', 'items', 'decisions', 'questions']) {
      if (Array.isArray(parsed[key])) {
        const items = extractQaItems(parsed[key]);
        if (items) return items;
      }
    }
  }
  return null;
}

function tryJsonParse(raw: string): unknown | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const first = trimmed[0];
  if (first !== '[' && first !== '{' && first !== '"') return undefined;
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return undefined;
  }
}

function countLines(text: string): number {
  let lines = 1;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) lines += 1;
  }
  return lines;
}

function isLongText(text: string): boolean {
  return text.length > LONG_INPUT_CHARS || countLines(text) > LONG_INPUT_LINES;
}

// Finds a balanced top-level `[...]` JSON slice embedded inside surrounding prose (for example
// `审批答复：\n[{"question":...}]`).
function findEmbeddedJsonArray(text: string): { prefix: string; json: string; suffix: string } | null {
  const fenced = FENCED_JSON_RE.exec(text);
  if (fenced && fenced[1]) {
    const start = fenced.index;
    const end = start + fenced[0].length;
    return {
      prefix: text.slice(0, start).trim(),
      json: fenced[1].trim(),
      suffix: text.slice(end).trim(),
    };
  }

  const start = text.indexOf('[{');
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === '[') {
      depth += 1;
    } else if (ch === ']') {
      depth -= 1;
      if (depth === 0) {
        return {
          prefix: text.slice(0, start).trim(),
          json: text.slice(start, i + 1),
          suffix: text.slice(i + 1).trim(),
        };
      }
    }
  }
  return null;
}

export function parseTaskInput(rawText: string): ParsedTaskInput {
  const trimmed = rawText.trim();

  // 1. Direct JSON payload (array, single Q&A object, wrapped object, or double-encoded string).
  const direct = tryJsonParse(trimmed);
  if (direct !== undefined) {
    const items = extractQaItems(direct);
    if (items) {
      const totalChars = items.reduce((acc, item) => acc + item.question.length + (item.context?.length ?? 0) + item.answer.length, 0);
      const isLong = items.some((item) => isLongText(item.answer)) || totalChars > LONG_INPUT_CHARS;
      return { kind: 'approval_qa', items, totalChars, isLong };
    }
  }

  // 2. Embedded or fenced JSON array surrounded by brief prefix/suffix prose.
  const embedded = findEmbeddedJsonArray(trimmed);
  if (embedded) {
    const parsed = tryJsonParse(embedded.json);
    const items = parsed !== undefined ? extractQaItems(parsed) : null;
    if (items) {
      const totalChars = items.reduce((acc, item) => acc + item.question.length + (item.context?.length ?? 0) + item.answer.length, 0);
      const isLong = items.some((item) => isLongText(item.answer)) || totalChars > LONG_INPUT_CHARS;
      return {
        kind: 'approval_qa',
        items,
        ...(embedded.prefix ? { prefix: normalizeEscapedProse(embedded.prefix) } : {}),
        ...(embedded.suffix ? { suffix: normalizeEscapedProse(embedded.suffix) } : {}),
        totalChars,
        isLong,
      };
    }
  }

  // 3. Ordinary plain text / Markdown instruction.
  const text = normalizeEscapedProse(trimmed);
  return {
    kind: 'markdown',
    text,
    preview: goalPreview(text, 110),
    totalChars: text.length,
    isLong: isLongText(text),
  };
}
