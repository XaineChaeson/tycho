// Pure wire and UI types shared between adapters, service, and console.
// Lifting these into `shared/` eliminates all upward `console -> adapters` and
// `shared -> adapters` cross-layer imports while keeping zero runtime dependencies.

// One tier's value: the executor's own configuration text, which rides the snapshot to the
// machine. `kind` is the stored shape's tag; no other kind is a tier.
export type Tier = { kind: 'content'; text: string };

export type ToolCategory = 'read' | 'edit' | 'run' | 'search' | 'other';

// What an executor counted as used, for one model. The four counts do not overlap: input is
// what was neither read from nor written to the cache, whatever the executor's own count
// includes. `model` only where the executor names the model it ran; `listCostUsd` only where
// it priced the use itself, at list prices, which is not what a subscription is billed.
export interface Usage {
  model?: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  listCostUsd?: number;
}

// How much of one quota window a login has used, as an executor itself reported it. `used` is
// 0 to 1; `resets_at` is when the window starts over, after which the figure says nothing,
// and null when the executor named no time.
export interface QuotaWindow {
  window: string;
  used: number;
  resets_at: string | null;
}

export interface ReadingError {
  // 'network' means the executor's own output says the link to the provider broke: worth
  // another try, unlike a dead credential or an exhausted quota, which are both decided
  // before it and never reclassified.
  kind: 'quota' | 'auth' | 'network' | 'other';
  message: string;
  // With 'quota', when the executor's own output says the quota comes back. Never read
  // out of the message: that is a sentence for people, in the account's time zone.
  resetsAt?: string;
}

// What the executor said about itself while it ran, apart from how the round ends: a
// `warning` it went on past, a `recovering` it is retrying through, a `fatal` it stopped
// on. None of them decides the Run's outcome: that is `result()`'s.
export type DiagnosticLevel = 'warning' | 'recovering' | 'fatal';

// One tool call as the executor reported it. `name` is the executor's own name for the
// tool, kept to trace it back; `title` is one short line to show by default (a command
// without the shell it was wrapped in, a path, a pattern); `input` is the whole input as
// given — a command's text exactly, anything else as JSON — and `paths` the files it
// names plainly.
export interface ToolCall {
  category: ToolCategory;
  name: string;
  title: string;
  input?: string;
  paths?: string[];
}

// What a call printed. `executorTruncated` is the executor's own cut; `omittedBytes` is
// tycho's: the Runner keeps a bounded part of a long text, its mark where it cut.
export interface ToolOutput {
  text: string;
  executorTruncated?: true;
  omittedBytes?: number;
}

// A file a completed call reports it changed. `op` is absent when the executor does not
// say which kind of change; `patch` only when the executor handed over a real one.
export interface FileChange {
  path: string;
  op?: 'add' | 'update' | 'delete';
  patch?: string;
}

export type NormalizedEvent =
  | { kind: 'text'; text: string }
  | { kind: 'thinking'; text: string }
  | ({ kind: 'tool.start'; id: string } & ToolCall)
  // Public progress emitted while a tool or step is running (synthetic/SDK boundary).
  // `id` is optional so progress without a known tool start never fabricates a tool call.
  | {
      kind: 'tool.progress';
      id?: string;
      name?: string;
      text?: string;
      elapsedSeconds?: number;
    }
  // `call` is there when the executor describes the call at its end too: a call reported
  // only at its end still has a row, and none is made up for one that has neither.
  | {
      kind: 'tool.end';
      id: string;
      isError: boolean;
      call?: ToolCall;
      output?: ToolOutput;
      exitCode?: number;
      reason?: string;
      changes?: FileChange[];
    }
  | { kind: 'turn.end' }
  | { kind: 'interrupted' }
  // `cause` comes with `fatal`; `attempt` and `maxRetries` with a `recovering` that counts.
  | {
      kind: 'diagnostic';
      level: DiagnosticLevel;
      message: string;
      cause?: ReadingError['kind'];
      attempt?: number;
      maxRetries?: number;
    }
  // What this line adds to the round's use, one entry per model.
  | { kind: 'usage'; usage: Usage[]; speed?: 'standard' | 'fast' }
  // How much of one of the account's quota windows is used, 0 to 1, and when that window
  // starts over. Only from an executor that reports it while it runs. It is about the
  // target, not the Run: the Runner keeps it out of the Run's log.
  | { kind: 'quota'; window: string; used: number; resetsAt: string | null }
  // Never from an adapter: the Runner's mark for what its bounded log has dropped.
  | { kind: 'truncated'; dropped: number };

// Whether an executor's headless Router/Lead transport supports safe, acknowledged
// mid-turn message steering (`control_request` subtype `steer`) within an active turn.
// Every adapter declares this explicitly so orchestration code never hardcodes executor names.
export type RouterSteerCapability =
  | { supported: true; protocol: string; minVersion?: string }
  | { supported: false; reason: string };

// Real OS-level isolation backends that an executor adapter may declare verified support for.
// Matches `service/execution-isolation.ts`'s non-`'none'` `ISOLATION_MECHANISMS`.
export type IsolationBackendMechanism = 'linux_namespace' | 'macos_sandbox' | 'container';

// Explicit declaration of whether this executor has a measured, verified OS-isolated readonly
// execution contract (empty HOME, filtered readonly mounts, allowlisted env, separate model
// transport without host credentials, no plugins, no shared native session).
// Adapters without a verified OS sandbox backend must honestly declare `supported: false`.
export type ExecutorIsolationCapability =
  | {
      readonly supported: true;
      readonly mechanisms: readonly IsolationBackendMechanism[];
      readonly requirements: readonly string[];
      readonly notes: readonly string[];
    }
  | {
      readonly supported: false;
      readonly reason: string;
      readonly requirements: readonly string[];
    };

// One model an executor reports for an account: `id` is what a tier names it by, `name`
// what the executor shows it as. `efforts` are the strengths this model takes, in its own
// order, and `defaultEffort` the one the executor uses when a tier names none. `hidden`
// is a model the executor keeps out of its own picker; it is reported all the same, and
// what to do with it is the console's. Absent `efforts` means the executor says nothing
// about that model's strengths, not that it takes none.
export interface ModelInfo {
  // Image input reported by the provider for this particular model. Absent means unknown.
  multimodal?: boolean;
  id: string;
  name?: string;
  efforts?: string[];
  defaultEffort?: string;
  hidden?: boolean;
}
