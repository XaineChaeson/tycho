// Fit the Wiki first. The skills have exactly the brief and snapshot space left by that Wiki.
import { registeredAdapter } from '../adapters/access.ts';
import { skillMaterials, skillSummary } from './skill-material.ts';
import type { RoundSkills } from '../runner/snapshot.ts';
import type { NodeSkillsReport } from '../shared/node-protocol.ts';
import type { Ledger } from './ledger.ts';
import { fitSkillsForRound, nativeSkillSlugs } from './skill-catalog.ts';
import { fitWikiForRound } from './wiki-brief.ts';
import type { WikiLimits } from './wiki-limits.ts';

export async function workerMaterial(ledger: Ledger, scope: {
  projectId: string | null; projectName: string; machineId: string; executor: string | null; managed: boolean;
  pathPrefixes: readonly string[]; skipWiki?: boolean; external?: boolean; preview?: boolean;
}, limits: WikiLimits, reportedSkills: () => NodeSkillsReport | null | undefined) {
  const wiki = scope.projectId === null || scope.skipWiki ? undefined : await fitWikiForRound(ledger.wiki, {
    projectId: scope.projectId, machineId: scope.machineId, pathPrefixes: scope.pathPrefixes,
    diagnostics: scope.preview, readOnly: scope.preview,
  }, limits, true);
  const machine = ledger.getMachine(scope.machineId);
  const materials = !machine || scope.external ? [] : [...skillMaterials(ledger, {
    projectId: scope.projectId, machineId: machine.id, machineUid: machine.uid,
  })];
  const reader = !!(scope.projectId && scope.executor && registeredAdapter(scope.executor)?.workerInject);
  const entries = materials.map(m => m.entry);
  const delivery = new Map(materials.map(({ skill_id, version, entry, text, cards }) => [entry.slug, {
    summary: skillSummary(skill_id, version, entry), version, text, cards, reader,
  }]));
  const report = reportedSkills() ?? null;
  const nativeSlugs = nativeSkillSlugs(report, scope.executor, scope.managed);
  const fit = () => fitSkillsForRound({ entries, delivery, projectName: scope.projectName, nativeSlugs, limits, diagnostics: scope.preview,
    taken: { briefBytes: Buffer.byteLength(wiki?.sections ?? ''), snapshotBytes: (wiki?.files ?? []).reduce((sum, f) => sum + Buffer.byteLength(f.text), 0) } });
  let skills = fit();
  const carried = materials.filter(m => m.entry.binding.project_ids !== null || !nativeSlugs.has(m.entry.slug));
  if (reader && carried.length && !skills.reader) {
    // A partial version cannot be used. Fit the file-based delivery under the same limits.
    for (const item of delivery.values()) item.reader = false;
    skills = fit();
  }
  if (materials.length) {
    skills.citations = materials.map(m => 'skill:' + m.version);
  }
  return { wiki, skills, entries, report, nativeSlugs };
}

export function sameRoundSkills(held: RoundSkills | undefined, skills: RoundSkills) {
  if (!held?.citations && (held?.sections || held?.files?.length)) return false;
  return JSON.stringify(held?.citations ?? []) === JSON.stringify(skills.citations ?? []);
}
