import { extractProjectFileIds } from '../runner/snapshot.ts';
import { isTerminalTaskState } from '../shared/task-semantics.ts';
import type { Db } from './db.ts';
import { parseAttachmentIds, workerDeliverableMatcher, type ProjectFileRow } from './project-files.ts';

// Dispatch reads links from scope. Recovery also reads the original owner messages,
// additional inputs and frozen rounds, which can refer to an older task revision.
export function retainedProjectFileIds(db: Db, projectId: string, cutoff: string, candidates: readonly ProjectFileRow[]): Set<string> {
  const ids = new Set<string>();
  const collectLinks = (text: string | null) => {
    for (const id of extractProjectFileIds(text)) ids.add(id);
  };
  const active = db.all<{ id: string; state: string; goal: string; scope: string | null; acceptance: string | null }>(
    'SELECT id, state, goal, scope, acceptance FROM task WHERE project_id = ?', projectId,
  ).filter(task => !isTerminalTaskState(task.state));
  for (const task of active) {
    collectLinks(task.goal);
    collectLinks(task.scope);
    collectLinks(task.acceptance);
  }
  const taskIds = active.map(task => task.id);
  const tasks = JSON.stringify(taskIds);
  const runs = db.all<{ id: string }>('SELECT id FROM run WHERE task_id IN (SELECT value FROM json_each(?))', tasks);
  for (const file of candidates.filter(workerDeliverableMatcher(taskIds, runs.map(run => run.id)))) ids.add(file.id);
  const inputs = db.all<{ text: string }>('SELECT text FROM input WHERE task_id IN (SELECT value FROM json_each(?))', tasks);
  for (const input of inputs) collectLinks(input.text);
  const messages = db.all<{ text: string; attachments_json: string | null }>(
    `WITH active(id) AS (SELECT value FROM json_each(?)),
       linked(id) AS (
         SELECT id FROM message WHERE task_id IN active
         UNION SELECT message_id FROM input WHERE task_id IN active
         UNION SELECT message_id FROM change WHERE task_id IN active
       )
     SELECT text, attachments_json FROM message WHERE project_id = ? AND id IN linked`, tasks, projectId,
  );
  for (const message of messages) {
    collectLinks(message.text);
    for (const id of parseAttachmentIds(message.attachments_json)) ids.add(id);
  }
  const snapshots = db.all<{ id: string }>(
    `SELECT json_extract(f.value, '$.id') AS id FROM run, json_each(run.snapshot_json, '$.project_files') f
     WHERE run.task_id IN (SELECT value FROM json_each(?))`, tasks,
  );
  for (const file of snapshots) ids.add(file.id);
  // Before binding updated the file timestamp, only the messages dated later uses of an attachment.
  const recent = db.all<{ attachments_json: string }>(
    'SELECT attachments_json FROM message WHERE project_id = ? AND created_at >= ? AND attachments_json IS NOT NULL', projectId, cutoff,
  );
  for (const message of recent) {
    for (const id of parseAttachmentIds(message.attachments_json)) ids.add(id);
  }
  return ids;
}
