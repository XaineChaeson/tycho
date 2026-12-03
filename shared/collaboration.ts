// Intra-project task artifact contracts, and the one kind of frozen read-only reference left:
// a Wiki page pinned by citation. A project file or a run artifact is read through its own
// project's own registration instead of being frozen into a read-only grant.
import { localeMap } from './i18n.ts';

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
