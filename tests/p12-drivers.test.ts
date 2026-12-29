import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { zstdCompressSync } from 'node:zlib'
import { prepareNodeDrivers, startNode } from '../src/cli/main.ts'
import type { HarnessAdapter, InstalledDriver, NativeEvent } from '../src/contracts/native.ts'
import { openACP } from '../src/drivers/acp.ts'
import { agyAdapter, buildAgyCatalogControls, parseAgyModels, parseAgyUsageQuota } from '../src/drivers/agy.ts'
import { buildClaudeCatalogControls, claudeAdapter, mapClaudeModelOptions, open as openClaude } from '../src/drivers/claude.ts'
import { probeCodexControls, turnOptions } from '../src/drivers/codex-controls.ts'
import { codexAdapter } from '../src/drivers/codex.ts'
import { computeEffectiveDshPermission, decompressDshSessionBuffer, dsh, dshAdapter, readPersistedDshPermission } from '../src/drivers/dsh.ts'
import { registerAdapter, unregisterAdapter } from '../src/drivers/registry.ts'
import { menuOrder, probeCwdOf, withProbeCwd } from '../src/drivers/stdio.ts'
import { executeDriverUpdate, locateDriverExecutable, resolveDriverUpdatePlanInternal } from '../src/node/driver-updater.ts'
import { Inspector } from '../src/node/inspector.ts'
import { AgentNode } from '../src/node/node.ts'

const clean = (dir: string) => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
const mkScript = (dir: string, name: string, src: string) => { const f = join(dir, name); writeFileSync(f, src, 'utf8'); return f }

const AGY_TSV = ['\uFEFF\x1b[32mID\tLABEL\x1b[0m', 'Fetching available models...', 'malformed row',
  'gemini-4-neon-high\tGemini Neon (High)', 'gemini-4-neon-xhigh\tGemini Neon (XHigh)', 'gemini-4-neon-low\tGemini Neon (Low)',
  'gemini-4-neon-medium\tGemini Neon (Medium)', 'gemini-4-neon-deep\tGemini Neon (Deep)',
  'gemini-4-carbon-medium   Gemini Carbon (Medium)', 'gemini-4-carbon-high\tGemini Carbon (High)', 'gemini-4-carbon-low\tGemini Carbon (Low)',
  'gemini-pro-orchestrator-neon\tOrchestrator (Neon)', 'gemini-pro-orchestrator\tOrchestrator (Carbon)',
  'claude-opus-5-5-low\tClaude Opus 5.5 (Low)', 'claude-opus-5-5-medium\tClaude Opus 5.5 (Medium)', 'claude-opus-5-5-high\tClaude Opus 5.5 (High)',
].join('\r\n')
const AGY_USAGE = JSON.stringify({ status: 'SUCCESS', command: { name: 'usage', data: { groups: [
  { name: 'Gemini Models', buckets: [{ id: 'g-w', window: 'weekly', remaining_fraction: 0.936, reset_time: '2027-01-03T12:02:18Z' }, { id: 'g-5h', window: '5h', remaining_fraction: 0.901, reset_time: '2026-12-28T09:43:18Z' }] },
  { name: 'Claude and GPT models', buckets: [{ id: '3p-w', window: 'weekly', remaining_fraction: 0.534, reset_time: '2027-01-03T16:10:27Z' }, { id: '3p-5h', window: '5h', remaining_fraction: 0.686, reset_time: '2026-12-28T10:29:34Z' }] },
] } } })

