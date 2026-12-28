import assert from 'node:assert/strict'
import { createHmac, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { WebSocketServer, type WebSocket } from 'ws'
import type { Job } from '../src/contracts/protocol.ts'
import { Host } from '../src/host/server.ts'
import { bindingAllowsActor } from '../src/modules/im/core.ts'
import { attach, normalizeLeadRoutes, publicRoute, route, setImHooks } from '../src/modules/im/index.ts'
import type { Frame } from '../src/modules/im/wecom.ts'
import { bundle, selectSkills, update, type Source } from '../src/modules/skills/index.ts'
import { command, githubAuthEnv, isGitHubHttpsUrl, readGitHubToken, resolveGitAuthEnv, scrubGitSecrets } from '../src/modules/wiki/git.ts'
import { defaultSkillTargetDirs, syncSkillsOnNode } from '../src/node/skills-sync.ts'
import { Store } from '../src/store/store.ts'

async function waitFor<T>(probe: () => T): Promise<NonNullable<T>> {
  for (let i = 0; i < 300; i++) { const v = probe(); if (v) return v as NonNullable<T>; await delay(10) }
  assert.fail('timed out waiting for condition')
}

test('Fix 1: GitHub HTTPS auth via GIT_CONFIG_COUNT env (raw & JSON), zero .git/config or error leakage', async (t) => {
  const data = await mkdtemp(join(tmpdir(), 'tycho-p13-gh-'))
  t.after(() => rm(data, { recursive: true, force: true, maxRetries: 10 }))
  const ghWiki = 'https://github.com/XaineChaeson/tycho-wiki.git', ghSkills = 'https://github.com/XaineChaeson/personal-skills.git'
  assert.ok(isGitHubHttpsUrl(ghWiki) && !isGitHubHttpsUrl('https://github.com.evil.com/a/b.git') && !isGitHubHttpsUrl('https://evil.example.com/a/b.git'))
  assert.equal(readGitHubToken(data), undefined)
  const rawToken = 'ghp_1234567890abcdef1234567890abcdef1234', jsonToken = 'github_pat_abcdef1234567890_secret9999'
  mkdirSync(join(data, 'secrets'), { recursive: true })
  writeFileSync(join(data, 'secrets', 'github'), ` ${rawToken}\r\n`); assert.equal(readGitHubToken(data), rawToken)
  writeFileSync(join(data, 'secrets', 'github'), JSON.stringify({ token: ` ${jsonToken} ` })); assert.equal(readGitHubToken(data), jsonToken)
  writeFileSync(join(data, 'secrets', 'github'), ' \n'); assert.equal(readGitHubToken(data), undefined)
  writeFileSync(join(data, 'secrets', 'github'), `${rawToken}\n`)
  const hdr = `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${rawToken}`).toString('base64')}`, authEnv = githubAuthEnv(ghWiki, data)
  assert.deepEqual(authEnv, { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'http.https://github.com/.extraHeader', GIT_CONFIG_VALUE_0: hdr })
  assert.deepEqual(githubAuthEnv('https://evil.example.com/a.git', data), {})
  const wikiDir = join(data, 'wiki', '01M8HR0T0F9RX18HFTDEQE000C'), skillDir = join(data, 'skill-index', '01M8RDKBD380B66B9VSG3QGR8E')
  mkdirSync(wikiDir, { recursive: true }); mkdirSync(skillDir, { recursive: true })
  await command(wikiDir, ['init', '-q', '--template=', '-b', 'main']); await command(wikiDir, ['remote', 'add', 'origin', ghWiki])
  for (const [dir, args] of [[wikiDir, ['ls-remote', '--heads', 'origin', 'refs/heads/main']], [wikiDir, ['fetch', 'origin', 'main']], [wikiDir, ['push', 'origin', 'HEAD:refs/heads/main']], [wikiDir, ['clone', '--', ghWiki, '.']], [skillDir, ['fetch', '--', ghSkills, 'refs/heads/main']]] as const) {
    assert.equal(resolveGitAuthEnv(dir, [...args]).env.GIT_CONFIG_VALUE_0, hdr)
  }
  assert.equal(resolveGitAuthEnv(wikiDir, ['status']).env.GIT_CONFIG_COUNT, undefined)
  assert.equal((await command(wikiDir, ['config', '--get', 'http.https://github.com/.extraHeader'], undefined, authEnv)).toString().trim(), hdr)
  const localCfg = readFileSync(join(wikiDir, '.git', 'config'), 'utf8')
  assert.ok(!localCfg.includes(rawToken) && !localCfg.toLowerCase().includes('extraheader'))
  const scrubbed = scrubGitSecrets(`fatal: ${hdr} ${rawToken} https://x:${rawToken}@github.com/a`, rawToken)
  assert.ok(!scrubbed.includes(rawToken) && !scrubbed.includes(Buffer.from(`x-access-token:${rawToken}`).toString('base64')))
  await assert.rejects(
    command(wikiDir, ['ls-remote', '--heads', 'origin', 'refs/heads/main'], undefined, { HTTPS_PROXY: 'http://127.0.0.1:1', https_proxy: 'http://127.0.0.1:1' }),
    (err: any) => !String(err?.message ?? '').includes(rawToken) && !String(err?.message ?? '').includes('AUTHORIZATION'),
  )
})

