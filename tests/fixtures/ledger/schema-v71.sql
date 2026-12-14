CREATE TABLE project (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  name TEXT NOT NULL,
  logins_json TEXT NOT NULL DEFAULT '[]',
  -- The machines it may run on, by machine.uid; empty is any machine.
  machines_json TEXT NOT NULL DEFAULT '[]',
  spawn_machines INTEGER NOT NULL DEFAULT 0,
  login_mode TEXT NOT NULL DEFAULT 'selected',
  -- When the owner paused it; null while it runs.
  paused_at TEXT,
  -- What its Router may do without asking (shared/grants.ts).
  grants_json TEXT NOT NULL DEFAULT '["accept"]',
  -- When the owner archived it; null while it is in sight (project-sessions, "项目的生命周期").
  archived_at TEXT,
  -- Where its code comes from, in order, the first being the default (docs/design/code-sources.md;
  -- shared/sources.ts Source).
  sources_json TEXT NOT NULL DEFAULT '[]',
  router_account TEXT,
  dispatch_order_json TEXT,
  category TEXT,
  pinned INTEGER NOT NULL DEFAULT 0,
  sort_order INTEGER NOT NULL DEFAULT 0,
  router_tier TEXT CHECK (router_tier IN ('light', 'standard')),
  pause_epoch INTEGER NOT NULL DEFAULT 0 CHECK (pause_epoch >= 0),
  placement_mode TEXT NOT NULL DEFAULT 'host' CHECK (placement_mode IN ('host', 'machine')),
  placement_machines_json TEXT NOT NULL DEFAULT '[]',
  offline_policy TEXT NOT NULL DEFAULT 'queue' CHECK (offline_policy IN ('queue', 'fallback_host')),
  local_access TEXT NOT NULL DEFAULT 'readonly' CHECK (local_access IN ('readonly', 'controller'))
);

CREATE TABLE project_lead (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  project_id TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  charter TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'dormant', 'retired')),
  pinned INTEGER NOT NULL DEFAULT 0,
  dormant_after_days INTEGER,
  placement_mode TEXT NOT NULL DEFAULT 'host' CHECK (placement_mode IN ('host', 'machine')),
  placement_machines_json TEXT NOT NULL DEFAULT '[]',
  offline_policy TEXT NOT NULL DEFAULT 'queue' CHECK (offline_policy IN ('queue', 'fallback_host')),
  local_access TEXT NOT NULL DEFAULT 'readonly' CHECK (local_access IN ('readonly', 'controller')),
  default_source_id TEXT,
  default_machine_id TEXT,
  router_account TEXT,
  grants_override_json TEXT,
  wiki_prefixes_json TEXT NOT NULL DEFAULT '[]',
  sort_order INTEGER NOT NULL DEFAULT 0,
  last_active_at TEXT NOT NULL,
  dormant_at TEXT,
  retired_at TEXT,
  retire_reason TEXT,
  default_pool_id TEXT REFERENCES node_pool(id) ON DELETE SET NULL,
  router_tier TEXT CHECK (router_tier IN ('light', 'standard')),
  pause_epoch INTEGER NOT NULL DEFAULT 0 CHECK (pause_epoch >= 0),
  paused_at TEXT,
  UNIQUE (project_id, name)
);

CREATE INDEX project_lead_by_project ON project_lead(project_id, state, sort_order);

CREATE TABLE task (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  project_id TEXT REFERENCES project(id),
  parent_id TEXT REFERENCES task(id),
  title TEXT NOT NULL,
  goal TEXT NOT NULL,
  scope TEXT,
  acceptance TEXT,
  revision INTEGER NOT NULL DEFAULT 1,
  login_id TEXT,
  priority INTEGER NOT NULL DEFAULT 0,
  state TEXT NOT NULL,
  reason TEXT,
  wake_at TEXT,
  created_by TEXT NOT NULL,
  closed_at TEXT,
  tier_reason TEXT,
  review_of_json TEXT,
  verdict_json TEXT,
  trigger_fire_id TEXT,
  -- The skills the Task names, which its rounds are given in full (docs/design/knowledge-and-skills.md §4.1).
  skills_json TEXT,
  -- The merge round a Task was made as (service/land.ts): the parent it lands, the pull request
  -- and the reviewed commit; null for every other Task. Written when the Task is made, never edited.
  landing_json TEXT,
  -- The logins the Router asked to try first, in its order, with why (roles-and-tiers.md §11).
  prefer_json TEXT,
  -- The project source the Task works on, as it stood when the Task was pinned (shared/sources.ts
  -- TaskSource); null when its project names no source or the Task uses the default empty task directory.
  source_json TEXT,
  -- Optional target machine pinned on the Task (machine.id); null lets the dispatcher choose.
  machine_id TEXT,
  -- Thread lifecycle controls: owner pin keeps a finished thread in the active rail; archived_at closes its warm window.
  thread_pinned INTEGER NOT NULL DEFAULT 0,
  thread_archived_at TEXT,
  -- Optional owning domain lead inside the project (NULL = Project Router directly).
  lead_id TEXT REFERENCES project_lead(id) ON DELETE SET NULL,
  -- Optional Node Pool scheduling target, required node labels, and soft warm-machine preference (docs/design/node-pools.md).
  pool_id TEXT REFERENCES node_pool(id) ON DELETE SET NULL,
  target_labels_json TEXT,
  prefer_machine_id TEXT,
  owner_accept_required INTEGER NOT NULL DEFAULT 0 CHECK (owner_accept_required IN (0, 1)),
  tier TEXT NOT NULL DEFAULT 'standard' CHECK (tier IN ('light', 'standard')),
  independent_review INTEGER NOT NULL DEFAULT 0 CHECK (independent_review IN (0, 1)),
  review_focus TEXT
);

CREATE INDEX task_by_lead ON task(project_id, lead_id, state);

