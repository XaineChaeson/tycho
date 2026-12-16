// Fit the Wiki first. The skills have exactly the brief and snapshot space left by that Wiki.
import { registeredAdapter } from '../adapters/access.ts';
import { skillMaterials, skillSummary } from './skill-material.ts';
import type { RoundSkills } from '../runner/snapshot.ts';
import type { NodeSkillsReport } from '../shared/node-protocol.ts';
import type { Ledger } from './ledger.ts';
import { buildMachineSkillsManifest } from './skill-bundles.ts';
import { fitSkillsForRound, nativeSkillRoot, nativeSkillSlugs } from './skill-catalog.ts';
import { fitWikiForRound } from './wiki-brief.ts';
import type { WikiLimits } from './wiki-limits.ts';

export async function workerMaterial(ledger: Ledger, scope: {
  projectId: string | null; projectName: string; machineId: string; executor: string | null; managed: boolean;
  pathPrefixes: readonly string[]; skipWiki?: boolean; external?: boolean; preview?: boolean; verifiedDelivery?: boolean;
}, limits: WikiLimits, reportedSkills: () => NodeSkillsReport | null | undefined) {
  const mcp = !!(scope.projectId && !scope.external && scope.executor && registeredAdapter(scope.executor)?.workerInject);
  // prepare precedes token issue and the watch can still skip injection. Reserve the
  // project-only fallback for both planned mounts and unsupported adapters.
  const wiki = scope.projectId === null || scope.skipWiki ? undefined : await fitWikiForRound(ledger.wiki, {
    projectId: scope.projectId, machineId: scope.machineId, pathPrefixes: scope.pathPrefixes,
    diagnostics: scope.preview, readOnly: scope.preview,
  }, limits, false);
  const machine = ledger.getMachine(scope.machineId);
  const materials = !machine || scope.external ? [] : [...skillMaterials(ledger, {
    projectId: scope.projectId, machineId: machine.id, machineUid: machine.uid,
  })];
  const reader = !!(scope.verifiedDelivery && scope.projectId && scope.executor && registeredAdapter(scope.executor)?.workerInject);
  const entries = materials.map(m => m.entry);
  const delivery = new Map(materials.map(({ skill_id, version, entry, text, cards }) => [entry.slug, {
    summary: skillSummary(skill_id, version, entry), version, text, cards, reader,
  }]));
  const report = reportedSkills() ?? null;
  const root = nativeSkillRoot(report, scope.executor, scope.managed);
  // A watcher-backed poll cache can lag behind a direct edit. Rebuild only for an actual
  // candidate and check the exact files that went into the digest against this round.
  const complete = new Map<string, string>();
  const manifest = scope.verifiedDelivery && report?.digest && report.error === undefined &&
    entries.some(e => !e.binding.project_ids && root?.linked.includes(e.slug))
    ? buildMachineSkillsManifest({
        skillsDir: ledger.skillsDirPath(), registry: ledger.skillRegistry(), machineId: scope.machineId,
        inspect(slug, bundle) {
          const item = delivery.get(slug);
          if (!item || !root?.linked.includes(slug)) return;
          const files = new Map(bundle.files.map(file => [file.path, file.data]));
          const matches = (path: string, text: string) => files.get(path)?.equals(Buffer.from(text));
          if (matches('SKILL.md', item.text) && [...item.cards].every(([path, text]) => matches(path, text))) {
            complete.set(slug, bundle.digest);
          }
        },
      }) : undefined;
  const nativeSlugs = nativeSkillSlugs(report, scope.executor, scope.managed, manifest);
  for (const slug of nativeSlugs) if (!complete.has(slug)) nativeSlugs.delete(slug);
  const fit = () => fitSkillsForRound({ entries, delivery, projectName: scope.projectName, nativeSlugs, limits, diagnostics: scope.preview,
    taken: { briefBytes: Buffer.byteLength(wiki?.sections ?? ''), snapshotBytes: (wiki?.files ?? []).reduce((sum, f) => sum + Buffer.byteLength(f.text), Buffer.byteLength(wiki?.index ?? '')) } });
  let skills = fit();
  const carried = materials.filter(m => m.entry.binding.project_ids !== null || !nativeSlugs.has(m.entry.slug));
  if (reader && carried.length && !skills.reader) {
    // A partial version cannot be used. Fit the file-based delivery under the same limits.
    for (const item of delivery.values()) item.reader = false;
    skills = fit();
  }
  if (nativeSlugs.size) skills.native = [...nativeSlugs].map(slug => ({ slug, digest: complete.get(slug)! }));
  if (materials.length) {
    skills.citations = materials.map(m => 'skill:' + m.version);
  }
  return { wiki: wiki && { ...wiki, mcp }, skills, entries, report, local: new Set(root?.local) };
}

export function sameRoundSkills(held: RoundSkills | undefined, skills: RoundSkills) {
  if (!held?.citations && (held?.sections || held?.files?.length)) return false;
  // A warm Worker gets followup.md alone. Changed access needs the new brief even
  // when the underlying version stayed identical (e.g. a lost native link).
  const key = (s?: RoundSkills) => JSON.stringify([s?.citations ?? [], s?.reader ?? false,
    s?.native ?? [], s?.sections ?? '', s?.files?.map(f => f.path) ?? []]);
  return key(held) === key(skills);
}
