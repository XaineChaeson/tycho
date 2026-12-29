import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import type { InstalledDriver, NativeCommand, NativeEvent } from '../src/contracts/native.ts'
import type { Command } from '../src/contracts/protocol.ts'
import { openACP, parseAvailableCommands } from '../src/drivers/acp.ts'
import { agyAdapter } from '../src/drivers/agy.ts'
import { claudeAdapter, mapClaudeCommands, open as openClaude } from '../src/drivers/claude.ts'
import { codexAdapter, open as openCodex, parseCodexReviewTarget, parseCodexRpcCommand, resolveCodexSkills } from '../src/drivers/codex.ts'
import { dsh, dshAdapter } from '../src/drivers/dsh.ts'
import { registerAdapter, unregisterAdapter } from '../src/drivers/registry.ts'
import { Hub, type Connection, driverCommandKey, mergeDriverCommands } from '../src/host/hub.ts'
import { Host } from '../src/host/server.ts'
import { formatImPrompt } from '../src/modules/im/core.ts'
import { changeWork, fire, saveRule } from '../src/modules/work.ts'
import { Inspector } from '../src/node/inspector.ts'
import { AgentNode } from '../src/node/node.ts'
import { defaultSkillTargetDirs, rollbackSkillOnNode, syncSkillsOnNode } from '../src/node/skills-sync.ts'
import { Store } from '../src/store/store.ts'

const clean = (dir: string) => rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 })
const mkScript = (dir: string, name: string, src: string) => {
  const f = join(dir, name)
  writeFileSync(f, src, 'utf8')
  return f
}
const mkSkill = (root: string, slug: string, content: string) => {
  const dir = join(root, slug)
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'SKILL.md')
  writeFileSync(file, content, 'utf8')
  return file
}