CREATE TABLE run (id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  task_id TEXT NOT NULL REFERENCES task(id),
  task_revision INTEGER NOT NULL,
  login_id TEXT,
  login_name TEXT,
  host TEXT NOT NULL,
  session_ref TEXT,
  state TEXT NOT NULL,
  marker TEXT NOT NULL,
  -- What a round is filed under, parsed from its snapshot when the round was written (schema v65):
  -- the role and tier the usage report groups by, and the executor a task card names. Deliberately
  -- untyped — these are json_extract answers, storage class included, so TEXT affinity would turn
  -- a recorded number into its text.
  role_id,
  role_name,
  tier,
  executor,
  exit_code INTEGER,
  exit_kind TEXT,
  started_at TEXT,
  ended_at TEXT,
  last_progress_at TEXT,
  machine_id TEXT,
  node_id TEXT,
  -- When the host's registered copies of this round were cleared after the work ended and its
  -- retention period passed (docs/design/phase1-design.md "已结束的工作"); null while they stand.
  releases_dropped_at TEXT,
  -- When this round's Task's code copy was cleared on the machine it ran on, by the same rule;
  -- null while it stands (or while no machine can be asked).
  code_dropped_at TEXT,
  settlement_digest TEXT,
  capture_result_json TEXT,
  -- The three payloads and the recorded input, in the size order they usually come in: a reader
  -- that wants the round itself reads the row whole, and one that only files or lists rounds
  -- never reaches them.
  receipt_json TEXT,
  error_json TEXT,
  artifacts_json TEXT,
  snapshot_json TEXT NOT NULL);

CREATE UNIQUE INDEX run_one_active ON run(task_id) WHERE state != 'ended';

CREATE TABLE message (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  channel TEXT NOT NULL,
  external_id TEXT NOT NULL,
  thread TEXT,
  direction TEXT NOT NULL,
  actor TEXT,
  text TEXT NOT NULL,
  state TEXT,
  final INTEGER NOT NULL DEFAULT 0,
  at TEXT NOT NULL,
  project_id TEXT REFERENCES project(id),
  segment_id TEXT REFERENCES router_segment(id),
  basis TEXT,
  candidates_json TEXT,
  task_id TEXT REFERENCES task(id),
  attachments_json TEXT,
  reply_to_external_id TEXT,
  lead_id TEXT REFERENCES project_lead(id) ON DELETE SET NULL,
  UNIQUE (channel, external_id)
);

CREATE INDEX message_by_project ON message(project_id, state);

CREATE INDEX message_by_lead ON message(project_id, lead_id, state);

CREATE INDEX idx_message_segment_id ON message(segment_id, id);

CREATE INDEX idx_message_pending_scope ON message(project_id, coalesce(lead_id, ''), id) WHERE segment_id IS NULL AND basis IS NOT 'legacy' AND state IN ('received');

CREATE TABLE input (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  task_id TEXT NOT NULL REFERENCES task(id),
  text TEXT NOT NULL,
  actor TEXT NOT NULL,
  message_id TEXT REFERENCES message(id),
  state TEXT NOT NULL,
  run_id TEXT REFERENCES run(id)
);

CREATE TABLE approval (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  task_id TEXT REFERENCES task(id),
  project_id TEXT REFERENCES project(id),
  title TEXT,
  run_id TEXT REFERENCES run(id),
  task_revision INTEGER NOT NULL DEFAULT 0,
  questions_json TEXT NOT NULL,
  state TEXT NOT NULL,
  mode TEXT NOT NULL DEFAULT 'blocking',
  default_answers_json TEXT,
  auto_proceed_at TEXT,
  auto_proceeded_at TEXT,
  answers_json TEXT,
  answered_by TEXT,
  answered_via TEXT,
  decided_at TEXT,
  prior_answers_json TEXT,
  prior_answered_by TEXT,
  prior_answered_via TEXT,
  review_task_id TEXT,
  reviewed_at TEXT,
  reviewed_by TEXT,
  next_step TEXT,
  lead_id TEXT REFERENCES project_lead(id) ON DELETE SET NULL,
  action_json TEXT,
  origin_event_id TEXT,
  answer_revision INTEGER NOT NULL DEFAULT 0
);

CREATE UNIQUE INDEX approval_one_open ON approval(task_id) WHERE state = 'open' AND task_id IS NOT NULL;

CREATE INDEX approval_project_state ON approval(project_id, state);

CREATE INDEX approval_auto_proceed ON approval(auto_proceed_at) WHERE state = 'open' AND auto_proceed_at IS NOT NULL;

CREATE TABLE outbox (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  channel TEXT NOT NULL,
  kind TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  state TEXT NOT NULL,
  tries INTEGER NOT NULL DEFAULT 0,
  next_at TEXT NOT NULL,
  error TEXT,
  first_failed_at TEXT
);

CREATE TABLE router_segment (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  project_id TEXT NOT NULL REFERENCES project(id),
  seq INTEGER NOT NULL,
  state TEXT NOT NULL,
  closed_at TEXT,
  lead_id TEXT REFERENCES project_lead(id) ON DELETE CASCADE,
  UNIQUE (project_id, seq)
);

CREATE UNIQUE INDEX router_segment_one_current ON router_segment(project_id, COALESCE(lead_id, '')) WHERE state = 'current';

CREATE TABLE router_context (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  segment_id TEXT REFERENCES router_segment(id),
  project_id TEXT REFERENCES project(id),
  session_ref TEXT,
  pid INTEGER,
  marker TEXT NOT NULL,
  state TEXT NOT NULL,
  login_id TEXT,
  credential_ref TEXT,
  launch_json TEXT,
  live_at TEXT,
  last_turn_at TEXT,
  closed_at TEXT,
  closed_reason TEXT,
  material_json TEXT,
  knowledge_json TEXT,
  login_name TEXT,
  -- How large the context was at the last call the executor reported, in tokens.
  context_tokens INTEGER,
  lead_id TEXT REFERENCES project_lead(id) ON DELETE CASCADE,
  host_machine_uid TEXT
);

