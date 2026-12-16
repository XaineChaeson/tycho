// Guards per-session and per-Run skill grants, complete cards, byte parity and revocation.
import './guard.ts';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, mkdirSync, writeFileSync, linkSync, unlinkSync, symlinkSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { NODE_LEAD_TOOLS_PREFIX } from '../shared/node-protocol.ts';
import { leadSkillCatalog } from '../service/lead-skills.ts';
import { createLeadTurnAuth } from '../service/lead-turn-auth.ts';
import { createSessionHost, type RemoteLeadTurnRunner } from '../service/session-host.ts';
import { routerKnowledgeReaders, routerKnowledgeMaterial, routerMaterial, routerRecoveryScope } from '../service/router-material.ts';
import { createNodes } from '../service/nodes.ts';
import { asSkillsReport } from '../service/node-skills-report.ts';
import { identityOf, writeToken } from '../node/client-identity.ts';
import { runWatch } from '../node/watch.ts';
import { boxOf, readNotStarted } from '../node/runbox.ts';
import { prepareKnowledgeMcpInjection, verifySkillReader } from '../node/worker-knowledge.ts';
import { checkNativeSkills, syncNodeSkills } from '../node/skill-sync.ts';
import { buildMachineSkillsManifest, decodeTarGz, packAuthorizedSkillBundle } from '../service/skill-bundles.ts';
import { createRunKnowledgeAuth } from '../service/run-knowledge-auth.ts';
import { workerSkillStartIssue } from '../service/worker-skills.ts';
import { workerMaterial } from '../service/worker-material.ts';
import { consoleApp, TOOL_TOKEN } from './console-helpers.ts';
import { setup as hostFixture, options as hostOptions } from './session-host-fixture.ts';
import { fixture, holdMachine, runId, DONE, NODES_TUNED, ROUTER_TUNED, testMachine, USER, writeSkill } from './helpers.ts';

