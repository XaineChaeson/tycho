import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { QuotaEntry } from '../src/modules/identity/groups.ts'
import {
  dedupeQuotaEntries,
  extractQuotaMeters,
  formatQuotaReset,
  formatQuotaUpdated,
  normalizeIdentity,
} from '../src/web/lib/quota.ts'

const makeUsage = (remPrimary: number, remSecondary = 80) => ({
  rateLimits: {
    limitId: 'primary',
    primary: { remainingPercent: remPrimary, windowDurationMins: 300 },
    secondary: { remainingPercent: remSecondary, windowDurationMins: 10080 },
  },
})

test('dedupeQuotaEntries collapses 3 machines sharing 1 Codex + 1 AGY into 2 crisp cards', () => {
  const entries: QuotaEntry[] = [
    {
      node: 'n-win',
      nodeName: 'Win-Workstation',
      online: true,
      driver: 'codex',
      adapter: 'codex',
      label: 'Codex',
      status: 'confirmed',
      account: 'xaine@g***.com',
      identity: 'XAINE@G***.COM ',
      plan: 'Pro',
      usage: makeUsage(92, 85),
      updatedAt: 2_000,
    },
    {
      node: 'n-mac',
      nodeName: 'MacBook-Pro',
      online: true,
      driver: 'codex',
      adapter: 'codex',
      label: 'Codex',
      status: 'confirmed',
      account: 'xaine@g***.com',
      identity: 'xaine@g***.com',
      plan: 'Pro',
      usage: makeUsage(88, 84),
      updatedAt: 3_000,
    },
    {
      node: 'n-linux',
      nodeName: 'Linux-Rig',
      online: false,
      driver: 'codex',
      adapter: 'codex',
      label: 'Codex',
      status: 'confirmed',
      account: 'xaine@g***.com',
      identity: 'xaine@g***.com',
      plan: 'Pro',
      usage: makeUsage(40, 50),
      updatedAt: 9_000,
    },
    {
      node: 'n-win',
      nodeName: 'Win-Workstation',
      online: true,
      driver: 'agy',
      adapter: 'agy',
      label: 'Antigravity',
      status: 'confirmed',
      account: 'xaine@g***.com',
      identity: 'agy-uid-1',
      plan: 'Ultra',
      usage: makeUsage(75, 90),
      updatedAt: 5_000,
    },
    {
      node: 'n-mac',
      nodeName: 'MacBook-Pro',
      online: true,
      driver: 'agy',
      adapter: 'agy',
      label: 'Antigravity',
      status: 'quota_only',
      account: 'xaine@g***.com',
      identity: 'AGY-UID-1',
      plan: 'Ultra',
      usage: makeUsage(70, 90),
      updatedAt: 6_000,
    },
    {
      node: 'n-linux',
      nodeName: 'Linux-Rig',
      online: false,
      driver: 'agy',
      adapter: 'agy',
      label: 'Antigravity',
      status: 'confirmed',
      account: 'xaine@g***.com',
      identity: 'agy-uid-1',
      usage: {},
      plan: 'Ultra',
      updatedAt: 1_000,
    },
  ]

  const cards = dedupeQuotaEntries(entries, [
    { id: 'n-win', name: 'Win-Workstation', online: true },
    { id: 'n-mac', name: 'MacBook-Pro', online: true },
    { id: 'n-linux', name: 'Linux-Rig', online: false },
  ])

  assert.equal(cards.length, 2)

  // Sorted alphabetically by driver label: Antigravity, then Codex
  const agy = cards[0]!
  assert.equal(agy.identified, true)
  assert.equal(agy.winner.label, 'Antigravity')
  // Prefers confirmed over quota_only among online entries with meters
  assert.equal(agy.winner.node, 'n-win')
  assert.equal(agy.sharedNodes.length, 3)
  assert.deepEqual(
    agy.sharedNodes.map((m) => [m.node, m.online]),
    [
      ['n-mac', true],
      ['n-win', true],
      ['n-linux', false],
    ],
  )

  const codex = cards[1]!
  assert.equal(codex.identified, true)
  assert.equal(codex.winner.label, 'Codex')
  // Prefers online freshest (n-mac @ 3000) over offline fresher (n-linux @ 9000) and older online (n-win @ 2000)
  assert.equal(codex.winner.node, 'n-mac')
  assert.equal(codex.members.length, 3)
  assert.equal(codex.sharedNodes, codex.members)
  assert.equal(extractQuotaMeters(codex.winner.usage).meters[0]?.remainingPct, 88)
})

