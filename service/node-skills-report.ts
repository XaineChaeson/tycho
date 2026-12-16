import { NODE_LOCAL_SKILL_DESC_MAX, NODE_LOCAL_SKILLS_MAX, type NodeLocalSkillSummary, type NodeSkillsReport } from '../shared/node-protocol.ts';
import { isUnsafeSlug } from './skill-catalog.ts';

// What the machine reported about its skill mirror and any non-mirror local skills.
// Malformed entries are dropped rather than failing the poll.
export function asSkillsReport(value: unknown, logLine: (line: string) => void): NodeSkillsReport | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    logLine('上报的技能状态不是对象，已忽略');
    return undefined;
  }
  const raw = value as Partial<NodeSkillsReport>;
  const digest = typeof raw.digest === 'string' ? raw.digest.slice(0, 120) : '';
  const cleanLine = (text: unknown, max: number): string | null => {
    if (typeof text !== 'string') return null;
    const cleaned = text.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
    return cleaned.slice(0, max);
  };
  // Never turn a truncated or normalized identifier into a different skill.
  const slugs = (value: unknown): string[] => Array.isArray(value)
    ? [...new Set(value.filter((s): s is string => typeof s === 'string' && !isUnsafeSlug(s)))].slice(0, NODE_LOCAL_SKILLS_MAX)
    : [];
  const synced = slugs(raw.synced);
  // A slug the machine's own executor directory already owns: the mirror kept the local copy and
  // says why, and the console shows that beside the host's same-named skill. Only the reason and
  // the slug travel; the machine's source text and absolute paths never do.
  let skipped: { slug: string; reason: string }[] | undefined;
  if (Array.isArray(raw.skipped)) {
    const seen = new Set<string>();
    const kept: { slug: string; reason: string }[] = [];
    for (const item of raw.skipped) {
      if (kept.length >= NODE_LOCAL_SKILLS_MAX) break;
      if (item === null || typeof item !== 'object') continue;
      const entry = item as Partial<{ slug: string; reason: string }>;
      const slug = cleanLine(entry.slug, 120);
      if (!slug || seen.has(slug)) continue;
      seen.add(slug);
      kept.push({ slug, reason: cleanLine(entry.reason ?? '', NODE_LOCAL_SKILL_DESC_MAX) ?? '' });
    }
    skipped = kept;
  }
  let localSkills: NodeLocalSkillSummary[] | undefined;
  if (Array.isArray(raw.local_skills)) {
    const seen = new Set<string>();
    const kept: NodeLocalSkillSummary[] = [];
    for (const item of raw.local_skills) {
      if (kept.length >= NODE_LOCAL_SKILLS_MAX) break;
      if (item === null || typeof item !== 'object') continue;
      const entry = item as Partial<NodeLocalSkillSummary>;
      const slug = cleanLine(entry.slug, 120);
      if (!slug || seen.has(slug)) continue;
      seen.add(slug);
      kept.push({ slug, name: cleanLine(entry.name, 120) || slug,
        description: cleanLine(entry.description ?? '', NODE_LOCAL_SKILL_DESC_MAX) ?? '' });
    }
    localSkills = kept;
  }
  const native = raw.native && typeof raw.native === 'object' && !Array.isArray(raw.native)
    ? Object.fromEntries(Object.entries(raw.native).slice(0, 16).flatMap(([executor, entry]) =>
      entry && typeof entry === 'object' && Array.isArray(entry.local) && Array.isArray(entry.linked)
        ? [[executor, { linked: slugs(entry.linked).filter((slug) => synced.includes(slug)), local: slugs(entry.local) }]]
        : []))
    : undefined;
  const error = raw.error === undefined ? undefined : cleanLine(raw.error, 300) || '技能状态不明';
  return { digest, synced,
    ...(native === undefined ? {} : { native }),
    ...(skipped === undefined ? {} : { skipped }),
    ...(localSkills !== undefined ? { local_skills: localSkills } : {}),
    ...(error !== undefined ? { error } : {}),
  };
}
