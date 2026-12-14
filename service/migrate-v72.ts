// The same append-only DDL runs on fresh and upgraded files inside db.ts's transaction.
import type { DatabaseSync } from 'node:sqlite';

export const V72_NEW_TABLES = ['desktop_client', 'machine_replacement_plan'] as const;

export const V72_DDL = `
ALTER TABLE task ADD COLUMN machine_uid TEXT CHECK(machine_uid IS NULL OR machine_id IS NOT NULL);
ALTER TABLE task ADD COLUMN origin_message_id TEXT;
ALTER TABLE task ADD COLUMN model_selection_json TEXT;
ALTER TABLE task ADD COLUMN model_selection_version INTEGER NOT NULL DEFAULT 0 CHECK(model_selection_version >= 0);
ALTER TABLE task ADD COLUMN pending_round_json TEXT;
ALTER TABLE task ADD COLUMN recovery_json TEXT;
ALTER TABLE task ADD COLUMN recovery_consumed_epoch INTEGER;
ALTER TABLE input ADD COLUMN kind TEXT NOT NULL DEFAULT 'followup';
ALTER TABLE input ADD COLUMN worker_model_json TEXT;
ALTER TABLE input ADD COLUMN origin_json TEXT;
ALTER TABLE message ADD COLUMN origin_json TEXT;
ALTER TABLE message ADD COLUMN router_model_json TEXT;
ALTER TABLE message ADD COLUMN attempt_seq INTEGER NOT NULL DEFAULT 0 CHECK(attempt_seq >= 0);
ALTER TABLE router_segment ADD COLUMN model_selection_version INTEGER NOT NULL DEFAULT 0 CHECK(model_selection_version >= 0);
CREATE INDEX task_by_registration ON task(machine_uid) WHERE machine_uid IS NOT NULL;

CREATE TABLE desktop_client (
  install_id TEXT PRIMARY KEY NOT NULL,
  host_id TEXT NOT NULL,
  public_key TEXT NOT NULL,
  name TEXT NOT NULL,
  platform TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_seen_at TEXT,
  execution_opt_in INTEGER NOT NULL DEFAULT 0 CHECK(execution_opt_in IN (0,1)),
  machine_uid TEXT,
  node_id TEXT,
  revoked_at TEXT,
  CHECK ((machine_uid IS NULL) = (node_id IS NULL)),
  CHECK (machine_uid IS NULL OR execution_opt_in = 1),
  UNIQUE(host_id, public_key)
);
CREATE TRIGGER desktop_no_rebind BEFORE UPDATE ON desktop_client
WHEN OLD.revoked_at IS NOT NULL OR NEW.install_id != OLD.install_id
  OR NEW.public_key != OLD.public_key OR NEW.host_id != OLD.host_id
BEGIN SELECT RAISE(ABORT, 'DEVICE_REVOKED'); END;

CREATE TABLE machine_replacement_plan (
  plan_id TEXT PRIMARY KEY NOT NULL,
  actor_id TEXT NOT NULL,
  scope_hash TEXT NOT NULL,
  decision_json TEXT NOT NULL CHECK(json_valid(decision_json)),
  decision_hash TEXT NOT NULL,
  state_fingerprint TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  idempotency_key TEXT UNIQUE,
  result_json TEXT CHECK(result_json IS NULL OR json_valid(result_json)),
  committed_at TEXT,
  CHECK ((idempotency_key IS NULL) = (committed_at IS NULL)),
  CHECK ((result_json IS NULL) = (committed_at IS NULL))
);
`;

export function applyV72Migration(db: DatabaseSync): void {
  if (!db.isTransaction || db.prepare("SELECT value_json FROM setting WHERE key='schema_version'").get()?.value_json !== '71') {
    throw new Error('只能在 v71 升级事务内追加账本字段');
  }
  db.exec(V72_DDL);
  // The old pin was a reusable name. Only an independent, matching folder registration
  // can identify it. A previous Run, including one still running, owns only its own pin.
  db.exec(`
    UPDATE task SET machine_uid = (
      SELECT uid FROM machine WHERE id=task.machine_id AND uid=json_extract(task.source_json,'$.pinned.machine_uid')
        AND left_at IS NULL AND destroyed_at IS NULL AND ephemeral=0 AND pool_id IS NULL
    ) WHERE machine_id IS NOT NULL AND CASE WHEN json_valid(source_json)
      THEN json_extract(source_json,'$.pinned.kind')='folder' END;

    WITH choices AS MATERIALIZED (
      SELECT task_id, count(*) AS version, max(seq) AS last FROM change
      WHERE action='task.model' GROUP BY task_id
    )
    UPDATE task SET model_selection_version=choices.version,
      model_selection_json=json_extract(c.detail_json,'$.selection')
    FROM choices JOIN change c ON c.seq=choices.last WHERE task.id=choices.task_id;

    WITH accepted AS MATERIALIZED (
      SELECT task_id,json_extract(detail_json,'$.input_id') AS input_id,max(seq) AS last
      FROM change WHERE action IN ('task.continue','task.rework','input.add') AND json_valid(detail_json)
      GROUP BY task_id,input_id
    )
    UPDATE input SET worker_model_json=json_extract(c.detail_json,'$.worker_model'),
      kind=CASE c.action WHEN 'task.rework' THEN 'rework' WHEN 'task.continue' THEN 'continue' ELSE 'followup' END
    FROM accepted JOIN change c ON c.seq=accepted.last
    WHERE input.id=accepted.input_id AND input.task_id=accepted.task_id;

    WITH received AS MATERIALIZED (
      SELECT json_extract(detail_json,'$.message_id') AS mid,max(seq) AS last
      FROM change WHERE action IN ('message.receive','message.assign') AND json_valid(detail_json)
      GROUP BY mid
    )
    UPDATE message SET router_model_json=json_extract(c.detail_json,'$.router_model')
    FROM received JOIN change c ON c.seq=received.last WHERE message.id=received.mid
      AND message.project_id=json_extract(c.detail_json,'$.project_id') AND c.at>=message.created_at;
  `);
}
