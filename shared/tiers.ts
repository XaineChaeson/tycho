// Tier names describe two compute budgets. Model and effort remain login configuration.
import { onLocaleChange, t } from './i18n.ts';

export const TIER_IDS = ['light', 'standard'] as const;
export const LEGACY_TIER_IDS = ['operate', 'execute', 'decide'] as const;
export type TierId = (typeof TIER_IDS)[number];
export type LegacyTierId = (typeof LEGACY_TIER_IDS)[number];
export type TierInput = TierId | LegacyTierId;

const CANONICAL: Readonly<Record<LegacyTierId, TierId>> = {
  operate: 'light',
  execute: 'standard',
  decide: 'standard',
};

export const isTierId = (value: unknown): value is TierId =>
  typeof value === 'string' && (TIER_IDS as readonly string[]).includes(value);
export const isLegacyTierId = (value: unknown): value is LegacyTierId =>
  typeof value === 'string' && Object.hasOwn(CANONICAL, value);
export const isTierInput = (value: unknown): value is TierInput => isTierId(value) || isLegacyTierId(value);

export interface ParsedTier {
  canonical: TierId;
  legacyHint?: LegacyTierId;
}

export function parseTier(raw: unknown): ParsedTier | undefined {
  if (isTierId(raw)) return { canonical: raw };
  if (isLegacyTierId(raw)) return { canonical: CANONICAL[raw], legacyHint: raw };
  return undefined;
}

export const canonicalTier = (raw: unknown): TierId | undefined => parseTier(raw)?.canonical;
export const legacyTierProjection = (raw: TierInput): LegacyTierId =>
  isLegacyTierId(raw) ? raw : raw === 'light' ? 'operate' : 'execute';

export function showTier(raw: string | null, contract: 1 | 2): string | null {
  if (!isTierInput(raw)) return raw;
  return contract === 2 ? canonicalTier(raw)! : legacyTierProjection(raw);
}

export interface TierDecl {
  id: TierId;
  label: string;
  use: string;
  recommend: string;
}

export const TIERS: readonly TierDecl[] = [
  {
    id: 'light',
    get label(): string { return t('sh.tiers.light.label'); },
    get use(): string { return t('sh.tiers.light.use'); },
    get recommend(): string { return t('sh.tiers.light.recommend'); },
  },
  {
    id: 'standard',
    get label(): string { return t('sh.tiers.standard.label'); },
    get use(): string { return t('sh.tiers.standard.use'); },
    get recommend(): string { return t('sh.tiers.standard.recommend'); },
  },
];

export const tierDecl = (name: string): TierDecl | undefined =>
  TIERS.find((tier) => tier.id === canonicalTier(name));

export const tierLabel = (name: string): string => {
  switch (name) {
    case 'operate': return t('sh.tiers.operate.label');
    case 'execute': return t('sh.tiers.execute.label');
    case 'decide': return t('sh.tiers.decide.label');
    default: return tierDecl(name)?.label ?? name;
  }
};

const computeTierNamesText = (): string =>
  TIERS.map((tier) => t('sh.tiers.nameWithId', { label: tier.label, id: tier.id })).join(t('sh.listSep'));

const TIER_COUNT_KEYS = ['sh.tiers.count.0', 'sh.tiers.count.1', 'sh.tiers.count.2', 'sh.tiers.count.3', 'sh.tiers.count.4', 'sh.tiers.count.5'] as const;
const computeTierCountText = (): string => {
  const key = TIER_COUNT_KEYS[TIER_IDS.length];
  return key ? t(key) : String(TIER_IDS.length);
};

// The names as the owner reads them, for a refusal: "操作档（operate）、执行档（execute）、决策档（decide）".
export let tierNamesText: string = computeTierNamesText();

// How many names there are, in the owner's words. Written out rather than taken from the
// array's length so that the sentence reads as Chinese; a tier added to TIERS adds its word
// here once, instead of every refusal saying the old number.
export let TIER_COUNT_TEXT: string = computeTierCountText();

onLocaleChange(() => {
  tierNamesText = computeTierNamesText();
  TIER_COUNT_TEXT = computeTierCountText();
});

// Why a name outside them cannot be used: one sentence, so an account, a Task and the
// Router's own tier all refuse in the same words. A name an older layout left standing is
// told the same thing: what it was is the migration's business (service/db.ts), not the
// running program's.
export const tierOnlyText = (name: string): string =>
  t('sh.tiers.onlyText', { names: tierNamesText, count: TIER_COUNT_TEXT, name });

type ContentValue = { kind: string; text: string };
type TierDictionary<T> = Readonly<Record<string, T | undefined>>;

export const hasTierValue = (value: ContentValue | undefined): boolean => value?.kind === 'content';

export interface TierValue<T> {
  value: T;
  from: TierInput;
}

function contentAt<T extends ContentValue>(tiers: TierDictionary<T>, key: TierInput): TierValue<T> | undefined {
  const value = Object.hasOwn(tiers, key) ? tiers[key] : undefined;
  return value?.kind === 'content' && typeof value.text === 'string' ? { value, from: key } : undefined;
}

export function resolveTier<T extends ContentValue>(
  rawHint: unknown,
  login: { tiers: TierDictionary<T>; tiersV2?: TierDictionary<T> | null },
  scope: 'task' | 'router' | 'current_legacy' = 'task',
): TierValue<T> | undefined {
  const tier = parseTier(rawHint);
  if (!tier) return undefined;
  const legacy = (key: LegacyTierId) => contentAt(login.tiers, key);
  const explicit = (key: TierId) => contentAt(login.tiersV2 ?? {}, key);
  if (tier.legacyHint) {
    const held = legacy(tier.legacyHint) ?? (tier.legacyHint === 'operate' ? legacy('execute') : undefined);
    return held ?? (scope === 'task' ? undefined : explicit(tier.canonical));
  }
  const standard = () => explicit('standard') ?? legacy('execute') ?? legacy('decide');
  if (tier.canonical === 'standard') return standard();
  return explicit('light') ?? legacy('operate') ?? standard();
}

export function resolveTaskTier<T extends ContentValue>(
  task: { tier: string | null; legacy_tier_hint?: LegacyTierId | null; tier_override_contract?: 1 | 2 },
  login: { tiers: TierDictionary<T>; tiersV2?: TierDictionary<T> | null },
): TierValue<T> | undefined {
  return resolveTier(task.legacy_tier_hint ?? task.tier, login, task.tier_override_contract === 2 ? 'current_legacy' : 'task');
}

export function tierValueFrom<T extends ContentValue>(
  tiers: TierDictionary<T>,
  tier: string,
): TierValue<T> | undefined {
  return resolveTier(tier, { tiers, tiersV2: tiers });
}

export function tierDictionaryView<T extends ContentValue>(
  login: { tiers: TierDictionary<T>; tiersV2?: TierDictionary<T> | null },
  contract: 1 | 2,
): Record<string, T> {
  const entries = contract === 2
    ? TIER_IDS.map((key) => [key, resolveTier(key, login)?.value] as const)
    : LEGACY_TIER_IDS.map((key) => [key,
      contentAt(login.tiers, key)?.value ?? contentAt(login.tiersV2 ?? {}, CANONICAL[key])?.value] as const);
  return Object.fromEntries(entries.filter((entry): entry is readonly [TierInput, T] => entry[1] !== undefined));
}

export const tierSubstituteText = (from: string): string => t('sh.tiers.substitute', { label: tierLabel(from) });
