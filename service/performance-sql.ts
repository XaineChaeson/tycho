// Metrics use the authorized scope and one snapshot. Only aggregate rows cross the worker boundary.
export const MAX_LATENCY_GROUPS = 256;

const scope = (a: string) => `(:p IS NULL OR ${a}.project_id = :p)`;
// A Task that is neither a review nor a merge round. Knowledge system Tasks used to be excluded
// here too; v61 dropped `task.knowledge_json` and the pipeline it named.
const ordinary = (a: string) => `${a}.review_of_json IS NULL AND ${a}.landing_json IS NULL`;
const timestamp = (col: string) => `(strftime('%Y-%m-%dT%H:%M:%fZ', ${col}, '+0 seconds') IS ${col} AND ${col} IS NOT NULL)`;
const window = (col: string) => `${col} >= :f AND ${col} < :e AND ${timestamp(col)}`;
const json = (col: string) => `CASE WHEN json_valid(${col}) THEN ${col} END`;
const object = (col: string) => `(json_type(${json(col)}) IS 'object')`;
const runTiming = (a: string) => `${timestamp(`${a}.created_at`)}
  AND (${a}.started_at IS NULL OR (${timestamp(`${a}.started_at`)} AND ${a}.started_at >= ${a}.created_at))
  AND (${a}.ended_at IS NULL OR (${timestamp(`${a}.ended_at`)} AND ${a}.ended_at >= coalesce(${a}.started_at,${a}.created_at)))`;
const ms = (lo: string, hi: string) => `CAST(round((julianday(${hi})-julianday(${lo}))*86400000) AS INTEGER)`;

export const fragmentationSql = `
WITH RECURSIVE work(root,id,project_id) AS (
  SELECT t.id,t.id,t.project_id FROM task t WHERE t.parent_id IS NULL AND ${scope('t')}
    AND ${window('t.created_at')} AND ${ordinary('t')} AND perf_check()
  UNION
  SELECT w.root,t.id,w.project_id FROM work w JOIN task t ON t.parent_id=w.id
    WHERE t.project_id IS w.project_id AND t.created_at<:e AND ${timestamp('t.created_at')} AND perf_check()
), ordinary_work AS (
  SELECT w.root,w.id FROM work w JOIN task t ON t.id=w.id WHERE ${ordinary('t')}
), trees AS (
  SELECT root,count(*) AS tasks FROM ordinary_work GROUP BY root
), runs AS (
  SELECT count(*) AS n FROM ordinary_work w JOIN run r ON r.task_id=w.id
    WHERE r.created_at<:e AND ${runTiming('r')} AND perf_check()
)
SELECT count(*) AS roots,coalesce(sum(tasks),0) AS tasks,(SELECT n FROM runs) AS runs,
  count(*) FILTER (WHERE tasks>1) AS split FROM trees`;

export const messagesSql = `
WITH messages AS (
  SELECT count(*) AS n FROM message m WHERE m.direction='in'
    AND m.channel IN ('console','wecom','weixin') AND ${scope('m')} AND ${window('m.at')} AND perf_check()
), direct AS (
  SELECT DISTINCT c.message_id,c.task_id FROM change c
  JOIN message m ON m.id=c.message_id JOIN task t ON t.id=c.task_id AND t.project_id IS m.project_id
  WHERE c.action='task.create' AND c.at<:e AND ${timestamp('c.at')}
    AND m.direction='in' AND m.channel IN ('console','wecom','weixin') AND ${scope('m')} AND ${window('m.at')}
    AND ${ordinary('t')} AND t.created_at<:e AND ${timestamp('t.created_at')} AND perf_check()
)
SELECT n AS messages,(SELECT count(*) FROM direct) AS direct_tasks FROM messages`;

const validError = `(r.error_json IS NULL OR (${object('r.error_json')}
    AND (json_type(${json('r.error_json')}, '$.resume_failed') IS NULL
    OR json_type(${json('r.error_json')}, '$.resume_failed') IN ('true','false'))))`;
const askedType = `json_type(${json('r.snapshot_json')}, '$.session_ref')`;
const validReuse = `${object('r.snapshot_json')} AND ${validError}
  AND (${askedType} IS NULL OR ${askedType} IN ('text','null'))`;

