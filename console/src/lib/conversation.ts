import type { LeadProcessSummary } from '@shared/lead-process.ts';
import type { RouterStepSummary } from '@shared/trajectory.ts';
// The conversation as the rows to draw, from what the ledger holds: the owner's
// messages, the Router's replies under the message they answer, internal events and triggers'
// messages as one gray line, what an unfinished request had committed, the Tasks a turn created, and
// question cards where they were asked. Days are told apart by a line between them.
import { t } from '@shared/i18n.ts';
import { eventHeadline } from '@shared/labels.ts';
import {
  LEGACY_PROJECT_ASK_CHANNEL,
  LEGACY_PROJECT_ASK_REPLY_PREFIX,
  PROJECT_MESSAGE_CHANNEL,
  PROJECT_MESSAGE_HEAD,
  PROJECT_MESSAGE_REPLY_PREFIX,
  fromOwner,
  projectMessageMetaOf,
  projectMessageReplyMetaOf,
  splitMessageMeta,
} from '@shared/triggers.ts';
import { flattenComposerReferences } from '@shared/composer-references.ts';
import type { ComposerReference } from '@shared/composer-references.ts';
import type { ProjectMessageMeta, ProjectMessageReplyMeta } from '@shared/triggers.ts';
import type { Approval, Change, Message, ProjectFileSummary, TaskCapsule, TurnChanges } from './types.ts';

import type { ConversationCard } from './conversation-card-rows';

export type Item =
  | ConversationCard
  | { key: string; kind: 'date'; text: string }
  | { key: string; kind: 'mine'; queued?: boolean; receipt?: Message['router_receipt']; text: string; attachments?: readonly ProjectFileSummary[]; expiredAttachmentIds?: readonly string[]; references?: readonly ComposerReference[]; senderOrigin?: Message['sender_origin']; messageId?: string; at?: string }
  | { key: string; kind: 'note'; text: string; messageId?: string; at?: string }
  // A cross-project message another project's Router sent here (project-sessions §4): a card,
  // not the owner's words; `body` is the wrapper and message with the metadata line taken off,
  // and `state` is how the receiving turn stands, so the card can say 处理中 / 已回复 / 未完成.
  | { key: string; kind: 'project_message'; meta: ProjectMessageMeta; body: string; state?: string; messageId?: string; at?: string }
  // The receipt of a cross-project message this project sent, back in this project's own inbox:
  // a compact card.
  | { key: string; kind: 'project_message_reply'; meta: ProjectMessageReplyMeta; body: string; at?: string }
  | { key: string; kind: 'reply'; id: string; steps?: RouterStepSummary; process?: LeadProcessSummary; turnMessageId?: string; text: string; attachments?: readonly ProjectFileSummary[]; expiredAttachmentIds?: readonly string[]; incomplete: boolean; liveDraft?: boolean; at?: string }
  // `changes` null: what it committed has not been read, so nothing can be said about it.
  // `messageId` is the row this card speaks for, so a retry can be asked for by name.
  | { key: string; kind: 'unverified'; messageId: string; steps?: RouterStepSummary; process?: LeadProcessSummary; turnMessageId?: string; changes: Change[] | null; at?: string }
  | { key: string; kind: 'capsules'; tasks: TaskCapsule[] }
  | { key: string; kind: 'card'; card: Approval; at?: string }
  | { key: string; kind: 'empty' };

const REPLY = 'reply:';
const NO_CHANGES: TurnChanges = { changes: [], tasks: [] };
const isVisibleInbound = (row: Message): boolean => row.direction === 'in' && row.state !== 'ignored';
export const isConfirmedTurnState = (state: string | null | undefined): boolean =>
  state === 'processing' || state === 'processed';
const compareId = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const sameScope = (a: Message, b: Message): boolean =>
  (a.project_id == null || b.project_id == null || a.project_id === b.project_id)
  && (a.segment_id == null || b.segment_id == null || a.segment_id === b.segment_id)
  && (a.lead_id === undefined || b.lead_id === undefined || (a.lead_id ?? null) === (b.lead_id ?? null));
const at = (value: string | undefined): { at?: string } => (value ? { at: value } : {});
const attachmentsOf = (list?: readonly ProjectFileSummary[], expired?: readonly string[]) => ({
  ...(list?.length ? { attachments: list } : {}),
  ...(expired?.length ? { expiredAttachmentIds: expired } : {}),
});
const referencesOf = (list: readonly ComposerReference[] | undefined): { references?: readonly ComposerReference[] } =>
  list && list.length > 0 ? { references: list } : {};