test('Host and node routers, three machine leads, a Host lead and Workers share one authorized skill version', async t => {
  const f = fixture(t);
  const { ledger, projectId } = f;
  const auth = createLeadTurnAuth();
  const runKnowledgeAuth = createRunKnowledgeAuth();
  let admission: ReturnType<import('../service/session-host.ts').SessionHost['admitTool']> = { refused: '未启动' };
  const { url, tools } = await consoleApp(t, { f, leadTurnAuth: auth, runKnowledgeAuth,
    session: { admitTool: () => admission } });
  const machineId = 'h1', machineUid = ledger.getMachine(machineId)!.uid;
  const remote = { machineId, machineUid };
  const skillsDir = ledger.skillsDirPath()!;
  const binding = { enabled: true, loading: 'on_demand', machine_ids: [machineId], project_ids: [projectId] };
  const slugs = ['alpha', 'beta'];
  const worker = new Map<string, string>();
  for (const slug of slugs) {
    const dir = join(skillsDir, slug);
    mkdirSync(join(dir, 'references'), { recursive: true });
    const links = [];
    for (let n = 1; n <= 4; n++) {
      const path = 'references/card-' + n + '.md';
      links.push('[卡' + n + '](' + path + ')');
      writeFileSync(join(dir, path), slug + ' 卡 ' + n + '\n');
    }
    writeFileSync(join(dir, 'SKILL.md'), ['---', 'name: 同名手册', 'description: 使用 ' + slug, '---', slug + ' 正文', ...links, ''].join('\n'));
    // Only the global phase can supply a native Worker package. Never project project-bound files.
    ledger.putSkillBinding(slug, { ...binding, project_ids: null }, USER);
    const bundle = packAuthorizedSkillBundle({ skillsDir, slug, machineId, registry: ledger.skillRegistry() })!;
    for (const { path, data } of decodeTarGz(bundle.tarGz)) {
      worker.set(slug + '/' + path, data.toString());
      t.diagnostic(JSON.stringify({ slug, path, bundle: bundle.digest, sha256: createHash('sha256').update(data).digest('hex') }));
    }
  }
  const input = { machineId, skillsDir, registry: ledger.skillRegistry() };
  const nativeDir = join(f.dir, 'worker-entry');
  const mirrorDir = join(f.dir, 'worker-mirror');
  const sync = () => syncNodeSkills({
    mirrorDir, linkDirs: [nativeDir], manifest: buildMachineSkillsManifest(input),
    fetchBundle: async slug => packAuthorizedSkillBundle({ ...input, slug })!.tarGz,
  });
  assert.deepEqual((await sync()).synced, slugs);
  // A real child reads only the isolated node's native entries, without a vendor CLI.
  const bytes = execFileSync(process.execPath, ['-e',
    "const fs = require('node:fs'); console.log(JSON.stringify(process.argv.slice(1).map(p => fs.readFileSync(p, 'utf8'))))",
    ...worker.keys()], { cwd: nativeDir, encoding: 'utf8' });
  assert.deepEqual(JSON.parse(bytes), [...worker.values()]);
  const native = await workerMaterial(ledger, { projectId, machineId, executor: 'claude', projectName: '试跑',
    pathPrefixes: [], verifiedDelivery: true, managed: false, skipWiki: true }, { briefBytes: 24000, snapshotBytes: 100000, entryBytes: 4096 },
    () => ({ digest: buildMachineSkillsManifest(input).digest, synced: slugs, native: { claude: { linked: slugs, local: [] } } }));
  assert.equal(native.skills.sections, '');
  assert.deepEqual(native.skills.files, []);
  t.diagnostic(JSON.stringify({ native: native.skills, nativeBytes: [...worker.values()].reduce((n, s) => n + Buffer.byteLength(s), 0) }));
  t.diagnostic(JSON.stringify({ originals: Object.fromEntries(worker) }));
  for (const slug of slugs) {
    ledger.putSkillBinding(slug, binding, USER);
    assert.equal(packAuthorizedSkillBundle({ ...input, registry: ledger.skillRegistry(), slug }), null);
  }
  input.registry = ledger.skillRegistry();
  assert.deepEqual((await sync()).synced, []);
  assert.equal(worker.size, 10);
  const leads = ['甲', '乙', '丙'].map(name => ledger.createLead(projectId, {
    name, charter: '核对手册', placement_mode: 'machine', placement_machines: [machineId], local_access: 'readonly',
  }, USER));
  let seq = 0;
  function start(leadId: string | null) {
    const turnId = 'check-' + ++seq;
    const msg = ledger.receiveMessage({ channel: 'console', externalId: turnId, actor: 'console', text: '核对', projectId, leadId });
    const scope = { projectId, leadId, remote };
    const knowledge = routerKnowledgeMaterial(ledger, projectId, { leadSkills: leadSkillCatalog(ledger, scope) });
    const mountedTools = tools.list(scope);
    const ctx = ledger.openContext({ segmentId: ledger.ensureSegment(projectId, leadId).id, projectId, leadId,
      marker: turnId, hostMachineUid: machineUid, launch: { placement_mode: 'machine', machine_id: machineId, local_access: ledger.agentPlacement(projectId, leadId).local_access },
      knowledge: knowledge.resident });
    const token = auth.issue({ ...remote, projectId, leadId, messageId: msg.id, messageIds: [msg.id], turnId, contextId: ctx.id, mountedTools });
    const child = spawn(process.execPath, ['service/tools-proxy.ts'], { env: {
      TYCHO_TOOLS_URL: url, TYCHO_TOOLS_TOKEN: token,
      TYCHO_TOOLS_LIST_PATH: NODE_LEAD_TOOLS_PREFIX + '/list', TYCHO_TOOLS_CALL_PATH: NODE_LEAD_TOOLS_PREFIX + '/call',
    } });
    t.after(() => { child.stdin.end(); });
    const replies = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    async function rpc(method: string, params = {}) {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++seq, method, params }) + '\n');
      const line = await replies.next();
      assert.ok(!line.done);
      return JSON.parse(line.value).result;
    }
    const call = (args: object) => rpc('tools/call', { name: 'read_skill', arguments: args });
    const key = (slug: string) => {
      const line = knowledge.catalog.split('\n').find(row => row.includes('host:' + slug));
      const version = line?.match(/[0-9a-f]{64}/)?.[0];
      assert.ok(version);
      return { skill_id: 'host:' + slug, version };
    };
    return { rpc, call, key, ctx, scope, catalog: knowledge.catalog.slice(knowledge.catalog.indexOf('[tycho 技能]')) };
  }
  const sessions = leads.map(lead => start(lead.id));
  const limits = { briefBytes: 24000, snapshotBytes: 100000, entryBytes: 4096 };
  const fit = async (executor: string | null) => (await workerMaterial(ledger, {
    projectId, machineId, executor, projectName: '试跑', pathPrefixes: [], verifiedDelivery: true, managed: false,
  }, limits, () => null)).skills;
  const snapshot = await fit(null);
  const live = await fit('claude');
  const hostLead = ledger.createLead(projectId, { name: '本地', charter: '核对手册' }, USER);
  assert.equal(leadSkillCatalog(ledger, { projectId }).text, '');
  f.force("INSERT OR REPLACE INTO setting (id, created_at, key, value_json) VALUES ('host-binding','now','host_machine_uid',?)", JSON.stringify(machineUid));
  const host = leadSkillCatalog(ledger, { projectId });
  t.diagnostic(JSON.stringify({ host: host.text, node: sessions[0]!.catalog, worker: live.sections, fallbackFiles: snapshot.files.map(f => f.path) }));
  assert.match(host.text, /host:alpha/);
  const bytesOf = (s: string) => Buffer.byteLength(s);
  const size = (files: typeof live.files) => files.reduce((n, file) => n + bytesOf(file.text), 0);
  assert.equal(snapshot.files.length, worker.size);
  const constrained = await workerMaterial(ledger, { projectId, machineId, executor: 'claude', projectName: '试跑',
    pathPrefixes: [], verifiedDelivery: true, managed: false, skipWiki: true }, { ...limits, briefBytes: 180, snapshotBytes: 230 }, () => null);
  assert.ok(!constrained.skills.reader);
  assert.ok(bytesOf(constrained.skills.sections) <= 180);
  assert.deepEqual(constrained.skills.files, snapshot.files.filter(f => f.path.startsWith('skills/alpha/')));
  assert.equal(size(constrained.skills.files), 230);
  t.diagnostic(JSON.stringify({ snapshotIndex: bytesOf(snapshot.sections), liveMetadata: bytesOf(JSON.stringify(live)),
    fallbackMetadata: bytesOf(JSON.stringify(snapshot)), files: snapshot.files.map(file => [file.path, bytesOf(file.text)]) }));
  const external = await workerMaterial(ledger, { projectId, machineId, executor: 'claude', projectName: '试跑',
    pathPrefixes: [], verifiedDelivery: true, managed: false, external: true, skipWiki: true }, limits, () => null);
  assert.equal(external.skills.sections, '');
  assert.deepEqual(external.skills.files, []);
  for (const [key, text] of worker) assert.equal(snapshot.files.find(file => file.path === 'skills/' + key)?.text, text);
  assert.deepEqual(live.files, []);
  assert.doesNotMatch(live.sections, /alpha 正文|卡 1/);
  const { run } = f.runningRun();
  f.setRunSnapshot(run.id, { ...JSON.parse(run.snapshot_json), machine_uid: machineUid, round_skills: live });
  const token = runKnowledgeAuth.issue({ runId: run.id, projectId, taskId: run.task_id, executor: 'claude' });
  const post = async (path: string, bearer: string, body: object) => {
    const res = await fetch(url + path, { method: 'POST', headers: { Authorization: 'Bearer ' + bearer,
      'Content-Type': 'application/json', ...(path.startsWith('/api/node/') ? { 'X-Tycho-Wiki-Token': token } : {}) }, body: JSON.stringify(body) });
    assert.equal(res.status, 200);
    return res.json() as Promise<{ content: { text: string }[]; isError?: boolean; tools: { name: string }[] }>;
  };
  const workerCall = (args: object) => post('/api/wiki/mcp', token, { method: 'tools/call', name: 'read_skill', arguments: args });
  const listed = await post('/api/wiki/mcp', token, { method: 'tools/list' });
  assert.equal(listed.tools.filter(tool => tool.name === 'read_skill').length, 1);
  async function compare(label: string, catalog: string, call: typeof workerCall) {
    let raw = 0, payload = 0;
    for (const slug of slugs) {
      const key = sessions[0]!.key(slug);
      assert.equal(catalog.split(key.version).length, 2);
      for (const [path, text] of worker) {
        if (!path.startsWith(slug + '/')) continue;
        const reference = path.slice(slug.length + 1);
        const reply = await call(reference === 'SKILL.md' ? key : { ...key, reference });
        assert.ok(!reply.isError, JSON.stringify(reply));
        const result = reply.content[0]!.text;
        assert.equal(JSON.parse(result).text, text);
        raw += bytesOf(text);
        payload += bytesOf(result);
      }
    }
    t.diagnostic(JSON.stringify({ label, catalog: bytesOf(catalog), raw, payload, frozen: size(live.files), fallback: size(snapshot.files) }));
  }
  await compare('Worker Host', live.sections, workerCall);
  const nodeToken = 'c'.repeat(64);
  f.force("UPDATE machine SET token_hash=? WHERE id='h1'", createHash('sha256').update(nodeToken).digest('hex'));
  const workerNodeCall = (args: object) => post('/api/node/wiki/mcp', nodeToken, { method: 'tools/call', name: 'read_skill', arguments: args });
  await compare('Worker node', live.sections, workerNodeCall);
  const otherToken = 'd'.repeat(64);
  ledger.joinMachine({ id: 'n1', host: 'n1', nodeId: 'e'.repeat(32), tokenHash: createHash('sha256').update(otherToken).digest('hex'), platform: 'linux', source: null, ephemeral: false }, USER);
  assert.equal((await post('/api/node/wiki/mcp', otherToken, { method: 'tools/call', name: 'read_skill',
    arguments: sessions[0]!.key('alpha') })).isError, true);
  assert.equal((await workerCall({ ...sessions[0]!.key('alpha'), path: 'SKILL.md' })).isError, true);
  for (const leadId of [null, hostLead.id]) {
    const scope = { projectId, leadId };
    const knowledge = leadSkillCatalog(ledger, scope);
    const marker = 'local-' + ++seq;
    const msg = ledger.receiveMessage({ channel: 'console', externalId: marker, actor: 'console', text: '核对', projectId, leadId });
    const ctx = ledger.openContext({ segmentId: ledger.ensureSegment(projectId, leadId).id, projectId, leadId,
      marker, launch: { local_access: ledger.agentPlacement(projectId, leadId).local_access }, knowledge: knowledge.citations });
    admission = { ...scope, messageId: msg.id, messageIds: [msg.id], contextId: ctx.id, mountedTools: tools.list(scope),
      origin: 'owner', redact: text => text, recheck: () => undefined, done() {} };
    const call = (args: object) => post('/tools/call', TOOL_TOKEN, { name: 'read_skill', arguments: args });
    await compare('Host ' + (leadId ?? 'root'), knowledge.text, call);
    ledger.closeContext(ctx.id, '结束');
    assert.equal((await call(sessions[0]!.key('alpha'))).isError, true);
  }
  ledger.setProjectPlacement(projectId, { placement_mode: 'machine', placement_machines: [machineUid], local_access: 'controller' }, USER);
  sessions.push(start(null));
  assert.equal(JSON.parse(sessions.at(-1)!.ctx.launch_json!).local_access, 'controller');
  for (const s of sessions) await compare('node ' + (s.scope.leadId ?? 'root'), s.catalog, s.call);
  for (const s of sessions) {
    const list = await s.rpc('tools/list');
    const schema = list.tools.find((row: { name: string }) => row.name === 'read_skill');
    const probe = await s.call({});
    t.diagnostic(JSON.stringify({ lead: s.scope.leadId, machineId, catalog: s.catalog, schema: schema ?? null, probe }));
    assert.match(s.catalog, /使用 alpha/);
    assert.match(s.catalog, /使用 beta/);
    assert.doesNotMatch(s.catalog, /正文|卡 1/);
    assert.equal(probe.isError, true);
    assert.deepEqual(schema.inputSchema.required, ['skill_id', 'version']);
    assert.equal(schema.inputSchema.additionalProperties, false);
  }
  for (const s of sessions) {
    for (const slug of slugs) {
      const args = s.key(slug);
      const body = JSON.parse((await s.call(args)).content[0].text);
      assert.equal(body.text, worker.get(slug + '/SKILL.md'));
      assert.deepEqual(body.references, [1, 2, 3, 4].map(n => 'references/card-' + n + '.md'));
      t.diagnostic(JSON.stringify({ lead: s.scope.leadId, ...args, path: 'SKILL.md', sha256: body.sha256 }));
      for (const reference of body.references) {
        const card = JSON.parse((await s.call({ ...args, reference })).content[0].text);
        assert.equal(card.text, worker.get(slug + '/' + reference));
        assert.equal(card.references, undefined);
        assert.equal(card.version, args.version);
        t.diagnostic(JSON.stringify({ lead: s.scope.leadId, ...args, path: reference, sha256: card.sha256 }));
      }
    }
  }
  const first = sessions[0]!, args = first.key('alpha');
  const deny = async (extra: object = {}) => {
    const result = await first.call({ ...args, ...extra });
    assert.equal(result.isError, true);
    t.diagnostic(JSON.stringify({ refused: extra, reason: result.content[0].text }));
  };
  for (const skill_id of ['alpha', 'host:Alpha', 'machine:h1:alpha', '同名手册', 'host:../alpha', 'host:beta']) await deny({ skill_id });
  for (const reference of ['references', 'references/../SKILL.md', '/file', 'references/other.md', 'references/Card-1.md',
    'references/card-1.md:stream', 'references\\card-1.md', 'SKILL.md', '', 'references/%2e%2e/x.md']) await deny({ reference });
  for (const key of ['path', 'command', 'project_id', 'machine_id', 'lead_id', 'write']) await deny({ [key]: 'x' });
  assert.deepEqual(sessions[1]!.key('alpha'), args);
  assert.equal((await workerCall({ ...args, reference: 'references/../SKILL.md' })).isError, true);
  assert.equal((await workerCall({ ...args, reference: 'references/other.md' })).isError, true);
  assert.equal(leadSkillCatalog(ledger, { ...first.scope, origin: 'external' }).text, '');
  const replaced = { ...first.scope, remote: { machineId, machineUid: 'other' } };
  assert.equal(leadSkillCatalog(ledger, replaced).text, '');
  assert.equal(tools.namesFor(replaced).includes('read_skill'), false);
  assert.equal(leadSkillCatalog(ledger, { ...first.scope, crossProject: { origin: 'owner' } }).text, '');
  holdMachine(ledger, testMachine('h2'));
  ledger.putSkillBinding('alpha', { ...binding, machine_ids: ['h2'] }, USER);
  await deny();
  assert.equal((await workerCall(args)).isError, true);
  assert.equal((await workerNodeCall(args)).isError, true);
  assert.doesNotMatch((await fit('claude')).sections, /host:alpha/);
  assert.equal(JSON.parse(f.run(run.id).snapshot_json).round_skills.sections, live.sections);
  assert.doesNotMatch(leadSkillCatalog(ledger, first.scope).text, /host:alpha/);
  const other = ledger.createProject({ name: '隔离项目', loginMode: 'all' }, USER);
  ledger.putSkillBinding('alpha', { ...binding, project_ids: [other] }, USER);
  await deny();
  ledger.putSkillBinding('alpha', { ...binding, enabled: false }, USER);
  await deny();
  ledger.putSkillBinding('alpha', binding, USER);
  await deny();
  const dir = join(skillsDir, 'alpha'), card = join(dir, 'references/card-1.md');
  const previous = sessions[1]!;
  const beforeChange = leadSkillCatalog(ledger, previous.scope).text;
  const otherVersion = previous.key('beta');
  writeFileSync(join(skillsDir, 'beta/SKILL.md'), '新版手册');
  assert.equal((await previous.call(otherVersion)).isError, true);
  writeFileSync(join(skillsDir, 'beta/SKILL.md'), worker.get('beta/SKILL.md')!);
  writeFileSync(card, '新版');
  assert.notEqual(leadSkillCatalog(ledger, previous.scope).text, beforeChange);
  ledger.closeContext(first.ctx.id, '换版');
  assert.equal((await workerCall(sessions[0]!.key('beta'))).isError, undefined);
  runKnowledgeAuth.revoke(run.id);
  const revoked = await fetch(url + '/api/wiki/mcp', { method: 'POST',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: JSON.stringify({ method: 'tools/list' }) });
  assert.equal(revoked.status, 401);
  const renewed = start(first.scope.leadId);
  assert.equal((await first.call(args)).isError, true);
  assert.equal((await renewed.call(args)).isError, true);
  const next = renewed.key('alpha');
  assert.notEqual(args.version, next.version);
  const readNew = () => renewed.call({ ...next, reference: 'references/card-1.md' });
  assert.equal(JSON.parse((await readNew()).content[0].text).text, '新版');
  const freshCatalog = () => leadSkillCatalog(ledger, renewed.scope).text;
  const validCatalog = freshCatalog();
  for (const invalid of [Buffer.from([255]), Buffer.from([0]), Buffer.alloc(262145, 65)]) {
    writeFileSync(card, invalid);
    assert.notEqual(freshCatalog(), validCatalog);
    assert.equal((await readNew()).isError, true);
  }
  unlinkSync(card);
  linkSync(join(dir, 'SKILL.md'), card);
  assert.doesNotMatch(freshCatalog(), /host:alpha/);
  assert.equal((await readNew()).isError, true);
  unlinkSync(card);
  renameSync(join(dir, 'references'), join(dir, 'old'));
  symlinkSync(join(skillsDir, 'beta/references'), join(dir, 'references'), 'junction');
  assert.equal((await readNew()).isError, true);
  renameSync(dir, join(skillsDir, 'parked'));
  symlinkSync(join(skillsDir, 'beta'), dir, 'junction');
  assert.doesNotMatch(freshCatalog(), /host:alpha|host:parked/);
  assert.equal(tools.namesFor({ projectId }).includes('read_skill'), false);
  assert.equal(tools.namesFor({ projectId, leadId: first.scope.leadId }).includes('read_skill'), false);
  assert.equal(tools.namesFor({ ...first.scope, origin: 'external' }).includes('read_skill'), false);
  ledger.putSkillBinding('beta', { ...binding, loading: 'resident' }, USER);
  const resident = await fit('claude'), frozen = await fit(null);
  for (const skill of [resident, frozen]) {
    assert.equal(skill.sections.split('beta 正文').length, 2);
    assert.doesNotMatch(skill.sections, /beta 卡 1/);
    assert.doesNotMatch(skill.sections, /host:parked|host:alpha/);
    assert.ok(!skill.files.some(file => file.path.endsWith('/SKILL.md')));
  }
  assert.deepEqual(resident.files, []);
  assert.equal(frozen.files.length, 4);
  t.diagnostic(JSON.stringify({ residentIndexAndBody: bytesOf(resident.sections), residentFiles: size(resident.files),
    residentFallback: bytesOf(frozen.sections), residentFallbackFiles: size(frozen.files) }));
});

