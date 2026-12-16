// Classify observed session endings without inferring delivery from pipe errors.
export type Outcome =
  // `auth`: the CLI was refused for its login, which no later turn will fare better with.
  // `quota`: the login's quota is used up for now.
  // `transientNetwork`: the CLI's own result line says the link to the provider broke. Decided
  // only where neither `auth` nor `quota` holds, so a dead credential or an exhausted quota is
  // never mistaken for something worth retrying (shared/transient-error.ts).
  // `requestRejected`: the CLI's own result line says the provider refused the request itself.
  // The request would be refused again, but the session it was asked in need not be resumed.
  | { kind: 'result'; text: string; isError: boolean; incomplete?: boolean; auth: boolean; quota: boolean; transientNetwork: boolean; requestRejected: boolean }
  | { kind: 'not_sent' }
  | { kind: 'exit' }
  | { kind: 'no_init' }
  | { kind: 'wrong_tools' }
  | { kind: 'broken' };

interface Turn {
  interrupted: boolean;
  admitted: number;
  sent: boolean;
  toolActivity?: boolean;
}

interface Startup {
  resumed: boolean;
  initSeen: boolean;
  confirmed: boolean;
  startupOutput?: boolean;
  exitCode?: number | null;
}

// Only a fresh process receiving the initial overview can fail before the actual request.
export function initialMaterial(turn: Turn, running: Startup): boolean {
  return !running.resumed && !running.initSeen && !running.confirmed && !running.startupOutput
    && !turn.sent && !turn.interrupted && !turn.toolActivity && turn.admitted === 0;
}

// Whether a turn ended as a resume the CLI itself refused: the process was resumed, no init was
// ever seen, no tool was admitted, nobody interrupted it, and it ended on its own — by exiting,
// or by a failed result line of its own. Only that is put back. A line that broke or a CLI that
// stayed silent is a failure like any other, whatever it did with the message.
export function resumeRefused(outcome: Outcome | undefined, turn: Turn, running: Startup | undefined): boolean {
  if (!outcome || !running?.resumed || running.initSeen || running.confirmed || running.startupOutput || turn.interrupted || turn.admitted > 0) return false;
  return outcome.kind === 'exit' || (outcome.kind === 'result' && outcome.isError && !outcome.quota);
}

// Whether a new process ran and ended by itself, with an exit code, before its init: the CLI
// refused how it was started (a switch it does not know, a settings file it rejects), the same for
// every project and every later start. A start the system refused (a working directory that went
// away since it was looked at) has no exit code and never gets this far: launch starts it again in
// the empty directory.
export function neverStarted(outcome: Outcome | undefined, turn: Turn, running: Startup | undefined): boolean {
  return outcome?.kind === 'exit' && running !== undefined && typeof running.exitCode === 'number'
    && initialMaterial(turn, running);
}

// Whether a turn's own ending says the provider's link broke, and not the login or the quota.
// `no_init` is a process that never got as far as answering at all, which is what an unreachable
// provider looks like from here; a result line says it in its own words. An interrupted turn is
// the owner's doing and never counts.
export function transientOutcome(outcome: Outcome | undefined, turn: Pick<Turn, 'interrupted'>): boolean {
  if (outcome === undefined || turn.interrupted) return false;
  return outcome.kind === 'no_init' || (outcome.kind === 'result' && outcome.transientNetwork);
}

// Whether the turn's own result line says the provider refused the request itself — `agy`'s
// `INVALID_ARGUMENT (code 400)`, which the bridge reports as `error_kind: 'request_rejected'`.
// An interrupted turn is the owner's doing and never counts.
export function requestRejectedOutcome(outcome: Outcome | undefined, turn: Pick<Turn, 'interrupted'>): boolean {
  return outcome?.kind === 'result' && outcome.requestRejected && !turn.interrupted;
}
