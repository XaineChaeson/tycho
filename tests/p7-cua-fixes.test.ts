import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import type { NativeEvent } from '../src/contracts/native.ts'
import { openACP } from '../src/drivers/acp.ts'
import { agy } from '../src/drivers/agy.ts'
import { catalog as codexCatalog } from '../src/drivers/codex-controls.ts'
import { route as inspectRoute } from '../src/host/routes/inspect.ts'
import { Host } from '../src/host/server.ts'
import { import44 } from '../src/migration/legacy.ts'
import * as mcp from '../src/modules/mcp.ts'
import { closeOpsStores } from '../src/modules/operations/execute.ts'
import * as ops from '../src/modules/operations/index.ts'
import * as skills from '../src/modules/skills/index.ts'
import * as work from '../src/modules/work.ts'
import { AgentNode } from '../src/node/node.ts'
import { Store } from '../src/store/store.ts'
import { createV73Fixture } from './helpers/v73-fixture.ts'
import { rig, until } from './rig.ts'

test('D-01, D-02, D-08, D-17: v73 migration sets mcp:true, contacts, canonical node user/platform, defaults for independent schedule & legacySkills catalog', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'tycho-p7-mig-'))
  const closers: Array<() => Promise<void> | void> = []
  t.after(async () => {
    for (const fn of closers.reverse()) await fn()
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 80 })
  })

  const dirWin = join(root, 'win-repo'), dirLin = join(root, 'lin-repo')
  mkdirSync(dirWin, { recursive: true }); mkdirSync(dirLin, { recursive: true })

  const fixture = createV73Fixture(join(root, 'backup'), {
    machines: [
      { id: 'mac-lin', uid: 'uid-lin', host: 'xaineubuntu', nodeId: 'n-lin', platform: 'linux v24.14.0', pairedUser: { user: 'xainechaeson', identity: 'id-lin', shell: 'sh' } },
      { id: 'mac-win', uid: 'uid-win', host: 'DP-DM-XUEWANZ', nodeId: 'n-win', platform: 'win32 v26.15.0', pairedUser: { user: 'IVOCAP\\wanzhong.xue', identity: 'id-win', shell: 'powershell' } },
    ],
    projects: [
      {
        id: 'proj-a', name: '交接回执', machines: ['mac-lin', 'mac-win'],
        sources: [
          { id: 'src-lin', kind: 'folder', machine_uid: 'uid-lin', path: dirLin },
          { id: 'src-win', kind: 'folder', machine_uid: 'uid-win', path: dirWin },
        ],
      },
      { id: 'proj-b', name: '交接核对', machines: ['mac-win'], sources: [{ id: 'src-b', kind: 'folder', machine_uid: 'uid-win', path: dirWin }] },
    ],
    leads: [
      { id: 'lead-a1', projectId: 'proj-a', name: '回执子项', defaultMachineId: 'mac-win', defaultSourceId: 'src-win' },
    ],
    segments: [
      { id: 'seg-a', projectId: 'proj-a', seq: 1, title: '主话题' },
    ],
    contexts: [
      { id: 'ctx-a', segmentId: 'seg-a', projectId: 'proj-a', sessionRef: 'agy-thr-1', state: 'open', hostMachineUid: 'uid-lin', machineId: 'mac-lin', executor: 'gemini', cwd: dirLin, trustedOwnerController: true },
    ],
    settings: {
      'project_contacts.proj-b': ['proj-a'],
      'project_message:deliv-p7': { from_project: 'proj-a', to_project: 'proj-b', summary: '跨项目协同', at: '2026-12-26T00:00:00Z' },
      skill_registry: {
        'health-assistant': { enabled: true, loading: 'on_demand', project_ids: ['proj-a'], machine_ids: ['mac-lin'] },
      },
    },
  })

  const outDir = join(root, 'native')
  await import44(fixture.dbPath, outDir)
  const store = new Store(join(outDir, 'host.db'))
  closers.push(() => store.close())

  // D-01: mcp:true on all migrated projects & subprojects + preserved contacts
  const projA = store.needProject('proj-a'), projB = store.needProject('proj-b'), leadA1 = store.needProject('lead-a1')
  assert.equal(projA.mcp, true)
  assert.equal(projB.mcp, true)
  assert.equal(leadA1.mcp, true)
  assert.deepEqual(projA.contacts, ['proj-b'])
  assert.deepEqual(projB.contacts, ['proj-a'])

  // D-02 (migration): canonical platform & Windows domain-stripped username
  const mLin = store.needMachine('uid-lin'), mWin = store.needMachine('uid-win')
  assert.equal(mLin.platform, 'linux')
  assert.equal(mLin.user, 'xainechaeson')
  assert.equal(mWin.platform, 'win32')
  assert.equal(mWin.user, 'wanzhong.xue')

  // D-17: project & subproject defaults populated -> independent schedule works out-of-the-box
  assert.equal(projA.node, 'uid-lin')
  assert.equal(projA.driver, 'agy')
  assert.equal(projA.cwd, dirLin)
  assert.equal(leadA1.node, 'uid-win')
  assert.equal(leadA1.cwd, dirWin)
  assert.ok(leadA1.driver)
  assert.equal(projB.node, 'uid-win')
  assert.equal(projB.cwd, dirWin)
  assert.ok(projB.driver)

  const host = new Host({ data: outDir, secret: 'p7-mig-secret-0123456789012345', nodes: {}, routes: [work.route, skills.route] })
  closers.push(() => host.close())
  const rule = work.saveRule(host.hub, { project: 'proj-b', mode: 'independent', title: 'Auto Check', text: 'ping', kind: 'once', runAt: Date.now() + 3600_000, enabled: false })
  assert.equal(rule.project, 'proj-b')
  assert.equal(rule.mode, 'independent')

  // D-08: legacy-local skill visible in GET /api/skill-sources (Registry.legacySkills) & catalog(store, node)
  const reg = skills.route({ method: 'GET', url: new URL('http://localhost/api/skill-sources'), body: {}, store: host.store, hub: host.hub } as any) as skills.Registry
  const ha = reg.legacySkills.find((s) => s.slug === 'health-assistant')
  assert.ok(ha)
  assert.equal(ha.source, 'legacy-local')
  assert.deepEqual(ha.machines, ['uid-lin'])
  assert.deepEqual(ha.projects, ['proj-a'])
  assert.equal(ha.enabled, true)

  const nodeCatalog = skills.catalog(host.store, 'uid-lin')
  assert.ok(nodeCatalog.some((s) => s.slug === 'health-assistant' && s.source === 'legacy-local'))
})

