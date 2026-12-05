// Guards against the Wiki MCP being a way past the Wiki it serves
// (docs/design/knowledge-and-skills.md §4.2, §4.3): its token reaching the Router's tools, the
// routes only this machine's own processes may use, the console, or any tool but the four; the MCP
// answering on the outside listener; reading and writing being one grant, or a revoked token still
// opening anything; a path or an id in a request making the service read a file of the host; a
// machine elsewhere reaching it without both its node token and a Wiki token; and the three ways a
// read can end — the service unavailable, nothing in that range, a hit — being told apart wrongly or
// not at all, so that a session takes "unavailable" for "nothing there".
// The retired node URL and header cannot authorize a call.
import './guard.ts';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test, type TestContext } from 'node:test';
import { consoleApp, LOGIN_TOKEN, SHUTDOWN_TOKEN, TOOL_TOKEN } from './console-helpers.ts';
import { seedPage } from './wiki-seed.ts';
import { createRunKnowledgeAuth, type RunKnowledgeAuth } from '../service/run-knowledge-auth.ts';
import { WIKI_MCP, notFoundInScope, serviceUnavailable, wikiCitation, type WikiTokenGrant } from '../shared/wiki.ts';
import { USER } from './helpers.ts';

const MCP_SERVER = join(import.meta.dirname, '..', 'service', 'knowledge-mcp.ts');

type App = Awaited<ReturnType<typeof consoleApp>>;

// Every token names a run of its own: issuing twice for one run is the same token, as a round asks
// for its credential again.
let runSeq = 0;
function issue(auth: RunKnowledgeAuth, projectId: string, grants: readonly WikiTokenGrant[], executor = 'claude') {
  runSeq += 1;
  const runId = `run-mcp-${runSeq}`;
  return { runId, token: auth.issue({ runId, taskId: 'task-1', projectId, executor, grants }) };
}

const mcp = (app: App, token: string, body: unknown): Promise<Response> =>
  fetch(`${app.url}/api/wiki/mcp`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

async function call(app: App, token: string, name: string, args: unknown): Promise<{ text: string; isError: boolean }> {
  const response = await mcp(app, token, { method: 'tools/call', name, arguments: args });
  assert.equal(response.status, 200, await response.clone().text());
  const result = (await response.json()) as { content: { text: string }[]; isError?: boolean };
  return { text: result.content[0]!.text, isError: result.isError === true };
}

// The stdio server as a session would start it: one process, lines in, lines out.
function stdioServer(t: TestContext, args: string[], env: Record<string, string>) {
  const child = spawn(process.execPath, [MCP_SERVER, ...args], { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
  t.after(() => child.kill());
  const waiting = new Map<number, (message: { result?: any; error?: { message: string } }) => void>();
  createInterface({ input: child.stdout }).on('line', (line) => {
    const message = JSON.parse(line) as { id: number; result?: unknown; error?: { message: string } };
    waiting.get(message.id)?.(message);
  });
  let next = 0;
  const request = (method: string, params: unknown = {}) =>
    new Promise<{ result?: any; error?: { message: string } }>((resolve) => {
      next += 1;
      waiting.set(next, resolve);
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: next, method, params })}\n`);
    });
  const tool = async (name: string, args: unknown): Promise<{ text: string; isError: boolean }> => {
    const { result } = await request('tools/call', { name, arguments: args });
    return { text: result.content[0].text as string, isError: result.isError === true };
  };
  return { request, tool };
}

test('a wiki token opens the four Wiki tools and nothing else, and only on the inside listener', async (t) => {
  const auth = createRunKnowledgeAuth();
  const app = await consoleApp(t, { runKnowledgeAuth: auth });
  const { token } = issue(auth, app.f.projectId, ['read', 'write']);
  const listed = (await (await mcp(app, token, { method: 'tools/list' })).json()) as { tools: { name: string }[] };
  assert.deepEqual(listed.tools.map(({ name }) => name).sort(), ['list_wiki', 'read_wiki', 'search_wiki', 'write_wiki']);
  // Not the Router's tools, not this machine's own routes, not the console.
  for (const [method, path] of [['POST', '/tools/list'], ['POST', '/tools/call'], ['POST', '/api/login-links'], ['POST', '/api/shutdown'], ['GET', '/api/instance'], ['GET', '/api/wiki']] as const) {
    const response = await fetch(`${app.url}${path}`, { method, headers: { Authorization: `Bearer ${token}` }, ...(method === 'POST' ? { body: '{}' } : {}) });
    assert.equal(response.status, 401, `${method} ${path}`);
  }
  // A tool name of the Router's is no tool here.
  const projects = app.f.ledger.listProjects().length;
  assert.deepEqual(await call(app, token, 'create_project', { name: '从 Wiki 令牌建的' }), { text: '没有这个工具：create_project', isError: true });
  assert.equal(app.f.ledger.listProjects().length, projects);
  // The Router's and this machine's own tokens are not Wiki tokens.
  for (const other of [TOOL_TOKEN, LOGIN_TOKEN, SHUTDOWN_TOKEN]) assert.equal((await mcp(app, other, { method: 'tools/list' })).status, 401);
  // The outside listener does not have the route at all: it answers as for a path nobody serves.
  const outside = await app.http.outside.listen(0);
  const ask = async (path: string) => {
    const response = await fetch(`http://127.0.0.1:${outside}${path}`, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify({ method: 'tools/list' }) });
    return [response.status, await response.text()];
  };
  assert.deepEqual(await ask('/api/wiki/mcp'), await ask('/api/no-such-route'));
});

