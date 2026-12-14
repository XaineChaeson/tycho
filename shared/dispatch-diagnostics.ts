export type BlockingLayer = 'policy_or_dispatch_error' | 'source_error' | 'executor_env_error' | 'auth_error';
export type ProbeFailure = 'missing' | 'launch' | 'timeout' | 'version';
export type WorkerIssue = 'runtime' | 'denied' | 'exit' | 'gui';
export interface BlockingSignals {
  project_paused?: boolean;
  dispatch_block?: 'paused' | 'breaker_open' | 'unauthorized' | 'offline' | 'quota' | 'unsupported';
  source_error?: string | null;
  executor_installed?: boolean | null;
  command_missing?: boolean;
  probe_failure?: ProbeFailure | null;
  worker_issue?: WorkerIssue | null;
  unusable?: boolean | string | null;
  logged_in?: boolean | null;
  auth_error?: boolean;
}

export function classifyBlockingLayer(s: BlockingSignals): BlockingLayer | 'none' | 'unknown' {
  if (s.project_paused || s.dispatch_block) return 'policy_or_dispatch_error';
  if (s.source_error) return 'source_error';
  if (s.probe_failure != null && !['missing', 'launch', 'timeout', 'version'].includes(s.probe_failure)) return 'unknown';
  if (s.worker_issue != null && !['runtime', 'denied', 'exit', 'gui'].includes(s.worker_issue)) return 'unknown';
  if (s.command_missing === true || s.probe_failure || s.worker_issue || s.unusable) return 'executor_env_error';
  if (s.executor_installed !== true) return 'unknown';
  if (s.logged_in === false || s.auth_error) return 'auth_error';
  return s.logged_in === true ? 'none' : 'unknown';
}
