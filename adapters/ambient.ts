// The one place a host-interaction environment baseline is applied (Adapter.ambient). Every entry
// point that starts an executor — a Worker's watch, the Router's session host, a machine's lead
// turn, a Side Ask — builds its environment through here, so an executor's declaration is the
// single source of what the machine's own shell must not hand in (docs/design/maintenance-contracts.md).
import type { AmbientPolicy } from './types.ts';

// `null` removes a name the inherited environment may hold; a string is the value tycho hands the
// round in its place. What a caller sets after this — a managed credential, a line's endpoint, the
// task's own env — is not touched: this is a baseline the caller adds to, not an override.
//
// Removal is compared case-insensitively on every platform: a Windows environment reads
// `Max_Thinking_Tokens` as the same variable as `MAX_THINKING_TOKENS`, so a name that escaped with
// different spelling would leave the host's value in place (the same reasoning as the GitHub
// credential strip in node/watch.ts).
export function applyAmbientEnv(base: NodeJS.ProcessEnv, policy?: AmbientPolicy): NodeJS.ProcessEnv {
  const removals = new Set<string>();
  const values: [string, string][] = [];
  for (const [name, value] of Object.entries(policy?.env ?? {})) {
    if (value === null) removals.add(name.toLowerCase());
    else values.push([name, value]);
  }
  const out: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(base)) {
    if (removals.has(name.toLowerCase())) continue;
    out[name] = value;
  }
  for (const [name, value] of values) out[name] = value;
  return out;
}