test('D-02: paired-node-user normalization accepts legacy platform/Windows domain while rejecting real user/platform mismatch', async (t) => {
  // Pure matcher assertions
  assert.equal(ops.isPairedNodeUserMatch({ user: 'xainechaeson', platform: 'linux v24.14.0' }, { user: 'xainechaeson', platform: 'linux' }), true)
  assert.equal(ops.isPairedNodeUserMatch({ user: 'IVOCAP\\wanzhong.xue', platform: 'win32 v26.15.0' }, { user: 'wanzhong.xue', platform: 'win32' }), true)
  assert.equal(ops.isPairedNodeUserMatch({ user: 'wanzhong.xue', platform: 'win32' }, { user: 'IVOCAP\\Wanzhong.Xue', platform: 'win32' }), true)
  assert.equal(ops.isPairedNodeUserMatch({ user: 'CORP1\\alice', platform: 'win32' }, { user: 'CORP2\\alice', platform: 'win32' }), false)
  assert.equal(ops.isPairedNodeUserMatch({ user: 'IVOCAP\\wanzhong.xue', platform: 'win32' }, { user: 'mallory', platform: 'win32' }), false)
  assert.equal(ops.isPairedNodeUserMatch({ user: 'xainechaeson', platform: 'linux' }, { user: 'xainechaeson', platform: 'darwin' }), false)
  assert.equal(ops.isPairedNodeUserMatch({ user: 'xainechaeson', platform: 'linux' }, { user: 'root', platform: 'linux' }), false)

  // Live MCP exec_node + GET /api/operations/node-access with legacy platform/domain stored in paired-node-user
  const peerSecret = randomUUID()
  const r = await rig([], undefined, { routes: [ops.route, mcp.route], publicRoute: mcp.publicRoute, nodes: { peer: peerSecret } })
  const peerDir = join(r.node.config.folders[0], 'peer-dir')
  mkdirSync(peerDir, { recursive: true })
  const peer = new AgentNode({ url: r.base, id: 'peer', name: 'Peer', secret: peerSecret, data: join(r.node.config.data, 'peer'), folders: [peerDir], drivers: [] }).start()
  const detach = ops.attach(r.host.hub)
  t.after(async () => { detach(); closeOpsStores(); await peer.close(); await r.close() })
  await until(() => r.host.hub.live.has('peer'))

  const livePeer = r.host.store.needMachine('peer')
  const legacyUser = process.platform === 'win32' ? `IVOCAP\\${livePeer.user}` : livePeer.user!
  r.host.store.putMeta('paired-node-user', 'peer', {
    nodeId: 'peer', user: legacyUser, platform: `${process.platform} v26.15.0`, accessMode: 'default_paired', verifiedAt: Date.now(),
  })

  const accessList = (await r.api('operations/node-access')) as Array<{ nodeId: string; currentPlatform: string; matched: boolean }>
  const peerEntry = accessList.find((x) => x.nodeId === 'peer')
  assert.equal(peerEntry?.currentPlatform, process.platform)
  assert.equal(peerEntry?.matched, true)

  const proj = await r.api('project', { name: 'OpsTest', mcp: true, machines: ['local', 'peer'] })
  const token = (await r.api('mcp', { project: proj.id })).secret
  const callExec = async (reqId: string) => {
    const res = await fetch(`${r.base}/mcp`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'exec_node', arguments: { machine_id: 'peer', cwd: peerDir, request_id: reqId, argv: [process.execPath, '-v'] } } }),
    })
    return (await res.json()) as any
  }
  const okReply = await callExec('legacy-norm-ok')
  assert.equal(okReply.result?.isError, undefined)

  // Genuinely different user MUST still fail with NODE_USER_MISMATCH
  r.host.store.putMeta('paired-node-user', 'peer', {
    nodeId: 'peer', user: 'totally-different-user', platform: process.platform, accessMode: 'default_paired', verifiedAt: Date.now(),
  })
  const badReply = await callExec('bad-user-reject')
  assert.equal(badReply.result?.isError, true)
  assert.match(badReply.result?.content?.[0]?.text ?? '', /系统用户指纹已变化/)
})

