import { messagePages, initialPaging, MAX_LIVE_MESSAGES, withBoundedMessage, type ApplyPage, type MessagePage } from './message-pages';
import type { ConsoleTaskCreationIntent } from '@shared/review.ts';
// What the console keeps in step with the service while it is open: the conversation,
// from a snapshot plus what the stream pushes, and the word that everything else has to
// be read again (`changed`, sent after every change the ledger commits: whatever is on
// screen is read again, the rest is marked stale). The stream is best effort: after a
// break the page reads the snapshot again and says when it last heard anything; it keeps
// no cursor.
import type { Query, QueryClient } from '@tanstack/react-query';
import { t as translate } from '@shared/i18n.ts';
import type { SseChangedPayload, SseDeltaPayload, SseEventMap, SseEventName, SseTaskPayload } from '@shared/contracts/sse.ts';
import { api, ApiError, messageOf, operationKey, postMessage } from './api.ts';
import { hasTurn, isConfirmedTurnState, processing, summaryLine } from './conversation.ts';
import { PAGE, POLL_MS, stateQuery } from './queries.ts';
import { collectDomainQueryKeys, type QueryDomain } from './query-bus.ts';
import { composeWithQuotes, MAX_COMPOSER_QUOTES, trimQuoteExcerpt, type ComposerQuote, type QuoteSourceKey } from './quotes.ts';
import { composerReferenceKey, groupComposerReferences, MAX_MESSAGE_REFERENCES } from '@shared/composer-references.ts';
import type { ComposerReference } from '@shared/composer-references.ts';
import { MAX_ATTACHMENTS, withAttachment } from './file-reference';
import { appendSequencedLeadStep, type LeadStepStreamState } from './lead-process.ts';
import type { DraftAttachment, Message, ProjectFileSummary, Task, TurnChanges } from './types.ts';

const SNAPSHOT_SIZE = 50;
const BACKOFF_START_MS = 1000;
const BACKOFF_MAX_MS = 30_000;
const STREAM_IDLE_MS = 35_000;
// Changes come in bursts (a Run settles in several commits): one read again for all of them.
const GATHER_MS = 250;
const MAX_KEPT_CONVERSATIONS = 16;
const MAX_BACKLOG_EVENTS = 250;

const TASK_DRAFTS_STORAGE_KEY = 'tycho.taskDrafts';

const SSE_DOMAIN_MAP: Readonly<Record<string, readonly QueryDomain[]>> = {
  tasks: ['tasks'],
  overview: ['overview'],
  projects: ['projects'],
  agents: ['projects'],
  approvals: ['approvals'],
  'sign-in': ['sign-in'],
  accounts: ['accounts'],
  machines: ['machines'],
  nodes: ['machines'],
  quota: ['quota'],
  leads: ['leads'],
  triggers: ['triggers'],
  knowledge: ['knowledge'],
  wiki: ['knowledge'],
  skills: ['knowledge'],
  settings: ['settings'],
  state: ['state'],
  usage: ['usage'],
  outbox: ['overview', 'state'],
  files: ['files'],
  dispatch: ['tasks', 'overview', 'quota', 'state'],
  breakers: ['tasks', 'overview', 'state'],
};

// Maps an optional SSE `changed.domain` tag (single or comma-separated) into canonical
// QueryDomains. Returns null for absent, empty, `all`/`allPage`, or unknown values so callers
// fail safe into full non-lasting invalidation without ever missing a refresh.
function resolveChangedDomains(rawDomain: string | undefined): QueryDomain[] | null {
  if (!rawDomain) return null;
  const tokens = rawDomain.split(',').map((part) => part.trim().toLowerCase()).filter(Boolean);
  if (tokens.length === 0) return null;
  if (tokens.some(token => !Object.hasOwn(SSE_DOMAIN_MAP, token))) return null;
  return [...new Set(tokens.flatMap(token => SSE_DOMAIN_MAP[token]!))];
}

function loadTaskDrafts(): Map<string, string> {
  const map = new Map<string, string>();
  try {
    if (typeof sessionStorage === 'undefined') return map;
    const raw = sessionStorage.getItem(TASK_DRAFTS_STORAGE_KEY);
    if (!raw) return map;
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof value === 'string' && value.length > 0) map.set(key, value);
      }
    }
  } catch {
    // Ignore storage access or JSON parse errors; in-memory map still works.
  }
  return map;
}

function syncTaskDrafts(map: ReadonlyMap<string, string>): void {
  try {
    if (typeof sessionStorage === 'undefined') return;
    if (map.size === 0) sessionStorage.removeItem(TASK_DRAFTS_STORAGE_KEY);
    else sessionStorage.setItem(TASK_DRAFTS_STORAGE_KEY, JSON.stringify(Object.fromEntries(map)));
  } catch {
    // Ignore storage quota or restricted-context errors.
  }
}

const focusKey = (focus: Focus): string => `${focus.project}/${focus.lead ?? 'root'}/${focus.segment ?? ''}`;
const scopeDraftKey = (project: string, lead: string | null = null, segment: string | null = null): string => JSON.stringify([project, lead, segment]);

// The conversation in view (docs/design/project-sessions.md §1): a project's segment (root or
// a specific Domain Lead), or the scope's queue before it has one.
interface Focus {
  project: string;
  segment: string | null;
  lead?: string | null;
}