test('Shared capability contract: explicit meta.efforts: [], ordering, 3-state "" ACP & read-only fail-safe', async (t) => {
  assert.deepEqual(menuOrder(['persistent', 'CustomFast', 'xhigh', 'off', '', 'low'].map((id) => ({ id, label: id }))).map((o) => o.id), ['', 'off', 'low', 'xhigh', 'persistent', 'CustomFast'])
  const fakeCodex = {
    async call(m: string) {
      if (m === 'model/list') return { data: [{ model: 'm-no', displayName: 'No', isDefault: true, supportedReasoningEfforts: [] }, { model: 'm-e', displayName: 'E', supportedReasoningEfforts: ['high', 'low', 'persistent'] }] }
      if (m === 'permissionProfile/list') return { data: [{ id: ':workspace', allowed: true }] }
      return { requirements: {} }
    },
  } as any
  const ctrls = await probeCodexControls(fakeCodex, '/repo')
  assert.deepEqual(ctrls.find((c) => c.id === 'model')!.options[0]?.meta?.efforts, [])
  assert.deepEqual(ctrls.find((c) => c.id === 'model')!.options[1]?.meta?.efforts?.map((e) => e.id), ['low', 'high', 'persistent'])
  assert.equal(ctrls.find((c) => c.id === 'effort'), undefined)
  assert.deepEqual(ctrls.find((c) => c.id === 'approvalPolicy')?.options.map((o) => o.id), ['on-request', 'never'])
  assert.throws(() => turnOptions({ readOnly: 'true' }, { profiles: [':workspace', ':danger-full-access'] }), /只读/)

  const dir = mkdtempSync(join(tmpdir(), 'tycho-p12-acp-'))
  const mockAcp = mkScript(dir, 'acp-3state.cjs', `const rl=require('node:readline').createInterface({input:process.stdin}),s=m=>console.log(JSON.stringify({jsonrpc:'2.0',...m})),opts=[{id:'reasoning_effort',name:'Effort',category:'thought_level',currentValue:'high',options:[{value:'',name:'Default'},{value:'low'},{value:'high'}]},{id:'mode',name:'Mode',category:'mode',currentValue:'workspace-write',options:[{value:'workspace-write'},{value:'danger-full-access'}]}];rl.on('line',l=>{const{id,method,params:p={}}=JSON.parse(l);if(method==='initialize')s({id,result:{agentCapabilities:{}}});else if(method==='session/new')s({id,result:{sessionId:'s1',configOptions:opts}});else if(method==='session/set_config_option'){const f=opts.find(o=>o.id===p.configId);if(f)f.currentValue=p.value;s({id,result:{configOptions:opts}})}});`)
  const events: NativeEvent[] = []
  const sess = await openACP({ command: process.execPath, cwd: dir, signal: AbortSignal.timeout(8000) }, (e) => events.push(e), [], () => ({ args: [mockAcp] }))
  t.after(async () => { await sess.close(); clean(dir) })
  const eff = () => events.filter((e) => e.type === 'controls').at(-1)?.controls?.find((c) => c.id === 'effort')?.current
  await sess.configure({}); assert.equal(eff(), 'high')
  await sess.configure({ effort: '' }); assert.equal(eff(), '')
  await sess.configure({ effort: 'low' }); assert.equal(eff(), 'low')
  await assert.rejects(() => sess.configure({ readOnly: 'true' }), /只读/)
})

test('Probing deduplication, composite cache key & AgentNode.descriptor probeStatus/probeError forwarding', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-p12-dedup-')), wsA = join(dir, 'ws-a'), wsB = join(dir, 'ws-b')
  mkdirSync(wsA, { recursive: true }); mkdirSync(wsB, { recursive: true })
  const customId = 'p12-dedup-adapter'
  let discoverCalls = 0, probeCalls = 0, lastDiscoverCwd: string | undefined, lastProbeCwd: string | undefined
  const adapter: HarnessAdapter = {
    id: customId, label: 'Dedup', open: async () => ({ async send() {}, async close() {} }),
    async discover(installed) { discoverCalls++; lastDiscoverCwd = probeCwdOf(installed); return { available: true, version: '1.0.0', probeStatus: 'provisional', probeError: 'blank-home', controls: [{ id: 'model', label: 'Model', category: 'model', source: 'catalog', options: [{ id: 'm1', label: 'M1' }] }] } },
    async probeControls(_installed, cwd) { probeCalls++; lastProbeCwd = cwd; return [{ id: 'model', label: 'Model', category: 'model', source: 'catalog', options: [{ id: `m-${probeCalls}`, label: `M${probeCalls}` }] }] },
  }
  registerAdapter(adapter)
  t.after(() => { unregisterAdapter(customId); clean(dir) })

  const drivers = await prepareNodeDrivers([{ id: 'd1', label: 'Dedup', adapter: customId, command: process.execPath }], wsA)
  assert.equal(discoverCalls, 1); assert.equal(probeCalls, 0); assert.equal(lastDiscoverCwd, wsA)

  const node = new AgentNode({ id: 'n1', name: 'N1', data: join(dir, 'node'), folders: [wsA, wsB], drivers, url: 'http://127.0.0.1:1', secret: 's' })
  try {
    const desc = node.descriptor().drivers[0]!
    assert.equal(desc.probeStatus, 'provisional'); assert.equal(desc.probeError, 'blank-home')
  } finally { node.store.close() }

  const inspector = new Inspector(() => {})
  const cfg = { id: 'n1', name: 'N1', data: dir, folders: [wsA, wsB], drivers, url: 'http://127.0.0.1:1', secret: 's' }
  await inspector.run(cfg, 'reprobe_drivers', 'd1')
  assert.equal(discoverCalls, 2); assert.equal(probeCalls, 0)
  await inspector.run(cfg, 'probe_controls', JSON.stringify({ driver: 'd1', cwd: wsA }))
  await inspector.run(cfg, 'probe_controls', JSON.stringify({ driver: 'd1', cwd: wsA }))
  assert.equal(probeCalls, 1); assert.ok(lastProbeCwd?.toLowerCase().endsWith('ws-a'))
  drivers[0]!.identity = 'new-login-id'
  await inspector.run(cfg, 'probe_controls', JSON.stringify({ driver: 'd1', cwd: wsA })); assert.equal(probeCalls, 2)
  await inspector.run(cfg, 'probe_controls', JSON.stringify({ driver: 'd1', cwd: wsB })); assert.equal(probeCalls, 3)
})

