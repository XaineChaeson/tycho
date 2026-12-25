import type { DatabaseSync } from 'node:sqlite'
import { Fault } from '../contracts/errors.ts'

export const HOST_SCHEMA_VERSION = 1
export const NODE_SCHEMA_VERSION = 1
export const OPS_SCHEMA_VERSION = 1

const HOST_DDL_V1 = `
  CREATE TABLE IF NOT EXISTS projects (
    id TEXT PRIMARY KEY,
    parent_id TEXT,
    name TEXT NOT NULL,
    sort_order REAL,
    icon TEXT,
    group_name TEXT,
    note TEXT,
    node TEXT,
    driver TEXT,
    cwd TEXT,
    archived INTEGER,
    mcp INTEGER,
    chat INTEGER,
    machines_json TEXT,
    contacts_json TEXT,
    settings_json TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_projects_parent ON projects(parent_id);

  CREATE TABLE IF NOT EXISTS machines (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    user_name TEXT,
    online INTEGER NOT NULL DEFAULT 0,
    platform TEXT NOT NULL DEFAULT '',
    drivers_json TEXT NOT NULL DEFAULT '[]',
    folders_json TEXT NOT NULL DEFAULT '[]'
  );

  CREATE TABLE IF NOT EXISTS topics (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    from_topic_id TEXT,
    revision INTEGER,
    name TEXT NOT NULL,
    node TEXT NOT NULL DEFAULT '',
    driver TEXT NOT NULL DEFAULT '',
    cwd TEXT NOT NULL DEFAULT '',
    thread TEXT,
    settings_json TEXT NOT NULL DEFAULT '{}',
    updated INTEGER NOT NULL,
    archived INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_topics_project ON topics(project_id);
  CREATE UNIQUE INDEX IF NOT EXISTS idx_topics_native_binding
    ON topics(node, driver, thread)
    WHERE thread IS NOT NULL;

  CREATE TABLE IF NOT EXISTS events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    topic_id TEXT,
    time INTEGER NOT NULL,
    event_type TEXT,
    event_id TEXT,
    turn_id TEXT,
    request_id TEXT,
    state TEXT,
    text_body TEXT,
    data_json TEXT,
    source TEXT UNIQUE
  );
  CREATE INDEX IF NOT EXISTS idx_events_topic_seq ON events(topic_id, seq);
  CREATE INDEX IF NOT EXISTS idx_events_type_seq ON events(event_type, seq);
  CREATE INDEX IF NOT EXISTS idx_events_topic_request
    ON events(topic_id, request_id)
    WHERE request_id IS NOT NULL;
  CREATE INDEX IF NOT EXISTS idx_events_event_id
    ON events(event_id)
    WHERE event_id IS NOT NULL;

  CREATE VIRTUAL TABLE IF NOT EXISTS events_fts USING fts5(
    text_body,
    content='events',
    content_rowid='seq',
    tokenize='trigram'
  );
  CREATE TRIGGER IF NOT EXISTS events_fts_ai AFTER INSERT ON events
    WHEN NEW.event_type IN ('user', 'answer') AND NEW.text_body IS NOT NULL
  BEGIN
    INSERT INTO events_fts(rowid, text_body) VALUES (NEW.seq, NEW.text_body);
  END;
  CREATE TRIGGER IF NOT EXISTS events_fts_ad AFTER DELETE ON events
    WHEN OLD.event_type IN ('user', 'answer') AND OLD.text_body IS NOT NULL
  BEGIN
    INSERT INTO events_fts(events_fts, rowid, text_body) VALUES ('delete', OLD.seq, OLD.text_body);
  END;
  CREATE TRIGGER IF NOT EXISTS events_fts_au_del AFTER UPDATE OF event_type, text_body ON events
    WHEN OLD.event_type IN ('user', 'answer') AND OLD.text_body IS NOT NULL
  BEGIN
    INSERT INTO events_fts(events_fts, rowid, text_body) VALUES ('delete', OLD.seq, OLD.text_body);
  END;
  CREATE TRIGGER IF NOT EXISTS events_fts_au_ins AFTER UPDATE OF event_type, text_body ON events
    WHEN NEW.event_type IN ('user', 'answer') AND NEW.text_body IS NOT NULL
  BEGIN
    INSERT INTO events_fts(rowid, text_body) VALUES (NEW.seq, NEW.text_body);
  END;

  CREATE TABLE IF NOT EXISTS receipts (
    id TEXT PRIMARY KEY,
    topic_id TEXT NOT NULL,
    digest TEXT,
    state TEXT NOT NULL,
    at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_receipts_topic ON receipts(topic_id);

  CREATE TABLE IF NOT EXISTS outbox (
    id TEXT PRIMARY KEY,
    node_id TEXT NOT NULL,
    topic_id TEXT NOT NULL,
    op TEXT NOT NULL,
    job_json TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_outbox_node ON outbox(node_id);

  CREATE TABLE IF NOT EXISTS inflight (
    id TEXT PRIMARY KEY,
    topic_id TEXT NOT NULL,
    node_id TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_inflight_topic ON inflight(topic_id);

  CREATE TABLE IF NOT EXISTS pending_requests (
    topic_id TEXT NOT NULL,
    request_id TEXT NOT NULL,
    turn_id TEXT,
    choices_json TEXT,
    PRIMARY KEY (topic_id, request_id)
  );
  CREATE INDEX IF NOT EXISTS idx_pending_topic ON pending_requests(topic_id);

  CREATE TABLE IF NOT EXISTS files (
    path TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    name TEXT NOT NULL,
    size INTEGER NOT NULL,
    mime TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_files_project ON files(project_id);

  CREATE TABLE IF NOT EXISTS browser_sessions (
    id TEXT PRIMARY KEY,
    expires INTEGER NOT NULL,
    device TEXT NOT NULL DEFAULT ''
  );
  CREATE INDEX IF NOT EXISTS idx_browser_sessions_expires ON browser_sessions(expires);

  CREATE TABLE IF NOT EXISTS scopes (
    token_hash TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    topic_id TEXT,
    node_id TEXT,
    actor TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_scopes_project ON scopes(project_id);

  CREATE TABLE IF NOT EXISTS login_attempts (
    id TEXT PRIMARY KEY,
    node_id TEXT NOT NULL,
    browser_id TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS work_items (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    topic_id TEXT,
    name TEXT NOT NULL,
    state TEXT NOT NULL,
    version INTEGER NOT NULL,
    at INTEGER NOT NULL,
    holder TEXT,
    notes_json TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_work_items_project ON work_items(project_id);
  CREATE INDEX IF NOT EXISTS idx_work_items_topic ON work_items(topic_id);

  CREATE TABLE IF NOT EXISTS schedule_rules (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    work_id TEXT,
    topic_id TEXT,
    title TEXT NOT NULL,
    text TEXT NOT NULL,
    mode TEXT,
    binding TEXT NOT NULL DEFAULT '',
    next_at INTEGER,
    cron TEXT,
    tz TEXT NOT NULL,
    missed TEXT NOT NULL,
    enabled INTEGER NOT NULL,
    error TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_schedule_rules_project ON schedule_rules(project_id);
  CREATE INDEX IF NOT EXISTS idx_schedule_rules_due ON schedule_rules(enabled, next_at);

  CREATE TABLE IF NOT EXISTS schedule_fires (
    id TEXT PRIMARY KEY,
    rule_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    topic_id TEXT,
    at INTEGER NOT NULL,
    status TEXT NOT NULL,
    result TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_schedule_fires_project ON schedule_fires(project_id);
  CREATE INDEX IF NOT EXISTS idx_schedule_fires_rule ON schedule_fires(rule_id);

  CREATE TABLE IF NOT EXISTS proposals (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    actor TEXT NOT NULL,
    origin TEXT NOT NULL,
    at INTEGER NOT NULL,
    state TEXT NOT NULL,
    action TEXT NOT NULL,
    reason TEXT NOT NULL,
    idempotency_key TEXT,
    params_json TEXT NOT NULL,
    base_snapshot TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_proposals_project_state ON proposals(project_id, state);
  CREATE INDEX IF NOT EXISTS idx_proposals_state ON proposals(state);

  CREATE TABLE IF NOT EXISTS mail_messages (
    id TEXT PRIMARY KEY,
    from_project_id TEXT NOT NULL,
    to_project_id TEXT NOT NULL,
    text TEXT NOT NULL,
    at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_mail_to_project ON mail_messages(to_project_id);

  CREATE TABLE IF NOT EXISTS accounts (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    adapter TEXT NOT NULL,
    identity TEXT,
    name TEXT NOT NULL,
    nodes_json TEXT,
    updated TEXT,
    data_json TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_accounts_kind ON accounts(kind);

  CREATE TABLE IF NOT EXISTS account_usage (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    node_id TEXT NOT NULL,
    driver_id TEXT NOT NULL,
    turns INTEGER NOT NULL,
    billed INTEGER NOT NULL,
    input_tokens INTEGER NOT NULL,
    output_tokens INTEGER NOT NULL,
    cached_tokens INTEGER NOT NULL,
    written_tokens INTEGER NOT NULL,
    cost REAL NOT NULL,
    priced INTEGER NOT NULL,
    duration_ms INTEGER NOT NULL,
    durations INTEGER NOT NULL,
    failed INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_account_usage_project ON account_usage(project_id);

  CREATE TABLE IF NOT EXISTS operations (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    request_id TEXT NOT NULL,
    actor TEXT NOT NULL,
    origin_json TEXT NOT NULL,
    action_json TEXT NOT NULL,
    state TEXT NOT NULL,
    at INTEGER NOT NULL,
    decided INTEGER,
    result_json TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_operations_project ON operations(project_id);
  CREATE INDEX IF NOT EXISTS idx_operations_state ON operations(state);

  CREATE TABLE IF NOT EXISTS captures (
    id TEXT PRIMARY KEY,
    topic_id TEXT NOT NULL,
    snapshot_id TEXT NOT NULL,
    scope_stamp TEXT NOT NULL,
    owner TEXT NOT NULL,
    expires INTEGER NOT NULL,
    snapshot_json TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_captures_expires ON captures(expires);

  CREATE TABLE IF NOT EXISTS transfers (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    topic_id TEXT NOT NULL,
    snapshot_id TEXT NOT NULL,
    node_id TEXT NOT NULL,
    cwd TEXT NOT NULL,
    state TEXT NOT NULL,
    target_topic_id TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_transfers_project ON transfers(project_id);
  CREATE INDEX IF NOT EXISTS idx_transfers_state ON transfers(state);

  CREATE TABLE IF NOT EXISTS wiki_vaults (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    branch TEXT NOT NULL,
    remote TEXT,
    projects_json TEXT NOT NULL,
    write_prefixes_json TEXT
  );

  CREATE TABLE IF NOT EXISTS skill_sources (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    remote TEXT NOT NULL,
    branch TEXT NOT NULL,
    subpath TEXT NOT NULL,
    commit_sha TEXT NOT NULL,
    updated INTEGER NOT NULL,
    skills_json TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS skill_grants (
    id TEXT PRIMARY KEY,
    source_id TEXT NOT NULL,
    slug TEXT NOT NULL,
    revision TEXT NOT NULL,
    machines_json TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_skill_grants_source ON skill_grants(source_id);

  CREATE TABLE IF NOT EXISTS im_channels (
    id TEXT PRIMARY KEY,
    data_json TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS im_bindings (
    id TEXT PRIMARY KEY,
    topic_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    bot TEXT NOT NULL,
    chat TEXT NOT NULL,
    actor TEXT NOT NULL,
    is_group INTEGER NOT NULL,
    channel TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_im_bindings_topic ON im_bindings(topic_id);

  CREATE TABLE IF NOT EXISTS im_sources (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    topic_id TEXT NOT NULL,
    binding_id TEXT,
    name TEXT NOT NULL,
    kind TEXT NOT NULL,
    mode TEXT NOT NULL,
    file_path TEXT NOT NULL,
    repo TEXT,
    instruction TEXT,
    reply INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_im_sources_binding ON im_sources(binding_id);

  CREATE TABLE IF NOT EXISTS im_fires (
    id TEXT PRIMARY KEY,
    source_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    topic_id TEXT NOT NULL,
    code TEXT,
    event_id TEXT NOT NULL,
    digest TEXT NOT NULL,
    at INTEGER NOT NULL,
    run_id TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_im_fires_source ON im_fires(source_id);

  CREATE TABLE IF NOT EXISTS im_outbox (
    id TEXT PRIMARY KEY,
    state TEXT NOT NULL,
    binding_id TEXT NOT NULL,
    at INTEGER NOT NULL,
    text TEXT NOT NULL,
    reply_id TEXT,
    code TEXT,
    menu_owner TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_im_outbox_state ON im_outbox(state);
  CREATE INDEX IF NOT EXISTS idx_im_outbox_code ON im_outbox(code) WHERE code IS NOT NULL;

  CREATE TABLE IF NOT EXISTS im_notices (
    code TEXT PRIMARY KEY,
    topic_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    binding_id TEXT NOT NULL,
    alert_id TEXT NOT NULL,
    at INTEGER NOT NULL,
    text TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_im_notices_topic ON im_notices(topic_id);

  CREATE TABLE IF NOT EXISTS im_ids (
    alert_id TEXT PRIMARY KEY,
    notice_code TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS im_replies (
    id TEXT PRIMARY KEY,
    topic_id TEXT NOT NULL,
    binding_id TEXT NOT NULL,
    req_id TEXT NOT NULL,
    channel TEXT NOT NULL,
    actor TEXT NOT NULL,
    external_id TEXT NOT NULL,
    at INTEGER NOT NULL,
    alert_id TEXT,
    answer TEXT,
    complete INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_im_replies_topic ON im_replies(topic_id);

  CREATE TABLE IF NOT EXISTS im_quotes (
    key TEXT PRIMARY KEY,
    notice_code TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS im_seen (
    id TEXT PRIMARY KEY,
    seen_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS im_desks (
    owner TEXT PRIMARY KEY,
    data_json TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS meta_kv (
    namespace TEXT NOT NULL,
    key TEXT NOT NULL,
    scope TEXT NOT NULL DEFAULT '',
    value_json TEXT NOT NULL,
    PRIMARY KEY (namespace, key)
  );
  CREATE INDEX IF NOT EXISTS idx_meta_kv_scope ON meta_kv(namespace, scope);
`