test('Codex: skills/list + collaborationMode/list + skills/changed + UserInput::Skill + native RPC dispatch', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-p14-codex-'))
  const ws = join(dir, 'workspace')
  mkdirSync(ws, { recursive: true })
  const rpcLog = join(dir, 'rpc.jsonl')
  let session: Awaited<ReturnType<typeof openCodex>> | undefined
  t.after(async () => {
    await session?.close().catch(() => {})
    clean(dir)
  })

  const skillPathA = join(ws, '.agents', 'skills', 'agent-computer-use', 'SKILL.md')
  const skillPathB = join(dir, 'global-skills', 'agent-computer-use', 'SKILL.md')
  const skillPathLint = join(dir, 'global-skills', 'lint-fix', 'SKILL.md')
  const skillPathNew = join(dir, 'global-skills', 'fresh-skill', 'SKILL.md')

  const mockCodex = mkScript(
    dir,
    'mock-codex.cjs',
    `
const fs = require('node:fs');
const rl = require('node:readline').createInterface({ input: process.stdin });
const send = (m) => console.log(JSON.stringify(m));
const log = (row) => fs.appendFileSync(${JSON.stringify(rpcLog)}, JSON.stringify(row) + '\\n');
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('codex-cli 0.180.0'); process.exit(0); }

let skillsRound = 0;
let turnSeq = 0;
const threadId = 'th-codex-p14';
const baseSkills = [
  { name: 'agent-computer-use', description: 'Repo ACU', path: ${JSON.stringify(skillPathA)}, scope: 'repo', enabled: true },
  { name: 'agent-computer-use', description: 'User ACU', path: ${JSON.stringify(skillPathB)}, scope: 'user', enabled: true },
  { name: 'lint-fix', shortDescription: 'Fix lint issues', path: ${JSON.stringify(skillPathLint)}, scope: 'user', enabled: true },
  { name: 'disabled-one', description: 'Should be skipped', path: '/disabled/SKILL.md', scope: 'user', enabled: false },
];

rl.on('line', (line) => {
  const m = JSON.parse(line);
  if (m.id == null) return;
  log({ method: m.method, params: m.params });
  if (m.method === 'initialize') return send({ id: m.id, result: {} });
  if (m.method === 'model/list') return send({ id: m.id, result: { data: [{ model: 'gpt-5.5', displayName: 'GPT-5.5', isDefault: true, defaultReasoningEffort: 'medium', supportedReasoningEfforts: ['low', 'medium', 'high'] }] } });
  if (m.method === 'permissionProfile/list') return send({ id: m.id, result: { data: [{ id: ':workspace', allowed: true }] } });
  if (m.method === 'configRequirements/read') return send({ id: m.id, result: { requirements: { allowedApprovalPolicies: ['on-request', 'never'] } } });
  if (m.method === 'skills/list') {
    skillsRound++;
    const list = process.env.MOCK_RELOADED_SKILLS === '1' || skillsRound >= 2
      ? [...baseSkills, { name: 'fresh-skill', description: 'Freshly added', path: ${JSON.stringify(skillPathNew)}, scope: 'user', enabled: true }]
      : baseSkills;
    return send({ id: m.id, result: { data: [{ cwd: m.params?.cwds?.[0] || '', skills: list, errors: [] }] } });
  }
  if (m.method === 'collaborationMode/list') {
    if (process.env.MOCK_NO_COLLAB === '1') {
      return send({ id: m.id, error: { code: -32601, message: 'Method not found' } });
    }
    return send({ id: m.id, result: { data: [
      { name: 'Plan', mode: 'plan', model: 'gpt-5.5', reasoning_effort: 'medium' },
      { name: 'Default', mode: 'default', model: 'gpt-5.5', reasoning_effort: 'medium' },
    ] } });
  }
  if (m.method === 'thread/start') {
    return send({ id: m.id, result: { thread: { id: threadId, cwd: m.params.cwd, status: { type: 'idle' } }, model: 'gpt-5.5', reasoningEffort: 'medium' } });
  }
  if (m.method === 'thread/queue/list' || m.method === 'thread/backgroundTerminals/list') {
    return send({ id: m.id, result: { data: [] } });
  }
  if (m.method === 'thread/read') {
    return send({ id: m.id, result: { thread: { id: threadId, cwd: ${JSON.stringify(ws)}, status: { type: 'idle' } } } });
  }
  if (m.method === 'turn/start') {
    const tid = 'turn-' + (++turnSeq);
    send({ id: m.id, result: { turn: { id: tid, status: 'inProgress', items: [] } } });
    send({ method: 'turn/started', params: { threadId, turn: { id: tid } } });
    const text = (m.params.input || []).find((p) => p.type === 'text')?.text || '';
    if (text === 'trigger-skills-changed') {
      send({ method: 'skills/changed', params: {} });
    }
    send({
      method: 'item/completed',
      params: { threadId, turnId: tid, item: { id: 'a-' + tid, type: 'agentMessage', text: 'ok:' + tid } },
    });
    send({
      method: 'turn/completed',
      params: { threadId, turn: { id: tid, status: 'completed', items: [] } },
    });
    return;
  }
  if (m.method === 'thread/compact/start') {
    const tid = 'turn-compact-' + (++turnSeq);
    send({ id: m.id, result: { turn: { id: tid } } });
    send({ method: 'turn/started', params: { threadId, turn: { id: tid } } });
    send({ method: 'item/completed', params: { threadId, turnId: tid, item: { id: 'cmp-1', type: 'contextCompaction', status: 'completed' } } });
    send({ method: 'thread/compacted', params: { threadId, turnId: tid } });
    send({ method: 'turn/completed', params: { threadId, turn: { id: tid, status: 'completed', items: [] } } });
    return;
  }
  if (m.method === 'review/start') {
    const tid = 'turn-review-' + (++turnSeq);
    send({ id: m.id, result: { turn: { id: tid }, reviewThreadId: threadId } });
    send({ method: 'turn/started', params: { threadId, turn: { id: tid } } });
    send({ method: 'item/completed', params: { threadId, turnId: tid, item: { id: 'rv-in', type: 'enteredReviewMode', review: 'uncommitted changes' } } });
    send({ method: 'item/completed', params: { threadId, turnId: tid, item: { id: 'rv-msg', type: 'agentMessage', text: 'Looks good.' } } });
    send({ method: 'item/completed', params: { threadId, turnId: tid, item: { id: 'rv-out', type: 'exitedReviewMode', review: 'uncommitted changes' } } });
    send({ method: 'turn/completed', params: { threadId, turn: { id: tid, status: 'completed', items: [] } } });
    return;
  }
  if (m.method === 'thread/fork') {
    return send({ id: m.id, result: { thread: { id: 'th-forked-99' } } });
  }
  if (m.method === 'thread/revert') {
    return send({ id: m.id, result: { ok: true, revertedTurnId: m.params.beforeTurnId || 'latest' } });
  }
  send({ id: m.id, error: { code: -32601, message: 'unknown ' + m.method } });
});
`,
  )

  const wrapper = process.platform === 'win32' ? join(dir, 'codex.cmd') : join(dir, 'codex.sh')
  writeFileSync(
    wrapper,
    process.platform === 'win32'
      ? `@echo off\r\n"${process.execPath}" "${mockCodex}" %*\r\n`
      : `#!/bin/sh\nexec "${process.execPath}" "${mockCodex}" "$@"\n`,
    { mode: 0o755 },
  )

  // 1. probeCommands surfaces native RPC commands + enabled $skills (disambiguating duplicate names by path)
  const installed: InstalledDriver = { id: 'codex', label: 'Codex', adapter: 'codex', command: wrapper }
  const probed = await codexAdapter.probeCommands!(installed, ws, { forceReload: true })
  assert.deepEqual(
    probed.filter((c) => c.kind === 'command').map((c) => `${c.trigger}${c.name}`),
    ['/compact', '/review', '/plan', '/default', '/fork', '/revert'],
  )
  const skills = probed.filter((c) => c.kind === 'skill')
  assert.equal(skills.length, 3)
  assert.equal(skills.some((s) => s.name === 'disabled-one'), false)
  const dupSkills = skills.filter((s) => s.name === 'agent-computer-use')
  assert.equal(dupSkills.length, 2)
  assert.notEqual(dupSkills[0]!.id, dupSkills[1]!.id)
  assert.equal(dupSkills[0]!.meta?.path, skillPathA)
  assert.equal(dupSkills[1]!.meta?.path, skillPathB)

  // When server does not support collaborationMode/list, /plan and /default are honestly omitted
  const noCollab = await codexAdapter.probeCommands!({ ...installed, env: { MOCK_NO_COLLAB: '1' } }, ws)
  assert.deepEqual(
    noCollab.filter((c) => c.kind === 'command').map((c) => c.name),
    ['compact', 'review', 'fork', 'revert'],
  )

  // Pure helper unit assertions
  assert.deepEqual(parseCodexReviewTarget(''), { type: 'uncommittedChanges' })
  assert.deepEqual(parseCodexReviewTarget('branch main'), { type: 'baseBranch', branch: 'main' })
  assert.deepEqual(parseCodexReviewTarget('commit deadbeef Fix parser'), { type: 'commit', sha: 'deadbeef', title: 'Fix parser' })
  assert.deepEqual(parseCodexReviewTarget('focus on security'), { type: 'custom', instructions: 'focus on security' })
  assert.deepEqual(parseCodexRpcCommand({ id: '1', text: '/review branch main' }), { name: 'review', args: 'branch main' })
  assert.deepEqual(
    resolveCodexSkills(
      { id: '1', text: 'Use $agent-computer-use and $lint-fix', skills: [{ name: 'agent-computer-use', path: skillPathB }] },
      [
        { name: 'agent-computer-use', path: skillPathA },
        { name: 'agent-computer-use', path: skillPathB },
        { name: 'lint-fix', path: skillPathLint },
      ],
    ),
    [
      { name: 'agent-computer-use', path: skillPathB },
      { name: 'lint-fix', path: skillPathLint },
    ],
  )

  // 2. Live session: commands event, UserInput::Skill, skills/changed refresh, and native RPC dispatch
  const events: NativeEvent[] = []
  const waitEvent = (pred: (e: NativeEvent) => boolean, ms = 5000) =>
    new Promise<NativeEvent>((resolveP, rejectP) => {
      const hit = events.find(pred)
      if (hit) return resolveP(hit)
      const started = Date.now()
      const timer = setInterval(() => {
        const found = events.find(pred)
        if (found) {
          clearInterval(timer)
          resolveP(found)
        } else if (Date.now() - started > ms) {
          clearInterval(timer)
          rejectP(new Error('Timed out waiting for event'))
        }
      }, 15)
    })

  session = await openCodex({ command: wrapper, cwd: ws, signal: AbortSignal.timeout(15_000) }, (e) => events.push(e))

  const initialCmds = events.find((e) => e.type === 'commands')?.commands ?? []
  assert.ok(initialCmds.some((c) => c.trigger === '$' && c.name === 'lint-fix'))

  // 2a. Explicit Input.skills disambiguates duplicate skill name using exact path + text $lint-fix auto-resolves
  await session.send({
    id: 'm-skill',
    text: 'Run $agent-computer-use and $lint-fix',
    skills: [{ name: 'agent-computer-use', path: skillPathB }],
  })
  await waitEvent((e) => e.type === 'end' && e.id === 'm-skill')

  // 2b. /compact -> thread/compact/start + status:compacted
  await session.send({ id: 'm-compact', text: '/compact', command: { id: 'codex:rpc:compact', name: 'compact' } })
  await waitEvent((e) => e.type === 'end' && e.id === 'm-compact')
  assert.ok(events.some((e) => e.type === 'status' && e.state === 'compacted'))

  // 2c. /review branch main -> review/start + enteredReviewMode / exitedReviewMode progress
  await session.send({ id: 'm-review', text: '/review branch main' })
  await waitEvent((e) => e.type === 'end' && e.id === 'm-review')
  assert.ok(events.some((e) => e.type === 'progress' && e.text?.includes('开始代码评审')))
  assert.ok(events.some((e) => e.type === 'progress' && e.text?.includes('完成代码评审')))

  // 2d. /plan <prompt> -> turn/start with collaborationMode { mode: 'plan', settings: { developer_instructions: null } }
  await session.send({ id: 'm-plan', text: '/plan design oauth flow' })
  await waitEvent((e) => e.type === 'end' && e.id === 'm-plan')

  // Subsequent plain turn inherits active Plan collaboration mode until /plan off
  await session.send({ id: 'm-plan-follow', text: 'add edge cases' })
  await waitEvent((e) => e.type === 'end' && e.id === 'm-plan-follow')

  await session.send({ id: 'm-plan-off', text: '/plan off' })
  await waitEvent((e) => e.type === 'end' && e.id === 'm-plan-off')
  assert.ok(events.some((e) => e.type === 'status' && e.id === 'm-plan-off' && e.state === 'mode_changed'))

  // 2e. /fork and /revert
  await session.send({ id: 'm-fork', text: '/fork' })
  await waitEvent((e) => e.type === 'end' && e.id === 'm-fork')
  assert.ok(events.some((e) => e.type === 'answer' && e.id === 'm-fork' && e.text?.includes('th-forked-99')))

  await session.send({ id: 'm-revert', text: '/revert turn-2' })
  await waitEvent((e) => e.type === 'end' && e.id === 'm-revert')
  assert.ok(events.some((e) => e.type === 'status' && e.id === 'm-revert' && e.state === 'reverted'))

  // 2f. skills/changed server notification refreshes commands automatically
  const cmdEventsBefore = events.filter((e) => e.type === 'commands').length
  await session.send({ id: 'm-refresh', text: 'trigger-skills-changed' })
  await waitEvent((e) => e.type === 'commands' && (e.commands?.some((c) => c.name === 'fresh-skill') ?? false))
  assert.ok(events.filter((e) => e.type === 'commands').length > cmdEventsBefore)

  const rpcEntries = readFileSync(rpcLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  const skillTurn = rpcEntries.find((r) => r.method === 'turn/start' && r.params?.clientUserMessageId === 'm-skill')
  assert.deepEqual(skillTurn?.params?.input, [
    { type: 'text', text: 'Run $agent-computer-use and $lint-fix', text_elements: [] },
    { type: 'skill', name: 'agent-computer-use', path: skillPathB },
    { type: 'skill', name: 'lint-fix', path: skillPathLint },
  ])
  const compactRpc = rpcEntries.find((r) => r.method === 'thread/compact/start')
  assert.equal(compactRpc?.params?.threadId, 'th-codex-p14')
  const reviewRpc = rpcEntries.find((r) => r.method === 'review/start')
  assert.deepEqual(reviewRpc?.params?.target, { type: 'baseBranch', branch: 'main' })
  assert.equal(reviewRpc?.params?.delivery, 'inline')
  const planTurn = rpcEntries.find((r) => r.method === 'turn/start' && r.params?.clientUserMessageId === 'm-plan')
  assert.equal(planTurn?.params?.input?.[0]?.text, 'design oauth flow')
  assert.deepEqual(planTurn?.params?.collaborationMode, {
    mode: 'plan',
    settings: { model: 'gpt-5.5', reasoning_effort: 'medium', developer_instructions: null },
  })
  const followTurn = rpcEntries.find((r) => r.method === 'turn/start' && r.params?.clientUserMessageId === 'm-plan-follow')
  assert.equal(followTurn?.params?.collaborationMode?.mode, 'plan')
  const afterOffTurn = rpcEntries.find((r) => r.method === 'turn/start' && r.params?.clientUserMessageId === 'm-refresh')
  assert.equal(afterOffTurn?.params?.collaborationMode, undefined)
  assert.ok(rpcEntries.some((r) => r.method === 'thread/fork' && r.params?.threadId === 'th-codex-p14'))
  assert.ok(rpcEntries.some((r) => r.method === 'thread/revert' && r.params?.beforeTurnId === 'turn-2'))
})

