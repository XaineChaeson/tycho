# Knowledge, Git Wiki & Intra-Project Collaboration (End-State Design)

> Status: Implemented through Ledger Schema v61 (the Wiki unification cutover).
> Builds on `docs/design/knowledge-and-skills.md` and preserves the existing Tycho invariants (single authoritative SQLite ledger, immutable Run snapshots, read-only/write boundaries, and per-run scoped MCP grants).

## 1. Architectural Separation (One Wiki, Orthogonal Directories)

| Layer | Authoritative Store | Scope & Lifecycle | Delivery to Execution Rounds |
| --- | --- | --- | --- |
| **Git Markdown Wiki** | Host-managed Git repositories (`wiki_vault`, `wiki_grant`, `wiki_page`, `wiki_proposal`); the default library is `<dataDir>/wiki/` | Long-lived domain architecture, runbooks, and structured concepts, one page per Markdown file | Read directly from immutable Git blobs pinned to `published_commit` (or a grant's `pinned_commit`); `raw/` excluded. |
| **Directory Skills** | `<dataDir>/skills/<slug>/SKILL.md` plus the `skill_registry` binding; Git skill sources (`skill_source`) project into it | Step-by-step operational methods; the binding sets `enabled`, `loading`, project scope and machine scope | Selected per project and machine and frozen into `Snapshot` & `brief.md`; resident skills in full, the rest as catalog lines. |
| **Intra-Project Task Contracts** | `ledger.db` (`task_contract`) | Producer → consumer contracts inside one project | Single-hop frozen metadata in `Snapshot` & `brief.md`; bounded clarifications with a coalescing wakeup guard. |

Skills are orthogonal to the Wiki: neither is a ledger entry, and neither is read through the other.

## 2. Wiki Retrieval & Write Governance (`service/wiki.ts`, `service/search-index.ts`)

- **Zero-Dependency Native SQLite FTS5**: An ephemeral watermark-synced `:memory:` `DatabaseSync` (`node:sqlite`) indexes `wiki_page` rows without introducing FTS5 shadow tables into `ledger.db` (preserving `verifySnapshot()` and `immutable=1` read checks).
- **Hybrid CJK + Latin Tokenization**: `tokenizeForSearch()` extracts Latin/numeric identifiers and overlapping CJK bigrams so mixed Chinese/English queries match accurately across technical terms and prose.
- **Direct-Hit Fusion & Coverage Floor**: An authorized search fuses the FTS5 ranking with direct page matches through RRF and a `min_token_coverage` floor; up to three `search_phrases` per page frontmatter are weighted alongside title, summary, and body.
- **Directory Write Policy (Longest Prefix Wins)**: `default_write_policy` plus `write_rules_json`; the longest matching directory prefix decides `auto_commit` versus `propose`, and a global resident page is always proposed.
- **Page-Level CAS**: `base_content_sha256` / `base_mutation_version` are checked against the page that was read; a new path must be free, and drift is refused as `stale_snapshot`. A blind overwrite (no base given) is proposed rather than committed.
- **One-Click Revert**: `POST /api/wiki/vaults/:id/revert` appends a reverse commit to the Git history, so a landed revision is undone without rewriting history.
- **Human-Locked Sections & Credential Scan**: `## My Notes` and `<!-- tycho:human-locked -->...<!-- /tycho:human-locked -->` blocks cannot be mutated or dropped by a proposal, and private-key/Bearer/API-token patterns are refused before anything is written.

## 3. Git-Backed Domain LLM Wiki (`service/wiki.ts`, `shared/wiki.ts`)

- **Host-Managed Git Single Source of Truth**: `ensureDefaultVault()` creates `<dataDir>/wiki` on first use (branch `main`, `default_access: all_projects`, prefixes `global/`, `projects/{project_slug}/`, `index.md`, `SCHEMA.md`) and refuses a non-empty directory; other vaults clone a remote into `<dataDir>/wikis/<vault-id>` or register an existing local Git directory, using an ephemeral `GIT_ASKPASS` (never persisted into `.git/config` or backups) and optional `auto_push`.
- **Immutable Snapshot Reads**: `syncVault()` resolves `published_commit` and reads Markdown via `git ls-tree` + `git show <commit>:<path>`, never indexing dirty working trees or `raw/`; pinned trees are cached under `<dataDir>/wiki-pinned/<vault>-<commit>.json`.
- **Two-Level Visibility & Directory Prefix Scoping (`wiki_vault` + `wiki_grant`)**: Each vault chooses `default_access` (`granted_only` or `all_projects` with optional `default_path_prefixes`). Per-project `wiki_grant` rows add project-specific `path_prefixes` (unioned with an `all_projects` vault's defaults), an optional `pinned_commit`, and optional `can_propose`; the default vault gives every project its own `projects/{project_slug}/` room.
- **Built-In Host Periodic Patrol (Zero-Token Cost)**: Controlled by `wiki.patrolIntervalMs` (default `6h`, `0` disables) and `wiki.patrolSyncRemote` (default `true`), plus manual `POST /api/wiki/patrol`. It runs globally on the Host without binding to a project or consuming model quota, and reports remote sync, broken `[[wikilinks]]`, missing frontmatter, expired `review_after`, and `disputed`/`deprecated` pages (including a missing `superseded_by`).
- **CAS + Human-Locked Section Protection**: `write_wiki` validates the base content hash and mutation version (`stale_snapshot` refusal on drift), blocks credential patterns, and rejects any write that mutates or removes `## My Notes` or `<!-- tycho:human-locked -->...<!-- /tycho:human-locked -->` blocks. `auto_commit` lands at once with a console `Revert`; otherwise the change waits as a proposal, and the owner's approval commits it, re-syncs, and optionally pushes to remote.

## 4. Intra-Project Task Contracts (`service/collaboration.ts`)

- **Intra-Project Task Artifact Contracts (`task_contract`)**: Coordinates producer → consumer tasks inside one project with monotonically versioned deliveries, bounded structured clarifications pinned to `(producer_revision, contract_version)`, and a coalesced wakeup guard (`coalesced_revision` / `notified_version`) preventing notification fan-out avalanches.

## 5. Zero-Config Per-Run MCP & Streamable HTTP (`node/watch.ts`, `service/http.ts`)

- **Zero-Config Per-Run Ephemeral MCP**: For a dispatched Claude Code (`--mcp-config`) or Codex (`-c mcp_servers.tycho_wiki...`) run, the node automatically mounts an ephemeral `tycho-wiki` MCP using a `0o600` token file (`TYCHO_KNOWLEDGE_TOKEN_FILE`) strictly scoped to the run's project — `read` alone for a review round, `read` and `write` otherwise — and revoked automatically when the run finishes.
- **Streamable HTTP MCP**: `POST /api/wiki/mcp` and `POST /api/wiki/mcp/stream` (the inside listener's Wiki-token routes) and `POST /api/node/wiki/mcp` / `POST /api/node/wiki/mcp/stream` (`node` token plus `X-Tycho-Wiki-Token` in a header of its own) speak JSON-RPC 2.0 MCP directly over HTTP without a local stdio bridge. The pre-cutover node paths (`/api/node/knowledge/mcp`) and header name are read for one version.
- A Wiki MCP token opens only the four Wiki tools its grants allow — `list_wiki` / `search_wiki` / `read_wiki` / `write_wiki` — and never raw Task/Run history.
