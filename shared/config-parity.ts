// Shared contracts for Tycho v1.4.0 Agent-Owner configuration parity:
// risk tiers, delivery modes, unified config proposals, and zero-secret action cards.
// Keep all runtime strings English/ASCII in `shared/` to satisfy `npm run check:i18n`.

export const CONFIG_RISK_LEVELS = ['L0', 'L1', 'L2'] as const;
export type ConfigRiskLevel = (typeof CONFIG_RISK_LEVELS)[number];

export const CONFIG_DELIVERY_MODES = ['direct', 'approve_diff', 'action_card'] as const;
export type ConfigDeliveryMode = (typeof CONFIG_DELIVERY_MODES)[number];

export const CONFIG_SCOPES = ['project', 'global'] as const;
export type ConfigScope = (typeof CONFIG_SCOPES)[number];

export const CONFIG_ROLLBACK_MODES = ['snapshot', 'compensating', 'none'] as const;
export type ConfigRollbackMode = (typeof CONFIG_ROLLBACK_MODES)[number];

// The 11 configuration domains covering Tycho's complete control-plane surface.
export const CONFIG_DOMAINS = [
  'settings',
  'dispatch',
  'project',
  'account',
  'machine',
  'pool',
  'trigger',
  'knowledge',
  'integrations',
  'appearance',
  'security',
] as const;
export type ConfigDomain = (typeof CONFIG_DOMAINS)[number];

export const CONFIG_PROPOSAL_STATUSES = [
  'direct_applied',
  'pending',
  'applied',
  'auto_applied',
  'rejected',
  'reverted',
  'expired',
] as const;
export type ConfigProposalStatus = (typeof CONFIG_PROPOSAL_STATUSES)[number];

// Type-level exclusion of `'external'`: external inbound turns may never author proposals or cards.
export const CONFIG_PROPOSAL_ORIGINS = ['owner', 'internal'] as const;
export type ConfigProposalOrigin = (typeof CONFIG_PROPOSAL_ORIGINS)[number];

export const ACTION_CARD_KINDS = [
  'oauth_login_claude',
  'oauth_login_codex',
  'machine_executor_sign_in',
  'account_create_api_key',
  'account_credential_rotate',
  'admit_device_or_machine',
  'passphrase_manage',
  'manage_console_sessions',
  'pool_create_with_token',
  'pool_token_manage',
  'inbound_key_rotate',
  'wecom_secret_set',
  'weixin_auth',
  'github_auth',
  'machine_isolation_trust',
  'security_setting_change',
  'destructive_delete',
] as const;
export type ActionCardKind = (typeof ACTION_CARD_KINDS)[number];

export const ACTION_CARD_STATUSES = [
  'open',
  'in_progress',
  'completed',
  'cancelled',
  'expired',
] as const;
export type ActionCardStatus = (typeof ACTION_CARD_STATUSES)[number];

export const LEGACY6_KIND_TO_ACTION_ID = {
  global_setting: 'setting.update',
  global_dispatch_slots: 'dispatch.set_global_slots',
  project_dispatch_slots: 'dispatch.set_project_slots',
  project_router: 'project.set_router',
  project_machines: 'project.machines',
  login_max_runs: 'account.set_login_max_runs',
} as const;
export type Legacy6Kind = keyof typeof LEGACY6_KIND_TO_ACTION_ID;
export type Legacy6ActionId = (typeof LEGACY6_KIND_TO_ACTION_ID)[Legacy6Kind];

export const ACTION_ID_TO_LEGACY6_KIND: Readonly<Record<Legacy6ActionId, Legacy6Kind>> = {
  'setting.update': 'global_setting',
  'dispatch.set_global_slots': 'global_dispatch_slots',
  'dispatch.set_project_slots': 'project_dispatch_slots',
  'project.set_router': 'project_router',
  'project.machines': 'project_machines',
  'account.set_login_max_runs': 'login_max_runs',
};

export const ACTION_CARD_TICKET_HEADER = 'X-Tycho-Card-Ticket';
export const ACTION_CARD_TTL_MS = 15 * 60 * 1000;
export const ACTION_CARD_TICKET_TTL_MS = 5 * 60 * 1000;
export const ACTION_CARD_PROJECT_QUOTA = 5;
export const ACTION_CARD_GLOBAL_QUOTA = 15;

export interface ConfigDiffItem {
  readonly field: string;
  readonly label: string;
  readonly before: unknown;
  readonly after: unknown;
  readonly before_text?: string;
  readonly after_text?: string;
}

export interface ConfigProposalRecord {
  readonly id: string;
  readonly created_at: string;
  readonly action_id: string;
  readonly domain: ConfigDomain;
  readonly risk_level: ConfigRiskLevel;
  readonly delivery: ConfigDeliveryMode;
  readonly scope: ConfigScope;
  readonly project_id: string | null;
  readonly project_name: string | null;
  readonly lead_id: string | null;
  readonly segment_id: string | null;
  readonly message_id: string | null;
  readonly tool_call_id: string | null;
  readonly proposer: string;
  readonly origin: ConfigProposalOrigin;
  readonly reason: string;
  readonly status: ConfigProposalStatus;
  readonly rollback_mode: ConfigRollbackMode;
  readonly input: Record<string, unknown>;
  readonly before: unknown;
  readonly diff: readonly ConfigDiffItem[];
  readonly config_version?: string;
  readonly applied_version?: string;
  readonly idempotency_key: string | null;
  readonly summary: string;
  readonly before_text: string;
  readonly after_text: string;
  readonly requires_restart: boolean;
  readonly decided_at: string | null;
  readonly decided_by: string | null;
  readonly decision_note: string | null;
  readonly reverted_at: string | null;
  readonly reverted_by: string | null;
  // Backward-compatible structured change payload consumed by legacy v1.3.1 callers/tests.
  readonly change?: unknown;
}

