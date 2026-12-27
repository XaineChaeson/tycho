import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';

export const V73_SCHEMA_VERSION = 73;

/**
 * Exact 56 user-table DDL statements from Tycho 2.9.44 (`ea8758d2`) schema v73.
 * Combined with SQLite's auto-created `sqlite_sequence` (via `change.seq AUTOINCREMENT`),
 * these create all 57 tables recorded in `native3/schema.json` with identical columns,
 * types, NOT NULL flags, defaults, CHECK/UNIQUE/FK constraints, and STRICT modes.
 */
export const V73_TABLE_DDL: Readonly<Record<string, string>> = Object.freeze({
  project: `CREATE TABLE project (
    id TEXT PRIMARY KEY, created_at TEXT NOT NULL, name TEXT NOT NULL,
    logins_json TEXT NOT NULL DEFAULT '[]', machines_json TEXT NOT NULL DEFAULT '[]',
    spawn_machines INTEGER NOT NULL DEFAULT 0, login_mode TEXT NOT NULL DEFAULT 'selected',
    paused_at TEXT, grants_json TEXT NOT NULL DEFAULT '["accept"]', archived_at TEXT,
    sources_json TEXT NOT NULL DEFAULT '[]', router_account TEXT, dispatch_order_json TEXT,
    category TEXT, pinned INTEGER NOT NULL DEFAULT 0, sort_order INTEGER NOT NULL DEFAULT 0,
    router_tier TEXT CHECK (router_tier IN ('light', 'standard')),
    pause_epoch INTEGER NOT NULL DEFAULT 0 CHECK (pause_epoch >= 0),
    placement_mode TEXT NOT NULL DEFAULT 'host' CHECK (placement_mode IN ('host', 'machine')),
    placement_machines_json TEXT NOT NULL DEFAULT '[]',
    offline_policy TEXT NOT NULL DEFAULT 'queue' CHECK (offline_policy IN ('queue', 'fallback_host')),
    local_access TEXT NOT NULL DEFAULT 'readonly' CHECK (local_access IN ('readonly', 'controller'))
  )`,
  node_pool: `CREATE TABLE node_pool (
    id TEXT PRIMARY KEY, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, name TEXT NOT NULL,
    description TEXT, project_ids_json TEXT, max_nodes INTEGER CHECK (max_nodes IS NULL OR max_nodes >= 1),
    trust_local_executors_json TEXT, tier_defaults_json TEXT, token_hash TEXT, token_prefix TEXT,
    token_expires_at TEXT, provider_binding_json TEXT
  )`,
  project_lead: `CREATE TABLE project_lead (
    id TEXT PRIMARY KEY, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    project_id TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
    name TEXT NOT NULL, charter TEXT NOT NULL DEFAULT '',
    state TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'dormant', 'retired')),
    pinned INTEGER NOT NULL DEFAULT 0, dormant_after_days INTEGER,
    placement_mode TEXT NOT NULL DEFAULT 'host' CHECK (placement_mode IN ('host', 'machine')),
    placement_machines_json TEXT NOT NULL DEFAULT '[]',
    offline_policy TEXT NOT NULL DEFAULT 'queue' CHECK (offline_policy IN ('queue', 'fallback_host')),
    local_access TEXT NOT NULL DEFAULT 'readonly' CHECK (local_access IN ('readonly', 'controller')),
    default_source_id TEXT, default_machine_id TEXT, router_account TEXT, grants_override_json TEXT,
    wiki_prefixes_json TEXT NOT NULL DEFAULT '[]', sort_order INTEGER NOT NULL DEFAULT 0,
    last_active_at TEXT NOT NULL, dormant_at TEXT, retired_at TEXT, retire_reason TEXT,
    default_pool_id TEXT REFERENCES node_pool(id) ON DELETE SET NULL,
    router_tier TEXT CHECK (router_tier IN ('light', 'standard')),
    pause_epoch INTEGER NOT NULL DEFAULT 0 CHECK (pause_epoch >= 0), paused_at TEXT,
    UNIQUE (project_id, name)
  )`,
  task: `CREATE TABLE task (
    id TEXT PRIMARY KEY, created_at TEXT NOT NULL, project_id TEXT REFERENCES project(id),
    parent_id TEXT REFERENCES task(id), title TEXT NOT NULL, goal TEXT NOT NULL, scope TEXT,
    acceptance TEXT, revision INTEGER NOT NULL DEFAULT 1, login_id TEXT, priority INTEGER NOT NULL DEFAULT 0,
    state TEXT NOT NULL, reason TEXT, wake_at TEXT, created_by TEXT NOT NULL, closed_at TEXT,
    tier_reason TEXT, review_of_json TEXT, verdict_json TEXT, trigger_fire_id TEXT, skills_json TEXT,
    landing_json TEXT, prefer_json TEXT, source_json TEXT, machine_id TEXT,
    thread_pinned INTEGER NOT NULL DEFAULT 0, thread_archived_at TEXT,
    lead_id TEXT REFERENCES project_lead(id) ON DELETE SET NULL,
    pool_id TEXT REFERENCES node_pool(id) ON DELETE SET NULL,
    target_labels_json TEXT, prefer_machine_id TEXT,
    owner_accept_required INTEGER NOT NULL DEFAULT 0 CHECK (owner_accept_required IN (0, 1)),
    tier TEXT NOT NULL DEFAULT 'standard' CHECK (tier IN ('light', 'standard')),
    independent_review INTEGER NOT NULL DEFAULT 0 CHECK (independent_review IN (0, 1)),
    review_focus TEXT, machine_uid TEXT CHECK(machine_uid IS NULL OR machine_id IS NOT NULL),
    origin_message_id TEXT, model_selection_json TEXT,
    model_selection_version INTEGER NOT NULL DEFAULT 0 CHECK(model_selection_version >= 0),
    pending_round_json TEXT, recovery_json TEXT, recovery_consumed_epoch INTEGER
  )`,
  run: `CREATE TABLE run (
    id TEXT PRIMARY KEY, created_at TEXT NOT NULL, task_id TEXT NOT NULL REFERENCES task(id),
    task_revision INTEGER NOT NULL, login_id TEXT, login_name TEXT, host TEXT NOT NULL, session_ref TEXT,
    state TEXT NOT NULL, marker TEXT NOT NULL, role_id, role_name, tier, executor, exit_code INTEGER,
    exit_kind TEXT, started_at TEXT, ended_at TEXT, last_progress_at TEXT, machine_id TEXT, node_id TEXT,
    releases_dropped_at TEXT, code_dropped_at TEXT, settlement_digest TEXT, capture_result_json TEXT,
    receipt_json TEXT, error_json TEXT, artifacts_json TEXT, snapshot_json TEXT NOT NULL
  )`,
  router_segment: `CREATE TABLE router_segment (
    id TEXT PRIMARY KEY, created_at TEXT NOT NULL, project_id TEXT NOT NULL REFERENCES project(id),
    seq INTEGER NOT NULL, state TEXT NOT NULL, closed_at TEXT,
    lead_id TEXT REFERENCES project_lead(id) ON DELETE CASCADE,
    model_selection_version INTEGER NOT NULL DEFAULT 0 CHECK(model_selection_version >= 0),
    UNIQUE (project_id, seq)
  )`,
  router_context: `CREATE TABLE router_context (
    id TEXT PRIMARY KEY, created_at TEXT NOT NULL, segment_id TEXT REFERENCES router_segment(id),
    project_id TEXT REFERENCES project(id), session_ref TEXT, pid INTEGER, marker TEXT NOT NULL,
    state TEXT NOT NULL, login_id TEXT, credential_ref TEXT, launch_json TEXT, live_at TEXT,
    last_turn_at TEXT, closed_at TEXT, closed_reason TEXT, material_json TEXT, knowledge_json TEXT,
    login_name TEXT, context_tokens INTEGER, lead_id TEXT REFERENCES project_lead(id) ON DELETE CASCADE,
    host_machine_uid TEXT
  )`,
  message: `CREATE TABLE message (
    id TEXT PRIMARY KEY, created_at TEXT NOT NULL, channel TEXT NOT NULL, external_id TEXT NOT NULL,
    thread TEXT, direction TEXT NOT NULL, actor TEXT, text TEXT NOT NULL, state TEXT,
    final INTEGER NOT NULL DEFAULT 0, at TEXT NOT NULL, project_id TEXT REFERENCES project(id),
    segment_id TEXT REFERENCES router_segment(id), basis TEXT, candidates_json TEXT,
    task_id TEXT REFERENCES task(id), attachments_json TEXT, reply_to_external_id TEXT,
    lead_id TEXT REFERENCES project_lead(id) ON DELETE SET NULL, origin_json TEXT, router_model_json TEXT,
    attempt_seq INTEGER NOT NULL DEFAULT 0 CHECK(attempt_seq >= 0), UNIQUE (channel, external_id)
  )`,
  input: `CREATE TABLE input (
    id TEXT PRIMARY KEY, created_at TEXT NOT NULL, task_id TEXT NOT NULL REFERENCES task(id),
    text TEXT NOT NULL, actor TEXT NOT NULL, message_id TEXT REFERENCES message(id),
    state TEXT NOT NULL, run_id TEXT REFERENCES run(id), kind TEXT NOT NULL DEFAULT 'followup',
    worker_model_json TEXT, origin_json TEXT
  )`,
  approval: `CREATE TABLE approval (
    id TEXT PRIMARY KEY, created_at TEXT NOT NULL, task_id TEXT REFERENCES task(id),
    project_id TEXT REFERENCES project(id), title TEXT, run_id TEXT REFERENCES run(id),
    task_revision INTEGER NOT NULL DEFAULT 0, questions_json TEXT NOT NULL, state TEXT NOT NULL,
    mode TEXT NOT NULL DEFAULT 'blocking', default_answers_json TEXT, auto_proceed_at TEXT,
    auto_proceeded_at TEXT, answers_json TEXT, answered_by TEXT, answered_via TEXT, decided_at TEXT,
    prior_answers_json TEXT, prior_answered_by TEXT, prior_answered_via TEXT, review_task_id TEXT,
    reviewed_at TEXT, reviewed_by TEXT, next_step TEXT, lead_id TEXT REFERENCES project_lead(id) ON DELETE SET NULL,
    action_json TEXT, origin_event_id TEXT, answer_revision INTEGER NOT NULL DEFAULT 0
  )`,
  outbox: `CREATE TABLE outbox (
    id TEXT PRIMARY KEY, created_at TEXT NOT NULL, channel TEXT NOT NULL, kind TEXT NOT NULL,
    payload_json TEXT NOT NULL, state TEXT NOT NULL, tries INTEGER NOT NULL DEFAULT 0,
    next_at TEXT NOT NULL, error TEXT, first_failed_at TEXT
  )`,
  front_desk: `CREATE TABLE front_desk (
    id TEXT PRIMARY KEY, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, bot TEXT NOT NULL,
    chat TEXT NOT NULL, sender TEXT NOT NULL, project_id TEXT REFERENCES project(id),
    UNIQUE (bot, chat, sender)
  )`,
  push: `CREATE TABLE push (
    id TEXT PRIMARY KEY, created_at TEXT NOT NULL, key TEXT NOT NULL UNIQUE, level TEXT NOT NULL,
    kind TEXT NOT NULL, project_id TEXT REFERENCES project(id), payload_json TEXT NOT NULL,
    state TEXT NOT NULL, reminded INTEGER NOT NULL DEFAULT 0, last_at TEXT, recipient_key TEXT,
    event_type TEXT, event_key TEXT, delivery_tier TEXT, route_status TEXT, payload_hash TEXT,
    batch_key TEXT, breaker_scope TEXT, breaker_epoch INTEGER, first_notification_id TEXT
  )`,
  trigger_rule: `CREATE TABLE trigger_rule (
    id TEXT PRIMARY KEY, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    project_id TEXT NOT NULL REFERENCES project(id), name TEXT NOT NULL, enabled INTEGER NOT NULL,
    source TEXT NOT NULL, params_json TEXT NOT NULL, instruction TEXT NOT NULL, missed TEXT NOT NULL,
    expires_at TEXT, push_final INTEGER NOT NULL, revision INTEGER NOT NULL, created_by TEXT NOT NULL,
    deleted_at TEXT, rejected_count INTEGER NOT NULL DEFAULT 0, rejected_at TEXT, rejected_reason TEXT,
    streak_reason TEXT, streak_count INTEGER NOT NULL DEFAULT 0, problem_since TEXT, alerted_at TEXT,
    broadcast_groups INTEGER NOT NULL DEFAULT 0, broadcast_group_ids_json TEXT NOT NULL DEFAULT '[]',
    lead_id TEXT REFERENCES project_lead(id) ON DELETE SET NULL
  )`,
  inbound_source: `CREATE TABLE inbound_source (
    id TEXT PRIMARY KEY, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, name TEXT NOT NULL,
    kind TEXT NOT NULL, projects_json TEXT NOT NULL, note TEXT NOT NULL DEFAULT '',
    push_final INTEGER NOT NULL, enabled INTEGER NOT NULL, created_by TEXT NOT NULL, deleted_at TEXT,
    rejected_count INTEGER NOT NULL DEFAULT 0, rejected_at TEXT, rejected_reason TEXT,
    streak_reason TEXT, streak_count INTEGER NOT NULL DEFAULT 0, problem_since TEXT,
    streak_project_id TEXT, alerted_at TEXT, result_reply INTEGER NOT NULL DEFAULT 0 CHECK (result_reply IN (0,1)),
    broadcast_groups INTEGER NOT NULL DEFAULT 0, broadcast_group_ids_json TEXT NOT NULL DEFAULT '[]',
    lead_routes_json TEXT, handler_json TEXT CHECK (handler_json IS NULL OR json_valid(handler_json))
  )`,
  inbound_key: `CREATE TABLE inbound_key (
    id TEXT PRIMARY KEY, source_id TEXT NOT NULL REFERENCES inbound_source(id),
    created_at TEXT NOT NULL, created_by TEXT NOT NULL, retires_at TEXT
  )`,
  trigger_fire: `CREATE TABLE trigger_fire (
    id TEXT PRIMARY KEY, created_at TEXT NOT NULL, trigger_id TEXT REFERENCES trigger_rule(id),
    source_id TEXT REFERENCES inbound_source(id), project_id TEXT NOT NULL REFERENCES project(id),
    event_id TEXT NOT NULL, digest TEXT NOT NULL, scheduled_at TEXT, revision INTEGER,
    periodic INTEGER NOT NULL, data_json TEXT NOT NULL, message_id TEXT REFERENCES message(id),
    outcome TEXT NOT NULL, merged_into TEXT REFERENCES trigger_fire(id), merged_count INTEGER NOT NULL,
    merged_capped INTEGER NOT NULL DEFAULT 0, push_final INTEGER NOT NULL, keep_until TEXT NOT NULL,
    released_at TEXT, broadcast_groups INTEGER NOT NULL DEFAULT 0,
    broadcast_group_ids_json TEXT NOT NULL DEFAULT '[]',
    delivery_json TEXT CHECK (delivery_json IS NULL OR (source_id IS NOT NULL AND message_id IS NULL AND json_valid(delivery_json))),
    CHECK ((trigger_id IS NOT NULL) + (source_id IS NOT NULL) = 1)
  )`,
  trigger_cursor: `CREATE TABLE trigger_cursor (
    trigger_id TEXT PRIMARY KEY REFERENCES trigger_rule(id), done_at TEXT NOT NULL
  )`,
  router_call: `CREATE TABLE router_call (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
    message_id TEXT NOT NULL REFERENCES message(id) ON DELETE CASCADE, message_ids_json TEXT NOT NULL,
    context_id TEXT REFERENCES router_context(id) ON DELETE SET NULL, name TEXT NOT NULL,
    started_at TEXT NOT NULL, request TEXT, result TEXT, result_state TEXT, receipt_at TEXT,
    finished_at TEXT, operation_key TEXT, operation_hash TEXT, operation_result TEXT
  )`,
  router_template: `CREATE TABLE router_template (hash TEXT PRIMARY KEY, text TEXT NOT NULL)`,
  router_exchange: `CREATE TABLE router_exchange (
    id TEXT PRIMARY KEY, message_id TEXT NOT NULL REFERENCES message(id) ON DELETE CASCADE,
    context_id TEXT NOT NULL REFERENCES router_context(id) ON DELETE CASCADE,
    phase TEXT NOT NULL CHECK (phase IN ('material', 'request')), started_at TEXT NOT NULL,
    input TEXT NOT NULL, template_hash TEXT NOT NULL REFERENCES router_template(hash),
    output TEXT, outcome TEXT, finished_at TEXT
  )`,
  inbound_receipt_reply: `CREATE TABLE inbound_receipt_reply (
    fire_id TEXT PRIMARY KEY REFERENCES trigger_fire(id) ON DELETE CASCADE, text TEXT
  )`,
  change: `CREATE TABLE change (
    seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL,
    at TEXT NOT NULL, actor TEXT NOT NULL, message_id TEXT REFERENCES message(id),
    task_id TEXT REFERENCES task(id), run_id TEXT REFERENCES run(id), action TEXT NOT NULL,
    detail_json TEXT, tool_call_id TEXT REFERENCES router_call(id) ON DELETE SET NULL
  )`,
  setting: `CREATE TABLE setting (
    id TEXT PRIMARY KEY, created_at TEXT NOT NULL, key TEXT NOT NULL UNIQUE, value_json TEXT NOT NULL
  )`,
  account: `CREATE TABLE account (
    id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    executor TEXT NOT NULL, tiers_json TEXT NOT NULL, permission_mode TEXT, timeout_ms INTEGER,
    max_runs INTEGER, credential_ref TEXT, provider_json TEXT, credential_at TEXT
  )`,
  machine_login: `CREATE TABLE machine_login (
    id TEXT NOT NULL UNIQUE, machine_uid TEXT NOT NULL, machine_id TEXT NOT NULL, executor TEXT NOT NULL,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL, tiers_json TEXT NOT NULL, permission_mode TEXT,
    timeout_ms INTEGER, max_runs INTEGER, PRIMARY KEY (machine_id, executor)
  )`,
  machine_login_refusal: `CREATE TABLE machine_login_refusal (
    machine_uid TEXT NOT NULL, executor TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY (machine_uid, executor)
  )`,
  machine: `CREATE TABLE machine (
    id TEXT PRIMARY KEY, uid TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    host TEXT NOT NULL, note TEXT, node_id TEXT NOT NULL, token_hash TEXT, platform TEXT,
    joined_at TEXT, last_seen_at TEXT, source TEXT, ephemeral INTEGER NOT NULL DEFAULT 0,
    invite_id TEXT, claim_hash TEXT, drain_at TEXT, evidence_at TEXT, left_at TEXT, left_reason TEXT,
    destroyed_at TEXT, destroyed_by TEXT, pool_id TEXT REFERENCES node_pool(id) ON DELETE SET NULL,
    labels_json TEXT, external_id TEXT,
    transport TEXT CHECK (transport IS NULL OR transport IN ('direct', 'ssh_bridge')),
    bridge_host TEXT, external_isolation_trust_json TEXT, last_remote_confirmed_at TEXT,
    last_remote_state TEXT CHECK (last_remote_state IS NULL OR last_remote_state IN ('active', 'parked', 'gone', 'unknown'))
  )`,
  machine_invite: `CREATE TABLE machine_invite (
    id TEXT PRIMARY KEY, created_at TEXT NOT NULL, project_id TEXT NOT NULL REFERENCES project(id),
    task_id TEXT NOT NULL REFERENCES task(id), executors_json TEXT, expires_at TEXT NOT NULL,
    max_machines INTEGER NOT NULL, revoked_at TEXT
  )`,
  machine_material: `CREATE TABLE machine_material (
    hash TEXT PRIMARY KEY, invite_id TEXT NOT NULL REFERENCES machine_invite(id),
    run_id TEXT NOT NULL, handed_at TEXT NOT NULL, expires_at TEXT NOT NULL, used_at TEXT
  )`,
  login_state: `CREATE TABLE login_state (
    id TEXT PRIMARY KEY, created_at TEXT NOT NULL, rest_seq INTEGER, rest_until TEXT,
    rest_streak INTEGER NOT NULL DEFAULT 0, rest_reason TEXT, usage_json TEXT NOT NULL DEFAULT '{}',
    credential_rejected_ref TEXT, models_json TEXT NOT NULL DEFAULT '[]', models_at TEXT,
    auth_failed_at TEXT, identity_json TEXT NOT NULL DEFAULT '{}'
  )`,
  usage: `CREATE TABLE usage (
    id TEXT PRIMARY KEY, at TEXT NOT NULL, run_id TEXT REFERENCES run(id),
    context_id TEXT REFERENCES router_context(id), login_id TEXT, model TEXT, model_basis TEXT,
    input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER,
    list_cost_usd REAL, duration_ms INTEGER, dropped_source TEXT, dropped_unit TEXT,
    CHECK ((run_id IS NOT NULL) + (context_id IS NOT NULL) + (login_id IS NOT NULL) <= 1),
    CHECK (dropped_source IS NULL OR (dropped_source IN ('run', 'router') AND dropped_unit IS NOT NULL AND run_id IS NULL AND context_id IS NULL))
  )`,
  work_cleanup: `CREATE TABLE work_cleanup (
    id TEXT PRIMARY KEY, created_at TEXT NOT NULL, project_id TEXT NOT NULL, project_name TEXT NOT NULL,
    run_id TEXT NOT NULL, task_id TEXT NOT NULL, machine_id TEXT, node_id TEXT, releases_json TEXT NOT NULL,
    releases_dropped_at TEXT, code_dropped_at TEXT, output_release_json TEXT
  )`,
  project_file: `CREATE TABLE project_file (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES project(id), name TEXT NOT NULL,
    mime TEXT NOT NULL, size INTEGER NOT NULL, sha256 TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('upload', 'artifact', 'doc')),
    origin TEXT NOT NULL CHECK (origin IN ('owner', 'router', 'worker')),
    summary TEXT, message_id TEXT REFERENCES message(id), created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    retention TEXT CHECK (retention IN ('temporary', 'project'))
  )`,
  project_file_cleanup: `CREATE TABLE project_file_cleanup (
    project_id TEXT NOT NULL, file_id TEXT NOT NULL, PRIMARY KEY (project_id, file_id)
  )`,
  project_files_cleanup: `CREATE TABLE project_files_cleanup (
    project_id TEXT PRIMARY KEY, created_at TEXT NOT NULL, project_name TEXT NOT NULL, dropped_at TEXT
  )`,
  im_group_binding: `CREATE TABLE im_group_binding (
    id TEXT PRIMARY KEY, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    channel TEXT NOT NULL CHECK (channel IN ('wecom', 'weixin')), chat_id TEXT NOT NULL,
    chat_name TEXT NOT NULL DEFAULT '', project_id TEXT NOT NULL REFERENCES project(id),
    enabled INTEGER NOT NULL DEFAULT 1,
    trigger_mode TEXT NOT NULL DEFAULT 'mention_only' CHECK (trigger_mode IN ('mention_only', 'mention_or_rules')),
    allow_all_senders INTEGER NOT NULL DEFAULT 0, allowed_senders_json TEXT NOT NULL DEFAULT '[]',
    rule_keywords_json TEXT NOT NULL DEFAULT '[]', cooldown_seconds INTEGER NOT NULL DEFAULT 60,
    inline_context_count INTEGER NOT NULL DEFAULT 6, accept_media INTEGER NOT NULL DEFAULT 1,
    notify_events INTEGER NOT NULL DEFAULT 1, last_triggered_at TEXT, UNIQUE(channel, chat_id)
  )`,
  im_group_context: `CREATE TABLE im_group_context (
    id TEXT PRIMARY KEY, created_at TEXT NOT NULL, channel TEXT NOT NULL, chat_id TEXT NOT NULL,
    external_id TEXT NOT NULL, actor TEXT NOT NULL, actor_name TEXT, text TEXT NOT NULL DEFAULT '',
    mentioned_bot INTEGER NOT NULL DEFAULT 0, reply_to_external_id TEXT, attachments_meta_json TEXT,
    message_id TEXT, project_id TEXT, UNIQUE(channel, chat_id, external_id)
  )`,
  wiki_vault: `CREATE TABLE wiki_vault (
    id TEXT PRIMARY KEY, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, name TEXT NOT NULL UNIQUE,
    description TEXT NOT NULL DEFAULT '', repo_path TEXT NOT NULL, branch TEXT NOT NULL DEFAULT 'main',
    published_commit TEXT, last_synced_at TEXT, sync_error TEXT, remote_url TEXT,
    last_pushed_commit TEXT, push_error TEXT, default_access TEXT NOT NULL DEFAULT 'granted_only',
    default_path_prefixes_json TEXT NOT NULL DEFAULT '[]', last_patrol_at TEXT,
    last_patrol_issues INTEGER NOT NULL DEFAULT 0, last_patrol_summary TEXT,
    is_default INTEGER NOT NULL DEFAULT 0 CHECK (is_default IN (0, 1))
  )`,
  wiki_grant: `CREATE TABLE wiki_grant (
    vault_id TEXT NOT NULL REFERENCES wiki_vault(id) ON DELETE CASCADE,
    project_id TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL, pinned_commit TEXT, granted_by TEXT NOT NULL,
    path_prefixes_json TEXT NOT NULL DEFAULT '[]', write_path_prefixes_json TEXT NOT NULL DEFAULT '[]',
    PRIMARY KEY (vault_id, project_id)
  )`,
  wiki_page: `CREATE TABLE wiki_page (
    vault_id TEXT NOT NULL REFERENCES wiki_vault(id) ON DELETE CASCADE,
    page_id TEXT NOT NULL, path TEXT NOT NULL, title TEXT NOT NULL, summary TEXT NOT NULL DEFAULT '',
    body TEXT NOT NULL, owner TEXT NOT NULL DEFAULT '', scope TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('draft', 'active', 'disputed', 'deprecated')),
    search_phrases_json TEXT NOT NULL DEFAULT '[]', sources_json TEXT NOT NULL DEFAULT '[]',
    links_json TEXT NOT NULL DEFAULT '[]', locked_sections_json TEXT NOT NULL DEFAULT '[]',
    content_sha256 TEXT NOT NULL, commit_sha TEXT NOT NULL, mutation_version INTEGER NOT NULL DEFAULT 1,
    dirty INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL, review_after TEXT, superseded_by TEXT,
    loading TEXT NOT NULL DEFAULT 'on_demand' CHECK (loading IN ('on_demand', 'resident')),
    projects_json TEXT, machines_json TEXT, PRIMARY KEY (vault_id, page_id)
  )`,
  wiki_commit: `CREATE TABLE wiki_commit (
    vault_id TEXT NOT NULL, commit_sha TEXT NOT NULL, parent_sha TEXT, at TEXT NOT NULL,
    actor_ref TEXT NOT NULL, origin TEXT NOT NULL, operation_key TEXT, reverts_sha TEXT,
    summary TEXT NOT NULL, paths_json TEXT NOT NULL DEFAULT '[]', PRIMARY KEY (vault_id, commit_sha)
  )`,
  skill_source: `CREATE TABLE skill_source (
    id TEXT PRIMARY KEY, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, name TEXT NOT NULL UNIQUE,
    remote_url TEXT NOT NULL, branch TEXT NOT NULL DEFAULT 'main', subpath TEXT NOT NULL DEFAULT 'skills',
    include_slugs_json TEXT NOT NULL DEFAULT '[]', auto_sync_interval_ms INTEGER NOT NULL DEFAULT 900000,
    enabled INTEGER NOT NULL DEFAULT 1, repo_path TEXT NOT NULL, published_commit TEXT,
    synced_slugs_json TEXT NOT NULL DEFAULT '[]', skipped_slugs_json TEXT NOT NULL DEFAULT '[]',
    last_checked_at TEXT, last_synced_at TEXT, sync_error TEXT
  )`,
  accepted_event: `CREATE TABLE accepted_event (
    id TEXT PRIMARY KEY, recipient_key TEXT NOT NULL, seq INTEGER NOT NULL, thread_key TEXT NOT NULL,
    kind TEXT NOT NULL, origin TEXT NOT NULL, root_id TEXT NOT NULL, cause_id TEXT,
    source_binding TEXT NOT NULL, external_id TEXT, dedup_key TEXT, payload_hash TEXT NOT NULL,
    pause_epoch INTEGER NOT NULL, constraints_json TEXT NOT NULL, message_id TEXT, created_at TEXT NOT NULL,
    UNIQUE (recipient_key, seq), UNIQUE (dedup_key)
  )`,
  breaker_scope: `CREATE TABLE breaker_scope (scope_key TEXT PRIMARY KEY, record_json TEXT NOT NULL)`,
  consolidation_cursor: `CREATE TABLE consolidation_cursor (
    agent_key TEXT NOT NULL, vault_id TEXT NOT NULL, cursor TEXT NOT NULL, PRIMARY KEY (agent_key, vault_id)
  )`,
  consolidation_attempt: `CREATE TABLE consolidation_attempt (
    vault_id TEXT NOT NULL, digest TEXT NOT NULL, target_path TEXT NOT NULL, kind TEXT NOT NULL,
    status TEXT NOT NULL, at TEXT NOT NULL, PRIMARY KEY (vault_id, digest)
  )`,
  notification_batch: `CREATE TABLE notification_batch (
    batch_key TEXT PRIMARY KEY, recipient_key TEXT NOT NULL, window_end_at TEXT NOT NULL,
    committed_at TEXT NOT NULL, status TEXT NOT NULL, item_ids_json TEXT NOT NULL
  )`,
  compute_instance: `CREATE TABLE compute_instance (
    resource_uid TEXT PRIMARY KEY, pool_id TEXT NOT NULL, machine_uid TEXT,
    state TEXT NOT NULL CHECK (state IN ('active', 'parked', 'destroyed', 'unknown')),
    revision INTEGER NOT NULL CHECK (revision >= 0), last_idle_at TEXT, observed_at TEXT NOT NULL,
    needs_verification INTEGER NOT NULL CHECK (needs_verification IN (0, 1)), verification_reason TEXT
  ) STRICT`,
  compute_operation: `CREATE TABLE compute_operation (
    id TEXT PRIMARY KEY, pool_id TEXT NOT NULL, resource_uid TEXT NOT NULL,
    expected_revision INTEGER NOT NULL CHECK (expected_revision >= 0),
    action TEXT NOT NULL CHECK (action IN ('wake', 'sleep', 'destroy')),
    state TEXT NOT NULL CHECK (state IN ('queued', 'pending', 'confirmed', 'refused', 'cancelled', 'unknown')),
    intent_hash TEXT NOT NULL, provider_op_ref TEXT, reason TEXT, next_at TEXT,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  ) STRICT`,
  config_proposal: `CREATE TABLE config_proposal (
    id TEXT PRIMARY KEY, created_at TEXT NOT NULL, action_id TEXT NOT NULL,
    domain TEXT NOT NULL CHECK (domain IN ('settings', 'dispatch', 'project', 'account', 'machine', 'pool', 'trigger', 'knowledge', 'integrations', 'appearance', 'security')),
    risk_level TEXT NOT NULL CHECK (risk_level IN ('L0', 'L1', 'L2')),
    delivery TEXT NOT NULL CHECK (delivery IN ('direct', 'approve_diff', 'action_card')),
    scope TEXT NOT NULL CHECK (scope IN ('project', 'global')),
    project_id TEXT, project_name TEXT, lead_id TEXT, segment_id TEXT, message_id TEXT, tool_call_id TEXT,
    proposer TEXT NOT NULL, origin TEXT NOT NULL CHECK (origin IN ('owner', 'internal')), reason TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('direct_applied', 'pending', 'applied', 'auto_applied', 'rejected', 'reverted', 'expired')),
    rollback_mode TEXT NOT NULL CHECK (rollback_mode IN ('snapshot', 'compensating', 'none')),
    input_json TEXT NOT NULL, before_json TEXT, diff_json TEXT NOT NULL DEFAULT '[]',
    config_version TEXT, applied_version TEXT, idempotency_key TEXT, summary TEXT NOT NULL,
    before_text TEXT NOT NULL DEFAULT '', after_text TEXT NOT NULL DEFAULT '',
    requires_restart INTEGER NOT NULL DEFAULT 0 CHECK (requires_restart IN (0, 1)),
    decided_at TEXT, decided_by TEXT, decision_note TEXT, reverted_at TEXT, reverted_by TEXT
  ) STRICT`,
  action_card: `CREATE TABLE action_card (
    id TEXT PRIMARY KEY, created_at TEXT NOT NULL, expires_at TEXT NOT NULL,
    card_kind TEXT NOT NULL CHECK (card_kind IN ('oauth_login_claude', 'oauth_login_codex', 'machine_executor_sign_in', 'account_create_api_key', 'account_credential_rotate', 'admit_device_or_machine', 'passphrase_manage', 'manage_console_sessions', 'pool_create_with_token', 'pool_token_manage', 'inbound_key_rotate', 'wecom_secret_set', 'weixin_auth', 'github_auth', 'machine_isolation_trust', 'security_setting_change', 'destructive_delete')),
    action_id TEXT, scope TEXT NOT NULL CHECK (scope IN ('project', 'global')),
    project_id TEXT, lead_id TEXT, segment_id TEXT, message_id TEXT, tool_call_id TEXT,
    origin TEXT NOT NULL CHECK (origin IN ('owner', 'internal')), title TEXT NOT NULL, reason TEXT NOT NULL,
    target_key TEXT NOT NULL DEFAULT '', params_json TEXT NOT NULL DEFAULT '{}',
    status TEXT NOT NULL CHECK (status IN ('open', 'in_progress', 'completed', 'cancelled', 'expired')),
    ticket_hash TEXT, ticket_expires_at TEXT, bound_session_id TEXT, flow_session_id TEXT,
    completed_at TEXT, completed_by TEXT, receipt_summary TEXT, receipt_message_id TEXT
  ) STRICT`,
  desktop_client: `CREATE TABLE desktop_client (
    install_id TEXT PRIMARY KEY NOT NULL, host_id TEXT NOT NULL, public_key TEXT NOT NULL,
    name TEXT NOT NULL, platform TEXT NOT NULL, created_at TEXT NOT NULL, last_seen_at TEXT,
    execution_opt_in INTEGER NOT NULL DEFAULT 0 CHECK(execution_opt_in IN (0,1)),
    machine_uid TEXT, node_id TEXT, revoked_at TEXT,
    CHECK ((machine_uid IS NULL) = (node_id IS NULL)),
    CHECK (machine_uid IS NULL OR execution_opt_in = 1),
    UNIQUE(host_id, public_key)
  )`,
  machine_replacement_plan: `CREATE TABLE machine_replacement_plan (
    plan_id TEXT PRIMARY KEY NOT NULL, actor_id TEXT NOT NULL, scope_hash TEXT NOT NULL,
    decision_json TEXT NOT NULL CHECK(json_valid(decision_json)), decision_hash TEXT NOT NULL,
    state_fingerprint TEXT NOT NULL, created_at TEXT NOT NULL, expires_at TEXT NOT NULL,
    idempotency_key TEXT UNIQUE, result_json TEXT CHECK(result_json IS NULL OR json_valid(result_json)),
    committed_at TEXT, CHECK ((idempotency_key IS NULL) = (committed_at IS NULL)),
    CHECK ((result_json IS NULL) = (committed_at IS NULL))
  )`,
  perf_task_state: `CREATE TABLE perf_task_state (
    event_seq INTEGER PRIMARY KEY, task_id TEXT NOT NULL REFERENCES task(id) ON DELETE CASCADE,
    at TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('draft', 'queued', 'running', 'stopping', 'ready', 'done', 'held', 'waiting_person', 'waiting_timer', 'needs_verification', 'abandoned')),
    revision INTEGER NOT NULL
  )`,
  perf_lead_poll: `CREATE TABLE perf_lead_poll (
    project_id TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
    minute_ms INTEGER NOT NULL CHECK (typeof(minute_ms) = 'integer' AND minute_ms % 60000 = 0),
    outcome TEXT NOT NULL CHECK (outcome IN ('running', 'completed', 'failed', 'interrupted', 'missing', 'timeout', 'away', 'refused', 'invalid_response', 'other', 'preflight_disconnected')),
    n INTEGER NOT NULL CHECK (typeof(n) = 'integer' AND n > 0),
    total_ms INTEGER NOT NULL CHECK (typeof(total_ms) = 'integer' AND total_ms >= 0),
    PRIMARY KEY(project_id, minute_ms, outcome)
  )`,
});

