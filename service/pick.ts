// Which of the logins a Task may run as takes its next Run. The pattern is the one
// reverse proxies and LLM gateways use: an ordered list of fallbacks, a member that
// failed sits out for a while and is then let one request through to try, and among
// those that can take work the order is kept without letting the first one queue alone.
// Candidate facts come from the local ledger and login store. Picking never probes or writes.
import { resolveTaskTier, resolveTier, type TierId } from '../shared/tiers.ts';
import type { Login, LoginStore } from '../runner/snapshot.ts';
import type { Wait } from '../shared/labels.ts';
import { parseReviewOf } from './review.ts';
import type { OutReason } from '../shared/review.ts';
import type { PlacedBy } from '../shared/tasks.ts';
import type { Ledger, TaskRow } from './ledger.ts';
import { loginRefused } from './ledger.ts';
import { quotaPeersOf, quotaRouteOf } from './quota-group.ts';
import { matchDispatchSlot, quotaPressureOf, type TierDispatchSlots } from '../shared/dispatch-slots.ts';

// One read of occupancy and subscription facts for a set of logins. Peer readings may
// contribute to a verified subscription without exposing the peer to the caller.
export function loginStandings(ledger: Ledger, store: LoginStore, candidates: readonly Login[], projectId: string | null,
  at: number, tier: TierId | null = null, slots?: TierDispatchSlots, except?: string) {
  const all = store.list();
  const states = ledger.loginStates();
  const counts = ledger.loginOccupancy(candidates.map(login => login.id), projectId, except);
  const peers = quotaPeersOf(all.map(login => {
    const state = states.get(login.id);
    return { executor: login.executor, state, route: quotaRouteOf(login, state, tier) };
  }), at);
  return candidates.map(login => {
    const state = states.get(login.id);
    const quota = peers.of(login.executor, state, quotaRouteOf(login, state, tier));
    const q = quotaPressureOf(quota.windows, at);
    const match = matchDispatchSlot(login, slots, all, id => states.get(id)?.identity, tier, tier ? resolveTier(tier, login)?.value : undefined);
    const count = counts.get(login.id);
    return {
      id: login.id, executor: login.executor, login, match, quota, quota_kind: q.kind,
      active: count?.active_runs_global ?? 0, active_runs_project: count?.active_runs_project ?? 0,
      maxRuns: login.maxRuns, restUntil: quota.restUntil, pressure: q.pressure, usage: q.peakUsage,
      slot: match.slot === 'off' ? undefined : match.slot,
      credentialMissing: login.credential === 'missing',
      credentialRejected: loginRefused(state, ledger.accountCredentialRef(login.id)),
    };
  });
}

// Match the stored matrix against all verified identities. Only authorized candidates
// are returned; a pin bypasses slot priority, as it does at Run creation.
export function taskCandidates(ledger: Ledger, store: LoginStore, task: TaskRow) {
  const failover = ledger.earlyFailoverPlacement(task);
  const allowed = failover?.loginIds ?? ledger.loginPool(task).ids;
  if (task.login_id !== null && !allowed.includes(task.login_id)) return [];
  const raw = candidateLogins(task, allowed, store, ledger.loginOrder(task.tier, task.project_id));
  if (task.login_id !== null || !task.tier) return raw;
  const slots = ledger.taskDispatchPolicy(task.tier, task.project_id).slots;
  if (!slots) return raw;
  const all = store.list();
  const states = ledger.loginStates();
  return raw.filter(login => matchDispatchSlot(login, slots, all, id => states.get(id)?.identity, task.tier,
    resolveTaskTier(task, login)?.value).slot !== 'off');
}

export type { Wait } from '../shared/labels.ts';

// One login a Task may run as, as it stands at this moment.
export interface Candidate {
  id: string;
  // The executor this login runs: what a Task's soft preference names.
  executor?: string;
  // Runs on it that have not ended.
  active: number;
  // The owner's ceiling on those. Absent means none.
  maxRuns?: number;
  // Resting after a used-up quota until this moment, in milliseconds. Past or absent: not resting.
  restUntil?: number;
  // The largest share used, 0 to 1, among its subscription quota windows that have not started over.
  usage?: number;
  // Burn-rate scarcity score (lower = preferred when active count ties).
  // Computed by `quotaPressureOf()` so expiring subscriptions are used ahead of scarce long-horizon
  // or unknown/pay-as-you-go accounts.
  pressure?: number;
  // No machine of it answered when it was last asked.
  noMachine?: boolean;
  // Stays unavailable until the owner replaces or clears the credential.
  credentialRejected?: boolean;
  credentialMissing?: boolean;
  // Optional priority slot (1 = P1 primary load-balanced, 2 = P2 fallback).
  // When present on any candidate, pickLogin performs Least-Active -> Quota-Aware load balancing
  // within each slot and strict failover across slots.
  slot?: 1 | 2;
}

