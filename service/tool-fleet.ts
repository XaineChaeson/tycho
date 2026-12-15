// The fleet's two read tools: the machines one project may use and the pools it may draw on, with
// the live facts each of them stands for — its rounds, the work not yet finished, the node's own
// report and, for a spawned node, how its registration ended. Kept out of the tool table because
// both answers read the same body of facts, and the table is a dispatch surface rather than a place
// for a second view of a machine.
import { corruptOutputFile } from '../shared/storage-space.ts';
import { spaceProblems } from './node-space.ts';
import { t } from '../shared/i18n.ts';
import type { OutputCapacity } from '../shared/node-output.ts';
import { poolMemberVersion, poolVersionCounts } from '../shared/node-pools.ts';
import { machineEndLines, machineScopeText, machineSourceText, nodeReleaseText } from '../shared/labels.ts';
import type { NodeLocalSkillSummary, NodeReleaseHeld } from '../shared/node-protocol.ts';
import type { ServiceManagerReport } from '../shared/service-manager.ts';
import { machineEnds, type Ledger, type MachineRecord } from './ledger.ts';
import { poolAllowedForProject } from './node-pools.ts';
import { json } from './tool-schema.ts';
import type { Scope } from './tools.ts';

export interface FleetPorts {
  allowedMachines: (scope: Scope) => Iterable<MachineRecord>;
  ledger: Pick<Ledger, 'roundsByMachine' | 'roundsOn' | 'getInvite' | 'retainedMachinesByUid' | 'nodePools'>;
  machines: { list: () => MachineRecord[] };
  nodes?: {
    connected: (machineId: string) => boolean;
    reportedOutput?: (id: string) => { capacity: OutputCapacity } | null;
    reportedCapabilities?: (machineId: string) => unknown;
    reportedAutoUpdate?: (machineId: string) => boolean | null;
    refusesProtocol?: (machineId: string) => boolean;
  };
  release?: { host: string; reported: (machineId: string) => NodeReleaseHeld | null };
  serviceManager?: (machineId: string) => ServiceManagerReport | null;
  localSkills?: (machineId: string) => NodeLocalSkillSummary[] | null | undefined;
}