export const V73_TRIGGERS_DDL: readonly string[] = Object.freeze([
  `CREATE TRIGGER desktop_no_rebind BEFORE UPDATE ON desktop_client
WHEN OLD.revoked_at IS NOT NULL OR NEW.install_id != OLD.install_id
  OR NEW.public_key != OLD.public_key OR NEW.host_id != OLD.host_id
BEGIN SELECT RAISE(ABORT, 'DEVICE_REVOKED'); END`,
  `CREATE TRIGGER perf_task_state_insert AFTER INSERT ON task
BEGIN
  INSERT INTO perf_task_state (task_id, at, state, revision)
  VALUES (NEW.id, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), NEW.state, NEW.revision);
END`,
  `CREATE TRIGGER perf_task_state_update AFTER UPDATE OF state, revision ON task
WHEN NEW.state IS NOT OLD.state OR NEW.revision IS NOT OLD.revision
BEGIN
  INSERT INTO perf_task_state (task_id, at, state, revision)
  VALUES (NEW.id, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), NEW.state, NEW.revision);
END`,
]);

export const V73_TABLE_NAMES: readonly string[] = Object.freeze([
  ...Object.keys(V73_TABLE_DDL),
  'sqlite_sequence',
]);

// --- Public Spec Types ---

export interface V73ExecutionIdentity {
  identity: string;
  user: string;
  shell: 'sh' | 'powershell';
}