test('Fix 2: Skills ULID skill_sources IDs, lazy skill-index/ creation & traversal rejection', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'tycho-p13-skills-')), store = new Store(join(dir, 'host.db'))
  t.after(async () => { store.close(); await rm(dir, { recursive: true, force: true, maxRetries: 10 }) })
  const upstream = join(dir, 'upstream'), skillDir = join(upstream, 'skills', 'ui-design-baselines')
  mkdirSync(skillDir, { recursive: true })
  await command(upstream, ['init', '--template=', '-b', 'main'])
  writeFileSync(join(skillDir, 'SKILL.md'), '---\nname: UI Baselines\ndescription: baselines\n---\n# Body\n')
  await command(upstream, ['add', '--', 'skills']); await command(upstream, ['commit', '-qm', 'seed'])

  const ulid = '01M8RDKBD380B66B9VSG3QGR8E', staleCommit = '1c21bedc00000000000000000000000000000000'
  store.putMachine({ id: 'M1', name: 'Node 1' })
  store.putSkillSource<Source>({ id: ulid, name: 'personal-skills', remote: upstream, branch: 'main', subpath: 'skills', commit: staleCommit, updated: 1000, skills: [] })
  assert.equal(existsSync(join(dir, 'skill-index')), false)

  const refreshed = (await update(store, { id: ulid, action: 'refresh', commit: staleCommit })) as Source
  assert.equal(existsSync(join(dir, 'skill-index', ulid, 'HEAD')), true)
  assert.equal(refreshed.skills[0]?.slug, 'ui-design-baselines')
  selectSkills(store, { source: ulid, slug: 'ui-design-baselines', revision: refreshed.skills[0]!.revision, machines: ['M1'] })
  assert.ok((await bundle(store, 'M1'))[0]?.files['SKILL.md']?.includes('# Body'))
  rmSync(join(dir, 'skill-index', ulid), { recursive: true, force: true })
  assert.deepEqual(await update(store, { id: ulid, action: 'remove', commit: refreshed.commit }), { ok: true })
  for (const bad of ['../escape', '01M8RDKBD380B66B9VSG3QGR8/..', 'a\\b', 'short']) await assert.rejects(update(store, { id: bad, action: 'refresh', commit: '' }), /技能源编号无效/)
})

