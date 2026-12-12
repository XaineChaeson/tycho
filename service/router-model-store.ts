import { writeChange, type Db } from './db.ts';
import { InputError } from './errors.ts';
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
  return {
    routerModel(project: string, lead: string | null): RouterModel | null {
      return selections(project)[lead ?? 'root'] ?? null;
    },
    setRouterModel(project: string, lead: string | null, raw: unknown, ctx: Ctx) {
      const selection = parseSelection(raw);
      write(() => {
        if (
          !db.mayWriteProject(project) ||
          !db.get('SELECT 1 FROM project WHERE id = ?', project) ||
          (lead !== null && !db.get('SELECT 1 FROM project_lead WHERE id = ? AND project_id = ?', lead, project))
        ) {
          throw new InputError('项目或负责人不可用');
        }
        const held = selections(project);
        const key = lead ?? 'root';
        if (JSON.stringify(held[key] ?? null) === JSON.stringify(selection)) return;
        if (selection) held[key] = selection;
        else delete held[key];
        if (Object.keys(held).length) save(routerModelKey(project), held);
        else db.run('DELETE FROM setting WHERE key = ?', routerModelKey(project));
        writeChange(db, 'project.update', ctx, {}, { project_id: project, lead_id: lead, router_model: selection });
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
