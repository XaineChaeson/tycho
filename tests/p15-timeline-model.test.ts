import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Entry } from '../src/contracts/api.ts'
import { translator } from '../src/web/i18n.ts'
import {
  extractContextUsage,
  formatCompactTokens,
  formatElapsed,
  formatShortLocation,
  humanizeStep,
  reduceTimeline,
  splitLeadingBlockquote,
} from '../src/web/components/chat/timeline-model.ts'

const trZh = translator('zh-CN')
const trEn = translator('en')

let seqCounter = 1
const mkEntry = (partial: Omit<Entry, 'seq' | 'topic' | 'time'> & { seq?: number; time?: number }): Entry => ({
  seq: partial.seq ?? seqCounter++,
  topic: 't1',
  time: partial.time ?? 1_700_000_000_000 + seqCounter * 1000,
  ...partial,
})

test('extracts status(usage) completely out of timeline stream into ContextSnapshot', () => {
  const entries: Entry[] = [
    mkEntry({ type: 'user', id: 'u1', text: '继续' }),
    mkEntry({
      type: 'status',
      state: 'usage',
      text: '上下文使用 1% (15142/1048576)',
      detail: { used: 15142, size: 1048576 },
    }),
    mkEntry({ type: 'start', turn: 'turn1' }),
    mkEntry({
      type: 'status',
      state: 'usage',
      text: '上下文使用 2% (16605/1048576)',
      detail: { used: 16605, size: 1048576 },
    }),
    mkEntry({ type: 'answer', turn: 'turn1', text: '已完成检查。' }),
    mkEntry({
      type: 'end',
      turn: 'turn1',
      state: 'completed',
      detail: { durationMs: 26_000, usage: { input: 1200, output: 450, cached: 300, cost: 0.0125 } },
    }),
    mkEntry({
      type: 'status',
      state: 'usage',
      text: '上下文使用 2% (18512/1048576)',
      detail: { used: 18512, size: 1048576 },
    }),
  ]

  const { items, activeBusy, contextUsage } = reduceTimeline(entries, new Set(), trZh)
  assert.equal(activeBusy, false)
  assert.equal(items.length, 2)
  assert.equal(items[0]?.kind, 'user')
  assert.equal(items[1]?.kind, 'turn')
  assert.ok(items.every((it) => it.kind !== 'note'))

  assert.ok(contextUsage)
  assert.equal(contextUsage.used, 18512)
  assert.equal(contextUsage.size, 1048576)
  assert.equal(contextUsage.rawText, '上下文使用 2% (18512/1048576)')
  assert.ok(contextUsage.pct != null && Math.round(contextUsage.pct) === 2)
  assert.deepEqual(contextUsage.lastTurn, {
    input: 1200,
    output: 450,
    cached: 300,
    cost: 0.0125,
    durationMs: 26_000,
  })
  assert.deepEqual(contextUsage.sessionTotals, {
    turns: 1,
    input: 1200,
    output: 450,
    cached: 300,
    cost: 0.0125,
  })
})

test('extractContextUsage parses legacy text-only usage and compaction post_tokens', () => {
  const entries: Entry[] = [
    mkEntry({ type: 'status', state: 'usage', text: '上下文使用 68% (136000/200000)' }),
    mkEntry({ type: 'status', state: 'compacted', text: '已压缩上下文', detail: { pre_tokens: 136000, post_tokens: 24000 } }),
  ]
  const snap = extractContextUsage(entries)
  assert.ok(snap)
  assert.equal(snap.used, 24000)
  assert.equal(snap.size, 200000)
  assert.equal(Math.round(snap.pct ?? 0), 12)
})

