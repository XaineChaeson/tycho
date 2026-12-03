// The byte budgets one round's Wiki input is fitted to. The keys live in service/settings.ts;
// this module is the one place that turns them into bytes, so a reader and a test agree.
import { SETTINGS } from './settings.ts';

export interface WikiLimits {
  // UTF-8 bytes: the whole brief, the whole snapshot, and one entry inside either.
  briefBytes: number;
  snapshotBytes: number;
  entryBytes: number;
}

const KIB = 1024;
type LimitKey = 'wiki.briefLimitKb' | 'wiki.snapshotLimitKb' | 'wiki.entryLimitKb';

// The limits as bytes, from the settings as they are at the moment of use.
export const wikiLimitsOf = (get: (key: LimitKey) => number): WikiLimits => ({
  briefBytes: get('wiki.briefLimitKb') * KIB,
  snapshotBytes: get('wiki.snapshotLimitKb') * KIB,
  entryBytes: get('wiki.entryLimitKb') * KIB,
});

// What the registry declares, for a ledger opened without the settings (a restore, a test).
export const DEFAULT_WIKI_LIMITS: WikiLimits = wikiLimitsOf((key) => SETTINGS[key].default as number);