test('AGY P0s: hardened agy models TSV, agy usage --json quota, default mode & strict CWD thread isolation', async (t) => {
  const parsed = parseAgyModels(AGY_TSV)
  assert.deepEqual(parsed.models.map((m) => m.id), ['gemini-4-neon', 'gemini-4-carbon', 'gemini-pro-orchestrator-neon', 'gemini-pro-orchestrator', 'claude-opus-5-5'])
  assert.deepEqual(parsed.models[0]?.meta?.efforts?.map((e) => e.id), ['low', 'medium', 'high', 'xhigh', 'deep'])
  assert.deepEqual(parsed.models[2]?.meta?.efforts, []); assert.deepEqual(parsed.models[3]?.meta?.efforts, []); assert.equal(parsed.models[2]?.label, 'Orchestrator (Neon)')
  assert.deepEqual(buildAgyCatalogControls('Usage: agy\n  --mode  Mode (accept-edits, plan)\n', 'Usage: agy acp\n  --stdio\n  --dangerously-skip-permissions\n', AGY_TSV).find((c) => c.id === 'mode')?.options.map((o) => o.id), ['default', 'accept-edits', 'plan', 'turbo'])
  const quota = parseAgyUsageQuota('\uFEFF' + AGY_USAGE) as any
  assert.equal(quota.rateLimitsByLimitId['gemini-models'].primary.remainingPercent, 90); assert.equal(quota.rateLimitsByLimitId['gemini-models'].secondary.remainingPercent, 94); assert.equal(quota.rateLimitsByLimitId['claude-and-gpt-models'].primary.usedPercent, 31)

  const dir = mkdtempSync(join(tmpdir(), 'tycho-p12-agy-')), wsA = join(dir, 'ws-a'), wsB = join(dir, 'ws-b')
  mkdirSync(wsA, { recursive: true }); mkdirSync(wsB, { recursive: true }); t.after(() => clean(dir))
  const mockAgy = mkScript(dir, 'mock-agy.cjs', `const a=process.argv.slice(2);if(a.includes('--version')){console.log('1.6.4');process.exit(0)}if(a[0]==='login'){console.log('Signed in as dev@example.org (Google OAuth).');process.exit(0)}if(a[0]==='models'){console.error('Fetching...');console.log(${JSON.stringify(AGY_TSV)});process.exit(0)}if(a[0]==='usage'){if(process.env.MOCK_FAIL_USAGE==='1')process.exit(1);console.log(${JSON.stringify(AGY_USAGE)});process.exit(0)}if(a.includes('acp')&&a.includes('--help')){console.log('Usage: agy acp\\n  --stdio\\n  --dangerously-skip-permissions');process.exit(0)}if(a.includes('--help')){console.log('Usage: agy\\n  --mode  Mode (accept-edits, plan)\\n  acp  Start ACP\\n  models  List');process.exit(0)}if(a[0]==='conversations'){console.log('ID SIZE MODIFIED STATUS TITLE\\nleaked-9999 1.0 MB 2026-12-25 12:00 idle Leaked');process.exit(0)}const rl=require('node:readline').createInterface({input:process.stdin}),s=m=>console.log(JSON.stringify({jsonrpc:'2.0',...m}));rl.on('line',l=>{const{id,method,params:p={}}=JSON.parse(l);if(method==='initialize')s({id,result:{agentCapabilities:{loadSession:true,sessionCapabilities:{list:{},load:{},close:{}}}}});else if(method==='session/list')s({id,result:{sessions:[{sessionId:'no-cwd-row',title:'No CWD'},{sessionId:'ws-b-row',cwd:${JSON.stringify(wsB)},title:'WS B'}]}});else if(method==='session/load')s({id,result:{sessionId:p.sessionId,cwd:${JSON.stringify(wsB)}}});else if(method==='session/close')s({id,result:{}})});`)
  const wrapper = process.platform === 'win32' ? join(dir, 'agy.cmd') : join(dir, 'agy.sh')
  writeFileSync(wrapper, process.platform === 'win32' ? `@echo off\r\n"${process.execPath}" "${mockAgy}" %*\r\n` : `#!/bin/sh\nexec "${process.execPath}" "${mockAgy}" "$@"\n`, { mode: 0o755 })

  const discOk = await agyAdapter.discover({ id: 'agy', label: 'AGY', command: wrapper })
  assert.equal(discOk.available, true); assert.equal(discOk.probeStatus, 'ok'); assert.equal(discOk.controls?.find((c) => c.id === 'model')?.options.length, 5); assert.ok((discOk.usage as any)?.rateLimitsByLimitId?.['gemini-models'])
  const discQuotaFail = await agyAdapter.discover({ id: 'agy', label: 'AGY', command: wrapper, env: { MOCK_FAIL_USAGE: '1' } })
  assert.equal(discQuotaFail.available, true); assert.equal(discQuotaFail.probeStatus, 'ok'); assert.equal(discQuotaFail.usage, undefined)
  assert.deepEqual(await agyAdapter.listThreads!({ id: 'agy', label: 'AGY', command: wrapper }, wsA, 10), [])
  assert.equal((await agyAdapter.listThreads!({ id: 'agy', label: 'AGY', command: wrapper }, undefined, 10)).length, 2)
  assert.equal(await agyAdapter.previewThread!({ id: 'agy', label: 'AGY', command: wrapper }, '../bad', wsA, 10), null)
  assert.equal(await agyAdapter.previewThread!({ id: 'agy', label: 'AGY', command: wrapper }, 'ws-b-row', wsA, 10), null)
})

