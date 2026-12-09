// Curated agent/project visual identity (icon, emoji, or 1-2 char abbreviation + 8-color OKLCH
// palette) and server-persisted sidebar group layout shared by the service and console.
// Keep this module pure and free of hardcoded UI strings so both layers validate identically.

export const AGENT_COLOR_IDS = [
  'slate',
  'indigo',
  'sky',
  'teal',
  'emerald',
  'amber',
  'rose',
  'violet',
] as const;

export type AgentColorId = (typeof AGENT_COLOR_IDS)[number];

export const DEFAULT_AGENT_COLOR: AgentColorId = 'slate';

export const AGENT_ICON_IDS = [
  'terminal',
  'cpu',
  'layers',
  'server',
  'rocket',
  'globe',
  'home',
  'heart',
  'book',
  'flask',
  'shield',
  'calendar',
  'file-text',
  'zap',
  'code',
  'database',
  'compass',
  'briefcase',
  'sparkles',
  'bot',
] as const;

export type AgentIconId = (typeof AGENT_ICON_IDS)[number];

export type AgentIdentityKind = 'icon' | 'emoji' | 'abbr';

export interface AgentIdentity {
  kind: AgentIdentityKind;
  value: string;
  color: AgentColorId;
}

export type AgentIdentityErrorCode =
  | 'invalid_shape'
  | 'invalid_kind'
  | 'invalid_color'
  | 'invalid_icon'
  | 'invalid_emoji'
  | 'invalid_abbr';

export interface SidebarGroupsConfig {
  order: string[];
  collapsed: string[];
}

export const EMPTY_SIDEBAR_GROUPS: SidebarGroupsConfig = {
  order: [],
  collapsed: [],
};

export const PROJECT_IDENTITIES_SETTING_KEY = 'project_identities_v1';
export const PROJECT_SIDEBAR_GROUPS_SETTING_KEY = 'project_sidebar_groups_v1';
export const MAX_SIDEBAR_GROUPS = 100;
export const MAX_CATEGORY_LENGTH = 40;

const COLOR_SET: ReadonlySet<string> = new Set(AGENT_COLOR_IDS);
const ICON_SET: ReadonlySet<string> = new Set(AGENT_ICON_IDS);
const CONTROL_OR_FORMAT = /[\p{Cc}\p{Cf}]/u;
const CONTROL_ONLY = /[\p{Cc}]/u;
const EXTENDED_PICTOGRAPHIC = /\p{Extended_Pictographic}/u;
const REGIONAL_FLAG = /^\p{Regional_Indicator}{2}$/u;
const KEYCAP_EMOJI = /^[0-9#*]\uFE0F?\u20E3$/u;

const graphemeSegmenter = typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
  ? new Intl.Segmenter('en', { granularity: 'grapheme' })
  : null;

export function splitGraphemes(text: string): string[] {
  if (!text) return [];
  if (graphemeSegmenter) {
    return [...graphemeSegmenter.segment(text)].map((entry) => entry.segment);
  }
  return [...text];
}

export function isAgentColorId(value: unknown): value is AgentColorId {
  return typeof value === 'string' && COLOR_SET.has(value);
}

export function isAgentIconId(value: unknown): value is AgentIconId {
  return typeof value === 'string' && ICON_SET.has(value);
}

export function isSingleEmoji(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 24) return false;
  if (CONTROL_ONLY.test(trimmed) || /\s/.test(trimmed)) return false;
  const graphemes = splitGraphemes(trimmed);
  if (graphemes.length !== 1) return false;
  const single = graphemes[0]!;
  if (KEYCAP_EMOJI.test(single) || REGIONAL_FLAG.test(single)) return true;
  return EXTENDED_PICTOGRAPHIC.test(single);
}

export function isValidAgentAbbr(raw: string): boolean {
  const trimmed = raw.trim();
  if (trimmed === '') return true;
  if (CONTROL_OR_FORMAT.test(trimmed)) return false;
  const graphemes = splitGraphemes(trimmed);
  return graphemes.length >= 1 && graphemes.length <= 2 && trimmed.length <= 12;
}