test('Fix 3, 4 & 5: broadcastGroupIds push, group actor="" + im-group-policy @mention/cards, leadRoutes string & object', async (t) => {
  const data = await mkdtemp(join(tmpdir(), 'tycho-p13-im-')), gateway = new WebSocketServer({ port: 0, host: '127.0.0.1' })
  await once(gateway, 'listening')
  const host = new Host({ data, secret: randomUUID(), nodes: {}, routes: [route], publicRoute }), url = await host.listen()
  const { hub, store } = host, jobs: Job[] = [], frames: Frame[] = [], stop = attach(hub)
  let socket!: WebSocket, cookie = ''
  t.after(async () => { stop(); for (const c of gateway.clients) c.terminate(); gateway.close(); await host.close(); await rm(data, { recursive: true, force: true }) })
  gateway.on('connection', (ws) => { socket = ws; ws.on('message', (raw) => { const f = JSON.parse(raw.toString()) as Frame; frames.push(f); ws.send(JSON.stringify({ headers: f.headers, errcode: 0, body: { msgid: 'm-' + f.headers.req_id } })) }) })
  const api = async (path: string, payload?: unknown) => {
    const r = await fetch(`${url}/api/${path}`, { method: payload === undefined ? 'GET' : 'POST', headers: payload === undefined ? { cookie } : { cookie, 'X-Tycho': '1' }, body: payload === undefined ? undefined : JSON.stringify(payload) })
    if (!cookie) cookie = r.headers.get('set-cookie')?.split(';')[0] ?? ''
    return { status: r.status, body: await r.json() }
  }
  await api('login', { secret: host.config.secret })
  await api('im/config', { id: 'bot', secret: 'sec', url: `ws://127.0.0.1:${(gateway.address() as { port: number }).port}` })
  await waitFor(() => frames.some((f) => f.cmd === 'aibot_subscribe'))
  hub.connect({ id: 'n1', name: 'win', online: true, folders: [data], platform: 'test', drivers: [{ id: 'native', label: 'native' }] }, { deliver: (p) => { if (p.type === 'job') jobs.push(p.job) }, close() {} })

  const rootProj = hub.project({ name: 'TY-cluster', node: 'n1', driver: 'native', cwd: data }), leadProj = hub.project({ name: '线上数据服务', parent: rootProj.id, node: 'n1', driver: 'native', cwd: data })
  const anchorTopic = hub.topic({ project: rootProj.id, name: '外部入站通道' }), leadTopic = hub.topic({ project: leadProj.id, name: '数据任务' })
  const [grpAllId, grpListId, grpDisId, grpNoneId] = ['01M83Y2AXXZYD8XKTGBX1DTEY7', '01M83Y2AXXZYD8XKTGBX1DTEY8', '01M83Y2AXXZYD8XKTGBX1DTEY9', '01M83Y2AXXZYD8XKTGBX1DTEYA']
  for (const [id, chat] of [[grpAllId, 'wr-all'], [grpListId, 'wr-list'], [grpDisId, 'wr-dis'], [grpNoneId, 'wr-none']] as const) {
    store.putImBinding({ id, bot: 'bot', chat, actor: '', group: true, project: rootProj.id, topic: anchorTopic.id, channel: 'wecom' })
  }
  const dmBind = (await api('im/bind', { project: rootProj.id, topic: anchorTopic.id, actor: 'owner', group: false })).body
  store.putMeta('im-group-policy', grpAllId, { enabled: true, allowAllSenders: true, allowedSenders: [] }, rootProj.id)
  store.putMeta('im-group-policy', grpListId, { enabled: true, allowAllSenders: false, allowedSenders: ['alice'] }, rootProj.id)
  store.putMeta('im-group-policy', grpDisId, { enabled: false, allowAllSenders: true, allowedSenders: [] }, rootProj.id)

  const srcId = '01M847Z4GB2NEF6Z6E829T6PCA', whSecret = 'whsec_' + Buffer.from('0123456789abcdef0123456789abcdef').toString('base64')
  const secFile = join(data, 'im-secrets', 'dm-broadcast')
  mkdirSync(join(data, 'im-secrets'), { recursive: true }); writeFileSync(secFile, whSecret)
  store.putImSource({ id: srcId, name: 'DM-生产播报', kind: 'standard-webhooks', mode: 'notify', project: rootProj.id, topic: anchorTopic.id, file: secFile })
  store.putMeta('im-source-meta', srcId, {
    enabled: true, broadcastGroups: true, broadcastGroupIds: [grpAllId, grpAllId, grpListId, grpDisId],
    leadRoutes: { [rootProj.id]: leadProj.id, objRoute: { project: leadProj.id, topic: leadTopic.id } },
  }, rootProj.id)

  assert.deepEqual(normalizeLeadRoutes({ a: 'p1', b: { project: 'p2', topic: 't2' } }), { a: { project: 'p1' }, b: { project: 'p2', topic: 't2' } })
  const stSrc = (await api('im/status')).body.sources.find((s: any) => s.id === srcId)
  assert.deepEqual(stSrc.leadRoutes, { [rootProj.id]: { project: leadProj.id }, objRoute: { project: leadProj.id, topic: leadTopic.id } })
  const postWh = (eventId: string, payload: object) => {
    const stamp = String(Math.floor(Date.now() / 1000)), body = JSON.stringify(payload)
    const sig = createHmac('sha256', Buffer.from(whSecret.slice(6), 'base64')).update(`${eventId}.${stamp}.${body}`).digest('base64')
    return fetch(`${url}/inbound/${srcId}`, { method: 'POST', body, headers: { 'webhook-id': eventId, 'webhook-timestamp': stamp, 'webhook-signature': `v1,${sig}` } })
  }

  assert.equal((await postWh('evt-broadcast-1', { msg: '盘后结算完成' })).status, 200)
  await waitFor(() => frames.filter((f) => f.cmd === 'aibot_send_msg' && f.body?.markdown?.content.includes('盘后结算完成')).length === 2)
  assert.deepEqual(frames.filter((f) => f.cmd === 'aibot_send_msg' && f.body?.markdown?.content.includes('盘后结算完成')).map((f) => f.body.chatid).sort(), ['wr-all', 'wr-list'])
  assert.ok(store.listRecentImFires<any>(10)[0]?.code)
  assert.equal((await (await postWh('evt-lead-str', { lead: rootProj.id })).json()).receipts[0].project_id, leadProj.id)
  assert.equal((await (await postWh('evt-lead-obj', { lead: 'objRoute' })).json()).receipts[0].project_id, leadProj.id)

  const cardHits: string[] = []
  setImHooks(hub, { onCardAction: (c) => { cardHits.push(`${c.chat}:${c.actor}:${c.taskId}`); return { title: '已处理' } } })
  store.putMeta('im-group-policy', 'fake-dm', { enabled: true, allowAllSenders: true }, rootProj.id)
  assert.equal(bindingAllowsActor(store, { id: 'fake-dm', bot: 'bot', chat: 'u', actor: '', group: false, project: rootProj.id, topic: anchorTopic.id }, 'u'), false)
  assert.equal(bindingAllowsActor(store, dmBind, 'owner'), true)
  assert.equal(bindingAllowsActor(store, dmBind, 'stranger'), false)

  const sendMsg = (id: string, chat: string, actor: string, group = true) => socket.send(JSON.stringify({ cmd: 'aibot_msg_callback', headers: { req_id: id }, body: { msgid: id, aibotid: 'bot', from: { userid: actor }, chatid: chat, chattype: group ? 'group' : 'single', mentioned_bot: true, msgtype: 'text', text: { content: (group ? '@bot ' : '') + id } } }))
  const sendCard = (reqId: string, chat: string, actor: string, taskId: string, group = true) => socket.send(JSON.stringify({ cmd: 'aibot_event_callback', headers: { req_id: reqId }, body: { aibotid: 'bot', from: { userid: actor }, chatid: chat, chattype: group ? 'group' : 'single', event: { eventtype: 'template_card_event', template_card_event: { task_id: taskId, event_key: `approve:${taskId}` } } } }))
  sendMsg('drop-list', 'wr-list', 'eve'); sendMsg('drop-dis', 'wr-dis', 'colleague'); sendMsg('drop-none', 'wr-none', 'colleague'); sendMsg('drop-dm', 'stranger', 'stranger', false)
  sendCard('cb-drop-1', 'wr-list', 'eve', 't-d1'); sendCard('cb-drop-2', 'wr-unbound', 'colleague', 't-d2'); sendCard('cb-drop-3', 'colleague', 'colleague', 't-d3', false)
  sendMsg('ok-all', 'wr-all', 'colleague'); sendMsg('ok-list', 'wr-list', 'alice'); sendMsg('ok-dm', 'owner', 'owner', false)
  sendCard('cb-ok-1', 'wr-all', 'colleague', 't-ok1'); sendCard('cb-ok-2', 'wr-list', 'alice', 't-ok2')
  await waitFor(() => jobs.length === 3 && cardHits.length === 2)
  await delay(50)
  assert.equal(jobs.length, 3)
  assert.deepEqual(cardHits.sort(), ['wr-all:colleague:t-ok1', 'wr-list:alice:t-ok2'])
})

