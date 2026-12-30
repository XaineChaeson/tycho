import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { DriverUpdateManager } from '../src/host/driver-updates.ts'
import * as ops from '../src/modules/operations/index.ts'
import { rig, until } from './rig.ts'
import { ensureTopicGrant } from '../src/host/scope.ts'
import * as mcp from '../src/modules/mcp.ts'
import { runStdioBridge } from '../src/modules/mcp-client.ts'
import {
  installMcpConfig,
  removeMcpConfig,
  serveMcpStdio,
  serveWikiMcpStdio,
  statusMcpConfig,
  type McpHarness,
} from '../src/modules/mcp-cli.ts'
import { route as proposalsRoute } from '../src/modules/proposals.ts'
import { route as wikiRoute } from '../src/modules/wiki/index.ts'

async function rpc(base: string, token: string, payload: unknown, path = '/mcp', headers: Record<string, string> = {}) {
  const res = await fetch(base + path, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...headers },
    body: typeof payload === 'string' ? payload : JSON.stringify(payload),
  })
  return { status: res.status, body: res.status === 202 ? null : ((await res.json()) as any) }
}

async function callTool(base: string, token: string, name: string, args: Record<string, unknown> = {}, path = '/mcp') {
  const { body } = await rpc(base, token, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, path)
  if (body.error || body.result?.isError) throw new Error(body.error?.message ?? body.result?.content?.[0]?.text ?? 'mcp error')
  return JSON.parse(body.result.content[0].text)
}