// A day, of the reader's own clock: the line between two days of a conversation.
export function dayKey(value: string | number): string {
  const date = new Date(value);
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60_000);
  return local.toISOString().slice(0, 10);
}

const sameDay = (a: Date, b: Date): boolean =>
  a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();

export function dateLabel(value: string | number, now: Date = new Date()): string {
  const date = new Date(value);
  if (sameDay(date, now)) return t('proj.conv.today');
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (sameDay(date, yesterday)) return t('proj.conv.yesterday');
  return t('proj.conv.dateYmd', {
    year: date.getFullYear(),
    month: date.getMonth() + 1,
    day: date.getDate(),
  });
}

// A message the Router has taken up: only these have a turn whose changes can be read.
export const hasTurn = (row: Message): boolean => row.direction === 'in' && row.state !== 'received' && row.state !== 'ignored';

// Every message id whose turn `changes` must be kept for this page, including confirmed
// `turn_message_id` heads that scrolled above the pagination window.
export function turnChangeIds(messages: Iterable<Message>): string[] {
  const ids = new Set<string>();
  for (const row of messages) {
    if (!hasTurn(row)) continue;
    ids.add(row.id);
    if (row.turn_message_id && isConfirmedTurnState(row.state)) ids.add(row.turn_message_id);
  }
  return [...ids];
}

export function buildTurnChangesMap(
  messages: Iterable<Message>,
  committed: Readonly<Record<string, TurnChanges>> = {},
): Map<string, TurnChanges> {
  return new Map(turnChangeIds(messages).map((id) => [id, committed[id] ?? NO_CHANGES]));
}

export const processing = (messages: Iterable<Message>): Message | undefined => [...messages].find((row) => row.state === 'processing');

function replyItem(row: Message, turnActive = false, steps?: RouterStepSummary, process?: LeadProcessSummary): Item {
  // A reply still being written belongs to a turn under way; anything else that never
  // got its last word was cut off.
  const hasTrace = Boolean(steps?.count || process?.count);
  return {
    key: `out:${row.id}`,
    kind: 'reply',
    id: row.id,
    ...(hasTrace ? { ...(steps?.count ? { steps } : {}), ...(process?.count ? { process } : {}), turnMessageId: row.external_id.slice(REPLY.length) } : {}),
    text: row.text,
    ...attachmentsOf(row.attachments, row.expired_attachment_ids),
    incomplete: row.final === 0 && !turnActive,
    ...(row.final === 0 && turnActive ? { liveDraft: true } : {}),
    ...at(row.created_at),
  };
}

// The metadata line the retired read-only ask wrote (shared/triggers.ts
// LEGACY_PROJECT_ASK_CHANNEL). Rows of that shape are still in ledgers, so they are read here
// and drawn with the same cards as a message of the unified tool; every field is `unknown`
// because a stored row is not trusted to be well formed.
interface LegacyProjectAskMeta {
  ask_id?: unknown;
  caller_project_id?: unknown;
  caller_project_name?: unknown;
  origin_owner_message_id?: unknown;
  summary?: unknown;
  verified_decision_id?: unknown;
}
interface LegacyProjectAskReplyMeta {
  ask_id?: unknown;
  status?: unknown;
  target_project_id?: unknown;
  target_project_name?: unknown;
  reply_message_id?: unknown;
  truncated?: unknown;
  reason?: unknown;
}

// What the read-only ask implied, mapped onto the message it became: read-only, and
// the origin only what its own owner-message id proves. Null when the row carries no metadata
// this reader recognises, so such a row falls through to the ordinary event line as before.
function legacyProjectMessageMetaOf(text: string): ProjectMessageMeta | null {
  const { meta } = splitMessageMeta<LegacyProjectAskMeta>(text);
  if (meta === null || typeof meta.ask_id !== 'string' || typeof meta.caller_project_id !== 'string') return null;
  return {
    delivery_id: meta.ask_id,
    from_project_id: meta.caller_project_id,
    from_project_name: typeof meta.caller_project_name === 'string' ? meta.caller_project_name : '',
    from_lead_id: null,
    origin: typeof meta.origin_owner_message_id === 'string' && meta.origin_owner_message_id !== '' ? 'owner' : 'internal',
    thread_id: meta.ask_id,
    correlation_id: meta.ask_id,
    summary: typeof meta.summary === 'string' ? meta.summary : '',
    verified_decision_id: typeof meta.verified_decision_id === 'string' ? meta.verified_decision_id : null,
    read_only: true,
  };
}

