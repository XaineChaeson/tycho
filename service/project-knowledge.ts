import type { ProjectKnowledgeAccess } from '../shared/collaboration.ts';
import { wikiProjectReachesPath } from '../shared/wiki.ts';
import type { Ledger } from './ledger.ts';
import type { Nodes } from './nodes.ts';
import { projectSkillMachines } from './skill-catalog.ts';

export async function projectKnowledgeAccess(ledger: Ledger, projectId: string,
  nodes: Pick<Nodes, 'connected'> & Partial<Pick<Nodes, 'reportedSkills'>>): Promise<ProjectKnowledgeAccess> {
  const wiki_vaults = await ledger.wiki.projectVaultAccess(projectId);
  ledger.getProject(projectId);
  const machines = ledger.composerMachines(projectId);
  const machineIds = new Set(machines.map(machine => machine.id));
  const sources = ledger.skillSources.ownedSlugSources();
  const skills: ProjectKnowledgeAccess['skills'] = [];
  for (const { id, slug, name, description, binding } of ledger.applicableSkills(projectId)) {
    const machine_ids = projectSkillMachines(binding, machineIds);
    if (machine_ids?.length === 0) continue;
    skills.push({
      id, slug, name, description, loading: binding.loading, enabled: binding.enabled, machine_ids,
      source: sources.has(slug) ? 'managed' : 'directory', scope: binding.project_ids === null ? 'global' : 'project',
    });
  }
  const local_skills = machines.flatMap(machine => {
    const reported = nodes.reportedSkills?.(machine.id)?.local_skills;
    return reported === undefined ? [] : [{
      machine_id: machine.id, host: machine.host, connected: nodes.connected(machine.id),
      skills: reported.map(({ slug, name, description }) => ({ slug, name, description })),
    }];
  });
  const lead_wiki_prefixes = ledger.listLeads(projectId).flatMap(({ id, name, state, wiki_prefixes }) =>
    state === 'retired' ? [] : [{ id, name, state, wiki_prefixes: wiki_prefixes.filter(prefix => wikiProjectReachesPath(prefix, projectId, [])) }]);
  return { wiki_vaults, lead_wiki_prefixes, skills, local_skills };
}