CREATE UNIQUE INDEX router_context_one_open ON router_context(project_id, COALESCE(lead_id, '')) WHERE state = 'open';

CREATE TABLE front_desk (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  bot TEXT NOT NULL,
  chat TEXT NOT NULL,
  sender TEXT NOT NULL,
  project_id TEXT REFERENCES project(id),
  UNIQUE (bot, chat, sender)
);

CREATE TABLE push (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  key TEXT NOT NULL UNIQUE,
  level TEXT NOT NULL,
  kind TEXT NOT NULL,
  project_id TEXT REFERENCES project(id),
  payload_json TEXT NOT NULL,
  state TEXT NOT NULL,
  reminded INTEGER NOT NULL DEFAULT 0,
  last_at TEXT,
  recipient_key TEXT,
  event_type TEXT,
  event_key TEXT,
  delivery_tier TEXT,
  route_status TEXT,
  payload_hash TEXT,
  batch_key TEXT,
  breaker_scope TEXT,
  breaker_epoch INTEGER,
  first_notification_id TEXT
);

CREATE INDEX push_open ON push(state, level);

CREATE TABLE trigger_rule (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  project_id TEXT NOT NULL REFERENCES project(id),
  name TEXT NOT NULL,
  enabled INTEGER NOT NULL,
  source TEXT NOT NULL,
  params_json TEXT NOT NULL,
  instruction TEXT NOT NULL,
  missed TEXT NOT NULL,
  expires_at TEXT,
  push_final INTEGER NOT NULL,
  revision INTEGER NOT NULL,
  created_by TEXT NOT NULL,
  deleted_at TEXT,
  rejected_count INTEGER NOT NULL DEFAULT 0,
  rejected_at TEXT,
  rejected_reason TEXT,
  streak_reason TEXT,
  streak_count INTEGER NOT NULL DEFAULT 0,
  problem_since TEXT,
  alerted_at TEXT,
  broadcast_groups INTEGER NOT NULL DEFAULT 0,
  broadcast_group_ids_json TEXT NOT NULL DEFAULT '[]',
  lead_id TEXT REFERENCES project_lead(id) ON DELETE SET NULL
);

CREATE INDEX trigger_rule_by_project ON trigger_rule(project_id);

CREATE TABLE inbound_source (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  projects_json TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  push_final INTEGER NOT NULL,
  enabled INTEGER NOT NULL,
  created_by TEXT NOT NULL,
  deleted_at TEXT,
  rejected_count INTEGER NOT NULL DEFAULT 0,
  rejected_at TEXT,
  rejected_reason TEXT,
  streak_reason TEXT,
  streak_count INTEGER NOT NULL DEFAULT 0,
  problem_since TEXT,
  -- For a full-queue problem: the project whose queue it is about, so draining that one ends it.
  streak_project_id TEXT,
  alerted_at TEXT,
  result_reply INTEGER NOT NULL DEFAULT 0 CHECK (result_reply IN (0,1)),
  broadcast_groups INTEGER NOT NULL DEFAULT 0,
  broadcast_group_ids_json TEXT NOT NULL DEFAULT '[]',
  lead_routes_json TEXT
);

CREATE TABLE inbound_key (
  id TEXT PRIMARY KEY,
  source_id TEXT NOT NULL REFERENCES inbound_source(id),
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL,
  retires_at TEXT
);

CREATE INDEX inbound_key_by_source ON inbound_key(source_id);

CREATE TABLE trigger_fire (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  trigger_id TEXT REFERENCES trigger_rule(id),
  source_id TEXT REFERENCES inbound_source(id),
  project_id TEXT NOT NULL REFERENCES project(id),
  event_id TEXT NOT NULL,
  digest TEXT NOT NULL,
  scheduled_at TEXT,
  revision INTEGER,
  periodic INTEGER NOT NULL,
  data_json TEXT NOT NULL,
  message_id TEXT REFERENCES message(id),
  outcome TEXT NOT NULL,
  merged_into TEXT REFERENCES trigger_fire(id),
  merged_count INTEGER NOT NULL,
  merged_capped INTEGER NOT NULL DEFAULT 0,
  push_final INTEGER NOT NULL,
  keep_until TEXT NOT NULL,
  released_at TEXT,
  broadcast_groups INTEGER NOT NULL DEFAULT 0,
  broadcast_group_ids_json TEXT NOT NULL DEFAULT '[]',
  CHECK ((trigger_id IS NOT NULL) + (source_id IS NOT NULL) = 1)
);

CREATE UNIQUE INDEX trigger_fire_rule_identity ON trigger_fire(trigger_id, event_id) WHERE released_at IS NULL AND trigger_id IS NOT NULL;

CREATE UNIQUE INDEX trigger_fire_source_identity ON trigger_fire(source_id, project_id, event_id) WHERE released_at IS NULL AND source_id IS NOT NULL;

CREATE INDEX trigger_fire_by_message ON trigger_fire(message_id);

CREATE INDEX trigger_fire_by_time ON trigger_fire(created_at);

CREATE INDEX trigger_fire_by_source ON trigger_fire(source_id);

CREATE TABLE trigger_cursor (
  trigger_id TEXT PRIMARY KEY REFERENCES trigger_rule(id),
  done_at TEXT NOT NULL
);

CREATE TABLE router_call (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  message_id TEXT NOT NULL REFERENCES message(id) ON DELETE CASCADE,
  message_ids_json TEXT NOT NULL,
  context_id TEXT REFERENCES router_context(id) ON DELETE SET NULL,
  name TEXT NOT NULL,
  started_at TEXT NOT NULL,
  request TEXT,
  result TEXT,
  result_state TEXT,
  receipt_at TEXT,
  finished_at TEXT,
  operation_key TEXT,
  operation_hash TEXT,
  operation_result TEXT
);

