import { OWNER_CHANNELS } from '../shared/triggers.ts';
import type { RouterModel } from '../shared/router-model.ts';
import { writeChange, type Db } from './db.ts';
import { InputError } from './errors.ts';
import type { Ctx } from './ledger.ts';
import { routerModelKey } from './router-model-store.ts';

export function topicSources(db: Db, segment: string): string[] {
  const row = db.get<{ detail_json: string }>(
    `SELECT detail_json FROM change WHERE action='router.topic'
    AND json_extract(detail_json,'$.segment_id')=? ORDER BY seq DESC LIMIT 1`,
    segment,
  );
  if (!row) return [segment];
  const sources = db.all<{ id: string }>(
    `SELECT s.id FROM router_segment s JOIN router_segment t
    ON t.project_id=s.project_id AND t.lead_id IS s.lead_id
    WHERE t.id=? AND s.seq<t.seq AND s.state='closed' AND s.id IN (SELECT value FROM json_each(?, '$.sources'))`,
    segment,
    row.detail_json,
  );
  return [segment, ...sources.map((s) => s.id)];
}

export function chatTopic(db: Db, write: <T>(fn: () => T) => T) {
  const choice = (project: string, lead: string | null) => {
    const row = db.get<{ value_json: string }>('SELECT value_json FROM setting WHERE key=?', routerModelKey(project));
    return ((row && JSON.parse(row.value_json)[lead ?? 'root']) || null) as RouterModel | null;
  };
  function frozen(id: string, project: string) {
    const row = db.get<{ router_model_json: string | null }>(
      'SELECT router_model_json FROM message WHERE id=? AND project_id=?',id,project);
    return row?.router_model_json ? JSON.parse(row.router_model_json) as RouterModel : null;
  }
  function freeze(id: string, project: string, lead: string | null) {
    const selection = choice(project,lead);
    db.run('UPDATE message SET router_model_json=? WHERE id=? AND project_id=?',selection ? JSON.stringify(selection) : null,id,project);
    return selection;
  }
  function turnModel(project: string, lead: string | null) {
    const row = db.get<{ id: string }>(
      `SELECT id FROM message WHERE project_id=? AND lead_id IS ? AND state IN ('processing','received')
      ORDER BY state='processing' DESC,rowid LIMIT 1`,
      project,
      lead,
    );
    return row ? frozen(row.id, project) : choice(project, lead);
  }
  function attemptSeq(id: string): number {
    return db.get<{ attempt_seq: number }>('SELECT attempt_seq FROM message WHERE id=?', id)?.attempt_seq ?? 0;
  }
  function beginAttempt(id: string): number {
    return write(() => {
      const row = db.get<{ project_id: string | null; attempt_seq: number }>('SELECT project_id, attempt_seq FROM message WHERE id=?', id);
      if (!row || (row.project_id && !db.mayWriteProject(row.project_id))) throw new InputError('消息不可用');
      const next = (row.attempt_seq ?? 0) + 1;
      db.run('UPDATE message SET attempt_seq=? WHERE id=?', next, id);
      return next;
    });
  }
  return {
    choice,
    frozen, freeze,
    turnModel,
    attemptSeq,
    beginAttempt,
    findTopicMessages(project: string, lead: string | null, query: string) {
      if (!query.trim() || query.length > 240) throw new InputError('请输入 1 到 240 个字符');
      return db.all<{ id: string; segment_id: string; excerpt: string }>(
        `SELECT id,segment_id,
          substr(text,max(1,instr(lower(text),lower(?))-24),96) AS excerpt FROM message
        WHERE project_id=? AND lead_id IS ? AND segment_id IS NOT NULL AND basis IS NOT 'legacy'
          AND channel IN (SELECT value FROM json_each(?)) AND (direction='in' OR (final=1 AND actor='router'))
          AND instr(lower(text),lower(?))>0 ORDER BY id DESC LIMIT 30`,
        query,
        project,
        lead,
        JSON.stringify(OWNER_CHANNELS),
        query,
      );
    },
    resetChoice(project: string, lead: string | null) {
      const key = routerModelKey(project);
      if (!choice(project, lead)) return;
      db.run('UPDATE setting SET value_json=json_remove(value_json,?) WHERE key=?', '$.' + (lead ?? 'root'), key);
      db.run("DELETE FROM setting WHERE key=? AND value_json='{}'", key);
    },
    sources: (id: string) => topicSources(db, id),
    linkTopic(project: string, lead: string | null, segment: string, source: string, link: boolean, ctx: Ctx) {
      write(() => {
        const valid = (id: string, state: string) =>
          db.get(
            'SELECT 1 FROM router_segment WHERE id=? AND project_id=? AND lead_id IS ? AND state=?',
            id,
            project,
            lead,
            state,
          );
        if (!db.mayWriteProject(project) || !valid(segment, 'current') || !valid(source, 'closed'))
          throw new InputError('话题已变更，请刷新后再试');
        if (
          db.get(
            "SELECT 1 FROM message WHERE project_id=? AND lead_id IS ? AND state IN ('processing','received')",
            project,
            lead,
          )
        )
          throw new InputError('请等已提交的消息处理完再调整历史');
        const sources = new Set(topicSources(db, segment).slice(1));
        if (link === sources.has(source)) return;
        if (link) sources.add(source);
        else sources.delete(source);
        writeChange(
          db,
          'router.topic',
          ctx,
          {},
          { project_id: project, lead_id: lead, segment_id: segment, sources: [...sources] },
        );
      });
    },
  };
}