test('folds resolved permission requests into parent turn steps and drops orphan resolution spam', () => {
  const entries: Entry[] = [
    mkEntry({ type: 'request', request: 'orphan-req', text: '旧权限请求' }),
    mkEntry({ type: 'resolved', request: 'orphan-req', text: '原生请求已处理' }),
    mkEntry({ type: 'user', id: 'u2', text: '运行检查' }),
    mkEntry({ type: 'start', turn: 't2' }),
    mkEntry({ type: 'request', turn: 't2', request: 'req-1', text: 'Run npm test', detail: { cmd: 'npm test' } }),
    mkEntry({ type: 'resolved', turn: 't2', request: 'req-1', text: '原生请求已处理' }),
    mkEntry({ type: 'answer', turn: 't2', text: '测试全部通过。' }),
    mkEntry({ type: 'end', turn: 't2', state: 'completed' }),
    mkEntry({ type: 'start', turn: 't3' }),
    mkEntry({ type: 'request', turn: 't3', request: 'req-open', text: 'Allow write?' }),
  ]

  const { items, activeBusy } = reduceTimeline(entries, new Set(['req-open']), trZh)
  assert.equal(activeBusy, true)
  // Expect: user(u2), turn(t2), turn(t3), open request(req-open) — zero orphan resolved notes!
  assert.equal(items.length, 4)
  assert.equal(items[0]?.kind, 'user')
  assert.equal(items[1]?.kind, 'turn')
  if (items[1]?.kind === 'turn') {
    assert.equal(items[1].steps.length, 1)
    assert.equal(items[1].steps[0]?.kind, 'permission')
    assert.equal(items[1].steps[0]?.verb, '权限确认')
    assert.equal(items[1].steps[0]?.target, 'Run npm test')
    assert.equal(items[1].steps[0]?.status, 'completed')
  }
  assert.equal(items[3]?.kind, 'request')
  if (items[3]?.kind === 'request') assert.equal(items[3].entry.request, 'req-open')
})

test('suppresses session_info, renders compacted as hairline divider, clears stale queue notes', () => {
  const entries: Entry[] = [
    mkEntry({ type: 'status', state: 'session_info', text: 'Auto-titled session' }),
    mkEntry({ type: 'status', state: 'queue', text: '正在重新读取 Codex 原线程' }),
    mkEntry({ type: 'start', turn: 't-comp' }),
    mkEntry({ type: 'answer', turn: 't-comp', text: 'Done.' }),
    mkEntry({ type: 'end', turn: 't-comp', state: 'completed' }),
    mkEntry({
      type: 'status',
      state: 'compacted',
      text: '已压缩上下文',
      detail: { pre_tokens: 42100, post_tokens: 11800 },
    }),
  ]

  const { items } = reduceTimeline(entries, new Set(), trZh)
  assert.equal(items.length, 2)
  assert.equal(items[0]?.kind, 'turn')
  assert.equal(items[1]?.kind, 'divider')
  if (items[1]?.kind === 'divider') {
    assert.equal(items[1].icon, 'compact')
    assert.equal(items[1].text, '已压缩上下文')
    assert.equal(items[1].detail, '42.1K → 11.8K')
  }
})

test('humanizeStep categorizes ACP, PowerShell, MCP, Claude, and Codex payloads cleanly', () => {
  const acpFile = humanizeStep(
    {
      key: 's1',
      text: 'File /C:/Users/wanzhong.xue/.gemini/mcp/tycho/project_context.json',
      detail: { toolCallId: 'c1', kind: 'read', status: 'completed' },
    },
    trZh,
  )
  assert.equal(acpFile.kind, 'read')
  assert.equal(acpFile.verb, '读取')
  assert.equal(acpFile.target, 'project_context.json')
  assert.equal(acpFile.sublabel, '…/mcp/tycho/project_context.json')

  const ps = humanizeStep(
    {
      key: 's2',
      text: 'Get-ChildItem -Force D:\\code\\.claude; Get-ChildItem -Force D:\\code\\tycho\\src\\web\\components\\chat',
      state: 'completed',
    },
    trZh,
  )
  assert.equal(ps.kind, 'shell')
  assert.equal(ps.verb, '执行命令')
  assert.ok(ps.target && ps.target.length <= 72 && ps.target.endsWith('…'))

  const mcpSnake = humanizeStep({ key: 's3', text: 'list_leads', detail: { toolCallId: 'c3' } }, trZh)
  assert.equal(mcpSnake.kind, 'mcp')
  assert.equal(mcpSnake.verb, '调用 MCP')
  assert.equal(mcpSnake.target, 'list_leads')

  const mcpPrefixed = humanizeStep(
    { key: 's4', text: 'mcp__tycho__read_wiki', detail: { name: 'mcp__tycho__read_wiki' } },
    trEn,
  )
  assert.equal(mcpPrefixed.kind, 'mcp')
  assert.equal(mcpPrefixed.verb, 'MCP')
  assert.equal(mcpPrefixed.target, 'tycho · read_wiki')

  const codexEdit = humanizeStep(
    { key: 's5', text: 'src/a.ts、src/b.ts', detail: { kind: 'fileChange' } },
    trZh,
  )
  assert.equal(codexEdit.kind, 'write')
  assert.equal(codexEdit.verb, '编辑文件')
  assert.equal(codexEdit.target, '2 个文件')
  assert.equal(codexEdit.sublabel, 'a.ts, b.ts')

  const claudeGrep = humanizeStep(
    { key: 's6', text: 'Grep', detail: { type: 'tool_use', id: 'toolu_9', name: 'Grep', input: { pattern: 'ContextMeter' } } },
    trZh,
  )
  assert.equal(claudeGrep.kind, 'search')
  assert.equal(claudeGrep.verb, '搜索')
  assert.equal(claudeGrep.target, 'ContextMeter')
})