CREATE UNIQUE INDEX router_call_operation ON router_call(project_id, operation_key) WHERE operation_key IS NOT NULL;

CREATE INDEX router_call_message ON router_call(message_id, id);

CREATE TABLE router_exchange (
  id TEXT PRIMARY KEY,
  message_id TEXT NOT NULL REFERENCES message(id) ON DELETE CASCADE,
  context_id TEXT NOT NULL REFERENCES router_context(id) ON DELETE CASCADE,
  phase TEXT NOT NULL CHECK (phase IN ('material', 'request')),
  started_at TEXT NOT NULL,
  input TEXT NOT NULL,
  template_hash TEXT NOT NULL REFERENCES router_template(hash),
  output TEXT,
  outcome TEXT,
  finished_at TEXT
);

CREATE INDEX router_exchange_message ON router_exchange(message_id, id);

CREATE INDEX router_exchange_context ON router_exchange(context_id);

CREATE TABLE inbound_receipt_reply (
  fire_id TEXT PRIMARY KEY REFERENCES trigger_fire(id) ON DELETE CASCADE,
  text TEXT
);

CREATE TABLE router_template (
  hash TEXT PRIMARY KEY,
  text TEXT NOT NULL
);

CREATE TABLE change (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  at TEXT NOT NULL,
  actor TEXT NOT NULL,
  message_id TEXT REFERENCES message(id),
  task_id TEXT REFERENCES task(id),
  run_id TEXT REFERENCES run(id),
  action TEXT NOT NULL,
  detail_json TEXT,
  tool_call_id TEXT REFERENCES router_call(id) ON DELETE SET NULL
);

CREATE INDEX change_tool_call ON change(tool_call_id) WHERE tool_call_id IS NOT NULL;

CREATE TABLE setting (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  key TEXT NOT NULL UNIQUE,
  value_json TEXT NOT NULL
);

CREATE TABLE account (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  executor TEXT NOT NULL,
  tiers_json TEXT NOT NULL,
  permission_mode TEXT,
  timeout_ms INTEGER,
  max_runs INTEGER,
  credential_ref TEXT,
  -- For an account that is a line to a model service: the line as its executor's adapter
  -- checked it, without its key (which credential_ref names). Null for any other account.
  provider_json TEXT,
  -- When the token this account holds now was stored; null when nothing recorded one
  -- (docs/design/native-login.md §2). A fact about the credential, not part of its configuration.
  credential_at TEXT
);

CREATE TABLE machine_login (
  id TEXT NOT NULL UNIQUE,
  machine_uid TEXT NOT NULL,
  machine_id TEXT NOT NULL,
  executor TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  tiers_json TEXT NOT NULL,
  permission_mode TEXT,
  timeout_ms INTEGER,
  max_runs INTEGER,
  PRIMARY KEY (machine_id, executor)
);

CREATE TABLE machine_login_refusal (
  machine_uid TEXT NOT NULL,
  executor TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (machine_uid, executor)
);

CREATE TABLE machine (
  id TEXT PRIMARY KEY,
  -- One registration of a machine, never used again: what a project's machine list names, so
  -- that a machine joining later under a deleted machine's name is not in it (nodes.md §5.4).
  uid TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  host TEXT NOT NULL,
  note TEXT,
  node_id TEXT NOT NULL,
  token_hash TEXT,
  platform TEXT,
  joined_at TEXT,
  last_seen_at TEXT,
  source TEXT,
  ephemeral INTEGER NOT NULL DEFAULT 0,
  invite_id TEXT,
  claim_hash TEXT,
  drain_at TEXT,
  evidence_at TEXT,
  left_at TEXT,
  left_reason TEXT,
  destroyed_at TEXT,
  destroyed_by TEXT,
  -- Optional Node Pool membership, capability labels, opaque external id, and transport (docs/design/node-pools.md).
  pool_id TEXT REFERENCES node_pool(id) ON DELETE SET NULL,
  labels_json TEXT,
  external_id TEXT,
  transport TEXT CHECK (transport IS NULL OR transport IN ('direct', 'ssh_bridge')),
  bridge_host TEXT,
  external_isolation_trust_json TEXT,
  last_remote_confirmed_at TEXT,
  last_remote_state TEXT CHECK (last_remote_state IS NULL OR last_remote_state IN ('active', 'parked', 'gone', 'unknown'))
);

CREATE UNIQUE INDEX machine_one_uid ON machine(uid);

CREATE UNIQUE INDEX machine_one_node ON machine(node_id);

CREATE UNIQUE INDEX machine_one_token ON machine(token_hash) WHERE token_hash IS NOT NULL;

CREATE UNIQUE INDEX machine_one_claim ON machine(claim_hash) WHERE claim_hash IS NOT NULL;

CREATE UNIQUE INDEX idx_machine_pool_external_active ON machine(pool_id, external_id)
  WHERE pool_id IS NOT NULL AND external_id IS NOT NULL AND left_at IS NULL;

CREATE INDEX idx_machine_pool_external_all ON machine(pool_id, external_id);

CREATE TABLE machine_invite (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  project_id TEXT NOT NULL REFERENCES project(id),
  task_id TEXT NOT NULL REFERENCES task(id),
  executors_json TEXT,
  expires_at TEXT NOT NULL,
  max_machines INTEGER NOT NULL,
  revoked_at TEXT
);

CREATE TABLE machine_material (
  hash TEXT PRIMARY KEY,
  invite_id TEXT NOT NULL REFERENCES machine_invite(id),
  run_id TEXT NOT NULL,
  handed_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT
);

CREATE INDEX machine_material_by_invite ON machine_material(invite_id);

