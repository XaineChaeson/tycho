import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, win32 } from 'node:path'
import test from 'node:test'
import { prepareNodeDrivers } from '../src/cli/main.ts'
import type { Driver } from '../src/contracts/api.ts'
import type { HarnessAdapter, InstalledDriver } from '../src/contracts/native.ts'
import { dsh, dshAdapter } from '../src/drivers/dsh.ts'
import { registerAdapter, unregisterAdapter } from '../src/drivers/registry.ts'
import { DriverUpdateManager } from '../src/host/driver-updates.ts'
import { Hub } from '../src/host/hub.ts'
import { createNodeConfigWriter } from '../src/node/config.ts'
import {
  collectDshCandidates,
  compareDshSemver,
  findNewerDshCandidate,
  resolveDriverPath,
  type DshCandidateOptions,
} from '../src/node/driver-paths.ts'
import { Inspector } from '../src/node/inspector.ts'
import { AgentNode, type NodeConfig } from '../src/node/node.ts'
import { Store } from '../src/store/store.ts'

function cleanDir(dir: string): void {
  rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 })
}

function mkDshWrapper(dir: string, version: string): string {
  mkdirSync(dir, { recursive: true })
  const js = join(dir, 'dsh-mock.cjs')
  writeFileSync(
    js,
    [
      'const a = process.argv.slice(2);',
      `if (a.includes('--version')) { console.log(${JSON.stringify(version)}); process.exit(0); }`,
      'if (a.includes("--dump-default-config")) { console.log(""); process.exit(0); }',
      'process.exit(0);',
    ].join('\n'),
    'utf8',
  )
  if (process.platform === 'win32') {
    const cmd = join(dir, 'dsh.cmd')
    writeFileSync(cmd, `@echo off\r\n"${process.execPath}" "${js}" %*\r\n`, 'utf8')
    return cmd
  }
  const sh = join(dir, 'dsh')
  writeFileSync(sh, `#!/bin/sh\nexec "${process.execPath}" "${js}" "$@"\n`, 'utf8')
  chmodSync(sh, 0o755)
  return sh
}

async function waitUntil(pred: () => boolean, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!pred()) {
    if (Date.now() > deadline) throw new Error('waitUntil timed out')
    await new Promise((r) => setTimeout(r, 15))
  }
}