test('Host sends one skill catalog, rotates on card edits and drops revoked versions', hostOptions, async t => {
  let readers: ReturnType<typeof routerKnowledgeReaders>;
  const { f, host, send, settled, users, starts } = hostFixture(t, {}, {
    knowledge: (...args) => readers.knowledge(...args),
    residentCitations: (...args) => readers.residentCitations(...args),
    material: (id, leadId, _turn, hide, knowledge) => routerMaterial(f.ledger, id, 65536, { leadId, knowledge, hide }),
  });
  readers = routerKnowledgeReaders(f.ledger, () => 120);
  writeSkill(f, 'alpha', { body: '见 [卡](references/check.md)' });
  const dir = join(f.dir, 'skills/alpha/references');
  mkdirSync(dir);
  writeFileSync(join(dir, 'check.md'), '卡片一');
  const binding = { enabled: true, loading: 'on_demand', machine_ids: null, project_ids: [f.projectId] };
  f.ledger.putSkillBinding('alpha', binding, USER);
  await host.start(1);
  for (const text of ['开始', '继续']) assert.equal(await settled(send(text)), 'processed');
  assert.equal(starts().length, 1);
  assert.equal(users().join('').split('host:alpha').length, 2);
  assert.doesNotMatch(users().join(''), /卡片一|check\.md/);
  writeFileSync(join(dir, 'check.md'), '卡片二');
  assert.equal(await settled(send('再查')), 'processed');
  assert.equal(starts().length, 2);
  assert.equal(users().join('').split('host:alpha').length, 3);
  f.ledger.putSkillBinding('alpha', { ...binding, enabled: false }, USER);
  const before = users().length;
  assert.equal(await settled(send('结束')), 'processed');
  assert.equal(starts().length, 3);
  assert.doesNotMatch(users().slice(before).join(''), /host:alpha/);
});