interface PickOptions {
  now: number;
  // How many more Runs a login may hold than any login after it before the next Task
  // goes to the one after. A very large number is strict order.
  lead: number;
  // A login whose usage has reached this share is used only when no other can be.
  warnAt: number;
  // The executor a Task asks to try first (roles-and-tiers.md): a soft preference that only
  // narrows the group that already won, and is dropped in silence when nothing in it matches.
  preferExecutor?: string;
}

const resting = (candidate: Candidate, now: number): boolean => candidate.restUntil !== undefined && candidate.restUntil > now;
const full = (candidate: Candidate): boolean => candidate.maxRuns !== undefined && candidate.active >= candidate.maxRuns;

// The subset of a group the Task prefers, or the whole group when none of it is the executor
// asked for: a preference never narrows a group to nothing, and never waits for one that is
// not there.
const preferred = (pool: readonly Candidate[], prefer: string | undefined): readonly Candidate[] => {
  if (prefer === undefined) return pool;
  const matching = pool.filter((candidate) => candidate.executor === prefer);
  return matching.length > 0 ? matching : pool;
};

export const nearQuotaLimit = (candidate: Candidate, warnAt: number): boolean =>
  candidate.usage !== undefined && candidate.usage >= warnAt;

// Whether a login could be given a Run at all right now.
export function blockedBy(candidate: Candidate, now: number) {
  if (candidate.credentialMissing) return 'missing_credential';
  if (candidate.credentialRejected) return 'rejected';
  if (resting(candidate, now)) return 'resting';
  if (full(candidate)) return 'full';
  if (candidate.noMachine) return 'no_machine';
  return null;
}

export const usable = (candidate: Candidate, now: number): boolean => blockedBy(candidate, now) === null;

// `candidates` are in the order to try them in — the tier's global order, or a group of it
// (roles-and-tiers.md). The answer is the login to try, or what the Task is waiting for
// when none can be tried.
export function pickLogin(candidates: readonly Candidate[], { now, lead, warnAt, preferExecutor }: PickOptions): { pick: string } | { wait: Wait } {
  const open = candidates.filter((candidate) => usable(candidate, now));
  if (open.length === 0) {
    const rejected = candidates.filter((candidate) => candidate.credentialRejected && !candidate.credentialMissing).map(({ id }) => id);
    const missing = candidates.filter((candidate) => candidate.credentialMissing).map(({ id }) => id);
    const available = candidates.filter((candidate) => !candidate.credentialRejected && !candidate.credentialMissing);
    const rests = available.filter((candidate) => resting(candidate, now)).sort((a, b) => a.restUntil! - b.restUntil!);
    const others = available.filter((candidate) => !resting(candidate, now));
    return {
      wait: {
        rest: rests[0] ? { login: rests[0].id, until: new Date(rests[0].restUntil!).toISOString() } : null,
        full: others.filter(full).map(({ id }) => id),
        no_machine: others.filter((candidate) => !full(candidate)).map(({ id }) => id),
        ...(rejected.length ? { rejected } : {}),
        ...(missing.length ? { missing_credentials: missing } : {}),
      },
    };
  }
  // Priority-slot mode: Least-Active -> Burn-Rate Pressure load balancing within each slot,
  // strict failover from P1 to P2 when P1 has no fresh (or usable) candidates.
  if (candidates.some((candidate) => candidate.slot !== undefined)) {
    const scoreOf = (candidate: Candidate): number =>
      candidate.pressure ?? (candidate.usage !== undefined ? candidate.usage : 0.65);
    const pickBest = (pool: readonly Candidate[]): Candidate => {
      let best = pool[0]!;
      for (const each of pool.slice(1)) {
        if (each.active < best.active) {
          best = each;
          continue;
        }
        if (each.active === best.active) {
          if (scoreOf(each) < scoreOf(best)) best = each;
        }
      }
      return best;
    };
    const isFresh = (candidate: Candidate): boolean => !nearQuotaLimit(candidate, warnAt);
    // The slot that wins is decided first and unchanged: the preference only picks inside it,
    // so a Task that asks for an executor which has fallen to P2 still waits for P1's turn.
    for (const targetSlot of [1, 2, undefined] as const) {
      const inSlot = preferred(open.filter((candidate) => candidate.slot === targetSlot && isFresh(candidate)), preferExecutor);
      if (inSlot.length > 0) return { pick: pickBest(inSlot).id };
    }
    for (const targetSlot of [1, 2, undefined] as const) {
      const inSlot = preferred(open.filter((candidate) => candidate.slot === targetSlot), preferExecutor);
      if (inSlot.length > 0) return { pick: pickBest(inSlot).id };
    }
  }
  // Legacy linear order:
  // A login close to using its quota up would likely lose the Run halfway: it is kept
  // for when nothing else can take the Task.
  const fresh = open.filter((candidate) => !nearQuotaLimit(candidate, warnAt));
  const group = preferred(fresh.length > 0 ? fresh : open, preferExecutor);
  // The first login that would not, with this Run, hold more than `lead` Runs above any
  // login after it. The last one always qualifies.
  const pick = group.find((candidate, index) => group.slice(index + 1).every((later) => candidate.active - later.active < lead))!;
  return { pick: pick.id };
}

