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

Run `npm run preflight` after `npm ci` for fast local feedback. Install the locked
Console dependencies too if editing the Console. Set `DOCS_PR_BASE` to override
`origin/main`. The command considers commits, the index, working files and untracked
files. It runs root static checks and matching unit tests with at most two concurrent
commands, one under CPU or memory pressure. Missing history, deletions, moves,
shared or unknown paths add a broader contract suite. Without a base, documentation
checks cover current content only. Same-name matching cannot establish full coverage.
The browser policy probes and publication scripts stay in CI. Ctrl+C stops the queue.

For full acceptance use the checks below and the PR workflow. `node scripts/ci-shards.ts`
prints the exact file lists. Linux workers split the default root glob three ways and
run three single-worker browser groups with at least 55, 61 and 87 scenarios
respectively. Update the spec digest and scenario floors
with reviewed changes to that list. The static job and server2 need full Git history.
Server2 runs `tests/backup-rotation.test.ts` alone in a fresh loopback and PID
namespace before starting its other files in a second namespace. The Linux
fixture uses Python 3 to make its own child’s file descriptors unreadable.
The rollback check extracts commit `6ce75d4143975aa814857c53923320fbb3eaefae`
locally and fails if it is absent. Neither batch can fail and still produce a proof.
Each browser runner builds locally to avoid waiting on or trusting another job's
executable output. The Server & Console check requires all eight results from one
commit and tree. For local rollback use the original commands below. To restore
serial CI, revert the parallel CI change in a PR. No data migration is involved.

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

### Browser verification

Use Ego Lite in a separate task space for local web checks. Review each screenshot and close only your own pages. Use CUA Driver only for native controls or steps the web interface cannot perform. Stop on keychain, credential or authorization prompts. Report missing tools and untested steps. Never download a browser or try a personal profile as a fallback. Check older revisions before running scripts.

The Console E2E and publication suites run in isolated Linux CI with Playwright Chromium. Local default invocations fail before the build or test runner. A compatibility check requires an explicit user request for that browser on that occasion. Record CI checkout and local evidence separately.

### Test home isolation

Import `./guard.ts` first in root tests. Give each fixture its own temporary `TYCHO_DATA` and `TYCHO_PREFIX`. The first test home and the OS account home are both protected, even when a child drops `HOME` (Windows uses `USERPROFILE`). A different temporary home can exercise default path selection. Data and program paths are compared to the two default locations under each home after lexical normalization. This check does not cover descendants, symbolic links or case aliases on macOS. Executor paths have a separate link check.

Run the following in a disposable environment with a synthetic account home, separate from the temporary home. Use only synthetic files for write checks. The path guard cannot isolate arbitrary file operations or requests to local ports.

```bash
(
  HOME="$(mktemp -d)" || exit 1
  export HOME
  trap 'rm -rf -- "$HOME"' EXIT
  npm test -- tests/real-home.test.ts tests/home-isolation.test.ts tests/guard-env.test.ts tests/executor-dirs-guard.test.ts tests/cli-install-e2e-scripts.test.ts
)
```

## Keep the website and README in sync

Update both root READMEs and the matching English and Chinese articles in `site/src/content/docs/` in the same PR as a user-facing change.

| Code change | Pages sources to update |
| --- | --- |
| Console UI | Update the affected tutorial, explanation, how-to or bilingual homepage. Update `docs/design/console.md` for routes and navigation. Capture changed illustrations in the isolated release Console. |
| Dispatch, ledger, executors, review or MCP | Update the corresponding how-to, explanation or reference in both languages, or the shared reference generator. Keep defaults and grants aligned with their registrations. |
| Install, deployment or upgrade | Update the first-run tutorial, remote access, operations or CLI reference. Keep `docs/deploy.md` aligned with entry-point changes. |

Install the locked `console/` and `site/` dependencies. Run `DOCS_PR_BASE=origin/main npm run docs:check` and `npm run docs:site` locally. The isolated CI job runs `npm --prefix site run check`. The shared publication workflow uploads the verified `site/dist/` for PR previews or Pages. The release archive has its own allowlist. See [local preview and publication](site/preview.md).

Add dated historical evidence inside paired, standalone HTML comments spelled `<!-- historical -->` and `<!-- /historical -->`. Only the named Role retrospective with its historical front matter is exempt as a whole.

## Guidelines

- **Keep the server zero-dependency**: do not add runtime `dependencies` to root `package.json`.
- **Single Source of Truth**:
  - Settings live in `service/settings.ts` — run `npm run docs:gen` after adding/changing settings or CLI help.
  - Generic executor capabilities (such as `canRoute` and `routerSteer`) live on `Adapter` in `adapters/types.ts` and must be declared explicitly by every adapter in `adapters/all.ts` (including a concrete upstream protocol reason when unsupported). Do not hardcode executor names in core orchestration (`service/` / `node/`); `npm run check:arch` and `tests/router-steer-conformance.test.ts` enforce this mechanically.
  - Shared UI/server labels live in `shared/`.
  - Console design tokens live in `console/src/index.css`.
- **No personal or proprietary data in tests/fixtures**: use synthetic paths (`/home/dev/...`, `C:\Users\dev\...`), synthetic emails (`alice@example.com`), and synthetic hostnames (`workstation-01`).
- **Ledger schema changes**: if you bump `tycho.ledger` in `package.json`, add a migration test in `tests/migration.test.ts` and document the change in `CHANGELOG.md`.
