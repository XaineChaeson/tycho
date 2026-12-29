import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { QuotaEntry } from '../src/modules/identity/groups.ts'
import { dedupeQuotaEntries, extractQuotaMeters, normalizeIdentity } from '../src/web/lib/quota.ts'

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