test('D-03: topic rebind dsh -> codex evicts old actor, clears stale thread/controls/settings, and runs new driver cleanly', async (t) => {
  let dshOpens = 0, dshCloses = 0, dshSends = 0
  let codexOpens = 0, codexThreads: Array<string | undefined> = [], codexSends = 0

  const dshStub = {
    id: 'dsh', label: 'DSH', command: process.execPath,
    open: async (cfg: any, emit: (e: NativeEvent) => void) => {
      dshOpens++
      emit({ type: 'thread', thread: cfg.thread ?? 'dsh-thr-1' })
      emit({ type: 'controls', controls: [{ id: 'model', label: 'Model', current: 'deepseek-v4-flash', options: [{ id: 'deepseek-v4-flash', label: 'DeepSeek / deepseek-v4-flash' }] }] })
      return {
        async send(input: any) {
          dshSends++
          emit({ type: 'start', id: input.id, turn: input.id })
          emit({ type: 'answer', id: input.id, turn: input.id, text: `from-dsh:${input.text}` })
          emit({ type: 'end', id: input.id, turn: input.id, state: 'completed' })
        },
        async close() { dshCloses++ },
      }
    },
  }
  const codexStub = {
    id: 'codex', label: 'Codex', command: process.execPath,
    open: async (cfg: any, emit: (e: NativeEvent) => void) => {
      codexOpens++
      codexThreads.push(cfg.thread)
      emit({ type: 'thread', thread: cfg.thread ?? 'codex-thr-1' })
      emit({ type: 'controls', controls: [{ id: 'model', label: '模型', current: 'gpt-5.5', options: [{ id: 'gpt-5.5', label: 'GPT-5.5' }] }] })
      return {
        async send(input: any) {
          codexSends++
          emit({ type: 'start', id: input.id, turn: input.id })
          emit({ type: 'answer', id: input.id, turn: input.id, text: `from-codex:${input.text}` })
          emit({ type: 'end', id: input.id, turn: input.id, state: 'completed' })
        },
        async close() {},
      }
    },
  }

  const r = await rig([dshStub, codexStub])
  t.after(() => r.close())

  const proj = await r.api('project', { name: 'RebindProj', node: 'local', driver: 'dsh', cwd: r.node.config.folders[0] })
  const topic = await r.api('topic', { project: proj.id, settings: { model: 'deepseek-v4-flash' } })
  await r.api('send', { topic: topic.id, id: 'turn-1', text: 'hello dsh' })
  await until(async () => (await r.entries(topic)).some((e) => e.type === 'end' && e.id === 'turn-1'))
  assert.equal(dshOpens, 1); assert.equal(dshSends, 1)
  assert.equal(r.node.store.getTopicThread(topic.id), 'dsh-thr-1')

  // Rebind dsh -> codex
  const rebound = await r.api('topic', { id: topic.id, node: 'local', driver: 'codex', cwd: r.node.config.folders[0], thread: '' })
  assert.equal(rebound.driver, 'codex')
  assert.equal(rebound.thread, undefined)
  assert.deepEqual(rebound.settings, {})

  // Immediate eviction of old dsh actor + empty controls event recorded
  await until(() => dshCloses === 1)
  const controlsAfterRebind = (await r.entries(topic)).filter((e) => e.type === 'controls').at(-1)
  assert.deepEqual(controlsAfterRebind?.controls, [])
  assert.equal(r.node.store.getTopicThread(topic.id), undefined)

  // Next send runs on codex with fresh thread (NEVER reuses dsh actor or dsh-thr-1!)
  await r.api('send', { topic: topic.id, id: 'turn-2', text: 'hello codex' })
  await until(async () => (await r.entries(topic)).some((e) => e.type === 'end' && e.id === 'turn-2'))
  assert.equal(dshSends, 1)
  assert.equal(codexOpens, 1)
  assert.equal(codexSends, 1)
  assert.deepEqual(codexThreads, [undefined])
  const entriesAfterTurn2 = await r.entries(topic)
  assert.ok(entriesAfterTurn2.some((e) => e.type === 'answer' && e.text === 'from-codex:hello codex'))
  assert.equal(entriesAfterTurn2.filter((e) => e.type === 'controls').at(-1)?.controls?.[0]?.current, 'gpt-5.5')

  // Direct pump() guard: even if stale topic_threads exists in node.db, an explicit rebound topic.thread wins
  r.node.store.putTopicThread(topic.id, 'stale-thread-should-not-win')
  const reboundExplicit = await r.api('topic', { id: topic.id, node: 'local', driver: 'codex', cwd: r.node.config.folders[0], thread: 'explicit-codex-thr-2' })
  assert.equal(reboundExplicit.thread, 'explicit-codex-thr-2')
  await r.api('send', { topic: topic.id, id: 'turn-3', text: 'explicit thread' })
  await until(async () => (await r.entries(topic)).some((e) => e.type === 'end' && e.id === 'turn-3'))
  assert.equal(codexThreads.at(-1), 'explicit-codex-thr-2')
})

