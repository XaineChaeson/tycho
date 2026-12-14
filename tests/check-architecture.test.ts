// Guards the AST drift gate (`require-config-route-registration`) in `scripts/check-architecture.ts`.
// Failures guarded by this suite (5 independent negative controls + live repo verification):
//   1. An unregistered browser write route added to `service/http.ts` slips past CI.
//   2. A zombie manifest entry remains in `service/config-route-manifest.ts` after route removal.
//   3. A `dedicated_mcp` manifest entry names a non-existent tool or a `registered` entry names an
//      unregistered `actionId`.
//   4. An L2 action or `project.machines` enables `allowAgentAutoApply: true`.
//   5. Any of the 4 config-parity MCP tools weakens `allowExternal: false` or `crossProjectReadOnly: false`.
import './guard.ts';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { API } from 'typescript/unstable/sync';
import { HTTP_ROUTE_MODULES, checkConfigRouteRegistration } from '../scripts/check-architecture.ts';
import { CONFIG_ROUTE_MANIFEST } from '../service/config-route-manifest.ts';

const ROOT = resolve(import.meta.dirname, '..');

function runGateWithSources(
  t: TestContext,
  sources: { http: string; manifest: string; tools: string; actions: Record<string, string> },
) {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-arch-gate-'));
  const api = new API();
  t.after(() => { api.close(); rmSync(dir, { recursive: true, force: true }); });

  const httpPath = join(dir, 'http.ts');
  const manifestPath = join(dir, 'config-route-manifest.ts');
  const toolsPath = join(dir, 'tools.ts');
  const actionPaths: { relPath: string; absPath: string }[] = [];
  writeFileSync(httpPath, sources.http);
  writeFileSync(manifestPath, sources.manifest);
  writeFileSync(toolsPath, sources.tools);
  for (const [name, content] of Object.entries(sources.actions)) {
    const absPath = join(dir, name);
    writeFileSync(absPath, content);
    actionPaths.push({ relPath: `service/config-actions/${name}`, absPath });
  }
  const configPath = join(dir, 'tsconfig.json');
  writeFileSync(configPath, JSON.stringify({
    files: [httpPath, manifestPath, toolsPath, ...actionPaths.map((a) => a.absPath)],
    compilerOptions: { allowJs: true, types: [], module: 'nodenext' },
  }));
  const program = api.updateSnapshot({ openProjects: [configPath] }).getProjects()[0]!.program;
  return checkConfigRouteRegistration({
    httpFile: program.getSourceFile(httpPath)!,
    manifestFile: program.getSourceFile(manifestPath)!,
    toolsFile: program.getSourceFile(toolsPath)!,
    actionFiles: actionPaths.map((a) => ({ relPath: a.relPath, source: program.getSourceFile(a.absPath)! })),
  });
}

function baseFixture() {
  return {
    http: `
      const SETTING = '/api/settings/:key([\\\\w.]+)';
      const routes: Route[] = [
        { method: 'GET', path: '/api/state', outside: true, handle: () => {} },
        { method: 'PUT', path: SETTING, outside: true, handle: () => {} },
        { method: 'POST', path: '/api/projects/:id/triggers', outside: true, handle: () => {} },
        { method: 'POST', path: '/api/logout', outside: true, handle: () => {} },
        { method: 'POST', path: '/api/node/poll', node: true, outside: true, handle: () => {} },
      ];
    `,
    manifest: `
      export const CONFIG_ROUTE_MANIFEST = {
        'PUT /api/settings/:key([\\\\w.]+)': { kind: 'registered', actionIds: ['settings.update_tunable'] },
        'POST /api/projects/:id/triggers': { kind: 'dedicated_mcp', tools: ['create_trigger'] },
        'POST /api/logout': { kind: 'exempt', reason: 'Owner session sign-out' },
      };
    `,
    tools: `
      export const TOOL_DECLARATIONS = {
        create_trigger: { actionKind: 'schedule_write', scope: 'both', crossProjectReadOnly: false },
        list_config_actions: { actionKind: 'read_query', scope: 'both', crossProjectReadOnly: false, allowExternal: false },
        propose_config_change: { actionKind: 'direct_write', scope: 'both', crossProjectReadOnly: false, allowExternal: false },
        request_action_card: { actionKind: 'direct_write', scope: 'both', crossProjectReadOnly: false, allowExternal: false },
        list_config_proposals: { actionKind: 'read_query', scope: 'both', crossProjectReadOnly: false, allowExternal: false },
      };
    `,
    actions: {
      'legacy6.ts': `
        const a1 = { actionId: 'settings.update_tunable', riskLevel: 'L1', allowAgentAutoApply: true };
        const a2 = { actionId: 'project.machines', riskLevel: 'L2', allowAgentAutoApply: false };
      `,
    },
  };
}