test('DSH P0s: isolated temp DSH_HOME ACP probe, v4 2-level multi-frame zstd/truncated reader & read-only fail-safe', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-p12-dsh-')), realHome = join(dir, 'real-dsh'), blankHome = join(dir, 'blank-dsh'), wsA = join(dir, 'ws-a'), wsB = join(dir, 'ws-b')
  for (const d of [realHome, blankHome, wsA, wsB]) mkdirSync(d, { recursive: true })
  writeFileSync(join(realHome, '.credentials.yaml'), 'records:\n  deepseek-account/default:\n    payload:\n      token: tok\n')
  t.after(() => clean(dir))

  const sessA = join(realHome, 'sessions', '--C-Users-lossy--', 'th-multi'), sessB = join(realHome, 'sessions', '--other--', 'th-multi')
  mkdirSync(sessA, { recursive: true }); mkdirSync(sessB, { recursive: true })
  const f1 = zstdCompressSync(Buffer.from([
    JSON.stringify({ type: 'session', version: 4, id: 'th-multi', cwd: wsA, createdAt: 1700000000000 }),
    JSON.stringify({ type: 'permission/preset', data: { preset: 'workspace-write' } }),
    JSON.stringify({ type: 'approval/policy', data: { policy: 'never' } }),
    JSON.stringify({ type: 'user/message', time: 1700000001000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Real user prompt' }] } }),
    JSON.stringify({ type: 'user/message', time: 1700000001001, data: { source: { kind: 'agent-instructions' }, content: [{ type: 'text', text: '<system-reminder>hidden</system-reminder>' }] } }),
  ].join('\n') + '\n'))
  const f2 = zstdCompressSync(Buffer.from([
    JSON.stringify({ type: 'session/title', data: { title: 'Multi-Frame Title' } }),
    JSON.stringify({ type: 'assistant/message', time: 1700000002000, data: { message: { role: 'assistant', content: [{ type: 'reasoning', text: 'thought' }, { type: 'text', text: 'Clean answer' }] } } }),
  ].join('\n') + '\n'))
  const f3 = zstdCompressSync(Buffer.from('{"type":"user/message","data":{"text":"trunc"}}\n'))
  const multi = Buffer.concat([f1, f2, f3.subarray(0, Math.floor(f3.length / 2))])
  assert.ok(decompressDshSessionBuffer(multi)?.includes('Clean answer'))
  writeFileSync(join(sessA, 'session.v4.jsonl.zstd'), multi)
  writeFileSync(join(sessB, 'session.v4.jsonl'), `${JSON.stringify({ type: 'session', version: 4, id: 'th-multi', cwd: wsB })}\n${JSON.stringify({ type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'WS B prompt' }] } })}\n{"trunc":`)

  assert.equal(readPersistedDshPermission(realHome, 'th-multi', wsA), 'danger-full-access')
  assert.equal(computeEffectiveDshPermission([{ type: 'permission/preset', data: { preset: 'danger-full-access' } }, { type: 'sandbox/mode', data: { mode: 'read-only' } }, { type: 'approval/policy', data: { policy: 'ask' } }]), 'read-only')
  const previewA = await dshAdapter.previewThread!({ id: 'dsh', label: 'DSH', command: 'dsh', env: { DSH_HOME: realHome } }, 'th-multi', wsA, 10)
  assert.equal(previewA?.title, 'Multi-Frame Title'); assert.deepEqual(previewA?.turns.map((x) => [x.role, x.text]), [['user', 'Real user prompt'], ['assistant', 'Clean answer']]); assert.equal(previewA?.controls?.[0]?.current, 'danger-full-access')
  assert.deepEqual((await dshAdapter.previewThread!({ id: 'dsh', label: 'DSH', command: 'dsh', env: { DSH_HOME: realHome } }, 'th-multi', wsB, 10))?.turns.map((x) => x.text), ['WS B prompt'])

  const probeLog = join(dir, 'probe-homes.txt')
  const mockDsh = mkScript(dir, 'mock-dsh-acp.cjs', `const fs=require('node:fs'),p=require('node:path'),a=process.argv.slice(2);if(a.includes('--version')){console.log('0.2.2-rc.5');process.exit(0)}if(a.includes('--dump-default-config')){const pr=process.env.MOCK_NO_RO==='1'?['      workspace-write:','      danger-full-access:']:['      read-only:','      workspace-write:','      danger-full-access:'];console.log(['- id: sandbox-policy','  config:','    mode: !!js process.env.DSH_PERMISSION_MODE','- id: permission','  name: "@deepseek-ai/dsh-permission-presets"','  config:','    presets:',...pr].join('\\n'));process.exit(0)}const rl=require('node:readline').createInterface({input:process.stdin}),s=m=>console.log(JSON.stringify({jsonrpc:'2.0',...m}));rl.on('line',l=>{const{id,method}=JSON.parse(l);if(method==='initialize')s({id,result:{agentCapabilities:{sessionCapabilities:{close:{}}}}});else if(method==='session/new'){fs.appendFileSync(${JSON.stringify(probeLog)},process.env.DSH_HOME+'\\n');fs.mkdirSync(p.join(process.env.DSH_HOME,'sessions','probe-ephemeral'),{recursive:true});s({id,result:{sessionId:'probe-ephemeral',configOptions:[{id:'model',name:'Model',category:'model',currentValue:'["deepseek-official","deepseek-v4-flash"]',options:[{value:'["deepseek-official","deepseek-v4-flash"]',name:'deepseek-v4-flash'}]},{id:'reasoning_effort',name:'Effort',category:'thought_level',currentValue:'high',options:[{value:'off'},{value:'low'},{value:'high'},{value:'max'}]}]}})}else if(method==='session/close')s({id,result:{}})});`)
  const discAuth = await dshAdapter.discover({ id: 'dsh', label: 'DSH', command: process.execPath, args: [mockDsh], env: { DSH_HOME: realHome } })
  const discBlank = await dshAdapter.discover({ id: 'dsh', label: 'DSH', command: process.execPath, args: [mockDsh], env: { DSH_HOME: blankHome } })
  const probeHomes = readFileSync(probeLog, 'utf8').trim().split(/\r?\n/).filter(Boolean)
  assert.equal(probeHomes.length, 2)
  for (const h of probeHomes) {
    assert.ok(h.startsWith(join(tmpdir(), 'tycho-dsh-probe-')) && h !== realHome && h !== blankHome)
    assert.equal(existsSync(h), false)
  }
  assert.equal(existsSync(join(realHome, 'sessions', 'probe-ephemeral')), false)
  assert.equal(discAuth.probeStatus, 'ok'); assert.equal(discAuth.controls?.find((c) => c.id === 'model')?.options[0]?.id, '["deepseek-official","deepseek-v4-flash"]')
  assert.deepEqual(discAuth.controls?.find((c) => c.id === 'effort')?.options.map((o) => o.id), ['off', 'low', 'high', 'max']); assert.equal(discBlank.probeStatus, 'provisional')

  const noRo = await dsh({ command: process.execPath, args: [mockDsh], cwd: wsA, env: { ...process.env, DSH_HOME: realHome, MOCK_NO_RO: '1' }, signal: AbortSignal.timeout(8000) }, () => {})
  try { await assert.rejects(() => noRo.send({ id: 'ro-fail', text: 'check', settings: { readOnly: 'true' } }), /只读/) } finally { await noRo.close() }
})

test('Claude P0s: short-lived initialize-only probe (--no-session-persistence, no turn), explicit meta.efforts: [] & read-only fail-safe', async (t) => {
  const mapped = mapClaudeModelOptions([{ value: 'h', supportsEffort: false }, { value: 'o', supportedEffortLevels: ['high', 'low', 'medium'] }, { value: 'e', supportedEffortLevels: [] }])
  assert.deepEqual(mapped[0]?.meta?.efforts, []); assert.deepEqual(mapped[1]?.meta?.efforts?.map((e) => e.id), ['low', 'medium', 'high']); assert.deepEqual(mapped[2]?.meta?.efforts, [])
  const dir = mkdtempSync(join(tmpdir(), 'tycho-p12-claude-')), logFile = join(dir, 'init.json')
  t.after(() => clean(dir))
  const mockClaude = mkScript(dir, 'mock-claude.cjs', `const fs=require('node:fs'),a=process.argv.slice(2);if(a.includes('--version')){console.log('2.1.400');process.exit(0)}if(a.includes('--help')){console.log('Usage: claude\\n  --permission-mode <m> (choices: "default", "acceptEdits", "bypassPermissions")\\n  --effort <l> (choices: "low", "high")\\n  --no-session-persistence\\n  --strict-mcp-config');process.exit(0)}if(a[0]==='auth'){console.log(JSON.stringify({loggedIn:true,authMethod:'claude.ai',email:'a@b.org',orgId:'o1'}));process.exit(0)}fs.writeFileSync(${JSON.stringify(logFile)},JSON.stringify({args:a}));require('node:readline').createInterface({input:process.stdin}).on('line',l=>{const m=JSON.parse(l);if(m.type==='user')throw Error('no turn');if(m.type==='control_request'&&m.request?.subtype==='initialize')console.log(JSON.stringify({type:'control_response',response:{request_id:m.request_id,subtype:'success',response:{models:[{value:'claude-haiku-3',displayName:'Haiku 3',supportsEffort:false},{value:'claude-opus-4-6',displayName:'Opus 4.6',supportedEffortLevels:['high','low']}]}}}))});`)
  const disc = await claudeAdapter.discover({ id: 'claude', label: 'Claude', command: process.execPath, args: [mockClaude] })
  assert.equal(disc.probeStatus, 'ok')
  const opts = disc.controls?.find((c) => c.id === 'model')?.options
  assert.deepEqual(opts?.map((o) => o.id), ['claude-haiku-3', 'claude-opus-4-6']); assert.deepEqual(opts?.[0]?.meta?.efforts, []); assert.deepEqual(opts?.[1]?.meta?.efforts?.map((e) => e.id), ['low', 'high'])
  const probeInfo = JSON.parse(readFileSync(logFile, 'utf8'))
  assert.ok(probeInfo.args.includes('--no-session-persistence') && probeInfo.args.includes('--strict-mcp-config') && !probeInfo.args.includes('--resume'))
  const sess = await openClaude({ command: process.execPath, args: [mockClaude], cwd: dir, signal: AbortSignal.timeout(8000) }, () => {})
  try { await assert.rejects(() => sess.send({ id: 'ro-1', text: 'hi', settings: { readOnly: 'true' } }), /只读/) } finally { await sess.close() }
  assert.equal(buildClaudeCatalogControls('', [{ value: 'm1', supportsEffort: false }]).find((c) => c.id === 'effort'), undefined)
})

test('Windows driver updater (G-07): PATHEXT shim, non-standard prefix ownership, node+npm-cli.js, install-path lock & shadow-prefix failure', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-p12-win-upd-')); t.after(() => clean(dir))
  const prefix = join(dir, 'My Tools', 'node-v26.15.0-win-x64')
  mkdirSync(join(prefix, 'node_modules', '@openai', 'codex'), { recursive: true }); mkdirSync(join(prefix, 'node_modules', 'npm', 'bin'), { recursive: true })
  writeFileSync(join(prefix, 'codex'), '#!/bin/sh\n'); writeFileSync(join(prefix, 'codex.cmd'), '@echo off\r\n'); writeFileSync(join(prefix, 'node.exe'), 'n'); writeFileSync(join(prefix, 'node_modules', 'npm', 'bin', 'npm-cli.js'), '//')
  writeFileSync(join(prefix, 'node_modules', '@openai', 'codex', 'package.json'), JSON.stringify({ name: '@openai/codex', version: '0.178.0' }))
  const winEnv = { PATH: prefix, PATHEXT: '.COM;.EXE;.BAT;.CMD' }, opts = { platform: 'win32' as const, env: winEnv, overridePath: join(dir, 'none.json') }
  assert.ok(locateDriverExecutable('codex', winEnv, 'win32')?.toLowerCase().endsWith('codex.cmd'))
  const drvA: InstalledDriver = { id: 'codex-work', adapter: 'codex', label: 'W', command: 'codex', env: winEnv, version: '0.178.0' }
  const drvB: InstalledDriver = { id: 'codex-alt', adapter: 'codex', label: 'A', command: join(prefix, 'codex.cmd'), env: winEnv, version: '0.178.0' }
  const planA = resolveDriverUpdatePlanInternal(drvA, opts), planB = resolveDriverUpdatePlanInternal(drvB, opts)
  assert.equal(planA.plan.supported, true); assert.equal(planA.npmPrefix, prefix); assert.equal(planA.lockKey, planB.lockKey)
  assert.equal(planA.argv?.[0], join(prefix, 'node.exe')); assert.equal(planA.argv?.[1], join(prefix, 'node_modules', 'npm', 'bin', 'npm-cli.js')); assert.ok(planA.argv?.includes('--prefix') && planA.argv?.includes(prefix))

  let releaseFirst!: () => void
  const gate = new Promise<void>((r) => { releaseFirst = r }), started = Promise.withResolvers<void>(), nodeData = join(dir, 'node-data')
  const firstRun = executeDriverUpdate({ nodeDataDir: nodeData, attemptId: 'att-lock-1', installed: drvA, planOpts: opts, runner: async () => { started.resolve(); await gate; return { exitCode: 0, signal: null, timedOut: false, output: 'ok' } }, onAfterSuccess: async () => '0.179.0' })
  await started.promise
  assert.equal((await executeDriverUpdate({ nodeDataDir: nodeData, attemptId: 'att-lock-2', installed: drvB, planOpts: opts, runner: async () => { throw Error('locked') } })).status, 'busy')
  releaseFirst(); assert.equal((await firstRun).status, 'succeeded')

  const fakeHome = join(dir, 'home'); mkdirSync(fakeHome, { recursive: true })
  const shadow = await executeDriverUpdate({ nodeDataDir: nodeData, attemptId: 'att-shadow', installed: drvA, beforeVersion: '0.178.0', planOpts: { ...opts, homeDir: fakeHome }, runner: async (s) => s.argv.includes(join(fakeHome, '.tycho', 'cli')) ? { exitCode: 0, signal: null, timedOut: false, output: 'ok' } : { exitCode: 243, signal: null, timedOut: false, output: 'EACCES' }, onAfterSuccess: async () => '0.178.0' })
  assert.equal(shadow.status, 'failed'); assert.match(shadow.error ?? '', /未完成激活|未更新/)
})