test('D-04: AGY Turbo is never persisted in topics.settings_json, follow-up turn succeeds, unconfirmed Turbo still rejected', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-p7-turbo-'))
  const closers: Array<() => Promise<void> | void> = []
  t.after(async () => {
    for (const fn of closers.reverse()) await fn()
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 80 })
  })

  const mockAgy = join(dir, 'mock-agy.cjs')
  writeFileSync(
    mockAgy,
    `
const args = process.argv.slice(2);
if (args.includes('--help')) { console.log('Usage: agy acp\\n  --dangerously-skip-permissions  Turbo'); process.exit(0); }
const hasTurbo = args.includes('--dangerously-skip-permissions');
const rl = require('node:readline').createInterface({ input: process.stdin });
const send = (m) => console.log(JSON.stringify({ jsonrpc: '2.0', ...m }));
const configOptions = [
  { id: 'mode', name: 'Mode', currentValue: 'default', options: [{ value: 'default', name: 'Default' }] },
  { id: 'thought_level', name: 'Effort', currentValue: 'medium', options: [{ value: 'medium', name: 'Medium' }, { value: 'high', name: 'High' }] },
];
rl.on('line', (line) => {
  const { id, method, params: p = {} } = JSON.parse(line);
  if (method === 'initialize') send({ id, result: { agentCapabilities: { sessionCapabilities: { resume: {} } } } });
  else if (method === 'session/new' || method === 'session/resume') send({ id, result: { sessionId: p.sessionId || 'agy-t1', configOptions } });
  else if (method === 'session/set_config_option') {
    const f = configOptions.find((x) => x.id === p.configId);
    if (f) f.currentValue = p.value;
    send({ id, result: { configOptions } });
  } else if (method === 'session/prompt') {
    send({ method: 'session/update', params: { sessionId: p.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'turbo=' + hasTurbo } } } });
    send({ id, result: { stopReason: 'end_turn' } });
  }
});
`,
    'utf8',
  )

  const r = await rig([{ id: 'agy', label: 'AGY', command: process.execPath, args: [mockAgy], open: agy }])
  closers.push(() => r.close())

  const proj = await r.api('project', { name: 'TurboProj', node: 'local', driver: 'agy', cwd: r.node.config.folders[0] })
  // Attempting to persist mode:turbo / confirmTurbo via /api/topic strips them immediately
  const topic = await r.api('topic', { project: proj.id, settings: { mode: 'turbo', confirmTurbo: 'true', effort: 'high' } })
  assert.deepEqual(topic.settings, { effort: 'high' })
  assert.deepEqual(r.host.store.needTopic(topic.id).settings, { effort: 'high' })

  // Confirmed single-turn Turbo runs with turbo=true
  await r.api('send', { topic: topic.id, id: 't-turbo', text: 'go', settings: { mode: 'turbo', confirmTurbo: 'true' } })
  await until(async () => (await r.entries(topic)).some((e) => e.type === 'end' && e.id === 't-turbo'))
  assert.equal((await r.entries(topic)).find((e) => e.type === 'answer' && e.id === 't-turbo')?.text, 'turbo=true')
  assert.deepEqual(r.host.store.needTopic(topic.id).settings, { effort: 'high' })

  // Subsequent normal turn runs with turbo=false (NOT bricked!)
  await r.api('send', { topic: topic.id, id: 't-next', text: 'normal' })
  await until(async () => (await r.entries(topic)).some((e) => e.type === 'end' && e.id === 't-next'))
  assert.equal((await r.entries(topic)).find((e) => e.type === 'answer' && e.id === 't-next')?.text, 'turbo=false')

  // Legacy DB row that already had mode:turbo persisted self-heals via state() & next normal send
  r.host.store.stmt('UPDATE topics SET settings_json = ? WHERE id = ?').run(JSON.stringify({ mode: 'turbo', effort: 'high' }), topic.id)
  const state = (await r.api('state')) as any
  assert.deepEqual(state.topics.find((x: any) => x.id === topic.id)?.settings, { effort: 'high' })
  await r.api('send', { topic: topic.id, id: 't-heal', text: 'healed' })
  await until(async () => (await r.entries(topic)).some((e) => e.type === 'end' && e.id === 't-heal'))
  assert.equal((await r.entries(topic)).find((e) => e.type === 'answer' && e.id === 't-heal')?.text, 'turbo=false')
  assert.deepEqual(r.host.store.needTopic(topic.id).settings, { effort: 'high' })

  // Explicit unconfirmed mode:turbo WITHOUT confirmTurbo MUST still be rejected by agy.ts!
  await r.api('send', { topic: topic.id, id: 't-unconf', text: 'bypass', settings: { mode: 'turbo' } })
  await until(async () => (await r.entries(topic)).some((e) => e.id === 't-unconf' && e.type === 'status' && (e.state === 'unconfirmed' || e.state === 'failed')))
  const rej = (await r.entries(topic)).find((e) => e.id === 't-unconf' && e.type === 'status')
  assert.match(rej?.text ?? '', /confirmTurbo/)
})

