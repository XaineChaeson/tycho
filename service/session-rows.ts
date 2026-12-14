// `unassigned`: a message of the owner's that belongs to no project yet. It is never taken;
// the owner gives it a project, which makes it `received` (docs/design/project-sessions.md §2).
export type MessageState = 'received' | 'unassigned' | 'processing' | 'processed' | 'ignored' | 'unverified';

// Why a message belongs where it does (§1): the console page it was written on, the Task or Run
// it names (or an internal event is about), the WeCom chat's current project, the owner's choice
// or naming, the old global record (§6), or the trigger that delivered it (docs/design/triggers.md §3).
export type MessageBasis = 'console' | 'object' | 'current' | 'owner' | 'legacy' | 'trigger';

export interface MessageRow {
  origin_json?: string | null;
  router_model_json?: string | null;
  attempt_seq?: number;
  id: string;
  created_at: string;
  channel: string;
  external_id: string;
  thread: string | null;
  direction: 'in' | 'out';
  actor: string | null;
  text: string;
  state: MessageState | null;
  final: number;
  at: string;
  project_id: string | null;
  // Set when the message is taken: what is queued follows the project's current segment.
  segment_id: string | null;
  basis: MessageBasis | null;
  // What the WeCom front desk put to the owner when it could not place the message (§2): JSON of
  // front-desk.ts Candidates. Null for every other message.
  candidates_json: string | null;
  // The Task an internal message is about; null for every other message.
  task_id: string | null;
  // Project file ids attached to this message as a JSON string array; null when none.
  attachments_json: string | null;
  // External message id this message replies to / quotes (from IM channel); null when none.
  reply_to_external_id?: string | null;
  // Optional domain lead inside the project (null = Project Router).
  lead_id?: string | null;
  // Derived on projection from the latest confirmed `message.take` (not a ledger column).
  turn_message_id?: string | null;
}