test('pairs Claude tool_use_result onto tool_use step and coalesces thought chunks', () => {
  const entries: Entry[] = [
    mkEntry({ type: 'start', turn: 't-cl' }),
    mkEntry({ type: 'progress', turn: 't-cl', text: 'Let me inspect ' }),
    mkEntry({ type: 'progress', turn: 't-cl', text: 'the config file.' }),
    mkEntry({
      type: 'progress',
      turn: 't-cl',
      text: 'Read',
      detail: { type: 'tool_use', id: 'toolu_1', name: 'Read', input: { file_path: '/repo/package.json' } },
    }),
    mkEntry({
      type: 'progress',
      turn: 't-cl',
      detail: { tool_use_id: 'toolu_1', content: '{"name":"tycho"}' },
    }),
    mkEntry({ type: 'answer', turn: 't-cl', text: 'Checked package.json.' }),
    mkEntry({ type: 'end', turn: 't-cl', state: 'completed' }),
  ]

  const { items } = reduceTimeline(entries, new Set(), trZh)
  assert.equal(items.length, 1)
  const turn = items[0]
  assert.equal(turn?.kind, 'turn')
  if (turn?.kind === 'turn') {
    assert.equal(turn.steps.length, 2)
    assert.equal(turn.steps[0]?.kind, 'think')
    assert.equal(turn.steps[0]?.rawText, 'Let me inspect the config file.')
    assert.equal(turn.steps[1]?.kind, 'read')
    assert.equal(turn.steps[1]?.target, 'package.json')
    assert.deepEqual(turn.steps[1]?.output, { tool_use_id: 'toolu_1', content: '{"name":"tycho"}' })
    assert.equal(turn.steps[1]?.status, 'completed')
    assert.equal(turn.defaultOpen, false)
  }
})

test('folds turn error and interrupted state into structured callouts', () => {
  const entries: Entry[] = [
    mkEntry({ type: 'start', turn: 't-err' }),
    mkEntry({ type: 'progress', turn: 't-err', text: 'npm test', detail: { toolCallId: 'cmd1', kind: 'execute' } }),
    mkEntry({ type: 'error', turn: 't-err', text: 'Command exited with code 1' }),
    mkEntry({ type: 'start', turn: 't-int' }),
    mkEntry({ type: 'end', turn: 't-int', state: 'interrupted' }),
  ]

  const { items } = reduceTimeline(entries, new Set(), trZh)
  assert.equal(items.length, 2)
  assert.equal(items[0]?.kind, 'turn')
  if (items[0]?.kind === 'turn') {
    assert.equal(items[0].callout?.tone, 'danger')
    assert.equal(items[0].callout?.detail, 'Command exited with code 1')
    assert.equal(items[0].steps[0]?.status, 'failed')
  }
  assert.equal(items[1]?.kind, 'turn')
  if (items[1]?.kind === 'turn') {
    assert.equal(items[1].callout?.tone, 'warning')
    assert.equal(items[1].callout?.title, '本回合已中断')
    assert.equal(items[1].defaultOpen, true)
  }
})

test('splitLeadingBlockquote and compact formatters behave accurately', () => {
  assert.deepEqual(
    splitLeadingBlockquote('> line one\n> line two\n\nPlease explain this.'),
    { quoteText: 'line one\nline two', bodyText: 'Please explain this.' },
  )
  assert.deepEqual(
    splitLeadingBlockquote('> only quoted'),
    { quoteText: 'only quoted', bodyText: '' },
  )
  assert.equal(splitLeadingBlockquote('Normal message\n> later quote'), null)

  assert.equal(formatCompactTokens(842), '842')
  assert.equal(formatCompactTokens(18_512), '18.5K')
  assert.equal(formatCompactTokens(200_000), '200K')
  assert.equal(formatCompactTokens(1_048_576), '1M')
  assert.equal(formatElapsed(26_000), '26s')
  assert.equal(formatElapsed(125_000), '2m 5s')
  assert.equal(formatShortLocation('DP-DM-XUEWANZ', 'D:\\code\\tycho').display, 'DP-DM-XUEWANZ · tycho')
})