test('reading and writing are separate grants, and a revoked token opens nothing', async (t) => {
  const auth = createRunKnowledgeAuth();
  const app = await consoleApp(t, { runKnowledgeAuth: auth });
  await app.f.ledger.wiki.ensureDefaultVault();
  const reader = issue(auth, app.f.projectId, ['read']);
  const writer = issue(auth, app.f.projectId, ['write']);
  const listed = (await (await mcp(app, reader.token, { method: 'tools/list' })).json()) as { tools: { name: string }[] };
  assert.deepEqual(listed.tools.map(({ name }) => name).sort(), ['list_wiki', 'read_wiki', 'search_wiki'], '只有读取授权，写入工具根本不在清单里');
  assert.equal((await call(app, reader.token, 'list_wiki', {})).isError, false);
  assert.deepEqual(await call(app, reader.token, 'write_wiki', { path: 'global/x.md', content: '# x', rationale: 'r' }), { text: '这个令牌没有写入的授权', isError: true });
  assert.deepEqual(await call(app, writer.token, 'search_wiki', { query: 'x' }), { text: '这个令牌没有读取的授权', isError: true });
  // The default vault opens each project's own room to write; the shared `global/` stays the
  // owner's, so the write goes to this project's room.
  const path = `projects/${app.f.projectId}/from-writer.md`;
  const wrote = await call(app, writer.token, 'write_wiki', { path, content: '---\ntitle: 来自写入令牌\n---\n\n# 来自写入令牌\n', rationale: '写一页' });
  assert.equal(wrote.isError, false, wrote.text);
  const mode = (JSON.parse(wrote.text) as { mode: string }).mode;
  assert.ok(mode === 'committed' || mode === 'proposed');
  // Who wrote it is the token's own session, whatever the request says.
  const proposal = app.f.ledger.wiki.listProposals().find((each) => each.path === path)!;
  assert.equal(proposal.proposed_by, 'worker:claude');
  assert.equal(proposal.source, 'mcp');
  auth.revoke(reader.runId);
  assert.equal((await mcp(app, reader.token, { method: 'tools/list' })).status, 401);
});

