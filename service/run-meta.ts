// What a round is filed under, parsed once from its snapshot: the narrow metadata the hot read
// paths project — the usage report and its names, the Router's material of resumable rounds.
//
// Every value read here used to come from `json_extract(run.snapshot_json, ...)` inside those
// queries, which made them read the snapshot's overflow pages (the recorded input of a round is
// routinely 100 KB - 1 MB). The columns hold what those expressions returned, and a read path
// that switches from the snapshot to a column changes where the bytes come from and nothing else:
//
//   role_id   `json_extract($, '$.role.id')`      (pre-v60 snapshots carry the historical role)
//   role_name `json_extract($, '$.role.name')`
//   tier      `json_extract($, '$.tier')`
//   executor  `COALESCE(json_extract($, '$.executor'), json_extract($, '$.login.executor'))`
//
// "Nothing else" includes the storage class, which is why the columns are declared with no type
// affinity (service/db.ts, the v64 -> v65 step): SQLite answers `json_extract` with the JSON
// value's own class — a string as TEXT, a number as INTEGER or REAL, `true`/`false` as 1/0, JSON
// null and a missing path as SQL NULL, an object or array as its JSON text — and an untyped
// column stores that class back unchanged. The usage report prints these values, so a value that
// changed class would change the report. tests/usage-report-equivalence.test.ts and
// tests/migration-v65.test.ts check all of this against SQLite's own `json_extract`, shape by
// shape.
//
// One parse, two callers: the write entry (service/ledger.ts, createRun / rehostRun /
// the legacy-placement repair) hands the snapshot it is about to store, and the v64 -> v65
// backfill (service/db.ts) hands the text it read back. There is deliberately no second
// implementation to drift: the upgrade and the write path cannot disagree.


export interface RunMeta {
  role_id: string | number | null;
  role_name: string | number | null;
  tier: string | number | null;
  executor: string | number | null;
}

// The metadata of a snapshot that records none of it — including one that is not a JSON object
// at all, where every `json_extract` above is NULL.
const ABSENT: RunMeta = { role_id: null, role_name: null, tier: null, executor: null };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// One value as `json_extract` hands it back. `undefined` is a path that is not there; JSON null
// arrives as `null`; both are SQL NULL.
function scalar(value: unknown): string | number | null {
  if (typeof value === 'string' || typeof value === 'number') return value;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (value === null || value === undefined) return null;
  return JSON.stringify(value);
}

// A path step lands on a member of an object or on nothing: `json_extract('{"role":"review"}',
// '$.role.id')` and `json_extract('{"role":[1]}', '$.role.id')` are both NULL.
function member(container: unknown, key: string): unknown {
  return isRecord(container) ? container[key] : undefined;
}

export function runMetaOfSnapshot(snapshot: unknown): RunMeta {
  if (!isRecord(snapshot)) return ABSENT;
  const own = scalar(member(snapshot, 'executor'));
  return {
    role_id: scalar(member(member(snapshot, 'role'), 'id')),
    role_name: scalar(member(member(snapshot, 'role'), 'name')),
    tier: scalar(member(snapshot, 'tier')),
    // The login's executor stands in only where the round's own is NULL, exactly as COALESCE
    // reads it: an empty string is a recorded value and does not fall through.
    executor: own ?? scalar(member(member(snapshot, 'login'), 'executor')),
  };
}

// The snapshot as the ledger stored it. Malformed JSON is not an error here: the round keeps the
// input that was recorded for it and reads as unknown metadata. A read path that used to fail
// its whole report over one corrupt row now leaves that row's dimensions empty and answers for
// the rest (rule of repair; the row is still visible in the ledger).
export function runMetaOfSnapshotJson(snapshotJson: string): RunMeta {
  try {
    return runMetaOfSnapshot(JSON.parse(snapshotJson));
  } catch {
    return ABSENT;
  }
}

// Older cards used SQLite's top-level scalar, while reviews accepted only a string and
// fell back to the login. The usage column deliberately coalesces different values.
// Store these two historical projections in one covering index, including on older ledgers.
export const CARD_EXECUTOR_SQL = "CASE WHEN json_valid(snapshot_json) THEN json_extract(snapshot_json, '$.executor') END";
export const REVIEW_EXECUTOR_SQL = `CASE WHEN json_valid(snapshot_json) THEN CASE
  WHEN json_type(snapshot_json, '$.executor') = 'text' THEN json_extract(snapshot_json, '$.executor')
  WHEN json_type(snapshot_json, '$.login.executor') = 'text' THEN json_extract(snapshot_json, '$.login.executor')
  END END`;

// Materialize only the frozen fields the adapter needs, including on ledgers predating the index.
export const TIER_MODEL_SQL = `CASE WHEN json_valid(snapshot_json) AND json_type(snapshot_json, '$.tier_model') = 'text'
  THEN json_extract(snapshot_json, '$.tier_model') END`;
export const TIER_TEXT_SQL = `CASE WHEN json_valid(snapshot_json) AND json_extract(snapshot_json, '$.tier_value.kind') = 'content'
  AND json_type(snapshot_json, '$.tier_value.text') = 'text' THEN json_extract(snapshot_json, '$.tier_value.text') END`;
export const MODEL_INPUT_INDEX = 'run_model_inputs';
export const RUN_VIEW_INDEXES = {
  run_by_task_executor_views: `task_id, id, ${CARD_EXECUTOR_SQL}, ${REVIEW_EXECUTOR_SQL}`,
  [MODEL_INPUT_INDEX]: `id, ${REVIEW_EXECUTOR_SQL}, ${TIER_MODEL_SQL}, ${TIER_TEXT_SQL}`,
};