export const reuseSql = `
WITH ranked AS (
  SELECT r.rowid AS rid,r.state,r.started_at,r.ended_at,
    count(r.started_at) OVER (PARTITION BY r.task_id ORDER BY r.created_at,r.rowid
      ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS prior_starts
  FROM run r JOIN task t ON t.id=r.task_id
  WHERE ${scope('t')} AND ${ordinary('t')} AND r.created_at<:e AND ${runTiming('r')} AND perf_check()
), sample AS MATERIALIZED (
  SELECT r.session_ref,(${validReuse}) AS valid,
    json_extract(${json('r.snapshot_json')}, '$.session_ref') AS asked,
    json_type(${json('r.error_json')}, '$.resume_failed') IS 'true' AS bad
  FROM ranked x JOIN run r ON r.rowid=x.rid
  WHERE x.state='ended' AND x.started_at IS NOT NULL AND x.prior_starts>0 AND x.ended_at>=:f AND x.ended_at<:e AND perf_check()
), attempts AS (
  SELECT *,valid AND typeof(asked)='text' AND length(trim(asked))>0 AS attempted FROM sample
)
SELECT count(*) AS opportunities,count(*) FILTER (WHERE NOT valid) AS unknown,
  count(*) FILTER (WHERE attempted) AS attempted,
  count(*) FILTER (WHERE attempted AND asked=session_ref AND NOT bad) AS confirmed,
  count(*) FILTER (WHERE attempted AND bad) AS failed FROM attempts`;

const subjects = `
subjects AS (SELECT t.id,t.project_id FROM task t WHERE ${scope('t')} AND ${ordinary('t')}
  AND t.created_at<:e AND ${timestamp('t.created_at')} AND perf_check())`;
const states = `
${subjects},
history AS MATERIALIZED (
  SELECT h.task_id AS id,t.project_id,h.event_seq,h.state,h.revision,h.at,
    ${timestamp('h.at')} AND (typeof(h.revision)='integer' AND h.revision>0) AS valid
  FROM subjects t JOIN perf_task_state h ON h.task_id=t.id
  WHERE perf_check()
), ordered AS (
  SELECT *,max(CASE WHEN valid THEN at END) OVER (
    PARTITION BY id ORDER BY event_seq ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
  ) AS high_water FROM history
), marked AS (
  SELECT *,valid AND (high_water IS NULL OR at>=high_water) AS good FROM ordered
), state_bounds AS MATERIALIZED (
  SELECT *,
    min(CASE WHEN good THEN at END) OVER (
      PARTITION BY id ORDER BY event_seq ROWS BETWEEN 1 FOLLOWING AND UNBOUNDED FOLLOWING
    ) AS next_good
  FROM marked
), bad_states AS MATERIALIZED (
  SELECT id,
    CASE
      WHEN valid THEN min(coalesce(high_water,at),at)
      ELSE coalesce(high_water,:sf)
    END AS a,
    coalesce(next_good,:e) AS b
  FROM state_bounds WHERE NOT good
)`;

// Invalid ranges are removed from wall time per task, even if Host wall time later caught up.
const bindingColumns = (j: string) => `json_extract(${j}, '$.task_id') AS author,
  json_extract(${j}, '$.revision') AS rev,json_extract(${j}, '$.run_id') AS product`;
const binding = `
  SELECT v.id AS review,t.id AS author,r.id AS product,r.task_revision AS rev
  FROM (SELECT id,project_id,${bindingColumns(json('review_of_json'))}
        FROM task WHERE review_of_json IS NOT NULL AND perf_check()) v
  JOIN task t ON t.id=v.author AND t.project_id IS v.project_id AND ${ordinary('t')}
  JOIN run r ON r.id=v.product AND r.task_id=t.id AND r.task_revision=v.rev
  WHERE typeof(v.rev)='integer' AND v.rev>0 AND ${scope('t')} AND ${runTiming('r')}`;