CREATE TABLE login_state (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  rest_seq INTEGER,
  rest_until TEXT,
  rest_streak INTEGER NOT NULL DEFAULT 0,
  rest_reason TEXT,
  usage_json TEXT NOT NULL DEFAULT '{}',
  credential_rejected_ref TEXT,
  models_json TEXT NOT NULL DEFAULT '[]',
  models_at TEXT,
  auth_failed_at TEXT,
  identity_json TEXT NOT NULL DEFAULT '{}'
);

CREATE TABLE usage (
  id TEXT PRIMARY KEY,
  at TEXT NOT NULL,
  run_id TEXT REFERENCES run(id),
  context_id TEXT REFERENCES router_context(id),
  login_id TEXT,
  model TEXT,
  model_basis TEXT,
  -- Null on a row that stands for a unit which reported no figure at all: a round that started
  -- and said nothing has no count and no model, and the row keeps its duration instead
  -- (docs/design/usage.md §4). Zero is a figure the executor did report; null is the absence
  -- of one, and the two are never mixed.
  input_tokens INTEGER,
  output_tokens INTEGER,
  cache_read_tokens INTEGER,
  cache_write_tokens INTEGER,
  list_cost_usd REAL,
  -- How long the unit stood for, kept here when the round that knew it goes: a live round's
  -- duration is its start and end, and a deleted project's is what the deletion deposited.
  duration_ms INTEGER,
  -- What a row was before a project's deletion took the round or context it pointed at, and
  -- which unit that use belonged to: its figures and its count stay, and the usage page shows
  -- it as its own class rather than as a quota read (docs/design/usage.md §4).
  dropped_source TEXT,
  dropped_unit TEXT,
  -- At most one owner: deleting a project may leave a row of use with none, so that the
  -- totals stay and only the link to the round or context goes. A row that lost its owner
  -- this way says what it was in dropped_source, and names its unit in dropped_unit.
  CHECK ((run_id IS NOT NULL) + (context_id IS NOT NULL) + (login_id IS NOT NULL) <= 1),
  CHECK (dropped_source IS NULL OR (dropped_source IN ('run', 'router') AND dropped_unit IS NOT NULL AND run_id IS NULL AND context_id IS NULL))
);

CREATE INDEX usage_at ON usage(at);

CREATE INDEX usage_run ON usage(run_id) WHERE run_id IS NOT NULL;

CREATE TABLE work_cleanup (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  project_id TEXT NOT NULL,
  project_name TEXT NOT NULL,
  run_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  machine_id TEXT,
  node_id TEXT,
  releases_json TEXT NOT NULL,
  releases_dropped_at TEXT,
  code_dropped_at TEXT,
  output_release_json TEXT
);

CREATE INDEX work_cleanup_by_run ON work_cleanup(run_id);

CREATE INDEX work_cleanup_pending ON work_cleanup(releases_dropped_at, code_dropped_at);

CREATE TABLE project_file (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES project(id),
  name TEXT NOT NULL,
  mime TEXT NOT NULL,
  size INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('upload', 'artifact', 'doc')),
  origin TEXT NOT NULL CHECK (origin IN ('owner', 'router', 'worker')),
  summary TEXT,
  message_id TEXT REFERENCES message(id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  retention TEXT CHECK (retention IN ('temporary', 'project'))
);

CREATE TABLE project_file_cleanup (
  project_id TEXT NOT NULL,
  file_id TEXT NOT NULL,
  PRIMARY KEY (project_id, file_id)
);

CREATE INDEX project_file_by_project ON project_file(project_id, updated_at DESC);

CREATE TABLE project_files_cleanup (
  project_id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  project_name TEXT NOT NULL,
  dropped_at TEXT
);

CREATE INDEX project_files_cleanup_pending ON project_files_cleanup(dropped_at);

CREATE TABLE im_group_binding (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  channel TEXT NOT NULL CHECK (channel IN ('wecom', 'weixin')),
  chat_id TEXT NOT NULL,
  chat_name TEXT NOT NULL DEFAULT '',
  project_id TEXT NOT NULL REFERENCES project(id),
  enabled INTEGER NOT NULL DEFAULT 1,
  trigger_mode TEXT NOT NULL DEFAULT 'mention_only' CHECK (trigger_mode IN ('mention_only', 'mention_or_rules')),
  allow_all_senders INTEGER NOT NULL DEFAULT 0,
  allowed_senders_json TEXT NOT NULL DEFAULT '[]',
  rule_keywords_json TEXT NOT NULL DEFAULT '[]',
  cooldown_seconds INTEGER NOT NULL DEFAULT 60,
  inline_context_count INTEGER NOT NULL DEFAULT 6,
  accept_media INTEGER NOT NULL DEFAULT 1,
  notify_events INTEGER NOT NULL DEFAULT 1,
  last_triggered_at TEXT,
  UNIQUE(channel, chat_id)
);

CREATE INDEX im_group_binding_by_project ON im_group_binding(project_id);

CREATE TABLE im_group_context (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  channel TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  external_id TEXT NOT NULL,
  actor TEXT NOT NULL,
  actor_name TEXT,
  text TEXT NOT NULL DEFAULT '',
  mentioned_bot INTEGER NOT NULL DEFAULT 0,
  reply_to_external_id TEXT,
  attachments_meta_json TEXT,
  message_id TEXT,
  project_id TEXT,
  UNIQUE(channel, chat_id, external_id)
);

CREATE INDEX im_group_context_by_chat ON im_group_context(channel, chat_id, created_at DESC, id DESC);

CREATE INDEX im_group_context_by_msg ON im_group_context(message_id);