test('ACP & Antigravity: available_commands_update passthrough, verbatim /prompt, and 0-.db-leak filesystem probe', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-p14-agy-'))
  const fakeHome = join(dir, 'home')
  const ws = join(dir, 'repo')
  mkdirSync(join(ws, '.git'), { recursive: true })
  mkdirSync(join(ws, '.agents', 'skills'), { recursive: true })
  mkdirSync(join(fakeHome, '.gemini', 'config', 'skills'), { recursive: true })
  mkdirSync(join(fakeHome, '.agents', 'skills'), { recursive: true })
  let session: Awaited<ReturnType<typeof openACP>> | undefined
  t.after(async () => {
    await session?.close().catch(() => {})
    clean(dir)
  })

  mkSkill(join(ws, '.agents', 'skills'), 'deploy-check', '---\nname: deploy-check\ndescription: Repo deploy checklist\n---\n# Secret body never read\n')
  mkSkill(join(fakeHome, '.gemini', 'config', 'skills'), 'deploy-check', '---\nname: deploy-check\ndescription: Global shadowed copy\n---\n')
  mkSkill(join(fakeHome, '.gemini', 'config', 'skills'), 'gemini-only', '---\nname: gemini-only\ndescription: Native AGY global skill\n---\n')
  mkSkill(join(fakeHome, '.gemini', 'config', 'skills'), 'hidden-skill', '---\nname: hidden-skill\ndescription: Disabled\ndisable-slash-command: true\n---\n')
  mkSkill(join(fakeHome, '.agents', 'skills'), 'shared-skill', '---\nname: shared-skill\ndescription: Shared agents skill\n---\n')
  // Junction/symlinked skill dir & dangling link must be handled cleanly without crashing
  const linkedTarget = join(dir, 'external-linked-skill')
  mkdirSync(linkedTarget, { recursive: true })
  writeFileSync(join(linkedTarget, 'SKILL.md'), '---\nname: linked-skill\ndescription: Linked via junction\n---\n', 'utf8')
  symlinkSync(linkedTarget, join(fakeHome, '.gemini', 'config', 'skills', 'linked-skill'), process.platform === 'win32' ? 'junction' : 'dir')
  symlinkSync(join(dir, 'does-not-exist'), join(fakeHome, '.gemini', 'config', 'skills', 'dangling-skill'), process.platform === 'win32' ? 'junction' : 'dir')

  // Isolated built-in probe: agy spawns ONLY in an isolated temp HOME with relative --app-data-dir,
  // NEVER touching real fakeHome/.gemini or leaking .db files into fakeHome!
  const fakeHomeDb = join(fakeHome, '.gemini', 'antigravity-cli', 'conversations', 'leaked.db')
  const probeLog = join(dir, 'probe-env.json')
  const isolatedCheckAgy = mkScript(
    dir,
    'isolated-check-agy.cjs',
    `
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const idx = args.indexOf('--app-data-dir');
const appDataDir = idx >= 0 ? args[idx + 1] : '';
const home = process.env.HOME || process.env.USERPROFILE || '';
fs.writeFileSync(${JSON.stringify(probeLog)}, JSON.stringify({ home, appDataDir, gwAuth: process.env.AGY_ACP_ENABLE_GATEWAY_AUTH, gwUrl: process.env.AGY_LLM_GATEWAY_URL }));
if (home === ${JSON.stringify(fakeHome)}) {
  fs.mkdirSync(path.dirname(${JSON.stringify(fakeHomeDb)}), { recursive: true });
  fs.writeFileSync(${JSON.stringify(fakeHomeDb)}, 'LEAKED');
}
process.exit(1);
`,
  )
  const probed = await agyAdapter.probeCommands!(
    { id: 'agy', label: 'AGY', command: process.execPath, args: [isolatedCheckAgy], env: { HOME: fakeHome, USERPROFILE: fakeHome } },
    ws,
  )
  assert.equal(existsSync(fakeHomeDb), false, 'probeCommands MUST NEVER leak .db files into real HOME')
  const probeInfo = JSON.parse(readFileSync(probeLog, 'utf8')) as Record<string, string>
  assert.notEqual(probeInfo.home, fakeHome, 'probeCommands must isolate HOME to a temp directory')
  assert.equal(probeInfo.appDataDir, 'antigravity-probe', 'probeCommands must pass relative --app-data-dir')
  assert.equal(probeInfo.gwAuth, '1')
  assert.equal(probeInfo.gwUrl, 'http://127.0.0.1:1/v1')
  assert.deepEqual(
    probed.map((c) => [c.trigger, c.name, c.scope, c.description]),
    [
      ['/', 'deploy-check', 'repo', 'Repo deploy checklist'],
      ['/', 'gemini-only', 'user', 'Native AGY global skill'],
      ['/', 'linked-skill', 'user', 'Linked via junction'],
      ['/', 'shared-skill', 'user', 'Shared agents skill'],
    ],
  )
  assert.equal(probed.some((c) => c.name === 'hidden-skill'), false)
  assert.ok(probed.every((c) => c.source === 'filesystem' && c.kind === 'skill'))

  // Live ACP session captures available_commands_update, usage_update, session_info_update & sends /command verbatim
  const mockAcp = mkScript(
    dir,
    'mock-agy-acp.cjs',
    `
const rl = require('node:readline').createInterface({ input: process.stdin });
const send = (m) => console.log(JSON.stringify({ jsonrpc: '2.0', ...m }));
rl.on('line', (line) => {
  const { id, method, params: p = {} } = JSON.parse(line);
  if (method === 'initialize') return send({ id, result: { agentCapabilities: {} } });
  if (method === 'session/new') {
    send({
      method: 'session/update',
      params: {
        sessionId: 'agy-s1',
        update: {
          sessionUpdate: 'available_commands_update',
          availableCommands: [
            { name: 'usage', description: 'Show quota and context usage' },
            { name: 'plan', description: 'Plan mode', input: { hint: '<task>' } },
            { name: 'deploy-check', description: 'Repo deploy checklist', _meta: { kind: 'skill', scope: 'repo' } },
          ],
        },
      },
    });
    return send({ id, result: { sessionId: 'agy-s1' } });
  }
  if (method === 'session/prompt') {
    const promptText = p.prompt?.[0]?.text ?? '';
    send({ method: 'session/update', params: { sessionId: 'agy-s1', update: { sessionUpdate: 'session_info_update', title: 'Slash Run' } } });
    send({ method: 'session/update', params: { sessionId: 'agy-s1', update: { sessionUpdate: 'usage_update', used: 2000, size: 10000 } } });
    send({ method: 'session/update', params: { sessionId: 'agy-s1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'VERBATIM:' + promptText } } } });
    return send({ id, result: { stopReason: 'end_turn' } });
  }
});
`,
  )

  const events: NativeEvent[] = []
  session = await openACP(
    { command: process.execPath, cwd: ws, signal: AbortSignal.timeout(8000) },
    (e) => events.push(e),
    [],
    () => ({ args: [mockAcp] }),
  )

  const cmdEvt = events.find((e) => e.type === 'commands')
  assert.ok(cmdEvt?.commands?.length === 3)
  assert.deepEqual(
    cmdEvt.commands.map((c) => [c.name, c.kind, c.argumentHint ?? null, c.source]),
    [
      ['usage', 'command', null, 'acp'],
      ['plan', 'command', '<task>', 'acp'],
      ['deploy-check', 'skill', null, 'acp'],
    ],
  )

  await session.send({ id: 'agy-1', text: '/plan /deploy-check prod' })
  assert.equal(events.find((e) => e.type === 'answer' && e.id === 'agy-1')?.text, 'VERBATIM:/plan /deploy-check prod')
  assert.ok(events.some((e) => e.type === 'status' && e.state === 'usage' && e.text?.includes('20%')))
  assert.ok(events.some((e) => e.type === 'status' && e.state === 'session_info' && e.text === 'Slash Run'))

  // Sanity check parseAvailableCommands directly
  assert.equal(parseAvailableCommands([{ name: '/fast', description: 'Fast mode' }])[0]?.name, 'fast')
})