export interface LiveState {
  hasEarlier: boolean;
  loadingEarlier: boolean;
  earlierError: string | null;
  focus: Focus | null;
  subscriptionReady: boolean;
  routerSteps: ReadonlyMap<string, LeadStepStreamState>;
  // Whether the conversation in view has been read since the console opened. Until it has,
  // the page shows the shape of what is coming. Each conversation keeps what was last read of
  // it: one shown again starts from that, and is read again behind it.
  loaded: boolean;
  messages: ReadonlyMap<string, Message>;
  changes: ReadonlyMap<string, TurnChanges>;
  connected: boolean;
  lastUpdate: number | null;
  // What the owner sent and the service has not confirmed yet.
  sending: string | null;
  sendingAttachments: readonly ProjectFileSummary[];
  sendingReferences: readonly ComposerReference[];
  // What the owner has typed to the Router and not sent. Kept here and not by the page:
  // a walk to another page and back does not lose it.
  draft: string;
  attachments: readonly DraftAttachment[];
  // What the owner picked from the `/` and `@` menus and has not sent yet. Kept beside the
  // attachments and not in the text: a picked thing is a chip, not a token to keep in step with.
  references: readonly ComposerReference[];
  quotes: readonly ComposerQuote[];
  // Why the draft is a text that was sent and came back (and optional machine code such as MODEL_SELECTION_STALE).
  refused: string | null;
  refusedCode: string | null;
  // "Since you last opened": read once, before the first snapshot moves that moment.
  summary: string;
  error: string | null;
  // Increments when any per-task draft or quote changes so task composers re-sync cleanly.
  taskDraftVersion: number;
}

// The part of EventSource the console uses.
interface Source {
  addEventListener(type: string, listener: (event: { data: string }) => void): void;
  onopen: (() => void) | null;
  onerror: (() => void) | null;
  close(): void;
}

// One round of connection: a stream from the moment it is opened until it breaks or the
// console stops, and the events it pushed while its snapshot was being read. They wait:
// the snapshot may already be older than they are.
interface Round {
  checkingState: boolean;
  source: Source;
  reading: boolean;
  backlog: { key?: string; run: () => void }[];
  backlogOverflow: boolean;
  lastFrameAt: number;
}

type ChatDraft = Pick<LiveState, 'draft' | 'attachments' | 'references' | 'quotes'>;
const emptyDraft: ChatDraft = { draft: '', attachments: [], references: [], quotes: [] };

interface PendingSend {
  original: ChatDraft;
  project: string;
  lead: string | null;
  segment: string | null;
  text: string;
  attachments: readonly DraftAttachment[];
  externalId: string;
  references: readonly ComposerReference[];
  confirmed: boolean;
  awaiting: string | null;
}

interface LiveOptions {
  client: QueryClient;
  open?: (url: string) => Source;
  schedule?: (fn: () => void, delay: number) => unknown;
  cancel?: (timer: unknown) => void;
  now?: () => number;
  streamIdleMs?: number;
  // Waits out a burst of changes before reading again.
  gather?: (fn: () => void) => unknown;
}