CREATE TABLE wiki_vault (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  name TEXT NOT NULL UNIQUE,
  description TEXT NOT NULL DEFAULT '',
  repo_path TEXT NOT NULL,
  branch TEXT NOT NULL DEFAULT 'main',
  published_commit TEXT,
  last_synced_at TEXT,
  sync_error TEXT,
  remote_url TEXT,
  last_pushed_commit TEXT,
  push_error TEXT,
  default_access TEXT NOT NULL DEFAULT 'granted_only',
  default_path_prefixes_json TEXT NOT NULL DEFAULT '[]',
  last_patrol_at TEXT,
  last_patrol_issues INTEGER NOT NULL DEFAULT 0,
  last_patrol_summary TEXT,
  -- The vault a write that names none goes to. A vault with a remote pushes every commit
  -- (non-forced); one without keeps its commits locally.
  is_default INTEGER NOT NULL DEFAULT 0 CHECK (is_default IN (0, 1))
);

CREATE TABLE wiki_grant (
  vault_id TEXT NOT NULL REFERENCES wiki_vault(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  pinned_commit TEXT,
  granted_by TEXT NOT NULL,
  path_prefixes_json TEXT NOT NULL DEFAULT '[]',
  -- The shared prefixes this project may write beside its own room; empty is a read grant and is
  -- never read as "the whole vault" (schema v66).
  write_path_prefixes_json TEXT NOT NULL DEFAULT '[]',
  PRIMARY KEY (vault_id, project_id)
);

CREATE INDEX wiki_grant_by_project ON wiki_grant(project_id);

CREATE TABLE wiki_page (
  vault_id TEXT NOT NULL REFERENCES wiki_vault(id) ON DELETE CASCADE,
  page_id TEXT NOT NULL,
  path TEXT NOT NULL,
  title TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL,
  owner TEXT NOT NULL DEFAULT '',
  scope TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('draft', 'active', 'disputed', 'deprecated')),
  search_phrases_json TEXT NOT NULL DEFAULT '[]',
  sources_json TEXT NOT NULL DEFAULT '[]',
  links_json TEXT NOT NULL DEFAULT '[]',
  locked_sections_json TEXT NOT NULL DEFAULT '[]',
  content_sha256 TEXT NOT NULL,
  commit_sha TEXT NOT NULL,
  mutation_version INTEGER NOT NULL DEFAULT 1,
  dirty INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  review_after TEXT,
  superseded_by TEXT,
  -- Frontmatter the page carries, indexed: what a round carries whole, and which projects and
  -- machines may see or run it. A NULL projects_json is "the frontmatter said nothing".
  loading TEXT NOT NULL DEFAULT 'on_demand' CHECK (loading IN ('on_demand', 'resident')),
  projects_json TEXT,
  machines_json TEXT,
  PRIMARY KEY (vault_id, page_id)
);

CREATE INDEX wiki_page_by_path ON wiki_page(vault_id, path);

CREATE TABLE wiki_commit (
  vault_id TEXT NOT NULL,
  commit_sha TEXT NOT NULL,
  parent_sha TEXT,
  at TEXT NOT NULL,
  actor_ref TEXT NOT NULL,
  origin TEXT NOT NULL,
  operation_key TEXT,
  reverts_sha TEXT,
  summary TEXT NOT NULL,
  paths_json TEXT NOT NULL DEFAULT '[]',
  PRIMARY KEY (vault_id, commit_sha)
);

CREATE INDEX wiki_commit_by_time ON wiki_commit(vault_id, at, commit_sha);

CREATE UNIQUE INDEX wiki_commit_by_operation ON wiki_commit(vault_id, operation_key) WHERE operation_key IS NOT NULL;

CREATE TABLE skill_source (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  name TEXT NOT NULL UNIQUE,
  remote_url TEXT NOT NULL,
  branch TEXT NOT NULL DEFAULT 'main',
  subpath TEXT NOT NULL DEFAULT 'skills',
  include_slugs_json TEXT NOT NULL DEFAULT '[]',
  auto_sync_interval_ms INTEGER NOT NULL DEFAULT 900000,
  enabled INTEGER NOT NULL DEFAULT 1,
  repo_path TEXT NOT NULL,
  published_commit TEXT,
  synced_slugs_json TEXT NOT NULL DEFAULT '[]',
  skipped_slugs_json TEXT NOT NULL DEFAULT '[]',
  last_checked_at TEXT,
  last_synced_at TEXT,
  sync_error TEXT
);

CREATE TABLE node_pool (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT,
  project_ids_json TEXT,
  max_nodes INTEGER CHECK (max_nodes IS NULL OR max_nodes >= 1),
  trust_local_executors_json TEXT,
  tier_defaults_json TEXT,
  token_hash TEXT,
  token_prefix TEXT,
  token_expires_at TEXT,
  provider_binding_json TEXT
);

CREATE INDEX machine_by_pool ON machine(pool_id);

CREATE INDEX task_by_pool ON task(pool_id, state);

CREATE TABLE accepted_event (
  id TEXT PRIMARY KEY,
  recipient_key TEXT NOT NULL,
  seq INTEGER NOT NULL,
  thread_key TEXT NOT NULL,
  kind TEXT NOT NULL,
  origin TEXT NOT NULL,
  root_id TEXT NOT NULL,
  cause_id TEXT,
  source_binding TEXT NOT NULL,
  external_id TEXT,
  dedup_key TEXT,
  payload_hash TEXT NOT NULL,
  pause_epoch INTEGER NOT NULL,
  constraints_json TEXT NOT NULL,
  message_id TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (recipient_key, seq),
  UNIQUE (dedup_key)
);

CREATE INDEX idx_accepted_event_message_id ON accepted_event(message_id);

CREATE INDEX idx_accepted_event_root_id ON accepted_event(root_id);

CREATE TABLE breaker_scope (
  scope_key TEXT PRIMARY KEY,
  record_json TEXT NOT NULL
);

CREATE TABLE consolidation_cursor (
  agent_key TEXT NOT NULL,
  vault_id TEXT NOT NULL,
  cursor TEXT NOT NULL,
  PRIMARY KEY (agent_key, vault_id)
);

