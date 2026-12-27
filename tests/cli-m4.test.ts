import assert from 'node:assert/strict'
import { fork, spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { TYCHO_VERSION } from '../src/contracts/protocol.ts'
import { runCli, startHost, startNode } from '../src/cli/main.ts'
import { acquireLock, lockFilePath, readLock, releaseLock } from '../src/cli/pairing.ts'
import { Hub } from '../src/host/hub.ts'
import { save as wikiSave, location as wikiLocation, checkout as wikiCheckout } from '../src/modules/wiki/git.ts'
import { ensureDefaultVault } from '../src/modules/wiki/index.ts'
import { Store } from '../src/store/store.ts'
import { until } from './rig.ts'

function captureCli() {
  const stdout: string[] = []
  const stderr: string[] = []
  return {
    stdout,
    stderr,
    io: { stdout: (s: string) => stdout.push(s), stderr: (s: string) => stderr.push(s) },
  }
}

async function createReleaseFixture(dir: string, version: string, content: string) {
  await mkdir(dir, { recursive: true })
  const payload = Buffer.from(content, 'utf8')
  await writeFile(join(dir, 'app.txt'), payload)
  const sha256 = createHash('sha256').update(payload).digest('hex')
  await writeFile(join(dir, 'manifest.json'), JSON.stringify({ version, files: { 'app.txt': sha256 } }, null, 2))
}

test('CLI --help, version, init, lockfile stale-PID recovery, and mcp install/status/remove', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'tycho-cli-m4-basic-'))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }))

  // 1. --help & version
  const helpCap = captureCli()
  await runCli(['--help'], helpCap.io)
  assert.match(helpCap.stdout.join('\n'), /Usage: tycho <command>/)
  assert.match(helpCap.stdout.join('\n'), /backup <dataDir>/)

  const verCap = captureCli()
  await runCli(['version'], verCap.io)
  assert.equal(verCap.stdout[0], TYCHO_VERSION)

  // 2. init creates 0o600 host.json & node.json
  const cfgDir = join(root, 'cfg')
  await runCli(['init', cfgDir], captureCli().io)
  assert.ok(existsSync(join(cfgDir, 'host.json')) && existsSync(join(cfgDir, 'node.json')))

  // 3. PID lockfile: stale PID detection & automatic recovery + live PID collision rejection
  const lockDir = join(root, 'locks')
  await mkdir(lockDir, { recursive: true })
  await writeFile(lockFilePath(lockDir, 'host'), JSON.stringify({ pid: 999_999_999, role: 'host', startedAt: 1, version: '0.0.1' }))
  const stale = await readLock(lockDir, 'host')
  assert.ok(stale && stale.alive === false)

  const acquired = await acquireLock(lockDir, 'host', { port: 41234, url: 'http://127.0.0.1:41234' })
  assert.equal(acquired.pid, process.pid)
  assert.equal(acquired.alive, true)

  // Live foreign-PID lock must reject with LOCK_HELD
  const sleeper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
  t.after(() => { try { sleeper.kill('SIGKILL') } catch {} })
  assert.ok(sleeper.pid)
  await writeFile(lockFilePath(lockDir, 'node'), JSON.stringify({ pid: sleeper.pid, role: 'node', startedAt: Date.now(), version: TYCHO_VERSION }))
  await assert.rejects(() => acquireLock(lockDir, 'node'), (err: any) => err.code === 'LOCK_HELD')
  sleeper.kill('SIGKILL')
  await once(sleeper, 'exit')
  const recovered = await acquireLock(lockDir, 'node', { nodeId: 'n1' })
  assert.equal(recovered.pid, process.pid)
  assert.equal(await releaseLock(lockDir, 'host'), true)
  assert.equal(await releaseLock(lockDir, 'node'), true)
  assert.equal(await readLock(lockDir, 'host'), null)

  // 4. mcp install / status / remove in isolated temp homeDir
  const fakeHome = join(root, 'home')
  const inst = (await runCli(['mcp', 'install', 'codex', '--home', fakeHome, '--url', 'http://127.0.0.1:39999', '--json'], captureCli().io)) as any[]
  assert.equal(inst[0].installed, true)
  const st1 = (await runCli(['mcp', 'status', 'codex', '--home', fakeHome, '--json'], captureCli().io)) as any[]
  assert.equal(st1[0].installed, true)
  assert.equal(st1[0].entry.env.TYCHO_MCP_URL, 'http://127.0.0.1:39999')
  const rem = (await runCli(['mcp', 'remove', 'codex', '--home', fakeHome, '--json'], captureCli().io)) as any[]
  assert.equal(rem[0].removed, true)
  const st2 = (await runCli(['mcp', 'status', 'codex', '--home', fakeHome, '--json'], captureCli().io)) as any[]
  assert.equal(st2[0].installed, false)
  const wMcp = (await runCli(['wiki-mcp', 'install', 'claude', '--home', fakeHome, '--json'], captureCli().io)) as any[]
  assert.equal(wMcp[0].installed, true)
  assert.equal(wMcp[0].entry.env.TYCHO_MCP_ENDPOINT, '/wiki-mcp')
})