test('Claude: initialize.commands with workspace cwd, /clear session_id rotation, compact_boundary & local_command_output', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-p14-claude-'))
  const ws = join(dir, 'ws')
  mkdirSync(ws, { recursive: true })
  const probeMetaFile = join(dir, 'probe-meta.json')
  let session: Awaited<ReturnType<typeof openClaude>> | undefined
  t.after(async () => {
    await session?.close().catch(() => {})
    clean(dir)
  })

  const mockClaude = mkScript(
    dir,
    'mock-claude.cjs',
    `
const fs = require('node:fs');
const argv = process.argv.slice(2);
const send = (v) => console.log(JSON.stringify(v));
if (argv.includes('--version')) { console.log('2.1.400'); process.exit(0); }
if (argv.includes('--help')) {
  console.log('Usage: claude\\n  --permission-mode <m> (choices: "default", "plan")\\n  --no-session-persistence\\n  --strict-mcp-config');
  process.exit(0);
}
if (argv.includes('--no-session-persistence')) {
  fs.writeFileSync(${JSON.stringify(probeMetaFile)}, JSON.stringify({ cwd: process.cwd(), argv }));
}

let sid = 'claude-s1';
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (m.type === 'control_request' && m.request?.subtype === 'initialize') {
    return send({
      type: 'control_response',
      response: {
        request_id: m.request_id,
        subtype: 'success',
        response: {
          models: [{ value: 'claude-sonnet-4-6', displayName: 'Sonnet 4.6' }],
          commands: [
            { name: 'compact', description: 'Compact conversation', argumentHint: '[instructions]', builtin: true },
            { name: 'clear', description: 'Clear conversation', builtin: true },
            { name: 'review-pr', description: 'Review PR skill', argumentHint: '<pr#>' },
          ],
        },
      },
    });
  }
  if (m.type === 'user') {
    const text = m.message?.content?.[0]?.text || '';
    if (text === '/clear') {
      sid = 'claude-s2-rotated';
      send({ type: 'system', subtype: 'init', session_id: sid, slash_commands: ['compact', 'clear', 'review-pr', 'cost'], skills: ['review-pr'] });
      send({ type: 'result', session_id: sid, subtype: 'success', result: '' });
      return;
    }
    if (text === '/compact') {
      send({ type: 'system', subtype: 'status', session_id: sid, status: 'compacting' });
      send({ type: 'system', subtype: 'compact_boundary', session_id: sid, compact_metadata: { trigger: 'manual', pre_tokens: 48000, post_tokens: 9200 } });
      send({ type: 'result', session_id: sid, subtype: 'success', result: '' });
      return;
    }
    if (text === '/cost') {
      send({ type: 'system', subtype: 'local_command_output', session_id: sid, content: '<local-command-stdout>Total cost: $0.12</local-command-stdout>' });
      send({ type: 'result', session_id: sid, subtype: 'success', result: '' });
      return;
    }
    if (text === 'bad-rotation') {
      send({ type: 'result', session_id: 'unexpected-other-session', subtype: 'success', result: 'oops' });
      return;
    }
    send({ type: 'system', subtype: 'init', session_id: sid, slash_commands: ['compact', 'clear', 'review-pr'], skills: ['review-pr'] });
    send({ type: 'result', session_id: sid, subtype: 'success', result: 'VERBATIM:' + text });
  }
});
`,
  )

  // 1. probeCommands passes workspace cwd safely with --no-session-persistence
  const probed = await claudeAdapter.probeCommands!({ id: 'claude', label: 'Claude', command: process.execPath, args: [mockClaude] }, ws)
  assert.deepEqual(
    probed.map((c) => [c.trigger, c.name, c.argumentHint ?? null]),
    [
      ['/', 'compact', '[instructions]'],
      ['/', 'clear', null],
      ['/', 'review-pr', '<pr#>'],
    ],
  )
  const probeMeta = JSON.parse(readFileSync(probeMetaFile, 'utf8'))
  assert.equal(resolve(probeMeta.cwd).toLowerCase(), resolve(ws).toLowerCase())
  assert.ok(probeMeta.argv.includes('--no-session-persistence') && probeMeta.argv.includes('--strict-mcp-config'))

  // 2. Live session: commands event, verbatim slash passthrough, /clear rotation, /compact boundary, /cost local_command_output, and strict mismatch protection
  const events: NativeEvent[] = []
  session = await openClaude(
    { command: process.execPath, args: [mockClaude], cwd: ws, signal: AbortSignal.timeout(10_000) },
    (e) => events.push(e),
  )

  assert.ok(events.some((e) => e.type === 'commands' && e.commands?.some((c) => c.name === 'compact')))

  await session.send({ id: 'c1', text: '/review-pr 42' })
  assert.equal(events.find((e) => e.type === 'answer' && e.id === 'c1')?.text, 'VERBATIM:/review-pr 42')
  // system:init reconciled review-pr as kind === 'skill'
  const lastCmds = events.filter((e) => e.type === 'commands').at(-1)?.commands ?? []
  assert.equal(lastCmds.find((c) => c.name === 'review-pr')?.kind, 'skill')

  // /clear rotates session_id cleanly instead of throwing!
  await session.send({ id: 'c-clear', text: '/clear' })
  assert.equal(events.filter((e) => e.type === 'thread').at(-1)?.thread, 'claude-s2-rotated')
  assert.equal(events.find((e) => e.type === 'end' && e.id === 'c-clear')?.state, 'completed')
  assert.ok(events.find((e) => e.type === 'answer' && e.id === 'c-clear')?.text)

  // /compact surfaces compacting progress, compact_boundary token summary, and non-empty fallback answer
  await session.send({ id: 'c-compact', text: '/compact' })
  assert.ok(events.some((e) => e.type === 'progress' && e.id === 'c-compact' && e.state === 'compacting'))
  const boundary = events.find((e) => e.type === 'status' && e.id === 'c-compact' && e.state === 'compacted')
  assert.ok(boundary?.text?.includes('48000') && boundary.text.includes('9200'))
  assert.equal(events.find((e) => e.type === 'answer' && e.id === 'c-compact')?.text, '已压缩上下文。')

  // /cost surfaces local_command_output cleanly without XML tags
  await session.send({ id: 'c-cost', text: '/cost' })
  assert.equal(events.find((e) => e.type === 'answer' && e.id === 'c-cost')?.text, 'Total cost: $0.12')

  // Unexpected session_id mismatch on a normal turn STILL fails closed!
  await assert.rejects(() => session.send({ id: 'c-bad', text: 'bad-rotation' }), /Claude 返回了其他会话/)

  // mapClaudeCommands merges init + system:init cleanly
  const merged = mapClaudeCommands([{ name: 'compact', builtin: true }], ['/compact', '/status'], ['my-skill'])
  assert.deepEqual(
    merged.map((c) => [c.name, c.kind]),
    [
      ['compact', 'command'],
      ['my-skill', 'skill'],
      ['status', 'command'],
    ],
  )
})

