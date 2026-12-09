// Fit the Wiki first. The skills have exactly the brief and snapshot space left by that Wiki.
import type { NodeSkillsReport } from '../shared/node-protocol.ts';
import type { Ledger } from './ledger.ts';
import { fitSkillsForRound, nativeSkillSlugs } from './skill-catalog.ts';
import { fitWikiForRound } from './wiki-brief.ts';
import type { WikiLimits } from './wiki-limits.ts';

export async function workerMaterial(ledger: Ledger, scope: {
  projectId: string | null; projectName: string; machineId: string; executor: string | null; managed: boolean;
  pathPrefixes: readonly string[]; skipWiki?: boolean; preview?: boolean;
}, limits: WikiLimits, reportedSkills: () => NodeSkillsReport | null | undefined) {
  const wiki = scope.projectId === null || scope.skipWiki ? undefined : await fitWikiForRound(ledger.wiki, {
    projectId: scope.projectId, machineId: scope.machineId, pathPrefixes: scope.pathPrefixes,
    diagnostics: scope.preview, readOnly: scope.preview,
  }, limits, true);
  const entries = ledger.applicableSkills(scope.projectId, scope.machineId);
  const report = reportedSkills() ?? null;
  const nativeSlugs = nativeSkillSlugs(report, scope.executor, scope.managed);
  const skills = fitSkillsForRound({ entries, projectName: scope.projectName, nativeSlugs, limits, diagnostics: scope.preview,
    taken: { briefBytes: Buffer.byteLength(wiki?.sections ?? ''), snapshotBytes: (wiki?.files ?? []).reduce((sum, f) => sum + Buffer.byteLength(f.text), 0) } });
  return { wiki, skills, entries, report, nativeSlugs };
}