test('dedupeQuotaEntries prefers entries with populated meters over empty stubs', () => {
  const entries: QuotaEntry[] = [
    {
      node: 'n-fresh-empty',
      nodeName: 'Fresh-Empty',
      online: true,
      driver: 'codex',
      adapter: 'codex',
      label: 'Codex',
      status: 'confirmed',
      account: 'dev@example.com',
      identity: 'dev@example.com',
      plan: 'Plus',
      usage: {},
      updatedAt: 9_999,
    },
    {
      node: 'n-older-rich',
      nodeName: 'Older-Rich',
      online: false,
      driver: 'codex',
      adapter: 'codex',
      label: 'Codex',
      status: 'confirmed',
      account: 'dev@example.com',
      identity: 'dev@example.com',
      plan: 'Plus',
      usage: makeUsage(64, 72),
      updatedAt: 1_000,
    },
  ]

  const cards = dedupeQuotaEntries(entries)
  assert.equal(cards.length, 1)
  assert.equal(cards[0]!.winner.node, 'n-older-rich')
  assert.equal(cards[0]!.sharedNodes.length, 2)
  assert.equal(cards[0]!.sharedNodes[0]!.node, 'n-fresh-empty')
  assert.equal(cards[0]!.sharedNodes[0]!.online, true)
})

test('dedupeQuotaEntries keeps unidentified/anonymous machines separate and filters empty entries', () => {
  const entries: QuotaEntry[] = [
    {
      node: 'n-1',
      nodeName: 'Box-A',
      online: true,
      driver: 'claude',
      adapter: 'claude',
      label: 'Claude',
      status: 'quota_only',
      plan: 'Max',
      usage: makeUsage(50),
    },
    {
      node: 'n-2',
      nodeName: 'Box-B',
      online: true,
      driver: 'claude',
      adapter: 'claude',
      label: 'Claude',
      status: 'quota_only',
      plan: 'Max',
      usage: makeUsage(80),
    },
    {
      node: 'n-3',
      nodeName: 'Box-C',
      online: true,
      driver: 'dsh',
      adapter: 'dsh',
      label: 'DSH',
      status: 'unknown',
    },
  ]

  const cards = dedupeQuotaEntries(entries)
  assert.equal(cards.length, 2)
  assert.equal(cards[0]!.identified, false)
  assert.equal(cards[1]!.identified, false)
  assert.equal(cards[0]!.winner.nodeName, 'Box-A')
  assert.equal(cards[1]!.winner.nodeName, 'Box-B')
  assert.equal(normalizeIdentity('  Alice@Example.COM '), 'alice@example.com')
})

