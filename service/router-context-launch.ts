// What a Router/Lead context was launched with, read back from the record (v1.4.0 Wave B4 split).
//
// The CLI keeps a conversation under the directory and executor it ran in, and the owner's local
// grant is part of what a running process was handed. `service/session-host.ts` decides what to do
// with these fields; reading the record itself lives here, once, so the rotation rules and the
// prompt a process is started with cannot read it two different ways.
import type { ContextRow } from './messages.ts';

export interface HeldLaunch {
  cwd?: unknown;
  router_cwd?: unknown;
  substituted?: unknown;
  code_dir?: unknown;
  executor?: unknown;
  login_generation?: unknown;
  catalog_digest?: unknown;
  privilege_domain?: unknown;
  execution_decision?: unknown;
  execution_origin?: unknown;
  // The owner's grant this context was opened under. Absent on a context from before v70, which is
  // read as `readonly`: a record this build cannot read grants nothing.
  local_access?: unknown;
}

// A record this build cannot read holds nothing: "no directory held" leaves the CLI's own resume to
// decide, and "no grant held" is read as the safe one by the caller.
export function heldLaunch(context: ContextRow): HeldLaunch {
  try {
    const held: unknown = JSON.parse(context.launch_json ?? '{}');
    if (held !== null && typeof held === 'object' && !Array.isArray(held)) return held as HeldLaunch;
  } catch {
    // Falls through to the empty record.
  }
  return {};
}
