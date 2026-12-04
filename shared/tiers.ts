// Tier names describe two compute budgets. Model and effort remain login configuration.
import { onLocaleChange, t } from './i18n.ts';

export const TIER_IDS = ['light', 'standard'] as const;
export type TierId = (typeof TIER_IDS)[number];

export const isTierId = (value: unknown): value is TierId =>
  typeof value === 'string' && (TIER_IDS as readonly string[]).includes(value);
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
  TIERS.find((tier) => tier.id === name);

export const tierLabel = (name: string): string => tierDecl(name)?.label ?? name;

const computeTierNamesText = (): string =>
  TIERS.map((tier) => t('sh.tiers.nameWithId', { label: tier.label, id: tier.id })).join(t('sh.listSep'));

const TIER_COUNT_KEYS = ['sh.tiers.count.0', 'sh.tiers.count.1', 'sh.tiers.count.2', 'sh.tiers.count.3', 'sh.tiers.count.4', 'sh.tiers.count.5'] as const;
const computeTierCountText = (): string => {
  const key = TIER_COUNT_KEYS[TIER_IDS.length];
  return key ? t(key) : String(TIER_IDS.length);
};

// Format the accepted tier names for validation messages.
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
  from: TierId;
}

export type TierSource = 'override' | 'default' | 'adapter';

export interface ResolvedLoginTiers<T extends ContentValue> {
  tiers: Record<string, T>;
  tierSources: Partial<Record<TierId, TierSource>>;
}

function contentAt<T extends ContentValue>(tiers: TierDictionary<T>, key: TierId): TierValue<T> | undefined {
  const value = Object.hasOwn(tiers, key) ? tiers[key] : undefined;
  return value?.kind === 'content' && typeof value.text === 'string' ? { value, from: key } : undefined;
}

// Single-source per-tier inheritance: explicit login override -> Host authoritative executor default -> adapter code default.
// Retired (non-content) keys stay blocked so broken legacy refs are never silently shadowed.
export function resolveEffectiveTiers<T extends ContentValue>(
  explicit: TierDictionary<T>,
  hostDefaults: TierDictionary<T> | undefined,
  adapterDefaults: TierDictionary<T> | undefined,
  blocked?: ReadonlySet<string>,
): ResolvedLoginTiers<T> {
  const tiers = Object.create(null) as Record<string, T>;
  const sources: Partial<Record<TierId, TierSource>> = {};
  for (const key of Object.keys(explicit)) {
    if (!isTierId(key) || blocked?.has(key)) continue;
    const own = contentAt(explicit, key);
    if (own) {
      tiers[key] = own.value;
      sources[key] = 'override';
    }
  }
  for (const tier of TIER_IDS) {
    if (sources[tier] || blocked?.has(tier)) continue;
    const host = hostDefaults ? contentAt(hostDefaults, tier)?.value : undefined;
    if (host !== undefined) {
      tiers[tier] = host;
      sources[tier] = 'default';
      continue;
    }
    const adapter = adapterDefaults ? contentAt(adapterDefaults, tier)?.value : undefined;
    if (adapter !== undefined) {
      tiers[tier] = adapter;
      sources[tier] = 'adapter';
    }
  }
  return { tiers, tierSources: sources };
}

export function tierOverrides<T extends ContentValue>(
  tiers: Record<string, T>,
  sources: ResolvedLoginTiers<T>['tierSources'] | undefined,
): Record<string, T> {
  return sources === undefined ? tiers : Object.fromEntries(
    Object.entries(tiers).filter(([key]) => isTierId(key) && sources[key] === 'override'),
  );
}

export const tierSourceLabel = (source: TierSource): string => t(`sh.tiers.source.${source}`);

export function resolveTier<T extends ContentValue>(
  tier: unknown,
  login: { tiers: TierDictionary<T> },
): TierValue<T> | undefined {
  if (!isTierId(tier)) return undefined;
  return contentAt(login.tiers, tier) ?? (tier === 'light' ? contentAt(login.tiers, 'standard') : undefined);
}

export function resolveTaskTier<T extends ContentValue>(task: { tier: string | null }, login: { tiers: TierDictionary<T> }): TierValue<T> | undefined {
  return resolveTier(task.tier, login);
}

export function tierValueFrom<T extends ContentValue>(tiers: TierDictionary<T>, tier: string): TierValue<T> | undefined {
  return resolveTier(tier, { tiers });
}

export const tierSubstituteText = (from: string): string => t('sh.tiers.substitute', { label: tierLabel(from) });