export const phasesSql = `
WITH ${states},
interruptions AS MATERIALIZED (
  SELECT json_extract(value,'$.from') AS a,json_extract(value,'$.to') AS b,json_extract(value,'$.project_id') AS project_id
  FROM json_each(:gaps)
),
s AS MATERIALIZED (
  SELECT id,project_id,state,revision,max(at,:sf) AS lo,min(coalesce(next_good,:e),:e) AS hi
  FROM state_bounds WHERE good AND at<:e AND coalesce(next_good,:e)>max(at,:sf)
), own AS MATERIALIZED (
  SELECT r.task_id AS id,r.id AS rid,r.rowid AS ord,r.created_at AS a,r.started_at AS x,coalesce(r.ended_at,:e) AS b
  FROM subjects t JOIN run r ON r.task_id=t.id
  WHERE r.created_at<:e AND coalesce(r.ended_at,:e)>:sf AND ${runTiming('r')} AND perf_check()
), rv AS MATERIALIZED (
  SELECT v.author AS id,v.rev,v.product,r.started_at AS x,coalesce(r.ended_at,:e) AS b
  FROM (${binding}) v JOIN run r ON r.task_id=v.review
  WHERE r.started_at<:e AND coalesce(r.ended_at,:e)>:sf AND ${runTiming('r')} AND perf_check()
), cuts(id,z) AS (
  SELECT id,lo FROM s UNION ALL SELECT id,hi FROM s
  UNION ALL SELECT id,a FROM own UNION ALL SELECT id,x FROM own WHERE x IS NOT NULL UNION ALL SELECT id,b FROM own
  UNION ALL SELECT id,x FROM rv UNION ALL SELECT id,b FROM rv
  UNION ALL SELECT id,a FROM bad_states UNION ALL SELECT id,b FROM bad_states
  UNION ALL SELECT s.id,g.a FROM interruptions g CROSS JOIN s WHERE g.project_id IS NULL OR g.project_id=s.project_id
  UNION ALL SELECT s.id,g.b FROM interruptions g CROSS JOIN s WHERE g.project_id IS NULL OR g.project_id=s.project_id
), seg AS (
  SELECT id,z,lead(z) OVER(PARTITION BY id ORDER BY z) AS nz FROM cuts WHERE z>=:sf AND z<=:e AND perf_check()
  GROUP BY id,z
), parts AS MATERIALIZED (
  SELECT s.id,s.state,seg.z,seg.nz,
    EXISTS(SELECT 1 FROM own o WHERE o.id=s.id AND o.a<=seg.z AND o.b>seg.z) AS reserved,
    EXISTS(SELECT 1 FROM own o WHERE o.id=s.id AND o.x<=seg.z AND o.b>seg.z) AS executing,
    s.state IN ('ready','held') AND EXISTS(SELECT 1 FROM rv v WHERE v.id=s.id AND v.rev=s.revision AND v.x<=seg.z AND v.b>seg.z
      AND v.product=(SELECT p.id FROM run p WHERE p.task_id=s.id AND p.created_at<=seg.z
        AND ${runTiming('p')} ORDER BY p.created_at DESC,p.rowid DESC LIMIT 1)) AS reviewing
  FROM seg JOIN s ON s.id=seg.id AND seg.z>=s.lo AND seg.z<s.hi
  WHERE seg.nz>seg.z AND s.state NOT IN ('done','abandoned') AND perf_check()
    AND NOT EXISTS (SELECT 1 FROM bad_states b WHERE b.id=s.id AND b.a<=seg.z AND b.b>seg.z)
    AND NOT EXISTS (SELECT 1 FROM interruptions g WHERE g.a<=seg.z AND g.b>seg.z
      AND (g.project_id IS NULL OR g.project_id=s.project_id))
), classified AS (
  SELECT CASE WHEN state IN ('held','stopping','needs_verification','waiting_person','waiting_timer') THEN state
    WHEN executing THEN 'execute' WHEN reserved THEN 'launch_or_unconfirmed'
    WHEN state='ready' AND reviewing THEN 'review' WHEN state='ready' THEN 'ready_wait'
    WHEN state IN ('draft','queued') THEN state ELSE 'unknown' END AS phase,
    state,reserved,reviewing,${ms('z','nz')} AS d FROM parts
), last_state AS (
  SELECT state,good,project_id,row_number() OVER (PARTITION BY id ORDER BY event_seq DESC) AS pick
  FROM state_bounds WHERE (at<:e OR NOT valid) AND perf_check()
)
SELECT phase,sum(d) AS task_ms,sum(d) FILTER (WHERE state='held' AND NOT reserved AND NOT reviewing) AS idle_ms
FROM classified GROUP BY phase
UNION ALL
SELECT 'open',count(*),0 FROM last_state s WHERE pick=1 AND good AND state='held'
  AND NOT EXISTS (SELECT 1 FROM interruptions g WHERE g.a<:e AND g.b>=:e
    AND (g.project_id IS NULL OR g.project_id=s.project_id))
UNION ALL
SELECT 'invalid',count(*),0 FROM bad_states WHERE a<:e AND b>:sf`;