function legacyProjectMessageReplyMetaOf(text: string): ProjectMessageReplyMeta | null {
  const { meta } = splitMessageMeta<LegacyProjectAskReplyMeta>(text);
  if (meta === null || typeof meta.ask_id !== 'string' || typeof meta.target_project_id !== 'string') return null;
  return {
    delivery_id: meta.ask_id,
    status: meta.status === 'processed' ? 'processed' : 'unverified',
    from_project_id: meta.target_project_id,
    from_project_name: typeof meta.target_project_name === 'string' ? meta.target_project_name : '',
    reply_message_id: typeof meta.reply_message_id === 'string' ? meta.reply_message_id : null,
    truncated: meta.truncated === true,
    reason: typeof meta.reason === 'string' ? meta.reason : null,
  };
}

// The prompt envelope belongs to the Router. Keep the author's text and the quoted decision
// while hiding service annotations from both generations of conversation cards.
function projectMessageCardBody(text: string, meta: ProjectMessageMeta): string {
  const { body } = splitMessageMeta(text);
  const head = body.indexOf('\n\n');
  if (head < 0 || (!body.startsWith(PROJECT_MESSAGE_HEAD) && !body.startsWith('[跨项目只读问询]'))) return body; // i18n-ignore
  const content = body.slice(head + 2).trimEnd();
  if (!meta.verified_decision_id) return content;
  return content.replace(`\n- 决策 ${meta.verified_decision_id}「`, '\n- 决策「'); // i18n-ignore
}

function projectMessageReplyCardBody(text: string, meta: ProjectMessageReplyMeta): string {
  const { body } = splitMessageMeta(text);
  const suffix = `（消息 ${meta.reply_message_id}）`; // i18n-ignore
  return meta.truncated && meta.reply_message_id && body.endsWith(suffix) ? body.slice(0, -suffix.length) : body;
}

// One accepted message of the project: the owner's own words, or — when the service wrote the
// message — the row its own kind draws. A cross-project message and its receipt are read back
// from the metadata line the service put at the end; a message of either shape without it is not
// one of them and stays an ordinary event line. A row the retired read-only ask wrote is read
// with the legacy reader above and drawn with the same cards, never dropped. A receipt card
// carries no turn of its own, so it takes no trajectory; a message is a turn this project's
// Router works and keeps it — and its row state says how that turn stands.
function inboundItem(row: Message, trajectory: { messageId?: string }): Item {
  if (fromOwner(row.channel ?? '')) {
    return {
      key: `in:${row.id}`,
      kind: 'mine',
      ...(row.state === 'received' ? { queued: true } : row.router_receipt ? { receipt: row.router_receipt } : {}),
      text: row.text,
      ...attachmentsOf(row.attachments, row.expired_attachment_ids),
      ...referencesOf(row.references ? flattenComposerReferences(row.references) : undefined),
      ...(row.sender_origin ? { senderOrigin: row.sender_origin } : {}),
      ...trajectory,
      ...at(row.created_at),
    };
  }
  const state = row.state === null || row.state === undefined ? {} : { state: row.state };
  if ((row.channel ?? '') === PROJECT_MESSAGE_CHANNEL) {
    const meta = projectMessageMetaOf(row.text);
    if (meta) return { key: `in:${row.id}`, kind: 'project_message', meta, body: projectMessageCardBody(row.text, meta), ...state, ...trajectory, ...at(row.created_at) };
  }
  if ((row.channel ?? '') === LEGACY_PROJECT_ASK_CHANNEL) {
    const meta = legacyProjectMessageMetaOf(row.text);
    if (meta) return { key: `in:${row.id}`, kind: 'project_message', meta, body: projectMessageCardBody(row.text, meta), ...state, ...trajectory, ...at(row.created_at) };
  }
  if ((row.channel ?? '') === 'internal' && (row.external_id ?? '').startsWith(PROJECT_MESSAGE_REPLY_PREFIX)) {
    const meta = projectMessageReplyMetaOf(row.text);
    if (meta) return { key: `in:${row.id}`, kind: 'project_message_reply', meta, body: projectMessageReplyCardBody(row.text, meta), ...at(row.created_at) };
  }
  if ((row.channel ?? '') === 'internal' && (row.external_id ?? '').startsWith(LEGACY_PROJECT_ASK_REPLY_PREFIX)) {
    const meta = legacyProjectMessageReplyMetaOf(row.text);
    if (meta) return { key: `in:${row.id}`, kind: 'project_message_reply', meta, body: projectMessageReplyCardBody(row.text, meta), ...at(row.created_at) };
  }
  return { key: `in:${row.id}`, kind: 'note', text: eventHeadline(row.text), ...trajectory, ...at(row.created_at) };
}