CREATE TABLE consolidation_attempt (
  vault_id TEXT NOT NULL,
  digest TEXT NOT NULL,
  target_path TEXT NOT NULL,
  kind TEXT NOT NULL,
  status TEXT NOT NULL,
  at TEXT NOT NULL,
  PRIMARY KEY (vault_id, digest)
);

CREATE INDEX idx_push_recipient_route_created ON push(recipient_key, route_status, created_at);

CREATE UNIQUE INDEX idx_push_breaker_interrupt_once ON push(breaker_scope, breaker_epoch)
  WHERE event_type = 'breaker_opened'
    AND delivery_tier = 'interrupt'
    AND route_status IS NOT NULL
    AND route_status != 'suppressed'
    AND breaker_scope IS NOT NULL
    AND breaker_epoch IS NOT NULL;

CREATE TABLE notification_batch (
  batch_key TEXT PRIMARY KEY,
  recipient_key TEXT NOT NULL,
  window_end_at TEXT NOT NULL,
  committed_at TEXT NOT NULL,
  status TEXT NOT NULL,
  item_ids_json TEXT NOT NULL
);

CREATE TABLE compute_instance (
  resource_uid TEXT PRIMARY KEY,
  pool_id TEXT NOT NULL,
  machine_uid TEXT,
  state TEXT NOT NULL CHECK (state IN ('active', 'parked', 'destroyed', 'unknown')),
  revision INTEGER NOT NULL CHECK (revision >= 0),
  last_idle_at TEXT,
  observed_at TEXT NOT NULL,
  needs_verification INTEGER NOT NULL CHECK (needs_verification IN (0, 1)),
  verification_reason TEXT
) STRICT;

CREATE TABLE compute_operation (
  id TEXT PRIMARY KEY,
  pool_id TEXT NOT NULL,
  resource_uid TEXT NOT NULL,
  expected_revision INTEGER NOT NULL CHECK (expected_revision >= 0),
  action TEXT NOT NULL CHECK (action IN ('wake', 'sleep', 'destroy')),
  state TEXT NOT NULL CHECK (state IN ('queued', 'pending', 'confirmed', 'refused', 'cancelled', 'unknown')),
  intent_hash TEXT NOT NULL,
  provider_op_ref TEXT,
  reason TEXT,
  next_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

CREATE UNIQUE INDEX idx_compute_operation_open_resource
  ON compute_operation(resource_uid) WHERE state IN ('queued', 'pending', 'unknown');

CREATE INDEX idx_compute_instance_pool
  ON compute_instance(pool_id);

CREATE INDEX idx_compute_operation_pool_created
  ON compute_operation(pool_id, created_at, id);

CREATE TABLE config_proposal (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  action_id TEXT NOT NULL,
  domain TEXT NOT NULL CHECK (domain IN ('settings', 'dispatch', 'project', 'account', 'machine', 'pool', 'trigger', 'knowledge', 'integrations', 'appearance', 'security')),
  risk_level TEXT NOT NULL CHECK (risk_level IN ('L0', 'L1', 'L2')),
  delivery TEXT NOT NULL CHECK (delivery IN ('direct', 'approve_diff', 'action_card')),
  scope TEXT NOT NULL CHECK (scope IN ('project', 'global')),
  project_id TEXT,
  project_name TEXT,
  lead_id TEXT,
  segment_id TEXT,
  message_id TEXT,
  tool_call_id TEXT,
  proposer TEXT NOT NULL,
  origin TEXT NOT NULL CHECK (origin IN ('owner', 'internal')),
  reason TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('direct_applied', 'pending', 'applied', 'auto_applied', 'rejected', 'reverted', 'expired')),
  rollback_mode TEXT NOT NULL CHECK (rollback_mode IN ('snapshot', 'compensating', 'none')),
  input_json TEXT NOT NULL,
  before_json TEXT,
  diff_json TEXT NOT NULL DEFAULT '[]',
  config_version TEXT,
  applied_version TEXT,
  idempotency_key TEXT,
  summary TEXT NOT NULL,
  before_text TEXT NOT NULL DEFAULT '',
  after_text TEXT NOT NULL DEFAULT '',
  requires_restart INTEGER NOT NULL DEFAULT 0 CHECK (requires_restart IN (0, 1)),
  decided_at TEXT,
  decided_by TEXT,
  decision_note TEXT,
  reverted_at TEXT,
  reverted_by TEXT
) STRICT;

CREATE INDEX idx_config_proposal_status_created ON config_proposal(status, created_at DESC, id DESC);

CREATE INDEX idx_config_proposal_scope_project ON config_proposal(scope, project_id, created_at DESC);

CREATE INDEX idx_config_proposal_segment ON config_proposal(segment_id, created_at DESC) WHERE segment_id IS NOT NULL;

CREATE UNIQUE INDEX idx_config_proposal_idempotency ON config_proposal(scope, COALESCE(project_id, ''), action_id, idempotency_key) WHERE idempotency_key IS NOT NULL;

CREATE TABLE action_card (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  card_kind TEXT NOT NULL CHECK (card_kind IN ('oauth_login_claude', 'oauth_login_codex', 'machine_executor_sign_in', 'account_create_api_key', 'account_credential_rotate', 'admit_device_or_machine', 'passphrase_manage', 'manage_console_sessions', 'pool_create_with_token', 'pool_token_manage', 'inbound_key_rotate', 'wecom_secret_set', 'weixin_auth', 'github_auth', 'machine_isolation_trust', 'security_setting_change', 'destructive_delete')),
  action_id TEXT,
  scope TEXT NOT NULL CHECK (scope IN ('project', 'global')),
  project_id TEXT,
  lead_id TEXT,
  segment_id TEXT,
  message_id TEXT,
  tool_call_id TEXT,
  origin TEXT NOT NULL CHECK (origin IN ('owner', 'internal')),
  title TEXT NOT NULL,
  reason TEXT NOT NULL,
  target_key TEXT NOT NULL DEFAULT '',
  params_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL CHECK (status IN ('open', 'in_progress', 'completed', 'cancelled', 'expired')),
  ticket_hash TEXT,
  ticket_expires_at TEXT,
  bound_session_id TEXT,
  flow_session_id TEXT,
  completed_at TEXT,
  completed_by TEXT,
  receipt_summary TEXT,
  receipt_message_id TEXT
) STRICT;

