// Shared types and normalizers for built-in Git-backed Host Skill Sources (`skill_source`, schema v57).

export interface SkippedSkillItem {
  slug: string;
  reason: string;
}

export interface SkillSource {
  id: string;
  created_at: string;
  updated_at: string;
  name: string;
  remote_url: string;
  branch: string;
  subpath: string;
  include_slugs: string[];
  auto_sync_interval_ms: number;
  enabled: boolean;
  repo_path: string;
  published_commit: string | null;
  synced_slugs: string[];
  skipped_slugs: SkippedSkillItem[];
  last_checked_at: string | null;
  last_synced_at: string | null;
  sync_error: string | null;
}

export interface SkillSourceSyncResult {
  source: SkillSource;
  changed: boolean;
  commit: string | null;
  synced_slugs: string[];
  skipped: SkippedSkillItem[];
  error?: string;
}

export const DEFAULT_SKILL_SOURCE_BRANCH = 'main';
export const DEFAULT_SKILL_SOURCE_SUBPATH = 'skills';
export const DEFAULT_SKILL_SOURCE_INTERVAL_MS = 15 * 60_000;
export const MIN_SKILL_SOURCE_INTERVAL_MS = 60_000;
export const MAX_SKILL_SOURCE_INTERVAL_MS = 24 * 60 * 60_000;

export function isGitHubHttpsSkillUrl(url: string | null | undefined): boolean {
  if (!url) return false;
  return /^https:\/\/(?:[^@\s/]+@)?github\.com\/[^/\s]+\/[^/\s]+/i.test(url.trim());
}

/**
 * Canonical `host/owner/repo` lowercase identifier for matching GitHub push webhooks
 * against registered `skill_source.remote_url` values regardless of `.git` or HTTPS vs SSH.
 */
export function canonicalGitRepoKey(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim().replace(/\/+$/, '').replace(/\.git$/i, '');
  if (!trimmed) return null;
  // Bare GitHub `owner/repo` (as sent in GitHub webhook `repository.full_name`)
  if (/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(trimmed)) {
    return `github.com/${trimmed.toLowerCase()}`;
  }
  const httpsMatch = /^https?:\/\/(?:[^@\s/]+@)?([^/\s]+)\/(.+)$/i.exec(trimmed);
  if (httpsMatch) {
    return `${httpsMatch[1]!.toLowerCase()}/${httpsMatch[2]!.replace(/^\/+/, '').toLowerCase()}`;
  }
  const sshMatch = /^git@([^:\s]+):(.+)$/i.exec(trimmed);
  if (sshMatch) {
    return `${sshMatch[1]!.toLowerCase()}/${sshMatch[2]!.replace(/^\/+/, '').toLowerCase()}`;
  }
  const sshProtoMatch = /^ssh:\/\/(?:[^@\s/]+@)?([^/\s]+)\/(.+)$/i.exec(trimmed);
  if (sshProtoMatch) {
    return `${sshProtoMatch[1]!.toLowerCase()}/${sshProtoMatch[2]!.replace(/^\/+/, '').toLowerCase()}`;
  }
  return null;
}

export function normalizeSkillSubpath(raw: unknown): string {
  if (raw === undefined || raw === null) return DEFAULT_SKILL_SOURCE_SUBPATH;
  if (typeof raw !== 'string') throw new Error('Skill subpath must be a string');
  const cleaned = raw.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (cleaned === '' || cleaned === '.') return '';
  if (cleaned.split('/').some((seg) => seg === '' || seg === '.' || seg === '..')) {
    throw new Error(`Invalid skill subpath: ${raw}`);
  }
  return cleaned;
}

export function normalizeIncludeSlugs(raw: unknown): string[] {
  if (raw === undefined || raw === null || raw === '') return [];
  const items = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? raw.split(/[\n,\uFF0C]+/)
      : null;
  if (!items) throw new Error('include_slugs must be an array of strings or comma-separated text');
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    if (typeof item !== 'string') continue;
    const slug = item.trim();
    if (!slug || seen.has(slug)) continue;
    seen.add(slug);
    out.push(slug);
  }
  return out;
}
