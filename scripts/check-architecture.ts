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
    description: 'Forbid raw `.logged_in === true|false` in UI views; use canonical `executorAuthState()` from `@shared/node-protocol.ts`.',
    maxAllowed: 0,
    check(rel, lines) {
      if (!rel.startsWith('console/src/') || isTestFile(rel)) return [];
      // `machine-sign-in.tsx` checks `reported?.logged_in === null` / `true` specifically to detect
      // post-interactive-sign-in probe transition on a single target machine.
      if (rel === 'console/src/components/machine-sign-in.tsx') return [];
      return scanPattern(
        this.id,
        rel,
        lines,
        /\.logged_in\s*===\s*(?:true|false)\b/,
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

  // ---- Monotonic ratchet rules (burned down to 0 across Waves 2-4; zero new violations allowed) ----
  {
    id: 'no-cross-layer-adapter-import',
    description: 'Console code must not import directly from `adapters/*`; share types via `@shared/*`.',
    maxAllowed: 1, // legacy: console/src/lib/types.ts:20 (removed in Wave 4)
    check(rel, lines) {
      if (!rel.startsWith('console/src/') || isTestFile(rel)) return [];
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
    maxAllowed: 3, // legacy baseline (burned down to 0 in Wave 3)
    check(rel, lines) {
      if (isTestFile(rel) || rel === 'shared/node-pools.ts') return [];
      return scanPattern(this.id, rel, lines, /\.startsWith\(\s*['"]pool:['"]\s*\)/);
    },
  },
];

const files = [
  ...walkSources(join(ROOT, 'shared')),
  ...walkSources(join(ROOT, 'service')),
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