// A retry may allocate a fresh outbound id while an older page is in flight.
// Keep every final row, but only the newest draft in a scope that has no final.
export function pruneReplyDrafts(rows: Map<string, Message>) {
  const latest = new Map<string, Message>();
  for (const row of rows.values()) {
    if (row.direction !== 'out' || !row.external_id.startsWith(REPLY)) continue;
    const key = [row.project_id, row.segment_id, row.lead_id, row.external_id].join('\0');
    const prev = latest.get(key);
    if (prev?.final === 1 || (prev && row.final === 0 && compareId(prev.id, row.id) > 0)) {
      if (row.final === 0) rows.delete(row.id);
    } else {
      if (prev?.final === 0) rows.delete(prev.id);
      latest.set(key, row);
    }
  }
}

function dedupeMessages(messages: Iterable<Message>): Message[] {
  const byId = new Map<string, Message>();
  for (const row of messages) {
    const prev = byId.get(row.id);
    if (!prev) {
      byId.set(row.id, row);
      continue;
    }
    // Never let a replayed draft overwrite a finalized reply with the same id.
    if (prev.direction === 'out' && prev.final === 1 && row.final === 0) continue;
    byId.set(row.id, {
      ...row,
      ...(row.attachments === undefined && row.expired_attachment_ids === undefined ? {
        attachments: prev.attachments,
        expired_attachment_ids: prev.expired_attachment_ids,
      } : {}),
      ...(row.references === undefined && prev.references !== undefined ? { references: prev.references } : {}),
      ...(row.sender_origin === undefined && prev.sender_origin !== undefined ? { sender_origin: prev.sender_origin } : {}),
    });
  }
  pruneReplyDrafts(byId);
  return [...byId.values()].sort((a, b) => compareId(a.id, b.id));
}

// A line whenever the conversation advances to a new day: a conversation read months later
// must not look like one long afternoon. A paired reply stays under the message it answers so
// answering a 23:59 message at 00:00 neither splits the Q&A block nor sends a later 23:59
// event back to "昨天"; date dividers are strictly monotonic.
function withDays(items: Item[], paired: ReadonlySet<string>): Item[] {
  const out: Item[] = [];
  let day: string | null = null;
  for (const item of items) {
    const when = paired.has(item.key) ? undefined : 'at' in item ? item.at : undefined;
    if (when) {
      const key = dayKey(when);
      if (day === null || key > day) {
        out.push({ key: `date:${item.key}`, kind: 'date', text: dateLabel(when) });
        day = key;
      }
    }
    out.push(item);
  }
  return out;
}