export interface V73MachineSpec {
  id: string;
  uid: string;
  host?: string;
  note?: string | null;
  nodeId?: string;
  platform?: string;
  ephemeral?: boolean;
  leftAt?: string | null;
  destroyedAt?: string | null;
  poolId?: string | null;
  transport?: 'direct' | 'ssh_bridge' | null;
  pairedUser?: V73ExecutionIdentity & { revision?: string };
}

export interface V73AgentIdentity {
  kind: 'icon' | 'emoji' | 'abbr';
  value: string;
  color: 'slate' | 'indigo' | 'sky' | 'teal' | 'emerald' | 'amber' | 'rose' | 'violet';
}

export interface V73ProjectNativeMachineMember extends V73ExecutionIdentity {
  machine_uid: string;
  node_id: string;
  shared?: boolean;
  revision: string;
}

export interface V73ProjectSpec {
  id: string;
  name: string;
  machines?: string[];
  logins?: string[];
  sources?: unknown[];
  grants?: string[];
  category?: string | null;
  pinned?: boolean;
  sortOrder?: number;
  pausedAt?: string | null;
  archivedAt?: string | null;
  routerAccount?: string | null;
  placementMode?: 'host' | 'machine';
  placementMachines?: string[];
  localAccess?: 'readonly' | 'controller';
  schedulerEnabled?: boolean;
  identity?: V73AgentIdentity;
  nativeMachines?: { version?: string; inherited?: boolean; machines?: V73ProjectNativeMachineMember[] };
}

export interface V73LeadSpec {
  id: string;
  projectId: string;
  name: string;
  charter?: string;
  state?: 'active' | 'dormant' | 'retired';
  pinned?: boolean;
  wikiPrefixes?: string[];
  defaultSourceId?: string | null;
  defaultMachineId?: string | null;
  routerAccount?: string | null;
  pausedAt?: string | null;
  sortOrder?: number;
  placementMode?: 'host' | 'machine';
  placementMachines?: string[];
  localAccess?: 'readonly' | 'controller';
}

