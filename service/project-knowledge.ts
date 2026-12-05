import type { LeadWikiPrefixPage, ProjectKnowledgeAccess, SkillNativeSync } from '../shared/collaboration.ts';
import type { NodeSkillsReport } from '../shared/node-protocol.ts';
import { wikiProjectReachesPath } from '../shared/wiki.ts';
import type { Ledger } from './ledger.ts';
import type { Nodes } from './nodes.ts';
import { projectSkillMachines } from './skill-catalog.ts';

type KnowledgeNodes = Pick<Nodes, 'connected'> & Partial<Pick<Nodes, 'reportedSkills'>>;

export function nativeSkillCounts(roots: NodeSkillsReport['native']) {
  if (roots === undefined) return null;
  const reports = Object.values(roots);
  return {
    linked: new Set(reports.flatMap(({ linked }) => linked)).size,
    local: new Set(reports.flatMap(({ local }) => local)).size,
  };
}

export function skillNativeSync(
  report: NodeSkillsReport | null, machineId: string, host: string, slug: string,
  projectOnly = false, executor?: string | null,
): SkillNativeSync {
  const row = { machine_id: machineId, host, reason: null };
  if (projectOnly) return { ...row, state: 'round' };
  const roots = executor ? [report?.native?.[executor]] : Object.values(report?.native ?? {});
  const skipped = report?.skipped?.find((entry) => entry.slug === slug);
  if (roots.some((root) => root?.local.includes(slug))) return { ...row, state: 'skipped', reason: skipped?.reason ?? null };
  if (roots.some((root) => root?.linked.includes(slug))) return { ...row, state: 'synced' };
  if (skipped) return { ...row, state: 'unknown', reason: skipped.reason };
  return { ...row, state: 'unknown' };
}

export async function projectKnowledgeAccess(ledger: Ledger, projectId: string, nodes: KnowledgeNodes): Promise<ProjectKnowledgeAccess> {
  // One read of everything this project may read at the frozen commits: the console expands the
  // same answer, so nothing here asks Git a second question about the same pages.
  const wiki_vaults = await ledger.wiki.projectVaultAccess(projectId);
  ledger.getProject(projectId);
  const machines = ledger.composerMachines(projectId);
  const hostOf = new Map(machines.map(machine => [machine.id, machine.host]));
  const machineIds = new Set(machines.map(machine => machine.id));
  const sources = ledger.skillSources.ownedSlugSources();
  const skills: ProjectKnowledgeAccess['skills'] = [];
  for (const { id, slug, name, description, bytes, rel_path, binding } of ledger.applicableSkills(projectId)) {
    const machine_ids = projectSkillMachines(binding, machineIds);
    if (machine_ids?.length === 0) continue;
    skills.push({
      id, slug, name, description, loading: binding.loading, enabled: binding.enabled, machine_ids,
      source: sources.has(slug) ? 'managed' : 'directory', scope: binding.project_ids === null ? 'global' : 'project',
      bytes, rel_path,
      native_sync: (machine_ids ?? [...machineIds]).map(machineId => skillNativeSync(
        nodes.reportedSkills?.(machineId) ?? null, machineId, hostOf.get(machineId) ?? machineId, slug, binding.project_ids !== null)),
    });
  }
  const managedSlugs = new Set(skills.map(skill => skill.slug));
  const local_skills = machines.flatMap(machine => {
    const reported = nodes.reportedSkills?.(machine.id)?.local_skills;
    return reported === undefined ? [] : [{
      machine_id: machine.id, host: machine.host, connected: nodes.connected(machine.id),
      skills: reported.map(({ slug, name, description }) => ({ slug, name, description, conflicts_managed: managedSlugs.has(slug) })),
    }];
  });
  // A lead's own prefixes: the raw strings stay as they were, and a prefix that names exactly one
  // page the project may read is resolved to that page's title and frozen citation. A page that
  // is out of this project's reach (another project's room included) resolves to nothing.
  const pageOf = new Map<string, LeadWikiPrefixPage>();
  for (const vault of wiki_vaults) {
    for (const page of [...vault.resident, ...vault.on_demand_pages]) {
      pageOf.set(page.path, { prefix: page.path, path: page.path, page_id: page.page_id, title: page.title, cite: page.cite });
    }
  }
  const lead_wiki_prefixes = ledger.listLeads(projectId).flatMap(({ id, name, state, wiki_prefixes }) => {
    if (state === 'retired') return [];
    const visible = wiki_prefixes.filter(prefix => wikiProjectReachesPath(prefix, projectId, []));
    return [{ id, name, state, wiki_prefixes: visible, pages: visible.map(prefix => pageOf.get(prefix) ?? { prefix, path: prefix, page_id: null, title: null, cite: null }) }];
  });
  return {
    wiki_vaults, lead_wiki_prefixes, skills, local_skills,
    machines: machines.map(({ id, host }) => ({ id, host })),
  };
}