export function conversationItems({ messages, changes, approvals, sending, sendingAttachments, sendingReferences, cards = [] }: {
  cards?: readonly ConversationCard[];
  messages: Iterable<Message>;
  changes: ReadonlyMap<string, TurnChanges>;
  approvals: readonly Approval[];
  sending: string | null;
  sendingAttachments?: readonly ProjectFileSummary[];
  sendingReferences?: readonly ComposerReference[];
}): Item[] {
  const rows = dedupeMessages(messages);
  const repliesByTurn = new Map<string, Message[]>();
  for (const row of rows) {
    if (row.direction !== 'out' || !row.external_id.startsWith(REPLY)) continue;
    const turnId = row.external_id.slice(REPLY.length);
    const list = repliesByTurn.get(turnId);
    if (list) list.push(row);
    else repliesByTurn.set(turnId, [row]);
  }
  const visibleInbound = rows.filter(isVisibleInbound);
  const inboundById = new Map(visibleInbound.map((row) => [row.id, row]));
  // Anchor each turn's reply and task capsules after the last confirmed visible inbound
  // member on this page, rather than the first head message.
  const lastMemberOfTurn = new Map<string, Message>();
  for (const row of visibleInbound) {
    lastMemberOfTurn.set(row.id, row);
    const foreign = row.turn_message_id;
    if (typeof foreign !== 'string' || foreign === '' || foreign === row.id || !isConfirmedTurnState(row.state)) continue;
    const head = inboundById.get(foreign);
    if (head) {
      if (!isConfirmedTurnState(head.state) || !sameScope(head, row)) continue;
    } else {
      const prev = lastMemberOfTurn.get(foreign);
      if (prev && !sameScope(prev, row)) continue;
    }
    lastMemberOfTurn.set(foreign, row);
  }
  const anchoredReplyIds = new Set<string>();
  for (const [turnId, list] of repliesByTurn) {
    const anchor = lastMemberOfTurn.get(turnId);
    if (!anchor) continue;
    for (const reply of list) {
      if (sameScope(anchor, reply)) anchoredReplyIds.add(reply.id);
    }
  }
  const turnsAnchoredAt = new Map<string, string[]>();
  for (const [turnId, anchor] of lastMemberOfTurn) {
    const list = turnsAnchoredAt.get(anchor.id);
    if (list) list.push(turnId);
    else turnsAnchoredAt.set(anchor.id, [turnId]);
  }
  for (const list of turnsAnchoredAt.values()) {
    if (list.length > 1) list.sort(compareId);
  }

  const oldest = rows[0]?.id ?? null;
  const entries: ({ id: string; row: Message } | { id: string; card: Approval })[] = [
    ...rows.map((row) => ({ id: row.id, row })),
    // A question still open matters however old it is; an empty new topic must not dump
    // historical answered approvals from earlier segments.
    ...approvals.filter((card) => card.state === 'open' || (oldest !== null && card.id >= oldest)).map((card) => ({ id: card.id, card })),
  ].sort((a, b) => compareId(a.id, b.id));

  const paired = new Set<string>();
  const items = entries.flatMap((entry): Item[] => {
    if ('card' in entry) return [{ key: `card:${entry.card.id}`, kind: 'card', card: entry.card, ...at(entry.card.created_at) }];
    const { row } = entry;
    if (row.direction === 'out') {
      // Drawn under the last confirmed visible message of the turn it answers; orphan replies stay put.
      if (anchoredReplyIds.has(row.id)) return [];
      const turnInfo = row.external_id.startsWith(REPLY) ? changes.get(row.external_id.slice(REPLY.length)) : undefined;
      return [replyItem(row, false, turnInfo?.steps, turnInfo?.process)];
    }
    if (!isVisibleInbound(row)) return [];
    const trajectory = row.project_id && ['processing', 'processed', 'unverified'].includes(row.state ?? '') ? { messageId: row.id } : {};
    const drawn: Item[] = [inboundItem(row, trajectory)];
    for (const turnId of turnsAnchoredAt.get(row.id) ?? []) {
      const head = inboundById.get(turnId);
      const turnActive = head?.state === 'processing' || row.state === 'processing';
      for (const reply of repliesByTurn.get(turnId) ?? []) {
        if (!anchoredReplyIds.has(reply.id)) continue;
        const turnInfo = changes.get(turnId);
        const rendered = replyItem(reply, turnActive, turnInfo?.steps, turnInfo?.process);
        paired.add(rendered.key);
        drawn.push(rendered);
      }
      const turn = changes.get(turnId);
      if (turnId === row.id && row.state === 'unverified') {
        const hasTrace = Boolean(turn?.steps?.count || turn?.process?.count);
        drawn.push({
          key: `unverified:${row.id}`,
          kind: 'unverified',
          messageId: row.id,
          ...(hasTrace ? { ...(turn?.steps?.count ? { steps: turn.steps } : {}), ...(turn?.process?.count ? { process: turn.process } : {}), turnMessageId: turnId } : {}),
          changes: turn ? turn.changes : null,
          ...at(row.created_at),
        });
      }
      if (turn?.tasks.length) drawn.push({ key: `tasks:${turnId}`, kind: 'capsules', tasks: turn.tasks });
    }
    return drawn;
  });
  // Preserve reply/capsule anchoring while inserting receipts before the next later message.
  const receipts = cards.filter(card => card.at).sort((a, b) =>
    Date.parse(a.at!) - Date.parse(b.at!) || compareId(a.key, b.key));
  const transcript: Item[] = [];
  let next = 0;
  for (const item of items) {
    if ('at' in item && item.at) {
      const time = Date.parse(item.at);
      while (next < receipts.length && Date.parse(receipts[next]!.at!) < time) transcript.push(receipts[next++]!);
    }
    transcript.push(item);
  }
  transcript.push(...receipts.slice(next));
  if (sending !== null) transcript.push({ key: 'sending', kind: 'mine', text: sending, ...attachmentsOf(sendingAttachments), ...referencesOf(sendingReferences) });
  transcript.push(...cards.filter(card => !card.at));
  if (transcript.length === 0) transcript.push({ key: 'empty', kind: 'empty' });
  return withDays(transcript, paired);
}

export function summaryLine({ delivered, running, waiting }: { delivered: number; running: number; waiting: number }): string {
  const parts: string[] = [];
  if (delivered) parts.push(t('proj.conv.summaryDelivered', { count: delivered }));
  if (running) parts.push(t('proj.conv.summaryRunning', { count: running }));
  if (waiting) parts.push(t('proj.conv.summaryWaiting', { count: waiting }));
  return parts.length ? t('proj.conv.summarySinceOpen', { details: parts.join(t('proj.conv.summarySep')) }) : '';
}