test('D-11, D-12, D-14: version 3.0.0 everywhere, Codex permissions label strips leading colon, ACP dedupes identical toolCall updates', async (t) => {
  // D-11: package.json, /api/admin, MCP initialize all report 3.0.0
  const pkg = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'package.json'), 'utf8'))
  assert.equal(pkg.version, '3.0.0')

  const r = await rig([], undefined, { routes: [inspectRoute, mcp.route], publicRoute: mcp.publicRoute })
  t.after(() => r.close())
  const admin = (await r.api('admin')) as any
  assert.equal(admin.version, '3.0.0')
  const proj = await r.api('project', { name: 'VerProj', mcp: true })
  const token = (await r.api('mcp', { project: proj.id })).secret
  const initRes = await fetch(`${r.base}/mcp`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
  })
  assert.equal(((await initRes.json()) as any).result?.serverInfo?.version, '3.0.0')

  // D-12: Codex permissions pill strips leading colon from label while preserving exact id
  const emitted: NativeEvent[] = []
  const fakeClient = {
    async call(method: string) {
      if (method === 'model/list') return { data: [] }
      if (method === 'permissionProfile/list') return { data: [{ id: ':read-only', allowed: true }, { id: ':workspace', allowed: true }, { id: 'custom', allowed: true }] }
      if (method === 'configRequirements/read') return { requirements: { allowedApprovalPolicies: ['on-request'] } }
      return {}
    },
  } as any
  const updateCatalog = await codexCatalog(fakeClient, '.', (e) => emitted.push(e))
  updateCatalog({ activePermissionProfile: { id: ':read-only' }, approvalPolicy: 'on-request' })
  const permCtrl = emitted.at(-1)?.controls?.find((c) => c.id === 'permissions')
  assert.deepEqual(
    permCtrl?.options.map((o) => ({ id: o.id, label: o.label })),
    [
      { id: ':read-only', label: 'read-only' },
      { id: ':workspace', label: 'workspace' },
      { id: 'custom', label: 'custom' },
    ],
  )

  // D-14: ACP skips duplicate (title, status) notifications per toolCallId and includes detail.toolCallId
  const dir = mkdtempSync(join(tmpdir(), 'tycho-p7-acp-'))
  const acpClosers: Array<() => Promise<void> | void> = []
  t.after(async () => {
    for (const fn of acpClosers.reverse()) await fn()
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 80 })
  })
  const mockAcp = join(dir, 'mock-acp-dup.cjs')
  writeFileSync(
    mockAcp,
    `
const rl = require('node:readline').createInterface({ input: process.stdin });
const send = (m) => console.log(JSON.stringify({ jsonrpc: '2.0', ...m }));
const upd = (sid, update) => send({ method: 'session/update', params: { sessionId: sid, update } });
rl.on('line', (line) => {
  const { id, method, params: p = {} } = JSON.parse(line);
  if (method === 'initialize') send({ id, result: { agentCapabilities: {} } });
  else if (method === 'session/new') send({ id, result: { sessionId: 'acp-dup-1' } });
  else if (method === 'session/prompt') {
    upd(p.sessionId, { sessionUpdate: 'tool_call', toolCallId: 'tc-sleep', title: 'Start-Sleep -Seconds 25', status: 'in_progress' });
    upd(p.sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 'tc-sleep', title: 'Start-Sleep -Seconds 25', status: 'in_progress' });
    upd(p.sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 'tc-sleep', status: 'in_progress' });
    upd(p.sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 'tc-sleep', status: 'completed' });
    upd(p.sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 'tc-sleep', status: 'completed' });
    upd(p.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } });
    send({ id, result: { stopReason: 'end_turn' } });
  }
});
`,
    'utf8',
  )
  const acpEvents: NativeEvent[] = []
  const sess = await openACP({ command: process.execPath, cwd: dir, signal: AbortSignal.timeout(8000) }, (e) => acpEvents.push(e), [], () => ({ args: [mockAcp] }))
  acpClosers.push(() => sess.close())
  await sess.send({ id: 'dup-turn', text: 'sleep' })
  const progresses = acpEvents.filter((e) => e.type === 'progress')
  assert.equal(progresses.length, 2)
  assert.deepEqual(progresses.map((p) => p.state), ['in_progress', 'completed'])
  assert.ok(progresses.every((p) => (p.detail as any)?.toolCallId === 'tc-sleep'))
})