test('SessionHost rotates a resumed machine context on card edits and revocation, including managed projections', async t => {
  const f = fixture(t);
  const { projectId, ledger } = f;
  const { tools, port } = await consoleApp(t, { f });
  const remote = { machineId: 'h1', machineUid: ledger.getMachine('h1')!.uid };
  const { id: leadId } = ledger.createLead(projectId, { name: '甲', charter: '核对手册',
    placement_mode: 'machine', placement_machines: [remote.machineUid] }, USER);
  writeSkill(f, 'alpha', { body: '见 [卡](references/card-1.md)' });
  const dir = join(f.dir, 'skills/alpha');
  mkdirSync(join(dir, 'references'));
  const card = join(dir, 'references/card-1.md');
  writeFileSync(card, '一');
  const scope = { projectId, leadId, remote };
  assert.equal(leadSkillCatalog(ledger, scope).text, '');
  const binding = { enabled: true, loading: 'on_demand', project_ids: [projectId], machine_ids: ['h1'] };
  ledger.putSkillBinding('alpha', binding, USER);
  f.force("UPDATE setting SET value_json = ? WHERE key = 'skill_registry'", JSON.stringify({ alpha: {} }));
  assert.equal(leadSkillCatalog(ledger, scope).text, '');
  ledger.putSkillBinding('alpha', binding, USER);
  const { source } = await ledger.skillSources.createSource({
    name: '夹具', remote_url: 'https://example.invalid/synthetic.git', subpath: 'skills', auto_sync: false,
  }, USER);
  const projected = join(source.repo_path, 'skills/alpha');
  mkdirSync(join(source.repo_path, 'skills'), { recursive: true });
  renameSync(dir, projected);
  symlinkSync(projected, dir, 'junction');
  assert.equal(leadSkillCatalog(ledger, scope).text, '');
  f.force("UPDATE skill_source SET synced_slugs_json = ?, published_commit = ? WHERE id = ?", '["alpha"]', 'a'.repeat(40), source.id);
  assert.match(leadSkillCatalog(ledger, scope).text, /host:alpha/);
  const turns: Parameters<RemoteLeadTurnRunner['runTurn']>[0][] = [];
  let finish: (state: string) => void;
  const session = createSessionHost({
    ...ROUTER_TUNED, ledger, dataDir: f.dir, toolNames: tools.names,
    toolDefinitions: (projectId, leadId, extra) => tools.list({ projectId, leadId, ...extra }),
    knowledge: (projectId, _, current) => routerKnowledgeMaterial(ledger, projectId, {
      leadSkills: current && leadSkillCatalog(ledger, current),
    }),
    material: (projectId, leadId, turn, hide, knowledge) => routerMaterial(ledger, projectId, 65536, {
      leadId, knowledge, ...routerRecoveryScope(ledger, turn, hide),
    }),
    launchWith: async () => ({ claude: ['claude'], executor: 'claude' }),
    remoteLeadTurn: {
      shouldHandle: () => ({ mode: 'machine', ...remote, localAccess: 'readonly' }),
      async runTurn(turn) {
        turns.push(turn);
        return { ok: true, replied: true, finalText: '已核对', sessionRef: turn.context.marker };
      },
    },
    observer: { onQueued() {}, onTurnStart() {}, onDraft() {}, onTool() {}, onTurnEnd(_, state) { finish(state); } },
    pollMs: 20, turnTimeoutMs: () => 15000, log: line => t.diagnostic(line),
  });
  await session.start(port);
  async function send() {
    const done = new Promise<string>(resolve => { finish = resolve; });
    ledger.receiveMessage({ projectId, leadId, channel: 'console', actor: 'console', externalId: 'check-' + turns.length, text: '核对' });
    session.kick();
    assert.equal(await done, 'processed');
    const turn = turns.at(-1)!;
    assert.equal(turn.localAccess, 'readonly');
    assert.ok(turn.mountedTools?.some(tool => tool.name === 'read_skill'));
    t.diagnostic(JSON.stringify({ context: turn.context.id, resumed: !turn.material, knowledge: turn.context.knowledge_json }));
    return turn;
  }
  try {
    const first = await send();
    assert.equal((first.material!.text + first.inputText).split('host:alpha').length, 2);
    const resumed = await send();
    assert.equal(resumed.context.id, first.context.id);
    assert.doesNotMatch(resumed.inputText, /host:alpha/);
    writeFileSync(card, '二');
    const edited = await send();
    assert.notEqual(edited.context.id, first.context.id);
    assert.notEqual(edited.context.knowledge_json, first.context.knowledge_json);
    ledger.putSkillBinding('alpha', { ...binding, enabled: false }, USER);
    const revoked = await send();
    assert.notEqual(revoked.context.id, edited.context.id);
    assert.doesNotMatch(revoked.material!.text + revoked.inputText, /host:alpha/);
  } finally {
    await session.stop();
  }
});