export const stateGapsSql = `
WITH ${states}, clipped AS (
  SELECT max(a,:sf) AS lo,min(b,:e) AS hi FROM bad_states WHERE a<:e AND b>:sf AND a<b AND perf_check()
), ordered_gaps AS (
  SELECT *,max(hi) OVER (ORDER BY lo,hi ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS previous_end FROM clipped
), islands AS (
  SELECT *,sum(CASE WHEN previous_end IS NULL OR lo>previous_end THEN 1 ELSE 0 END)
    OVER (ORDER BY lo,hi ROWS UNBOUNDED PRECEDING) AS island FROM ordered_gaps
)
SELECT min(lo) AS a,max(hi) AS b FROM islands GROUP BY island ORDER BY a LIMIT :limit`;

const reviewEvents = `
events AS MATERIALIZED (
  SELECT c.seq,c.at,c.run_id,c.task_id,t.project_id,
    json_type(${json('c.detail_json')},'$.current') AS cur,
    json_extract(${json('c.detail_json')},'$.result') AS verdict,
    row_number() OVER (PARTITION BY c.run_id ORDER BY c.seq) AS first_event
  FROM change c JOIN task t ON t.id=c.task_id
  JOIN run r ON r.id=c.run_id AND r.task_id=t.id
  WHERE c.action='review.verdict' AND t.review_of_json IS NOT NULL
    AND ${scope('t')} AND perf_check()
), verdicts AS MATERIALIZED (
  SELECT *,coalesce(cur IN ('true','false') AND verdict IN ('pass','reject','cannot'),0) AS valid
  FROM events WHERE first_event=1 AND at<:e AND ${timestamp('at')}
), rejections AS MATERIALIZED (
  SELECT e.run_id,e.at,v.author,v.rev,v.product
  FROM verdicts e JOIN (${binding}) v ON v.review=e.task_id
  WHERE e.valid AND e.cur='true' AND e.verdict='reject' AND perf_check()
), reworks AS MATERIALIZED (
  SELECT c.seq,c.task_id,c.at,
    json_extract(${json('c.detail_json')},'$.review_run_id') AS src,
    json_extract(${json('c.detail_json')},'$.product_run_id') AS prod
  FROM change c JOIN task t ON t.id=c.task_id
  WHERE c.action='task.rework' AND ${window('c.at')} AND ${scope('t')} AND perf_check()
), links AS (
  SELECT w.seq,q.author,q.rev,q.product,q.at
  FROM reworks w LEFT JOIN rejections q ON q.run_id=w.src AND q.product=w.prod AND q.author=w.task_id AND w.at>=q.at
), products AS (
  SELECT q.author,q.rev,q.product FROM rejections q WHERE q.at>=:f GROUP BY q.author,q.rev,q.product
)`;

export const reviewsSql = `
WITH ${reviewEvents}
SELECT count(*) FILTER(WHERE valid AND cur='true' AND verdict='pass') AS pass,
  count(*) FILTER(WHERE valid AND cur='true' AND verdict='reject') AS reject,
  count(*) FILTER(WHERE valid AND cur='true' AND verdict='cannot') AS cannot,
  count(*) FILTER(WHERE valid AND cur='false') AS stale,
  count(*) FILTER(WHERE NOT valid) AS invalid,
  (SELECT count(*) FROM products) AS rejected_products,
  (SELECT count(*) FROM products p WHERE EXISTS (
    SELECT 1 FROM links l WHERE l.author=p.author AND l.rev=p.rev AND l.product=p.product AND l.at>=:f AND perf_check()
  )) AS confirmed_reworked,
  (SELECT count(*) FROM links WHERE author IS NULL) AS unattributed_rework
FROM verdicts WHERE at>=:f`;

const poolType = `json_type(${json('r.snapshot_json')},'$.placement_pool_id')`;
const poolValue = `json_extract(${json('r.snapshot_json')},'$.placement_pool_id')`;
const executorValue = `json_extract(${json('r.snapshot_json')},'$.executor')`;

