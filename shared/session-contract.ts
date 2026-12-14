import type { VerifiedMessageOrigin } from './client-device.ts';
import type { LeadProcessEvent } from './lead-process.ts';
export type { VerifiedMessageOrigin } from './client-device.ts';

export type RoleScope = 'project_lead' | 'domain_lead' | 'worker' | 'review_worker' | 'side_ask';
export type SelectionSource = 'default' | 'explicit_topic' | 'explicit_task' | 'input' | 'approval' | 'retry' | 'queue' | 'resume';
export type InputKind = 'followup' | 'approval' | 'override' | 'continue' | 'rework' | 'auto_continue';

export interface FrozenModelSelection {
  readonly executor: string;
  readonly model: string;
  readonly effort?: string | null;
}

export interface PendingRound {
  readonly source: Extract<SelectionSource, 'retry' | 'queue' | 'resume'>;
  readonly selection: FrozenModelSelection | null;
  readonly revision: number;
}

export interface TurnExecutionEnvelope {
  readonly role: RoleScope;
  readonly origin: 'owner' | 'internal' | 'external';
  readonly verified_origin: VerifiedMessageOrigin | null;
  readonly effective_local_access: 'readonly' | 'controller';
  readonly login_id: string | null;
  readonly credential_ref: string | null;
  readonly target: { readonly kind: 'host' } | { readonly kind: 'machine'; readonly machine_uid: string; readonly node_id: string; readonly boot_epoch: number };
  readonly executor_id: string;
  readonly requested_model: FrozenModelSelection | null;
  readonly confirmed_model: FrozenModelSelection | null;
  readonly resume_ref: string | null;
  readonly pause_epoch: string;
}

export type TurnEventChannel = 'process' | 'final_draft';
export type PublicProcessEvent = LeadProcessEvent & { readonly channel: 'process' };
export interface TurnProcessSnapshot {
  readonly turn_id: string;
  readonly attempt_seq: number;
  readonly available: boolean;
  readonly reason?: 'evicted' | 'history_missing';
  readonly after_seq: number;
  readonly last_seq: number;
  readonly dropped: number;
  readonly events: readonly PublicProcessEvent[];
  readonly final_reply_ref: { readonly authoritative: 'message' | 'run_report'; readonly present: boolean };
}
