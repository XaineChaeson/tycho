// Architectural boundary & anti-regression CI gate (`npm run check:arch`).
// Uses the repository-pinned TypeScript compiler for source metrics and dependency edges.
//
// Enforces two classes of invariants:
//   1. Zero-tolerance rules (max = 0): regressions are immediately blocked in CI.
//   2. Monotonic ratchet rules (max = current legacy baseline): zero new violations
//      may be introduced; ceilings are lowered strictly downward as Waves 2-4 land.
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, extname, join, relative, resolve } from 'node:path';

import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { API } from 'typescript/unstable/sync';
import {
  isArrayLiteralExpression, isBinaryExpression, isComputedPropertyName, isCallExpression, isExportDeclaration, isImportDeclaration, isJsxText,
  isLiteralExpression, isIdentifier, isObjectLiteralExpression, isPropertyAccessExpression,
  isPropertyAssignment, isStringLiteralLikeNode, isTemplateExpression, isTemplateLiteralToken,
  isVariableDeclaration, SyntaxKind, type Node as AstNode, type SourceFile,
} from 'typescript/unstable/ast';
import { EXECUTOR_IDS } from '../adapters/all.ts';
import { TIER_IDS } from '../shared/tiers.ts';
import { defaultTierKey, DISPATCH_ORDER_KEYS, DISPATCH_PRESETS_KEY, SETTINGS } from '../service/settings.ts';
import { ACTION_CARD_KINDS, LEGACY6_KIND_TO_ACTION_ID } from '../shared/config-parity.ts';

export const HTTP_ROUTE_MODULES = ['service/http-chat-choice.ts', 'service/http-executor-repair.ts',
  'service/http-desktop-device.ts', 'service/http-machine-replacement.ts'] as const;

const ROOT = resolve(import.meta.dirname, '..');
const SOURCE_EXTS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']);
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

// The facade and its extracted readers share the same orchestration rules. A runtime path
// from any reader back to itself or its facade would reintroduce initialization-order coupling.
const SPLIT_DOMAINS: Record<string, readonly string[]> = {
  'service/ledger.ts': ['service/run-summary.ts', 'service/run-state.ts', 'service/ledger-run-queries.ts', 'service/ledger-config-store.ts'],
  'service/http.ts': [...HTTP_ROUTE_MODULES, 'service/http-stream.ts', 'service/http-response.ts', 'service/http-task-views.ts', 'service/http-file-views.ts', 'service/http-config-routes.ts', 'service/placement-form.ts'],
  'node/client.ts': ['node/client-identity.ts', 'node/client-transport.ts', 'node/run-survey.ts'],
};
const splitFiles = new Set([...Object.keys(SPLIT_DOMAINS), ...Object.values(SPLIT_DOMAINS).flat()]);