export interface V73NativeNoteSpec {
  id?: string;
  machine: string;
  originUid: string;
  revision: string;
  at?: string;
  kind?: 'goal' | 'correction' | 'withdrawal' | 'progress' | 'handoff';
  summary: string;
  operations?: string[];
  topic?: string | null;
  accepted?: number;
}

export interface V73SegmentSpec {
  id: string;
  projectId: string;
  leadId?: string | null;
  seq: number;
  state?: string;
  closedAt?: string | null;
  modelSelectionVersion?: number;
  title?: string;
  workState?: { version?: string; holder?: Record<string, unknown> | null };
  workspace?: { uid: string; machine: string; nodeId: string; path: string; ticket?: string; source_id?: string; principal?: string };
  notes?: V73NativeNoteSpec[];
}

export interface V73ContextSpec {
  id?: string;
  segmentId: string;
  projectId: string;
  leadId?: string | null;
  sessionRef?: string | null;
  state?: 'open' | 'closed';
  hostMachineUid?: string | null;
  machineId?: string;
  executor?: string;
  cwd?: string;
  loginId?: string | null;
  loginName?: string | null;
  credentialRef?: string | null;
  trustedOwnerController?: boolean;
  launch?: Record<string, unknown>;
  material?: Record<string, unknown>;
  contextTokens?: number | null;
}

export interface V73MessageSpec {
  id: string;
  projectId?: string | null;
  leadId?: string | null;
  segmentId?: string | null;
  channel?: string;
  externalId?: string;
  thread?: string | null;
  direction: 'in' | 'out';
  actor?: string | null;
  text: string;
  state?: string | null;
  final?: boolean;
  at?: string;
  attachments?: unknown[];
  replyToExternalId?: string | null;
  origin?: Record<string, unknown> | null;
  routerModel?: Record<string, unknown> | null;
  attemptSeq?: number;
}

export interface V73FileSpec {
  id: string;
  projectId: string;
  name: string;
  content: string | Uint8Array;
  mime?: string;
  kind?: 'upload' | 'artifact' | 'doc';
  origin?: 'owner' | 'router' | 'worker';
  summary?: string | null;
  messageId?: string | null;
  retention?: 'temporary' | 'project' | null;
}

export interface V73WikiPageSpec {
  pageId?: string;
  path: string;
  title: string;
  summary?: string;
  body: string;
  owner?: string;
  scope?: string;
  status?: 'draft' | 'active' | 'disputed' | 'deprecated';
  loading?: 'on_demand' | 'resident';
  projects?: string[] | null;
  machines?: string[] | null;
  searchPhrases?: string[];
  links?: string[];
  lockedSections?: string[];
}

export interface V73WikiGrantSpec {
  projectId: string;
  pinnedCommit?: string | 'head' | null;
  grantedBy?: string;
  pathPrefixes?: string[];
  writePathPrefixes?: string[];
}

export interface V73WikiVaultSpec {
  /** Must be a 26-char Crockford Base32 ULID (`[0-9A-HJKMNP-TV-Z]{26}`) when provided. */
  id?: string;
  name: string;
  location?: 'default' | 'vault';
  description?: string;
  branch?: string;
  remoteUrl?: string | null;
  defaultAccess?: string;
  defaultPathPrefixes?: string[];
  isDefault?: boolean;
  pages: V73WikiPageSpec[];
  grants?: V73WikiGrantSpec[];
}

export interface V73TaskSpec {
  id: string;
  projectId?: string | null;
  leadId?: string | null;
  parentId?: string | null;
  title: string;
  goal: string;
  scope?: string | null;
  acceptance?: string | null;
  state: 'draft' | 'queued' | 'running' | 'stopping' | 'ready' | 'done' | 'held' | 'waiting_person' | 'waiting_timer' | 'needs_verification' | 'abandoned';
  createdBy?: string;
  closedAt?: string | null;
  machineId?: string | null;
  machineUid?: string | null;
  originMessageId?: string | null;
  tier?: 'light' | 'standard';
}

export interface V73RunSpec {
  id: string;
  taskId: string;
  taskRevision?: number;
  loginId?: string | null;
  loginName?: string | null;
  host?: string;
  sessionRef?: string | null;
  state?: string;
  executor?: string;
  tier?: string;
  exitCode?: number | null;
  exitKind?: string | null;
  machineId?: string | null;
  nodeId?: string | null;
  receipt?: Record<string, unknown> | null;
  artifacts?: unknown[] | null;
  snapshot?: Record<string, unknown>;
}

export interface V73InputSpec {
  id: string;
  taskId: string;
  text: string;
  actor?: string;
  messageId?: string | null;
  state?: string;
  runId?: string | null;
  kind?: string;
}

export interface V73ApprovalSpec {
  id: string;
  taskId?: string | null;
  projectId?: string | null;
  leadId?: string | null;
  runId?: string | null;
  title?: string | null;
  questions: unknown[];
  state: 'open' | 'answered' | 'closed' | 'expired';
  mode?: 'blocking' | 'default_timeout';
  answers?: Record<string, unknown> | null;
  answeredBy?: string | null;
  answeredVia?: string | null;
  decidedAt?: string | null;
  action?: Record<string, unknown> | null;
}

export interface V73TriggerRuleSpec {
  id: string;
  projectId: string;
  leadId?: string | null;
  name: string;
  enabled?: boolean;
  source?: string;
  params: Record<string, unknown>;
  instruction: string;
  missed?: 'skip' | 'once';
  expiresAt?: string | null;
  pushFinal?: boolean;
  createdBy?: string;
  broadcastGroups?: boolean;
  broadcastGroupIds?: string[];
}

export interface V73TriggerFireSpec {
  id: string;
  triggerId?: string | null;
  sourceId?: string | null;
  projectId: string;
  eventId: string;
  digest?: string;
  scheduledAt?: string | null;
  periodic?: boolean;
  data?: Record<string, unknown>;
  messageId?: string | null;
  outcome?: string;
  keepUntil?: string;
  delivery?: Record<string, unknown> | null;
}

export interface V73TriggerCursorSpec { triggerId: string; doneAt: string; }

export interface V73InboundSourceSpec {
  id: string;
  name: string;
  kind: 'tycho-v1' | 'standard-webhooks' | 'github';
  projects: string[];
  note?: string;
  pushFinal?: boolean;
  enabled?: boolean;
  createdBy?: string;
  resultReply?: boolean;
  leadRoutes?: Record<string, unknown> | null;
  handler?: Record<string, unknown> | null;
}

export interface V73InboundKeySpec { id: string; sourceId: string; createdBy?: string; retiresAt?: string | null; }
export interface V73InboundReceiptReplySpec { fireId: string; text: string | null; }

export interface V73ImGroupBindingSpec {
  id: string;
  channel: 'wecom' | 'weixin';
  chatId: string;
  chatName?: string;
  projectId: string;
  enabled?: boolean;
  triggerMode?: 'mention_only' | 'mention_or_rules';
  allowedSenders?: string[];
  ruleKeywords?: string[];
}

export interface V73ImGroupContextSpec {
  id: string;
  channel: 'wecom' | 'weixin';
  chatId: string;
  externalId: string;
  actor: string;
  actorName?: string | null;
  text: string;
  mentionedBot?: boolean;
  replyToExternalId?: string | null;
  messageId?: string | null;
  projectId?: string | null;
}

export interface V73FrontDeskSpec { id: string; bot: string; chat: string; sender: string; projectId: string | null; }
export interface V73PushSpec { id: string; key: string; level?: string; kind?: string; projectId?: string | null; payload: Record<string, unknown>; state?: string; eventType?: string | null; eventKey?: string | null; }
export interface V73OutboxSpec { id: string; channel: string; kind: string; payload: Record<string, unknown>; state: string; tries?: number; nextAt?: string; error?: string | null; }

export interface V73AccountSpec {
  id: string;
  name: string;
  executor: string;
  tiers?: Record<string, unknown>;
  permissionMode?: string | null;
  maxRuns?: number | null;
  credentialRef?: string | null;
  provider?: Record<string, unknown> | null;
  credentialAt?: string | null;
}

export interface V73MachineLoginSpec {
  id: string;
  machineUid: string;
  machineId: string;
  executor: string;
  tiers?: Record<string, unknown>;
  permissionMode?: string | null;
  maxRuns?: number | null;
}

export interface V73MachineLoginRefusalSpec { machineUid: string; executor: string; }
export interface V73LoginStateSpec { id: string; usage?: Record<string, unknown>; models?: unknown[]; identity?: Record<string, unknown>; }

export interface V73UsageSpec {
  id: string;
  at?: string;
  runId?: string | null;
  contextId?: string | null;
  loginId?: string | null;
  model?: string | null;
  modelBasis?: string | null;
  inputTokens?: number | null;
  outputTokens?: number | null;
  cacheReadTokens?: number | null;
  cacheWriteTokens?: number | null;
  listCostUsd?: number | null;
  durationMs?: number | null;
}

export interface V73SkillSourceSpec {
  id: string;
  name: string;
  remoteUrl: string;
  branch?: string;
  subpath?: string;
  includeSlugs?: string[];
  enabled?: boolean;
  repoPath?: string;
  publishedCommit?: string | null;
  syncedSlugs?: string[];
}

export interface V73DesktopClientSpec {
  installId: string;
  hostId: string;
  publicKey: string;
  name: string;
  platform: string;
  executionOptIn?: boolean;
  machineUid?: string | null;
  nodeId?: string | null;
  revokedAt?: string | null;
}

export interface V73ConfigProposalSpec {
  id: string;
  actionId: string;
  domain: 'settings' | 'dispatch' | 'project' | 'account' | 'machine' | 'pool' | 'trigger' | 'knowledge' | 'integrations' | 'appearance' | 'security';
  riskLevel: 'L0' | 'L1' | 'L2';
  delivery: 'direct' | 'approve_diff' | 'action_card';
  scope: 'project' | 'global';
  projectId?: string | null;
  projectName?: string | null;
  leadId?: string | null;
  segmentId?: string | null;
  proposer?: string;
  origin?: 'owner' | 'internal';
  reason: string;
  status: 'direct_applied' | 'pending' | 'applied' | 'auto_applied' | 'rejected' | 'reverted' | 'expired';
  rollbackMode?: 'snapshot' | 'compensating' | 'none';
  input: Record<string, unknown>;
  before?: Record<string, unknown> | null;
  diff?: unknown[];
  summary: string;
}

export interface V73ActionCardSpec {
  id: string;
  cardKind: 'oauth_login_claude' | 'oauth_login_codex' | 'machine_executor_sign_in' | 'account_create_api_key' | 'account_credential_rotate' | 'admit_device_or_machine' | 'passphrase_manage' | 'manage_console_sessions' | 'pool_create_with_token' | 'pool_token_manage' | 'inbound_key_rotate' | 'wecom_secret_set' | 'weixin_auth' | 'github_auth' | 'machine_isolation_trust' | 'security_setting_change' | 'destructive_delete';
  actionId?: string | null;
  scope: 'project' | 'global';
  projectId?: string | null;
  leadId?: string | null;
  origin?: 'owner' | 'internal';
  title: string;
  reason: string;
  targetKey?: string;
  params?: Record<string, unknown>;
  status: 'open' | 'in_progress' | 'completed' | 'cancelled' | 'expired';
  expiresAt?: string;
}

export interface V73FixtureSpec {
  baseTime?: string;
  machines?: V73MachineSpec[];
  projects?: V73ProjectSpec[];
  leads?: V73LeadSpec[];
  segments?: V73SegmentSpec[];
  contexts?: V73ContextSpec[];
  messages?: V73MessageSpec[];
  files?: V73FileSpec[];
  wikis?: V73WikiVaultSpec[];
  tasks?: V73TaskSpec[];
  runs?: V73RunSpec[];
  inputs?: V73InputSpec[];
  approvals?: V73ApprovalSpec[];
  triggerRules?: V73TriggerRuleSpec[];
  triggerFires?: V73TriggerFireSpec[];
  triggerCursors?: V73TriggerCursorSpec[];
  inboundSources?: V73InboundSourceSpec[];
  inboundKeys?: V73InboundKeySpec[];
  inboundReceiptReplies?: V73InboundReceiptReplySpec[];
  imGroupBindings?: V73ImGroupBindingSpec[];
  imGroupContexts?: V73ImGroupContextSpec[];
  frontDesks?: V73FrontDeskSpec[];
  pushes?: V73PushSpec[];
  outboxes?: V73OutboxSpec[];
  accounts?: V73AccountSpec[];
  machineLogins?: V73MachineLoginSpec[];
  machineLoginRefusals?: V73MachineLoginRefusalSpec[];
  loginStates?: V73LoginStateSpec[];
  usages?: V73UsageSpec[];
  skillSources?: V73SkillSourceSpec[];
  desktopClients?: V73DesktopClientSpec[];
  configProposals?: V73ConfigProposalSpec[];
  actionCards?: V73ActionCardSpec[];
  sidebarGroups?: { order: string[]; collapsed: string[] };
  settings?: Record<string, unknown>;
}

