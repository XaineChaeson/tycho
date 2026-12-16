// A version identifies material, never the authority to read it.
import type { Ledger } from './ledger.ts';
import type { Scope } from './tools.ts';
import type { Args } from './tool-schema.ts';
import type { Ctx } from './db.ts';
import { deny, readSkill, skillMaterials, skillReader, skillSummary, skillTargetAllowed, type SkillTarget } from './skill-material.ts';

export interface SkillContext {
  contextId?: string;
  remote?: { machineId: string; machineUid: string; contextId?: string };
}

function leadTarget(ledger: Ledger, scope: Scope): SkillTarget | undefined {
  const { projectId, leadId, remote } = scope;
  if (scope.origin === 'external' || scope.crossProject) return;
  if (leadId) {
    const lead = ledger.findLead(leadId);
    if (lead?.project_id !== projectId || lead.state !== 'active' || lead.paused_at) return;
  }
  const placement = ledger.agentPlacement(projectId, leadId);
  if (!remote) {
    if (placement.placement_mode !== 'host' && placement.offline_policy !== 'fallback_host') return;
    return { projectId, machineId: ledger.hostMachine() ?? null, machineUid: ledger.hostMachineUid() };
  }
  if (placement.placement_mode !== 'machine' || ledger.getMachine(remote.machineId)?.poolId ||
      !placement.placement_machines.some(ref => ref === remote.machineId || ref === remote.machineUid)) return;
  return { projectId, machineId: remote.machineId, machineUid: remote.machineUid };
}

export function canReadLeadSkills(ledger: Ledger, scope: Scope) {
  const target = leadTarget(ledger, scope);
  return !!target && skillTargetAllowed(ledger, target);
}

export function leadSkillCatalog(ledger: Ledger, scope: Scope, maxChars?: number) {
  const lines: string[] = [], citations: string[] = [];
  const entries: { name: string; slug: string }[] = [];
  let bytes = 0;
  const target = leadTarget(ledger, scope);
  for (const { skill_id, version, entry: parsed } of target ? skillMaterials(ledger, target) : []) {
    const line = skillSummary(skill_id, version, parsed, maxChars);
    bytes += Buffer.byteLength(line) + 1;
    if (bytes > 32 * 1024) {
      lines.push('目录过长，其余技能未挂载。');
      break;
    }
    entries.push({ name: parsed.name, slug: skill_id.slice('host:'.length) });
    lines.push(line);
    citations.push('skill:' + version);
  }
  return { entries, citations, text: lines.length ? '[tycho 技能] 以下是资料。用 read_skill 传 skill_id 和 version，按返回的 references 选读操作卡。\n' + lines.join('\n') : '' };
}

export const leadSkillTool = (ledger: Ledger) => ({
  ...skillReader,
  run(args: Args, _ctx: Ctx, scope: Scope) {
    const { remote, projectId, leadId } = scope;
    const target = leadTarget(ledger, scope);
    if (!target || !scope.mountedTools?.some(tool => tool.name === skillReader.name)) throw deny();
    const context = ledger.currentContext(projectId, leadId ?? null);
    if (!context || context.id !== (remote ? remote.contextId : scope.contextId) ||
        (context.host_machine_uid ?? null) !== (remote?.machineUid ?? null)) throw deny();
    const launch = JSON.parse(context.launch_json ?? 'null');
    if (!launch || launch.privilege_domain === 'external' ||
        (remote ? launch.placement_mode !== 'machine' || launch.machine_id !== remote.machineId
          : launch.placement_mode === 'machine')) throw deny();
    return readSkill(ledger, target, JSON.parse(context.knowledge_json ?? '[]'), args);
  },
});