export function fallbackAgentAbbr(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return '·';
  const first = splitGraphemes(trimmed)[0] ?? '·';
  return /^[a-z]$/.test(first) ? first.toUpperCase() : first;
}

export function formatAgentAbbr(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return '';
  return /^[a-z0-9]+$/i.test(trimmed) ? trimmed.toUpperCase() : trimmed;
}

export function isDefaultAgentIdentity(identity: AgentIdentity | null | undefined): boolean {
  if (!identity) return true;
  return identity.kind === 'abbr' && identity.value === '' && identity.color === DEFAULT_AGENT_COLOR;
}

export type AgentIdentityValidation =
  | { ok: true; value: AgentIdentity | null }
  | { ok: false; code: AgentIdentityErrorCode };

export function validateAgentIdentity(raw: unknown): AgentIdentityValidation {
  if (raw === null) return { ok: true, value: null };
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, code: 'invalid_shape' };
  }
  const obj = raw as Record<string, unknown>;
  const allowedKeys = new Set(['kind', 'value', 'color']);
  for (const key of Object.keys(obj)) {
    if (!allowedKeys.has(key)) return { ok: false, code: 'invalid_shape' };
  }
  const kind = obj.kind;
  if (kind !== 'icon' && kind !== 'emoji' && kind !== 'abbr') {
    return { ok: false, code: 'invalid_kind' };
  }
  const colorRaw = obj.color ?? DEFAULT_AGENT_COLOR;
  if (!isAgentColorId(colorRaw)) {
    return { ok: false, code: 'invalid_color' };
  }
  const valueRaw = obj.value;
  if (typeof valueRaw !== 'string') {
    return { ok: false, code: kind === 'icon' ? 'invalid_icon' : kind === 'emoji' ? 'invalid_emoji' : 'invalid_abbr' };
  }
  if (kind === 'icon') {
    if (!isAgentIconId(valueRaw)) return { ok: false, code: 'invalid_icon' };
    return { ok: true, value: { kind: 'icon', value: valueRaw, color: colorRaw } };
  }
  if (kind === 'emoji') {
    const trimmed = valueRaw.trim();
    if (!isSingleEmoji(trimmed)) return { ok: false, code: 'invalid_emoji' };
    return { ok: true, value: { kind: 'emoji', value: trimmed, color: colorRaw } };
  }
  if (!isValidAgentAbbr(valueRaw)) {
    return { ok: false, code: 'invalid_abbr' };
  }
  const normalized: AgentIdentity = {
    kind: 'abbr',
    value: formatAgentAbbr(valueRaw),
    color: colorRaw,
  };
  return { ok: true, value: isDefaultAgentIdentity(normalized) ? null : normalized };
}

export function normalizeCategoryName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_CATEGORY_LENGTH || /[\r\n\t\0]/.test(trimmed) || CONTROL_ONLY.test(trimmed)) {
    return null;
  }
  return trimmed;
}

export function normalizeSidebarGroupsConfig(raw: unknown): SidebarGroupsConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { order: [], collapsed: [] };
  }
  const obj = raw as Record<string, unknown>;
  const order: string[] = [];
  const orderSeen = new Set<string>();
  if (Array.isArray(obj.order)) {
    for (const item of obj.order) {
      const cat = normalizeCategoryName(item);
      if (!cat || orderSeen.has(cat)) continue;
      orderSeen.add(cat);
      order.push(cat);
      if (order.length >= MAX_SIDEBAR_GROUPS) break;
    }
  }
  const collapsed: string[] = [];
  const collapsedSeen = new Set<string>();
  if (Array.isArray(obj.collapsed)) {
    for (const item of obj.collapsed) {
      const cat = normalizeCategoryName(item);
      if (!cat || collapsedSeen.has(cat)) continue;
      collapsedSeen.add(cat);
      collapsed.push(cat);
      if (collapsed.length >= MAX_SIDEBAR_GROUPS) break;
    }
  }
  return { order, collapsed };
}
