// Architectural boundary & anti-regression CI gate (`npm run check:arch`).
// Zero external dependencies (Node 24 native TypeScript).
//
// Enforces two classes of invariants:
//   1. Zero-tolerance rules (max = 0): regressions are immediately blocked in CI.
//   2. Monotonic ratchet rules (max = current legacy baseline): zero new violations
//      may be introduced; ceilings are lowered strictly downward as Waves 2-4 land.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { extname, join, relative, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');
const SOURCE_EXTS = new Set(['.ts', '.tsx']);
const SKIP_DIRS = new Set(['node_modules', 'dist', '.git', 'docs-site', 'desktop']);

interface Hit {
  rule: string;
  file: string;
  line: number;
  snippet: string;
}

interface RuleSpec {
  id: string;
  description: string;
  maxAllowed: number;
  check: (relPath: string, lines: readonly string[]) => Hit[];
}

function isTestFile(relPath: string): boolean {
  return /\.test\.tsx?$/.test(relPath) || relPath.startsWith('tests/') || relPath.includes('/__tests__/');
}

function walkSources(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (SKIP_DIRS.has(entry)) continue;
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      walkSources(full, out);
    } else if (SOURCE_EXTS.has(extname(entry))) {
      out.push(full);
    }
  }
  return out;
}

function scanPattern(
  rule: string,
  relPath: string,
  lines: readonly string[],
  pattern: RegExp,
  ignore?: (line: string) => boolean,
): Hit[] {
  const hits: Hit[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const trimmed = line.trim();
    if (trimmed.startsWith('//') || trimmed.startsWith('*')) continue;
    if (trimmed.includes('arch-ignore')) continue;
    if (ignore?.(line)) continue;
    if (pattern.test(line)) {
      hits.push({ rule, file: relPath, line: i + 1, snippet: trimmed.slice(0, 120) });
    }
  }
  return hits;
}

