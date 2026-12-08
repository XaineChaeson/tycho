import type { ConsoleTaskCreationIntent } from '@shared/review.ts';
// What the console keeps in step with the service while it is open: the conversation,
// from a snapshot plus what the stream pushes, and the word that everything else has to
// be read again (`changed`, sent after every change the ledger commits: whatever is on
// screen is read again, the rest is marked stale). The stream is best effort: after a
// break the page reads the snapshot again and says when it last heard anything; it keeps
// no cursor.
import type { Query, QueryClient, QueryKey } from '@tanstack/react-query';
import { t as translate } from '@shared/i18n.ts';
import type { SseChangedPayload, SseDeltaPayload, SseEventMap, SseEventName, SseTaskPayload } from '@shared/contracts/sse.ts';
import { api, messageOf, post, postMessage } from './api.ts';
import { buildTurnChangesMap, hasTurn, isConfirmedTurnState, processing, summaryLine } from './conversation.ts';
import { PAGE, POLL_MS } from './queries.ts';
import { collectDomainQueryKeys, type QueryDomain } from './query-bus.ts';
import { composeWithQuotes, MAX_COMPOSER_QUOTES, trimQuoteExcerpt, type ComposerQuote, type QuoteSourceKey } from './quotes.ts';
import { composerReferenceKey, groupComposerReferences, MAX_MESSAGE_REFERENCES } from '@shared/composer-references.ts';
import type { ComposerReference } from '@shared/composer-references.ts';
import type { Message, NormalizedEvent, ProjectFileSummary, Task, TurnChanges } from './types.ts';

const SNAPSHOT_SIZE = 50;
const BACKOFF_START_MS = 1000;
const BACKOFF_MAX_MS = 30_000;
const STREAM_IDLE_MS = 35_000;
// Changes come in bursts (a Run settles in several commits): one read again for all of them.
const GATHER_MS = 250;
const MAX_ATTACHMENTS = 8;
const MAX_KEPT_CONVERSATIONS = 16;
const MAX_BACKLOG_EVENTS = 250;
const MAX_LIVE_MESSAGES = 200;
const TASK_DRAFTS_STORAGE_KEY = 'tycho.taskDrafts';

const SSE_DOMAIN_MAP: Readonly<Record<string, readonly QueryDomain[]>> = {
  tasks: ['tasks'],
  overview: ['overview'],
  projects: ['projects'],
  agents: ['projects'],
  approvals: ['approvals'],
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
  const resolved: QueryDomain[] = [];
  for (const token of tokens) {
    if (token === 'all' || token === 'allpage') return null;
    if (!Object.hasOwn(SSE_DOMAIN_MAP, token)) return null;
    const mapped = SSE_DOMAIN_MAP[token]!;
    for (const domain of mapped) {
      if (!resolved.includes(domain)) resolved.push(domain);
    }
  }
  return resolved.length > 0 ? resolved : null;
}