test('live repository passes require-config-route-registration with 0 violations', (t) => {
  // Every module in the directory: a new Wave's file is picked up without editing this list.
  const actions = Object.fromEntries(readdirSync(join(ROOT, 'service/config-actions'))
    .filter((name) => name.endsWith('.ts'))
    .map((name) => [name, readFileSync(join(ROOT, 'service/config-actions', name), 'utf8')]));
  const hits = runGateWithSources(t, {
    http: ['service/http.ts', ...HTTP_ROUTE_MODULES].map(file => readFileSync(join(ROOT,file),'utf8')).join('\n'),
    manifest: readFileSync(join(ROOT, 'service/config-route-manifest.ts'), 'utf8'),
    tools: readFileSync(join(ROOT, 'service/tools.ts'), 'utf8'),
    actions,
  });
  assert.deepEqual(hits, []);
});

test('negative control 1: unregistered browser write route in http.ts is caught', (t) => {
  const src = baseFixture();
  assert.deepEqual(runGateWithSources(t, src), []);
  src.http = src.http.replace(
    "{ method: 'POST', path: '/api/logout', outside: true, handle: () => {} },",
    "{ method: 'POST', path: '/api/logout', outside: true, handle: () => {} },\n{ method: 'POST', path: '/api/unregistered-feature', outside: true, handle: () => {} },",
  );
  const hits = runGateWithSources(t, src);
  assert.equal(hits.length, 1);
  assert.equal(hits[0]!.rule, 'require-config-route-registration');
  assert.match(hits[0]!.snippet, /unregistered browser write route: POST \/api\/unregistered-feature/);
});

test('negative control 2: zombie route in config-route-manifest.ts is caught', (t) => {
  const src = baseFixture();
  src.manifest = src.manifest.replace(
    "'POST /api/logout': { kind: 'exempt', reason: 'Owner session sign-out' },",
    "'POST /api/logout': { kind: 'exempt', reason: 'Owner session sign-out' },\n'DELETE /api/removed-zombie': { kind: 'exempt', reason: 'stale' },",
  );
  const hits = runGateWithSources(t, src);
  assert.equal(hits.length, 1);
  assert.match(hits[0]!.snippet, /zombie manifest route.*DELETE \/api\/removed-zombie/);
});

test('negative control 3: fake dedicated MCP tool and unregistered actionId are caught', (t) => {
  const src = baseFixture();
  src.manifest = src.manifest
    .replace("tools: ['create_trigger']", "tools: ['ghost_nonexistent_tool']")
    .replace("actionIds: ['settings.update_tunable']", "actionIds: ['ghost.unregistered_action']");
  const hits = runGateWithSources(t, src);
  assert.equal(hits.length, 2);
  assert.ok(hits.some((h) => /non-existent MCP tool: ghost_nonexistent_tool/.test(h.snippet)));
  assert.ok(hits.some((h) => /unregistered actionId: ghost\.unregistered_action/.test(h.snippet)));
});

test('negative control 4: L2 action or project.machines enabling allowAgentAutoApply is caught', (t) => {
  const srcL2 = baseFixture();
  srcL2.actions['legacy6.ts'] = `
    const a1 = { actionId: 'settings.update_tunable', riskLevel: 'L1', allowAgentAutoApply: true };
    const a2 = { actionId: 'security.risky_action', riskLevel: 'L2', allowAgentAutoApply: true };
  `;
  const hitsL2 = runGateWithSources(t, srcL2);
  assert.equal(hitsL2.length, 1);
  assert.match(hitsL2[0]!.snippet, /forbidden auto-apply on security\.risky_action \(L2\)/);

  const srcMachines = baseFixture();
  srcMachines.actions['legacy6.ts'] = `
    const a1 = { actionId: 'settings.update_tunable', riskLevel: 'L1', allowAgentAutoApply: true };
    const a2 = { actionId: 'project.machines', riskLevel: 'L1', allowAgentAutoApply: true };
  `;
  const hitsMachines = runGateWithSources(t, srcMachines);
  assert.equal(hitsMachines.length, 1);
  assert.match(hitsMachines[0]!.snippet, /forbidden auto-apply on project\.machines/);
});