test('scoped MCP driver snapshots, single approval, scheduled policy and revalidation on idle retry', async (t) => {
  const r = await rig([], undefined, { routes: [mcp.route, ops.route], publicRoute: mcp.publicRoute })
  const { host, api, base } = r
  const { hub, store } = host
  host.driverUpdates.close()
  const replaceManager = (idlePollMs: number) => {
    host.driverUpdates = new DriverUpdateManager(hub, { idlePollMs, enablePolicyTimer: false })
    return host.driverUpdates
  }
  const manager = replaceManager(60_000)
  t.after(() => r.close())

  const plan = { method: 'npm', key: 'npm-key', supported: true }
  const driver = {
    id: 'cli',
    label: 'CLI',
    adapter: 'codex',
    version: '0.169.0',
    account: 'private',
    updatePlan: plan,
  }
  const peer = {
    id: 'worker',
    online: true,
    name: 'Worker',
    user: 'private',
    platform: 'linux',
    folders: ['/private'],
    drivers: [driver],
  }

  const runs: any[] = []
  let busy = false
  hub.connect(peer, {
    close() {},
    deliver(packet) {
      if (packet.type !== 'inspect') return
      const arg = JSON.parse(packet.arg)
      runs.push({ op: packet.op, ...arg })
      hub.probe.get(packet.id)?.resolve({
        ...arg,
        method: 'npm',
        status: busy ? 'busy' : 'succeeded',
        afterVersion: '0.180.0',
        outputTail: 'private',
      })
    },
  })
  ops.recordPairedNodeUser(store, peer)
  store.putMeta('driver-updates-upstream', 'default', {
    codex: { version: '0.180.0', checkedAt: Date.now() },
  })

  const parent = await api('project', { name: 'Parent', machines: ['local', peer.id] })
  const project = (await api('project', { name: 'Child', mcp: true, parent: parent.id })).id
  const grant = async (mode = 'project') => (await api('mcp', { project, mode })).secret
  const token = await grant()
  const readonlyToken = await grant('readonly')
  const nodeToken = (await api('mcp', { node: 'local' })).secret

  const statusTool = 'get_driver_status'
  const upgradeTool = 'request_driver_update'
  const machineId = peer.id
  const baseArgs = { machine_id: machineId, driver_id: driver.id, request_id: 'one' }
  const requestUpgrade = (requestId: string) =>
    callTool(base, token, upgradeTool, { ...baseArgs, request_id: requestId })
  const decide = (id: string, decision = 'approve') => api('operations', { id, decision })

  // 1. MCP readOnlyHint annotations & scope restrictions
  const tools = (await rpc(base, token, { id: 1, method: 'tools/list' })).body.result.tools
  const readHint = (name: string) => tools.find((item: any) => item.name === name).annotations.readOnlyHint
  assert.ok(readHint(statusTool))
  assert.ok(readHint('list_machines'))
  assert.ok(!readHint('exec_node'))
  assert.ok(!readHint('control_node'))
  assert.ok(!readHint(upgradeTool))

  const roSnapshot = await callTool(base, readonlyToken, statusTool, { machine_id: machineId })
  assert.deepEqual(roSnapshot[0].drivers, [
    { driver_id: 'cli', version: '0.169.0', target_version: '0.180.0' },
  ])
  await assert.rejects(callTool(base, readonlyToken, upgradeTool, baseArgs))
  await assert.rejects(callTool(base, await grant('wiki'), statusTool))
  await assert.rejects(callTool(base, token, upgradeTool, { ...baseArgs, automatic: true }))
  await assert.rejects(callTool(base, token, upgradeTool, { ...baseArgs, command: 'no' }))
  const outOfScope = await api('project', { name: 'PeerOnly', machines: [peer.id] })
  const archivedProj = await api('project', { name: 'ArchivedProj', archived: true, machines: ['local', peer.id] })
  await assert.rejects(callTool(base, nodeToken, upgradeTool, { ...baseArgs, project_id: outOfScope.id }))
  await assert.rejects(callTool(base, nodeToken, upgradeTool, { ...baseArgs, project_id: archivedProj.id }))

  // 2. Idempotent pending request, atomic single approval, and stripped receipt output
  const first = await requestUpgrade('one')
  assert.equal(first.state, 'pending')
  assert.equal((await requestUpgrade('one')).operation_id, first.operation_id)
  await assert.rejects(callTool(base, token, upgradeTool, { ...baseArgs, driver_id: 'other' }))
  await assert.rejects(callTool(base, await grant(), statusTool, { request_id: 'one' }))
  assert.equal(runs.length, 0)

  const outcomes = await Promise.allSettled([decide(first.operation_id), decide(first.operation_id)])
  assert.equal(outcomes.filter((item) => item.status === 'fulfilled').length, 1)
  assert.equal((await requestUpgrade('one')).update_state, 'succeeded')
  assert.equal((await requestUpgrade('one')).after_version, '0.180.0')
  const receipt = await callTool(base, token, statusTool, { request_id: 'one' })
  assert.doesNotMatch(JSON.stringify(receipt), /private|outputTail|npm-key/)
  assert.equal(runs.length, 1)
  assert.equal(runs[0].op, 'driver_update_run')

  // 3. Identity fingerprint & plan key drift must invalidate pending approvals
  const changed = await requestUpgrade('identity')
  store.putMachine({ ...peer, user: 'another' })
  await assert.rejects(decide(changed.operation_id))
  await assert.rejects(callTool(base, readonlyToken, statusTool, { machine_id: machineId }))
  store.putMachine(peer)

  const stale = await requestUpgrade('stale')
  plan.key = 'changed'
  store.putMachine(peer)
  await assert.rejects(decide(stale.operation_id))
  await decide(stale.operation_id, 'reject')
  assert.equal((await requestUpgrade('stale')).state, 'rejected')

  // 4. Policy window auto-update rules (empty adapters = none, custom-override blocked, built-in allowed)
  manager.setPolicy({ enabled: true, adapters: [], windowStart: '00:00', windowEnd: '00:00' })
  assert.equal((await requestUpgrade('empty')).state, 'pending')
  manager.setPolicy({ adapters: ['codex'] })
  plan.method = 'custom-override'
  store.putMachine(peer)
  await assert.rejects(requestUpgrade('custom'))
  plan.method = 'npm'
  store.putMachine(peer)
  assert.equal((await requestUpgrade('automatic')).state, 'completed')

  // exec_node remains under individual approval even when auto-update policy is active
  const command = await callTool(base, token, 'exec_node', {
    machine_id: machineId,
    request_id: 'cmd',
    cwd: '/private',
    command: 'codex --version',
  })
  assert.equal(command.state, 'pending')

  // 5. Revoking a grant blocks subsequent waiting_idle retries across Host restart & triggers cooldown
  busy = true
  const queued = await callTool(base, nodeToken, upgradeTool, { ...baseArgs, project_id: project })
  assert.equal(queued.update_state, 'waiting_idle')
  await assert.rejects(api('operation/control', { id: queued.operation_id, action: 'cancel' }))
  await api('mcp', { node: 'local', revoke: true })
  manager.close()

  const resumed = replaceManager(15)
  await until(() => store.needOperation<ops.Operation>(queued.operation_id).state === 'failed')
  const failedQueued = store.needOperation<ops.Operation>(queued.operation_id)
  assert.ok(failedQueued.result?.error, 'owner Inbox operation should retain failure summary')
  assert.equal(runs.length, 3)
  assert.equal((await requestUpgrade('cooldown')).state, 'pending')

  // 6. A manual grant may wait, but changing its project scope must stop the retry
  const retry = await requestUpgrade('retry')
  assert.equal((await decide(retry.operation_id)).result.update_state, 'waiting_idle')
  resumed.close()
  await api('project', { id: parent.id, machines: ['local'] })
  replaceManager(15)
  await until(() => store.needOperation<ops.Operation>(retry.operation_id).state === 'failed')
  assert.equal(runs.length, 4)
  await assert.rejects(callTool(base, readonlyToken, statusTool, { machine_id: machineId }))
  await assert.rejects(requestUpgrade('removed'))
})