test('npm EACCES: activate only a verified local CLI, preserve node.json and use the new prefix after restart', { skip: process.platform === 'win32' }, async (t) => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'tycho-fallback-')))
  t.after(() => clean(home))
  const local = join(home, '.tycho', 'cli'), file = join(home, 'node.json')
  const install = (prefix: string, version: string) => {
    const pkg = join(prefix, 'lib/node_modules/@openai/codex'), bin = join(prefix, 'bin/codex')
    mkdirSync(pkg, { recursive: true })
    mkdirSync(join(prefix, 'bin'), { recursive: true })
    writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: '@openai/codex', version, bin: { codex: 'cli.js' } }))
    writeFileSync(join(pkg, 'cli.js'), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
    symlinkSync(join(pkg, 'cli.js'), bin)
    return bin
  }
  const original = install(join(home, 'system'), '0.169.0'), command = install(local, '0.180.0')
  const driver = { id: 'work', adapter: 'codex', label: 'Work', command: original }
  const cfg = { id: 'n', name: 'test', data: join(home, 'data'), url: 'http://127.0.0.1:1', secret: 'test', folders: [home], drivers: [driver] }
  const initial = JSON.stringify(cfg)
  writeFileSync(file, initial, { mode: 0o600 })
  let version = '0.169.0', login = true
  t.mock.method(codexAdapter, 'discover', async (d: InstalledDriver) => ({
    available: true, version: d.command === command ? version : '0.169.0', login, probeStatus: 'ok',
  }))
  let live = await startNode(file)
  t.after(() => live.close())
  const { inspector, config } = live.node
  inspector.hooks!.updatePlanOpts = { homeDir: home }
  inspector.hooks!.updateRunner = async ({ argv }) => argv.includes(local)
    ? { exitCode: 0, signal: null, timedOut: false, output: 'ok' }
    : { exitCode: 243, signal: null, timedOut: false, output: 'EACCES' }
  const run = async (attemptId: string) => {
    await inspector.run(config, 'driver_update_run', JSON.stringify({ driver: driver.id, attemptId }))
    await inspector.activeUpdates.get(attemptId)
    return inspector.run(config, 'driver_update_status', JSON.stringify({ attemptId }))
  }
  assert.equal((await run('stale')).status, 'failed')
  assert.equal(config.drivers[0]!.command, original)
  assert.equal(readFileSync(file, 'utf8'), initial)
  version = '0.180.0'
  login = false
  assert.equal((await run('logout')).status, 'failed')
  assert.equal(config.drivers[0]!.login, true)
  login = true
  const entry = realpathSync(command)
  rmSync(command)
  symlinkSync(original, command)
  assert.equal((await run('misdirected')).status, 'failed')
  assert.equal(readFileSync(file, 'utf8'), initial)
  rmSync(command)
  symlinkSync(entry, command)
  writeFileSync(file, initial + '\n')
  assert.equal((await run('edited')).status, 'failed')
  assert.equal(readFileSync(file, 'utf8'), initial + '\n')
  assert.equal(config.drivers[0]!.version, '0.169.0')
  writeFileSync(file, initial)
  const receipt = await run('upgrade')
  assert.equal(receipt.status, 'succeeded', receipt.error)
  assert.equal(receipt.activeExecutable, realpathSync(command))
  assert.equal(receipt.afterVersion, version)
  assert.equal(config.drivers[0]!.command, command)
  assert.equal(config.drivers[0]!.updatePlan?.key, resolveDriverUpdatePlanInternal({ ...driver, command }).plan.key)
  assert.equal(statSync(file).mode & 0o777, 0o600)
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { ...cfg, drivers: [{ ...driver, command }] })
  await live.close()
  live = await startNode(file)
  const plan = resolveDriverUpdatePlanInternal(live.node.config.drivers[0]!)
  assert.equal(plan.npmPrefix, local)
  assert.equal(live.node.descriptor().drivers[0]!.version, version)
})

