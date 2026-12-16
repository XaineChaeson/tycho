import type { NodeCapabilities } from '@shared/node-protocol.ts';
import type { MachineEnds, MachineSourceView } from '@shared/labels.ts';
import type { OutputCapacity } from '@shared/node-output.ts';
import type { MachineExecutors } from './executors.ts';
export type * from '@shared/machine-replacement.ts';

export interface MachineNode {
  isolation?: import('@shared/node-protocol.ts').NodeIsolationCapabilitiesReport | null;
  isolation_trust?: import('@shared/node-protocol.ts').ParsedNodeTrustRecord | null;
  auto_update?: boolean | null;
  release_check?: string | null;
  capabilities?: NodeCapabilities | null;
  service_manager?: import('@shared/service-manager.ts').ServiceManagerReport | null;
  bounded_output?:1|null;
  output?:{capacity:OutputCapacity;invalidFile?:string;problems?:import('@shared/storage-space.ts').SpaceProblem[];unknown_sources?:number}|null;
  node_id: string;
  platform: string | null;
  joined_at: string | null;
  last_seen_at: string | null;
  connected: boolean;
  reported_runs: number;
  reported_unknown: number;
  source: MachineSourceView | null;
  ephemeral: boolean;
  scope: { project_id: string; executors: string[] | null } | null;
  ends: MachineEnds | null;
  // What the machine said about its own executors. Null: it has not reported yet.
  executors: MachineExecutors | null;
  // Read-only metadata summary of non-mirror local skills on this node (zero body/scripts).
  local_skills?: { slug: string; name: string; description: string }[];
  skill_projection?: { linked: number; local: number } | null;
  // What version its client runs and what it is doing about being behind the host
  // (docs/design/nodes.md §1.4). Null: a client too old to report it.
  release: NodeRelease | null;
}

// A machine's own report of the version it runs, and its last move towards the host's.
export interface NodeRelease {
  version: string;
  at: string;
  upgrade: null | { state: 'waiting' | 'failed'; target: string; detail: string; sample?: import('@shared/node-protocol.ts').NodeDrainSample };
}
