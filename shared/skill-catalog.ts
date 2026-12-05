// Shared contract for Tycho's native skills/ directory catalog and top-level Registry Map
// bindings. Zero runtime dependencies.
import type { WikiLoading } from './wiki.ts';

export const SKILL_REGISTRY_SETTING_KEY = 'skill_registry';
export const TASK_TIMEOUTS_SETTING_KEY = 'task_timeouts';

// Non-invasive top-level binding for a <slug>/SKILL.md discovered in Tycho's skills/ directory.
export interface SkillRegistryBinding {
  enabled: boolean;
  loading: WikiLoading;
  // null = global (applies to every project); string[] = explicit project IDs.
  project_ids: string[] | null;
  // Read-only metadata from older registries.
  roles: string[];
  // null = all machines; string[] = explicit machine IDs allowed to receive/use this skill.
  // Empty array [] = fail-closed (no machine matched, e.g. after its sole bound machine was deleted).
  machine_ids: string[] | null;
}

export type SkillRegistryMap = Record<string, SkillRegistryBinding>;

export const DEFAULT_SKILL_BINDING: Readonly<SkillRegistryBinding> = {
  enabled: true,
  loading: 'on_demand',
  project_ids: null,
  roles: [],
  machine_ids: null,
};

// Deterministic filesystem-safe Entry ID for a directory skill (no ':' so Windows snapshot paths stay valid).
export const directorySkillId = (slug: string): string => `dir-${slug}`;

export const isDirectorySkillId = (id: string): boolean => id.startsWith('dir-');

// One standard <slug>/SKILL.md discovered under Tycho's native skills/ directory.
export interface DirectorySkill {
  slug: string;
  id: string;
  name: string;
  description: string;
  body: string;
  bytes: number;
  sha256: string;
  rel_path: string;
  binding: SkillRegistryBinding;
  // Set when this SKILL.md was materialized by Tycho from a ledger entry; null otherwise.
  managed_ledger_id: string | null;
}

export interface IgnoredSkillEntry {
  name: string;
  reason: string;
}

export interface SkillDirectoryScan {
  dir: string;
  skills: DirectorySkill[];
  ignored: IgnoredSkillEntry[];
}
