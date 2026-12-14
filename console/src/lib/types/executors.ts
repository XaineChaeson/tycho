import type { ExecutorIdentity } from '@shared/logins.ts';
import type { ExecutorAuthState } from '@shared/node-protocol.ts';
export type { RecoveryIntent } from '@shared/executor-updates.ts';
export type { BlockingLayer } from '@shared/dispatch-diagnostics.ts';

export interface MachineExecutor {
  subscription_id?: string;
  update_supported?: boolean;
  update_plan?: import('@shared/node-protocol.ts').ExecutorInstallPlan;
  probe_failure?: import('@shared/dispatch-diagnostics.ts').ProbeFailure;
  worker_issue?: import('@shared/dispatch-diagnostics.ts').WorkerIssue;
  worker_path?: string;
  command_missing?: true;
  desktop_present?: boolean;
  install_block?: string;
  adapter_hints?: Record<string, string | boolean>;
  executor: string;
  installed: boolean;
  version: string | null;
  logged_in: boolean | null;
  // Where the machine found its command; when it is not installed, `error` says where it looked.
  path?: string;
  error?: string;
  // This version cannot run the service's commands at all, and why (shared/node-protocol.ts).
  unusable?: string;
  // Whether the executor's read-only way started there, and how far it reaches.
  // False when this executor offers no read-only way at all: no read-only task goes to it.
  identity?: ExecutorIdentity;
  models?: { list: { id: string }[]; error?: string };
  quota?: { at: string; windows: { window: string; used: number; resets_at?: string | null }[] };
  credential?: { adopted: boolean; error?: string };
  auth_state?: ExecutorAuthState;
}

// What a machine last reported of its own executors, and when it asked them. Null on a
// machine means it has not said yet — never that nothing is installed there.
export interface MachineExecutors {
  fresh?: boolean;
  at: string;
  executors: MachineExecutor[];
}