const NODE_DDL_V1 = `
  CREATE TABLE IF NOT EXISTS out_events (
    id TEXT PRIMARY KEY,
    topic_id TEXT NOT NULL,
    event_json TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS seen_jobs (
    id TEXT PRIMARY KEY,
    seen_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS active_work (
    id TEXT PRIMARY KEY,
    topic_id TEXT NOT NULL,
    phase TEXT NOT NULL,
    job_json TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_active_work_topic ON active_work(topic_id, phase);

  CREATE TABLE IF NOT EXISTS prepared_folders (
    path TEXT PRIMARY KEY,
    parent_path TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS topic_threads (
    topic_id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL
  );
`

const OPS_DDL_V1 = `
  CREATE TABLE IF NOT EXISTS op_receipts (
    id TEXT PRIMARY KEY,
    digest TEXT NOT NULL,
    state TEXT NOT NULL,
    result_json TEXT NOT NULL,
    at INTEGER NOT NULL
  );
`

function applyVersionedSchema(db: DatabaseSync, targetVersion: number, ddlV1: string): void {
  db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;')
  const row = db.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined
  const currentVersion = Number(row?.user_version ?? 0)
  if (currentVersion === 0) {
    db.exec('BEGIN IMMEDIATE')
    try {
      db.exec(ddlV1)
      db.exec(`PRAGMA user_version = ${targetVersion}`)
      db.exec('COMMIT')
    } catch (err) {
      db.exec('ROLLBACK')
      throw err
    }
    return
  }
  if (currentVersion > targetVersion) {
    throw new Fault(
      `Unsupported SQLite schema version ${currentVersion} (supported <= ${targetVersion})`,
      500,
      'SCHEMA_VERSION_UNSUPPORTED',
    )
  }
}

export function initHostSchema(db: DatabaseSync): void {
  applyVersionedSchema(db, HOST_SCHEMA_VERSION, HOST_DDL_V1)
}

export function initNodeSchema(db: DatabaseSync): void {
  applyVersionedSchema(db, NODE_SCHEMA_VERSION, NODE_DDL_V1)
}

export function initOpsSchema(db: DatabaseSync): void {
  applyVersionedSchema(db, OPS_SCHEMA_VERSION, OPS_DDL_V1)
}