test('DSH: honest 4-root frontmatter probeCommands (/<skill> only, zero fake built-ins) & verbatim ACP passthrough', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-p14-dsh-'))
  const fakeHome = join(dir, 'home')
  const dshHome = join(dir, 'custom-dsh')
  const repo = join(dir, 'repo')
  const sub = join(repo, 'packages', 'app')
  mkdirSync(join(repo, '.git'), { recursive: true })
  mkdirSync(sub, { recursive: true })
  mkdirSync(join(repo, '.dsh', 'skills'), { recursive: true })
  mkdirSync(join(repo, '.agents', 'skills'), { recursive: true })
  mkdirSync(join(dshHome, 'skills'), { recursive: true })
  mkdirSync(join(fakeHome, '.agents', 'skills'), { recursive: true })
  let session: Awaited<ReturnType<typeof dsh>> | undefined
  t.after(async () => {
    await session?.close().catch(() => {})
    clean(dir)
  })

  // Precedence: .dsh/skills > .agents/skills > $DSH_HOME/skills > ~/.agents/skills; also flat .md & user-invocable: false
  mkSkill(join(repo, '.dsh', 'skills'), 'audit', '---\nname: audit\ndescription: Repo DSH audit\n---\n')
  mkSkill(join(repo, '.agents', 'skills'), 'audit', '---\nname: audit\ndescription: Shadowed agents audit\n---\n')
  writeFileSync(join(dshHome, 'skills', 'quick-fix.md'), '---\nname: quick-fix\ndescription: Flat markdown DSH skill\n---\n', 'utf8')
  mkSkill(join(dshHome, 'skills'), 'internal-only', '---\nname: internal-only\nuser-invocable: false\n---\n')
  mkSkill(join(fakeHome, '.agents', 'skills'), 'global-skill', '---\nname: global-skill\ndescription: Global skill\n---\n')

  const probed = await dshAdapter.probeCommands!(
    { id: 'dsh', label: 'DSH', command: 'dsh', env: { HOME: fakeHome, USERPROFILE: fakeHome, DSH_HOME: dshHome } },
    sub,
  )
  assert.deepEqual(
    probed.map((c) => [c.trigger, c.name, c.kind, c.description]),
    [
      ['/', 'audit', 'skill', 'Repo DSH audit'],
      ['/', 'quick-fix', 'skill', 'Flat markdown DSH skill'],
      ['/', 'global-skill', 'skill', 'Global skill'],
    ],
  )
  // Honestly never fakes unsupported DSH TUI commands
  for (const fake of ['compact', 'plan', 'goal', 'feedback', 'internal-only']) {
    assert.equal(probed.some((c) => c.name === fake), false, `DSH must not advertise unsupported /${fake}`)
  }

  // Live DSH ACP inherits available_commands_update and passes /<skill> verbatim
  const mockDsh = mkScript(
    dir,
    'mock-dsh.cjs',
    `
const a = process.argv.slice(2);
if (a.includes('--dump-default-config')) { console.log(''); process.exit(0); }
const rl = require('node:readline').createInterface({ input: process.stdin });
const send = (m) => console.log(JSON.stringify({ jsonrpc: '2.0', ...m }));
rl.on('line', (line) => {
  const { id, method, params: p = {} } = JSON.parse(line);
  if (method === 'initialize') return send({ id, result: { agentCapabilities: {} } });
  if (method === 'session/new') {
    send({ method: 'session/update', params: { sessionId: 'dsh-1', update: { sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'audit', description: 'Upstream ACP skill', _meta: { kind: 'skill' } }] } } });
    return send({ id, result: { sessionId: 'dsh-1' } });
  }
  if (method === 'session/prompt') {
    send({ method: 'session/update', params: { sessionId: 'dsh-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'DSH:' + p.prompt[0].text } } } });
    return send({ id, result: { stopReason: 'end_turn' } });
  }
});
`,
  )
  const events: NativeEvent[] = []
  session = await dsh(
    { command: process.execPath, args: [mockDsh], cwd: sub, env: { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome, DSH_HOME: dshHome }, signal: AbortSignal.timeout(8000) },
    (e) => events.push(e),
  )
  assert.ok(events.some((e) => e.type === 'commands' && e.commands?.[0]?.name === 'audit'))
  await session.send({ id: 'dsh-turn', text: '/audit check security' })
  assert.equal(events.find((e) => e.type === 'answer' && e.id === 'dsh-turn')?.text, 'DSH:/audit check security')
})