const stubDriver = { id: 'echo', label: 'Echo', command: process.execPath, open: () => { throw new Error('unused') } }

test('dynamic tool filtering, read-only/independent enforcement, malformed JSON -32700, resources & new tools', async (t) => {
  const r = await rig([stubDriver], undefined, { routes: [mcp.route, proposalsRoute, wikiRoute], publicRoute: mcp.publicRoute })
  t.after(() => r.close())

  const alpha = await r.api('project', { name: 'Alpha', mcp: true, node: 'local', cwd: r.node.config.folders[0] })
  const beta = await r.api('project', { name: 'Beta', mcp: true, contacts: [alpha.id] })
  await r.api('project', { id: alpha.id, contacts: [beta.id] })
  const lead = await r.api('project', { name: 'Alpha Lead', parent: alpha.id, mcp: true })

  const alphaTok = (await r.api('mcp', { project: alpha.id })).secret
  const betaTok = (await r.api('mcp', { project: beta.id })).secret
  const readonlyTok = (await r.api('mcp', { project: alpha.id, mode: 'readonly' })).secret

  // 1. Malformed JSON returns JSON-RPC -32700 (never HTTP 500), invalid request -> -32600, unknown method -> -32601
  const parseErr = await rpc(r.base, alphaTok, '{not-valid-json')
  assert.equal(parseErr.status, 200)
  assert.equal(parseErr.body.error.code, -32700)
  const invalidReq = await rpc(r.base, alphaTok, { jsonrpc: '2.0', id: 9 })
  assert.equal(invalidReq.body.error.code, -32600)
  const unknownMethod = await rpc(r.base, alphaTok, { jsonrpc: '2.0', id: 10, method: 'unknown/foo' })
  assert.equal(unknownMethod.body.error.code, -32601)

  // 2. Dynamic filtering: without wiki vault, wiki tools are omitted; single-machine topic omits exec_node
  const listBefore = (await rpc(r.base, alphaTok, { jsonrpc: '2.0', id: 2, method: 'tools/list' })).body.result.tools.map((x: any) => x.name)
  assert.ok(!listBefore.includes('list_wiki'))
  assert.ok(listBefore.includes('list_leads') && listBefore.includes('handoff_to_tycho') && listBefore.includes('send_mail'))
  assert.ok(!listBefore.includes('reply_message'))

  // Attach wiki vault & resident page -> wiki tools + wiki resource appear dynamically
  const vault = await r.api('wiki/register', { name: 'Docs', projects: [alpha.id] })
  await r.api('wiki/page', {
    project: alpha.id,
    vault_id: vault.id,
    path: `projects/${alpha.id}/guide.md`,
    rationale: 'add guide',
    content: '---\ntitle: Guide\nloading: resident\n---\n\nHello Wiki',
  })
  const listAfter = (await rpc(r.base, alphaTok, { jsonrpc: '2.0', id: 3, method: 'tools/list' })).body.result.tools.map((x: any) => x.name)
  assert.ok(listAfter.includes('list_wiki') && listAfter.includes('write_wiki'))

  // 3. Explicit read-only scopes/topics/rules strip all write/mail/exec/mutating tools; non-readOnly independent schedules inherit project permissions
  const roNames = (await rpc(r.base, readonlyTok, { jsonrpc: '2.0', id: 4, method: 'tools/list' })).body.result.tools.map((x: any) => x.name)
  for (const forbidden of ['create_work', 'send_mail', 'reply_message', 'list_mail', 'write_wiki', 'propose_config_change', 'handoff_to_tycho', 'exec_node']) {
    assert.ok(!roNames.includes(forbidden), `readonly must strip ${forbidden}`)
  }
  assert.ok(roNames.includes('list_work') && roNames.includes('list_wiki') && roNames.includes('read_wiki'))
  await assert.rejects(callTool(r.base, readonlyTok, 'create_work', { name: 'nope', text: 'blocked' }))
  await assert.rejects(callTool(r.base, readonlyTok, 'send_mail', { target: beta.id, text: 'blocked' }))

  // Topic explicitly marked readOnly via settings strips writable tools
  const roTopic = await r.api('topic', { project: alpha.id, node: 'local', driver: 'echo', cwd: r.node.config.folders[0], settings: { readOnly: 'true' } })
  const roTopicToken = ensureTopicGrant(r.host.store, new Map(), roTopic.id, alpha.id, 'local')
  const roTopicNames = (await rpc(r.base, roTopicToken, { jsonrpc: '2.0', id: 5, method: 'tools/list' })).body.result.tools.map((x: any) => x.name)
  assert.ok(!roTopicNames.includes('send_mail') && !roTopicNames.includes('exec_node') && !roTopicNames.includes('create_work'))

  // Independent schedule fire WITHOUT explicit readOnly inherits writable tools
  const schedTopic = await r.api('topic', { project: alpha.id, node: 'local', driver: 'echo', cwd: r.node.config.folders[0] })
  r.host.store.putRule({ id: 'rule-ind', project: alpha.id, mode: 'independent', title: 't', text: 'x', binding: 'manual', next: null, tz: 'UTC', missed: 'skip', enabled: true })
  r.host.store.putFire({ id: 'fire-ind', project: alpha.id, rule: 'rule-ind', topic: schedTopic.id, at: Date.now(), status: 'done' })
  const schedTok = ensureTopicGrant(r.host.store, new Map(), schedTopic.id, alpha.id, 'local')
  const schedNames = (await rpc(r.base, schedTok, { jsonrpc: '2.0', id: 15, method: 'tools/list' })).body.result.tools.map((x: any) => x.name)
  assert.ok(schedNames.includes('send_mail') && schedNames.includes('write_wiki') && schedNames.includes('create_work'))

  // Independent schedule fire WITH explicit readOnly: true strips writable tools
  const roSchedTopic = await r.api('topic', { project: alpha.id, node: 'local', driver: 'echo', cwd: r.node.config.folders[0] })
  r.host.store.putRule({ id: 'rule-ind-ro', project: alpha.id, mode: 'independent', title: 'ro', text: 'x', binding: 'manual', next: null, tz: 'UTC', missed: 'skip', enabled: true })
  r.host.store.putMeta('rule-meta', 'rule-ind-ro', { readOnly: true }, alpha.id)
  r.host.store.putFire({ id: 'fire-ind-ro', project: alpha.id, rule: 'rule-ind-ro', topic: roSchedTopic.id, at: Date.now(), status: 'done' })
  const roSchedTok = ensureTopicGrant(r.host.store, new Map(), roSchedTopic.id, alpha.id, 'local')
  const roSchedNames = (await rpc(r.base, roSchedTok, { jsonrpc: '2.0', id: 16, method: 'tools/list' })).body.result.tools.map((x: any) => x.name)
  assert.ok(!roSchedNames.includes('send_mail') && !roSchedNames.includes('write_wiki') && !roSchedNames.includes('create_work'))

  // Workspace status, list_skills, and list_resources tool
  const wsStatus = await callTool(r.base, alphaTok, 'workspace_status')
  assert.equal(wsStatus.machine, 'local')
  const skillsList = await callTool(r.base, alphaTok, 'list_skills')
  assert.deepEqual(skillsList, { node: 'local', skills: [] })
  const listedResTool = await callTool(r.base, alphaTok, 'list_resources')
  assert.ok(listedResTool.resources.some((x: any) => x.uri === `tycho://project/${alpha.id}/context`))

  // 4. Custom providers + MCP resources/list & resources/read
  mcp.registerToolProvider({
    id: 'test:custom',
    tools: () => [{ name: 'ping_custom', description: 'custom ping', inputSchema: { type: 'object', properties: {} }, readonly: true }],
    call: () => ({ pong: true }),
  })
  mcp.registerResourceProvider({
    id: 'test:res',
    list: () => [{ uri: 'tycho://custom/info', name: 'Custom Info', mimeType: 'text/plain' }],
    read: (_ctx, uri) => (uri === 'tycho://custom/info' ? { uri, mimeType: 'text/plain', text: 'custom-body' } : null),
  })
  t.after(() => {
    mcp.unregisterToolProvider('test:custom')
    mcp.unregisterResourceProvider('test:res')
  })
  assert.deepEqual(await callTool(r.base, alphaTok, 'ping_custom'), { pong: true })

  const resList = (await rpc(r.base, alphaTok, { jsonrpc: '2.0', id: 6, method: 'resources/list' })).body.result.resources
  assert.ok(resList.some((x: any) => x.uri === `tycho://project/${alpha.id}/context`))
  assert.ok(resList.some((x: any) => x.uri.startsWith(`tycho://wiki/${alpha.id}/${vault.id}/`)))
  assert.ok(resList.some((x: any) => x.uri === 'tycho://custom/info'))
  const wikiResUri = resList.find((x: any) => x.uri.startsWith(`tycho://wiki/${alpha.id}/`)).uri
  const wikiRead = (await rpc(r.base, alphaTok, { jsonrpc: '2.0', id: 7, method: 'resources/read', params: { uri: wikiResUri } })).body.result
  assert.match(wikiRead.contents[0].text, /Hello Wiki/)
  const customRead = (await rpc(r.base, alphaTok, { jsonrpc: '2.0', id: 8, method: 'resources/read', params: { uri: 'tycho://custom/info' } })).body.result
  assert.equal(customRead.contents[0].text, 'custom-body')

  // 5. New tools: list_leads, handoff_to_tycho, unified send_mail (no separate reply_message tool)
  const leads = await callTool(r.base, alphaTok, 'list_leads')
  assert.equal(leads.length, 1)
  assert.equal(leads[0].id, lead.id)
  const handoff = await callTool(r.base, alphaTok, 'handoff_to_tycho', { title: '交接', summary: '已完成阶段一' })
  assert.equal(handoff.state, 'pending')

  const sent = await callTool(r.base, alphaTok, 'send_mail', { target: beta.id, text: '请核对进度' })
  const inbox = await callTool(r.base, betaTok, 'list_mail')
  const msg = inbox.find((m: any) => m.delivery_id === sent.delivery_id)
  assert.ok(msg && msg.delivery_id)
  await assert.rejects(callTool(r.base, betaTok, 'reply_message', { delivery_id: msg.delivery_id, text: 'removed' }))
  await assert.rejects(callTool(r.base, betaTok, 'send_mail', { target: alpha.id, reply_to: 'missing-delivery', text: 'bad' }))
  const reply = await callTool(r.base, betaTok, 'send_mail', { target: alpha.id, reply_to: msg.delivery_id, text: '已核对' })
  assert.equal(reply.in_reply_to, msg.delivery_id)
  assert.equal(reply.to, alpha.id)

  // 6. Node-authenticated multi-project catalog + standalone /wiki-mcp isolation
  const nodeTok = (await r.api('mcp', { node: 'local' })).secret
  const catalog = await callTool(r.base, nodeTok, 'project_context')
  assert.ok(catalog.projects.length >= 2)
  const byCwd = await callTool(r.base, nodeTok, 'project_context', { cwd: r.node.config.folders[0] })
  assert.equal(byCwd.project.id, alpha.id)

  const wikiTok = (await r.api('mcp', { project: alpha.id, mode: 'wiki' })).secret
  const wikiTools = (await rpc(r.base, wikiTok, { jsonrpc: '2.0', id: 11, method: 'tools/list' }, '/wiki-mcp')).body.result.tools.map((x: any) => x.name)
  assert.deepEqual(wikiTools.sort(), ['list_wiki', 'read_wiki', 'search_wiki', 'write_wiki'])
  await assert.rejects(callTool(r.base, wikiTok, 'list_work', {}, '/wiki-mcp'))
  await assert.rejects(callTool(r.base, wikiTok, 'list_work', {}, '/mcp'))
  const wikiOnlyRes = (await rpc(r.base, wikiTok, { jsonrpc: '2.0', id: 12, method: 'resources/list' }, '/wiki-mcp')).body.result.resources
  assert.ok(wikiOnlyRes.length >= 1 && wikiOnlyRes.every((x: any) => x.uri.startsWith('tycho://wiki/')))
  const blockedRes = await rpc(r.base, wikiTok, { jsonrpc: '2.0', id: 13, method: 'resources/read', params: { uri: 'tycho://custom/info' } }, '/wiki-mcp')
  assert.equal(blockedRes.body.error.code, -32001)
})

