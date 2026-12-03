// Deterministic task execution facts ("执行病历"). Shared by the service extractor and the
// console card.
export interface PingPongFact {
  kind: 'rejection' | 'rework' | 'escalation';
  timestamp: string;
  run_id?: string;
  summary: string;
}

export interface ToolRepeatFact {
  run_id: string;
  name: string;
  normalized_title: string;
  count: number;
  error_count: number;
  consecutive_errors: number;
}

export interface ErrorFact {
  signature: string;
  sample: string;
  count: number;
  first_run_id: string;
  first_at: string;
}

export interface TaskRunFactsCoverage {
  loaded_runs: number;
  incomplete_runs: number;
  reasons: string[];
}

export interface TaskRunFacts {
  task_id: string;
  project_id: string | null;
  analyzed_runs: number;
  failed_rounds: number;
  escalations: number;
  noteworthy: boolean;
  noteworthy_reasons: string[];
  ping_pong: PingPongFact[];
  tool_repeats: ToolRepeatFact[];
  error_facts: ErrorFact[];
  coverage?: TaskRunFactsCoverage;
}