// Owners and reasons are intentionally explicit; new runtime modules do not inherit an exception.
const SLOC_EXEMPTIONS = [
  { path: /^service\/migrate-[^/]+\.ts$/, owner: 'ledger', reason: 'frozen migration and schema replay' },
  { path: /^console\/src\/lib\/types\.ts$/, owner: 'console', reason: 'API response type declarations' },
  { path: /^shared\/node-protocol\.ts$/, owner: 'node protocol', reason: 'wire declarations and their canonical validators' },
  { path: /^service\/settings\.ts$/, owner: 'settings', reason: 'canonical settings catalogue' },
  { path: /^shared\/locales\//, owner: 'localization', reason: 'translated message catalogues' },
];
const MAX_SLOC = 800;
const BASELINE_PATH = 'scripts/architecture-sloc-baseline.json';

function subjectToSloc(file: string): boolean {
  return /^(?:service|node|shared|cli|console\/src)\//.test(file)
    && !isTestFile(file) && !/\.(?:spec\.[cm]?[tj]sx?|d\.[cm]?ts)$/.test(file)
    && !SLOC_EXEMPTIONS.some(exemption => exemption.path.test(file));
}

export function checkSloc(file: string, count: number, baseline: Readonly<Record<string, number>>): Hit[] {
  if (!subjectToSloc(file)) return [];
  const ceiling = baseline[file] ?? MAX_SLOC;
  if (count > ceiling || (file in baseline && (count !== ceiling || count <= MAX_SLOC))) {
    const reason = count > ceiling ? 'exceeds ceiling' : 'lower or remove the baseline';
    return [{ rule: 'runtime-sloc', file, line: 1, snippet: `${count} SLOC (ceiling ${ceiling}): ${reason}` }];
  }
  return [];
}

export function checkSplitCycles(graph: ReadonlyMap<string, readonly string[]>): Hit[] {
  const hits: Hit[] = [];
  for (const [facade, leaves] of Object.entries(SPLIT_DOMAINS)) {
    for (const leaf of leaves) {
      const seen = new Set<string>();
      function visit(file: string, path: string[]): string[] | undefined {
        if (seen.has(file)) return;
        seen.add(file);
        for (const dep of graph.get(file) ?? []) {
          const next = [...path, dep];
          if (dep === facade || dep === leaf) return next;
          const cycle = visit(dep, next);
          if (cycle) return cycle;
        }
      }
      const cycle = visit(leaf, [leaf]);
      if (cycle) hits.push({ rule: 'split-runtime-cycle', file: leaf, line: 1, snippet: cycle.join(' -> ') });
    }
  }
  return hits;
}

// Ask the same parser used for typecheck where literals and module requests are. In particular,
// SQL templates, JSX, regexes and quoted URLs may all contain what looks like a comment.
export function sourceSloc(file: SourceFile): number {
  const parts: string[] = [];
  let pos = 0;
  function maskLiteral(node: AstNode): void {
    if (isLiteralExpression(node) || isTemplateLiteralToken(node) || isJsxText(node)) {
      const start = isJsxText(node) ? node.pos : node.getStart(file);
      const literal = file.text.slice(start, node.end);
      if (literal.includes('/')) {
        parts.push(file.text.slice(pos, start), literal.replaceAll('/', 'x'));
        pos = node.end;
      }
    } else node.forEachChild(maskLiteral);
  }
  maskLiteral(file);
  parts.push(file.text.slice(pos));
  return parts.join('').replace(/\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g, comment => comment.replace(/[^\r\n]/g, ''))
    .split(/\r?\n/).filter(line => line.trim() !== '').length;
}

export function runtimeImports(file: SourceFile): string[] {
  const dependencies: string[] = [];
  function visit(node: AstNode): void {
    let specifier: AstNode | undefined;
    if (isImportDeclaration(node) && node.importClause?.phaseModifier !== SyntaxKind.TypeKeyword) {
      specifier = node.moduleSpecifier;
    } else if (isExportDeclaration(node) && !node.isTypeOnly) {
      specifier = node.moduleSpecifier;
    } else if (isCallExpression(node) && (node.expression.kind === SyntaxKind.ImportKeyword
      || (isIdentifier(node.expression) && node.expression.text === 'require'))) {
      specifier = node.arguments[0];
    }
    if (specifier && isStringLiteralLikeNode(specifier)) dependencies.push(specifier.text);
    node.forEachChild(visit);
  }
  visit(file);
  return dependencies;
}

// A PR cannot buy headroom by increasing the checked-in number or adding a new grandfathered path.
export function checkBaselineChange(previous: Record<string, number>, current: Record<string, number>): Hit[] {
  return Object.entries(current).filter(([file, count]) => count > (previous[file] ?? MAX_SLOC))
    .map(([file, count]) => ({ rule: 'runtime-sloc', file, line: 1, snippet: `baseline raised from ${previous[file] ?? MAX_SLOC} to ${count}` }));
}

function baselineHistory(current: Record<string, number>): Hit[] {
  const git = (args: string[]) => spawnSync('git', args, { cwd: ROOT, encoding: 'utf8' });
  const target = process.env.DOCS_PR_BASE || `origin/${process.env.GITHUB_BASE_REF || 'main'}`;
  const mergeBase = git(['merge-base', 'HEAD', target]);
  if (mergeBase.status !== 0 && (process.env.GITHUB_BASE_REF || process.env.DOCS_PR_BASE)) {
    throw new Error(`Cannot establish SLOC comparison base ${target}`);
  }
  const refs = new Set(['HEAD', 'HEAD^', mergeBase.stdout?.trim()].filter(Boolean));
  for (const ref of refs) {
    const old = git(['show', `${ref}:${BASELINE_PATH}`]);
    if (old.status !== 0) continue; // The first gate commit has no predecessor baseline.
    const hits = checkBaselineChange(JSON.parse(old.stdout), current);
    if (hits.length) return hits;
  }
  return [];
}

const CONFIG_ROUTE_RULE = 'require-config-route-registration';
const KNOWN_HTTP_CONSTS: Readonly<Record<string, string>> = {
  NODE_LEAD_TOOLS_PREFIX: '/api/node/lead-tools',
  NODE_RELEASE_PATH: '/api/node/release',
  NODE_RELEASE_PACKAGE_PATH: '/api/node/release/package',
  NODE_SKILLS_PACKAGE_PREFIX: '/api/node/skills',
  DIRECTORY_FEED_PATH: '/api/project-directory/feed',
};
const EXTERNAL_LOCKED_CONFIG_TOOLS = [
  'list_config_actions',
  'propose_config_change',
  'request_action_card',
  'list_config_proposals',
] as const;
const VALID_CARD_KINDS: ReadonlySet<string> = new Set(ACTION_CARD_KINDS);

function lineOf(file: SourceFile, pos: number): number {
  let line = 1;
  for (let i = 0; i < pos && i < file.text.length; i += 1) {
    if (file.text.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

function propKeyName(node: AstNode): string | null {
  if (isIdentifier(node) || isStringLiteralLikeNode(node)) return node.text;
  return null;
}

function evalConstString(node: AstNode, consts: Readonly<Record<string, string>>): string | null {
  if (isStringLiteralLikeNode(node)) return node.text;
  if (isIdentifier(node) && Object.hasOwn(consts, node.text)) return consts[node.text]!;
  if (isPropertyAccessExpression(node) && isIdentifier(node.expression) && node.expression.text === 'LEGACY6_KIND_TO_ACTION_ID') {
    const key = node.name.text as keyof typeof LEGACY6_KIND_TO_ACTION_ID;
    if (Object.hasOwn(LEGACY6_KIND_TO_ACTION_ID, key)) return LEGACY6_KIND_TO_ACTION_ID[key];
  }
  if (isTemplateExpression(node)) {
    let out = node.head.text;
    for (const span of node.templateSpans) {
      const val = evalConstString(span.expression, consts);
      if (val === null) return null;
      out += val + span.literal.text;
    }
    return out;
  }
  return null;
}

function evalStringArray(node: AstNode, consts: Readonly<Record<string, string>>): string[] | null {
  if (!isArrayLiteralExpression(node)) return null;
  const out: string[] = [];
  for (const el of node.elements) {
    const val = evalConstString(el, consts);
    if (val === null) return null;
    out.push(val);
  }
  return out;
}

function collectStringConsts(file: SourceFile): Record<string, string> {
  const consts: Record<string, string> = { ...KNOWN_HTTP_CONSTS };
  function visit(node: AstNode): void {
    if (isVariableDeclaration(node) && isIdentifier(node.name) && node.initializer && isStringLiteralLikeNode(node.initializer)) {
      consts[node.name.text] = node.initializer.text;
    }
    node.forEachChild(visit);
  }
  visit(file);
  return consts;
}

export interface ConfigRouteGateInput {
  readonly httpFile: SourceFile;
  readonly routeModules?: readonly SourceFile[];
  readonly manifestFile: SourceFile;
  readonly toolsFile: SourceFile;
  readonly actionFiles: readonly { readonly relPath: string; readonly source: SourceFile }[];
}

// Mechanically verifies 100% browser write-route parity, zero zombie manifest entries, zero fake
// MCP tools / actionIds, L2 + `project.machines` auto-apply prohibition, and external isolation
// on all 4 config-parity MCP tools.
export function checkConfigRouteRegistration(input: ConfigRouteGateInput): Hit[] {
  const hits: Hit[] = [];
  let httpConsts = collectStringConsts(input.httpFile);

  // 1. Extract all browser write routes (`auth === 'login' && method !== 'GET'`) from `service/http.ts`.
  const browserWriteRoutes = new Map<string, number>();
  let foundRoutesArray = false;
  let source = input.httpFile;
  function visitHttp(node: AstNode): void {
    if (isVariableDeclaration(node) && isIdentifier(node.name) && node.name.text === 'routes'
      && node.initializer && isArrayLiteralExpression(node.initializer)) {
      foundRoutesArray = true;
      for (const el of node.initializer.elements) {
        if (!isObjectLiteralExpression(el)) continue;
        let method: string | null = null;
        let routePath: string | null = null;
        let auth = 'login';
        for (const prop of el.properties) {
          if (!isPropertyAssignment(prop)) continue;
          const k = propKeyName(prop.name);
          if (k === 'method') method = evalConstString(prop.initializer, httpConsts);
          else if (k === 'path') routePath = evalConstString(prop.initializer, httpConsts);
          else if (k === 'token') auth = 'token';
          else if (k === 'anonymous' && prop.initializer.kind === SyntaxKind.TrueKeyword) auth = 'anonymous';
          else if (k === 'node' && prop.initializer.kind === SyntaxKind.TrueKeyword) auth = 'node';
          else if (k === 'nodeRelease' && prop.initializer.kind === SyntaxKind.TrueKeyword) auth = 'nodeRelease';
          else if (k === 'wiki' && prop.initializer.kind === SyntaxKind.TrueKeyword) auth = 'wiki';
          else if (k === 'inbound' && prop.initializer.kind === SyntaxKind.TrueKeyword) auth = 'inbound';
        }
        if (auth === 'login' && method && method !== 'GET' && routePath) {
          browserWriteRoutes.set(`${method} ${routePath}`, lineOf(source, el.getStart(source)));
        }
      }
    }
    node.forEachChild(visitHttp);
  }
  visitHttp(input.httpFile);
  for (source of input.routeModules ?? []) {
    httpConsts = collectStringConsts(source);
    visitHttp(source);
  }
  if (!foundRoutesArray) {
    hits.push({ rule: CONFIG_ROUTE_RULE, file: 'service/http.ts', line: 1, snippet: 'cannot locate routes[] declaration in service/http.ts' });
  }

  // 2. Extract all registered `ConfigActionSpec` entries from `service/config-actions/*.ts`
  //    and enforce L2 + `project.machines` auto-apply prohibition.
  const registeredActions = new Set<string>();
  for (const { relPath, source } of input.actionFiles) {
    const actionConsts = collectStringConsts(source);
    function visitAction(node: AstNode): void {
      if (isObjectLiteralExpression(node)) {
        let actionId: string | null = null;
        let riskLevel: string | null = null;
        let allowAutoApply: boolean | null = null;
        let hasAllowProp = false;
        for (const prop of node.properties) {
          if (!isPropertyAssignment(prop)) continue;
          const k = propKeyName(prop.name);
          if (k === 'actionId') actionId = evalConstString(prop.initializer, actionConsts);
          else if (k === 'riskLevel') riskLevel = evalConstString(prop.initializer, actionConsts);
          else if (k === 'allowAgentAutoApply') {
            hasAllowProp = true;
            if (prop.initializer.kind === SyntaxKind.TrueKeyword) allowAutoApply = true;
            else if (prop.initializer.kind === SyntaxKind.FalseKeyword) allowAutoApply = false;
          }
        }
        if (actionId && riskLevel) {
          registeredActions.add(actionId);
          if ((riskLevel === 'L2' || actionId === 'project.machines') && (!hasAllowProp || allowAutoApply !== false)) {
            hits.push({
              rule: CONFIG_ROUTE_RULE,
              file: relPath,
              line: lineOf(source, node.getStart(source)),
              snippet: `forbidden auto-apply on ${actionId} (${riskLevel}): must declare allowAgentAutoApply: false`,
            });
          }
        }
      }
      node.forEachChild(visitAction);
    }
    visitAction(source);
  }

  // 3. Extract `TOOL_DECLARATIONS` from `service/tools.ts` and lock external isolation on the 4 config tools.
  const declaredTools = new Map<string, { crossProjectReadOnly: boolean | null; allowExternal: boolean | null; line: number }>();
  let foundToolDecls = false;
  function visitTools(node: AstNode): void {
    if (isVariableDeclaration(node) && isIdentifier(node.name) && node.name.text === 'TOOL_DECLARATIONS'
      && node.initializer && isObjectLiteralExpression(node.initializer)) {
      foundToolDecls = true;
      for (const prop of node.initializer.properties) {
        if (!isPropertyAssignment(prop)) continue;
        const toolName = propKeyName(prop.name);
        if (!toolName || !isObjectLiteralExpression(prop.initializer)) continue;
        let crossRO: boolean | null = null;
        let allowExt: boolean | null = null;
        for (const inner of prop.initializer.properties) {
          if (!isPropertyAssignment(inner)) continue;
          const k = propKeyName(inner.name);
          if (k === 'crossProjectReadOnly') {
            crossRO = inner.initializer.kind === SyntaxKind.TrueKeyword ? true : inner.initializer.kind === SyntaxKind.FalseKeyword ? false : null;
          } else if (k === 'allowExternal') {
            allowExt = inner.initializer.kind === SyntaxKind.TrueKeyword ? true : inner.initializer.kind === SyntaxKind.FalseKeyword ? false : null;
          }
        }
        declaredTools.set(toolName, { crossProjectReadOnly: crossRO, allowExternal: allowExt, line: lineOf(input.toolsFile, prop.getStart(input.toolsFile)) });
      }
    }
    node.forEachChild(visitTools);
  }
  visitTools(input.toolsFile);
  if (!foundToolDecls) {
    hits.push({ rule: CONFIG_ROUTE_RULE, file: 'service/tools.ts', line: 1, snippet: 'cannot locate TOOL_DECLARATIONS in service/tools.ts' });
  }
  for (const toolName of EXTERNAL_LOCKED_CONFIG_TOOLS) {
    const decl = declaredTools.get(toolName);
    if (!decl) {
      hits.push({ rule: CONFIG_ROUTE_RULE, file: 'service/tools.ts', line: 1, snippet: `missing required config MCP tool in TOOL_DECLARATIONS: ${toolName}` });
    } else if (decl.allowExternal !== false || decl.crossProjectReadOnly !== false) {
      hits.push({
        rule: CONFIG_ROUTE_RULE,
        file: 'service/tools.ts',
        line: decl.line,
        snippet: `config MCP tool ${toolName} must lock allowExternal: false and crossProjectReadOnly: false`,
      });
    }
  }

  // 4. Parse `CONFIG_ROUTE_MANIFEST` and cross-check completeness, zombies, fake tools, and actionIds.
  const manifestConsts = collectStringConsts(input.manifestFile);
  const manifestRoutes = new Map<string, number>();
  let foundManifest = false;
  function visitManifest(node: AstNode): void {
    if (isVariableDeclaration(node) && isIdentifier(node.name) && node.name.text === 'CONFIG_ROUTE_MANIFEST'
      && node.initializer && isObjectLiteralExpression(node.initializer)) {
      foundManifest = true;
      for (const prop of node.initializer.properties) {
        if (!isPropertyAssignment(prop)) continue;
        const routeKey = propKeyName(prop.name);
        const line = lineOf(input.manifestFile, prop.getStart(input.manifestFile));
        if (!routeKey || !isObjectLiteralExpression(prop.initializer)) continue;
        if (manifestRoutes.has(routeKey)) {
          hits.push({ rule: CONFIG_ROUTE_RULE, file: 'service/config-route-manifest.ts', line, snippet: `duplicate manifest entry: ${routeKey}` });
        }
        manifestRoutes.set(routeKey, line);

        let kind: string | null = null;
        let actionIds: string[] | null = null;
        let tools: string[] | null = null;
        let cardKind: string | null = null;
        let actionCardKind: string | null = null;
        let reason: string | null = null;
        for (const inner of prop.initializer.properties) {
          if (!isPropertyAssignment(inner)) continue;
          const k = propKeyName(inner.name);
          if (k === 'kind') kind = evalConstString(inner.initializer, manifestConsts);
          else if (k === 'actionIds') actionIds = evalStringArray(inner.initializer, manifestConsts);
          else if (k === 'tools') tools = evalStringArray(inner.initializer, manifestConsts);
          else if (k === 'cardKind') cardKind = evalConstString(inner.initializer, manifestConsts);
          else if (k === 'actionCardKind') actionCardKind = evalConstString(inner.initializer, manifestConsts);
          else if (k === 'reason') reason = evalConstString(inner.initializer, manifestConsts);
        }
        if (kind === 'registered') {
          if (!actionIds || actionIds.length === 0) {
            hits.push({ rule: CONFIG_ROUTE_RULE, file: 'service/config-route-manifest.ts', line, snippet: `registered route missing actionIds: ${routeKey}` });
          } else {
            for (const aid of actionIds) {
              if (!registeredActions.has(aid)) {
                hits.push({ rule: CONFIG_ROUTE_RULE, file: 'service/config-route-manifest.ts', line, snippet: `route ${routeKey} references unregistered actionId: ${aid}` });
              }
            }
          }
        } else if (kind === 'dedicated_mcp') {
          if (!tools || tools.length === 0) {
            hits.push({ rule: CONFIG_ROUTE_RULE, file: 'service/config-route-manifest.ts', line, snippet: `dedicated_mcp route missing tools: ${routeKey}` });
          } else {
            for (const tName of tools) {
              if (!declaredTools.has(tName)) {
                hits.push({ rule: CONFIG_ROUTE_RULE, file: 'service/config-route-manifest.ts', line, snippet: `route ${routeKey} references non-existent MCP tool: ${tName}` });
              }
            }
          }
        } else if (kind === 'action_card') {
          if (!cardKind || !VALID_CARD_KINDS.has(cardKind)) {
            hits.push({ rule: CONFIG_ROUTE_RULE, file: 'service/config-route-manifest.ts', line, snippet: `route ${routeKey} references unknown action_card kind: ${String(cardKind)}` });
          }
        } else if (kind === 'exempt') {
          if (!reason || reason.trim() === '') {
            hits.push({ rule: CONFIG_ROUTE_RULE, file: 'service/config-route-manifest.ts', line, snippet: `exempt route missing reason: ${routeKey}` });
          }
        } else if (kind === 'pending_wave_b') {
          // Wave B3 registered every remaining browser write route: a new `pending_wave_b` entry
          // would reopen the migration, so the gate refuses one outright.
          hits.push({ rule: CONFIG_ROUTE_RULE, file: 'service/config-route-manifest.ts', line, snippet: `retired pending_wave_b entry remains: ${routeKey}` });
        } else {
          hits.push({ rule: CONFIG_ROUTE_RULE, file: 'service/config-route-manifest.ts', line, snippet: `route ${routeKey} has invalid kind: ${String(kind)}` });
        }
        if (actionCardKind && !VALID_CARD_KINDS.has(actionCardKind)) {
          hits.push({ rule: CONFIG_ROUTE_RULE, file: 'service/config-route-manifest.ts', line, snippet: `route ${routeKey} references unknown actionCardKind: ${actionCardKind}` });
        }
      }
    }
    node.forEachChild(visitManifest);
  }
  visitManifest(input.manifestFile);
  if (!foundManifest) {
    hits.push({ rule: CONFIG_ROUTE_RULE, file: 'service/config-route-manifest.ts', line: 1, snippet: 'cannot locate CONFIG_ROUTE_MANIFEST' });
  }

  for (const [routeKey, line] of browserWriteRoutes) {
    if (!manifestRoutes.has(routeKey)) {
      hits.push({ rule: CONFIG_ROUTE_RULE, file: 'service/http.ts', line, snippet: `unregistered browser write route: ${routeKey}` });
    }
  }
  for (const [routeKey, line] of manifestRoutes) {
    if (!browserWriteRoutes.has(routeKey)) {
      hits.push({ rule: CONFIG_ROUTE_RULE, file: 'service/config-route-manifest.ts', line, snippet: `zombie manifest route not found in service/http.ts: ${routeKey}` });
    }
  }

  return hits;
}

const SETTINGS_RULE = 'setting-consumers';

// A policy row, a search link and a string in a comment cannot make an unused setting live.
// Count consumers at the effective-value boundary, where changes actually reach the service.
export function checkSettingConsumers(
  sources: readonly { file: string; source: SourceFile }[],
  keys: readonly string[] = Object.keys(SETTINGS),
): Hit[] {
  const known = new Set(keys);
  const reads = new Set<string>();
  const tierKeys = EXECUTOR_IDS.flatMap(executor => TIER_IDS.map(tier => defaultTierKey(executor, tier)));
  const definitions = new Set<string>([...DISPATCH_ORDER_KEYS, ...tierKeys]);
  const hits: Hit[] = [];
  for (const { file, source } of sources) {
    const issue = (node: AstNode, snippet: string) => {
      hits.push({ rule: SETTINGS_RULE, file, line: lineOf(source, node.getStart(source)), snippet });
    };
    function readKey(node: AstNode): string | undefined {
      if (!isCallExpression(node)) return;
      const callee = node.expression;
      if (isPropertyAccessExpression(callee)) {
        const owner = callee.expression;
        const receiver = isPropertyAccessExpression(owner) ? owner.name : owner;
        if (!isIdentifier(receiver)) return;
        if (!(callee.name.text === 'get' && receiver.text === 'settings') &&
          !(callee.name.text === 'tuned' && receiver.text === 'options')) return;
      } else if (!isIdentifier(callee) || !(callee.text === 'tuned' ||
        (callee.text === 'get' && ['service/wiki-limits.ts', 'service/node-output.ts'].includes(file)))) return;
      const key = node.arguments[0];
      if (!key) return;
      if (isIdentifier(key) && key.text === 'DISPATCH_PRESETS_KEY') return DISPATCH_PRESETS_KEY;
      if (isStringLiteralLikeNode(key)) return key.text;
      if (isCallExpression(key) && isIdentifier(key.expression) && key.expression.text === 'dispatchOrderKey') {
        for (const order of DISPATCH_ORDER_KEYS) reads.add(order);
      }
    }
    function visit(node: AstNode): void {
      if (isCallExpression(node)) {
        const key = readKey(node);
        if (key) reads.add(key);
        if (isIdentifier(node.expression) && node.expression.text === 'hostDefaultTiersOf') {
          for (const key of tierKeys) reads.add(key);
        }
      }
      if (isPropertyAssignment(node) && isObjectLiteralExpression(node.initializer)
        && node.initializer.properties.some(p => isPropertyAssignment(p) && propKeyName(p.name) === 'default')) {
        const key = isComputedPropertyName(node.name)
          ? evalConstString(node.name.expression, { DISPATCH_PRESETS_KEY }) : propKeyName(node.name);
        if (key && known.has(key)) {
          if (file !== 'service/settings.ts' || definitions.has(key)) issue(node, 'duplicate default: ' + key);
          else definitions.add(key);
        }
      }
      if (isBinaryExpression(node) && (node.operatorToken.kind === SyntaxKind.QuestionQuestionToken ||
        node.operatorToken.kind === SyntaxKind.BarBarToken && isLiteralExpression(node.right))) {
        const key = readKey(node.left);
        if (key && known.has(key)) issue(node, 'duplicate default: ' + key);
      }
      node.forEachChild(visit);
    }
    visit(source);
  }
  for (const key of keys) {
    // Retained for old ledgers after automatic Lead creation was retired.
    if (key === 'lead.softMaxActive' && SETTINGS[key].visibility === 'internal') continue;
    if (!reads.has(key)) hits.push({ rule: SETTINGS_RULE, file: 'service/settings.ts', line: 1, snippet: 'no runtime consumer: ' + key });
  }
  return hits;
}

function sourceChecks(files: string[], baseline: Record<string, number>): Hit[] {
  const scratch = mkdtempSync(join(tmpdir(), 'tycho-architecture-'));
  const api = new API();
  try {
    // Cover even new files outside either typecheck project's include patterns.
    const config = join(scratch, 'tsconfig.json');
    writeFileSync(config, JSON.stringify({ files, compilerOptions: { allowJs: true, jsx: 'preserve', types: [], module: 'nodenext' } }));
    const program = api.updateSnapshot({ openProjects: [config] }).getProjects()[0]!.program;
    const rel = (file: string) => relative(ROOT, file).replaceAll('\\', '/');
    const hits: Hit[] = [];
    const paths = new Set(files.map(rel));
    for (const path of Object.keys(baseline)) {
      if (!paths.has(path) || !subjectToSloc(path)) hits.push({ rule: 'runtime-sloc', file: path, line: 1, snippet: 'remove stale baseline entry' });
    }
    for (const path of files) {
      if (!subjectToSloc(rel(path))) continue;
      const source = program.getSourceFile(path);
      if (!source) throw new Error(`Cannot measure ${path}`);
      hits.push(...checkSloc(rel(path), sourceSloc(source), baseline));
    }
    const graph = new Map<string, string[]>();
    function readEdges(file: string): void {
      if (graph.has(file)) return;
      const source = program.getSourceFile(resolve(ROOT, file));
      if (!source) throw new Error(`Cannot read split dependency ${file}`);
      const deps = runtimeImports(source).filter(spec => spec.startsWith('.') && SOURCE_EXTS.has(extname(spec)))
        .map(spec => rel(resolve(ROOT, dirname(file), spec)));
      graph.set(file, deps);
      for (const dep of deps) readEdges(dep);
    }
    for (const leaf of Object.values(SPLIT_DOMAINS).flat()) readEdges(leaf);
    const httpFile = program.getSourceFile(resolve(ROOT, 'service/http.ts'));
    const manifestFile = program.getSourceFile(resolve(ROOT, 'service/config-route-manifest.ts'));
    const toolsFile = program.getSourceFile(resolve(ROOT, 'service/tools.ts'));
    const actionFiles = files
      .filter((f) => /^service\/config-actions\/.+\.ts$/.test(rel(f)))
      .map((f) => ({ relPath: rel(f), source: program.getSourceFile(f)! }))
      .filter((entry) => Boolean(entry.source));
    if (httpFile && manifestFile && toolsFile) {
      const routeModules = HTTP_ROUTE_MODULES.map(file => program.getSourceFile(resolve(ROOT,file))!);
      hits.push(...checkConfigRouteRegistration({ httpFile, routeModules, manifestFile, toolsFile, actionFiles }));
    } else {
      hits.push({ rule: CONFIG_ROUTE_RULE, file: 'service/config-route-manifest.ts', line: 1, snippet: 'missing http.ts, config-route-manifest.ts, or tools.ts for AST route gate' });
    }
    hits.push(...checkSettingConsumers(files
      .filter(path => rel(path).startsWith('service/') && !isTestFile(rel(path)))
      .map(path => ({ file: rel(path), source: program.getSourceFile(path)! }))));
    return hits.concat(checkSplitCycles(graph));
  } finally {
    api.close();
    rmSync(scratch, { recursive: true, force: true });
  }
}

export function checkOrchestrationExecutorBranches(relPath: string, lines: readonly string[]): Hit[] {
  if (relPath === 'node/watch.ts' || relPath === 'runner/snapshot.ts') {
    return scanPattern('no-new-orchestration-executor-branch', relPath, lines, /(?:argv\[0\]|snapshot\.executor)\s*[!=]==\s*['"](?:codex|gemini|claude|dsh)['"]/);
  }
  if (!CORE_ORCHESTRATION_FILES.has(relPath) && !splitFiles.has(relPath)) return [];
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

// Explicit console plain-text whitelist for `<pre>` / `whitespace-pre-wrap` / `whitespace-pre-line`.
// All agent/task/wiki prose must render through `<Markdown>` or `stripMarkdownToPreview`; only
// genuine code/log/diff/snapshot/owner-plain-text containers belong here.
const RAW_TEXT_ALLOWLIST: ReadonlyMap<string, 'both' | 'pre-only' | 'whitespace-only'> = new Map([
  // 1. Markdown renderer & shared PRE style constant
  ['console/src/components/markdown.tsx', 'both'],
  ['console/src/components/bits.tsx', 'both'],
  // 2. Raw code / file / artifact previewers
  ['console/src/v1/files/preview-stage.tsx', 'both'],
  ['console/src/components/file-preview.tsx', 'both'],
  ['console/src/components/artifact-preview.tsx', 'both'],
  // 3. Git diffs & inline code annotations
  ['console/src/v1/diff/index.tsx', 'both'],
  // 4. Execution diagnostics, tool I/O, patches, trajectory JSON (never thinking prose!)
  ['console/src/components/run-diagnostics.tsx', 'both'],
  ['console/src/components/router-trajectory.tsx', 'both'],
  ['console/src/components/run-site.tsx', 'pre-only'],
  // 5. Machine probe / update / auth terminal output
  ['console/src/v1/compute/machine-management.tsx', 'both'],
  ['console/src/v1/compute/account-members.tsx', 'both'],
  ['console/src/v1/compute/account-inspector.tsx', 'both'],
  ['console/src/components/claude-login.tsx', 'both'],
  // 6. Raw prompt / JSON snapshot inspection
  ['console/src/v1/task-brief.tsx', 'both'],
  ['console/src/v1/wiki/prompt-sheet.tsx', 'both'],
  ['console/src/v1/wiki/context-layers.tsx', 'both'],
  // 7. Owner plain-text bubbles, drafts, quotes, feedback, pasted text (never cross-agent `<pre>`!)
  ['console/src/v1/chat/message-item.tsx', 'whitespace-only'],
  ['console/src/v1/chat/index.tsx', 'whitespace-only'],
  ['console/src/components/quote-tray.tsx', 'whitespace-only'],
  ['console/src/components/side-ask-drawer.tsx', 'whitespace-only'],
  ['console/src/components/task-feedback.tsx', 'whitespace-only'],
  ['console/src/v1/inbox/unassigned-detail.tsx', 'whitespace-only'],
  ['console/src/components/composer-triggers.tsx', 'both'],
  // 8. Schedule instructions, wake reasons, and pool operator notes
  ['console/src/v1/schedule/agent.tsx', 'whitespace-only'],
  ['console/src/v1/compute/pool-lifecycle.tsx', 'whitespace-only'],
  // 9. Plain system / breaker incident alerts
  ['console/src/v1/inbox/index.tsx', 'whitespace-only'],
]);

const RAW_PRE_RE = /<pre\b/;
const RAW_WS_RE = /\bwhitespace-pre-(?:wrap|line)\b/;

export function checkRawMarkdownProse(relPath: string, lines: readonly string[]): Hit[] {
  if (!relPath.startsWith('console/src/') || !relPath.endsWith('.tsx') || isTestFile(relPath)) return [];
  const allowed = RAW_TEXT_ALLOWLIST.get(relPath);
  if (allowed === 'both') return [];
  const pattern = allowed === 'pre-only'
    ? RAW_WS_RE
    : allowed === 'whitespace-only'
      ? RAW_PRE_RE
      : /<pre\b|\bwhitespace-pre-(?:wrap|line)\b/;
  return scanPattern('no-raw-markdown-prose-surface', relPath, lines, pattern);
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
    id: 'no-raw-markdown-prose-surface',
    description: 'Forbid rendering agent/task/wiki prose via raw `<pre>` or `whitespace-pre-wrap`/`whitespace-pre-line` outside the explicit code/log/diff/owner-plain-text whitelist; use `<Markdown>` or `stripMarkdownToPreview()`.',
    maxAllowed: 0,
    check(rel, lines) {
      return checkRawMarkdownProse(rel, lines);
    },
  },
  {
    id: 'no-duplicate-strip-markdown-preview',
    description: 'Forbid duplicate `stripMarkdownToPreview` helpers outside `console/src/lib/markdown-preview.ts`.',
    maxAllowed: 0,
    check(rel, lines) {
      if (!rel.startsWith('console/src/') || isTestFile(rel) || rel === 'console/src/lib/markdown-preview.ts') return [];
      return scanPattern(this.id, rel, lines, /\b(?:function|const)\s+stripMarkdownToPreview\b/);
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
  {
    id: 'no-split-orchestration-executor-branch',
    description: 'Apply the orchestration branch gate to all split domains. Only the existing ledger quota normalization is grandfathered.',
    maxAllowed: 0,
    check(rel, lines) {
      if (!splitFiles.has(rel)) return [];
      const hits = checkOrchestrationExecutorBranches(rel, lines);
      const legacy = rel === 'service/ledger.ts' ? hits.find(hit =>
        hit.snippet === "const window = executor === 'claude' ? claudeQuotaWindow(raw) : raw;") : undefined;
      return hits.filter(hit => hit !== legacy);
    },
  },
  // ---- Monotonic ratchet rules (zero new violations permitted) ----
  {
    id: 'no-new-orchestration-executor-branch',
    description: 'Forbid introducing new hardcoded executor-name comparisons, switch cases, sets/arrays, or boolean lookup maps in core orchestration files (`service/session-host.ts`, `node/lead-turn.ts`, `service/remote-lead-turns.ts`, `service/tools.ts`); declare new generic capabilities on `Adapter` in `adapters/`.',
    maxAllowed: 7,
    check(rel, lines) {
      return splitFiles.has(rel) ? [] : checkOrchestrationExecutorBranches(rel, lines);
    },
  },
];

if (import.meta.main) {
  const files = [
    ...walkSources(join(ROOT, 'adapters')),
    ...walkSources(join(ROOT, 'runner')),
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

  const baseline: Record<string, number> = JSON.parse(readFileSync(join(ROOT, BASELINE_PATH), 'utf8'));
  const findings = [...baselineHistory(baseline), ...sourceChecks(files, baseline)];
  for (const id of ['runtime-sloc', 'split-runtime-cycle', CONFIG_ROUTE_RULE, SETTINGS_RULE]) {
    const hits = findings.filter(hit => hit.rule === id);
    summary.push(`${id}=${hits.length}/0`);
    for (const hit of hits) console.error(`[ARCH FAIL] ${id}: ${hit.file}:${hit.line}: ${hit.snippet}`);
  }
  failed ||= findings.length > 0;
  if (failed) {
    process.exit(1);
  }
  console.log(`Architecture check PASSED (${files.length} files scanned): ${summary.join(', ')}`);
}
