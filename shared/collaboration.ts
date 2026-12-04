// What a project's context view reads: the Wiki vaults its grants reach, the skills that apply to
// it, and the skills its authorized machines report. Every field is derived from the Wiki, dispatch
// and machine scopes at read time; nothing here is a second store of them.
import type { WikiLoading, WikiWriteGovernance, WikiWritePolicy } from './wiki.ts';
import type { NodeLocalSkillSummary } from './node-protocol.ts';

export interface ProjectKnowledgeAccess {
  wiki_vaults: {
    id: string;
    name: string;
    is_default: boolean;
    access_source: 'grant' | 'default_all';
    effective_commit: string | null;
    all_shared_paths: boolean;
    effective_path_prefixes: string[];
    grant: { can_propose: boolean };
    own_room_writable: boolean;
    write_policy: WikiWritePolicy;
    write_rules: WikiWriteGovernance['writeRules'];
    page_count: number | null;
    resident: { page_id: string; path: string; title: string; summary: string; cite: string }[];
    on_demand: number | null;
    sync_error: boolean;
    push_error: boolean;
  }[];
  lead_wiki_prefixes: { id: string; name: string; state: 'active' | 'dormant'; wiki_prefixes: string[] }[];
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
  }[];
  local_skills: { machine_id: string; host: string; connected: boolean; skills: NodeLocalSkillSummary[] }[];
}

