// What a project's context view reads: the Wiki vaults its grants reach, the pages and skills
// that apply to it, and the skills its authorized machines report. Every field is derived from the
// Wiki, dispatch and machine scopes at read time; nothing here is a second store of them.
import type { WikiLoading, WikiPageStatus } from './wiki.ts';
import type { NodeLocalSkillSummary } from './node-protocol.ts';

// One Wiki page as the context view lists it, without its body: identity, where it is read, how
// much text it carries at the frozen commit, and the machines its frontmatter names (null when it
// names none). Resident and on-demand pages are the same thing here, so the two lists can never
// disagree about a page's title, size or review date.
export interface ContextWikiPage {
  page_id: string;
  path: string;
  title: string;
  summary: string;
  cite: string;
  loading: WikiLoading;
  status: WikiPageStatus;
  review_after: string | null;
  // Bytes of the page's own text at the frozen commit: what the brief's budget is spent on.
  bytes: number;
  machines: string[] | null;
}

// A domain lead's own read prefix, resolved against the frozen tree so a page prefix shows its
// title instead of a bare id path. A prefix that names a directory, or a page this project may not
// read, resolves to nothing and keeps the raw string as it was.
export interface LeadWikiPrefixPage {
  prefix: string;
  path: string;
  page_id: string | null;
  title: string | null;
  cite: string | null;
}

// What one authorized machine says about a host skill slug's native mirror: `synced` it is already
// in that machine's executor skill directories, `skipped` a same-named local directory won and
// Tycho kept it, `unknown` the machine has not reported this slug either way.
export interface SkillNativeSync {
  machine_id: string;
  host: string;
  state: 'synced' | 'skipped' | 'round' | 'unknown';
  reason: string | null;
}

export interface ProjectKnowledgeAccess {
  wiki_vaults: {
    id: string;
    name: string;
    is_default: boolean;
    access_source: 'grant' | 'default_all';
    effective_commit: string | null;
    all_shared_paths: boolean;
    effective_path_prefixes: string[];
    // What this project may commit to: its own room `projects/<its id>/` always, plus the shared
    // prefixes an owner granted. The console shows and edits exactly this list.
    write_path_prefixes: string[];
    grant: { write_path_prefixes: string[]; pinned_commit: string | null };
    own_room_writable: boolean;
    page_count: number | null;
    resident: ContextWikiPage[];
    on_demand_pages: ContextWikiPage[];
    deprecated_pages: ContextWikiPage[];
    on_demand: number | null;
    sync_error: boolean;
    push_error: boolean;
  }[];
  lead_wiki_prefixes: {
    id: string;
    name: string;
    state: 'active' | 'dormant';
    wiki_prefixes: string[];
    pages: LeadWikiPrefixPage[];
  }[];
  // The machines this project may dispatch to, by their readable host name: what a skill's
  // `machine_ids` are labelled with, so the view never shows a bare machine id.
  machines: { id: string; host: string }[];
  skills: {
    id: string;
    slug: string;
    name: string;
    description: string;
    loading: WikiLoading;
    enabled: boolean;
    source: 'managed' | 'directory';
    scope: 'project' | 'global';
    machine_ids: string[] | null;
    // Where the one `SKILL.md` lives on the host and how big it is. The text itself is read from
    // the host's own catalog (`GET /api/skills`, the same scan the skills page shows), never
    // copied into this summary.
    bytes: number;
    rel_path: string;
    native_sync: SkillNativeSync[];
  }[];
  local_skills: {
    machine_id: string;
    host: string;
    connected: boolean;
    skills: (NodeLocalSkillSummary & { conflicts_managed: boolean })[];
  }[];
}

// How one piece of knowledge reached (or did not reach) one round's input: the modes a fitted
// Wiki page or skill can take. `resident` is its whole text in the brief, `catalog` its one line,
// `folded_to_catalog` a resident entry shortened to a line to fit, `snapshot_file` text carried
// as a file, `native_synced` left to the machine's own executor directory, `clipped` cut by Tycho
// to its per-entry cap, `dropped` left out altogether.
export const CONTEXT_EFFECTIVE_MODES = [
  'resident', 'folded_to_catalog', 'catalog', 'snapshot_file', 'native_synced', 'clipped', 'dropped',
] as const;
export type ContextEffectiveMode = (typeof CONTEXT_EFFECTIVE_MODES)[number];

export interface ContextFitDiagnostic {
  id: string;
  kind: 'page' | 'skill';
  title: string;
  loading: WikiLoading;
  effective_mode: ContextEffectiveMode;
  raw_bytes: number;
  fitted_bytes: number;
  reason?: string;
}

export interface ContextFitDiagnostics {
  brief_bytes: number;
  brief_limit_bytes: number;
  snapshot_bytes: number;
  snapshot_limit_bytes: number;
  entries: ContextFitDiagnostic[];
}

// A rough byte→token estimate for the context view's budget bars. The byte counts are the
// authority (they are what the fitting and the settings speak in); this is a display-only
// approximation for the Chinese-heavy material, and it never decides a cut.
export const estimateContextTokens = (bytes: number): number => Math.ceil(bytes / 3);

export interface ContextPreviewBlock {
  id: 'wiki_resident' | 'wiki_catalog' | 'skills';
  label: string;
  bytes: number;
  tokens: number;
}

export interface ContextPreview {
  role: 'router' | 'lead' | 'worker';
  project_id: string;
  lead_id: string | null;
  machine_id: string | null;
  // The budget the material is measured against: `router.materialKb` for a Router or a Lead,
  // `wiki.briefLimitKb` (the whole round's brief) for a Worker.
  limit_bytes: number;
  limit_label: string;
  blocks: ContextPreviewBlock[];
  total: { bytes: number; tokens: number; over_limit: boolean };
  // One fitting report per surface the role's input is built from: the Wiki, and (for a Worker)
  // the skills fitted into what the Wiki left.
  diagnostics: ContextFitDiagnostics[];
  // Worker only: how the chosen machine's own report stands for the skills in scope.
  native_sync: SkillNativeSync[];
  text: string;
  warning?: string;
}