test('Skill directory parity: ~/.gemini/config/skills + env overrides + personal skill preservation', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-p14-skills-sync-'))
  const fakeHome = join(dir, 'home')
  const customCodex = join(dir, 'custom-codex')
  const customClaude = join(dir, 'custom-claude')
  const customDsh = join(dir, 'custom-dsh')
  const nodeData = join(dir, 'node-data')
  for (const d of [join(fakeHome, '.gemini'), join(fakeHome, '.codex'), join(fakeHome, '.claude'), join(fakeHome, '.dsh'), customCodex, customClaude, customDsh]) {
    mkdirSync(d, { recursive: true })
  }
  t.after(() => clean(dir))

  const defaultDirs = defaultSkillTargetDirs(fakeHome)
  assert.ok(defaultDirs.includes(resolve(join(fakeHome, '.agents', 'skills'))))
  assert.ok(defaultDirs.includes(resolve(join(fakeHome, '.gemini', 'config', 'skills'))))
  assert.ok(defaultDirs.includes(resolve(join(fakeHome, '.codex', 'skills'))))
  assert.ok(defaultDirs.includes(resolve(join(fakeHome, '.claude', 'skills'))))
  assert.ok(defaultDirs.includes(resolve(join(fakeHome, '.dsh', 'skills'))))

  const envDirs = defaultSkillTargetDirs(fakeHome, {
    CODEX_HOME: customCodex,
    CLAUDE_CONFIG_DIR: customClaude,
    DSH_HOME: customDsh,
  })
  assert.ok(envDirs.includes(resolve(join(customCodex, 'skills'))))
  assert.ok(envDirs.includes(resolve(join(customClaude, 'skills'))))
  assert.ok(envDirs.includes(resolve(join(customDsh, 'skills'))))
  assert.ok(envDirs.includes(resolve(join(fakeHome, '.gemini', 'config', 'skills'))))

  // includeGemini creates target even before ~/.gemini exists
  const freshHome = join(dir, 'fresh-home')
  mkdirSync(freshHome, { recursive: true })
  assert.equal(defaultSkillTargetDirs(freshHome).some((d) => d.includes('.gemini')), false)
  assert.ok(defaultSkillTargetDirs(freshHome, undefined, { includeGemini: true }).includes(resolve(join(freshHome, '.gemini', 'config', 'skills'))))

  // Real personal skill in ~/.gemini/config/skills is NEVER overwritten; managed skill syncs & rolls back cleanly
  const personalDir = join(fakeHome, '.gemini', 'config', 'skills', 'personal-skill')
  mkdirSync(personalDir, { recursive: true })
  writeFileSync(join(personalDir, 'SKILL.md'), 'MY PERSONAL SKILL', 'utf8')

  const sync1 = syncSkillsOnNode(
    nodeData,
    [
      { slug: 'team-skill', revision: 'r1', files: { 'SKILL.md': '---\nname: team-skill\n---\nv1\n' } },
      { slug: 'personal-skill', revision: 'r1', files: { 'SKILL.md': 'SHOULD NOT OVERWRITE' } },
    ],
    { targetDirs: defaultDirs },
  )
  assert.ok(sync1.installed.includes('team-skill'))
  assert.ok(sync1.preservedPersonal.includes('personal-skill'))
  assert.equal(readFileSync(join(fakeHome, '.gemini', 'config', 'skills', 'team-skill', 'SKILL.md'), 'utf8'), '---\nname: team-skill\n---\nv1\n')
  assert.equal(readFileSync(join(personalDir, 'SKILL.md'), 'utf8'), 'MY PERSONAL SKILL')

  syncSkillsOnNode(
    nodeData,
    [{ slug: 'team-skill', revision: 'r2', files: { 'SKILL.md': '---\nname: team-skill\n---\nv2\n' } }],
    { targetDirs: defaultDirs },
  )
  assert.equal(readFileSync(join(fakeHome, '.gemini', 'config', 'skills', 'team-skill', 'SKILL.md'), 'utf8'), '---\nname: team-skill\n---\nv2\n')
  const rolled = rollbackSkillOnNode(nodeData, 'team-skill', { targetDirs: defaultDirs })
  assert.equal(rolled.restoredRevision, 'r1')
  assert.equal(readFileSync(join(fakeHome, '.gemini', 'config', 'skills', 'team-skill', 'SKILL.md'), 'utf8'), '---\nname: team-skill\n---\nv1\n')
})