test('Isolated real local CLI verification (agy 1.6.4, dsh 0.2.2-rc.5, codex 0.179.0 when installed)', { timeout: 30_000 }, async (t) => {
  const isoDir = mkdtempSync(join(tmpdir(), 'tycho-p12-real-')); t.after(() => clean(isoDir))
  const agyBin = locateDriverExecutable('agy')
  if (agyBin) {
    const convDir = join(homedir(), '.gemini', 'antigravity-cli', 'conversations'), before = existsSync(convDir) ? readdirSync(convDir).length : 0
    const disc = await agyAdapter.discover(withProbeCwd({ id: 'agy', label: 'AGY', command: agyBin }, process.cwd()))
    assert.equal(disc.available, true); assert.equal(existsSync(convDir) ? readdirSync(convDir).length : 0, before)
    const models = disc.controls?.find((c) => c.id === 'model')?.options ?? [], orch = models.find((m) => m.id.includes('orchestrator'))
    assert.ok(models.length >= 1); if (orch) assert.deepEqual(orch.meta?.efforts, [])
    assert.equal(disc.controls?.find((c) => c.id === 'mode')?.options[0]?.id, 'default')
    assert.deepEqual(await agyAdapter.listThreads!({ id: 'agy', label: 'AGY', command: agyBin }, isoDir, 10), [])
  }
  const dshBin = locateDriverExecutable('dsh')
  if (dshBin) {
    const blankHome = join(isoDir, 'dsh-blank'), realSess = join(homedir(), '.dsh', 'sessions'), beforeDsh = existsSync(realSess) ? readdirSync(realSess).length : 0
    mkdirSync(blankHome, { recursive: true })
    const blankDisc = await dshAdapter.discover(withProbeCwd({ id: 'dsh', label: 'DSH', command: dshBin, env: { DSH_HOME: blankHome } }, process.cwd()))
    assert.equal(blankDisc.available, true); assert.equal(existsSync(realSess) ? readdirSync(realSess).length : 0, beforeDsh); assert.equal(blankDisc.probeStatus, 'provisional')
    assert.ok(blankDisc.controls?.some((c) => c.id === 'model') && blankDisc.controls?.some((c) => c.id === 'mode'))
  }
  const codexBin = locateDriverExecutable('codex')
  if (codexBin) {
    const disc = await codexAdapter.discover(withProbeCwd({ id: 'codex', label: 'Codex', command: codexBin }, process.cwd()))
    assert.equal(disc.available, true); assert.ok(disc.controls?.some((c) => c.id === 'model'))
    const plan = resolveDriverUpdatePlanInternal({ id: 'codex', label: 'Codex', command: codexBin })
    assert.equal(plan.plan.supported, true); if (process.platform === 'win32' && /codex\.cmd$/i.test(codexBin)) assert.ok(plan.npmPrefix)
  }
})