test('concurrent non-blocking stdio bridge dispatches in parallel and maps HTTP errors distinctly', async (t) => {
  const srv = createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', () => {
      if (req.headers.authorization !== 'Bearer valid-secret') {
        res.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'unauthorized' }))
        return
      }
      const body = JSON.parse(raw)
      const delay = body.id === 1 ? 220 : 10
      setTimeout(() => {
        res.writeHead(200, { 'content-type': 'application/json' }).end(
          JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { path: req.url, id: body.id } }),
        )
      }, delay)
    })
  })
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve))
  t.after(() => srv.close())
  const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`

  const input = new PassThrough()
  const output = new PassThrough()
  const responses: any[] = []
  let buf = ''
  output.on('data', (chunk) => {
    buf += String(chunk)
    const lines = buf.split('\n')
    buf = lines.pop() ?? ''
    for (const line of lines) if (line.trim()) responses.push(JSON.parse(line))
  })

  const done = serveMcpStdio({ url: base, token: 'valid-secret', input, output })
  input.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'slow' } }) + '\n')
  input.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'fast' } }) + '\n')
  input.write('{malformed-json\n')
  input.end()
  await done

  // Fast request #2 MUST complete BEFORE slow request #1, and malformed JSON yields -32700
  const ids = responses.filter((r) => r.id !== null).map((r) => r.id)
  assert.deepEqual(ids, [2, 1])
  assert.ok(responses.some((r) => r.id === null && r.error?.code === -32700))

  // Distinct -32001 error on 401 and /wiki-mcp endpoint routing
  const errIn = new PassThrough()
  const errOut = new PassThrough()
  let errRaw = ''
  errOut.on('data', (c) => (errRaw += String(c)))
  const errDone = runStdioBridge({ url: new URL('/mcp', base), secret: 'wrong', input: errIn, output: errOut })
  errIn.end(JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'ping' }) + '\n')
  await errDone
  assert.equal(JSON.parse(errRaw.trim()).error.code, -32001)

  const wikiIn = new PassThrough()
  const wikiOut = new PassThrough()
  let wikiRaw = ''
  wikiOut.on('data', (c) => (wikiRaw += String(c)))
  const wikiDone = serveWikiMcpStdio({ url: base, token: 'valid-secret', input: wikiIn, output: wikiOut })
  wikiIn.end(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'ping' }) + '\n')
  await wikiDone
  assert.equal(JSON.parse(wikiRaw.trim()).result.path, '/wiki-mcp')
})

test('mcp-cli installs, checks status, and removes config cleanly across all 5 harnesses without writing secrets', async (t) => {
  const homeDir = await mkdtemp(join(tmpdir(), 'tycho-mcp-cli-'))
  t.after(() => rm(homeDir, { recursive: true, force: true }))

  // Seed unrelated existing settings in codex & claude to prove preservation
  await installMcpConfig('codex', { homeDir, serverName: 'other', url: 'http://127.0.0.1:9999' })
  const claudeFile = join(homeDir, '.claude.json')
  await writeFile(claudeFile, JSON.stringify({ theme: 'dark', mcpServers: { keep: { command: 'node', args: [] } } }), 'utf8')

  const harnesses: McpHarness[] = ['codex', 'claude', 'agy', 'dsh', 'dsh-headless']
  for (const harness of harnesses) {
    const before = await statusMcpConfig(harness, { homeDir })
    assert.equal(before.installed, false)

    const installed = await installMcpConfig(harness, {
      homeDir,
      url: 'http://127.0.0.1:38167',
      tokenEnv: 'TYCHO_MCP_GRANT',
    })
    assert.equal(installed.installed, true)

    const raw = await readFile(installed.path, 'utf8')
    assert.ok(!raw.includes('Bearer '), `${harness} config must never contain bearer secrets`)
    assert.ok(raw.includes('TYCHO_MCP_URL'))

    const check = await statusMcpConfig(harness, { homeDir })
    assert.equal(check.installed, true)
    assert.equal(check.entry?.env.TYCHO_MCP_URL, 'http://127.0.0.1:38167')

    const removed = await removeMcpConfig(harness, { homeDir })
    assert.equal(removed.removed, true)
    assert.equal((await statusMcpConfig(harness, { homeDir })).installed, false)
  }

  // Verify unrelated entries were preserved intact
  assert.equal((await statusMcpConfig('codex', { homeDir, serverName: 'other' })).installed, true)
  const claudeAfter = JSON.parse(await readFile(claudeFile, 'utf8'))
  assert.equal(claudeAfter.theme, 'dark')
  assert.ok(claudeAfter.mcpServers.keep)
})
