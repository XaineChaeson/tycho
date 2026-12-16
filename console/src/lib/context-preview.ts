import type { ContextEffectiveMode, ContextPreview } from '@shared/collaboration.ts';
import type { Source } from '@shared/sources.ts';

export interface PreviewPage {
  path: string;
  vault_id: string;
  title: string;
  commit: string;
  mode: 'resident' | 'catalog_index' | 'directory_count';
  chars: number;
  body?: string;
}
export interface PreviewSkill {
  name: string;
  slug: string;
  source_name: string;
  exposure: 'catalog_index' | 'round_snapshot' | 'native_discovery';
  snapshot_bytes?: number;
  fitted_bytes?: number;
  effective_mode?: ContextEffectiveMode;
  reason: string;
}
type LayerItems =
  | {kind: 'charter'; items: {sources: Source[]; grants: string[]}[]}
  | {kind: 'resident_wiki' | 'wiki_catalog'; items: PreviewPage[]}
  | {kind: 'skills'; items: PreviewSkill[]}
  | {kind: 'tools_and_runtime'; items: {name?: string; executor?: string; description?: string; reason?: string; instructions?: {reads: string}; memory?: {scope: string; why?: string}}[]}
  | {kind: 'task_brief'; items: {file: string; reason: string}[]};
export type PreviewLayer = LayerItems & {label: string; preview_text: string; bytes: number; chars: number; pct: number};
export type PreviewKind = PreviewLayer['kind'];
export interface AssembledContext extends ContextPreview {
  project: {name: string; lead_name: string | null};
  delivery?: {
    cold_bytes?: number; unchanged_resume_bytes?: number; next_device_bytes?: number; deferred_pages?: number;
    catalog_mode?: 'full' | 'partial' | 'none' | 'empty'; catalog_bytes?: number; catalog_sent_bytes?: number;
    access?: 'readonly' | 'controller'; wiki_mcp_planned?: boolean; wiki_snapshot_files?: number;
  };
  perspective: {
    machine_label: string | null;
    placement: string;
    executor: string | null;
    available_machines: {id: string; label: string; connected: boolean}[];
    available_executors: {id: string; installed: boolean | null}[];
  };
  budget: {total_bytes: number; total_chars: number; est_tokens: number; budgeted_bytes: number; budget_bytes: number; used_ratio: number};
  layers: PreviewLayer[];
  sections: {kind: PreviewKind; label: string; start_char: number; end_char: number}[];
  assembled_prompt_preview: string;
}
