import { localeMap, t } from './i18n.ts';
import type { NormalizedEvent } from './adapter-types.ts';
import type { SseRouterStepPayload } from './contracts/sse.ts';

export const ROUTER_RECEIPT = 'tycho.dev/call-id';

export const ROUTER_CALL_RESULT_TEXT = localeMap({
  returned: 'sh.trajectory.callResult.returned',
  refused: 'sh.trajectory.callResult.refused',
  failed: 'sh.trajectory.callResult.failed',
  interrupted: 'sh.trajectory.callResult.interrupted',
});

export interface RouterCallTrace {
  id: string;
  name: string;
  message_ids: string[];
  started_at: string;
  request: string | null;
  result: string | null;
  result_state: 'returned' | 'refused' | 'interrupted' | 'failed' | null;
  finished_at: string | null;
  receipt_confirmed: boolean;
  committed: { action: string; task_id: string | null; run_id: string | null; at: string }[];
}

export type RouterExchangeOutcome = 'completed' | 'failed' | 'interrupted' | 'exited' | 'not_sent';

export interface RouterToolCatalog {
  basis: 'service_available';
  tools: { name: string; description: string; inputSchema: unknown }[];
}

export interface RouterTurnTrace {
  message_id: string;
  turn_message_id: string;
  exchanges: {
    id: string;
    phase: 'material' | 'request';
    started_at: string;
    finished_at: string | null;
    outcome: RouterExchangeOutcome | null;
    template: string;
    tool_catalog: RouterToolCatalog | null;
    input: string;
    output: string | null;
  }[];
  calls: RouterCallTrace[];
  next_call: string | null;
}

// What one turn's tool calls add up to, for the conversation's one-line capsule: how many, and
// when the first started and the last finished. A turn with no call carries none of these.
export interface RouterStepSummary {
  count: number;
  started_at: string | null;
  finished_at: string | null;
}

// One Router tool call's receipt, read once for both entry points (the Host's own HTTP tool call
// and a machine's MCP call): what the ledger files the round as, what it keeps as the result, and
// the answer the caller gets back carrying this call's id. A refusal is the call's own; a client
// that went away mid-call is an interrupted round; anything else returned.
export function routerCallReceipt<Result extends { isError?: boolean }>(
  result: Result,
  { callId, storedText, clientGone }: { callId: string; storedText: string | null; clientGone: boolean },
): { state: NonNullable<RouterCallTrace['result_state']>; text: string | null; reply: Result & { _meta: Record<string, string> } } {
  return {
    state: result.isError === true ? 'refused' : clientGone ? 'interrupted' : 'returned',
    text: result.isError === true ? null : storedText,
    reply: { ...result, _meta: { [ROUTER_RECEIPT]: callId } },
  };
}

// One Router `router_call` row as the live step stream reads it: never the stored `result`.
export interface RouterStepRow {
  id: string;
  message_id: string;
  project_id: string;
  lead_id: string | null;
  name: string;
  request: string | null;
  started_at: string;
  finished_at: string | null;
  result_state: RouterCallTrace['result_state'];
}

const STEP_FIELDS: readonly string[] = ['title', 'action', 'task_id', 'project_id', 'name', 'path', 'cite', 'q', 'ref'];
const STEP_FIELD_MAX = 40;

function stepArguments(request: string | null): Record<string, unknown> {
  if (request === null) return {};
  try {
    const parsed = JSON.parse(request) as unknown;
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

// The last segment of a path or citation: `topics/dmob-10.md@abc` → `dmob-10.md`.
function stepTail(value: string): string {
  const withoutCommit = value.split('@')[0] ?? value;
  const tail = withoutCommit.split('/').filter(Boolean).at(-1) ?? withoutCommit;
  return tail.trim();
}

// One short line for a Router step. Pure and total: a malformed request still names the call,
// and nothing here reads a result or a secret (the request is already redacted).
export function routerStepTitle(name: string, request: string | null): string {
  const args = stepArguments(request);
  if (name === 'create_task') {
    const title = typeof args.title === 'string' ? args.title.trim() : '';
    return title === '' ? t('sh.trajectory.step.createTaskPlain') : t('sh.trajectory.step.createTask', { title });
  }
  if (name === 'read_wiki' || name === 'write_wiki') {
    const source = name === 'read_wiki' ? args.cite : args.path;
    const tail = typeof source === 'string' ? stepTail(source) : '';
    const read = name === 'read_wiki';
    if (tail === '') return read ? t('sh.trajectory.step.readWikiPlain') : t('sh.trajectory.step.writeWikiPlain');
    return read ? t('sh.trajectory.step.readWiki', { tail }) : t('sh.trajectory.step.writeWiki', { tail });
  }
  for (const field of STEP_FIELDS) {
    const value = args[field];
    if (typeof value !== 'string' || value.trim() === '') continue;
    const text = value.trim();
    return t('sh.trajectory.step.call', {
      name,
      detail: text.length > STEP_FIELD_MAX ? `${text.slice(0, STEP_FIELD_MAX)}…` : text,
    });
  }
  return t('sh.trajectory.step.callPlain', { name });
}

export function routerStepCall(row: Pick<RouterStepRow, 'name' | 'request'>) {
  const title = routerStepTitle(row.name, row.request);
  return { category: 'other' as const, name: row.name, title, ...(row.request === null ? {} : { input: row.request }) };
}

// The `router_step` payload for one call, at its start or its end. `input` is the redacted
// request the ledger already holds; a result body is never part of a step.
export function routerStepEvent(row: RouterStepRow, phase: 'start' | 'end'): SseRouterStepPayload {
  const call = routerStepCall(row);
  const event: NormalizedEvent = phase === 'start'
    ? { kind: 'tool.start', id: row.id, ...call }
    : { kind: 'tool.end', id: row.id, isError: row.result_state !== 'returned', call };
  return {
    message_id: row.message_id,
    project_id: row.project_id,
    lead_id: row.lead_id,
    event,
  };
}
