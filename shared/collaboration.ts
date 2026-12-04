// Intra-project task artifact contracts, and the one kind of frozen read-only reference left:
// a Wiki page pinned by citation. A project file or a run artifact is read through its own
// project's own registration instead of being frozen into a read-only grant.
import { localeMap } from './i18n.ts';
import type { WikiLoading, WikiWriteGovernance, WikiWritePolicy } from './wiki.ts';
import type { NodeLocalSkillSummary } from './node-protocol.ts';

export interface ProjectKnowledgeAccess {
  wiki_vaults: {
    id: string;
    name: string;
    is_default: boolean;
    access_source: 'grant' | 'default_all';
    effective_commit: string | null;
    all_shared_paths: boolean;
    effective_path_prefixes: string[];
    grant: { can_propose: boolean };
    own_room_writable: boolean;
    write_policy: WikiWritePolicy;
    write_rules: WikiWriteGovernance['writeRules'];
    page_count: number | null;
    resident: { page_id: string; path: string; title: string; summary: string; cite: string }[];
    on_demand: number | null;
    sync_error: boolean;
    push_error: boolean;
  }[];
  lead_wiki_prefixes: { id: string; name: string; state: 'active' | 'dormant'; wiki_prefixes: string[] }[];
  skills: {
    id: string;
    slug: string;
    name: string;
    description: string;
    loading: WikiLoading;
    enabled: boolean;
    source: 'managed' | 'directory';
    scope: 'project' | 'global';
    machine_ids: string[] | null;
  }[];
  local_skills: { machine_id: string; host: string; connected: boolean; skills: NodeLocalSkillSummary[] }[];
}

export type WikiRefKind = 'wiki_page';

export const TASK_CONTRACT_STATUSES = ['pending', 'delivered', 'blocked', 'clarified', 'superseded'] as const;
export type TaskContractStatus = (typeof TASK_CONTRACT_STATUSES)[number];
export const TASK_CONTRACT_STATUS_LABELS: Readonly<Record<TaskContractStatus, string>> = localeMap({
  pending: 'sh.collab.contractStatus.pending',
  delivered: 'sh.collab.contractStatus.delivered',
  blocked: 'sh.collab.contractStatus.blocked',
  clarified: 'sh.collab.contractStatus.clarified',
  superseded: 'sh.collab.contractStatus.superseded',
});

export interface ContractClarification {
  id: string;
  at: string;
  by: string;
  producer_revision: number;
  contract_version: number;
  question: string;
  answer?: string;
  answered_at?: string;
  answered_by?: string;
}

export interface TaskContract {
  id: string;
  created_at: string;
  updated_at: string;
  project_id: string;
  producer_task_id: string;
  consumer_task_id: string;
  contract_name: string;
  artifact_path: string;
  registered_version: number;
  status: TaskContractStatus;
  delivered_run_id: string | null;
  delivered_sha256: string | null;
  delivery_summary: string | null;
  clarifications: ContractClarification[];
  coalesced_revision: number;
  notified_version: number;
}

export const MAX_CONTRACT_CLARIFICATIONS = 10;
export const MAX_CONTRACT_CLARIFICATION_CHARS = 1000;