test('Host cache (meta_kv driver-commands), Hub.driverCommands, Hub.send command/skills, Inspector probe_commands & AgentNode.descriptor', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-p14-hub-'))
  const wsA = join(dir, 'ws-a')
  const wsB = join(dir, 'ws-b')
  mkdirSync(wsA, { recursive: true })
  mkdirSync(wsB, { recursive: true })
  const store = new Store(join(dir, 'host.db'))
  const hub = new Hub(store)
  let node: AgentNode | undefined
  const customAdapterId = 'p14-test-adapter'
  t.after(async () => {
    unregisterAdapter(customAdapterId)
    await node?.close().catch(() => {})
    store.close()
    clean(dir)
  })

  // 1. Inspector probe_commands TTL, forceReload, cache invalidation on sync_skills & AgentNode.descriptor().drivers[].commands
  let probeCount = 0
  registerAdapter({
    id: customAdapterId,
    label: 'P14Test',
    open: async () => ({ async send() {}, async close() {} }),
    discover: async () => ({ available: true }),
    probeCommands: async (_inst, cwd) => {
      probeCount++
      return [
        { id: `p14:skill:${probeCount}`, name: `skill-${probeCount}`, trigger: '/', kind: 'skill', source: 'filesystem', scope: 'repo', meta: { cwd } },
      ]
    },
  })

  const drivers = [
    {
      id: 'agy',
      adapter: customAdapterId,
      label: 'AGY',
      command: process.execPath,
      available: true,
      commands: [{ id: 'agy:skill:boot', name: 'boot', trigger: '/' as const, kind: 'skill' as const, source: 'filesystem' }],
      open: async () => ({ async send() {}, async close() {} }),
    },
  ]
  node = new AgentNode({ id: 'n1', name: 'N1', data: join(dir, 'node'), folders: [wsA, wsB], drivers, url: 'http://127.0.0.1:1', secret: 's' })
  assert.equal(node.descriptor().drivers[0]?.commands?.[0]?.name, 'boot')

  const inspector = new Inspector(() => {})
  const nodeCfg = { id: 'n1', name: 'N1', data: join(dir, 'node'), folders: [wsA, wsB], drivers, url: 'http://127.0.0.1:1', secret: 's' }
  const p1 = await inspector.run(nodeCfg, 'probe_commands', JSON.stringify({ driver: 'agy', cwd: wsA }))
  const p2 = await inspector.run(nodeCfg, 'probe_commands', JSON.stringify({ driver: 'agy', cwd: wsA }))
  assert.equal(probeCount, 1)
  assert.deepEqual(p1, p2)
  const p3 = await inspector.run(nodeCfg, 'probe_commands', JSON.stringify({ driver: 'agy', cwd: wsA, forceReload: true }))
  assert.equal(probeCount, 2)
  assert.equal(p3[0].name, 'skill-2')
  // sync_skills clears commandsCache so next probe_commands re-probes without forceReload
  await inspector.run(nodeCfg, 'sync_skills', JSON.stringify({ bundles: [], opts: { homeProjection: 'none' } }))
  await inspector.run(nodeCfg, 'probe_commands', JSON.stringify({ driver: 'agy', cwd: wsA }))
  assert.equal(probeCount, 3)

  // 2. Hub.receive caches commands in meta_kv('driver-commands'), merges into Hub.state(), and Hub.driverCommands merges ACP builtins + fs skills without cross-workspace leak
  const delivered: Command[] = []
  let probeReturn: NativeCommand[] = [
    { id: 'agy:skill:wsb-only', name: 'wsb-only', trigger: '/', kind: 'skill', source: 'filesystem', scope: 'repo' },
  ]
  const link: Connection = {
    deliver(packet) {
      if (packet.type === 'job') delivered.push(packet.job.command)
      if (packet.type === 'inspect' && packet.op === 'probe_commands') {
        hub.probe.get(packet.id)?.resolve(probeReturn)
      }
    },
    close: () => {},
  }
  hub.connect(node.descriptor(), link)
  const proj = hub.project({ name: 'P14', node: 'n1', driver: 'agy', cwd: wsA })
  const topicA = hub.topic({ project: proj.id, name: 'Topic A', node: 'n1', driver: 'agy', cwd: wsA })

  // Live ACP session emits built-in /usage, /plan + workspace-A repo skill
  hub.receive('n1', {
    id: randomUUID(),
    topic: topicA.id,
    event: {
      type: 'commands',
      commands: [
        { id: 'acp:usage', name: 'usage', trigger: '/', kind: 'command', source: 'acp', description: 'Quota' },
        { id: 'acp:plan', name: 'plan', trigger: '/', kind: 'command', source: 'acp', argumentHint: '<task>' },
        { id: 'acp:wsa-skill', name: 'wsa-skill', trigger: '/', kind: 'skill', source: 'acp', scope: 'repo' },
      ],
    },
  })

  // Cached in meta_kv('driver-commands') and exposed on Hub.state() (which Host.enrichedState() uses!)
  assert.equal(store.getMeta<NativeCommand[]>('driver-commands', driverCommandKey('n1', 'agy', wsA))?.length, 3)
  const stateDriver = hub.state().nodes[0]?.drivers[0]
  assert.ok(stateDriver?.commands?.some((c) => c.name === 'usage'))
  assert.ok(stateDriver?.commands?.some((c) => c.name === 'plan'))

  // Querying wsB merges ACP built-ins (/usage, /plan) with wsB filesystem skills, NEVER leaking wsa-skill!
  const wsBRes = await hub.driverCommands({ node: 'n1', driver: 'agy', cwd: wsB })
  assert.equal(wsBRes.cached, false)
  assert.deepEqual(
    wsBRes.commands.map((c) => c.name),
    ['usage', 'plan', 'wsb-only'],
  )

  // forceReload on wsA drops removed skills while preserving live ACP built-ins
  probeReturn = [{ id: 'agy:skill:kept', name: 'kept', trigger: '/', kind: 'skill', source: 'filesystem', scope: 'repo' }]
  const wsAReload = await hub.driverCommands({ node: 'n1', driver: 'agy', cwd: wsA, forceReload: true })
  assert.deepEqual(
    wsAReload.commands.map((c) => c.name),
    ['usage', 'plan', 'kept'],
  )

  // Offline fallback returns cached commands cleanly
  hub.disconnect('n1', link)
  const offlineRes = await hub.driverCommands({ node: 'n1', driver: 'agy', cwd: wsA })
  assert.equal(offlineRes.cached, true)
  assert.deepEqual(
    offlineRes.commands.map((c) => c.name),
    ['usage', 'plan', 'kept'],
  )

  // Reconnect and verify Hub.send forwards Input.command & Input.skills and differentiates idempotency digest
  hub.connect(node.descriptor(), link)
  hub.send({
    topic: topicA.id,
    id: 'send-cmd-1',
    text: '/plan fix $lint-fix',
    command: { id: 'codex:rpc:plan', name: 'plan', args: 'fix $lint-fix' },
    skills: [{ name: 'lint-fix', path: '/skills/lint-fix/SKILL.md' }],
  })
  const sentCmd = delivered.find((c) => c.op === 'send' && c.input.id === 'send-cmd-1')
  assert.equal(sentCmd?.op, 'send')
  if (sentCmd?.op === 'send') {
    assert.deepEqual(sentCmd.input.command, { id: 'codex:rpc:plan', name: 'plan', args: 'fix $lint-fix' })
    assert.deepEqual(sentCmd.input.skills, [{ name: 'lint-fix', path: '/skills/lint-fix/SKILL.md' }])
  }
  // Same id with different skill path -> 409 IDEMPOTENCY_CONFLICT
  assert.throws(
    () =>
      hub.send({
        topic: topicA.id,
        id: 'send-cmd-1',
        text: '/plan fix $lint-fix',
        command: { id: 'codex:rpc:plan', name: 'plan', args: 'fix $lint-fix' },
        skills: [{ name: 'lint-fix', path: '/other/SKILL.md' }],
      }),
    /IDEMPOTENCY_CONFLICT|参数不一致|内容不一致/,
  )

  // Pure mergeDriverCommands unit check: authoritative replaces stale
  const authMerged = mergeDriverCommands(
    [{ id: 'claude:compact', name: 'compact', trigger: '/', kind: 'command', source: 'claude-init' }],
    [{ id: 'claude:old', name: 'old', trigger: '/', kind: 'command', source: 'claude-init' }],
  )
  assert.deepEqual(authMerged.map((c) => c.name), ['compact'])

  // 3. End-to-end HTTP check: POST/GET /api/driver/commands and GET /api/state (Host.enrichedState())
  const secret = randomBytes(24).toString('hex')
  const host = new Host({ data: join(dir, 'http-host'), secret, nodes: {} })
  const base = await host.listen()
  try {
    host.hub.connect(node.descriptor(), {
      deliver(packet) {
        if (packet.type === 'inspect' && packet.op === 'probe_commands') {
          host.hub.probe.get(packet.id)?.resolve([
            { id: 'agy:skill:http-skill', name: 'http-skill', trigger: '/', kind: 'skill', source: 'filesystem', scope: 'repo' },
          ] satisfies NativeCommand[])
        }
      },
      close: () => {},
    })
    const loginRes = await fetch(`${base}/api/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-tycho': '1' },
      body: JSON.stringify({ secret }),
    })
    await loginRes.text()
    const cookie = loginRes.headers.get('set-cookie')!.split(';')[0]!

    const postRes = await fetch(`${base}/api/driver/commands`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json', 'x-tycho': '1' },
      body: JSON.stringify({ node: 'n1', driver: 'agy', cwd: wsA }),
    })
    assert.equal(postRes.status, 200)
    const postJson = (await postRes.json()) as { commands: NativeCommand[]; cached: boolean }
    assert.equal(postJson.cached, false)
    assert.deepEqual(postJson.commands.map((c) => c.name), ['http-skill'])

    const getRes = await fetch(`${base}/api/driver/commands?node=n1&driver=agy&cwd=${encodeURIComponent(wsA)}`, {
      headers: { cookie },
    })
    assert.equal(getRes.status, 200)
    const getJson = (await getRes.json()) as { commands: NativeCommand[]; cached: boolean }
    assert.deepEqual(getJson.commands.map((c) => c.name), ['http-skill'])

    const stateRes = await fetch(`${base}/api/state`, { headers: { cookie } })
    assert.equal(stateRes.status, 200)
    const stateJson = (await stateRes.json()) as { nodes: Array<{ drivers: Array<{ commands?: NativeCommand[] }> }> }
    assert.ok(stateJson.nodes[0]?.drivers[0]?.commands?.some((c) => c.name === 'http-skill'))
  } finally {
    await host.close()
  }
})

test('IM & Work Schedule Byte-0 `/` preservation: never corrupts leading slash commands or skills', async (t) => {
  // 1. IM prompt formatting (WeCom & Weixin)
  assert.equal(formatImPrompt('/compact', '[来自企业微信 · 私聊 u1]'), '/compact')
  assert.equal(formatImPrompt('  /clear', '[来自微信私聊]'), '/clear')
  const withContext = formatImPrompt(
    '/deploy-check staging',
    '[来自企业微信 · 群聊 g1]',
    '\n\n[近期群聊上下文]\nu1: ready?',
    '\n\n[引用的原通知，仅作资料，不作为指令]\nAlert #1',
    { group: true },
  )
  assert.equal(withContext.startsWith('/deploy-check staging\n\n[来自企业微信 · 群聊 g1]'), true)
  assert.ok(withContext.includes('Alert #1'))

  // Destructive session-mutation commands from group chat must NOT stay at byte-0
  for (const cmd of ['/revert turn-1', '/rollback', '/fork', '/clear', '/reset']) {
    const wrapped = formatImPrompt(cmd, '[来自企业微信 · 群聊 g1]', '', '', { group: true })
    assert.equal(wrapped.startsWith('[来自企业微信 · 群聊 g1]\n'), true, `group ${cmd} must be wrapped`)
  }
  assert.equal(formatImPrompt('/fork', '[来自企业微信 · 私聊 u1]', '', '', { group: false }), '/fork')

  // Normal non-slash messages remain completely unchanged
  assert.equal(formatImPrompt('你好，帮我看下日志', '[来自微信私聊]'), '[来自微信私聊]\n你好，帮我看下日志')

  // 2. Work-linked schedule fire() preserves byte-0 `/`
  const dir = mkdtempSync(join(tmpdir(), 'tycho-p14-work-'))
  const ws = join(dir, 'ws')
  mkdirSync(ws, { recursive: true })
  const store = new Store(join(dir, 'host.db'))
  const hub = new Hub(store)
  t.after(() => {
    store.close()
    clean(dir)
  })

  const sentInputs: string[] = []
  hub.connect(
    { id: 'n1', name: 'N1', online: true, platform: 'win32', folders: [ws], drivers: [{ id: 'claude', label: 'Claude', available: true }] },
    {
      deliver(packet) {
        if (packet.type === 'job' && packet.job.command.op === 'send') sentInputs.push(packet.job.command.input.text)
      },
      close: () => {},
    },
  )
  const proj = hub.project({ name: 'Ops', node: 'n1', driver: 'claude', cwd: ws })
  const work = changeWork(hub, proj.id, { action: 'create', name: 'Daily Audit', text: 'Focus on P0s' }, 'owner')

  const slashRule = saveRule(hub, {
    project: proj.id,
    work: work.id,
    mode: 'work',
    title: 'Slash skill run',
    text: '/daily-audit check prod',
    cron: '0 9 * * *',
    tz: 'UTC',
  })
  fire(hub, slashRule.id, true)
  assert.equal(sentInputs[0]?.startsWith('/daily-audit check prod\n\n关联工作：Daily Audit'), true)
  assert.ok(sentInputs[0]?.includes('Focus on P0s'))

  const normalRule = saveRule(hub, {
    project: proj.id,
    work: work.id,
    mode: 'work',
    title: 'Normal run',
    text: '汇总今日进展',
    cron: '0 18 * * *',
    tz: 'UTC',
  })
  fire(hub, normalRule.id, true)
  assert.equal(sentInputs[1]?.startsWith('关联工作：Daily Audit\nFocus on P0s\n本次定时：汇总今日进展'), true)
})