export interface ActionCardRecord {
  readonly id: string;
  readonly created_at: string;
  readonly expires_at: string;
  readonly card_kind: ActionCardKind;
  readonly action_id: string | null;
  readonly scope: ConfigScope;
  readonly project_id: string | null;
  readonly lead_id: string | null;
  readonly segment_id: string | null;
  readonly message_id: string | null;
  readonly tool_call_id: string | null;
  readonly origin: ConfigProposalOrigin;
  readonly title: string;
  readonly reason: string;
  readonly params: Record<string, unknown>;
  readonly status: ActionCardStatus;
  readonly bound_session_id: string | null;
  readonly flow_session_id: string | null;
  readonly completed_at: string | null;
  readonly completed_by: string | null;
  readonly receipt_summary: string | null;
  readonly receipt_message_id: string | null;
}

export interface ActionCardRequestResult {
  readonly card_id: string;
  readonly card_kind: ActionCardKind;
  readonly status: ActionCardStatus;
  readonly deduped: boolean;
  readonly expires_at: string;
  readonly summary: string;
}

// The directory an Agent reads first: what action ids exist and the tier each carries. The prose
// (title, summary, schema, current values) is the `inspectAction` answer for one id, not part of
// the listing: with the whole Wave B2 surface the directory has to stay a directory.
export interface ConfigActionCatalogEntry {
  readonly action_id: string;
  readonly domain: ConfigDomain;
  readonly risk_level: ConfigRiskLevel;
  readonly delivery: ConfigDeliveryMode;
  readonly scope: ConfigScope;
  readonly title: string;
}

export interface ConfigActionDetail extends ConfigActionCatalogEntry {
  readonly rollback_mode: ConfigRollbackMode;
  readonly allow_agent_auto_apply: boolean;
  readonly requires_restart: boolean;
  readonly summary: string;
  readonly input_schema: Record<string, unknown>;
  readonly current: unknown;
}

const RISK_SET: ReadonlySet<string> = new Set(CONFIG_RISK_LEVELS);
const DELIVERY_SET: ReadonlySet<string> = new Set(CONFIG_DELIVERY_MODES);
const SCOPE_SET: ReadonlySet<string> = new Set(CONFIG_SCOPES);
const ROLLBACK_SET: ReadonlySet<string> = new Set(CONFIG_ROLLBACK_MODES);
const DOMAIN_SET: ReadonlySet<string> = new Set(CONFIG_DOMAINS);
const STATUS_SET: ReadonlySet<string> = new Set(CONFIG_PROPOSAL_STATUSES);
const ORIGIN_SET: ReadonlySet<string> = new Set(CONFIG_PROPOSAL_ORIGINS);
const CARD_KIND_SET: ReadonlySet<string> = new Set(ACTION_CARD_KINDS);
const CARD_STATUS_SET: ReadonlySet<string> = new Set(ACTION_CARD_STATUSES);

export const isConfigRiskLevel = (v: unknown): v is ConfigRiskLevel => typeof v === 'string' && RISK_SET.has(v);
export const isConfigDeliveryMode = (v: unknown): v is ConfigDeliveryMode => typeof v === 'string' && DELIVERY_SET.has(v);
export const isConfigScope = (v: unknown): v is ConfigScope => typeof v === 'string' && SCOPE_SET.has(v);
export const isConfigRollbackMode = (v: unknown): v is ConfigRollbackMode => typeof v === 'string' && ROLLBACK_SET.has(v);
export const isConfigDomain = (v: unknown): v is ConfigDomain => typeof v === 'string' && DOMAIN_SET.has(v);
export const isConfigProposalStatus = (v: unknown): v is ConfigProposalStatus => typeof v === 'string' && STATUS_SET.has(v);
export const isConfigProposalOrigin = (v: unknown): v is ConfigProposalOrigin => typeof v === 'string' && ORIGIN_SET.has(v);
export const isActionCardKind = (v: unknown): v is ActionCardKind => typeof v === 'string' && CARD_KIND_SET.has(v);
export const isActionCardStatus = (v: unknown): v is ActionCardStatus => typeof v === 'string' && CARD_STATUS_SET.has(v);

export function isLegacy6Kind(value: unknown): value is Legacy6Kind {
  return typeof value === 'string' && Object.hasOwn(LEGACY6_KIND_TO_ACTION_ID, value);
}

export function isLegacy6ActionId(value: unknown): value is Legacy6ActionId {
  return typeof value === 'string' && Object.hasOwn(ACTION_ID_TO_LEGACY6_KIND, value);
}
