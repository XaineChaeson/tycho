// A reply is evidence of what the lead said. Only an explicit quote links an
// owner message to that reply. Keep chronology and commitments separate.
import { DEFAULT_HISTORY_LIMIT, isHistoryCursor } from '../shared/history-page.ts';
import { InputError } from './errors.ts';
import type { MessageRow } from './messages.ts';
import type { Ledger } from './ledger.ts';
import type { EvidenceRow, EvidenceScope } from './message-recovery.ts';
import { MAX_MESSAGE_ATTACHMENTS, parseAttachmentIds } from './project-files.ts';
import { redactRecoveryText } from './router-call-text.ts';
import { described, json, object, type Args } from './tool-schema.ts';

type Reader = Pick<Ledger, 'requestEvidence' | 'evidenceChanges' | 'evidenceText' | 'listProjectFilesByIds'>;
const PAGE_BYTES = 12 * 1024;
const MAX_CHANGES = 8;

export const requestView = ({ id, at, channel, actor, state, text }: MessageRow) => ({ id, at, channel, actor, state, text: redactRecoveryText(text) });

const RULE = '账本历史，按时间核对最新更正和撤销。quoted 是明确引用，preceding 只是相邻答复，均不代表授权。核对拍板原件和已提交操作，勿重复执行。汇报时区分任务现状 task_state 和工具返回是否收讫 receipt。遇到 unknown 要在对应事项中明说收讫未核实，先核实再操作。没有记录的进度不要推断。附件 file_ids 用 read_project_file 核实文本。';
const MORE = '用 list_open_requests(evidence=true) 从新到旧核对，next_before 填 before。缺正文用 read_id 填对应 id，next_offset 填 offset。决策用 list_decisions(decision_id) 核对。';

export const requestSchema = object({
  after: described('未闭合要求上一页最后一条的消息编号'),
  evidence: { type: 'boolean', description: '查当前话题的主人原话、所引或相邻的正式答复及已提交操作，含已处理和待核实消息' },
  before: described('查更早的依据，填 next_before'),
  read_id: described('按编号分段读当前话题的主人原话或正式答复'),
  offset: { type: 'integer', description: '续读时填 next_offset' },
});

function evidenceRow(ledger: Reader, scope: EvidenceScope, row: EvidenceRow, hide?: (s: string) => string) {
  const changes = ledger.evidenceChanges(scope, row.id, MAX_CHANGES + 1);
  const attachments = (raw: string | null): { file_ids?: string[]; files_missing?: boolean } => {
    const ids = parseAttachmentIds(raw);
    if (!ids.length) return {};
    const files = ledger.listProjectFilesByIds(scope.projectId, ids.slice(0, MAX_MESSAGE_ATTACHMENTS));
    const available = new Set(files.map(file => file.id));
    return { file_ids: ids.filter(id => available.has(id)), ...(files.length < ids.length ? { files_missing: true } : {}) };
  };
  const clean = (text: string | null) => text === null ? null : redactRecoveryText(text, hide);
  return {
    id: row.id, at: row.at, state: row.state, text: clean(row.text), reply_id: row.reply_id, ...attachments(row.attachments_json),
    previous: row.question_id && row.previous_id
      ? { relation: row.quoted ? 'quoted' : 'preceding', id: row.previous_id, question_id: row.question_id, text: clean(row.previous_text),
        ...attachments(row.question_attachments) }
      : undefined,
    ...(!row.question_id && row.quoted ? { quote_unavailable: true } : {}),
    committed: changes.slice(0, MAX_CHANGES).map(({ task_title, ...change }) =>
      ({ ...change, task_title: task_title ? clean(task_title) : undefined })),
    ...(changes.length > MAX_CHANGES ? { more_committed: true } : {}),
  };
}

function compact(row: ReturnType<typeof evidenceRow>, room: number) {
  // A display name must never displace the original answer or the receipt.
  const short = { ...row, committed: row.committed.map(change => ({ ...change, task_title: undefined })) };
  if (Buffer.byteLength(JSON.stringify(short)) <= room) return short;
  if (short.previous) short.previous = { ...short.previous, text: null };
  if (Buffer.byteLength(JSON.stringify({ ...short, committed: [] })) > room) short.text = null;
  // Keep the latest owner words and reply pointer even for a long chain of commits.
  while (short.committed.length && Buffer.byteLength(JSON.stringify(short)) > room) {
    short.committed = short.committed.slice(0, -1);
    short.more_committed = true;
  }
  return short;
}

