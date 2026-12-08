# Contributing to Tycho

Keep the root agent guide within 24,000 UTF-8 bytes. Move detailed contracts to the relevant design page and link them from the guide. `npm run docs:check` rejects a guide over 26,000 bytes. Run `npm run check:arch` to verify the 800-SLOC runtime file limit and the decreasing ceilings for existing oversized files.


Thank you for your interest in contributing to Tycho!

## Prerequisites

- **Node.js `>= 24.3.0`** (the backend runs `.ts` natively with zero runtime `dependencies`)
- **npm** (for dev dependencies and the React/Vite `console/` frontend)
- **Rust `1.77+`** (only needed if modifying the optional Tauri v2 shell in `desktop/`)

## Local Development Setup

```bash
git clone https://github.com/XaineChaeson/tycho.git
cd tycho

# Install root devDependencies (TypeScript & @types/node) and console dependencies
npm ci
npm --prefix console ci

# Build the console once (or run `npm run dev:console` in a second terminal for HMR)
npm run build:console

# Start the Tycho host locally (default port 8787)
npm start

# In a second terminal, generate a one-time login link
npm run login-link
```

## Repository Map

| Directory | Responsibility |
| --- | --- |
| `service/` | Core control plane: SQLite ledger, HTTP/SSE server, auth, dispatcher, project routers, knowledge & backup |
| `node/` | Remote worker node daemon (`tycho node join` / `run`), executor discovery, skill mirroring, updater |
| `adapters/` | Native executor adapters (`claude`, `codex`, `gemini`, `dsh`) — CLI launch, event stream parsing, quota/model probes |
| `runner/` | Run snapshots, display truncation, secret redaction, prompt assembly |
| `cli/` | `tycho` CLI entrypoint, installer/updater, autostart service managers, `tycho doctor` |
| `shared/` | Pure TypeScript types, labels, compute tiers, grants, and helpers shared between `service/` and `console/` |
| `console/` | React + TypeScript + Vite + Tailwind + Radix UI web console |
| `desktop/` | Lightweight Tauri v2 desktop thin shell (Windows / macOS / Linux) |
| `channels/` | IM channel integrations (WeCom, WeChat) |
| `docs/` | User guides (`docs/guide/`), generated references (`docs/reference/`), and maintainer design specs (`docs/design/`) |
| `tests/` | Node native test runner suite covering ledger, HTTP, adapters, migrations, CLI, and nodes |

> **AI Coding Agents**: If you are working on this repo with an AI coding agent, read [AGENTS.md](AGENTS.md) for architectural invariants and single-source-of-truth rules.

## Verification Checklist Before Opening a PR

Run all relevant checks before submitting:

```bash
# 1. Typecheck root & build console
npm run typecheck
npm run build:console

# 2. Run backend & console test suites
npm test
npm run test:console

# 3. Verify generated docs reference and OSS hygiene
npm run docs:check
npm run check:hygiene

# 4. If you touched desktop/, run Rust tests
cd desktop/src-tauri && cargo test
```

## Keep the website and README in sync

Update **both root READMEs** and the affected Pages source in the same PR as a change to a user-facing contract. Use the same names and defaults in English and Chinese. The table names the reader entry points checked in PR CI.

| Code change | Pages sources to update |
| --- | --- |
| Console navigation, screens, components, theme selection or visual tokens | Update the affected architecture, operations, quickstart or accounts guide, the clients page, or the homepage in `scripts/build-docs-site.ts`. Update `docs/design/console.md` when routes or navigation change. Refresh screenshots that show the old interface. |
| Dispatch, ledger, review, executor models, grants, settings or MCP tools | Update the affected `docs/guide/` page or generated settings/CLI reference. Document changed defaults in the README budget or review row. Update the Knowledge MCP tool/grant table when its contract changes. |
| Installer, CLI entry point, release, upgrade or autostart | Update quickstart, remote access, operations or the CLI reference. Update `docs/deploy.md` when the deployment entry instructions change. |

Run `npm run docs:check` for terminology, source contracts and generated references. PR CI also checks the changed files against the base commit and runs `npm run docs:site`, which starts the demo seed against a temporary ledger. To reproduce the file check locally, set `DOCS_PR_BASE` to the base commit SHA before running `npm run docs:check`. Add dated historical evidence inside paired, standalone HTML comments spelled `<!-- historical -->` and `<!-- /historical -->`. Only the named Role retrospective with its historical front matter is exempt as a whole.

## Guidelines

- **Keep the server zero-dependency**: do not add runtime `dependencies` to root `package.json`.
- **Single Source of Truth**:
  - Settings live in `service/settings.ts` — run `npm run docs:gen` after adding/changing settings or CLI help.
  - Generic executor capabilities (such as `canRoute` and `routerSteer`) live on `Adapter` in `adapters/types.ts` and must be declared explicitly by every adapter in `adapters/all.ts` (including a concrete upstream protocol reason when unsupported). Do not hardcode executor names in core orchestration (`service/` / `node/`); `npm run check:arch` and `tests/router-steer-conformance.test.ts` enforce this mechanically.
  - Shared UI/server labels live in `shared/`.
  - Console design tokens live in `console/src/index.css`.
- **No personal or proprietary data in tests/fixtures**: use synthetic paths (`/home/dev/...`, `C:\Users\dev\...`), synthetic emails (`alice@example.com`), and synthetic hostnames (`workstation-01`).
- **Ledger schema changes**: if you bump `tycho.ledger` in `package.json`, add a migration test in `tests/migration.test.ts` and document the change in `CHANGELOG.md`.