test('CLI backup/restore/doctor, wiki offline ops, service --dry-run, and update/rollback', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'tycho-cli-m4-ops-'))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }))

  // Seed host data dir with SQLite DB, attachment, secret (must be excluded), and real Git Wiki vault
  const dataDir = join(root, 'host-data')
  const store = new Store(join(dataDir, 'host.db'))
  const hub = new Hub(store)
  store.putProject({ id: 'proj1', name: 'Alpha' })
  store.putRule({ id: 'r1', project: 'proj1', title: 'Daily', text: 'ping', binding: 'manual', next: null, tz: 'UTC', missed: 'skip', enabled: true })
  await mkdir(join(dataDir, 'files'), { recursive: true })
  await writeFile(join(dataDir, 'files', 'f1.txt'), 'hello-attachment')
  store.putFile({ path: 'f1.txt', name: 'f1.txt', project: 'proj1', size: 16, mime: 'text/plain' })
  await mkdir(join(dataDir, 'secrets'), { recursive: true })
  await writeFile(join(dataDir, 'secrets', 'passphrase'), 'top-secret')

  const vault = await ensureDefaultVault(hub, { projects: ['proj1'] })
  const vDir = wikiLocation(hub, vault.id)
  const baseCommit = await wikiCheckout(vDir, vault)
  const c1 = await wikiSave(vDir, baseCommit, 'projects/proj1/guide.md', '# Guide\n\nV1', 'add guide v1')
  const c2 = await wikiSave(vDir, c1.commit, 'projects/proj1/guide.md', '# Guide\n\nV2', 'update guide v2')
  store.close()

  // 1. Offline wiki CLI: list, log, lint, revert
  const wList = (await runCli(['wiki', 'list', '--data', dataDir], captureCli().io)) as any
  assert.equal(wList.vaults.length, 1)
  assert.equal(wList.vaults[0].pages[0].path, 'projects/proj1/guide.md')
  const wLog = (await runCli(['wiki', 'log', '--data', dataDir, '--vault', vault.id, '--limit', '5'], captureCli().io)) as any
  assert.equal(wLog.commits[0].commit, c2.commit)
  const wLint = (await runCli(['wiki', 'lint', '--data', dataDir, '--vault', vault.id], captureCli().io)) as any
  assert.equal(wLint.ok, true)
  const wRev = (await runCli(['wiki', 'revert', c2.commit, '--data', dataDir, '--vault', vault.id], captureCli().io)) as any
  assert.equal(wRev.mode, 'reverted')

  // 2. backup -> verify -> restore -> doctor --storage
  const backupDir = join(root, 'backup-1')
  const bRes = (await runCli(['backup', dataDir, backupDir, '--label', 'cli-test'], captureCli().io)) as any
  assert.equal(bRes.ok, true)
  assert.equal(existsSync(join(backupDir, 'secrets')), false)

  const restoreDir = join(root, 'restored-data')
  const rRes = (await runCli(['restore', '--from', backupDir, '--to', restoreDir], captureCli().io)) as any
  assert.equal(rRes.ok, true)
  assert.equal(rRes.pausedRules, 1)
  assert.equal(await readFile(join(restoreDir, 'files', 'f1.txt'), 'utf8'), 'hello-attachment')

  const docCap = captureCli()
  const docRes = (await runCli(['doctor', restoreDir, '--storage'], docCap.io)) as any
  assert.equal(docRes.ok, true)
  assert.ok(docRes.restorePending && docRes.storage.totalBytes > 0)
  assert.ok(docRes.checks.some((c: any) => c.name === 'storage'))

  // 3. service install --dry-run (never touches live OS scheduler)
  const svcRes = (await runCli(['service', 'install', '--dry-run', '--platform', 'linux', '--home', join(root, 'svc-home')], captureCli().io)) as any
  assert.equal(svcRes.ok, true)
  assert.equal(svcRes.dryRun, true)
  assert.deepEqual(svcRes.executed, [])
  assert.match(svcRes.spec.content, /\[Unit\]/)

  // 4. update + rollback CLI
  const rel1 = join(root, 'rel-1')
  const rel2 = join(root, 'rel-2')
  const appRoot = join(root, 'app')
  await createReleaseFixture(rel1, '3.0.1', 'build-1')
  await createReleaseFixture(rel2, '3.0.2', 'build-2')

  const u1 = (await runCli(['update', '--from', rel1, '--app-root', appRoot], captureCli().io)) as any
  assert.equal(u1.version, '3.0.1')
  const u2 = (await runCli(['update', '--from', rel2, '--app-root', appRoot], captureCli().io)) as any
  assert.equal(u2.version, '3.0.2')
  assert.equal(u2.previous, '3.0.1')
  assert.equal(await readFile(join(appRoot, 'current', 'app.txt'), 'utf8'), 'build-2')

  const rb = (await runCli(['rollback', '--app-root', appRoot], captureCli().io)) as any
  assert.equal(rb.current, '3.0.1')
  assert.equal(await readFile(join(appRoot, 'current', 'app.txt'), 'utf8'), 'build-1')
})

