// The state poll: what a page is told about the service as it stands — whether dispatch is
// possible, what the Router process is doing, what is left to restore, and every project's look.
// One assembler, so the payload's shape lives here instead of in the route table.
import type { CredentialState } from '../shared/labels.ts';
import { loginMissing, unknownFrom, type Ledger } from './ledger.ts';
import { projectIdentityViews } from './project-organization.ts';

export interface ServiceStateDeps {
  version: string;
  locale: string;
  router: unknown;
  channels: unknown;
  gateway: unknown;
  backup: unknown;
  ledger: Pick<
    Ledger,
    | 'dispatchConditions' | 'countActiveRuns' | 'outbox' | 'listActiveRunsMeta' | 'getTask' | 'getRun'
    | 'getMessage' | 'listChanges' | 'getRestore' | 'restoreHeldTasks' | 'projectIdentities' | 'listProjects'
  > & Partial<Pick<Ledger, 'poolRemoteInstances'>>;
  accounts: { list(): readonly { id: string; name: string; credential?: CredentialState }[] };
  // The runs whose node the host cannot reach at all; absent means the host was not asked.
  orphans?: () => unknown;
}

function launchingRuns(ledger: ServiceStateDeps['ledger']) {
  // A start that was never confirmed can still arrive, whatever the Run is called now.
  const licensed = ledger.listActiveRunsMeta().filter((run) => run.state === 'launching' || unknownFrom(run) === 'launching');
  return licensed.map((run) => ({
    id: run.id,
    task_id: run.task_id,
    task_title: ledger.getTask(run.task_id).title,
    host: run.host,
    created_at: run.created_at,
    unconfirmed: run.state === 'unknown',
  }));
}

// §2: what the owner goes through after a restore. Run states are the inventory's result.
function restoreView(deps: ServiceStateDeps) {
  const { ledger } = deps;
  const mark = ledger.getRestore();
  if (!mark) return null;
  return {
    from: mark.from,
    backup_at: mark.backup_at,
    restored_at: mark.restored_at,
    held_tasks: ledger.restoreHeldTasks().map(({ id, title }) => ({ id, title })),
    unverified_messages: mark.message_ids.map((id) => {
      const { text, at } = ledger.getMessage(id);
      return { id, text, at, changes: ledger.listChanges({ messageId: id }).map((change) => ({ action: change.action, at: change.at })) };
    }),
    runs: mark.run_ids.map((id) => {
      const { task_id, host, state, exit_kind } = ledger.getRun(id);
      return { id, task_id, task_title: ledger.getTask(task_id).title, host, state, exit_kind };
    }),
    // The name captured when each missing login ran; a later namesake is a different login.
    missing_logins: [...new Set(ledger.listActiveRunsMeta().filter(loginMissing).map((run) => run.login_name))],
    missing_credentials: deps.accounts.list().filter(({ credential }) => credential === 'missing').map(({ id, name }) => ({ id, name })),
    orphan_runs: deps.orphans?.() ?? [],
  };
}

export function stateOf(deps: ServiceStateDeps): Record<string, unknown> {
  const { ledger } = deps;
  const dispatch = ledger.dispatchConditions();
  // A retired connection is what the rest of this would read from, so nothing behind it is asked.
  const reachable = dispatch.paused !== null;
  return {
    version: deps.version,
    locale: deps.locale,
    dispatch,
    router: deps.router,
    active_runs: reachable ? ledger.countActiveRuns() : null,
    // §5: already past the check, so these may still start after the pause.
    launching_runs: dispatch.paused ? launchingRuns(ledger) : [],
    channels: deps.channels,
    gateway: deps.gateway,
    outbox: reachable ? ledger.outbox.counts() : null,
    restore: reachable ? restoreView(deps) : null,
    backup: deps.backup,
    // What every page draws for an agent, in the poll a page already makes.
    projects: reachable ? projectIdentityViews(ledger.listProjects(), ledger.projectIdentities()) : [],
    // What the pool provider last confirmed about each pool machine's remote instance
    // (v1.4.0 Wave B5). Absent when nothing has asked yet; a machine never asked about is not
    // here, which is not the same as `unknown`.
    remote_instances: reachable && ledger.poolRemoteInstances ? ledger.poolRemoteInstances() : [],
  };
}