export const latencySql = `
WITH sample AS MATERIALIZED (
  SELECT ${executorValue} AS ex,${poolType} AS pt,${poolValue} AS pv,${ms('r.started_at','r.ended_at')} AS d
  FROM run r JOIN task t ON t.id=r.task_id WHERE ${scope('t')} AND r.state='ended'
    AND ${window('r.ended_at')} AND r.started_at IS NOT NULL AND ${runTiming('r')} AND perf_check()
), dim AS (
  SELECT 'executor' AS dimension,CASE WHEN ex IN ('claude','codex','dsh','gemini') THEN ex ELSE 'unknown' END AS g,d FROM sample
  UNION ALL
  SELECT 'pool',CASE WHEN pt='null' THEN 'unpooled' WHEN pt='text' AND length(trim(pv))>0 THEN 'id:'||pv ELSE 'unknown' END,d FROM sample
), frequencies AS (
  SELECT dimension,g,d,count(*) AS weight FROM dim WHERE perf_check() GROUP BY dimension,g,d
), ranked AS (
  SELECT dimension,g,d,sum(weight) OVER(PARTITION BY dimension,g ORDER BY d) AS k,
    sum(weight) OVER(PARTITION BY dimension,g) AS n FROM frequencies
), groups AS (
  SELECT dimension,g,max(n) AS n,min(d) FILTER (WHERE k>=(n+1)/2) AS p50_ms,
    min(d) FILTER (WHERE k>=(9*n+9)/10) AS p90_ms FROM ranked GROUP BY dimension,g
)
SELECT dimension,CASE WHEN g LIKE 'id:%' THEN 'pool:'||row_number() OVER (PARTITION BY dimension,(g LIKE 'id:%') ORDER BY g)
  ELSE g END AS label,n,p50_ms,p90_ms FROM groups ORDER BY dimension,g LIMIT ${MAX_LATENCY_GROUPS + 1}`;

export const runCoverageSql = `
SELECT
  (SELECT count(*) FROM run r JOIN task t ON t.id=r.task_id
    WHERE ${scope('t')} AND ${window('r.ended_at')} AND r.started_at IS NULL AND ${runTiming('r')} AND perf_check()
  ) AS excluded_unstarted,
  (SELECT count(*) FROM run r JOIN task t ON t.id=r.task_id
    WHERE ${scope('t')} AND r.created_at<:e AND (r.ended_at IS NULL OR r.ended_at>=:e)
      AND ${runTiming('r')} AND perf_check()
  ) AS open_runs`;

// Each table is counted once. An unparseable cohort timestamp cannot be assigned
// to a window, so it stays visible as a scope-wide quality issue.
export const invalidSql = `
SELECT
  (SELECT count(*) FROM task t WHERE ${scope('t')} AND perf_check() AND (
    NOT ${timestamp('t.created_at')} OR (t.created_at<:e AND t.review_of_json IS NOT NULL
     AND NOT ${object('t.review_of_json')})
  )) +
  (SELECT count(*) FROM run r JOIN task t ON t.id=r.task_id WHERE ${scope('t')} AND perf_check() AND (
    (r.ended_at IS NOT NULL AND NOT ${timestamp('r.ended_at')}) OR (
      (r.ended_at IS NULL OR r.ended_at>=:f) AND (r.created_at<:e OR NOT ${timestamp('r.created_at')}) AND NOT (${runTiming('r')})
    ) OR (
      ${window('r.ended_at')} AND (NOT (${validReuse})
        OR (${poolType} IS NOT NULL AND ${poolType} NOT IN ('null','text'))
        OR (${poolType} IS 'text' AND length(trim(${poolValue}))=0))
    )
  )) +
  (SELECT count(*) FROM message m WHERE ${scope('m')} AND m.direction='in'
    AND m.channel IN ('console','wecom','weixin') AND NOT ${timestamp('m.at')} AND perf_check()) +
  (SELECT count(*) FROM change c LEFT JOIN task t ON t.id=c.task_id LEFT JOIN message m ON m.id=c.message_id
    WHERE c.action IN ('task.create','task.rework','review.verdict')
    AND (:p IS NULL OR coalesce(t.project_id,m.project_id)=:p) AND perf_check() AND (
      NOT ${timestamp('c.at')} OR (${window('c.at')} AND (
        (c.action='review.verdict' AND (
          json_type(${json('c.detail_json')},'$.current') IS NULL
          OR json_type(${json('c.detail_json')},'$.current') NOT IN ('true','false')
          OR json_extract(${json('c.detail_json')},'$.result') IS NULL
          OR json_extract(${json('c.detail_json')},'$.result') NOT IN ('pass','reject','cannot')
        )) OR (c.action='task.rework' AND c.detail_json IS NOT NULL AND NOT ${object('c.detail_json')})
      ))
    )
  ) AS invalid`;

export const pollsSql = `
SELECT outcome,sum(n) AS calls,sum(total_ms) AS ms FROM perf_lead_poll p
WHERE ${scope('p')} AND minute_ms>=:lo AND minute_ms<:hi AND perf_check()
  AND NOT EXISTS (SELECT 1 FROM json_each(:gaps) g
    WHERE json_extract(g.value,'$.from')<p.minute_ms+60000 AND json_extract(g.value,'$.to')>p.minute_ms
      AND (json_extract(g.value,'$.project_id') IS NULL OR json_extract(g.value,'$.project_id')=p.project_id))
GROUP BY outcome`;