test('only a linked current global bundle can replace team material, regardless of unchanged summaries', async t => {
  const f = fixture(t);
  const { ledger, projectId } = f;
  const machineId = 'h1', skillsDir = ledger.skillsDirPath()!;
  const dir = join(skillsDir, 'alpha');
  mkdirSync(join(dir, 'references'), { recursive: true });
  const book = '---\nname: 同名手册\ndescription: 使用 alpha\n---\n正文 [卡](references/check.md)\n';
  const card = 'references/check.md';
  writeFileSync(join(dir, 'SKILL.md'), book);
  writeFileSync(join(dir, card), '甲');
  ledger.putSkillBinding('alpha', { enabled: true, loading: 'on_demand', project_ids: null, machine_ids: null }, USER);
  const input = { machineId, skillsDir, registry: ledger.skillRegistry() };
  const nativeDir = join(f.dir, 'native');
  const mirrorDir = join(f.dir, 'mirror');
  const sync = () => syncNodeSkills({ mirrorDir, linkDirs: [nativeDir], nativeDirs: { claude: nativeDir },
    manifest: buildMachineSkillsManifest(input), fetchBundle: async slug => packAuthorizedSkillBundle({ ...input, slug })!.tarGz });
  const current = await sync();
  const auth = createRunKnowledgeAuth();
  const hub = createNodes({ ...NODES_TUNED, ledger, log: () => {} });
  let receipt: typeof current | null = current;
  let capable = true;
  const app = await consoleApp(t, { f, runKnowledgeAuth: auth, nodes: {
    ...hub, reportedSkills: () => receipt,
    reportedCapabilities: id => ({ ...hub.reportedCapabilities(id), ...(capable && { worker_skill_delivery: 1 as const }) }),
  } });
  const nodeToken = 'c'.repeat(64);
  f.force("UPDATE machine SET token_hash=? WHERE id='h1'", createHash('sha256').update(nodeToken).digest('hex'));
  const dataDir = join(f.dir, 'test-node');
  writeToken(identityOf(dataDir), nodeToken);
  const inspect = async (label: string, exposure: string) => {
    const response = await app.get('/api/projects/' + projectId + '/context-preview?role=worker&executor=claude&machine_id=h1');
    assert.equal(response.status, 200);
    const view = await response.json() as Awaited<ReturnType<typeof import('../service/context-preview.ts').contextPreview>>;
    const items = view.layers.find(layer => layer.kind === 'skills')!.items;
    t.diagnostic(JSON.stringify({ label, items, sync: view.native_sync }));
    assert.equal(items.filter(item => item.source !== 'machine_local').length, 1);
    assert.equal(items.find(item => item.source !== 'machine_local')?.exposure, exposure);
    assert.equal(items.some(item => item.source === 'machine_local'), !!receipt?.native?.claude?.local.includes('alpha'));
    assert.equal(view.native_sync[0]?.state === 'synced', exposure === 'native_discovery');
  };
  const fit = async (label: string, report: typeof current | null, reader = false) => {
    const { skills } = await workerMaterial(ledger, { projectId, machineId, executor: 'claude', projectName: '试跑',
      pathPrefixes: [], managed: true, skipWiki: true, preview: true, verifiedDelivery: reader },
      { briefBytes: 24000, snapshotBytes: 100000, entryBytes: 4096 }, () => report);
    t.diagnostic(JSON.stringify({ label, manifest: buildMachineSkillsManifest(input).digest, report, skills }));
    return skills;
  };
  const original = await fit('current', current, true);
  assert.equal(original.sections, '');
  assert.deepEqual(original.files, []);
  assert.equal(original.diagnostics!.entries[0]!.effective_mode, 'native_synced');
  assert.ok(checkNativeSkills(mirrorDir, nativeDir, original.native!));
  await inspect('current-preview', 'native_discovery');
  const cases: [string, typeof current | null, string, string][] = [
    ['same-name', { ...current, native: { claude: { linked: [], local: ['alpha'] } } }, book, '甲'],
    ['body-only', current, book.replace('正文', '新版正文'), '甲'],
    ['card-only', current, book, '乙'],
    ['synced-only', { digest: current.digest, synced: current.synced }, book, '甲'],
    ['unknown', null, book, '甲'],
    ['error', { ...current, error: '更新失败' }, book, '甲'],
    ['unconfirmed', { ...current, synced: [] }, book, '甲'],
    ['ambiguous', { ...current, native: { claude: { linked: ['alpha'], local: ['alpha'] } } }, book, '甲'],
  ];
  for (const [label, report, text, ref] of cases) await t.test(label, async () => {
    writeFileSync(join(dir, 'SKILL.md'), text);
    writeFileSync(join(dir, card), ref);
    const live = await fit(label + '-reader', report, true);
    const frozen = await fit(label + '-snapshot', report);
    assert.match(live.sections, /host:alpha/);
    assert.equal(live.reader, true);
    assert.deepEqual(live.files, []);
    assert.deepEqual(live.citations, frozen.citations);
    assert.equal(frozen.diagnostics!.entries[0]!.effective_mode, 'snapshot_file');
    assert.deepEqual(frozen.files.map(file => file.text), [text, ref]);
    assert.match(frozen.sections, /skills\/alpha\/SKILL.md/);
    receipt = report && asSkillsReport(report, assert.fail)!;
    capable = true;
    await inspect(label + '-preview', 'catalog_index');
    capable = false;
    await inspect(label + '-legacy', 'round_snapshot');
    const { run } = f.runningRun();
    const { diagnostics: _diagnostics, ...actual } = live;
    f.setRunSnapshot(run.id, { ...JSON.parse(run.snapshot_json), machine_uid: ledger.getMachine(machineId)!.uid, round_skills: actual });
    assert.equal(workerSkillStartIssue(ledger, f.run(run.id), machineId, true), null);
    assert.ok(workerSkillStartIssue(ledger, f.run(run.id), machineId, false));
    assert.ok(workerSkillStartIssue(ledger, f.run(run.id), 'elsewhere', true));
    const cred = await fetch(app.url + '/api/node/runs/' + run.id + '/credential', {
      method: 'POST', headers: { Authorization: 'Bearer ' + nodeToken, 'Content-Type': 'application/json' }, body: '{}',
    });
    assert.equal(cred.status, 200);
    assert.equal(await verifySkillReader(dataDir, app.url, undefined), false);
    const { knowledge_token: token } = await cred.json() as { knowledge_token: string };
    assert.equal(await verifySkillReader(dataDir, app.url, token), true);
    const argv = ['claude'];
    const mcp = prepareKnowledgeMcpInjection({ executor: 'claude', argv, dataDir, knowledgeToken: token,
      scratchDir: join(f.dir, 'scratch', run.id), hostOrigin: app.url });
    assert.ok(mcp.injected);
    const config = JSON.parse(readFileSync(argv[argv.indexOf('--mcp-config') + 1]!, 'utf8')).mcpServers['tycho-wiki'];
    const child = spawn(config.command, config.args, { env: config.env });
    const replies = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    const read = async (reference?: string) => {
      const version = live.citations![0]!.slice('skill:'.length);
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: reference ? 2 : 1, method: 'tools/call',
        params: { name: 'read_skill', arguments: { skill_id: 'host:alpha', version, reference } } }) + '\n');
      const line = await replies.next();
      assert.ok(!line.done);
      const reply = JSON.parse(line.value).result;
      assert.ok(!reply.isError);
      return JSON.parse(reply.content[0].text).text;
    };
    try {
      const received = [await read(), await read(card)];
      assert.deepEqual(received, [text, ref]);
      t.diagnostic(JSON.stringify({ label: label + '-stdio', received }));
    } finally {
      child.stdin.end();
      mcp.cleanup();
    }
    writeFileSync(join(dir, card), ref + '修订');
    assert.ok(workerSkillStartIssue(ledger, f.run(run.id), machineId, true));
    writeFileSync(join(dir, card), ref);
    ledger.settleRun(run.id, 0, DONE);
    assert.equal(await verifySkillReader(dataDir, app.url, token), false);
  });
  await t.test('missing mirrored card is repaired before another report', async () => {
    unlinkSync(join(mirrorDir, 'alpha', card));
    assert.equal(checkNativeSkills(mirrorDir, nativeDir, original.native!), false);
    const refreshed = await sync();
    assert.deepEqual(refreshed.native?.claude?.linked, ['alpha']);
    assert.equal(readFileSync(join(nativeDir, 'alpha', card), 'utf8'), '甲');
  });
  await t.test('local directory stays intact and distinct from the team version', async () => {
    const own = join(f.dir, 'local');
    mkdirSync(join(own, 'alpha'), { recursive: true });
    writeFileSync(join(own, 'alpha/SKILL.md'), '本机自有');
    const report = await syncNodeSkills({ mirrorDir, linkDirs: [own], nativeDirs: { claude: own },
      manifest: buildMachineSkillsManifest(input), fetchBundle: async slug => packAuthorizedSkillBundle({ ...input, slug })!.tarGz });
    assert.deepEqual(report.native?.claude, { linked: [], local: ['alpha'] });
    assert.equal(readFileSync(join(own, 'alpha/SKILL.md'), 'utf8'), '本机自有');
    assert.deepEqual((await fit('local-preserved', report)).files.map(file => file.text), [book, '甲']);
  });
});