const EXECUTOR_LITERAL_RE = /['"](?:codex|gemini|claude|dsh)['"]/;
const EXECUTOR_STEER_SYMBOL_RE = /\b(?:steer(?:Local)?|isLocal)(?:Codex|Gemini|Claude|Dsh)\b/;
const EXECUTOR_BRANCH_RE = /[!=]==\s*['"](?:codex|gemini|claude|dsh)['"]|['"](?:codex|gemini|claude|dsh)['"]\s*[!=]==|\bcase\s+['"](?:codex|gemini|claude|dsh)['"]\s*:|(?:\b(?:new\s+Set|includes)\s*\(|\[)[^\]\)]*['"](?:codex|gemini|claude|dsh)['"]|(?:^|[{,\s])['"]?(?:codex|gemini|claude|dsh)['"]?\s*:\s*(?:true|false|1|0|\(|async\b|function\b)/;
const STEER_FN_DECL_RE = /\b(?:async\s+)?(?:function\s+[A-Za-z_$]*steer[A-Za-z0-9_$]*|[A-Za-z_$]*steer[A-Za-z0-9_$]*\s*=\s*(?:async\s*)?\()/i;
const CORE_ORCHESTRATION_FILES = new Set([
  'service/session-host.ts',
  'node/lead-turn.ts',
  'service/remote-lead-turns.ts',
  'service/tools.ts',
]);

export function checkOrchestrationExecutorBranches(relPath: string, lines: readonly string[]): Hit[] {
  if (!CORE_ORCHESTRATION_FILES.has(relPath)) return [];
  return scanPattern('no-new-orchestration-executor-branch', relPath, lines, EXECUTOR_BRANCH_RE);
}

function stripInlineStringsAndComments(line: string): string {
  return line
    .replace(/\/\/.*$/, '')
    .replace(/'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`(?:\\.|[^`\\])*`/g, '');
}

function braceDelta(line: string): number {
  const clean = stripInlineStringsAndComments(line);
  let delta = 0;
  for (const ch of clean) {
    if (ch === '{') delta += 1;
    else if (ch === '}') delta -= 1;
  }
  return delta;
}

export function checkSteerExecutorHardcoding(relPath: string, lines: readonly string[]): Hit[] {
  const rule = 'no-hardcoded-steer-executor';
  const hits: Hit[] = [];
  let inSteerFn = false;
  let awaitingBodyBrace = false;
  let depth = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const trimmed = line.trim();
    const isComment = trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*');
    const delta = isComment ? 0 : braceDelta(line);

    if (!isComment && !inSteerFn && !awaitingBodyBrace && STEER_FN_DECL_RE.test(trimmed)) {
      if (delta > 0 || stripInlineStringsAndComments(line).includes('{')) {
        inSteerFn = delta > 0;
        depth = delta;
      } else {
        awaitingBodyBrace = true;
      }
    } else if (!isComment && awaitingBodyBrace) {
      if (stripInlineStringsAndComments(line).includes('{')) {
        awaitingBodyBrace = false;
        inSteerFn = delta > 0;
        depth = delta;
      }
    } else if (inSteerFn) {
      depth += delta;
      if (depth <= 0) {
        inSteerFn = false;
        depth = 0;
      }
    }

    if (isComment || trimmed.includes('arch-ignore')) continue;
    const codeOnly = line.replace(/\/\/.*$/, '');
    const flagged = EXECUTOR_STEER_SYMBOL_RE.test(codeOnly)
      || (inSteerFn && EXECUTOR_LITERAL_RE.test(codeOnly))
      || (/steer/i.test(codeOnly) && EXECUTOR_LITERAL_RE.test(codeOnly));
    if (flagged) {
      hits.push({ rule, file: relPath, line: i + 1, snippet: trimmed.slice(0, 120) });
    }
  }
  return hits;
}

// The Wiki propose/approval flow and the per-vault write policy were retired in schema v66. These
// names must not come back into live code: the DDL a fresh ledger installs, the MCP schemas, the
// service, the CLI and the console. One entry per name, because the failure message has to say
// which one was found.
const RETIRED_WIKI_VOCABULARY: readonly [string, RegExp][] = [
  ['wiki_proposal', /\bwiki_proposal\b/],
  ['can_propose', /\bcan_propose\b|\bcanPropose\b/],
  ['read_all_rooms', /\bread_all_rooms\b|\breadAllRooms\b/],
  ['default_write_policy', /\bdefault_write_policy\b|\bdefaultWritePolicy\b/],
  ['write_rules_json', /\bwrite_rules_json\b|\bwriteRules\b/],
  ['auto_push', /\bauto_push\b|\bautoPush\b/],
  ['write_policy', /\bwrite_policy\b|\beffective_write_policy\b/],
  ['WikiWritePolicy', /\bWikiWritePolicy\b|\bWikiWriteGovernance\b/],
  ['WikiProposal', /\bWikiProposal(?:Status)?\b|\bWikiApprovalResult\b/],
  ['proposal lifecycle', /\blistProposals\b|\bapproveProposals\b|\breviewProposal\b|\bdecideProposal\b|\bproposeUpdate\b|\beffectiveWritePolicy\b/],
];

// A ledger's version history before v66 legitimately creates and alters the retired tables and
// columns, so `service/db.ts` is scanned only up to its migration table and the historical
// migration modules (`service/migrate-*.ts`) are their own story. Everything else — the live DDL,
// the service, the CLI, the MCP schemas and the console — may not name any of them again.
const MIGRATIONS_TABLE_LINE = /^\s*const MIGRATIONS: Record<number, Migration> = \{/;

export function checkRetiredWikiVocabulary(relPath: string, lines: readonly string[]): Hit[] {
  if (/^service\/migrate-[^/]+\.ts$/.test(relPath)) return [];
  let scoped = lines;
  if (relPath === 'service/db.ts') {
    const at = lines.findIndex((line) => MIGRATIONS_TABLE_LINE.test(line));
    if (at >= 0) scoped = lines.slice(0, at);
  }
  return RETIRED_WIKI_VOCABULARY.flatMap(([name, pattern]) =>
    scanPattern('no-retired-wiki-vocabulary', relPath, scoped, pattern)
      .map((hit) => ({ ...hit, snippet: `${name}: ${hit.snippet}` })));
}

const RULES: readonly RuleSpec[] = [
  // ---- Zero-tolerance rules (maxAllowed = 0) ----
  {
    id: 'no-disabled-on-cache',
    description: 'Forbid `enabled: !hasCached` / `enabled: open || !hasCached` which permanently freezes TanStack Query observers against SSE invalidation.',
    maxAllowed: 0,
    check(rel, lines) {
      if (!rel.startsWith('console/src/') || isTestFile(rel)) return [];
      return scanPattern(
        this.id,
        rel,
        lines,
        /\benabled\s*:\s*(?:open\s*\|\|\s*)?!hasCached\w*/,
      );
    },
  },
  {
    id: 'no-raw-ui-logged-in-check',
    description: 'Forbid ANY raw `.logged_in` property read in UI views (breaks tri-state executors like Gemini/DSH where `logged_in` is `null`); always use canonical `executorAuthState()` from `@shared/node-protocol.ts`.',
    maxAllowed: 0,
    check(rel, lines) {
      if (!rel.startsWith('console/src/') || isTestFile(rel)) return [];
      // `types.ts` declares the wire interface; `machine-sign-in.tsx` detects post-interactive-sign-in
      // probe transitions on a single target machine.
      if (rel === 'console/src/lib/types.ts' || rel === 'console/src/components/machine-sign-in.tsx') return [];
      return scanPattern(
        this.id,
        rel,
        lines,
        /\.logged_in\b/,
      );
    },
  },
  {
    id: 'no-raw-row-delta-publish',
    description: 'Forbid `publish(\'delta\', row)` without canonical `{ message_id, text, ... }` wire envelope.',
    maxAllowed: 0,
    check(rel, lines) {
      if (!rel.startsWith('service/') || isTestFile(rel)) return [];
      return scanPattern(
        this.id,
        rel,
        lines,
        /\bpublish\(\s*['"]delta['"]\s*,\s*[A-Za-z_$]/,
      );
    },
  },
  {
    id: 'no-empty-oldest-approval-filter',
    description: 'Forbid `const oldest = rows[0]?.id ?? \'\'` which leaks historical answered approvals into empty new-topic segments.',
    maxAllowed: 0,
    check(rel, lines) {
      if (!rel.startsWith('console/src/') || isTestFile(rel)) return [];
      return scanPattern(
        this.id,
        rel,
        lines,
        /\boldest\s*=\s*rows\[0\]\?\.id\s*\?\?\s*['"]['"]/,
      );
    },
  },

  // ---- Cross-layer & SSOT invariants (all burned down to 0/0!) ----
  {
    id: 'no-cross-layer-adapter-import',
    description: 'Console and shared code must not import directly from `adapters/*`; share types via `@shared/*`.',
    maxAllowed: 0,
    check(rel, lines) {
      if ((!rel.startsWith('console/src/') && !rel.startsWith('shared/')) || isTestFile(rel)) return [];
      return scanPattern(this.id, rel, lines, /from\s+['"][^'"]*adapters\//);
    },
  },
  {
    id: 'no-duplicated-is-in-review',
    description: 'Forbid copy-pasted `isInReview` predicates; use `isTaskInReview()` from `@shared/task-semantics.ts`.',
    maxAllowed: 0,
    check(rel, lines) {
      if (!rel.startsWith('console/src/') || isTestFile(rel)) return [];
      return scanPattern(this.id, rel, lines, /\b(?:function|const)\s+is(?:Child)?InReview\b/);
    },
  },
  {
    id: 'no-hardcoded-waits-array',
    description: 'Forbid hardcoded `WAITS = [...]` task-state attention arrays in UI; use `taskNeedsOwnerAttention()` from `@shared/task-semantics.ts`.',
    maxAllowed: 0,
    check(rel, lines) {
      if (!rel.startsWith('console/src/') || isTestFile(rel)) return [];
      return scanPattern(this.id, rel, lines, /\bconst\s+WAITS\s*=\s*\[/);
    },
  },
  {
    id: 'no-raw-pool-prefix-string',
    description: 'Use `isPoolLoginId()` / `parsePoolLoginId()` from `@shared/node-pools.ts` instead of hardcoded `.startsWith(\'pool:\')`.',
    maxAllowed: 0,
    check(rel, lines) {
      if (isTestFile(rel) || rel === 'shared/node-pools.ts') return [];
      return scanPattern(this.id, rel, lines, /\.startsWith\(\s*['"]pool:['"]\s*\)/);
    },
  },
  {
    id: 'no-hardcoded-steer-executor',
    description: 'Forbid hardcoding executor names (`codex`/`gemini`/`claude`/`dsh`) or executor-named steer helpers in steer paths; read `ADAPTERS[executor].routerSteer` via `routerSteerCapability()` / `supportsRouterSteer()`.',
    maxAllowed: 0,
    check(rel, lines) {
      if (isTestFile(rel)) return [];
      if (!rel.startsWith('service/') && !rel.startsWith('node/') && !rel.startsWith('shared/') && !rel.startsWith('console/src/')) {
        return [];
      }
      return checkSteerExecutorHardcoding(rel, lines);
    },
  },
  {
    id: 'require-adapter-router-steer',
    description: 'Every exported `Adapter` in `adapters/*.ts` must explicitly declare `routerSteer` (either `{ supported: true, protocol }` or `{ supported: false, reason }`).',
    maxAllowed: 0,
    check(rel, lines) {
      if (!rel.startsWith('adapters/') || isTestFile(rel)) return [];
      const declLine = lines.findIndex((line) => /^\s*export\s+const\s+\w+Adapter\s*:\s*Adapter\s*=/.test(line));
      if (declLine === -1) return [];
      const hasRouterSteer = lines.slice(declLine).some((line) => /^\s*routerSteer\s*:/.test(line));
      if (hasRouterSteer) return [];
      return [{ rule: this.id, file: rel, line: declLine + 1, snippet: lines[declLine]!.trim().slice(0, 120) }];
    },
  },
  {
    id: 'require-adapter-ambient-policy',
    description: 'Every exported `Adapter` in `adapters/*.ts` must explicitly declare `ambient` (what the executor would otherwise take from the host it runs on: neutral speed arguments, environment names to remove, an isolated configuration directory, and an honest `pinned` list).',
    maxAllowed: 0,
    check(rel, lines) {
      if (!rel.startsWith('adapters/') || isTestFile(rel)) return [];
      const declLine = lines.findIndex((line) => /^\s*export\s+const\s+\w+Adapter\s*:\s*Adapter\s*=/.test(line));
      if (declLine === -1) return [];
      const hasAmbient = lines.slice(declLine).some((line) => /^\s*ambient\s*:/.test(line));
      if (hasAmbient) return [];
      return [{ rule: this.id, file: rel, line: declLine + 1, snippet: lines[declLine]!.trim().slice(0, 120) }];
    },
  },
  {
    id: 'require-adapter-isolation-capability',
    description: 'Every exported `Adapter` in `adapters/*.ts` must explicitly declare `isolation` (honest `supported: false` with `reason` and `requirements` unless backed by a measured OS sandbox backend).',
    maxAllowed: 0,
    check(rel, lines) {
      if (!rel.startsWith('adapters/') || isTestFile(rel)) return [];
      const declLine = lines.findIndex((line) => /^\s*export\s+const\s+\w+Adapter\s*:\s*Adapter\s*=/.test(line));
      if (declLine === -1) return [];
      const hasIsolation = lines.slice(declLine).some((line) => /^\s*isolation\s*:/.test(line));
      if (hasIsolation) return [];
      return [{ rule: this.id, file: rel, line: declLine + 1, snippet: lines[declLine]!.trim().slice(0, 120) }];
    },
  },
  {
    id: 'no-retired-wiki-vocabulary',
    description: 'The Wiki propose/approval flow and per-vault write policy were retired in schema v66. Live DDL, service, CLI, MCP schema and console code may not name wiki_proposal, can_propose, read_all_rooms, default_write_policy, write_rules_json, auto_push or the retired TypeScript surface again; the ledger version history before v66 (service/migrate-*.ts and the migration table in service/db.ts) is the only place they may still appear.',
    maxAllowed: 0,
    check(rel, lines) {
      if (isTestFile(rel)) return [];
      return checkRetiredWikiVocabulary(rel, lines);
    },
  },
  // ---- Monotonic ratchet rules (zero new violations permitted) ----
  {
    id: 'no-new-orchestration-executor-branch',
    description: 'Forbid introducing new hardcoded executor-name comparisons, switch cases, sets/arrays, or boolean lookup maps in core orchestration files (`service/session-host.ts`, `node/lead-turn.ts`, `service/remote-lead-turns.ts`, `service/tools.ts`); declare new generic capabilities on `Adapter` in `adapters/`.',
    maxAllowed: 15,
    check(rel, lines) {
      return checkOrchestrationExecutorBranches(rel, lines);
    },
  },
];

if (import.meta.main) {
  const files = [
    ...walkSources(join(ROOT, 'adapters')),
    ...walkSources(join(ROOT, 'shared')),
    ...walkSources(join(ROOT, 'service')),
    ...walkSources(join(ROOT, 'node')),
    ...walkSources(join(ROOT, 'cli')),
    ...walkSources(join(ROOT, 'console', 'src')),
  ];

  const hitsByRule = new Map<string, Hit[]>();
  for (const rule of RULES) hitsByRule.set(rule.id, []);

  for (const fullPath of files) {
    const rel = relative(ROOT, fullPath).replace(/\\/g, '/');
    const lines = readFileSync(fullPath, 'utf8').split(/\r?\n/);
    for (const rule of RULES) {
      const found = rule.check(rel, lines);
      if (found.length > 0) hitsByRule.get(rule.id)!.push(...found);
    }
  }

  let failed = false;
  const summary: string[] = [];
  for (const rule of RULES) {
    const hits = hitsByRule.get(rule.id)!;
    summary.push(`${rule.id}=${hits.length}/${rule.maxAllowed}`);
    if (hits.length > rule.maxAllowed) {
      failed = true;
      console.error(`\n[ARCH FAIL] ${rule.id}: found ${hits.length} violation(s) (max allowed: ${rule.maxAllowed})`);
      console.error(`  ${rule.description}`);
      for (const hit of hits) {
        console.error(`  - ${hit.file}:${hit.line}  ${hit.snippet}`);
      }
    } else if (hits.length < rule.maxAllowed) {
      console.log(`[ARCH TIP] ${rule.id}: ${hits.length} < ratchet ceiling ${rule.maxAllowed} — tighten maxAllowed in scripts/check-architecture.ts!`);
    }
  }

  if (failed) {
    process.exit(1);
  }
  console.log(`Architecture check PASSED (${files.length} files scanned): ${summary.join(', ')}`);
}