test('dsh candidate discovery & findNewerDshCandidate: Windows/macOS paths, semver, dedupe, max-4 cap & broken-path recovery', async () => {
  assert.ok(compareDshSemver('0.4.0-rc.1', '0.2.2-rc.5') > 0)
  assert.ok(compareDshSemver('0.4.0-rc.10', '0.4.0-rc.2') > 0)
  assert.ok(compareDshSemver('0.4.0', '0.4.0-rc.1') > 0)
  assert.equal(compareDshSemver('0.4.0-rc.1', '0.4.0-rc.1'), 0)

  const oldWin = 'D:\\software\\dsh\\resources\\runtime\\cli\\bin\\dsh.cmd'
  const desktopWin = 'C:\\Users\\alice\\AppData\\Local\\Programs\\DeepSeek Harness\\resources\\runtime\\cli\\bin\\dsh.cmd'
  const regRoot = 'E:\\Custom\\DeepSeek Harness'
  const regWin = win32.join(regRoot, 'resources', 'runtime', 'cli', 'bin', 'dsh.cmd')
  const pathOldWin = 'D:\\legacy\\bin\\dsh.cmd'
  const tychoWin = 'C:\\Users\\alice\\.tycho\\cli\\bin\\dsh.cmd'

  const winFiles = new Set([oldWin, desktopWin, regWin, pathOldWin, tychoWin].map((p) => p.toLowerCase()))
  const versions = new Map<string, string>([
    [oldWin.toLowerCase(), '0.2.2-rc.5'],
    [desktopWin.toLowerCase(), '0.4.0-rc.1'],
    [regWin.toLowerCase(), '0.3.1-rc.2'],
    [pathOldWin.toLowerCase(), '0.1.9'],
    [tychoWin.toLowerCase(), '0.2.5'],
  ])
  const probed: string[] = []
  const winOpts: DshCandidateOptions = {
    platform: 'win32',
    homeDir: 'C:\\Users\\alice',
    env: {
      LOCALAPPDATA: 'C:\\Users\\alice\\AppData\\Local',
      PATH: `D:\\software\\dsh\\resources\\runtime\\cli\\bin;D:\\legacy\\bin;C:\\Users\\alice\\AppData\\Local\\Programs\\DeepSeek Harness\\resources\\runtime\\cli\\bin`,
      PATHEXT: '.COM;.EXE;.BAT;.CMD',
    },
    exists: (p) => winFiles.has(p.replace(/\//g, '\\').toLowerCase()),
    readRegistry: async () => [regRoot],
    probeVersion: async (candidatePath) => {
      probed.push(candidatePath)
      return versions.get(candidatePath.replace(/\//g, '\\').toLowerCase())
    },
  }

  // Deduplicated candidate order: current -> Desktop -> registry -> PATH -> ~/.tycho/cli/bin
  const collected = await collectDshCandidates(oldWin, winOpts)
  assert.equal(collected.length, 5)
  assert.equal(collected[0]!.command.toLowerCase(), oldWin.toLowerCase())
  assert.equal(collected[1]!.command.toLowerCase(), desktopWin.toLowerCase())
  assert.equal(collected[2]!.command.toLowerCase(), regWin.toLowerCase())

  // Upgrades from pinned 0.2.2-rc.5 to Desktop 0.4.0-rc.1 (and never re-probes current!)
  const match = await findNewerDshCandidate({
    ...winOpts,
    currentCommand: oldWin,
    currentResolvedPath: oldWin,
    currentVersion: '0.2.2-rc.5',
    currentAvailable: true,
  })
  assert.ok(match)
  assert.equal(match.command.toLowerCase(), desktopWin.toLowerCase())
  assert.equal(match.resolvedPath.toLowerCase(), desktopWin.toLowerCase())
  assert.equal(match.version, '0.4.0-rc.1')
  assert.equal(probed.length, 4)
  assert.equal(probed.some((p) => p.toLowerCase() === oldWin.toLowerCase()), false)

  // Already on newest -> returns undefined (never downgrades)
  const alreadyLatest = await findNewerDshCandidate({
    ...winOpts,
    currentCommand: desktopWin,
    currentResolvedPath: desktopWin,
    currentVersion: '0.4.0-rc.1',
    currentAvailable: true,
  })
  assert.equal(alreadyLatest, undefined)

  // Broken/missing current path -> recovers to highest working candidate
  const recovered = await findNewerDshCandidate({
    ...winOpts,
    currentCommand: 'D:\\deleted\\dsh\\resources\\runtime\\cli\\bin\\dsh.cmd',
    currentResolvedPath: undefined,
    currentVersion: undefined,
    currentAvailable: false,
  })
  assert.ok(recovered)
  assert.equal(recovered.command.toLowerCase(), desktopWin.toLowerCase())
  assert.equal(recovered.version, '0.4.0-rc.1')

  // Custom script launcher with prefix args is never auto-replaced
  const customSkipped = await findNewerDshCandidate({
    ...winOpts,
    currentCommand: 'C:\\Program Files\\nodejs\\node.exe',
    args: ['D:\\code\\mock-dsh.cjs'],
    currentVersion: '0.1.0',
    currentAvailable: true,
  })
  assert.equal(customSkipped, undefined)

  // macOS Desktop + ~/Applications + PATH + ~/.tycho/cli/bin discovery
  const macApp = '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh'
  const macUserApp = '/Users/bob/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh'
  const macTycho = '/Users/bob/.tycho/cli/bin/dsh'
  const macFiles = new Set([macApp, macUserApp, macTycho])
  const macMatch = await findNewerDshCandidate({
    platform: 'darwin',
    homeDir: '/Users/bob',
    env: { HOME: '/Users/bob', PATH: '/usr/local/bin' },
    exists: (p) => macFiles.has(p),
    probeVersion: async (p) => (p === macUserApp ? '0.5.0' : p === macApp ? '0.4.0-rc.1' : '0.3.0'),
    currentCommand: macTycho,
    currentResolvedPath: macTycho,
    currentVersion: '0.3.0',
    currentAvailable: true,
  })
  assert.ok(macMatch)
  assert.equal(macMatch.command, macUserApp)
  assert.equal(macMatch.version, '0.5.0')

  // Security & quoting: relative PATH / InstallLocation entries ('.', 'rel/bin') are NEVER probed,
  // while quoted Windows PATH entries ("C:\\Program Files\\...") are unquoted and resolved cleanly.
  const quotedDir = 'C:\\Program Files\\DeepSeek Harness\\bin'
  const quotedBin = `${quotedDir}\\dsh.cmd`
  const probedPaths: string[] = []
  const quoteFiles = new Set([quotedBin.toLowerCase(), 'dsh.cmd', '.\\dsh.cmd', 'rel\\bin\\dsh.cmd'])
  const quoteOpts: DshCandidateOptions = {
    platform: 'win32',
    homeDir: 'C:\\Users\\alice',
    env: {
      PATH: `.;rel\\bin;"${quotedDir}"`,
      PATHEXT: '.COM;.EXE;.BAT;.CMD',
    },
    readRegistry: async () => ['.', 'rel\\install'],
    exists: (filePath) => {
      probedPaths.push(filePath)
      return quoteFiles.has(filePath.replace(/\//g, '\\').toLowerCase())
    },
  }
  const resolvedQuoted = resolveDriverPath('dsh', quoteOpts.env, quoteOpts)
  assert.equal(resolvedQuoted?.toLowerCase(), quotedBin.toLowerCase())
  const collectedQuoted = await collectDshCandidates('dsh', quoteOpts)
  assert.deepEqual(collectedQuoted.map((c) => c.command.toLowerCase()), [quotedBin.toLowerCase()])
  assert.equal(
    probedPaths.some((p) => !win32.isAbsolute(p)),
    false,
    `Relative PATH/registry entries must never be probed, saw: ${probedPaths.filter((p) => !win32.isAbsolute(p)).join(', ')}`,
  )
})

test('prepareNodeDrivers & Inspector.reprobe_drivers: dsh self-heal updates driver, persists node.json, recovers broken path & ignores read-only save errors', async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'tycho-p18-heal-')))
  const ws = join(dir, 'ws')
  mkdirSync(ws, { recursive: true })
  t.after(() => cleanDir(dir))

  const fakeHome = join(dir, 'home')
  const fakeLocalAppData = join(fakeHome, 'AppData', 'Local')
  const oldBin = mkDshWrapper(join(dir, 'old-dsh', 'resources', 'runtime', 'cli', 'bin'), '0.2.2-rc.5')
  const newBinDir =
    process.platform === 'win32'
      ? join(fakeLocalAppData, 'Programs', 'DeepSeek Harness', 'resources', 'runtime', 'cli', 'bin')
      : process.platform === 'darwin'
        ? join(fakeHome, 'Applications', 'DeepSeek Harness.app', 'Contents', 'Resources', 'runtime', 'cli', 'bin')
        : join(fakeHome, '.tycho', 'cli', 'bin')
  const newBin = mkDshWrapper(newBinDir, '0.4.0-rc.1')
  const missingBin = join(dir, 'gone-dsh', process.platform === 'win32' ? 'dsh.cmd' : 'dsh')

  t.mock.method(dshAdapter, 'discover', async (installed: InstalledDriver) => {
    const cmd = installed.command.toLowerCase()
    if (cmd === oldBin.toLowerCase()) {
      return {
        available: true,
        version: '0.2.2-rc.5',
        login: true,
        controls: [{ id: 'model', label: 'Model', category: 'model' as const, options: [{ id: 'old-m', label: 'Old' }] }],
        probeStatus: 'ok' as const,
      }
    }
    if (cmd === newBin.toLowerCase()) {
      return {
        available: true,
        version: '0.4.0-rc.1',
        login: true,
        controls: [{ id: 'model', label: 'Model', category: 'model' as const, options: [{ id: 'new-m', label: 'New' }] }],
        probeStatus: 'ok' as const,
      }
    }
    return { available: false }
  })

  // 1. prepareNodeDrivers self-heals from pinned oldBin -> Desktop newBin and persists via saveDriverCommand
  const nodeJsonPath = join(dir, 'node.json')
  const initialSource = `${JSON.stringify({ id: 'n1', name: 'N1', data: join(dir, 'data'), url: 'http://127.0.0.1:1', secret: 's', folders: [ws], drivers: [{ id: 'dsh', adapter: 'dsh', label: 'DSH', command: oldBin }] }, null, 2)}\n`
  writeFileSync(nodeJsonPath, initialSource, 'utf8')
  const writer = createNodeConfigWriter(nodeJsonPath, initialSource)
  const savedCalls: Array<[string, string, string]> = []
  const dshCandidateOpts: DshCandidateOptions = {
    homeDir: fakeHome,
    env: {
      ...process.env,
      HOME: fakeHome,
      USERPROFILE: fakeHome,
      LOCALAPPDATA: fakeLocalAppData,
      PATH: join(dir, 'empty-path'),
    },
    readRegistry: async () => [],
  }

  const prepared = await prepareNodeDrivers(
    [{ id: 'dsh', adapter: 'dsh', label: 'DSH', command: oldBin }],
    ws,
    {
      saveDriverCommand: async (id, prev, next) => {
        savedCalls.push([id, prev, next])
        await writer.saveDriverCommand(id, prev, next)
      },
      dshCandidateOpts,
    },
  )
  assert.equal(prepared[0]!.command, newBin)
  assert.equal(prepared[0]!.version, '0.4.0-rc.1')
  assert.equal(prepared[0]!.resolvedPath, realpathSync(newBin))
  assert.equal(prepared[0]!.controls?.[0]?.options[0]?.id, 'new-m')
  assert.deepEqual(savedCalls, [['dsh', oldBin, newBin]])
  assert.equal(JSON.parse(readFileSync(nodeJsonPath, 'utf8')).drivers[0].command, newBin)

  // 2. Inspector reprobe_drivers heals broken missingBin -> newBin AND tolerates a throwing/read-only saveDriverCommand
  let changes = 0
  let attemptedReadOnlySave = false
  const cfg: NodeConfig = {
    id: 'n1',
    name: 'N1',
    data: join(dir, 'data'),
    url: 'http://127.0.0.1:1',
    secret: 's',
    folders: [ws],
    saveDriverCommand: async () => {
      attemptedReadOnlySave = true
      throw new Error('EACCES: read-only node.json')
    },
    drivers: [
      { id: 'dsh', adapter: 'dsh', label: 'DSH', command: missingBin, available: false, open: dsh },
    ],
  }
  const inspector = new Inspector(() => { changes++ }, { dshCandidateOpts })
  const reprobed = (await inspector.run(cfg, 'reprobe_drivers', '')) as Driver[]
  assert.equal(attemptedReadOnlySave, true)
  assert.equal(changes, 1)
  assert.equal(cfg.drivers[0]!.command, newBin)
  assert.equal(cfg.drivers[0]!.available, true)
  assert.equal(cfg.drivers[0]!.version, '0.4.0-rc.1')
  assert.equal(cfg.drivers[0]!.resolvedPath, realpathSync(newBin))
  assert.equal(reprobed[0]!.version, '0.4.0-rc.1')
  assert.equal(reprobed[0]!.resolvedPath, realpathSync(newBin))

  // 3. Race guard: an in-flight reprobe must NOT overwrite a driver if driver_update_run starts mid-reprobe,
  // and quietIfUnchanged skips updating drivers up front.
  const raceGate = Promise.withResolvers<void>()
  let raceDiscoverCalls = 0
  const raceAdapterId = 'p18-race-adapter'
  const raceAdapter: HarnessAdapter = {
    id: raceAdapterId,
    label: 'Race',
    open: async () => ({ async send() {}, async close() {} }),
    async discover() {
      raceDiscoverCalls++
      await raceGate.promise
      return { available: true, version: '0.1.0-stale', login: true, probeStatus: 'ok' }
    },
  }
  registerAdapter(raceAdapter)
  t.after(() => unregisterAdapter(raceAdapterId))

  const raceCfg: NodeConfig = {
    id: 'n-race',
    name: 'RaceNode',
    data: join(dir, 'race-data'),
    url: 'http://127.0.0.1:1',
    secret: 's',
    folders: [ws],
    drivers: [
      { id: 'race-drv', adapter: raceAdapterId, label: 'Race', command: process.execPath, version: '1.0.0', available: true, open: raceAdapter.open },
    ],
  }
  const raceInspector = new Inspector(() => {})
  const inflightReprobe = raceInspector.reprobeDrivers(raceCfg, 'race-drv')
  await waitUntil(() => raceDiscoverCalls === 1, 2_000)
  // Simulate concurrent driver_update_run beginning while reprobe is awaiting discover()
  raceInspector.updatingDrivers.add('race-drv')
  raceCfg.drivers[0]!.version = '2.0.0-upgraded'
  raceGate.resolve()
  await inflightReprobe
  assert.equal(raceCfg.drivers[0]!.version, '2.0.0-upgraded', 'in-flight reprobe must not overwrite upgrading driver')

  // quietIfUnchanged skips drivers currently in updatingDrivers up front (0 discover calls)
  const callsBeforeQuiet = raceDiscoverCalls
  await raceInspector.reprobeDrivers(raceCfg, '', { quietIfUnchanged: true })
  assert.equal(raceDiscoverCalls, callsBeforeQuiet, 'quietIfUnchanged must skip updatingDrivers up front')
  raceInspector.updatingDrivers.delete('race-drv')
})

test('DriverUpdateManager.checkUpdates() synchronously persists reprobe_drivers result without waiting for WS profile and exposes resolvedPath & checkedAt', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-p18-host-'))
  const store = new Store(join(dir, 'host.db'))
  const hub = new Hub(store)
  const mgr = new DriverUpdateManager(hub, {
    enablePolicyTimer: false,
    fetchImpl: (async (url: string | URL) => {
      const s = String(url)
      const version = s.includes('dsh') ? '0.4.0-rc.1' : s.includes('codex') ? '0.180.0' : '2.2.0'
      return new Response(JSON.stringify({ version }), { status: 200, headers: { 'content-type': 'application/json' } })
    }) as typeof fetch,
  })
  t.after(() => {
    mgr.close()
    store.close()
    cleanDir(dir)
  })

  const oldPath = 'D:\\software\\dsh\\resources\\runtime\\cli\\bin\\dsh.cmd'
  const newPath = 'C:\\Users\\alice\\AppData\\Local\\Programs\\DeepSeek Harness\\resources\\runtime\\cli\\bin\\dsh.cmd'
  const initialMachine = {
    id: 'win-1',
    name: 'Windows Workstation',
    online: true,
    platform: 'win32',
    folders: ['D:\\code'],
    drivers: [
      { id: 'dsh', adapter: 'dsh', label: 'DSH', version: '0.2.2-rc.5', resolvedPath: oldPath, available: true },
    ],
  }

  // Simulate a live link that replies ONLY with inspect `result` (NO async `profile` packet!).
  let reprobeQueries = 0
  hub.connect(initialMachine, {
    deliver(packet) {
      if (packet.type === 'inspect' && packet.op === 'reprobe_drivers') {
        reprobeQueries++
        const call = hub.probe.get(packet.id)
        const freshDrivers: Driver[] = [
          {
            id: 'dsh',
            adapter: 'dsh',
            label: 'DSH',
            version: '0.4.0-rc.1',
            resolvedPath: newPath,
            available: true,
            updatePlan: { supported: false, method: 'dsh-desktop-unsupported', key: 'k-desktop', reason: 'Desktop' },
          },
        ]
        queueMicrotask(() => call?.resolve(freshDrivers))
      }
    },
    close() {},
  })

  const beforeSnap = await mgr.getSnapshot({ refreshUpstream: false })
  assert.equal(beforeSnap.matrix[0]!.drivers.dsh!.version, '0.2.2-rc.5')
  assert.equal(beforeSnap.matrix[0]!.drivers.dsh!.resolvedPath, oldPath)
  assert.equal(beforeSnap.matrix[0]!.drivers.dsh!.behind, true)
  assert.equal(typeof beforeSnap.checkedAt, 'number')

  const checked = await mgr.checkUpdates({ reprobe: true })
  assert.equal(reprobeQueries, 1)
  assert.deepEqual(checked.reprobedNodes, ['win-1'])

  // Stored machine and returned snapshot MUST already reflect 0.4.0-rc.1 + newPath immediately!
  const storedMachine = store.getMachine('win-1')
  assert.equal(storedMachine?.drivers[0]?.version, '0.4.0-rc.1')
  assert.equal(storedMachine?.drivers[0]?.resolvedPath, newPath)
  assert.equal(checked.matrix[0]!.drivers.dsh!.version, '0.4.0-rc.1')
  assert.equal(checked.matrix[0]!.drivers.dsh!.resolvedPath, newPath)
  assert.equal(checked.matrix[0]!.drivers.dsh!.behind, false)

  const maxUpstreamCheckedAt = Math.max(
    ...Object.values(checked.upstream)
      .map((u) => u.checkedAt)
      .filter((v): v is number => typeof v === 'number'),
  )
  assert.equal(checked.checkedAt, maxUpstreamCheckedAt)
})

test('AgentNode periodic idle reprobe: skips when unchanged, skips when busy, emits profile on change, and disables when reprobeIntervalMs=0', async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'tycho-p18-periodic-')))
  const customId = 'p18-periodic-adapter'
  let currentVersion = '1.0.0'
  let discoverCalls = 0
  const adapter: HarnessAdapter = {
    id: customId,
    label: 'Periodic',
    open: async () => ({ async send() {}, async close() {} }),
    async discover() {
      discoverCalls++
      return { available: true, version: currentVersion, login: true, probeStatus: 'ok' }
    },
  }
  const nodesToClose: AgentNode[] = []
  registerAdapter(adapter)
  t.after(async () => {
    for (const n of nodesToClose) await n.close().catch(() => {})
    unregisterAdapter(customId)
    cleanDir(dir)
  })

  const node = new AgentNode({
    id: 'n-periodic',
    name: 'Periodic Node',
    data: join(dir, 'node-data'),
    folders: [dir],
    url: 'http://127.0.0.1:1',
    secret: 's',
    reprobeIntervalMs: 35,
    drivers: [
      {
        id: 'drv1',
        adapter: customId,
        label: 'Periodic',
        command: process.execPath,
        version: '1.0.0',
        resolvedPath: realpathSync(process.execPath),
        available: true,
        login: true,
        open: adapter.open,
      },
    ],
  })
  nodesToClose.push(node)
  // Prevent real socket attempts while still exercising start()'s periodic reprobe timer.
  const sentProfiles: any[] = []
  ;(node as any).transportLink.start = () => {
    ;(node as any).transportLink.link = {
      open: true,
      transport: 'ws',
      send: (pkt: any) => {
        if (pkt.type === 'profile') sentProfiles.push(pkt)
      },
      close: () => {},
    }
  }
  // Initialize updatePlan to match what refreshDriver computes so initial pass is genuinely unchanged.
  await node.inspector.run(node.config, 'reprobe_drivers', '')
  sentProfiles.length = 0
  discoverCalls = 0

  node.start()

  // 1. Unchanged version -> periodic ticks run silently with ZERO profile packets sent!
  await waitUntil(() => discoverCalls >= 2, 2_000)
  assert.equal(sentProfiles.length, 0, 'unchanged periodic reprobe must send zero profile packets')

  // 2. While busy -> periodic reprobe is skipped completely!
  node.updatingDrivers.add('drv1')
  const callsWhileBusyStart = discoverCalls
  currentVersion = '1.1.0'
  await new Promise((r) => setTimeout(r, 120))
  assert.equal(discoverCalls, callsWhileBusyStart, 'periodic reprobe must skip while node is busy')
  assert.equal(node.config.drivers[0]!.version, '1.0.0')
  assert.equal(sentProfiles.length, 0)

  // 3. Once idle -> next tick discovers 1.1.0, emits ONE profile packet with version + resolvedPath, then stays quiet!
  node.updatingDrivers.delete('drv1')
  await waitUntil(() => sentProfiles.length >= 1, 2_000)
  assert.equal(node.config.drivers[0]!.version, '1.1.0')
  assert.equal(sentProfiles[0].machine.drivers[0].version, '1.1.0')
  assert.equal(sentProfiles[0].machine.drivers[0].resolvedPath, realpathSync(process.execPath))

  const callsAfterChange = discoverCalls
  await waitUntil(() => discoverCalls >= callsAfterChange + 2, 2_000)
  assert.equal(sentProfiles.length, 1, 'subsequent unchanged ticks must emit zero extra profile packets')

  await node.close()

  // 4. reprobeIntervalMs: 0 disables periodic timer completely
  const disabledNode = new AgentNode({
    id: 'n-disabled',
    name: 'Disabled Node',
    data: join(dir, 'node-data-2'),
    folders: [dir],
    url: 'http://127.0.0.1:1',
    secret: 's',
    reprobeIntervalMs: 0,
    drivers: [
      { id: 'drv1', adapter: customId, label: 'Periodic', command: process.execPath, open: adapter.open },
    ],
  })
  nodesToClose.push(disabledNode)
  ;(disabledNode as any).transportLink.start = () => {
    ;(disabledNode as any).transportLink.link = { open: true, transport: 'ws', send: () => {}, close: () => {} }
  }
  const beforeDisabled = discoverCalls
  disabledNode.start()
  await new Promise((r) => setTimeout(r, 100))
  assert.equal(discoverCalls, beforeDisabled, 'reprobeIntervalMs=0 must disable background reprobe timer')
  await disabledNode.close()
})