test('negative control 5: weakening allowExternal or crossProjectReadOnly on any of the 4 config MCP tools is caught', (t) => {
  for (const [label, mutator] of [
    ['list_config_actions allowExternal=true', (s: string) => s.replace("list_config_actions: { actionKind: 'read_query', scope: 'both', crossProjectReadOnly: false, allowExternal: false }", "list_config_actions: { actionKind: 'read_query', scope: 'both', crossProjectReadOnly: false, allowExternal: true }")],
    ['propose_config_change missing allowExternal', (s: string) => s.replace("propose_config_change: { actionKind: 'direct_write', scope: 'both', crossProjectReadOnly: false, allowExternal: false }", "propose_config_change: { actionKind: 'direct_write', scope: 'both', crossProjectReadOnly: false }")],
    ['request_action_card crossProjectReadOnly=true', (s: string) => s.replace("request_action_card: { actionKind: 'direct_write', scope: 'both', crossProjectReadOnly: false, allowExternal: false }", "request_action_card: { actionKind: 'direct_write', scope: 'both', crossProjectReadOnly: true, allowExternal: false }")],
    ['list_config_proposals crossProjectReadOnly=true', (s: string) => s.replace("list_config_proposals: { actionKind: 'read_query', scope: 'both', crossProjectReadOnly: false, allowExternal: false }", "list_config_proposals: { actionKind: 'read_query', scope: 'both', crossProjectReadOnly: true, allowExternal: false }")],
  ] as const) {
    const src = baseFixture();
    src.tools = mutator(src.tools);
    const hits = runGateWithSources(t, src);
    assert.equal(hits.length, 1, label);
    assert.match(hits[0]!.snippet, /must lock allowExternal: false and crossProjectReadOnly: false/, label);
  }
});

test('the whole browser write surface is registered: zero pending_wave_b remains (Wave B3 lock)', (t) => {
  // 6. Wave B3 closed the migration: every route in the manifest names a real action, a real
  //    card, a real tool or an explicit exemption, and no `pending_wave_b` entry may come back.
  const pending = Object.entries(CONFIG_ROUTE_MANIFEST).filter(([, entry]) => entry.kind === 'pending_wave_b');
  assert.deepEqual(pending, [], 'service/config-route-manifest.ts must hold zero pending_wave_b entries');
  const hits = runGateWithSources(t, {
    http: ['service/http.ts', ...HTTP_ROUTE_MODULES].map(file => readFileSync(join(ROOT,file),'utf8')).join('\n'),
    manifest: readFileSync(join(ROOT, 'service/config-route-manifest.ts'), 'utf8'),
    tools: readFileSync(join(ROOT, 'service/tools.ts'), 'utf8'),
    actions: Object.fromEntries(readdirSync(join(ROOT, 'service/config-actions'))
      .filter((name) => name.endsWith('.ts'))
      .map((name) => [name, readFileSync(join(ROOT, 'service/config-actions', name), 'utf8')])),
  });
  assert.deepEqual(hits, []);

  const withPending = baseFixture();
  withPending.http = withPending.http
    .replace("const SETTING =", "const SETTING2 = '/api/settings/:key([\\\\w.]+)2';\n      const SETTING =")
    .replace(
      "{ method: 'POST', path: '/api/logout', outside: true, handle: () => {} },",
      "{ method: 'POST', path: '/api/logout', outside: true, handle: () => {} },\n{ method: 'PUT', path: SETTING2, outside: true, handle: () => {} },",
    );
  withPending.manifest = withPending.manifest.replace(
    "'POST /api/logout': { kind: 'exempt', reason: 'Owner session sign-out' },",
    "'POST /api/logout': { kind: 'exempt', reason: 'Owner session sign-out' },\n'PUT /api/settings/:key([\\\\w.]+)2': { kind: 'pending_wave_b', wave: 'B3', plannedActionId: 'ghost.later' },",
  );
  const pendingHits = runGateWithSources(t, withPending);
  assert.equal(pendingHits.length, 1);
  assert.match(pendingHits[0]!.snippet, /retired pending_wave_b entry remains/);
});