test('CLI status --json, open one-time login link, backupRoute, stop daemon, and 6-digit node join E2E', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tycho-cli-m4-live-'))
  const hostDir = join(root, 'host-box')
  await mkdir(hostDir, { recursive: true })
  const secret = randomBytes(24).toString('hex')
  const hostCfgPath = join(hostDir, 'host.json')
  await writeFile(hostCfgPath, JSON.stringify({ data: join(hostDir, 'host'), secret, nodes: {}, port: 0 }), { mode: 0o600 })

  const started = await startHost(hostCfgPath)
  let child: ReturnType<typeof fork> | undefined
  try {

  // 1. status --json verifies lockfile + live /api/health + /api/maintenance
  const stCap = captureCli()
  const status = (await runCli(['status', hostDir, '--json'], stCap.io)) as any
  assert.equal(status.host.running, true)
  assert.equal(status.host.pid, process.pid)
  assert.equal(status.host.reachable, true)
  assert.equal(status.host.health.ok, true)
  assert.equal(status.host.maintenance.state, 'running')
  assert.equal(JSON.parse(stCap.stdout.join('')).host.url, started.url)

  // 2. open mints a one-time login URL that sets a valid session cookie and cannot be reused
  const openCap = captureCli()
  const minted = (await runCli(['open', hostDir, '--json'], openCap.io)) as { token: string; url: string; expiresAt: number }
  assert.ok(minted.url.startsWith(`${started.url}/login?token=`))
  const loginRes = await fetch(minted.url, { redirect: 'manual' })
  assert.equal(loginRes.status, 302)
  const cookie = loginRes.headers.get('set-cookie')?.split(';')[0] ?? ''
  assert.match(cookie, /^tycho=/)

  // Session cookie authenticates /api/doctor (verifies backupRoute is mounted on createHost!)
  const doctorRes = await fetch(`${started.url}/api/doctor`, { headers: { cookie } })
  assert.equal(doctorRes.status, 200)
  assert.equal(((await doctorRes.json()) as any).ok, true)

  // Reusing the one-time token fails with 401
  const replayRes = await fetch(minted.url, { redirect: 'manual' })
  assert.equal(replayRes.status, 401)

  // 3. 6-digit node join end-to-end against the isolated Host -> approve -> paired node connects online!
  const nodeDir = join(root, 'paired-node')
  const workDir = join(root, 'workspace')
  await mkdir(workDir, { recursive: true })

  const joinCap = captureCli()
  const joinPromise = runCli(
    ['node', 'join', started.url, '--dir', nodeDir, '--name', 'LabBox', '--folder', workDir, '--poll-interval', '40', '--timeout', '15000', '--json'],
    joinCap.io,
  ) as Promise<any>

  // Wait for 6-digit admission to appear on Host, then approve via /api/admissions/decide
  const pending = await until(async () => {
    const res = await fetch(`${started.url}/api/admissions`, { headers: { cookie } })
    const body = (await res.json()) as { items: Array<{ id: string; code: string; kind: string; state: string }> }
    return body.items.find((a) => a.kind === 'node' && a.state === 'pending') ?? null
  })
  assert.match(pending.code, /^\d{6}$/)

  const decideRes = await fetch(`${started.url}/api/admissions/decide`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-tycho': '1', cookie },
    body: JSON.stringify({ id: pending.id, decision: 'approve', nodeId: 'lab-1' }),
  })
  assert.equal(decideRes.status, 200)

  const joined = await joinPromise
  assert.equal(joined.nodeId, 'lab-1')
  assert.equal(joined.code, pending.code)
  assert.match(joinCap.stderr.join('\n'), new RegExp(pending.code))

  const writtenCfg = JSON.parse(await readFile(join(nodeDir, 'node.json'), 'utf8'))
  assert.equal(writtenCfg.id, 'lab-1')
  assert.equal(writtenCfg.url, started.url)
  assert.ok(typeof writtenCfg.secret === 'string' && writtenCfg.secret.length >= 32)
  if (process.platform !== 'win32') {
    assert.equal((await stat(join(nodeDir, 'node.json'))).mode & 0o777, 0o600)
  }

  // Boot the newly paired node and prove it authenticates and goes online on the Host!
  const liveNode = await startNode(join(nodeDir, 'node.json'))
  try {
    await until(async () => {
      const state = (await (await fetch(`${started.url}/api/state`, { headers: { cookie } })).json()) as { nodes: Array<{ id: string; online: boolean }> }
      return state.nodes.some((n) => n.id === 'lab-1' && n.online)
    })
    const ns = (await runCli(['node', 'status', nodeDir, '--json'], captureCli().io)) as any
    assert.equal(ns.running, true)
    assert.equal(ns.nodeId, 'lab-1')
  } finally {
    await liveNode.close()
  }

  // node leave removes node.json cleanly
  const left = (await runCli(['node', 'leave', nodeDir, '--json'], captureCli().io)) as any
  assert.equal(left.left, true)
  assert.equal(left.removedConfig, true)
  assert.equal(existsSync(join(nodeDir, 'node.json')), false)

  // 4. Child-process Host + `tycho stop` graceful drain & lockfile cleanup
  const childDir = join(root, 'child-host')
  await mkdir(childDir, { recursive: true })
  const childCfg = join(childDir, 'host.json')
  await writeFile(childCfg, JSON.stringify({ data: join(childDir, 'host'), secret, nodes: {}, port: 0 }), { mode: 0o600 })
  child = fork(join(import.meta.dirname, '../main.ts'), ['host', childCfg], { silent: true, execArgv: [] })
  let childErr = ''
  child.stderr?.on('data', (d) => { childErr += String(d) })
  const childUrl = String((await once(child.stdout!, 'data'))[0]).trim()
  assert.match(childUrl, /^http:\/\/127\.0\.0\.1:\d+$/, childErr)

  const stopped = (await runCli(['stop', childDir], captureCli().io)) as any
  assert.equal(stopped.stopped, true)
  assert.equal(stopped.drained, true)
  assert.equal(await readLock(childDir, 'host'), null)
  if (child.exitCode === null && child.signalCode === null) await once(child, 'exit')
  } finally {
    try { child?.kill('SIGKILL') } catch {}
    await started.close()
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
})
