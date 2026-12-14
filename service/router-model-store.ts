import { nowIso, writeChange, type Db } from './db.ts';
import { InputError, ModelConflict } from './errors.ts';
import { ulid } from './ids.ts';
import type { MessageRow } from './messages.ts';
import type { Ctx, Ledger } from './ledger.ts';
import { modelFields, type RouterModel, type RouterModelReceipt } from '../shared/router-model.ts';

export const routerModelKey = (project: string) => 'router.model:' + project;

export function parseSelection(raw: unknown): RouterModel | null {
  if (raw === null) return null;
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    const { executor, model, effort } = raw as RouterModel;
    const result: RouterModel = modelFields(model, effort);
    if (result.model && typeof executor === 'string' && /^[a-z][a-z0-9-]*$/.test(executor)) result.executor = executor;
    if (Object.keys(result).length && Object.keys(raw).length === Object.keys(result).length) return result;
  }
  throw new InputError('请选择有效的模型或推理强度，恢复默认请传 null');
}

export function routerModelStore(
  db: Db,
  write: <T>(fn: () => T) => T,
  read: <T>(key: string, fallback: T) => T,
  save: (key: string, value: unknown) => void,
) {
  const selections = (project: string) => read<Record<string, RouterModel>>(routerModelKey(project), {});
  const currentSegmentRow = (project: string, lead: string | null) =>
    db.get<{ id: string; model_selection_version: number }>(
      `SELECT id, model_selection_version FROM router_segment WHERE project_id = ? AND COALESCE(lead_id, '') = ? AND state = 'current'`,
      project,
      lead ?? '',
    );
  const routerModelVersion = (project: string, lead: string | null): number =>
    currentSegmentRow(project, lead)?.model_selection_version ?? 0;
  const assertRouterModelVersion = (project: string, lead: string | null, expectedVersion: number | undefined): void => {
    if (expectedVersion === undefined) return;
    if (!Number.isInteger(expectedVersion) || expectedVersion < 0) {
      throw new InputError('expected_model_version 必须是非负整数');
    }
    const current = routerModelVersion(project, lead);
    if (expectedVersion !== current) {
      throw new ModelConflict('MODEL_SELECTION_STALE', '话题模型选择已变更，请刷新后再提交', {
        expected_version: expectedVersion,
        current_version: current,
      });
    }
  };
  return {
    routerModel(project: string, lead: string | null): RouterModel | null {
      return selections(project)[lead ?? 'root'] ?? null;
    },
    routerModelVersion,
    assertRouterModelVersion,
    setRouterModel(project: string, lead: string | null, raw: unknown, ctx: Ctx, opts?: { expectedModelVersion?: number }): number {
      const selection = parseSelection(raw);
      return write(() => {
        if (
          !db.mayWriteProject(project) ||
          !db.get('SELECT 1 FROM project WHERE id = ?', project) ||
          (lead !== null && !db.get('SELECT 1 FROM project_lead WHERE id = ? AND project_id = ?', lead, project))
        ) {
          throw new InputError('项目或负责人不可用');
        }
        assertRouterModelVersion(project, lead, opts?.expectedModelVersion);
        const held = selections(project);
        const key = lead ?? 'root';
        const seg = currentSegmentRow(project, lead);
        const currentVersion = seg?.model_selection_version ?? 0;
        if (JSON.stringify(held[key] ?? null) === JSON.stringify(selection)) return currentVersion;
        if (selection) held[key] = selection;
        else delete held[key];
        if (Object.keys(held).length) save(routerModelKey(project), held);
        else db.run('DELETE FROM setting WHERE key = ?', routerModelKey(project));
        const nextVersion = currentVersion + 1;
        if (seg) {
          db.run('UPDATE router_segment SET model_selection_version = ? WHERE id = ?', nextVersion, seg.id);
        } else {
          // Atomically materialize the scope's first current segment on the first effective selection
          // so version 1 lives strictly in `router_segment.model_selection_version` (zero parallel storage).
          const segId = ulid();
          const at = nowIso();
          const lastSeq = db.get<{ seq: number | null }>('SELECT max(seq) AS seq FROM router_segment WHERE project_id = ?', project)?.seq ?? 0;
          db.run(
            `INSERT INTO router_segment (id, created_at, project_id, seq, state, lead_id, model_selection_version)
             VALUES (?, ?, ?, ?, 'current', ?, ?)`,
            segId, at, project, lastSeq + 1, lead, nextVersion,
          );
          writeChange(db, 'router.segment', ctx, {}, { project_id: project, segment_id: segId, seq: lastSeq + 1, ...(lead ? { lead_id: lead } : {}) });
        }
        writeChange(db, 'project.update', ctx, {}, { project_id: project, lead_id: lead, router_model: selection, model_selection_version: nextVersion });
        return nextVersion;
      });
    },
    // Lifecycle evidence must never look like an operation committed by the caller.
    recordRouterModel(messageId: string, projectId: string, receipt: RouterModelReceipt) {
      write(() =>
        writeChange(
          db,
          'router.runtime',
          { actor: 'service' },
          {},
          { message_id: messageId, project_id: projectId, receipt },
        ),
      );
    },
    // Omitting a formerly supplied field on resume can retain its old native value.
    needsModelReset(contextId: string, next: RouterModel): boolean {
      const last = db.get<{ message_id: string }>(
        `SELECT message_id FROM router_exchange
        WHERE context_id = ? AND phase = 'request' ORDER BY rowid DESC LIMIT 1`,
        contextId,
      );
      if (!last) return false;
      const previous = this.routerReceipts([last.message_id]).get(last.message_id)?.requested;
      return !!((previous?.model && !next.model) || (previous?.effort && !next.effort));
    },
    routerReceipts(ids: string[]) {
      const result = new Map<string, RouterModelReceipt>();
      if (!ids.length) return result;
      const selected = JSON.stringify(ids);
      const rows = db.all<{ detail_json: string }>(
        `SELECT detail_json FROM change WHERE action = 'router.runtime'
        AND at >= (SELECT min(created_at) FROM message WHERE id IN (SELECT value FROM json_each(?)))
        AND json_extract(detail_json, '$.message_id') IN (SELECT value FROM json_each(?)) ORDER BY seq`,
        selected,
        selected,
      );
      for (const row of rows) {
        const { message_id, receipt } = JSON.parse(row.detail_json);
        result.set(message_id, receipt);
      }
      return result;
    },
  };
}

export function routerMessageEvidence(
  ledger: Pick<Ledger, 'confirmedTurnMessageIds' | 'routerReceipts'>,
  messages: readonly MessageRow[],
) {
  const turns = ledger.confirmedTurnMessageIds(messages);
  const anchors = messages
    .filter((row) => row.direction === 'in' && row.state !== 'received' && row.state !== 'processing')
    .map((row) => turns.get(row.id) ?? row.id);
  const receipts = ledger.routerReceipts(anchors);
  return (row: MessageRow) => {
    const turn = turns.get(row.id) ?? null;
    const receipt = row.state === 'received' || row.state === 'processing' ? undefined : receipts.get(turn ?? row.id);
    return { turn_message_id: turn, ...(receipt ? { router_receipt: receipt } : {}) };
  };
}