test('Fix 6: skills-sync replaces dangling & legacy v2 skills-mirror links while preserving real local & personal links', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'tycho-p13-sync-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10 }))
  const nodeData = join(dir, 'v3-node'), targetDir = join(dir, 'target-skills')
  const legacyMirror = join(dir, '.tycho', 'host', 'nodes', '3720fef7-c5d6-41f6-a519-ce3b4ceea204', 'skills-mirror')
  const personalRepo = join(dir, 'personal-skills', 'skills', 'personal-link'), unrelatedRepo = join(dir, 'other-repo', 'my-tool')
  for (const d of [targetDir, join(legacyMirror, 'docs-architect'), join(legacyMirror, 'stale-v2-only'), join(legacyMirror, 'impeccable'), personalRepo, unrelatedRepo, join(targetDir, 'local-personal')]) mkdirSync(d, { recursive: true })
  writeFileSync(join(legacyMirror, 'docs-architect', 'SENTINEL.txt'), 'keep-target')
  writeFileSync(join(personalRepo, 'SKILL.md'), 'PERSONAL_LINK'); writeFileSync(join(unrelatedRepo, 'SKILL.md'), 'UNRELATED'); writeFileSync(join(targetDir, 'local-personal', 'SKILL.md'), 'LOCAL_DIR')

  const linkType = process.platform === 'win32' ? 'junction' : 'dir'
  symlinkSync(join(legacyMirror, 'impeccable'), join(targetDir, 'impeccable'), linkType)
  rmSync(join(legacyMirror, 'impeccable'), { recursive: true, force: true }) // dangling junction
  symlinkSync(join(legacyMirror, 'docs-architect'), join(targetDir, 'docs-architect'), linkType)
  symlinkSync(join(legacyMirror, 'stale-v2-only'), join(targetDir, 'stale-v2-only'), linkType)
  symlinkSync(personalRepo, join(targetDir, 'personal-link'), linkType)
  symlinkSync(unrelatedRepo, join(targetDir, 'unrelated-user-link'), linkType)

  const res = syncSkillsOnNode(nodeData, [
    { slug: 'impeccable', revision: 'rev-1', files: { 'SKILL.md': 'SYNCED_IMP' } },
    { slug: 'docs-architect', revision: 'rev-1', files: { 'SKILL.md': 'SYNCED_DOCS' } },
    { slug: 'personal-link', revision: 'rev-1', files: { 'SKILL.md': 'NO_OVERWRITE' } },
    { slug: 'local-personal', revision: 'rev-1', files: { 'SKILL.md': 'NO_OVERWRITE' } },
  ], { targetDirs: [targetDir] })

  assert.deepEqual(res.installed.sort(), ['docs-architect', 'impeccable'])
  assert.deepEqual(res.preservedPersonal.sort(), ['local-personal', 'personal-link'])
  assert.deepEqual(res.removed, ['stale-v2-only'])
  assert.equal(readFileSync(join(targetDir, 'impeccable', 'SKILL.md'), 'utf8'), 'SYNCED_IMP')
  assert.equal(readFileSync(join(targetDir, 'docs-architect', 'SKILL.md'), 'utf8'), 'SYNCED_DOCS')
  assert.equal(lstatSync(join(targetDir, 'docs-architect')).isSymbolicLink(), false)
  assert.equal(readFileSync(join(legacyMirror, 'docs-architect', 'SENTINEL.txt'), 'utf8'), 'keep-target')
  assert.equal(existsSync(join(targetDir, 'stale-v2-only')), false)
  assert.equal(readFileSync(join(targetDir, 'personal-link', 'SKILL.md'), 'utf8'), 'PERSONAL_LINK')
  assert.equal(readFileSync(join(targetDir, 'local-personal', 'SKILL.md'), 'utf8'), 'LOCAL_DIR')
  assert.equal(readFileSync(join(targetDir, 'unrelated-user-link', 'SKILL.md'), 'utf8'), 'UNRELATED')
  const fakeHome = join(dir, 'home')
  mkdirSync(join(fakeHome, '.codex'), { recursive: true })
  assert.deepEqual(defaultSkillTargetDirs(fakeHome), [join(fakeHome, '.agents', 'skills'), join(fakeHome, '.codex', 'skills')])
  mkdirSync(join(fakeHome, '.claude'), { recursive: true })
  assert.deepEqual(defaultSkillTargetDirs(fakeHome), [join(fakeHome, '.agents', 'skills'), join(fakeHome, '.codex', 'skills'), join(fakeHome, '.claude', 'skills')])
})