export interface V73WikiBundleRecord {
  id: string;
  location: 'default' | 'vault';
  head: string;
  branch: string | null;
  bundlePath: string;
}

export interface V73FileResult {
  id: string;
  projectId: string;
  name: string;
  path: string;
  sha256: string;
  size: number;
}

export interface V73FixtureResult {
  dir: string;
  dbPath: string;
  backupManifestPath: string;
  filesDir: string;
  wikisDir: string;
  wikiBundles: V73WikiBundleRecord[];
  files: Record<string, V73FileResult>;
  tableCounts: Record<string, number>;
}

// --- Internal Helpers ---

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

function makeUlid(seed: string): string {
  const digest = createHash('sha256').update(seed).digest();
  let out = '01';
  for (let i = 0; i < 24; i += 1) {
    out += CROCKFORD[digest[i % digest.length]! % 32]!;
  }
  return out;
}

function sha256Hex(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

function insertRow(db: DatabaseSync, table: string, row: Record<string, SQLInputValue | undefined>): void {
  const entries = Object.entries(row).filter(([, v]) => v !== undefined);
  const cols = entries.map(([k]) => `"${k}"`).join(', ');
  const placeholders = entries.map(() => '?').join(', ');
  const values = entries.map(([, v]) => v as SQLInputValue);
  db.prepare(`INSERT INTO "${table}" (${cols}) VALUES (${placeholders})`).run(...values);
}

function runGit(cwd: string, args: string[]): string {
  return execFileSync(
    'git',
    [
      '-C', cwd,
      '-c', 'user.name=Tycho Fixture',
      '-c', 'user.email=fixture@tycho.local',
      '-c', 'core.autocrlf=false',
      '-c', 'core.hooksPath=/dev/null',
      '-c', 'commit.gpgsign=false',
      ...args,
    ],
    {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' },
    },
  ).trim();
}

function renderWikiMarkdown(page: V73WikiPageSpec): string {
  const lines = [
    '---',
    `title: ${JSON.stringify(page.title)}`,
    `status: ${page.status ?? 'active'}`,
    `loading: ${page.loading ?? 'on_demand'}`,
  ];
  if (page.summary) lines.push(`summary: ${JSON.stringify(page.summary)}`);
  if (page.owner) lines.push(`owner: ${JSON.stringify(page.owner)}`);
  if (page.scope) lines.push(`scope: ${JSON.stringify(page.scope)}`);
  if (page.projects !== undefined && page.projects !== null) lines.push(`projects: ${JSON.stringify(page.projects)}`);
  if (page.machines !== undefined && page.machines !== null) lines.push(`machines: ${JSON.stringify(page.machines)}`);
  lines.push('---', '', page.body);
  return `${lines.join('\n')}\n`;
}

function buildWikiBundle(
  targetDir: string,
  vaultId: string,
  vault: V73WikiVaultSpec,
): { head: string; branch: string; bundlePath: string; pageHashes: Map<string, string> } {
  const branch = vault.branch ?? 'main';
  const stageRepo = mkdtempSync(join(tmpdir(), 'tycho-v73-wiki-'));
  const pageHashes = new Map<string, string>();
  try {
    runGit(stageRepo, ['init', '--quiet', '-b', branch]);
    for (const page of vault.pages) {
      const rendered = renderWikiMarkdown(page);
      const filePath = join(stageRepo, page.path);
      mkdirSync(dirname(filePath), { recursive: true });
      writeFileSync(filePath, rendered, 'utf8');
      pageHashes.set(page.path, sha256Hex(rendered));
    }
    runGit(stageRepo, ['add', '-A']);
    runGit(stageRepo, ['commit', '--quiet', '-m', `seed ${vault.name}`]);
    const head = runGit(stageRepo, ['rev-parse', 'HEAD']);
    const wikisDir = join(targetDir, 'wikis');
    mkdirSync(wikisDir, { recursive: true });
    const bundlePath = join(wikisDir, `${vaultId}.bundle`);
    runGit(stageRepo, ['bundle', 'create', bundlePath, '--all']);
    runGit(stageRepo, ['bundle', 'verify', bundlePath]);
    return { head, branch, bundlePath, pageHashes };
  } finally {
    rmSync(stageRepo, { recursive: true, force: true, maxRetries: 4 });
  }
}

// --- Core Generator ---

export function createV73Fixture(dir: string, spec: V73FixtureSpec = {}): V73FixtureResult {
  const root = resolve(dir);
  mkdirSync(root, { recursive: true });
  const dbPath = join(root, 'ledger.db');
  const backupManifestPath = join(root, 'backup.json');
  const filesDir = join(root, 'projects');
  const wikisDir = join(root, 'wikis');
  const baseAt = spec.baseTime ?? '2026-12-25T08:00:00.000Z';
  const baseMs = Date.parse(baseAt);
  let tick = 0;
  const nextIso = (): string => new Date(baseMs + (tick += 1000)).toISOString();
  let settingSeq = 0;

  const db = new DatabaseSync(dbPath);
  const wikiBundles: V73WikiBundleRecord[] = [];
  const files: Record<string, V73FileResult> = {};

  try {
    db.exec('PRAGMA foreign_keys = OFF;');
    for (const ddl of Object.values(V73_TABLE_DDL)) db.exec(ddl);
    for (const trigger of V73_TRIGGERS_DDL) db.exec(trigger);
    db.exec('PRAGMA foreign_keys = ON;');

    const putSetting = (key: string, value: unknown): void => {
      db.prepare(
        `INSERT INTO setting (id, created_at, key, value_json) VALUES (?, ?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json`,
      ).run(makeUlid(`setting:${key}:${++settingSeq}`), nextIso(), key, JSON.stringify(value));
    };

    db.exec('BEGIN IMMEDIATE');
    try {
      putSetting('schema_version', V73_SCHEMA_VERSION);

      for (const m of spec.machines ?? []) {
        const at = nextIso();
        const nodeId = m.nodeId ?? `node-${m.id}`;
        insertRow(db, 'machine', {
          id: m.id, uid: m.uid, created_at: at, updated_at: at, host: m.host ?? m.id, note: m.note ?? null,
          node_id: nodeId, platform: m.platform ?? process.platform, joined_at: at, last_seen_at: at,
          ephemeral: m.ephemeral ? 1 : 0, left_at: m.leftAt ?? null, destroyed_at: m.destroyedAt ?? null,
          pool_id: m.poolId ?? null, transport: m.transport ?? 'direct',
        });
        if (m.pairedUser) {
          putSetting(`paired_node_user.${m.uid}`, {
            uid: m.uid, node_id: nodeId, user: m.pairedUser.user, identity: m.pairedUser.identity,
            shell: m.pairedUser.shell, revision: m.pairedUser.revision ?? makeUlid(`pair:${m.uid}`), at,
          });
        }
      }

      const identities: Record<string, V73AgentIdentity> = {};
      for (const p of spec.projects ?? []) {
        insertRow(db, 'project', {
          id: p.id, created_at: nextIso(), name: p.name, logins_json: JSON.stringify(p.logins ?? []),
          machines_json: JSON.stringify(p.machines ?? []), paused_at: p.pausedAt ?? null,
          grants_json: JSON.stringify(p.grants ?? ['accept']), archived_at: p.archivedAt ?? null,
          sources_json: JSON.stringify(p.sources ?? []), router_account: p.routerAccount ?? null,
          category: p.category ?? null, pinned: p.pinned ? 1 : 0, sort_order: p.sortOrder ?? 0,
          placement_mode: p.placementMode ?? 'host', placement_machines_json: JSON.stringify(p.placementMachines ?? []),
          local_access: p.localAccess ?? 'readonly',
        });
        if (p.identity) identities[p.id] = p.identity;
        if (p.schedulerEnabled !== undefined) putSetting(`project_scheduler.${p.id}`, p.schedulerEnabled);
        if (p.nativeMachines) {
          putSetting(`project_native_machines.${p.id}`, {
            version: p.nativeMachines.version ?? makeUlid(`pnm:${p.id}`),
            ...(p.nativeMachines.inherited ? { inherited: true } : {}),
            machines: p.nativeMachines.machines ?? [],
          });
        }
      }
      if (Object.keys(identities).length > 0) putSetting('project_identities_v1', identities);
      if (spec.sidebarGroups) putSetting('project_sidebar_groups_v1', spec.sidebarGroups);

      for (const lead of spec.leads ?? []) {
        const at = nextIso();
        insertRow(db, 'project_lead', {
          id: lead.id, created_at: at, updated_at: at, project_id: lead.projectId, name: lead.name,
          charter: lead.charter ?? '', state: lead.state ?? 'active', pinned: lead.pinned ? 1 : 0,
          placement_mode: lead.placementMode ?? 'host', placement_machines_json: JSON.stringify(lead.placementMachines ?? []),
          local_access: lead.localAccess ?? 'readonly', default_source_id: lead.defaultSourceId ?? null,
          default_machine_id: lead.defaultMachineId ?? null, router_account: lead.routerAccount ?? null,
          wiki_prefixes_json: JSON.stringify(lead.wikiPrefixes ?? []), sort_order: lead.sortOrder ?? 0,
          last_active_at: at, paused_at: lead.pausedAt ?? null,
        });
      }

      for (const seg of spec.segments ?? []) {
        insertRow(db, 'router_segment', {
          id: seg.id, created_at: nextIso(), project_id: seg.projectId, seq: seg.seq, state: seg.state ?? 'open',
          closed_at: seg.closedAt ?? null, lead_id: seg.leadId ?? null, model_selection_version: seg.modelSelectionVersion ?? 0,
        });
        if (seg.title) putSetting(`work_title.${seg.id}`, seg.title);
        if (seg.workState) {
          putSetting(`native_work.${seg.id}`, {
            version: seg.workState.version ?? makeUlid(`nw:${seg.id}`),
            holder: seg.workState.holder ?? null,
            links: [],
          });
        }
        if (seg.workspace) {
          putSetting(`native_workspace.${seg.id}`, JSON.stringify({
            uid: seg.workspace.uid, machine: seg.workspace.machine, nodeId: seg.workspace.nodeId,
            path: seg.workspace.path, ticket: seg.workspace.ticket ?? makeUlid(`ws:${seg.id}`),
            ...(seg.workspace.source_id ? { source_id: seg.workspace.source_id } : {}),
            ...(seg.workspace.principal ? { principal: seg.workspace.principal } : {}),
          }));
        }
        if (seg.notes?.length) {
          const scopeKey = seg.leadId ? `${seg.projectId}::${seg.leadId}` : seg.projectId;
          const attachedIds: string[] = [];
          seg.notes.forEach((note, index) => {
            const noteId = note.id ?? sha256Hex(`${scopeKey}:${seg.id}:${index}:${note.summary}`);
            const topic = note.topic === undefined ? seg.id : note.topic;
            putSetting(`native_notes.${scopeKey}.${noteId}`, {
              id: noteId, machine: note.machine, origin_uid: note.originUid, revision: note.revision,
              at: note.at ?? nextIso(), topic, kind: note.kind ?? 'handoff', summary: note.summary,
              operations: note.operations ?? [],
              fingerprint: sha256Hex(JSON.stringify([note.summary, note.operations ?? []])),
              ...(topic !== null ? { accepted: note.accepted ?? index + 1 } : {}),
            });
            if (topic === seg.id) attachedIds.push(noteId);
          });
          if (attachedIds.length > 0) putSetting(`native_attached.${seg.id}`, attachedIds.slice(-6));
        }
      }

      for (const [idx, ctx] of (spec.contexts ?? []).entries()) {
        const id = ctx.id ?? makeUlid(`ctx:${ctx.segmentId}:${idx}`);
        const trusted = ctx.trustedOwnerController ?? (
          Boolean(ctx.sessionRef && ctx.cwd && ctx.hostMachineUid && ctx.machineId && ctx.executor) && !ctx.credentialRef
        );
        const launchObj: Record<string, unknown> = {
          ...(ctx.executor ? { executor: ctx.executor } : {}),
          ...(ctx.machineId ? { machine_id: ctx.machineId } : {}),
          ...(ctx.hostMachineUid ? { native_machine_uid: ctx.hostMachineUid } : {}),
          ...(ctx.cwd ? { router_cwd: { path: ctx.cwd }, code_dir: ctx.cwd, cwd: ctx.cwd } : {}),
          ...(trusted ? {
            placement_mode: 'machine', execution_decision: 'standard_trusted', privilege_domain: 'trusted',
            execution_origin: 'owner', local_access: 'controller', native_profile: true, native_direct: true,
          } : {}),
          ...(ctx.launch ?? {}),
        };
        insertRow(db, 'router_context', {
          id, created_at: nextIso(), segment_id: ctx.segmentId, project_id: ctx.projectId,
          session_ref: ctx.sessionRef ?? null, marker: `marker-${id}`, state: ctx.state ?? 'open',
          login_id: ctx.loginId ?? null, credential_ref: ctx.credentialRef ?? null,
          launch_json: JSON.stringify(launchObj), material_json: ctx.material ? JSON.stringify(ctx.material) : null,
          login_name: ctx.loginName ?? null, context_tokens: ctx.contextTokens ?? null,
          lead_id: ctx.leadId ?? null, host_machine_uid: ctx.hostMachineUid ?? null,
        });
      }

      for (const t of spec.tasks ?? []) {
        insertRow(db, 'task', {
          id: t.id, created_at: nextIso(), project_id: t.projectId ?? null, parent_id: t.parentId ?? null,
          title: t.title, goal: t.goal, scope: t.scope ?? null, acceptance: t.acceptance ?? null,
          state: t.state, created_by: t.createdBy ?? 'owner', closed_at: t.closedAt ?? null,
          machine_id: t.machineId ?? null, lead_id: t.leadId ?? null, tier: t.tier ?? 'standard',
          machine_uid: t.machineUid ?? null, origin_message_id: t.originMessageId ?? null,
        });
      }

      for (const r of spec.runs ?? []) {
        const at = nextIso();
        insertRow(db, 'run', {
          id: r.id, created_at: at, task_id: r.taskId, task_revision: r.taskRevision ?? 1,
          login_id: r.loginId ?? null, login_name: r.loginName ?? null, host: r.host ?? 'local',
          session_ref: r.sessionRef ?? null, state: r.state ?? 'ended', marker: `run-marker-${r.id}`,
          tier: r.tier ?? 'standard', executor: r.executor ?? 'codex', exit_code: r.exitCode ?? 0,
          exit_kind: r.exitKind ?? 'ok', started_at: at, ended_at: at, machine_id: r.machineId ?? null,
          node_id: r.nodeId ?? null, receipt_json: r.receipt ? JSON.stringify(r.receipt) : null,
          artifacts_json: r.artifacts ? JSON.stringify(r.artifacts) : null,
          snapshot_json: JSON.stringify(r.snapshot ?? { task_id: r.taskId, project_files: [] }),
        });
      }

      for (const msg of spec.messages ?? []) {
        const at = msg.at ?? nextIso();
        insertRow(db, 'message', {
          id: msg.id, created_at: at, channel: msg.channel ?? 'console', external_id: msg.externalId ?? msg.id,
          thread: msg.thread ?? null, direction: msg.direction, actor: msg.actor ?? (msg.direction === 'in' ? 'owner' : 'assistant'),
          text: msg.text, state: msg.state ?? (msg.direction === 'out' ? 'sent' : 'processed'),
          final: msg.final ? 1 : 0, at, project_id: msg.projectId ?? null, segment_id: msg.segmentId ?? null,
          attachments_json: msg.attachments ? JSON.stringify(msg.attachments) : null,
          reply_to_external_id: msg.replyToExternalId ?? null, lead_id: msg.leadId ?? null,
          origin_json: msg.origin ? JSON.stringify(msg.origin) : null,
          router_model_json: msg.routerModel ? JSON.stringify(msg.routerModel) : null,
          attempt_seq: msg.attemptSeq ?? 0,
        });
      }

      for (const inp of spec.inputs ?? []) {
        insertRow(db, 'input', {
          id: inp.id, created_at: nextIso(), task_id: inp.taskId, text: inp.text, actor: inp.actor ?? 'owner',
          message_id: inp.messageId ?? null, state: inp.state ?? 'consumed', run_id: inp.runId ?? null,
          kind: inp.kind ?? 'followup',
        });
      }

      for (const f of spec.files ?? []) {
        const at = nextIso();
        const bytes = typeof f.content === 'string' ? Buffer.from(f.content, 'utf8') : Buffer.from(f.content);
        const digest = sha256Hex(bytes);
        const diskPath = join(filesDir, f.projectId, 'files', f.id);
        mkdirSync(dirname(diskPath), { recursive: true });
        writeFileSync(diskPath, bytes);
        insertRow(db, 'project_file', {
          id: f.id, project_id: f.projectId, name: f.name, mime: f.mime ?? 'text/plain', size: bytes.length,
          sha256: digest, kind: f.kind ?? 'upload', origin: f.origin ?? 'owner', summary: f.summary ?? null,
          message_id: f.messageId ?? null, created_at: at, updated_at: at, retention: f.retention ?? 'project',
        });
        files[f.id] = { id: f.id, projectId: f.projectId, name: f.name, path: diskPath, sha256: digest, size: bytes.length };
      }

      for (const a of spec.approvals ?? []) {
        insertRow(db, 'approval', {
          id: a.id, created_at: nextIso(), task_id: a.taskId ?? null, project_id: a.projectId ?? null,
          title: a.title ?? null, run_id: a.runId ?? null, questions_json: JSON.stringify(a.questions),
          state: a.state, mode: a.mode ?? 'blocking', answers_json: a.answers ? JSON.stringify(a.answers) : null,
          answered_by: a.answeredBy ?? null, answered_via: a.answeredVia ?? null, decided_at: a.decidedAt ?? null,
          lead_id: a.leadId ?? null, action_json: a.action ? JSON.stringify(a.action) : null,
        });
      }

      for (const r of spec.triggerRules ?? []) {
        const at = nextIso();
        insertRow(db, 'trigger_rule', {
          id: r.id, created_at: at, updated_at: at, project_id: r.projectId, name: r.name,
          enabled: r.enabled === false ? 0 : 1, source: r.source ?? 'schedule', params_json: JSON.stringify(r.params),
          instruction: r.instruction, missed: r.missed ?? 'skip', expires_at: r.expiresAt ?? null,
          push_final: r.pushFinal ? 1 : 0, revision: 1, created_by: r.createdBy ?? 'owner',
          broadcast_groups: r.broadcastGroups ? 1 : 0,
          broadcast_group_ids_json: JSON.stringify(r.broadcastGroupIds ?? []), lead_id: r.leadId ?? null,
        });
      }

      for (const src of spec.inboundSources ?? []) {
        const at = nextIso();
        insertRow(db, 'inbound_source', {
          id: src.id, created_at: at, updated_at: at, name: src.name, kind: src.kind,
          projects_json: JSON.stringify(src.projects), note: src.note ?? '', push_final: src.pushFinal ? 1 : 0,
          enabled: src.enabled === false ? 0 : 1, created_by: src.createdBy ?? 'owner',
          result_reply: src.resultReply ? 1 : 0,
          lead_routes_json: src.leadRoutes ? JSON.stringify(src.leadRoutes) : null,
          handler_json: src.handler ? JSON.stringify(src.handler) : null,
        });
      }

      for (const k of spec.inboundKeys ?? []) {
        insertRow(db, 'inbound_key', {
          id: k.id, source_id: k.sourceId, created_at: nextIso(), created_by: k.createdBy ?? 'owner',
          retires_at: k.retiresAt ?? null,
        });
      }

      for (const f of spec.triggerFires ?? []) {
        const at = nextIso();
        insertRow(db, 'trigger_fire', {
          id: f.id, created_at: at, trigger_id: f.triggerId ?? null, source_id: f.sourceId ?? null,
          project_id: f.projectId, event_id: f.eventId, digest: f.digest ?? sha256Hex(JSON.stringify(f.data ?? {})),
          scheduled_at: f.scheduledAt ?? null, periodic: f.periodic ? 1 : 0, data_json: JSON.stringify(f.data ?? {}),
          message_id: f.messageId ?? null, outcome: f.outcome ?? 'accepted', merged_count: 0, push_final: 0,
          keep_until: f.keepUntil ?? new Date(Date.parse(at) + 7 * 86400_000).toISOString(),
          delivery_json: f.delivery ? JSON.stringify(f.delivery) : null,
        });
      }

      for (const cur of spec.triggerCursors ?? []) {
        insertRow(db, 'trigger_cursor', { trigger_id: cur.triggerId, done_at: cur.doneAt });
      }
      for (const rep of spec.inboundReceiptReplies ?? []) {
        insertRow(db, 'inbound_receipt_reply', { fire_id: rep.fireId, text: rep.text });
      }

      for (const g of spec.imGroupBindings ?? []) {
        const at = nextIso();
        insertRow(db, 'im_group_binding', {
          id: g.id, created_at: at, updated_at: at, channel: g.channel, chat_id: g.chatId,
          chat_name: g.chatName ?? '', project_id: g.projectId, enabled: g.enabled === false ? 0 : 1,
          trigger_mode: g.triggerMode ?? 'mention_only', allowed_senders_json: JSON.stringify(g.allowedSenders ?? []),
          rule_keywords_json: JSON.stringify(g.ruleKeywords ?? []),
        });
      }

      for (const gc of spec.imGroupContexts ?? []) {
        insertRow(db, 'im_group_context', {
          id: gc.id, created_at: nextIso(), channel: gc.channel, chat_id: gc.chatId, external_id: gc.externalId,
          actor: gc.actor, actor_name: gc.actorName ?? null, text: gc.text, mentioned_bot: gc.mentionedBot ? 1 : 0,
          reply_to_external_id: gc.replyToExternalId ?? null, message_id: gc.messageId ?? null,
          project_id: gc.projectId ?? null,
        });
      }

      for (const fd of spec.frontDesks ?? []) {
        const at = nextIso();
        insertRow(db, 'front_desk', {
          id: fd.id, created_at: at, updated_at: at, bot: fd.bot, chat: fd.chat, sender: fd.sender,
          project_id: fd.projectId,
        });
      }

      for (const pu of spec.pushes ?? []) {
        insertRow(db, 'push', {
          id: pu.id, created_at: nextIso(), key: pu.key, level: pu.level ?? 'info', kind: pu.kind ?? 'alarm',
          project_id: pu.projectId ?? null, payload_json: JSON.stringify(pu.payload), state: pu.state ?? 'sent',
          event_type: pu.eventType ?? null, event_key: pu.eventKey ?? null,
        });
      }

      for (const ob of spec.outboxes ?? []) {
        const at = nextIso();
        insertRow(db, 'outbox', {
          id: ob.id, created_at: at, channel: ob.channel, kind: ob.kind, payload_json: JSON.stringify(ob.payload),
          state: ob.state, tries: ob.tries ?? 0, next_at: ob.nextAt ?? at, error: ob.error ?? null,
        });
      }

      for (const acc of spec.accounts ?? []) {
        const at = nextIso();
        insertRow(db, 'account', {
          id: acc.id, name: acc.name, created_at: at, updated_at: at, executor: acc.executor,
          tiers_json: JSON.stringify(acc.tiers ?? {}), permission_mode: acc.permissionMode ?? null,
          max_runs: acc.maxRuns ?? null, credential_ref: acc.credentialRef ?? null,
          provider_json: acc.provider ? JSON.stringify(acc.provider) : null, credential_at: acc.credentialAt ?? null,
        });
      }

      for (const ml of spec.machineLogins ?? []) {
        const at = nextIso();
        insertRow(db, 'machine_login', {
          id: ml.id, machine_uid: ml.machineUid, machine_id: ml.machineId, executor: ml.executor,
          created_at: at, updated_at: at, tiers_json: JSON.stringify(ml.tiers ?? {}),
          permission_mode: ml.permissionMode ?? null, max_runs: ml.maxRuns ?? null,
        });
      }

      for (const ref of spec.machineLoginRefusals ?? []) {
        insertRow(db, 'machine_login_refusal', { machine_uid: ref.machineUid, executor: ref.executor, created_at: nextIso() });
      }

      for (const ls of spec.loginStates ?? []) {
        insertRow(db, 'login_state', {
          id: ls.id, created_at: nextIso(), usage_json: JSON.stringify(ls.usage ?? {}),
          models_json: JSON.stringify(ls.models ?? []), identity_json: JSON.stringify(ls.identity ?? {}),
        });
      }

      for (const u of spec.usages ?? []) {
        insertRow(db, 'usage', {
          id: u.id, at: u.at ?? nextIso(), run_id: u.runId ?? null, context_id: u.contextId ?? null,
          login_id: u.loginId ?? null, model: u.model ?? null, model_basis: u.modelBasis ?? 'reported',
          input_tokens: u.inputTokens ?? null, output_tokens: u.outputTokens ?? null,
          cache_read_tokens: u.cacheReadTokens ?? null, cache_write_tokens: u.cacheWriteTokens ?? null,
          list_cost_usd: u.listCostUsd ?? null, duration_ms: u.durationMs ?? null,
        });
      }

      for (const [idx, v] of (spec.wikis ?? []).entries()) {
        const at = nextIso();
        const vaultId = v.id ?? makeUlid(`wiki-vault:${v.name}:${idx}`);
        if (!/^[0-9A-HJKMNP-TV-Z]{26}$/.test(vaultId)) throw new Error(`Invalid v73 wiki vault ULID: ${vaultId}`);
        const location = v.location ?? (v.isDefault ? 'default' : 'vault');
        const repoPath = location === 'default' ? join(root, 'wiki') : join(root, 'wikis', vaultId);
        const built = buildWikiBundle(root, vaultId, v);
        wikiBundles.push({ id: vaultId, location, head: built.head, branch: built.branch, bundlePath: built.bundlePath });
        insertRow(db, 'wiki_vault', {
          id: vaultId, created_at: at, updated_at: at, name: v.name, description: v.description ?? '',
          repo_path: repoPath, branch: built.branch, published_commit: built.head, last_synced_at: at,
          remote_url: v.remoteUrl ?? null, default_access: v.defaultAccess ?? 'granted_only',
          default_path_prefixes_json: JSON.stringify(v.defaultPathPrefixes ?? []), is_default: v.isDefault ? 1 : 0,
        });
        for (const grant of v.grants ?? []) {
          insertRow(db, 'wiki_grant', {
            vault_id: vaultId, project_id: grant.projectId, created_at: at,
            pinned_commit: grant.pinnedCommit === 'head' ? built.head : (grant.pinnedCommit ?? null),
            granted_by: grant.grantedBy ?? 'owner', path_prefixes_json: JSON.stringify(grant.pathPrefixes ?? []),
            write_path_prefixes_json: JSON.stringify(grant.writePathPrefixes ?? []),
          });
        }
        for (const [pIdx, page] of v.pages.entries()) {
          insertRow(db, 'wiki_page', {
            vault_id: vaultId, page_id: page.pageId ?? makeUlid(`wiki-page:${vaultId}:${pIdx}:${page.path}`),
            path: page.path, title: page.title, summary: page.summary ?? '', body: page.body,
            owner: page.owner ?? '', scope: page.scope ?? '', status: page.status ?? 'active',
            search_phrases_json: JSON.stringify(page.searchPhrases ?? []), links_json: JSON.stringify(page.links ?? []),
            locked_sections_json: JSON.stringify(page.lockedSections ?? []),
            content_sha256: built.pageHashes.get(page.path)!, commit_sha: built.head, updated_at: at,
            loading: page.loading ?? 'on_demand',
            projects_json: page.projects != null ? JSON.stringify(page.projects) : null,
            machines_json: page.machines != null ? JSON.stringify(page.machines) : null,
          });
        }
        insertRow(db, 'wiki_commit', {
          vault_id: vaultId, commit_sha: built.head, parent_sha: null, at, actor_ref: 'owner',
          origin: 'fixture', summary: `seed ${v.name}`, paths_json: JSON.stringify(v.pages.map((p) => p.path)),
        });
      }

      for (const s of spec.skillSources ?? []) {
        const at = nextIso();
        insertRow(db, 'skill_source', {
          id: s.id, created_at: at, updated_at: at, name: s.name, remote_url: s.remoteUrl,
          branch: s.branch ?? 'main', subpath: s.subpath ?? 'skills',
          include_slugs_json: JSON.stringify(s.includeSlugs ?? []), enabled: s.enabled === false ? 0 : 1,
          repo_path: s.repoPath ?? join(root, 'skills', s.id), published_commit: s.publishedCommit ?? null,
          synced_slugs_json: JSON.stringify(s.syncedSlugs ?? []), last_synced_at: at,
        });
      }

      for (const dc of spec.desktopClients ?? []) {
        const at = nextIso();
        insertRow(db, 'desktop_client', {
          install_id: dc.installId, host_id: dc.hostId, public_key: dc.publicKey, name: dc.name,
          platform: dc.platform, created_at: at, last_seen_at: at, execution_opt_in: dc.executionOptIn ? 1 : 0,
          machine_uid: dc.machineUid ?? null, node_id: dc.nodeId ?? null, revoked_at: dc.revokedAt ?? null,
        });
      }

      for (const cp of spec.configProposals ?? []) {
        insertRow(db, 'config_proposal', {
          id: cp.id, created_at: nextIso(), action_id: cp.actionId, domain: cp.domain, risk_level: cp.riskLevel,
          delivery: cp.delivery, scope: cp.scope, project_id: cp.projectId ?? null, project_name: cp.projectName ?? null,
          lead_id: cp.leadId ?? null, segment_id: cp.segmentId ?? null, proposer: cp.proposer ?? 'native-mcp',
          origin: cp.origin ?? 'owner', reason: cp.reason, status: cp.status,
          rollback_mode: cp.rollbackMode ?? 'snapshot', input_json: JSON.stringify(cp.input),
          before_json: cp.before ? JSON.stringify(cp.before) : null, diff_json: JSON.stringify(cp.diff ?? []),
          summary: cp.summary,
        });
      }

      for (const ac of spec.actionCards ?? []) {
        const at = nextIso();
        insertRow(db, 'action_card', {
          id: ac.id, created_at: at, expires_at: ac.expiresAt ?? new Date(Date.parse(at) + 3600_000).toISOString(),
          card_kind: ac.cardKind, action_id: ac.actionId ?? null, scope: ac.scope, project_id: ac.projectId ?? null,
          lead_id: ac.leadId ?? null, origin: ac.origin ?? 'owner', title: ac.title, reason: ac.reason,
          target_key: ac.targetKey ?? '', params_json: JSON.stringify(ac.params ?? {}), status: ac.status,
        });
      }

      for (const [key, value] of Object.entries(spec.settings ?? {})) putSetting(key, value);

      const changeAt = nextIso();
      insertRow(db, 'change', {
        id: makeUlid('change:seed'), created_at: changeAt, at: changeAt, actor: 'fixture',
        action: 'fixture.seed', detail_json: JSON.stringify({ version: V73_SCHEMA_VERSION }),
      });

      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }

    const fkErrors = db.prepare('PRAGMA foreign_key_check').all();
    if (fkErrors.length > 0) throw new Error(`v73 fixture foreign_key_check failed: ${JSON.stringify(fkErrors)}`);
    const quick = db.prepare('PRAGMA quick_check').get() as { quick_check?: string } | undefined;
    if (quick?.quick_check !== 'ok') throw new Error(`v73 fixture quick_check failed: ${JSON.stringify(quick)}`);

    const tableCounts: Record<string, number> = {};
    const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name").all() as { name: string }[];
    for (const { name } of tables) {
      const row = db.prepare(`SELECT count(*) AS n FROM "${name}"`).get() as { n: number };
      tableCounts[name] = Number(row.n);
    }
    db.close();

    const manifest: Record<string, unknown> = {
      ...(wikiBundles.length > 0 ? { wiki_bundles: wikiBundles.map(({ id, location, head, branch }) => ({ id, location, head, branch })) } : {}),
      at: baseAt,
      ledger_bytes: statSync(dbPath).size,
      runs_files: 0,
      runs_incomplete: [],
      tool: 'backup',
    };
    writeFileSync(backupManifestPath, JSON.stringify(manifest, null, 2), 'utf8');
    writeFileSync(join(root, '.tycho-backup'), 'tycho-backup：由测试夹具生成的 2.9.44 v73 备份目录。\n', 'utf8');

    return { dir: root, dbPath, backupManifestPath, filesDir, wikisDir, wikiBundles, files, tableCounts };
  } catch (err) {
    try { db.close(); } catch { /* ignore */ }
    throw err;
  }
}

// --- Scenario A: HANDOFF.md "接手第一步" Bound Legacy Thread Continuity ---

export interface BoundLegacyScenarioOptions {
  cwd: string;
  threadId: string;
  executor?: string;
  machineId?: string;
  machineUid?: string;
  projectId?: string;
  projectName?: string;
  leadId?: string;
  leadName?: string;
  segmentId?: string;
  unconfirmedState?: 'processing' | 'unverified';
  historyUserText?: string;
  historyAssistantText?: string;
  unconfirmedText?: string;
  attachmentName?: string;
  attachmentContent?: string | Uint8Array;
}

export interface BoundLegacyScenarioResult extends V73FixtureResult {
  projectId: string;
  leadId: string;
  machineId: string;
  machineUid: string;
  nodeId: string;
  segmentId: string;
  leadSegmentId: string;
  contextId: string;
  threadId: string;
  cwd: string;
  historyMessageIds: readonly [string, string];
  unconfirmedMessageId: string;
  attachmentId: string;
  attachmentPath: string;
  attachmentSha256: string;
}

export function createBoundLegacyScenario(
  dir: string,
  options: BoundLegacyScenarioOptions,
): BoundLegacyScenarioResult {
  const executor = options.executor ?? 'codex';
  const machineId = options.machineId ?? 'mac-legacy-1';
  const machineUid = options.machineUid ?? 'node-uid-live';
  if (machineId === machineUid) throw new Error('Scenario A requires machineId !== machineUid');
  const nodeId = `node-id-${machineUid}`;
  const projectId = options.projectId ?? makeUlid('scenario-a:project');
  const leadId = options.leadId ?? makeUlid('scenario-a:lead');
  const segmentId = options.segmentId ?? 'seg-bound-main';
  const leadSegmentId = 'seg-sibling-lead';
  const contextId = makeUlid('scenario-a:context');
  const sourceId = makeUlid('scenario-a:source');
  const histUserId = 'msg-hist-user-1';
  const histAssistantId = 'msg-hist-assistant-1';
  const unconfirmedId = 'msg-unconfirmed-1';
  const attachmentId = 'file-attach-1';
  const attachmentName = options.attachmentName ?? 'spec-notes.txt';
  const attachmentContent = options.attachmentContent ?? 'Legacy 2.9.44 attachment payload for continuity test.\n';
  const userIdentity = sha256Hex(`os-user:${machineUid}`);
  const pairRevision = 'rev-pair-1';
  const osUser = 'tycho-owner';
  const shell: 'sh' | 'powershell' = process.platform === 'win32' ? 'powershell' : 'sh';

  const result = createV73Fixture(dir, {
    machines: [{
      id: machineId, uid: machineUid, host: 'dev-workstation', nodeId,
      note: 'Legacy workstation with distinct id vs uid',
      pairedUser: { user: osUser, identity: userIdentity, shell, revision: pairRevision },
    }],
    projects: [{
      id: projectId, name: options.projectName ?? '交接核对', machines: [machineUid],
      sources: [{ id: sourceId, kind: 'folder', machine_uid: machineUid, path: options.cwd }],
      category: '核心验证', pinned: true, sortOrder: 10, placementMode: 'machine',
      placementMachines: [machineUid], localAccess: 'controller', schedulerEnabled: true,
      identity: { kind: 'abbr', value: '核', color: 'emerald' },
      nativeMachines: {
        version: 'ver-pnm-1',
        machines: [{ machine_uid: machineUid, node_id: nodeId, user: osUser, identity: userIdentity, shell, shared: true, revision: pairRevision }],
      },
    }],
    leads: [{
      id: leadId, projectId, name: options.leadName ?? '交接子项', charter: '同目录并发子项目',
      state: 'active', defaultSourceId: sourceId, defaultMachineId: machineId,
      placementMode: 'machine', placementMachines: [machineUid], localAccess: 'controller',
    }],
    segments: [
      {
        id: segmentId, projectId, seq: 1, state: 'open', modelSelectionVersion: 2, title: '原线程接续验证',
        workState: { version: 'work-ver-1', holder: null },
        workspace: { uid: machineUid, machine: machineId, nodeId, path: options.cwd, source_id: sourceId, ticket: 'ws-ticket-1' },
        notes: [{ machine: machineId, originUid: machineUid, revision: pairRevision, kind: 'goal', summary: '核对历史消息只展示一次，且旧未确认请求不自动重放。' }],
      },
      {
        id: leadSegmentId, projectId, leadId, seq: 2, state: 'open', title: '同目录子项目话题',
        workspace: { uid: machineUid, machine: machineId, nodeId, path: options.cwd, source_id: sourceId, ticket: 'ws-ticket-2' },
      },
    ],
    contexts: [{
      id: contextId, segmentId, projectId, sessionRef: options.threadId, state: 'open',
      hostMachineUid: machineUid, machineId, executor, cwd: options.cwd, credentialRef: null,
      trustedOwnerController: true,
    }],
    messages: [
      { id: histUserId, projectId, segmentId, direction: 'in', text: options.historyUserText ?? '历史第一条：确认当前分支状态', state: 'done', final: false },
      { id: histAssistantId, projectId, segmentId, direction: 'out', text: options.historyAssistantText ?? '历史第一条答复：当前分支干净，已准备好继续。', state: 'done', final: true },
      {
        id: unconfirmedId, projectId, segmentId, direction: 'in',
        text: options.unconfirmedText ?? '旧未确认请求：请勿自动重放此条消息，并核对附件。',
        state: options.unconfirmedState ?? 'processing', final: false,
        attachments: [{ id: attachmentId, name: attachmentName, mime: 'text/plain' }],
      },
    ],
    files: [{
      id: attachmentId, projectId, name: attachmentName, content: attachmentContent,
      mime: 'text/plain', kind: 'upload', origin: 'owner', messageId: unconfirmedId, retention: 'project',
    }],
    sidebarGroups: { order: ['核心验证'], collapsed: [] },
  });

  const file = result.files[attachmentId]!;
  return {
    ...result,
    projectId, leadId, machineId, machineUid, nodeId, segmentId, leadSegmentId, contextId,
    threadId: options.threadId, cwd: options.cwd, historyMessageIds: [histUserId, histAssistantId],
    unconfirmedMessageId: unconfirmedId, attachmentId, attachmentPath: file.path, attachmentSha256: file.sha256,
  };
}

// --- Scenario B: Full v73 Domain Coverage ---

export interface FullDomainScenarioOptions { cwd?: string; threadId?: string; }

export interface FullDomainScenarioResult extends V73FixtureResult {
  projectId: string;
  leadId: string;
  machineId: string;
  machineUid: string;
  defaultVaultId: string;
  pinnedVaultId: string;
}

export function createFullDomainScenario(
  dir: string,
  options: FullDomainScenarioOptions = {},
): FullDomainScenarioResult {
  const cwd = options.cwd ?? join(resolve(dir), 'mock-workspace');
  const threadId = options.threadId ?? 'thread-full-domain-1';
  const machineId = 'mac-full-1';
  const machineUid = 'uid-full-node-1';
  const nodeId = 'node-full-1';
  const projectId = makeUlid('scenario-b:project');
  const leadId = makeUlid('scenario-b:lead');
  const segId = 'seg-full-1';
  const ctxId = makeUlid('scenario-b:context');
  const taskId = 'task-full-1';
  const runId = 'run-full-1';
  const msgInId = 'msg-full-in-1';
  const msgOutId = 'msg-full-out-1';
  const defaultVaultId = makeUlid('scenario-b:wiki-default');
  const pinnedVaultId = makeUlid('scenario-b:wiki-pinned');
  const inboundSourceId = makeUlid('scenario-b:inbound-source');
  const inboundFireId = makeUlid('scenario-b:inbound-fire');
  const cronRuleId = 'rule-cron-1';
  const machineLoginId = 'mlogin-codex-1';
  const userIdentity = sha256Hex(`full-user:${machineUid}`);
  const pairRev = 'rev-full-1';
  const shell: 'sh' | 'powershell' = process.platform === 'win32' ? 'powershell' : 'sh';

  const result = createV73Fixture(dir, {
    machines: [{
      id: machineId, uid: machineUid, host: 'full-host', nodeId,
      pairedUser: { user: 'researcher', identity: userIdentity, shell, revision: pairRev },
    }],
    projects: [{
      id: projectId, name: '全量迁移项目', machines: [machineUid],
      sources: [{ id: makeUlid('scenario-b:source'), kind: 'folder', machine_uid: machineUid, path: cwd }],
      category: '研发', pinned: true, sortOrder: 10, placementMode: 'machine',
      placementMachines: [machineUid], localAccess: 'controller', schedulerEnabled: true,
      identity: { kind: 'icon', value: 'terminal', color: 'indigo' },
      nativeMachines: {
        version: 'ver-full-pnm',
        machines: [{ machine_uid: machineUid, node_id: nodeId, user: 'researcher', identity: userIdentity, shell, shared: true, revision: pairRev }],
      },
    }],
    leads: [{
      id: leadId, projectId, name: '基础设施分管', charter: '负责 Wiki 与部署流水线',
      wikiPrefixes: ['global/', `projects/${projectId}/`], defaultMachineId: machineId,
    }],
    segments: [{
      id: segId, projectId, seq: 1, state: 'open', title: '全量域验证话题',
      workState: { version: 'wver-1', holder: null },
      workspace: { uid: machineUid, machine: machineId, nodeId, path: cwd },
      notes: [{ machine: machineId, originUid: machineUid, revision: pairRev, kind: 'goal', summary: '验证所有 v73 领域实体均可无损导入。' }],
    }],
    contexts: [{
      id: ctxId, segmentId: segId, projectId, sessionRef: threadId, state: 'open',
      hostMachineUid: machineUid, machineId, executor: 'codex', cwd, loginId: machineLoginId,
      loginName: 'codex-local', credentialRef: null, trustedOwnerController: true,
    }],
    tasks: [{
      id: taskId, projectId, leadId, title: '历史任务验收样本', goal: '保留旧版任务与轮次记录供只读回溯',
      scope: 'docs/', acceptance: '全部历史字段可查', state: 'done', closedAt: '2026-12-25T08:30:00.000Z',
      machineId, machineUid,
    }],
    runs: [{
      id: runId, taskId, loginId: machineLoginId, loginName: 'codex-local', executor: 'codex',
      state: 'ended', exitCode: 0, machineId, nodeId,
      receipt: { summary: '已完成验收' }, artifacts: [{ name: 'summary.md', size: 128 }],
    }],
    messages: [
      { id: msgInId, projectId, segmentId: segId, direction: 'in', text: '请同步架构 Wiki 并核对定时任务', state: 'done' },
      { id: msgOutId, projectId, segmentId: segId, direction: 'out', text: '已完成架构页更新并保留定时配置。', state: 'done', final: true },
    ],
    inputs: [{ id: 'inp-full-1', taskId, text: '补充：请保留历史提交摘要', messageId: msgInId, runId }],
    files: [{
      id: 'file-full-1', projectId, name: 'architecture.md', content: '# Architecture\nVerified v73 attachment.\n',
      mime: 'text/markdown', kind: 'doc', origin: 'owner', messageId: msgInId,
    }],
    approvals: [
      { id: 'appr-open-1', taskId, projectId, title: '待确认发布窗口', questions: [{ id: 'q1', prompt: '是否继续执行？', options: ['yes', 'no'] }], state: 'open' },
      { id: 'appr-answered-1', taskId, projectId, title: '历史已答审批', questions: [{ id: 'q1', prompt: '允许读取目录？' }], state: 'answered', answers: { q1: 'allow' }, answeredBy: 'owner', answeredVia: 'console', decidedAt: '2026-12-25T08:15:00.000Z' },
    ],
    triggerRules: [
      { id: cronRuleId, projectId, name: '每日巡检 Cron', params: { schedule: { kind: 'cron', expression: '0 9 * * 1-5', zone: 'Asia/Shanghai' }, execution: { mode: 'independent' } }, instruction: '巡检待审 PR', missed: 'skip' },
      { id: 'rule-interval-1', projectId, leadId, name: '每小时健康间隔', params: { schedule: { kind: 'interval', every_ms: 3_600_000, zone: 'UTC' }, execution: { mode: 'work', work_id: segId } }, instruction: '汇报服务健康', missed: 'once' },
      { id: 'rule-once-1', projectId, name: '一次性提醒', params: { schedule: { kind: 'once', at: '2026-12-26T01:00:00.000Z', zone: 'UTC' }, execution: { mode: 'conversation', work_id: segId } }, instruction: '复查切换指标', missed: 'once' },
    ],
    triggerCursors: [{ triggerId: cronRuleId, doneAt: '2026-12-25T01:00:00.000Z' }],
    inboundSources: [{ id: inboundSourceId, name: '生产监控报警', kind: 'tycho-v1', projects: [projectId], resultReply: true, handler: { mode: 'chat' } }],
    inboundKeys: [
      { id: 'ikey-active-1', sourceId: inboundSourceId },
      { id: 'ikey-retiring-1', sourceId: inboundSourceId, retiresAt: '2026-12-26T08:00:00.000Z' },
    ],
    triggerFires: [
      { id: 'fire-cron-1', triggerId: cronRuleId, projectId, eventId: 'cron:2026-12-25T01:00:00Z', scheduledAt: '2026-12-25T01:00:00.000Z', periodic: true, messageId: msgInId },
      { id: inboundFireId, sourceId: inboundSourceId, projectId, eventId: 'alert-001', data: { alert: 'disk_high', host: 'srv-1' }, delivery: { mode: 'recorded' } },
    ],
    inboundReceiptReplies: [{ fireId: inboundFireId, text: '已确认磁盘告警，正在归档日志。' }],
    imGroupBindings: [{ id: 'imgb-1', channel: 'wecom', chatId: 'wr-group-001', chatName: '核心研发群', projectId, triggerMode: 'mention_or_rules', allowedSenders: ['owner-userid'], ruleKeywords: ['报警', '回滚'] }],
    imGroupContexts: [{ id: 'imgc-1', channel: 'wecom', chatId: 'wr-group-001', externalId: 'wecom-msg-1', actor: 'owner-userid', actorName: '项目负责人', text: '@Tycho 查一下最近的构建日志', mentionedBot: true, projectId }],
    frontDesks: [{ id: 'fd-1', bot: 'wecom-bot-1', chat: 'dm-owner', sender: 'owner-userid', projectId }],
    pushes: [{ id: 'push-1', key: 'alarm:proj:01ABCDEF', level: 'urgent', kind: 'alarm', projectId, payload: { code: '01ABCDEF', topic_id: segId, text: '磁盘使用率 92%' } }],
    outboxes: [{ id: 'outbox-unknown-1', channel: 'wecom', kind: 'notify', payload: { text: '未确认的历史推送' }, state: 'unknown', tries: 1, error: 'timeout' }],
    accounts: [{
      id: 'acc-gateway-1', name: 'custom-deepseek-gw', executor: 'dsh',
      tiers: { standard: 'deepseek-v4', light: 'deepseek-v4-flash' },
      credentialRef: 'secret-ref-do-not-migrate',
      provider: { id: 'custom-deepseek-gw', origin: 'https://gateway.example.internal/v1', api: 'openai-responses' },
      credentialAt: '2026-12-01T00:00:00.000Z',
    }],
    machineLogins: [{ id: machineLoginId, machineUid, machineId, executor: 'codex', tiers: { standard: 'gpt-5.4' } }],
    machineLoginRefusals: [{ machineUid, executor: 'claude' }],
    loginStates: [{ id: machineLoginId, usage: { used_percent: 22, window: '5h' }, models: ['gpt-5.4', 'gpt-5.4-mini'], identity: { account_id: 'acct-verified-1', email_domain: 'example.com' } }],
    usages: [{ id: 'usage-1', contextId: ctxId, model: 'gpt-5.4', inputTokens: 1200, outputTokens: 350, cacheReadTokens: 400, cacheWriteTokens: 0, listCostUsd: 0.0145, durationMs: 4200 }],
    wikis: [
      {
        id: defaultVaultId, name: 'default', location: 'default', description: '默认托管 Git Wiki', branch: 'main',
        defaultAccess: 'all_projects', defaultPathPrefixes: ['global/'], isDefault: true,
        pages: [
          { path: 'global/principles.md', title: '核心工程约定', summary: '常驻原则页', body: '# 核心工程约定\n\n- 严禁盲重放未确认请求。\n\n## My Notes\n\n人工锁定备注。\n', loading: 'resident', lockedSections: ['## My Notes'] },
          { path: `projects/${projectId}/runbook.md`, title: '上线与回退手册', summary: '按需查阅的上线检查项', body: '# 上线与回退手册\n\n先排空写入再切换。\n', loading: 'on_demand', projects: [projectId] },
        ],
        grants: [{ projectId, pathPrefixes: ['global/', `projects/${projectId}/`], writePathPrefixes: ['global/notes/'] }],
      },
      {
        id: pinnedVaultId, name: 'frozen-specs', location: 'vault', description: '固定提交只读规范库', branch: 'main',
        pages: [{ path: 'specs/v2.md', title: '冻结协议规范', body: '# 冻结协议规范\n\n该库在授权中固定到指定提交。\n', loading: 'on_demand' }],
        grants: [{ projectId, pinnedCommit: 'head', pathPrefixes: ['specs/'], writePathPrefixes: [] }],
      },
    ],
    skillSources: [{ id: 'skill-src-1', name: 'personal-skills', remoteUrl: 'https://example.internal/owner/skills.git', includeSlugs: ['code-audit'], publishedCommit: 'a'.repeat(40), syncedSlugs: ['code-audit'] }],
    desktopClients: [
      { installId: 'desk-active-1', hostId: 'host-primary', publicKey: randomBytes(32).toString('base64'), name: 'Workstation Desktop', platform: 'win32', executionOptIn: true, machineUid, nodeId },
      { installId: 'desk-revoked-1', hostId: 'host-primary', publicKey: randomBytes(32).toString('base64'), name: 'Retired Laptop', platform: 'darwin', executionOptIn: false, revokedAt: '2026-12-20T00:00:00.000Z' },
    ],
    configProposals: [
      { id: 'prop-pending-1', actionId: 'project.meta.update', domain: 'project', riskLevel: 'L1', delivery: 'approve_diff', scope: 'project', projectId, projectName: '全量迁移项目', segmentId: segId, reason: '更新项目分组', status: 'pending', input: { category: '核心研发' }, before: { category: '研发' }, diff: [{ field: 'category', before: '研发', after: '核心研发' }], summary: '将项目分组调整为核心研发' },
      { id: 'prop-applied-1', actionId: 'setting.update', domain: 'settings', riskLevel: 'L0', delivery: 'direct', scope: 'global', reason: '切换中文界面', status: 'applied', input: { key: 'ui.locale', value: 'zh-CN' }, summary: '设置界面语言为 zh-CN' },
    ],
    actionCards: [
      { id: 'card-open-1', cardKind: 'wecom_secret_set', actionId: 'im.wecom.reconnect', scope: 'global', title: '配置企业微信机器人 Secret', reason: '密钥不进入对话，请在控制台安全卡填写', status: 'open' },
      { id: 'card-done-1', cardKind: 'admit_device_or_machine', scope: 'global', title: '放行执行节点', reason: '已核对六位码', status: 'completed' },
    ],
    sidebarGroups: { order: ['研发'], collapsed: [] },
    settings: {
      // Authentic 2.9.44 key from shared/skill-catalog.ts (`SKILL_REGISTRY_SETTING_KEY = 'skill_registry'`)
      skill_registry: {
        'code-audit': { enabled: true, loading: 'on_demand', project_ids: null, machine_ids: [machineId], source_key: 'skill-src-1' },
      },
      'project_message:deliv-001': {
        delivery_id: 'deliv-001', from_project: projectId, to_project: projectId, to_lead: leadId,
        summary: '请基础设施分管复核 Wiki 权限', at: '2026-12-25T08:10:00.000Z',
      },
      tunables: {
        'ui.locale': 'zh-CN', 'http.port': 8787, 'im.wecom.chat': true, 'im.wecom.notify': true,
        'push.quietHoursEnabled': true, 'push.quietHoursStart': '23:00', 'push.quietHoursEnd': '08:00',
        'push.quietHoursUtcOffsetMinutes': 480,
      },
      whitelist: { wecom: ['owner-userid'], console: ['owner'] },
    },
  });

  return { ...result, projectId, leadId, machineId, machineUid, defaultVaultId, pinnedVaultId };
}
