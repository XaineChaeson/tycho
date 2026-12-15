// Which of the console's read domains a committed change touches, and the scope it belongs to.
// The names are the ones the console's stream already maps (`SSE_DOMAIN_MAP` in
// console/src/lib/live.ts); a change this table does not recognise yields no domain, which the
// publisher turns into "everything" — a refresh that is too wide is safe, one that is too narrow
// is not.
import type { CommitNews } from './db.ts';
import type { SseChangedPayload } from '../shared/contracts/sse.ts';

const DOMAIN_RULES: readonly (readonly [RegExp, readonly string[]])[] = [
  [/^task\./, ['tasks', 'overview']],
  [/^run\./, ['tasks', 'overview']],
  // A message moving through its states is drawn by the conversation's own events, but the
  // project's moving/waiting counts and the decision board read it too.
  [/^message\./, ['projects', 'overview']],
  [/^router\./, ['state', 'tasks']],
  // Project updates include inherited grants and routing. Commit news carries no field diff.
  [/^project\.update$/, ['projects', 'tasks', 'state', 'leads']],
  [/^project\./, ['projects', 'tasks', 'state']],
  [/^approval\./, ['approvals', 'tasks']],
  [/^(?:login|account)\./, ['accounts', 'quota', 'state']],
  [/^(?:machine|node|pool|compute)\./, ['machines', 'accounts', 'quota']],
  [/^trigger\./, ['triggers']],
  [/^(?:wiki|skill|knowledge)\./, ['knowledge']],
  [/^(?:setting|config|action_card)\./, ['approvals', 'settings']],
  [/^usage\./, ['usage']],
  [/^(?:outbox|push)\./, ['overview', 'state']],
];

// The domains a commit's changes belong to, or null when any action is unknown.
export function changedDomainsOf(actions: readonly string[]): string[] | null {
  const domains = new Set<string>();
  for (const action of actions) {
    const rule = DOMAIN_RULES.find(([pattern]) => pattern.test(action));
    if (rule === undefined) return null;
    for (const domain of rule[1]) domains.add(domain);
  }
  return domains.size === 0 ? null : [...domains];
}

// The `changed` frame's payload. Every change of the commit sharing one project/lead narrows the
// payload to it; several scopes (or a change belonging to none) leave the scope out altogether.
export function changedPayloadOf(news: CommitNews): SseChangedPayload {
  const domains = changedDomainsOf(news.actions);
  if (domains === null) return {};
  const payload: SseChangedPayload = { domains, domain: domains.join(',') };
  if (news.scopes.length !== 1) return payload;
  const scope = news.scopes[0]!;
  return { ...payload, project_id: scope.project_id, lead_id: scope.lead_id };
}