export function createFleetViews(ports: FleetPorts) {
  const { ledger } = ports;

  function listMachines(here: Scope, includeLocalSkills = false): string {
    const allowed = ports.allowedMachines(here);
    const roundsMap = typeof ledger.roundsByMachine === 'function' ? ledger.roundsByMachine() : undefined;
    const unfinishedMap = typeof ledger.nodePools?.unfinishedTasksByMachine === 'function' ? ledger.nodePools.unfinishedTasksByMachine() : undefined;
    const lastActivityMap = typeof ledger.nodePools?.lastActivityByMachine === 'function' ? ledger.nodePools.lastActivityByMachine() : undefined;
    const retainedMap = typeof ledger.retainedMachinesByUid === 'function' ? ledger.retainedMachinesByUid() : undefined;
    return json([...allowed].map((machine) => {
      const rounds = roundsMap ? (roundsMap.get(machine.id) ?? { active: 0, unread: 0 }) : ledger.roundsOn(machine.id);
      const ends = machine.ephemeral === true
        ? machineEnds(machine, machine.inviteId === undefined ? undefined : ledger.getInvite(machine.inviteId), rounds.unread, retainedMap?.get(machine.uid) ?? null)
        : undefined;
      const connected = ports.nodes?.connected(machine.id) ?? null;
      const c = connected ? ports.nodes?.reportedOutput?.(machine.id)?.capacity : undefined;
      const problems = spaceProblems(!!connected, c, Date.now());
      const nodeLocalSkills = includeLocalSkills ? ports.localSkills?.(machine.id) : undefined;
      const unfinished = unfinishedMap ? (unfinishedMap.get(machine.id) ?? []) : (ledger.nodePools?.unfinishedTasksOnMachine(machine.id) ?? []);
      const lastActivity = lastActivityMap ? (lastActivityMap.get(machine.id) ?? null) : (ledger.nodePools?.lastActivityOnMachine(machine.id) ?? null);
      return {
        id: machine.id, host: machine.host,
        ...(machine.note ? { note: machine.note } : {}),
        ...(machine.poolId ? { pool_id: machine.poolId } : {}),
        ...(machine.labels && machine.labels.length > 0 ? { labels: machine.labels } : {}),
        ...(machine.externalId ? { external_id: machine.externalId } : {}),
        ...(machine.lastRemoteState === undefined ? {} : {
          last_remote_state: machine.lastRemoteState,
          last_remote_confirmed_at: machine.lastRemoteConfirmedAt ?? null,
        }),
        ...(machine.transport ? { transport: machine.transport } : {}),
        connected,
        storage: {
          advice: problems.map(p => t('mach.space.' + p, { file: corruptOutputFile(c?.issue) ?? '' })),
          ...(c && !problems.includes('stale') && {
            sample: c.space,
            ...(!c.issue && { output_free_bytes: c.free_bytes, output_reserved_bytes: c.reserved_bytes, available_runs: c.available_runs }),
          }),
        },
        active_runs: rounds.active,
        idle_since: rounds.active > 0 ? null : (lastActivity ?? machine.joinedAt ?? null),
        ...(unfinished.length > 0 ? { unfinished_tasks: unfinished } : {}),
        service_manager: ports.serviceManager?.(machine.id) ?? null,
        ...(ports.release === undefined ? {} : { tycho: nodeReleaseText(ports.release.reported(machine.id), ports.release.host) }),
        ...(nodeLocalSkills != null ? { local_skills: nodeLocalSkills } : {}),
        capabilities: ports.nodes?.reportedCapabilities?.(machine.id) ?? null,
        auto_update: ports.nodes?.reportedAutoUpdate?.(machine.id) ?? null,
        source: machineSourceText(machine.source),
        ephemeral: machine.ephemeral === true,
        ...(ends === undefined ? {} : {
          scope: machineScopeText(machine.scope),
          ends: Object.fromEntries(machineEndLines(ends).map(({ label, text }) => [label, text])),
        }),
      };
    }));
  }

  function listPools(here: Scope): string {
    const pools = (ledger.nodePools?.listPools() ?? []).filter((pool) => poolAllowedForProject(pool, here.projectId));
    const allMachines = ports.machines.list();
    const roundsMap = typeof ledger.roundsByMachine === 'function' ? ledger.roundsByMachine() : undefined;
    const unfinishedMap = typeof ledger.nodePools?.unfinishedTasksByMachine === 'function' ? ledger.nodePools.unfinishedTasksByMachine() : undefined;
    const lastActivityMap = typeof ledger.nodePools?.lastActivityByMachine === 'function' ? ledger.nodePools.lastActivityByMachine() : undefined;
    return json(pools.map((pool) => {
      const members = allMachines.filter((m) => m.poolId === pool.id && m.leftAt === undefined);
      const details = members.map((m) => {
        const connected = ports.nodes?.connected(m.id) ?? false;
        const rounds = roundsMap ? (roundsMap.get(m.id) ?? { active: 0, unread: 0 }) : ledger.roundsOn(m.id);
        const unfinished = unfinishedMap ? (unfinishedMap.get(m.id) ?? []) : ledger.nodePools.unfinishedTasksOnMachine(m.id);
        const lastActivity = lastActivityMap ? (lastActivityMap.get(m.id) ?? null) : ledger.nodePools.lastActivityOnMachine(m.id);
        return {
          id: m.id,
          host: m.host,
          tycho: nodeReleaseText(ports.release?.reported(m.id), ports.release?.host),
          pool_version: poolMemberVersion({ connected, left_at: m.leftAt, drain_at: m.drainAt,
            release: ports.release?.reported(m.id), auto_update: ports.nodes?.reportedAutoUpdate?.(m.id),
            protocol_mismatch: ports.nodes?.refusesProtocol?.(m.id) ?? false }, ports.release?.host),
          capabilities: ports.nodes?.reportedCapabilities?.(m.id) ?? null,
          auto_update: ports.nodes?.reportedAutoUpdate?.(m.id) ?? null,
          connected,
          ephemeral: m.ephemeral === true,
          transport: m.transport ?? 'direct',
          ...(m.bridgeHost ? { bridge_host: m.bridgeHost } : {}),
          labels: m.labels ?? [],
          external_id: m.externalId ?? null,
          ...(m.lastRemoteState === undefined ? {} : {
            last_remote_state: m.lastRemoteState,
            last_remote_confirmed_at: m.lastRemoteConfirmedAt ?? null,
          }),
          active_runs: rounds.active,
          draining: m.drainAt !== undefined,
          idle_since: rounds.active > 0 ? null : (lastActivity ?? m.joinedAt ?? null),
          unfinished_tasks: unfinished,
        };
      });
      const online = details.filter((d) => d.connected && !d.draining);
      const busy = online.filter((d) => d.active_runs > 0);
      return {
        id: pool.id,
        name: pool.name,
        description: pool.description,
        max_nodes: pool.maxNodes,
        trust_local_executors: pool.trustLocalExecutors,
        ...poolVersionCounts(details.map(member => member.pool_version)),
        has_enrollment_token: pool.hasToken,
        queued_tasks: ledger.nodePools.queuedTasksForPool(pool.id),
        online_nodes: online.length,
        idle_nodes: online.length - busy.length,
        busy_nodes: busy.length,
        nodes: details,
      };
    }));
  }

  return { listMachines, listPools };
}