test('no file of the host is read by a path or an id a request names', async (t) => {
  const auth = createRunKnowledgeAuth();
  const app = await consoleApp(t, { runKnowledgeAuth: auth });
  await app.f.ledger.wiki.ensureDefaultVault();
  const { token } = issue(auth, app.f.projectId, ['read', 'write']);
  mkdirSync(join(app.f.dir, 'secrets'), { recursive: true });
  const secret = join(app.f.dir, 'secrets', 'wecom');
  writeFileSync(secret, 'TOPSECRET-VALUE\n');
  // A path that tries to leave the repository is refused before anything is written.
  for (const path of ['../secrets/wecom.md', '..\\..\\ledger.db', 'raw/../secrets/wecom.md']) {
    const escaped = await call(app, token, 'write_wiki', { path, content: '# x', rationale: 'r' });
    assert.equal(escaped.isError, true, path);
    assert.match(escaped.text, /路径/);
  }
  assert.equal(readFileSync(secret, 'utf8'), 'TOPSECRET-VALUE\n');
  assert.equal(existsSync(join(app.f.dir, 'secrets', 'wecom.md')), false);
  assert.ok(!JSON.stringify(app.f.ledger.wiki.listProposals()).includes('TOPSECRET'), '账本里没有那个文件的内容');
  // A cite, a vault id or a query cannot name a host path either: it is just outside the scope.
  assert.ok((await call(app, token, 'read_wiki', { cite: 'wiki:v/../../secrets/wecom' })).text.startsWith(notFoundInScope()));
  assert.ok((await call(app, token, 'search_wiki', { query: 'TOPSECRET', vault_id: '../secrets' })).text.startsWith(notFoundInScope()));
  assert.ok((await call(app, token, 'search_wiki', { query: 'TOPSECRET' })).text.startsWith(notFoundInScope()));
});