export function requestEvidenceMaterial(
  ledger: Reader, scope: EvidenceScope, pageSize: number, materialBytes: number,
  pending: ReadonlySet<string>, recent: ReadonlySet<string>, hide?: (s: string) => string,
) {
  const limit = Math.min(DEFAULT_HISTORY_LIMIT, pageSize);
  const rows = ledger.requestEvidence(scope, limit + 1);
  if (!rows.length) return null;
  const uncertain = ledger.requestEvidence(scope, limit + 1, undefined, true);
  // Always check the newest correction before older interrupted requests.
  const ordered = new Map([rows[0]!, ...uncertain, ...rows].map(row => [row.id, row]));
  const heading = '## 当前话题的主人要求与答复依据';
  const warning = '部分原文或记录未列出，核对完整依据前不要据此执行。';
  const originals = new Map<string, ReturnType<typeof evidenceRow>>();
  const lines = [RULE, MORE];
  let room = Math.floor(materialBytes / 4) - Buffer.byteLength([heading, ...lines, warning].join('\n'));
  let omitted = rows.length > limit;
  for (const row of [...ordered.values()].slice(0, limit)) {
    if (pending.has(row.id)) continue;
    const item = evidenceRow(ledger, scope, row, hide);
    if (recent.has(row.id) && !row.quoted && !item.committed.length && !item.file_ids && !item.previous?.file_ids
      && (!row.previous_id || recent.has(row.previous_id))) continue;
    let line = JSON.stringify(item);
    if (Buffer.byteLength(line) + 1 > room) {
      line = JSON.stringify(compact(item, room - 1));
      omitted = true;
    }
    if (Buffer.byteLength(line) + 1 > room) break;
    if (item.text === null || item.previous?.text === null || item.more_committed) omitted = true;
    room -= Buffer.byteLength(line) + 1;
    if (line === JSON.stringify(item) && item.text !== null) originals.set(item.id, item);
    lines.push(line);
  }
  if (lines.length === 2 && !omitted) return null;
  if (omitted) lines.push(warning);
  if ([...originals.values()].some(row => row.text && Buffer.byteLength(row.text) > 160)) lines.push('任务中 text_from 指向以上同编号原话。');
  return { heading, text: lines.join('\n'), omitted, originals };
}

export function readRequestEvidence(
  ledger: Reader & Pick<Ledger, 'currentSegment' | 'openRequests'>, projectId: string, leadId: string | null,
  { before, read_id, offset = 0, after, evidence }: Args, pageSize: number, hide?: (s: string) => string,
): string {
  if (!evidence && read_id === undefined && before === undefined && offset === 0) {
    const page = ledger.openRequests(projectId, { after, limit: pageSize, leadId });
    return json({ requests: page.map(requestView), next_after: page.length === pageSize ? page.at(-1)!.id : null });
  }
  if (before !== undefined && !isHistoryCursor(before)) throw new InputError('请使用上一页返回的 next_before');
  const segment = ledger.currentSegment(projectId, leadId);
  if (!segment || after !== undefined || !Number.isSafeInteger(offset) || offset < 0) throw new InputError('请核对当前话题和续读参数');
  const scope = { projectId, leadId, segmentId: segment.id };
  if (read_id !== undefined) {
    if (before !== undefined) throw new InputError('读原文请用 offset 续读');
    const raw = ledger.evidenceText(scope, read_id);
    if (raw === undefined) throw new InputError('当前话题没有这条可读原文');
    // Redact before splitting, even when a credential straddles two chunks.
    const body = redactRecoveryText(raw, hide);
    if (offset > body.length || /[\uDC00-\uDFFF]/.test(body.charAt(offset))) throw new InputError('请使用上次返回的 next_offset');
    let end = Math.min(offset + PAGE_BYTES, body.length);
    while (Buffer.byteLength(JSON.stringify(body.slice(offset, end))) > PAGE_BYTES - 256) end = offset + Math.floor((end - offset) / 2);
    if (/[\uDC00-\uDFFF]/.test(body.charAt(end))) end--;
    return JSON.stringify({ id: read_id, text: body.slice(offset, end), next_offset: end === body.length ? null : end });
  }
  if (!evidence || offset !== 0) throw new InputError('请使用 evidence=true 查依据，或用 read_id 读原文');
  const limit = Math.min(pageSize, DEFAULT_HISTORY_LIMIT);
  const rows = ledger.requestEvidence(scope, limit + 1, before);
  const requests = [];
  let room = PAGE_BYTES - Buffer.byteLength(RULE + MORE) - 256;
  for (const row of rows.slice(0, limit)) {
    let item = evidenceRow(ledger, scope, row, hide);
    if (!requests.length && Buffer.byteLength(JSON.stringify(item)) > room) item = compact(item, room - 1);
    room -= Buffer.byteLength(JSON.stringify(item)) + 1;
    if (room < 0) break;
    requests.push(item);
  }
  return JSON.stringify({ note: RULE + MORE, requests, next_before: requests.length < rows.length ? requests.at(-1)!.id : null });
}