function v1DomainExtraKeys(domains: readonly QueryDomain[]): QueryKey[] {
  const extra: QueryKey[] = [];
  if (domains.includes('quota') || domains.includes('accounts')) extra.push([PAGE, 'v1-quota']);
  return extra;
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
const scopeDraftKey = (project: string, lead?: string | null): string => (lead ? `${project}::${lead}` : project);

// The conversation in view (docs/design/project-sessions.md §1): a project's segment (root or
// a specific Domain Lead), or the scope's queue before it has one.
interface Focus {
  project: string;
  segment: string | null;
  lead?: string | null;
}

export interface LiveState {
  focus: Focus | null;
  subscriptionReady: boolean;
  routerSteps: ReadonlyMap<string, { events: readonly NormalizedEvent[]; count: number }>;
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
  attachments: readonly ProjectFileSummary[];
  // What the owner picked from the `/` and `@` menus and has not sent yet. Kept beside the
  // attachments and not in the text: a picked thing is a chip, not a token to keep in step with.
  references: readonly ComposerReference[];
  quotes: readonly ComposerQuote[];
  // Why the draft is a text that was sent and came back.
  refused: string | null;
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
  source: Source;
  reading: boolean;
  backlog: { key?: string; run: () => void }[];
  backlogOverflow: boolean;
  lastFrameAt: number;
}

interface PendingSend {
  project: string;
  lead: string | null;
  segment: string | null;
  text: string;
  attachments: readonly ProjectFileSummary[];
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
  let state: LiveState = { focus: null, subscriptionReady: false, routerSteps: new Map(), loaded: false, messages: new Map(), changes: new Map(), connected: false, lastUpdate: null, sending: null, sendingAttachments: [], sendingReferences: [], draft: '', attachments: [], references: [], quotes: [], refused: null, summary: '', error: null, taskDraftVersion: 0 };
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
  const drafts = new Map<string, string>();
  const draftAttachments = new Map<string, ProjectFileSummary[]>();
  const draftReferences = new Map<string, ComposerReference[]>();
  const draftQuotes = new Map<string, ComposerQuote[]>();
  let nextQuoteSeq = 0;
  // What was typed & quoted into each task's follow-up/interjection composer, with revision
  // tracking so a late send ack never clears newer unsent edits.
  const taskDrafts = loadTaskDrafts();
  const taskQuotes = new Map<string, ComposerQuote[]>();
  const taskDraftRevisions = new Map<string, number>();
  // And why a text of a project's came back, while another one is in view.
  const refusals = new Map<string, string>();
  // What was last shown of each conversation read since the console opened (bounded LRU).
  const kept = new Map<string, Pick<LiveState, 'messages' | 'changes'>>();
  let gathering = false;
  let pendingAll = false;
  const pendingChanges = new Map<string, { keys: QueryKey[]; project?: string; lead?: string | null }>();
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
    const key = scopeDraftKey(focus.project, focus.lead ?? null);
    const pending = pendingSends.get(key);
    if (!pending) return undefined;
    // Match exact segment, or a project/lead queue that just created its first segment.
    if (pending.segment === null || focus.segment === null || pending.segment === focus.segment) {
      return pending;
    }
    return undefined;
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
    if (domains === null) pendingAll = true;
    else {
      const project = payload?.project_id ?? undefined;
      const lead = payload?.lead_id;
      const keys = [...collectDomainQueryKeys(domains, { projectId: project, leadId: lead }), ...v1DomainExtraKeys(domains)];
      pendingChanges.set(JSON.stringify({ domains, project, lead }), { keys, project, lead });
    }
    if (gathering) return;
    gathering = true;
    gather(() => {
      gathering = false;
      const full = pendingAll;
      const changes = [...pendingChanges.values()];
      pendingAll = false;
      pendingChanges.clear();
      void client.invalidateQueries({ predicate: (query) => {
        if (query.meta?.lasting === true) return false;
        if (full) return true;
        const [page, name, id] = query.queryKey;
        const detail = page === PAGE && (name === 'task' || name === 'v1-dispatch-diagnostics');
        const task = detail ? client.getQueryData<{ task: Task }>([PAGE, 'task', id])?.task : undefined;
        return changes.some(({ keys, project, lead }) =>
          (!project || !task || (task.project_id === project && (lead === undefined || (task.lead_id ?? null) === lead)))
          && keys.some((key) => key.every((part, index) => part === query.queryKey[index])));
      } });
    });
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
    const url = snapshotUrl(state.focus);
    try {
      const { messages, changes: committed = {} } = await api<{ messages: Message[]; changes?: Record<string, TurnChanges> }>(url);
      if (mine !== round) return false;
      const rows = new Map(messages.map((row) => [row.id, row]));
      const sending = reconcileSending(messages);
      // Another conversation came into view meanwhile: this read is not about it.
      if (snapshotUrl(state.focus) !== url) {
        if (sending) set(sending);
        mine.reading = false;
        return await snapshot(mine, connecting, priorReads);
      }
      // With no conversation in view the read is only what tells the service the owner has seen
      // the picture ("since you last opened"); its rows are nobody's to show.
      if (state.focus === null) set({ ...sending, lastUpdate: now() });
      else {
        for (const id of rows.keys()) acknowledged.delete(id);
        set({
          ...sending,
          messages: withAcknowledged(state.focus, rows),
          changes: buildTurnChangesMap(messages, committed),
          routerSteps: new Map([...state.routerSteps].filter(([id]) => messages.some((row) => row.state === 'processing' && (row.turn_message_id ?? row.id) === id))),
          loaded: true,
          lastUpdate: now(),
        });
      }
      // Also the first time: what changed between the page's own read and this stream
      // being opened was pushed to nobody.
      if (connecting && priorReads) {
        gather(() => {
          if (mine === round) void client.invalidateQueries({ predicate: (query) => priorReads.has(query) && query.meta?.lasting !== true });
        });
      } else if (connecting) invalidate();
      return true;
    } catch (err) {
      if (mine !== round) return false;
      // If the user already switched to another conversation while this read failed, never
      // leave the new conversation stranded on a skeleton — read the new conversation instead.
      if (snapshotUrl(state.focus) !== url) {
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
      rememberAcknowledged(confirmed);
    }
    if (pendingForFocus(state.focus) !== visible) return sendingState();
  }

  const withBoundedMessage = (map: ReadonlyMap<string, Message>, row: Message): Map<string, Message> => {
    const next = new Map(map);
    next.set(row.id, row);
    if (next.size > MAX_LIVE_MESSAGES) {
      const activeProject = state.focus?.project ?? null;
      // Prefer evicting messages belonging to non-focused projects first so unrelated traffic
      // never grows unboundedly or pushes the active conversation out of memory.
      for (const [id, msg] of next) {
        if (next.size <= MAX_LIVE_MESSAGES) break;
        if (activeProject !== null && msg.project_id != null && msg.project_id !== activeProject) {
          next.delete(id);
        }
      }
      for (const id of next.keys()) {
        if (next.size <= MAX_LIVE_MESSAGES) break;
        next.delete(id);
      }
    }
    return next;
  };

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
    const messages = withBoundedMessage(state.messages, merged);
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
    set({ messages: withBoundedMessage(state.messages, row) });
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

  function connect(token: number): void {
    if (token !== run) return;
    const mine: Round = { source: open('/api/stream'), reading: false, backlog: [], backlogOverflow: false, lastFrameAt: now() };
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
    on('router_step', ({ project_id, lead_id, message_id, event, turn_count }) => {
      if (!state.focus || state.focus.project !== project_id || (state.focus.lead ?? null) !== lead_id) return;
      const belongs = [...state.messages.values()].some((row) => row.state === 'processing'
        && (row.turn_message_id ?? row.id) === message_id && (row.project_id ?? project_id) === project_id
        && (row.lead_id ?? null) === lead_id && (row.segment_id ?? null) === state.focus?.segment);
      if (!belongs) return;
      const prev = state.routerSteps.get(message_id);
      const count = Math.max(turn_count ?? 0, (prev?.count ?? state.changes.get(message_id)?.steps?.count ?? 0) + (event.kind === 'tool.start' && turn_count === undefined ? 1 : 0));
      const events = [...prev?.events ?? [], event].slice(-64);
      set({ routerSteps: new Map(state.routerSteps).set(message_id, { events, count }) });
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
          refresh('state');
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
      api('/api/state').catch(() => undefined);
      connect(token);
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
      if (state.focus) {
        const key = scopeDraftKey(state.focus.project, state.focus.lead ?? null);
        drafts.set(key, text);
        refusals.delete(key);
      }
      set({ draft: text, refused: null });
    },

    addAttachment(file: ProjectFileSummary, lead?: string | null): void {
      const projectId = file.project_id || state.focus?.project;
      if (!projectId) {
        if (state.attachments.some((existing) => existing.id === file.id)) return;
        if (state.attachments.length >= MAX_ATTACHMENTS) return;
        set({ attachments: [...state.attachments, file], refused: null });
        return;
      }
      const targetLead = lead === undefined ? (state.focus?.project === projectId ? state.focus.lead ?? null : null) : lead;
      const key = scopeDraftKey(projectId, targetLead);
      const isFocused = state.focus?.project === projectId && (state.focus.lead ?? null) === targetLead;
      const current = isFocused ? state.attachments : (draftAttachments.get(key) ?? []);
      if (current.some((existing) => existing.id === file.id)) return;
      if (current.length >= MAX_ATTACHMENTS) return;
      const next = [...current, file];
      draftAttachments.set(key, next);
      refusals.delete(key);
      if (isFocused) {
        set({ attachments: next, refused: null });
      }
    },

    removeAttachment(fileId: string): void {
      const next = state.attachments.filter((existing) => existing.id !== fileId);
      if (next.length === state.attachments.length) return;
      if (state.focus) {
        const key = scopeDraftKey(state.focus.project, state.focus.lead ?? null);
        if (next.length > 0) draftAttachments.set(key, next);
        else draftAttachments.delete(key);
        refusals.delete(key);
      }
      set({ attachments: next, refused: null });
    },

    // A picked `/` or `@` reference. Returns false when the message already carries it or is
    // full, so the box can say why rather than dropping it silently.
    addReference(reference: ComposerReference): boolean {
      if (state.focus === null) {
        if (state.references.length >= MAX_MESSAGE_REFERENCES) return false;
        if (state.references.some((existing) => composerReferenceKey(existing) === composerReferenceKey(reference))) return false;
        set({ references: [...state.references, reference], refused: null });
        return true;
      }
      const key = scopeDraftKey(state.focus.project, state.focus.lead ?? null);
      const current = state.references;
      if (current.length >= MAX_MESSAGE_REFERENCES) return false;
      if (current.some((existing) => composerReferenceKey(existing) === composerReferenceKey(reference))) return false;
      const next = [...current, reference];
      draftReferences.set(key, next);
      refusals.delete(key);
      set({ references: next, refused: null });
      return true;
    },

    removeReference(reference: ComposerReference): void {
      const wanted = composerReferenceKey(reference);
      const next = state.references.filter((existing) => composerReferenceKey(existing) !== wanted);
      if (next.length === state.references.length) return;
      if (state.focus) {
        const key = scopeDraftKey(state.focus.project, state.focus.lead ?? null);
        if (next.length > 0) draftReferences.set(key, next);
        else draftReferences.delete(key);
        refusals.delete(key);
      }
      set({ references: next, refused: null });
    },

    clearReferences(): void {
      if (state.references.length === 0) return;
      if (state.focus) draftReferences.delete(scopeDraftKey(state.focus.project, state.focus.lead ?? null));
      set({ references: [], refused: null });
    },

    addQuote(input: { source: string; sourceKey?: QuoteSourceKey; excerpt: string }, targetProject?: string, targetLead?: string | null): boolean {
      const excerpt = trimQuoteExcerpt(input.excerpt);
      if (!excerpt) return false;
      const quote: ComposerQuote = {
        id: `q-${++nextQuoteSeq}`,
        source: input.source.trim(),
        ...(input.sourceKey ? { sourceKey: input.sourceKey } : {}),
        excerpt,
        reply: '',
      };
      const projectId = targetProject ?? state.focus?.project;
      if (!projectId) {
        if (state.quotes.length >= MAX_COMPOSER_QUOTES) return false;
        set({ quotes: [...state.quotes, quote], refused: null });
        return true;
      }
      const resolvedLead = targetLead !== undefined
        ? (targetLead ?? null)
        : (state.focus?.project === projectId ? (state.focus.lead ?? null) : null);
      const key = scopeDraftKey(projectId, resolvedLead);
      const isFocused = state.focus?.project === projectId && (state.focus.lead ?? null) === resolvedLead;
      const current = isFocused ? state.quotes : (draftQuotes.get(key) ?? []);
      if (current.length >= MAX_COMPOSER_QUOTES) return false;
      const next = [...current, quote];
      draftQuotes.set(key, next);
      refusals.delete(key);
      if (isFocused) set({ quotes: next, refused: null });
      return true;
    },

    updateQuoteReply(quoteId: string, reply: string): void {
      let changed = false;
      const next = state.quotes.map((existing) => {
        if (existing.id !== quoteId) return existing;
        changed = true;
        return { ...existing, reply };
      });
      if (!changed) return;
      if (state.focus) {
        const key = scopeDraftKey(state.focus.project, state.focus.lead ?? null);
        draftQuotes.set(key, next);
        refusals.delete(key);
      }
      set({ quotes: next, refused: null });
    },

    removeQuote(quoteId: string): void {
      const next = state.quotes.filter((existing) => existing.id !== quoteId);
      if (next.length === state.quotes.length) return;
      if (state.focus) {
        const key = scopeDraftKey(state.focus.project, state.focus.lead ?? null);
        if (next.length > 0) draftQuotes.set(key, next);
        else draftQuotes.delete(key);
        refusals.delete(key);
      }
      set({ quotes: next, refused: null });
    },

    clearQuotes(): void {
      if (state.quotes.length === 0) return;
      if (state.focus) draftQuotes.delete(scopeDraftKey(state.focus.project, state.focus.lead ?? null));
      set({ quotes: [] });
    },

    // Begins a text for a project's Router or Domain Lead, which may not be the one in view yet.
    typeFor(project: string | null, text: string, lead?: string | null): void {
      const targetLead = lead ?? null;
      if (project === null) {
        set({ draft: text, refused: null });
        if (state.focus) drafts.set(scopeDraftKey(state.focus.project, state.focus.lead ?? null), text);
        return;
      }
      const key = scopeDraftKey(project, targetLead);
      if (state.focus?.project === project && (state.focus.lead ?? null) === targetLead) {
        set({ draft: text, refused: null });
        drafts.set(key, text);
        return;
      }
      drafts.set(key, text);
      refusals.delete(key);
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

    // Brings a conversation into view: its own messages are read again, and the box holds what
    // was typed to that project's Router or Domain Lead before. Null: none is in view.
    focusOn(focus: Focus | null): void {
      const same = (focus?.project ?? null) === (state.focus?.project ?? null)
        && (focus?.lead ?? null) === (state.focus?.lead ?? null)
        && (focus?.segment ?? null) === (state.focus?.segment ?? null);
      if (same) return;
      if (state.focus) {
        const prevKey = scopeDraftKey(state.focus.project, state.focus.lead ?? null);
        drafts.set(prevKey, state.draft);
        if (state.attachments.length > 0) draftAttachments.set(prevKey, [...state.attachments]);
        else draftAttachments.delete(prevKey);
        if (state.references.length > 0) draftReferences.set(prevKey, [...state.references]);
        else draftReferences.delete(prevKey);
        if (state.quotes.length > 0) draftQuotes.set(prevKey, [...state.quotes]);
        else draftQuotes.delete(prevKey);
        if (state.refused === null) refusals.delete(prevKey);
        else refusals.set(prevKey, state.refused);
      }
      const nextKey = focus ? scopeDraftKey(focus.project, focus.lead ?? null) : null;
      const draft = nextKey ? drafts.get(nextKey) ?? '' : '';
      const attachments = nextKey ? draftAttachments.get(nextKey) ?? [] : [];
      const references = nextKey ? draftReferences.get(nextKey) ?? [] : [];
      const quotes = nextKey ? draftQuotes.get(nextKey) ?? [] : [];
      const refused = nextKey ? refusals.get(nextKey) ?? null : null;
      if (state.focus && state.loaded) rememberConversation(focusKey(state.focus), { messages: state.messages, changes: state.changes });
      // A scope's queue that has just been given its first segment is the same conversation.
      const grown = focus !== null && state.loaded
        && state.focus?.project === focus.project
        && (state.focus.lead ?? null) === (focus.lead ?? null)
        && state.focus.segment === null;
      const back = focus === null ? undefined : grown ? { messages: state.messages, changes: state.changes } : kept.get(focusKey(focus));
      const pending = pendingForFocus(focus);
      set({
        focus,
        draft,
        attachments,
        references,
        quotes,
        refused,
        sending: pending?.text ?? null,
        sendingAttachments: pending?.attachments ?? [],
        sendingReferences: pending?.references ?? [],
        loaded: back !== undefined,
        messages: focus ? withAcknowledged(focus, back?.messages ?? new Map()) : new Map(),
        changes: back?.changes ?? new Map(),
        routerSteps: new Map(),
      });
      const mine = round;
      if (focus && mine && !mine.reading) snapshot(mine, false).catch((err: unknown) => showError(messageOf(err)));
    },

    // Sends the draft. False when the service did not take it: the text is the draft
    // again, with the reason.
    async send(intent?: ConsoleTaskCreationIntent): Promise<boolean> {
      const rawDraft = state.draft;
      const quotes = state.quotes;
      const text = composeWithQuotes(rawDraft, quotes, translate);
      const attachments = state.attachments;
      const references = state.references;
      const project = state.focus?.project;
      const lead = state.focus?.lead ?? null;
      const segment = state.focus?.segment ?? null;
      if (project === undefined) {
        if (text.trim() === '' && attachments.length === 0 && references.length === 0) return false;
        set({ refused: translate('core.live.requireProjectPage') });
        return false;
      }
      const scopeKeyStr = scopeDraftKey(project, lead);
      if ((text.trim() === '' && attachments.length === 0 && references.length === 0) || pendingSends.has(scopeKeyStr)) return false;
      drafts.delete(scopeKeyStr);
      draftAttachments.delete(scopeKeyStr);
      draftReferences.delete(scopeKeyStr);
      draftQuotes.delete(scopeKeyStr);
      const attachmentIds = attachments.map((file) => file.id);
      const externalId = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, '0')).join('');
      const pending: PendingSend = { project, lead, segment, text, attachments, references, externalId, confirmed: false, awaiting: null };
      pendingSends.set(scopeKeyStr, pending);
      set({ sending: text, sendingAttachments: attachments, sendingReferences: references, draft: '', attachments: [], references: [], quotes: [], refused: null, error: null });
      try {
        const body = {
          text,
          project_id: project,
          ...(intent ? { task_intent: intent } : {}),
          ...(lead ? { lead_id: lead } : {}),
          ...(attachmentIds.length > 0 ? { attachment_ids: attachmentIds } : {}),
          ...(references.length > 0 ? { references } : {}),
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
        const sending = reconcileSending([row]);
        set({
          ...sending,
          ...(state.focus && { messages: withAcknowledged(state.focus, state.messages) }),
        });
        return true;
      } catch (err) {
        if (pending.confirmed) return true;
        if (pendingSends.get(scopeKeyStr) === pending) {
          pendingSends.delete(scopeKeyStr);
        }
        // Ahead of anything begun meanwhile from another page: neither text nor attachments are lost.
        // Back in that scope's box, ahead of anything typed there since.
        const isFocused = state.focus !== null && scopeDraftKey(state.focus.project, state.focus.lead ?? null) === scopeKeyStr;
        const back = [rawDraft, isFocused ? state.draft : drafts.get(scopeKeyStr) ?? ''].filter(Boolean).join('\n');
        const currentAttachments = isFocused ? state.attachments : draftAttachments.get(scopeKeyStr) ?? [];
        const currentReferences = isFocused ? state.references : draftReferences.get(scopeKeyStr) ?? [];
        const currentQuotes = isFocused ? state.quotes : draftQuotes.get(scopeKeyStr) ?? [];
        const mergedQuotes = [...quotes, ...currentQuotes].slice(0, MAX_COMPOSER_QUOTES);
        const mergedAttachments: ProjectFileSummary[] = [];
        for (const item of [...attachments, ...currentAttachments]) {
          if (!mergedAttachments.some((existing) => existing.id === item.id) && mergedAttachments.length < MAX_ATTACHMENTS) {
            mergedAttachments.push(item);
          }
        }
        const mergedReferences: ComposerReference[] = [];
        for (const item of [...references, ...currentReferences]) {
          const key = composerReferenceKey(item);
          if (!mergedReferences.some((existing) => composerReferenceKey(existing) === key) && mergedReferences.length < MAX_MESSAGE_REFERENCES) {
            mergedReferences.push(item);
          }
        }
        if (isFocused) {
          if (mergedAttachments.length > 0) draftAttachments.set(scopeKeyStr, mergedAttachments);
          if (mergedReferences.length > 0) draftReferences.set(scopeKeyStr, mergedReferences);
          if (mergedQuotes.length > 0) draftQuotes.set(scopeKeyStr, mergedQuotes);
          set({ ...sendingState(), draft: back, attachments: mergedAttachments, references: mergedReferences, quotes: mergedQuotes, refused: messageOf(err) });
        } else {
          drafts.set(scopeKeyStr, back);
          if (mergedAttachments.length > 0) draftAttachments.set(scopeKeyStr, mergedAttachments);
          if (mergedReferences.length > 0) draftReferences.set(scopeKeyStr, mergedReferences);
          if (mergedQuotes.length > 0) draftQuotes.set(scopeKeyStr, mergedQuotes);
          refusals.set(scopeKeyStr, messageOf(err));
        }
        return false;
      }
    },
  };
}

export type Live = ReturnType<typeof createLive>;
