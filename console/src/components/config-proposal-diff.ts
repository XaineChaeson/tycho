// Structured Before -> After diff extractor for Tycho ConfigProposalRecord entries.
// Parses dispatch priority slots, project machine lists, project router bindings,
// JSON objects, and scalar parameters into human-readable rows with zero bare ULIDs.
import type { ConfigProposalRecord } from '@/lib/types';
import { humanizeDisplayPath } from '@/v1/primitives';
import type { ActionCardCopyKey } from './action-card-copy';

export interface ProposalDiffRow {
  id: string;
  labelKey?: ActionCardCopyKey;
  label?: string;
  before: string;
  after: string;
  changed: boolean;
  mono: boolean;
}

const SLOT_SEGMENT_RE = /(P1|P2|停用):\[([^\]]*)\]/g; // i18n-ignore
const ROUTER_BINDING_RE = /^(.+?)\s*\((light|standard)\)\s*$/i;
const QUOTED_SUMMARY_RE = /「([^」]+)」/g; // i18n-ignore
const TECHNICAL_VALUE_RE = /\d|^[a-z0-9._:/-]+$/i;

function cleanText(raw: string | null | undefined): string {
  return humanizeDisplayPath((raw ?? '').trim());
}

function parseSlotsText(raw: string): Record<'P1' | 'P2' | 'OFF', string> | null {
  const text = cleanText(raw);
  if (!text) return null;
  const result: Record<'P1' | 'P2' | 'OFF', string> = { P1: '', P2: '', OFF: '' };
  let matched = false;
  for (const match of text.matchAll(SLOT_SEGMENT_RE)) {
    matched = true;
    const lane = match[1];
    const value = (match[2] ?? '').trim();
    if (lane === 'P1') result.P1 = value;
    else if (lane === 'P2') result.P2 = value;
    else result.OFF = value;
  }
  return matched ? result : null;
}

function tryParseJsonObject(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return null;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Non-JSON text falls through to scalar parsing.
  }
  return null;
}

function stringifyJsonField(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return cleanText(value);
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return value.map(stringifyJsonField).filter(Boolean).join(', ');
  try {
    return Object.entries(value).map(([key, entry]) => cleanText(key) + ' · ' + stringifyJsonField(entry)).join(', ');
  } catch {
    return cleanText(String(value));
  }
}

function extractScalarLabel(summary: string): { labelKey?: ActionCardCopyKey; label?: string } {
  const cleanSummary = cleanText(summary);
  if (/机器/.test(cleanSummary)) { // i18n-ignore
    return { labelKey: 'wave2e.card.diffMachinesField' };
  }
  const quoted = [...cleanSummary.matchAll(QUOTED_SUMMARY_RE)].map((m) => m[1]?.trim() ?? '').filter(Boolean);
  if (/全局参数/.test(cleanSummary) && quoted.length > 0) { // i18n-ignore
    return { label: quoted[0] };
  }
  if (/最大并行会话数/.test(cleanSummary)) { // i18n-ignore
    return { labelKey: 'wave2e.card.diffMaxRuns' };
  }
  if (quoted.length === 1) return { label: quoted[0] };
  if (quoted.length > 1) return { label: quoted[quoted.length - 1] };
  return { labelKey: 'wave2e.card.diffFallbackField' };
}

export function humanizeProposalSummary(summary: string): string {
  // Align v1 Console agent terminology ("智能体") without mutating proper nouns or losing meaning.
  return cleanText(summary).replace(/项目「/g, '「'); // i18n-ignore
}