// The logins a Task may run as, in order of preference. A Task that names a login is pinned
// to it and waits for it. One that names none takes whichever of its project's logins has
// its tier: `allowed` says which may be used, and `order` — the tier's global order
// (roles-and-tiers.md) — says which comes first; the project's own list no longer has an
// order of its own. A login that is not in the store any more is not a candidate. Each
// candidate is an account, which can go to any machine the project allows, or a machine's own
// login, which can go only to its machine; the machine is chosen afterwards
// (service/dispatcher.ts).
// Explicit pins and unpinned candidates both exclude every product author.
export function candidateLogins(
  task: { login_id: string | null; tier: string | null; review_of_json?: string | null },
  allowed: readonly string[],
  logins: LoginStore,
  order: readonly string[] = allowed,
): Login[] {
  const writers = excludedExecutors(task);
  const reviewer = (login: Login): boolean =>
    !writers.includes(login.executor);
  // Whether a pin may stand at all is the ledger's loginRefusal, asked before this.
  if (task.login_id !== null) {
    const pinned = logins.get(task.login_id);
    return pinned && reviewer(pinned) ? [pinned] : [];
  }
  // The global order may name logins the pool does not allow: it only decides the order, so
  // the pool still bounds the answer. A login the order does not name is not a candidate.
  const permitted = new Set(allowed);
  return order.flatMap((id) => {
    if (!permitted.has(id)) return [];
    const login = logins.get(id);
    return login && resolveTaskTier(task, login) !== undefined && reviewer(login) ? [login] : [];
  });
}

// The groups a Task's next Run is tried in, in order (roles-and-tiers.md): the
// Router's preference first, then the reviewers that have not seen this product, then every
// candidate in the tier's order. Empty groups are left out; a pinned Task has one group,
// its login, because the pin is the choice. A spread group exists only once another review
// of the same product has made a Run (`reviewed`, service/ledger.ts spreadExecutorsOf): with
// nobody to spread from, the first review is placed by the tier's order.
export interface PlacementGroup {
  logins: Login[];
  placedBy: PlacedBy;
}

export function placementGroups(
  task: { login_id: string | null; prefer_json?: string | null; review_of_json?: string | null },
  candidates: readonly Login[],
  reviewed: readonly string[] = [],
): PlacementGroup[] {
  if (task.login_id !== null) {
    return [{ logins: candidates.filter((login) => login.id === task.login_id), placedBy: 'pinned' }];
  }
  const spread = task.review_of_json == null || reviewed.length === 0
    ? []
    : candidates.filter((login) => !reviewed.includes(login.executor));
  return [
    { logins: spread, placedBy: 'spread' as const },
    { logins: [...candidates], placedBy: 'order' as const },
  ].filter((group) => group.logins.length > 0);
}

// The logins a same-executor fallback may use once no login of another executor can take the
// Task. Never for a task pinned to a login.
export function sameExecutorReviewers(
  task: { login_id: string | null; tier: string | null; review_of_json?: string | null },
  allowed: readonly string[],
  logins: LoginStore,
  order: readonly string[] = allowed,
): Login[] {
  const writers = excludedExecutors(task);
  if (task.review_of_json != null || writers.length === 0 || task.login_id !== null) return [];
  return candidateLogins({ ...task, review_of_json: null }, allowed, logins, order).filter((login) => writers.includes(login.executor));
}

// Why a login of another executor cannot review now, when the reason does not end with a Run
// of its own ending: signed out, resting, or no machine that answers. Undefined when it can
// take the review, or is only busy — then the review waits for it.
export function outReason(candidate: Candidate, now: number): OutReason | undefined {
  if (candidate.credentialMissing) return 'missing_credential';
  if (candidate.credentialRejected) return 'rejected';
  if (resting(candidate, now)) return 'resting';
  if (candidate.noMachine) return 'no_machine';
  return undefined;
}

// The executors a Task may not run on: for a review, those that wrote the product it reviews.
// The one judgment the pick, a pin and createRun share: nobody checks what they wrote themselves
// (roles-and-tiers.md).
export const excludedExecutors = (task: { review_of_json?: string | null }): string[] =>
  parseReviewOf(task.review_of_json ?? null)?.writers ?? [];