export function createLive({
  client,
  open = (url) => new EventSource(url) as unknown as Source,
  schedule = (fn, delay) => setTimeout(fn, delay),
  cancel = (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
  now = Date.now,
  streamIdleMs = STREAM_IDLE_MS,
  gather = (fn) => setTimeout(fn, GATHER_MS),
}: LiveOptions) {
  const defaults = client.getDefaultOptions();
  client.setDefaultOptions({ ...defaults, queries: { staleTime: POLL_MS, ...defaults.queries } });
  let pages = messagePages();
  let state: LiveState = { ...initialPaging, focus: null, subscriptionReady: false, routerSteps: new Map(), loaded: false, messages: new Map(), changes: new Map(), connected: false, lastUpdate: null, sending: null, sendingAttachments: [], sendingReferences: [], draft: '', attachments: [], references: [], quotes: [], refused: null, refusedCode: null, summary: '', error: null, taskDraftVersion: 0 };
  const listeners = new Set<() => void>();
  // The round under way, if the console is connected or connecting. A read that comes
  // back to find another round, or none, belongs to a connection that is over: all of
  // it is dropped.
  let round: Round | undefined;
  // Pending optimistic sends scoped per project so Project A's send never appears in or
  // locks Project B's composer.
  const pendingSends = new Map<string, PendingSend>();
  // Keep an acknowledged row across a tab switch or an older snapshot in flight.
  // A snapshot containing its ID takes over; traffic without a snapshot stays bounded.
  const acknowledged = new Map<string, Message>();
  let backoff = BACKOFF_START_MS;
  let timer: unknown;
  let watchdog: unknown;
  // Goes up on every start and stop: what an earlier run still has under way is dropped.
  let run = 0;
  // What was typed to each project's Router and not sent, while another one is in view.
  const drafts = new Map<string, ChatDraft>();
  // A queue and its first ledger segment identify the same draft, including in-flight uploads.
  const firstSegments = new Map<string, string>();
  const focusDraftKey = (focus: Focus): string => {
    const queue = scopeDraftKey(focus.project, focus.lead ?? null);
    return focus.segment === firstSegments.get(queue) ? queue : scopeDraftKey(focus.project, focus.lead ?? null, focus.segment);
  };
  const lastSegment = new Map<string, string | null>();

  function readDraft(key: string): ChatDraft {
    const cached = drafts.get(key);
    if (cached) return cached;
    try {
      const value = JSON.parse(sessionStorage.getItem('tycho.chatDraft.' + key) ?? 'null') as ChatDraft | null;
      if (value && typeof value.draft === 'string' && Array.isArray(value.attachments) && Array.isArray(value.quotes) && Array.isArray(value.references)) {
        drafts.set(key, value);
        return value;
      }
    } catch { /* Storage may be unavailable in private tabs. */ }
    return emptyDraft;
  }

  function combineDrafts(first: ChatDraft, next: ChatDraft): ChatDraft {
    function unique<T>(items: readonly T[], id: (item: T) => string, limit: number) {
      return [...new Map(items.map(item => [id(item), item])).values()].slice(0, limit);
    }
    return {
      draft: [first.draft, next.draft].filter(Boolean).join('\n'),
      attachments: unique([...first.attachments, ...next.attachments], item => item.id, MAX_ATTACHMENTS),
      references: unique([...first.references, ...next.references], composerReferenceKey, MAX_MESSAGE_REFERENCES),
      quotes: unique([...first.quotes, ...next.quotes], item => item.id, MAX_COMPOSER_QUOTES),
    };
  }

  function storeDraft(key: string, value: ChatDraft): void {
    drafts.set(key, value);
    const pending = pendingSends.get(key);
    const recovery = pending ? combineDrafts(pending.original, value) : value;
    const storageKey = 'tycho.chatDraft.' + key;
    try {
      if (recovery.draft || recovery.attachments.length || recovery.references.length || recovery.quotes.length) {
        sessionStorage.setItem(storageKey, JSON.stringify(recovery));
      } else sessionStorage.removeItem(storageKey);
    } catch { /* Keep the live draft when browser storage is full or unavailable. */ }
  }

  function targetKey(project: string, lead: string | null, segment?: string | null): string {
    const focused = state.focus?.project === project && (state.focus.lead ?? null) === lead;
    const target = segment === undefined ? (focused ? state.focus?.segment : lastSegment.get(scopeDraftKey(project, lead))) : segment;
    return focusDraftKey({ project, lead, segment: target ?? null });
  }

  function changeDraft(patch: Partial<ChatDraft>, key = state.focus && focusDraftKey(state.focus)): void {
    const focused = state.focus && focusDraftKey(state.focus) === key;
    if (key) {
      storeDraft(key, { ...readDraft(key), ...patch });
      refusals.delete(key);
    }
    if (!key || focused) set({ ...patch, refused: null, refusedCode: null });
  }
  let nextQuoteSeq = 0;
  // What was typed & quoted into each task's follow-up/interjection composer, with revision
  // tracking so a late send ack never clears newer unsent edits.
  const taskDrafts = loadTaskDrafts();
  const taskQuotes = new Map<string, ComposerQuote[]>();
  const taskDraftRevisions = new Map<string, number>();
  // And why a text of a project's came back, while another one is in view.
  const refusals = new Map<string, { message: string; code: string | null }>();
  // What was last shown of each conversation read since the console opened (bounded LRU).
  const kept = new Map<string, Pick<LiveState, 'messages' | 'changes'>>();
  const pendingChanges = new Map<string, (query: Query) => boolean>();
  let lastChange = -Infinity;
  let subscribedBefore = false;
  let openingSummary: Promise<void> = Promise.resolve();

  const rememberConversation = (key: string, entry: Pick<LiveState, 'messages' | 'changes'>): void => {
    kept.delete(key);
    kept.set(key, entry);
    if (kept.size > MAX_KEPT_CONVERSATIONS) {
      const oldest = kept.keys().next().value;
      if (oldest !== undefined) kept.delete(oldest);
    }
  };

  const withAcknowledged = (focus: Focus, messages: ReadonlyMap<string, Message>): Map<string, Message> => {
    const next = new Map(messages);
    for (const row of acknowledged.values()) {
      if (row.project_id !== focus.project || (row.lead_id ?? null) !== (focus.lead ?? null)) continue;
      if (row.segment_id != null && focus.segment !== null && row.segment_id !== focus.segment) continue;
      if (!next.has(row.id)) next.set(row.id, row);
    }
    return next;
  };

  const pendingForFocus = (focus: Focus | null): PendingSend | undefined => {
    if (!focus) return undefined;
    return pendingSends.get(focusDraftKey(focus));
  };

  const bumpTaskDraftRevision = (taskId: string): number => {
    const next = (taskDraftRevisions.get(taskId) ?? 0) + 1;
    taskDraftRevisions.set(taskId, next);
    set({ taskDraftVersion: state.taskDraftVersion + 1 });
    return next;
  };

  // What a snapshot reads: the segment in view, the scope's queue before its first segment,
  // or the newest messages when no conversation is in view.
  const snapshotUrl = (focus: Focus | null): string =>
    focus?.segment ? `/api/messages?segment=${encodeURIComponent(focus.segment)}&limit=${SNAPSHOT_SIZE}`
      : focus ? `/api/messages?project=${encodeURIComponent(focus.project)}${focus.lead ? `&lead=${encodeURIComponent(focus.lead)}` : ''}&limit=${SNAPSHOT_SIZE}`
        : '/api/messages?limit=1';

  function set(patch: Partial<LiveState>): void {
    state = { ...state, ...patch };
    for (const listener of listeners) listener();
  }
  const showError = (text: string | null): void => { if (text !== state.error) set({ error: text }); };
  const refresh = (...keys: string[]): void => { for (const key of keys) void client.invalidateQueries({ queryKey: [key] }); };
  // The one way anything the console has read is read again after a change: what is on
  // screen now, the rest when it is next shown. When `changed.domain` names known domain(s),
  // only the matching queries are invalidated; empty or unknown signals fall back to full
  // non-lasting invalidation so nothing ever stays stale.
  function invalidate(payload?: SseChangedPayload): void {
    const domains = resolveChangedDomains(payload?.domains?.join(',') ?? payload?.domain);
    const project = payload?.project_id ?? undefined;
    const lead = payload?.lead_id;
    const keys = domains && collectDomainQueryKeys(domains, { projectId: project, leadId: lead });
    if (domains?.includes('quota') || domains?.includes('accounts')) keys?.push([PAGE, 'v1-quota']);
    function matches(query: Query): boolean {
      if (query.meta?.lasting === true) return false;
      if (!keys) return true;
      if (!keys.some(key => key.every((part, index) => part === query.queryKey[index]))) return false;
      const [page, name, id] = query.queryKey;
      if (!project || page !== PAGE || (name !== 'task' && name !== 'v1-dispatch-diagnostics')) return true;
      const task = client.getQueryData<{ task: Task }>([PAGE, 'task', id])?.task;
      return !task || (task.project_id === project && (lead === undefined || (task.lead_id ?? null) === lead));
    }
    // The Host already gathered the first frame. Keep subsequent frames on the trailing
    // read, even when an identical frame replaces this entry during a slow request.
    const first = !pendingChanges.size;
    const received = now();
    // Replacing a refetch makes an outstanding save wait for its replacement.
    // Leave it in the batch so later changes are still checked at collection.
    const early = first && received - lastChange >= GATHER_MS && payload && !document.hidden
      ? client.getQueryCache().findAll({ queryKey: [PAGE, 'project-leads'], type: 'active', predicate: matches })
        .filter(query => query.state.data === undefined || query.state.fetchStatus === 'idle')
      : [];
    lastChange = received;
    pendingChanges.set(JSON.stringify({ domains, project, lead }), query => !early.includes(query) && matches(query));
    if (!first) return;
    if (early.length) reread(query => early.includes(query));
    gather(() => {
      const changes = [...pendingChanges.values()];
      pendingChanges.clear();
      reread(query => changes.some(matches => matches(query)));
    });
  }

  function reread(predicate: (query: Query) => boolean): void {
    // TanStack otherwise shares the pre-change request when the first snapshot has no data yet.
    void client.cancelQueries({
      queryKey: [PAGE, 'project-leads'], type: 'active', fetchStatus: 'fetching',
      predicate: query => query.state.data === undefined && predicate(query),
    });
    void client.invalidateQueries({ predicate });
  }

  async function refreshChanges(id: string): Promise<void> {
    const mine = round;
    const targetFocus = state.focus ? focusKey(state.focus) : null;
    const turn = await api<TurnChanges>(`/api/messages/${id}/changes`);
    if (mine === round && (state.focus ? focusKey(state.focus) : null) === targetFocus) {
      set({ changes: new Map(state.changes).set(id, turn) });
    }
  }

  // False when the round ended while its snapshot was read: nothing of it was kept. Once the
  // stream is (re)connected, everything else is read again too; a conversation brought into
  // view reads only its own messages.
  async function snapshot(mine: Round, connecting: boolean, priorReads?: Set<Query>): Promise<boolean> {
    mine.reading = true;
    const scopePages = pages;
    const url = snapshotUrl(state.focus);
    try {
      const page = await api<MessagePage>(url);
      const { messages } = page;
      if (mine !== round) return false;
      const sending = reconcileSending(messages);
      // Another conversation came into view meanwhile: this read is not about it.
      if (scopePages !== pages) {
        if (sending) set(sending);
        mine.reading = false;
        return await snapshot(mine, connecting, priorReads);
      }
      // With no conversation in view the read is only what tells the service the owner has seen
      // the picture ("since you last opened"); its rows are nobody's to show.
      if (state.focus === null) set({ ...sending, lastUpdate: now() });
      else {
        for (const row of messages) acknowledged.delete(row.id);
        const merged = pages.snapshot(page, state);
        set({
          ...sending,
          ...merged,
          messages: withAcknowledged(state.focus, merged.messages),
          routerSteps: new Map([...state.routerSteps].filter(([id]) => messages.some((row) => row.state === 'processing' && (row.turn_message_id ?? row.id) === id))),
          loaded: true,
          lastUpdate: now(),
        });
      }
      // Also the first time: what changed between the page's own read and this stream
      // being opened was pushed to nobody.
      if (connecting && (priorReads || mine.checkingState)) {
        gather(() => {
          if (mine === round) reread(query => (!priorReads || priorReads.has(query)) && query.meta?.lasting !== true
            && !(mine.checkingState && query.queryKey[0] === stateQuery.queryKey[0]));
        });
      } else if (connecting) invalidate();
      return true;
    } catch (err) {
      if (mine !== round) return false;
      // If the user already switched to another conversation while this read failed, never
      // leave the new conversation stranded on a skeleton — read the new conversation instead.
      if (scopePages !== pages) {
        mine.reading = false;
        return await snapshot(mine, connecting, priorReads);
      }
      throw err;
    } finally {
      // Only what is this round's own: a later round has its own backlog and its own read.
      mine.reading = false;
      const waiting = mine.backlog;
      const overflowed = mine.backlogOverflow;
      mine.backlog = [];
      mine.backlogOverflow = false;
      if (mine === round) {
        if (overflowed) {
          void snapshot(mine, false).catch((err: unknown) => showError(messageOf(err)));
        } else {
          for (const item of waiting) item.run();
        }
      }
    }
  }

  function sendingState(): Pick<LiveState, 'sending' | 'sendingAttachments' | 'sendingReferences'> {
    const pending = pendingForFocus(state.focus);
    return {
      sending: pending?.text ?? null,
      sendingAttachments: pending?.attachments ?? [],
      sendingReferences: pending?.references ?? [],
    };
  }

  function rememberAcknowledged(row: Message): void {
    acknowledged.set(row.id, row);
    if (acknowledged.size > MAX_LIVE_MESSAGES) acknowledged.delete(acknowledged.keys().next().value!);
  }

  function reconcileSending(rows: readonly Message[]): ReturnType<typeof sendingState> | undefined {
    const visible = pendingForFocus(state.focus);
    for (const [key, pending] of pendingSends) {
      const confirmed = rows.find((row) => pending.awaiting !== null ? row.id === pending.awaiting
        : row.external_id === pending.externalId && row.direction === 'in' && row.channel === 'console'
          && row.project_id === pending.project && (row.lead_id ?? null) === pending.lead);
      if (!confirmed) continue;
      pending.confirmed = true;
      pendingSends.delete(key);
      storeDraft(key, readDraft(key));
      rememberAcknowledged(confirmed);
    }
    if (pendingForFocus(state.focus) !== visible) return sendingState();
  }

  function onMessage(row: Message): void {
    const existing = state.messages.get(row.id) ?? acknowledged.get(row.id);
    if (existing?.direction === 'out' && existing.final === 1 && row.final === 0) return;
    // An unhydrated status update (`processing`/`processed`) must never wipe attachments or
    // references already attached to the known row.
    const merged: Message = existing === undefined ? row : {
      ...row,
      ...(row.turn_message_id === undefined ? { turn_message_id: existing.turn_message_id } : {}),
      ...(row.attachments === undefined && row.expired_attachment_ids === undefined ? {
        attachments: existing.attachments,
        expired_attachment_ids: existing.expired_attachment_ids,
      } : {}),
      ...(row.references === undefined && existing.references !== undefined ? { references: existing.references } : {}),
    };
    if (acknowledged.has(row.id)) acknowledged.set(row.id, merged);
    const messages = withBoundedMessage(state.messages, merged, state.focus?.project ?? null, pages.protectedIds());
    let routerSteps = state.routerSteps;
    const turnId = merged.turn_message_id ?? merged.id;
    if (merged.direction === 'in' && merged.state !== 'processing' && routerSteps.has(turnId)
      && ![...messages.values()].some((row) => row.state === 'processing' && (row.turn_message_id ?? row.id) === turnId)) {
      const next = new Map(routerSteps);
      next.delete(turnId);
      routerSteps = next;
    }
    set({ ...reconcileSending([merged]), messages, routerSteps });
    if (merged.project_id && state.focus?.project === merged.project_id && (state.focus.lead ?? null) === (merged.lead_id ?? null)
      && merged.state !== existing?.state && (merged.state === 'processing' || existing?.state === 'processing')) {
      void client.invalidateQueries({ queryKey: [PAGE, 'project-leads', merged.project_id] });
    }
    if (hasTurn(merged)) {
      const changeTarget = merged.turn_message_id && isConfirmedTurnState(merged.state)
        ? merged.turn_message_id
        : merged.id;
      refreshChanges(changeTarget).catch(() => undefined);
    }
  }

  // A draft says which request it answers, in which project, lead and segment: several projects'
  // Routers and Domain Leads write at once, so nothing is guessed from whichever message is being handled.
  function onDelta({ message_id: id, text, reply_to: replyTo, project_id: project, segment_id: segment, lead_id: lead }: SseDeltaPayload): void {
    if (!id) return;
    const known = state.messages.get(id);
    if (known?.final === 1) return;
    // The first draft of a reply arrives before any row for it has been pushed.
    const row: Message = known ? { ...known, text }
      : { id, direction: 'out', external_id: replyTo ? `reply:${replyTo}` : `out:${id}`, text, final: 0, state: null, project_id: project ?? null, segment_id: segment ?? null, lead_id: lead ?? null };
    set({ messages: withBoundedMessage(state.messages, row, state.focus?.project ?? null, pages.protectedIds()) });
  }

  function onTask({ id, state: taskState }: SseTaskPayload): void {
    // The capsules say the new state at once; the rest is read again on the `changed` the
    // same commit sends.
    const changes = new Map<string, TurnChanges>();
    for (const [messageId, turn] of state.changes) {
      changes.set(messageId, { ...turn, tasks: turn.tasks.map((task) => (task.id === id ? { ...task, state: taskState } : task)) });
    }
    set({ changes });
    const turn = processing(state.messages.values());
    if (turn) refreshChanges(turn.turn_message_id ?? turn.id).catch(() => undefined);
  }

  function enqueueBacklog(mine: Round, entry: { key?: string; run: () => void }): void {
    if (entry.key) {
      const idx = mine.backlog.findIndex((item) => item.key === entry.key);
      if (idx !== -1) {
        mine.backlog[idx] = entry;
        return;
      }
    }
    if (mine.backlog.length >= MAX_BACKLOG_EVENTS) {
      mine.backlogOverflow = true;
      return;
    }
    mine.backlog.push(entry);
  }

  function clearWatchdog(): void {
    if (watchdog !== undefined) cancel(watchdog);
    watchdog = undefined;
  }

  function checkStream(): void {
    clearWatchdog();
    const mine = round;
    if (!mine || document.hidden) return;
    const remaining = streamIdleMs - (now() - mine.lastFrameAt);
    if (remaining <= 0) retry(mine);
    else watchdog = schedule(checkStream, remaining);
  }

  function connect(token: number, checkingState = false): void {
    if (token !== run) return;
    const mine: Round = { checkingState, source: open('/api/stream'), reading: false, backlog: [], backlogOverflow: false, lastFrameAt: now() };
    round = mine;
    checkStream();
    const heard = (): boolean => {
      if (mine !== round) return false;
      mine.lastFrameAt = now();
      return true;
    };
    mine.source.addEventListener('ping', heard);
    const on = <K extends SseEventName>(
      type: K,
      handler: (data: SseEventMap[K]) => void,
      coalesceKey?: (data: SseEventMap[K]) => string | undefined,
    ): void => mine.source.addEventListener(type, (event) => {
      if (!heard()) return;
      const data = JSON.parse(event.data) as SseEventMap[K];
      set({ lastUpdate: now() });
      if (mine.reading) {
        const key = coalesceKey?.(data);
        enqueueBacklog(mine, { ...(key ? { key } : {}), run: () => handler(data) });
      } else {
        handler(data);
      }
    });
    on(
      'delta',
      onDelta,
      (d) => (d.message_id ? `delta:${d.message_id}` : undefined),
    );
    on('message', (data) => onMessage(data as Message));
    on('task', onTask);
    on('changed', invalidate, (data) => `changed:${JSON.stringify(data)}`);
    on('router_step', (payload) => {
      const { project_id, lead_id, message_id } = payload;
      if (!state.focus || state.focus.project !== project_id || (state.focus.lead ?? null) !== lead_id) return;
      const belongs = [...state.messages.values()].some((row) => row.state === 'processing'
        && (row.turn_message_id ?? row.id) === message_id && (row.project_id ?? project_id) === project_id
        && (row.lead_id ?? null) === lead_id && (row.segment_id ?? null) === state.focus?.segment);
      if (!belongs) return;
      const next = appendSequencedLeadStep(state.routerSteps.get(message_id), state.changes.get(message_id)?.steps?.count ?? 0, payload);
      set({ routerSteps: new Map(state.routerSteps).set(message_id, next) });
    });
    mine.source.onopen = () => {
      if (!heard()) return;
      const priorReads = subscribedBefore ? undefined : new Set(client.getQueryCache().getAll());
      subscribedBefore = true;
      if (!state.subscriptionReady) set({ subscriptionReady: true });
      mine.reading = true;
      openingSummary.then(() => mine === round ? snapshot(mine, true, priorReads) : false).then(
        (keptSnapshot) => {
          if (!keptSnapshot || mine !== round) return;
          backoff = BACKOFF_START_MS;
          set({ connected: true });
        },
        (err: unknown) => {
          if (mine !== round) return;
          showError(messageOf(err));
          // The reason may be one the banner explains, and state answers when little else does.
          if (!mine.checkingState) refresh('state');
          retry(mine);
        },
      );
    };
    mine.source.onerror = () => retry(mine);
  }

  // From 1 second to 30, doubling: the service may be restarting, or the network gone.
  // The broken stream is closed before anything else: a browser would connect it again
  // by itself, and there would be two.
  function retry(failed: Round): void {
    if (failed !== round) return;
    const token = run;
    clearWatchdog();
    round = undefined;
    failed.source.close();
    set({ connected: false, subscriptionReady: true });
    timer = schedule(() => {
      timer = undefined;
      // EventSource hides the status; this is how an expired login is noticed.
      void client.fetchQuery({ ...stateQuery, staleTime: 0, retry: false }).catch(() => undefined);
      connect(token, true);
    }, backoff);
    backoff = Math.min(backoff * 2, BACKOFF_MAX_MS);
  }

  return {
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getState: (): LiveState => state,
    showError,

    start(): void {
      const token = ++run;
      document.addEventListener('visibilitychange', checkStream);
      // Before the first snapshot: reading one is what moves "last opened" forward.
      openingSummary = api<{ delivered: number; running: number; waiting: number }>('/api/summary')
        .then((counts) => { if (token === run) set({ summary: summaryLine(counts) }); }, (err: unknown) => { if (token === run) showError(messageOf(err)); });
      queueMicrotask(() => connect(token));
    },

    stop(): void {
      run += 1;
      if (state.loadingEarlier) set({ loadingEarlier: false });
      document.removeEventListener('visibilitychange', checkStream);
      clearWatchdog();
      if (timer !== undefined) cancel(timer);
      timer = undefined;
      const stopped = round;
      round = undefined;
      stopped?.source.close();
      backoff = BACKOFF_START_MS;
    },

    // What is typed to the Router. Typing over a text that came back lets its reason go.
    type(text: string): void {
      changeDraft({ draft: text });
    },

    addAttachment(file: DraftAttachment, lead?: string | null, segment?: string | null): boolean {
      const project = file.project_id || state.focus?.project;
      const key = project ? targetKey(project, lead === undefined && state.focus?.project === project ? state.focus.lead ?? null : lead ?? null, segment) : null;
      const attachments = withAttachment(key ? readDraft(key).attachments : state.attachments, file);
      if (attachments) changeDraft({ attachments }, key);
      return Boolean(attachments);
    },

    removeAttachment(fileId: string): void {
      changeDraft({ attachments: state.attachments.filter(file => file.id !== fileId) });
    },

    addReference(reference: ComposerReference): boolean {
      if (state.references.length >= MAX_MESSAGE_REFERENCES || state.references.some(item => composerReferenceKey(item) === composerReferenceKey(reference))) return false;
      changeDraft({ references: [...state.references, reference] });
      return true;
    },

    removeReference(reference: ComposerReference): void {
      changeDraft({ references: state.references.filter(item => composerReferenceKey(item) !== composerReferenceKey(reference)) });
    },

    clearReferences(): void {
      changeDraft({ references: [] });
    },

    addQuote(input: { source: string; sourceKey?: QuoteSourceKey; excerpt: string }, targetProject?: string, targetLead?: string | null): boolean {
      const excerpt = trimQuoteExcerpt(input.excerpt);
      if (!excerpt) return false;
      const project = targetProject ?? state.focus?.project;
      const lead = targetLead === undefined && project === state.focus?.project ? state.focus?.lead : targetLead;
      const key = project ? targetKey(project, lead ?? null) : null;
      const current = key ? readDraft(key).quotes : state.quotes;
      if (current.length >= MAX_COMPOSER_QUOTES) return false;
      changeDraft({ quotes: [...current, { ...input, source: input.source.trim(), excerpt, id: 'q-' + Array.from(crypto.getRandomValues(new Uint32Array(3))).join('-'), reply: '' }] }, key);
      return true;
    },

    updateQuoteReply(id: string, reply: string): void {
      changeDraft({ quotes: state.quotes.map(item => item.id === id ? { ...item, reply } : item) });
    },

    removeQuote(id: string): void {
      changeDraft({ quotes: state.quotes.filter(item => item.id !== id) });
    },

    clearQuotes(): void {
      changeDraft({ quotes: [] });
    },

    typeFor(project: string | null, text: string, lead?: string | null): void {
      changeDraft({ draft: text }, project ? targetKey(project, lead ?? null) : undefined);
    },

    appendText(project: string, lead: string | null, segment: string | null, text: string): void {
      const key = targetKey(project, lead, segment);
      changeDraft({ draft: [readDraft(key).draft, text].filter(Boolean).join('\n') }, key);
    },

    getTaskDraft(taskId: string): string {
      return taskDrafts.get(taskId) ?? '';
    },

    getTaskDraftRevision(taskId: string): number {
      return taskDraftRevisions.get(taskId) ?? 0;
    },

    setTaskDraft(taskId: string, text: string): number {
      if (!taskId) return 0;
      if (text === '') taskDrafts.delete(taskId);
      else taskDrafts.set(taskId, text);
      syncTaskDrafts(taskDrafts);
      return bumpTaskDraftRevision(taskId);
    },

    getTaskQuotes(taskId: string): readonly ComposerQuote[] {
      return taskQuotes.get(taskId) ?? [];
    },

    addTaskQuote(taskId: string, input: { source: string; sourceKey?: QuoteSourceKey; excerpt: string }): boolean {
      if (!taskId) return false;
      const excerpt = trimQuoteExcerpt(input.excerpt);
      if (!excerpt) return false;
      const current = taskQuotes.get(taskId) ?? [];
      if (current.length >= MAX_COMPOSER_QUOTES) return false;
      const quote: ComposerQuote = {
        id: `tq-${++nextQuoteSeq}`,
        source: input.source.trim(),
        ...(input.sourceKey ? { sourceKey: input.sourceKey } : {}),
        excerpt,
        reply: '',
      };
      taskQuotes.set(taskId, [...current, quote]);
      bumpTaskDraftRevision(taskId);
      return true;
    },

    updateTaskQuoteReply(taskId: string, quoteId: string, reply: string): void {
      const current = taskQuotes.get(taskId);
      if (!current) return;
      let changed = false;
      const next = current.map((existing) => {
        if (existing.id !== quoteId) return existing;
        changed = true;
        return { ...existing, reply };
      });
      if (!changed) return;
      taskQuotes.set(taskId, next);
      bumpTaskDraftRevision(taskId);
    },

    removeTaskQuote(taskId: string, quoteId: string): void {
      const current = taskQuotes.get(taskId);
      if (!current) return;
      const next = current.filter((existing) => existing.id !== quoteId);
      if (next.length === current.length) return;
      if (next.length > 0) taskQuotes.set(taskId, next);
      else taskQuotes.delete(taskId);
      bumpTaskDraftRevision(taskId);
    },

    clearTaskQuotes(taskId: string): void {
      if (!taskId || !taskQuotes.has(taskId)) return;
      taskQuotes.delete(taskId);
      bumpTaskDraftRevision(taskId);
    },

    clearTaskDraft(taskId: string, expectedRevision?: number): boolean {
      if (!taskId) return false;
      const currentRev = taskDraftRevisions.get(taskId) ?? 0;
      if (expectedRevision !== undefined && currentRev !== expectedRevision) {
        return false;
      }
      const hadAnything = taskDrafts.has(taskId) || taskQuotes.has(taskId);
      taskDrafts.delete(taskId);
      taskQuotes.delete(taskId);
      syncTaskDrafts(taskDrafts);
      if (hadAnything) bumpTaskDraftRevision(taskId);
      return true;
    },

    async loadEarlier(apply: ApplyPage = commit => commit()) {
      if (!state.focus || state.loadingEarlier || !state.hasEarlier) return;
      const mine = pages;
      const token = run;
      await mine.earlier(
        snapshotUrl(state.focus), () => state, set,
        () => mine === pages && token === run, apply,
      );
    },

    // Brings a conversation into view: its own messages are read again, and the box holds what
    // was typed to that project's Router or Domain Lead before. Null: none is in view.
    focusOn(focus: Focus | null, firstSegment?: string): void {
      if (focus) {
        const queue = scopeDraftKey(focus.project, focus.lead ?? null);
        if (firstSegment) firstSegments.set(queue, firstSegment);
        else if (state.focus?.project === focus.project && (state.focus.lead ?? null) === (focus.lead ?? null)
          && state.focus.segment === null && focus.segment && !firstSegments.has(queue)) {
          firstSegments.set(queue, focus.segment);
        }
      }
      const same = (focus?.project ?? null) === (state.focus?.project ?? null)
        && (focus?.lead ?? null) === (state.focus?.lead ?? null)
        && (focus?.segment ?? null) === (state.focus?.segment ?? null);
      if (same) return;
      if (focus) lastSegment.set(scopeDraftKey(focus.project, focus.lead ?? null), focus.segment);
      const nextKey = focus ? focusDraftKey(focus) : null;
      const { draft, attachments, references, quotes } = nextKey ? readDraft(nextKey) : emptyDraft;
      const ref = nextKey ? refusals.get(nextKey) : undefined;
      if (state.focus && state.loaded && !pages.protectedIds()) rememberConversation(focusKey(state.focus), { messages: state.messages, changes: state.changes });
      // A scope's queue that has just been given its first segment is the same conversation.
      const grown = focus !== null && state.loaded
        && state.focus?.project === focus.project
        && (state.focus.lead ?? null) === (focus.lead ?? null)
        && state.focus.segment === null;
      const back = focus === null ? undefined : grown ? { messages: state.messages, changes: state.changes } : kept.get(focusKey(focus));
      pages = messagePages();
      const pending = pendingForFocus(focus);
      set({
        focus, ...initialPaging, draft, attachments, references, quotes,
        refused: ref?.message ?? null, refusedCode: ref?.code ?? null,
        sending: pending?.text ?? null, sendingAttachments: pending?.attachments ?? [], sendingReferences: pending?.references ?? [],
        loaded: back !== undefined, messages: focus ? withAcknowledged(focus, back?.messages ?? new Map()) : new Map(),
        changes: back?.changes ?? new Map(), routerSteps: new Map(),
      });
      const mine = round;
      if (focus && mine && !mine.reading) snapshot(mine, false).catch((err: unknown) => showError(messageOf(err)));
    },

    clearRefused(): void {
      const key = state.focus && focusDraftKey(state.focus);
      if (key) refusals.delete(key);
      if (state.refused !== null || state.refusedCode !== null) set({ refused: null, refusedCode: null });
    },

    // Sends the draft. False when the service did not take it: the text is the draft
    // again, with the reason. Carries the user-seen model CAS version without re-fetching.
    async send(intent?: ConsoleTaskCreationIntent, opts?: { expectedModelVersion?: number; topic?: string | null }): Promise<boolean> {
      const { draft: rawDraft, quotes, attachments, references, focus } = state;
      const text = composeWithQuotes(rawDraft, quotes, translate);
      const project = focus?.project, lead = focus?.lead ?? null, segment = focus?.segment ?? null;
      if (project === undefined) {
        if (text.trim() === '' && attachments.length === 0 && references.length === 0) return false;
        set({ refused: translate('core.live.requireProjectPage'), refusedCode: null });
        return false;
      }
      const scopeKeyStr = focusDraftKey({ project, lead, segment });
      if ((text.trim() === '' && attachments.length === 0 && references.length === 0) || pendingSends.has(scopeKeyStr)) return false;
      const attachmentIds = attachments.map((file) => file.id), externalId = operationKey();
      const original = { draft: rawDraft, quotes, attachments, references };
      const pending: PendingSend = { original, project, lead, segment, text, attachments, references, externalId, confirmed: false, awaiting: null };
      pendingSends.set(scopeKeyStr, pending);
      storeDraft(scopeKeyStr, emptyDraft);
      set({ sending: text, sendingAttachments: attachments, sendingReferences: references, draft: '', attachments: [], references: [], quotes: [], refused: null, refusedCode: null, error: null });
      try {
        const topic = opts?.topic !== undefined ? opts.topic : segment;
        const body = {
          text, project_id: project, ...(topic ? { topic } : {}), ...(intent ? { task_intent: intent } : {}),
          ...(opts?.expectedModelVersion === undefined ? {} : { expected_model_version: opts.expectedModelVersion }),
          ...(lead ? { lead_id: lead } : {}), ...(attachmentIds.length > 0 ? { attachment_ids: attachmentIds } : {}), ...(references.length > 0 ? { references } : {}),
        };
        const { id } = await postMessage(body, externalId);
        if (pending.confirmed) return true;
        const origin = { project, lead, segment };
        const row: Message = state.messages.get(id) ?? kept.get(focusKey(origin))?.messages.get(id) ?? {
          id, direction: 'in', channel: 'console', external_id: externalId, text, state: 'received',
          project_id: project, lead_id: lead, segment_id: segment, created_at: new Date(now()).toISOString(),
          ...(attachments.length > 0 ? { attachments: [...attachments] } : {}),
          ...(references.length > 0 ? { references: groupComposerReferences(references) } : {}),
        };
        pending.awaiting = id;
        set({ ...reconcileSending([row]), ...(state.focus && { messages: withAcknowledged(state.focus, state.messages) }) });
        return true;
      } catch (err) {
        if (pending.confirmed) return true;
        if (pendingSends.get(scopeKeyStr) === pending) pendingSends.delete(scopeKeyStr);
        // Ahead of anything begun meanwhile from another page: neither text nor attachments are lost.
        const recovered = combineDrafts(original, readDraft(scopeKeyStr));
        storeDraft(scopeKeyStr, recovered);
        const code = err instanceof ApiError && typeof err.body.code === 'string' ? err.body.code : (err instanceof ApiError && err.status === 409 ? 'CONFLICT' : null);
        const reason = code === 'MODEL_SELECTION_STALE' ? translate('chat.modelStale') : messageOf(err);
        refusals.set(scopeKeyStr, { message: reason, code });
        if (state.focus && focusDraftKey(state.focus) === scopeKeyStr) set({ ...sendingState(), ...recovered, refused: reason, refusedCode: code });
        return false;
      }
    },

    clearRouterSteps(messageId: string): void {
      if (!state.routerSteps.has(messageId)) return;
      const next = new Map(state.routerSteps); next.delete(messageId); set({ routerSteps: next });
    },
  };
}

export type Live = ReturnType<typeof createLive>;
