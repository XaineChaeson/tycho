// Project configuration determines the tools a process mounts. Connections coming and going,
// available quota and the number of running rounds never change this set.
import { parseGitHubRepo } from './github.ts';
import type { Ledger, MachineRecord } from './ledger.ts';
import { poolAllowedForProject } from './node-pools.ts';

export type ToolCapability = 'machines' | 'spawn' | 'pool' | 'retirement' | 'github' | 'group' | 'broadcast' | 'inbound' | 'leads';

const unavailable: Record<ToolCapability, string> = {
  machines: '当前项目没有可用机器',
  spawn: '请先在项目中开启“允许派生机器”',
  pool: '当前项目没有可用算力池',
  retirement: '机器不在本项目可退役或确认的范围内',
  github: '当前项目未绑定 GitHub 仓库或连接未就绪。请在“设置 › GitHub”连接账号，并在项目设置中添加 GitHub 仓库来源。',
  group: '当前项目没有启用的绑定群聊',
  broadcast: '当前项目没有已启用且开启播报的绑定群聊',
  inbound: '当前回合没有获准回读答复的入站来源',
  leads: '当前项目没有活跃分管',
};
export const capabilityUnavailable = (capability: ToolCapability) => unavailable[capability];

export function projectToolCapabilities(
  ledger: Ledger, projectId: string, hasMachines: () => boolean, githubConnected: () => boolean,
  inventory?: readonly MachineRecord[],
) {
  const facts: Record<ToolCapability, () => boolean> = {
    machines: hasMachines,
    spawn: () => ledger.getProject(projectId).spawn_machines === 1,
    pool: () => ledger.nodePools.listPools().some(pool => poolAllowedForProject(pool, projectId)),
    retirement: () => enabled('pool') || enabled('spawn') || (inventory ?? ledger.listMachines()).some(m => m.scope?.project_id === projectId),
    github: () => ledger.projectSources(projectId).some(source => source.kind === 'repo' && parseGitHubRepo(source.url) !== null) && githubConnected(),
    group: () => ledger.listImGroupBindings(projectId).some(group => group.enabled),
    broadcast: () => ledger.listProjectBroadcastGroups(projectId).length > 0,
    inbound: () => ledger.hasInboundReplySource(projectId),
    leads: () => ledger.listLeads(projectId, { state: 'active' }).length > 0,
  };
  const found = new Map<ToolCapability, boolean>();
  function enabled(capability: ToolCapability): boolean {
    let value = found.get(capability);
    if (value === undefined) {
      value = facts[capability]();
      found.set(capability, value);
    }
    return value;
  }
  return enabled;
}