test('a claimed reader cannot start a Worker when the actual injection is missing', async t => {
  const f = fixture(t);
  const dataDir = join(f.dir, 'data'), runDir = 'tasks/trial/runs/' + runId('skill-watch');
  const box = boxOf(dataDir, runDir);
  mkdirSync(join(box.runDir, 'snapshot'), { recursive: true });
  writeFileSync(join(box.runDir, 'snapshot', 'brief.md'), '试跑');
  const result = await runWatch({ dataDir, runDir, round: 1, executor: 'claude', env: {}, credentialVariable: null,
    argv: [process.execPath, '-e', 'process.exit(0)'], skillDelivery: { reader: true } });
  assert.equal(result, 2);
  assert.equal(readNotStarted(box)?.not_started_phase, 'executor');
  assert.match(readFileSync(join(box.runDir, 'stderr.log'), 'utf8'), /未能挂载本轮团队技能读取工具/);
});

test('a fresh poll replaces delivery proof and never normalizes a different slug to the requested one', async t => {
  const { ledger } = fixture(t);
  const hub = createNodes({ ...NODES_TUNED, ledger, pollHoldMs: () => 0, log: () => {} });
  const facts = { node_id: 'node-h1', name: 'h1', hostname: 'h1', platform: 'linux' };
  const skills = { digest: 'received', synced: ['alpha'], native: { claude: { linked: [' alpha ', 'beta'], local: ['alpha'] } } };
  await hub.poll('h1', { facts, runs: [], capabilities: { worker_skill_delivery: 1 }, skills });
  assert.equal(hub.reportedCapabilities('h1').worker_skill_delivery, 1);
  assert.deepEqual(hub.reportedSkills('h1')?.native?.claude, { linked: [], local: ['alpha'] });
  await hub.poll('h1', { facts, runs: [] });
  assert.equal(hub.reportedCapabilities('h1').worker_skill_delivery, undefined);
  assert.equal(hub.reportedSkills('h1'), null);
});