export function parseProposalDiff(proposal: Pick<ConfigProposalRecord, 'summary' | 'before_text' | 'after_text' | 'diff'>): ProposalDiffRow[] {
  const beforeClean = cleanText(proposal.before_text);
  const afterClean = cleanText(proposal.after_text);

  // 1. Dispatch priority slots (`P1:[...] · P2:[...] · 停用:[...]`).
  const beforeSlots = parseSlotsText(beforeClean);
  const afterSlots = parseSlotsText(afterClean);
  if (beforeSlots || afterSlots) {
    const fallbackBefore = beforeSlots ? '' : beforeClean;
    const fallbackAfter = afterSlots ? '' : afterClean;
    const lanes: readonly { id: string; key: 'P1' | 'P2' | 'OFF'; labelKey: ActionCardCopyKey }[] = [
      { id: 'slot-p1', key: 'P1', labelKey: 'wave2e.card.diffSlotP1' },
      { id: 'slot-p2', key: 'P2', labelKey: 'wave2e.card.diffSlotP2' },
      { id: 'slot-off', key: 'OFF', labelKey: 'wave2e.card.diffSlotOff' },
    ];
    const rows = lanes
      .map((lane) => {
        const b = beforeSlots ? beforeSlots[lane.key] : fallbackBefore;
        const a = afterSlots ? afterSlots[lane.key] : fallbackAfter;
        return {
          id: lane.id,
          labelKey: lane.labelKey,
          before: b,
          after: a,
          changed: b !== a,
          mono: false,
        };
      })
      .filter((row) => row.before !== '' || row.after !== '');
    if (rows.length > 0) return rows;
  }

  // 2. Project router binding (`Account (tier)` -> `Account (tier)`).
  const beforeRouter = ROUTER_BINDING_RE.exec(beforeClean);
  const afterRouter = ROUTER_BINDING_RE.exec(afterClean);
  if (beforeRouter || afterRouter) {
    const bAcct = beforeRouter ? beforeRouter[1]!.trim() : beforeClean;
    const aAcct = afterRouter ? afterRouter[1]!.trim() : afterClean;
    const bTier = beforeRouter ? beforeRouter[2]!.toLowerCase() : '';
    const aTier = afterRouter ? afterRouter[2]!.toLowerCase() : '';
    const rows: ProposalDiffRow[] = [
      {
        id: 'router-account',
        labelKey: 'wave2e.card.diffRouterAccount',
        before: bAcct,
        after: aAcct,
        changed: bAcct !== aAcct,
        mono: false,
      },
    ];
    if (bTier || aTier) {
      rows.push({
        id: 'router-tier',
        labelKey: 'wave2e.card.diffRouterTier',
        before: bTier,
        after: aTier,
        changed: bTier !== aTier,
        mono: true,
      });
    }
    return rows;
  }

  // 3. Structured JSON objects -> key-by-key diff (never raw JSON walls).
  if (proposal.diff?.length) return proposal.diff.map((field, index) => ({
    id: field.field + index, label: cleanText(field.label), before: cleanText(field.before_text ?? stringifyJsonField(field.before)),
    after: cleanText(field.after_text ?? stringifyJsonField(field.after)), changed: JSON.stringify(field.before) !== JSON.stringify(field.after), mono: false,
  }));
  const beforeJson = tryParseJsonObject(proposal.before_text);
  const afterJson = tryParseJsonObject(proposal.after_text);
  if (beforeJson && afterJson) {
    const keys = [...new Set([...Object.keys(beforeJson), ...Object.keys(afterJson)])];
    const rows = keys.map((key) => {
      const b = stringifyJsonField(beforeJson[key]);
      const a = stringifyJsonField(afterJson[key]);
      return {
        id: `json-${key}`,
        label: cleanText(key),
        before: b,
        after: a,
        changed: b !== a,
        mono: TECHNICAL_VALUE_RE.test(b) || TECHNICAL_VALUE_RE.test(a),
      };
    });
    const changed = rows.filter((row) => row.changed);
    if (changed.length > 0) return changed;
    if (rows.length > 0) return rows;
  }

  // 4. Scalar operational setting / machine list / concurrency cap.
  const field = extractScalarLabel(proposal.summary);
  const isMono = TECHNICAL_VALUE_RE.test(beforeClean) || TECHNICAL_VALUE_RE.test(afterClean);
  return [
    {
      id: 'scalar-0',
      ...field,
      before: beforeClean,
      after: afterClean,
      changed: beforeClean !== afterClean,
      mono: isMono,
    },
  ];
}