CREATE INDEX idx_action_card_status_expires ON action_card(status, expires_at);

CREATE INDEX idx_action_card_project_status ON action_card(project_id, status, created_at DESC);

CREATE INDEX idx_action_card_segment ON action_card(segment_id, created_at DESC) WHERE segment_id IS NOT NULL;

CREATE UNIQUE INDEX idx_action_card_active_dedupe ON action_card(card_kind, target_key, COALESCE(project_id, '')) WHERE status IN ('open', 'in_progress');

CREATE TABLE perf_task_state (
  event_seq INTEGER PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES task(id) ON DELETE CASCADE,
  at TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('draft', 'queued', 'running', 'stopping', 'ready', 'done', 'held', 'waiting_person', 'waiting_timer', 'needs_verification', 'abandoned')),
  revision INTEGER NOT NULL
);

CREATE TABLE perf_lead_poll (
  project_id TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  minute_ms INTEGER NOT NULL CHECK (typeof(minute_ms) = 'integer' AND minute_ms % 60000 = 0),
  outcome TEXT NOT NULL CHECK (outcome IN ('running', 'completed', 'failed', 'interrupted', 'missing', 'timeout', 'away', 'refused', 'invalid_response', 'other', 'preflight_disconnected')),
  n INTEGER NOT NULL CHECK (typeof(n) = 'integer' AND n > 0),
  total_ms INTEGER NOT NULL CHECK (typeof(total_ms) = 'integer' AND total_ms >= 0),
  PRIMARY KEY(project_id, minute_ms, outcome)
);

CREATE INDEX perf_task_state_by_task_at ON perf_task_state(task_id, at, event_seq);

CREATE INDEX perf_lead_poll_by_minute ON perf_lead_poll(minute_ms, project_id);

CREATE INDEX perf_run_by_task_created ON run(task_id, created_at);

CREATE INDEX perf_run_by_ended_task ON run(ended_at, task_id);

CREATE INDEX perf_change_by_action_at ON change(action, at, run_id);

CREATE INDEX perf_task_by_parent ON task(parent_id);

CREATE INDEX run_by_machine_state ON run(machine_id, state, exit_kind);

CREATE INDEX run_by_machine_activity ON run(machine_id, ended_at, started_at, created_at);

CREATE INDEX run_by_task_machine ON run(task_id, machine_id) WHERE machine_id IS NOT NULL;

CREATE INDEX run_by_task_resumable ON run(task_id, state, session_ref, exit_kind);

CREATE INDEX task_review_binding ON task(json_extract(review_of_json, '$.task_id'), json_extract(review_of_json, '$.run_id'))
  WHERE json_valid(review_of_json);

CREATE INDEX run_by_task_executor_views ON run(task_id, id, CASE WHEN json_valid(snapshot_json) THEN json_extract(snapshot_json, '$.executor') END, CASE WHEN json_valid(snapshot_json) THEN CASE
  WHEN json_type(snapshot_json, '$.executor') = 'text' THEN json_extract(snapshot_json, '$.executor')
  WHEN json_type(snapshot_json, '$.login.executor') = 'text' THEN json_extract(snapshot_json, '$.login.executor')
  END END);

CREATE INDEX run_model_inputs ON run(id, CASE WHEN json_valid(snapshot_json) THEN CASE
  WHEN json_type(snapshot_json, '$.executor') = 'text' THEN json_extract(snapshot_json, '$.executor')
  WHEN json_type(snapshot_json, '$.login.executor') = 'text' THEN json_extract(snapshot_json, '$.login.executor')
  END END, CASE WHEN json_valid(snapshot_json) AND json_type(snapshot_json, '$.tier_model') = 'text'
  THEN json_extract(snapshot_json, '$.tier_model') END, CASE WHEN json_valid(snapshot_json) AND json_extract(snapshot_json, '$.tier_value.kind') = 'content'
  AND json_type(snapshot_json, '$.tier_value.text') = 'text' THEN json_extract(snapshot_json, '$.tier_value.text') END);

CREATE INDEX run_by_task_summary ON run(task_id, id, created_at, started_at, ended_at, state, exit_kind, login_id, login_name, machine_id, host);

CREATE INDEX run_active_by_login ON run(login_id, state) WHERE state != 'ended';

CREATE INDEX change_by_task_seq ON change(task_id, seq, at) WHERE task_id IS NOT NULL;

CREATE INDEX change_by_message_seq ON change(message_id, seq) WHERE message_id IS NOT NULL;

CREATE INDEX change_by_run_action_seq ON change(run_id, action, seq) WHERE run_id IS NOT NULL;

CREATE INDEX router_call_by_project ON router_call(project_id, id);

CREATE TRIGGER perf_task_state_insert AFTER INSERT ON task
BEGIN
  INSERT INTO perf_task_state (task_id, at, state, revision) VALUES (NEW.id, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), NEW.state, NEW.revision);
END;

CREATE TRIGGER perf_task_state_update AFTER UPDATE OF state, revision ON task
WHEN NEW.state IS NOT OLD.state OR NEW.revision IS NOT OLD.revision
BEGIN
  INSERT INTO perf_task_state (task_id, at, state, revision) VALUES (NEW.id, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), NEW.state, NEW.revision);
END;
