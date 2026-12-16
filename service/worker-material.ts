// Fit the Wiki first. The skills have exactly the brief and snapshot space left by that Wiki.
import { registeredAdapter } from '../adapters/access.ts';
import { buildMachineSkillsManifest } from './skill-bundles.ts';
import type { NodeSkillsReport } from '../shared/node-protocol.ts';
import type { Ledger } from './ledger.ts';
import { fitSkillsForRound, nativeSkillSlugs } from './skill-catalog.ts';
import { fitWikiForRound } from './wiki-brief.ts';
import type { WikiLimits } from './wiki-limits.ts';

export async function workerMaterial(ledger: Ledger, scope: {
  projectId: string | null; projectName: string; machineId: string; executor: string | null; managed: boolean;
  pathPrefixes: readonly string[]; skipWiki?: boolean; external?: boolean; preview?: boolean;
}, limits: WikiLimits, reportedSkills: () => NodeSkillsReport | null | undefined) {
  const mcp = !!(scope.projectId && !scope.external && scope.executor && registeredAdapter(scope.executor)?.workerInject);
  // prepare precedes token issue and the watch can still skip injection. Reserve the
  // project-only fallback for both planned mounts and unsupported adapters.
  const wiki = scope.projectId === null || scope.skipWiki ? undefined : await fitWikiForRound(ledger.wiki, {
    projectId: scope.projectId, machineId: scope.machineId, pathPrefixes: scope.pathPrefixes,
    diagnostics: scope.preview, readOnly: scope.preview,
  }, limits, false);
  const entries = ledger.applicableSkills(scope.projectId, scope.machineId);
  const report = reportedSkills() ?? null;
  const nativeSlugs = nativeSkillSlugs(report, scope.executor, scope.managed);
  const native = report?.native?.[scope.executor ?? ''];
  if (report && native?.linked.length && nativeSlugs.size) {
    const manifest = buildMachineSkillsManifest({ skillsDir: ledger.skillsDirPath(), registry: ledger.skillRegistry(), machineId: scope.machineId });
    const verified = new Set(report.digest === manifest.digest && !report.error ? manifest.items.map(item => item.slug) : []);
    for (const slug of native.linked) {
      if (!native.local.includes(slug) && (!verified.has(slug) || !report.synced.includes(slug))) nativeSlugs.delete(slug);
    }
  }
  const skills = fitSkillsForRound({ entries, projectName: scope.projectName, nativeSlugs, limits, diagnostics: scope.preview,
    taken: { briefBytes: Buffer.byteLength(wiki?.sections ?? ''), snapshotBytes: (wiki?.files ?? []).reduce((sum, f) => sum + Buffer.byteLength(f.text), Buffer.byteLength(wiki?.index ?? '')) } });
  return { wiki: wiki && { ...wiki, mcp }, skills, entries, report, nativeSlugs };
}