test('formatQuotaReset & formatQuotaUpdated scale intuitively across time windows in ZH and EN', () => {
  // Base local timestamp: 2026-12-30 20:00:00 local time
  const base = new Date(2026, 11, 30, 20, 0, 0).getTime()
  const MIN = 60_000
  const HOUR = 60 * MIN
  const DAY = 24 * HOUR

  // <= 0 -> soon
  const pastZh = formatQuotaReset(base - 30_000, { now: base, lang: 'zh-CN', compact: true })
  assert.equal(pastZh?.text, '即将重置')
  assert.ok(pastZh?.exact?.includes('2026'))
  assert.equal(formatQuotaReset(base, { now: base, lang: 'en', compact: false })?.text, 'Resets soon')

  // < 1m
  assert.equal(formatQuotaReset(base + 30_000, { now: base, lang: 'zh-CN', compact: true })?.text, '不到 1 分钟后重置')
  assert.equal(formatQuotaReset(base + 30_000, { now: base, lang: 'en', compact: false })?.text, 'Resets in <1m')

  // < 1h (42m -> 20:42)
  assert.equal(formatQuotaReset(base + 42 * MIN, { now: base, lang: 'zh-CN', compact: true })?.text, '42 分钟后重置')
  assert.equal(formatQuotaReset(base + 42 * MIN, { now: base, lang: 'zh-CN', compact: false })?.text, '42 分钟后重置 · 20:42')
  assert.equal(formatQuotaReset(base + 42 * MIN, { now: base, lang: 'en', compact: true })?.text, 'Resets in 42m')
  assert.equal(formatQuotaReset(base + 42 * MIN, { now: base, lang: 'en', compact: false })?.text, 'Resets in 42m · 20:42')

  // 1-24h same day (3h 15m -> 23:15) & next day (5h 14m -> 01:14)
  assert.equal(formatQuotaReset(base + 3 * HOUR + 15 * MIN, { now: base, lang: 'zh-CN', compact: true })?.text, '3 小时 15 分后重置')
  assert.equal(formatQuotaReset(base + 3 * HOUR + 15 * MIN, { now: base, lang: 'zh-CN', compact: false })?.text, '3 小时 15 分后重置 · 今日 23:15')
  assert.equal(formatQuotaReset(base + 5 * HOUR + 14 * MIN, { now: base, lang: 'zh-CN', compact: false })?.text, '5 小时 14 分后重置 · 明日 01:14')
  assert.equal(formatQuotaReset(base + 5 * HOUR + 14 * MIN, { now: base, lang: 'en', compact: false })?.text, 'Resets in 5h 14m · tomorrow 01:14')
  assert.equal(formatQuotaReset(base + 2 * HOUR, { now: base, lang: 'zh-CN', compact: true })?.text, '2 小时后重置')

  // 1-7d (4 days -> 2027-01-03 09:00)
  const in4d = new Date(2027, 0, 3, 9, 0, 0).getTime()
  const r4CompactZh = formatQuotaReset(in4d, { now: base, lang: 'zh-CN', compact: true })
  const r4FullZh = formatQuotaReset(in4d, { now: base, lang: 'zh-CN', compact: false })
  const r4CompactEn = formatQuotaReset(in4d, { now: base, lang: 'en', compact: true })
  assert.match(r4CompactZh?.text ?? '', /^4 天后重置 · .+ 09:00$/)
  assert.match(r4FullZh?.text ?? '', /^4 天后重置 · 1月3日 .+ 09:00$/)
  assert.match(r4CompactEn?.text ?? '', /^Resets in 4d · .+ 09:00$/)

  // > 7d cross-year vs same-year
  const crossYear = new Date(2027, 0, 15, 9, 0, 0).getTime()
  assert.equal(formatQuotaReset(crossYear, { now: base, lang: 'zh-CN', compact: false })?.text, '2027年1月15日 09:00 重置')
  assert.equal(formatQuotaReset(crossYear, { now: base, lang: 'en', compact: false })?.text, 'Resets Jan 15, 2027, 09:00')
  const sameYearNow = new Date(2027, 0, 1, 9, 0, 0).getTime()
  assert.equal(formatQuotaReset(crossYear, { now: sameYearNow, lang: 'zh-CN', compact: false })?.text, '1月15日 09:00 重置')

  // Epoch seconds & non-date passthrough
  assert.equal(formatQuotaReset(Math.floor((base + 30 * MIN) / 1000), { now: base, lang: 'zh-CN', compact: true })?.text, '30 分钟后重置')
  assert.deepEqual(formatQuotaReset('next billing cycle', { now: base, lang: 'en' }), { text: 'next billing cycle' })

  // extractQuotaMeters attaches both resetText and resetExact
  const meters = extractQuotaMeters(
    { rateLimits: { primary: { remainingPercent: 80, windowDurationMins: 300, resetsAt: base + 90 * MIN } } },
    undefined,
    undefined,
    { now: base, lang: 'zh-CN', compact: true },
  ).meters
  assert.equal(meters[0]?.resetText, '1 小时 30 分后重置')
  assert.ok(meters[0]?.resetExact?.includes('2026'))

  // formatQuotaUpdated relative wording
  assert.equal(formatQuotaUpdated(base - 20_000, { now: base, lang: 'zh-CN' })?.text, '刚刚更新')
  assert.equal(formatQuotaUpdated(base - 5 * MIN, { now: base, lang: 'zh-CN' })?.text, '5 分钟前更新')
  assert.equal(formatQuotaUpdated(base - 3 * HOUR, { now: base, lang: 'en' })?.text, 'Updated 3h ago')
  assert.equal(formatQuotaUpdated(base - 2 * DAY, { now: base, lang: 'zh-CN' })?.text, '2 天前更新')
})