test("a machine elsewhere reaches the tools through its node channel, with its node token and a Wiki token both", async (t) => {
  const auth = createRunKnowledgeAuth();
  const app = await consoleApp(t, { runKnowledgeAuth: auth });
  await app.f.ledger.wiki.ensureDefaultVault();
  const { token } = issue(auth, app.f.projectId, ['read', 'write']);
  const nodeToken = 'a'.repeat(64);
  app.f.ledger.joinMachine({ id: 'n1', host: 'n1', nodeId: 'b'.repeat(32), tokenHash: createHash('sha256').update(nodeToken).digest('hex'), platform: 'linux', source: null, ephemeral: false }, USER);
  const body = { method: 'tools/list' };
  const ask = (path: string, headers: Record<string, string>) =>
    fetch(`${app.url}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });

  assert.equal((await ask('/api/node/wiki/mcp', { 'X-Tycho-Wiki-Token': token })).status, 401, '没有机器令牌');
  assert.equal((await ask('/api/node/wiki/mcp', { Authorization: `Bearer ${nodeToken}` })).status, 401, '没有 Wiki 令牌');
  assert.equal((await ask('/api/node/wiki/mcp', { Authorization: `Bearer ${token}`, 'X-Tycho-Wiki-Token': token })).status, 401, 'Wiki 令牌当不了机器令牌');
  const authorization = { Authorization: 'Bearer ' + nodeToken };
  const response = await ask('/api/node/wiki/mcp', { ...authorization, 'X-Tycho-Wiki-Token': token });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), await (await mcp(app, token, body)).json());
  assert.equal((await app.post('/api/node/knowledge/mcp', body)).status, 404);
  assert.equal((await app.post('/api/node/knowledge/mcp/stream', body)).status, 404);
  assert.equal((await ask('/api/node/wiki/mcp', { ...authorization, 'X-Tycho-Knowledge-Token': token })).status, 401);
});

test('unavailable, nothing found and a hit are three different answers', async (t) => {
  const auth = createRunKnowledgeAuth();
  const app = await consoleApp(t, { runKnowledgeAuth: auth });
  await app.f.ledger.wiki.ensureDefaultVault();
  const { token } = issue(auth, app.f.projectId, ['read', 'write']);
  // Nothing listens there: the answer says the service is unavailable, as an error, and says it is
  // not "nothing found" so a session does not fall back to its own memory files.
  const down = stdioServer(t, ['--url', 'http://127.0.0.1:9'], { TYCHO_KNOWLEDGE_TOKEN: token });
  const unavailable = await down.tool('search_wiki', { query: '差距' });
  assert.equal(unavailable.isError, true);
  assert.ok(unavailable.text.startsWith(serviceUnavailable()));
  assert.match(unavailable.text, /不要改去读本地的旧记忆文件/);
  assert.ok((await down.request('tools/list')).error!.message.startsWith(serviceUnavailable()));
  const up = stdioServer(t, ['--url', app.url], { TYCHO_KNOWLEDGE_TOKEN: token });
  const initialized = await up.request('initialize', { protocolVersion: '2025-06-18' });
  assert.equal(initialized.result.serverInfo.name, WIKI_MCP);
  // Nothing in that range: an answer, not an error.
  const empty = await up.tool('search_wiki', { query: '量子退火调度' });
  assert.deepEqual([empty.isError, empty.text.startsWith(notFoundInScope())], [false, true]);
  // A hit is a result: the title it found, no fabrication.
  await seedPage(app.f, { title: '内存限制排查', body: '# 内存限制排查\n\n先量化基线再改。' });
  const hit = JSON.parse((await up.tool('search_wiki', { query: '内存限制' })).text) as { total: number; items: { title: string }[] };
  assert.deepEqual([hit.total, hit.items.map(({ title }) => title)], [1, ['内存限制排查']]);
  // And a token the host does not know is not "nothing found" either.
  const stranger = stdioServer(t, ['--url', app.url], { TYCHO_KNOWLEDGE_TOKEN: 'f'.repeat(64) });
  assert.match((await stranger.tool('search_wiki', { query: '差距' })).text, /主机回答 401/);
});

test('a Worker round reads the whole mounted vault on demand, while its defaults stay at its own scope', async (t) => {
  const auth = createRunKnowledgeAuth();
  const app = await consoleApp(t, { runKnowledgeAuth: auth });
  const other = app.f.ledger.createProject({ name: '别的项目' }, USER);
  const vault = await app.f.ledger.wiki.ensureDefaultVault();
  const room = `projects/${other}/secret.md`;
  await seedPage(app.f, { path: room, id: `projects/${other}/secret`, title: '别人房间的秘密', body: 'WORKER_ROOM_MARKER', project_ids: [other] });
  const { token } = issue(auth, app.f.projectId, ['read']);

  // The round's default answers are the project's own scope: another project's room never appears.
  const plain = await call(app, token, 'search_wiki', { query: '别人房间的秘密' });
  assert.equal(plain.isError, false, plain.text);
  assert.equal(plain.text.includes(`projects/${other}/`), false, '默认检索不进别人的房间');
  const defaultList = await call(app, token, 'list_wiki', { vault_id: vault.id });
  assert.equal(defaultList.text.includes(`projects/${other}/`), false, '默认列表里没有别人的房间');

  // An explicit ask from the same round reaches it, with no switch to turn on.
  const listed = JSON.parse((await call(app, token, 'list_wiki', { vault_id: vault.id, path_prefix: `projects/${other}/` })).text) as
    { pages?: { path: string }[] };
  assert.deepEqual(listed.pages?.map((entry) => entry.path), [room]);
  const read = await call(app, token, 'read_wiki', { cite: `wiki:${vault.id}/projects/${other}/secret` });
  assert.equal(read.isError, false, read.text);
  assert.match(read.text, /WORKER_ROOM_MARKER/);
  for (const args of [{ query: '别人房间的秘密', include_other_rooms: true }, { query: '别人房间的秘密', path_prefix: `projects/${other}/` }]) {
    const hits = JSON.parse((await call(app, token, 'search_wiki', args)).text) as { items?: { path: string }[] };
    assert.ok(hits.items?.some((hit) => hit.path === room), JSON.stringify(hits));
  }
  // Writing that room is a different question and stays refused.
  const wrote = await call(app, token, 'write_wiki', { path: `projects/${other}/x.md`, content: '# x', rationale: '改' });
  assert.equal(wrote.isError, true, wrote.text);
});

test('a session writes, reads and finds a page through the stdio MCP, and lists its vault', async (t) => {
  const auth = createRunKnowledgeAuth();
  const app = await consoleApp(t, { runKnowledgeAuth: auth });
  const vault = await app.f.ledger.wiki.ensureDefaultVault();
  const { token } = issue(auth, app.f.projectId, ['read', 'write']);
  const session = stdioServer(t, ['--url', app.url], { TYCHO_KNOWLEDGE_TOKEN: token });
  const path = `projects/${app.f.projectId}/note.md`;
  const wrote = await session.tool('write_wiki', { path, content: '---\ntitle: 便签\n---\n\n# 便签\n\n先量化基线再改。', rationale: '记一条' });
  assert.equal(wrote.isError, false, wrote.text);
  const ack = JSON.parse(wrote.text) as { mode: string; proposal_id: string };
  assert.ok(ack.mode === 'committed' || ack.mode === 'proposed');
  if (ack.mode === 'proposed') await app.f.ledger.wiki.decideProposal(ack.proposal_id, { action: 'approve' }, USER);
  const page = await app.f.ledger.wiki.readPage(vault.id, path);
  const read = JSON.parse((await session.tool('read_wiki', { cite: wikiCitation(page.vault_id, page.page_id, page.commit_sha) })).text) as { title: string; body: string };
  assert.equal(read.title, '便签');
  assert.match(read.body, /先量化基线/);
  const found = JSON.parse((await session.tool('search_wiki', { query: '量化基线' })).text) as { total: number; items: { page_id: string }[] };
  assert.deepEqual([found.total, found.items[0]?.page_id], [1, page.page_id]);
  const listed = JSON.parse((await session.tool('list_wiki', {})).text) as { project_id: string; vaults: { id: string }[] };
  assert.equal(listed.project_id, app.f.projectId);
  assert.ok(listed.vaults.some((each) => each.id === vault.id));
});

test('the stdio server exports nullable enums in both dialects and retains scalar nullable in Gemini', async (t) => {
  const properties = {
    a: { type: 'string', nullable: true, description: 'd' },
    b: { type: 'string', nullable: true, enum: ['guide'] },
  };
  const server = createServer((request, response) => {
    if (request.url === '/api/wiki/mcp') {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ tools: [{ name: 'stub', description: 'd', inputSchema: { type: 'object', properties, required: [], additionalProperties: false } }] }));
      return;
    }
    response.writeHead(404);
    response.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const { port } = server.address() as { port: number };
  const url = `http://127.0.0.1:${port}`;
  const hasNullableKey = (node: unknown): boolean => {
    if (!node || typeof node !== 'object') return false;
    if (Array.isArray(node)) return node.some(hasNullableKey);
    if ('nullable' in node) return true;
    return Object.values(node).some(hasNullableKey);
  };
  const listedTools = async (dialect: string) => {
    const session = stdioServer(t, ['--url', url], { TYCHO_KNOWLEDGE_TOKEN: 'e'.repeat(64), TYCHO_MCP_SCHEMA_DIALECT: dialect });
    const { result } = await session.request('tools/list');
    return result.tools as Array<{ inputSchema: Record<string, any> }>;
  };

  const standard = await listedTools('');
  assert.equal(hasNullableKey(standard), false, '标准 MCP 方言不得出现 nullable');
  assert.deepEqual(standard[0]!.inputSchema.properties.a, { anyOf: [{ type: 'string' }, { type: 'null' }], description: 'd' });
  const openApi = await listedTools('openapi');
  assert.equal(hasNullableKey(openApi), true, 'OpenAPI 方言保留 nullable');
  assert.deepEqual(openApi[0]!.inputSchema.properties.a, { type: 'string', nullable: true, description: 'd' });
  const nullableEnum = { anyOf: [{ type: 'string', enum: ['guide'] }, { type: 'null' }] };
  assert.deepEqual(standard[0]!.inputSchema.properties.b, nullableEnum);
  assert.deepEqual(openApi[0]!.inputSchema.properties.b, nullableEnum);
});
