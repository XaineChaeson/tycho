import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Fault } from '../src/contracts/errors.ts'
import { Host } from '../src/host/server.ts'
import {
  BACKUP_MANIFEST, BACKUP_MARKER, RESTORE_META_KEY, RESTORE_META_NS,
  backupRoute, createBackup, restoreBackup, runDoctor, verifyBackup,
} from '../src/modules/backup.ts'
import { writeAccountSecret } from '../src/modules/identity/secrets.ts'
import { ensureDefaultVault, route as wikiRoute } from '../src/modules/wiki/index.ts'
import { Store } from '../src/store/store.ts'
import {
  installRelease, manageService, readReleaseState, renderServiceSpec, rollbackRelease,
} from '../src/cli/service.ts'

const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex')

async function startTestHost(data: string) {
  const secret = randomUUID()
  const host = new Host({ data, secret, nodes: {}, routes: [wikiRoute, backupRoute()] })
  const url = await host.listen()
  let cookie = ''
  const req = async (path: string, body?: object, raw?: { data: Buffer; contentType: string }) => {
    const headers: Record<string, string> = { cookie, 'X-Tycho': '1', connection: 'close' }
    if (raw) headers['content-type'] = raw.contentType
    const res = await fetch(`${url}/api/${path}`, {
      method: body || raw ? 'POST' : 'GET',
      body: raw ? new Uint8Array(raw.data) : body ? JSON.stringify(body) : undefined,
      headers,
    })
    if (!cookie) cookie = res.headers.get('set-cookie')?.split(';')[0] ?? ''
    return { status: res.status, ok: res.ok, body: (await res.json()) as any }
  }
  const api = async (path: string, body?: object) => {
    const r = await req(path, body)
    if (!r.ok) throw new Fault(r.body.error, r.status, r.body.code)
    return r.body
  }
  await api('login', { secret })
  return { host, api, req }
}

async function treeContains(dir: string, needle: string): Promise<boolean> {
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, e.name)
    if (e.isDirectory()) { if (await treeContains(full, needle)) return true }
    else if (e.isFile() && (await readFile(full)).toString('utf8').includes(needle)) return true
  }
  return false
}

test('Backup M4: online backup (SQLite + files + Git Wiki, secrets excluded) -> verify -> restore -> doctor -> confirm', async (t) => {
  const work = await mkdtemp(join(tmpdir(), 'tycho-backup-m4-'))
  const hosts: Host[] = []
  t.after(async () => {
    for (const h of hosts) await h.close().catch(() => {})
    await rm(work, { recursive: true, force: true, maxRetries: 10 })
  })
  const liveData = join(work, 'live'), restoredData = join(work, 'restored')
  await mkdir(liveData, { recursive: true })

  const { host, api, req } = await startTestHost(liveData)
  hosts.push(host)
  const proj = host.hub.project({ name: 'Atlas' })
  const topic = host.store.putTopic({ id: 'topic-1', project: proj.id, name: 'Runbook', node: 'local', driver: 'codex', cwd: liveData, settings: {}, updated: Date.now() })
  host.store.insertEntryEvent(topic.id, { type: 'user', id: 'u1', text: 'backup durability check' }, Date.now())
  host.store.putRule({
    id: 'rule-1', project: proj.id, topic: topic.id, title: 'Daily', text: 'ping',
    binding: '', next: Date.now() + 60_000, cron: '0 * * * *', tz: 'UTC', missed: 'skip', enabled: true,
  })

  // Upload attachment + commit real Git Wiki page + write secrets/
  const fileBytes = Buffer.from('Tycho attachment payload\nline-2\n', 'utf8')
  const uploaded = await req(`upload?project=${encodeURIComponent(proj.id)}&name=notes.txt`, undefined, { data: fileBytes, contentType: 'text/plain' })
  assert.equal(uploaded.ok, true)
  const storedFilePath = uploaded.body.path as string

  const vault = await ensureDefaultVault(host.hub)
  const savedPage = await api('wiki/page', {
    project: proj.id, vault_id: vault.id, path: 'ops/recovery.md',
    content: '# Recovery Plan\n\nVerified via git bundle.\n', rationale: 'seed recovery doc',
  })
  const expectedWikiCommit = savedPage.commit as string

  const secretNeedle = 'SUPER_SECRET_API_KEY_DO_NOT_BACKUP_9981'
  await writeAccountSecret(liveData, 'acct-secret-01', secretNeedle)
  await writeFile(join(liveData, 'secrets', 'passphrase'), `scrypt:salt:${secretNeedle}`, { mode: 0o600 })

  // Online backup via HTTP route POST /api/backup + GET /api/backups
  const onlineRes = await api('backup', { label: 'pre-upgrade' })
  assert.equal(onlineRes.ok, true)
  assert.equal(onlineRes.manifest.files.length, 1)
  assert.equal(onlineRes.manifest.wikis.length, 1)
  assert.deepEqual(onlineRes.manifest.excluded, ['secrets'])
  assert.ok(existsSync(join(onlineRes.backupDir, BACKUP_MARKER)) && existsSync(join(onlineRes.backupDir, BACKUP_MANIFEST)))
  assert.equal(existsSync(join(onlineRes.backupDir, 'secrets')), false)
  assert.equal(await treeContains(onlineRes.backupDir, secretNeedle), false)

  const listed = await api('backups')
  assert.equal(listed.backups.length, 1)
  assert.equal(listed.backups[0].label, 'pre-upgrade')
  assert.equal(listed.restorePending, null)

  // Standalone createBackup + verifyBackup
  const standaloneDir = join(work, 'backup-standalone')
  const created = await createBackup(liveData, standaloneDir, { store: host.store, label: 'cli-snap' })
  assert.equal(created.ok, true)
  assert.equal(await treeContains(standaloneDir, secretNeedle), false)
  const verified = await verifyBackup(standaloneDir)
  assert.equal(verified.ok, true)
  assert.equal(verified.checkedFiles, 1)
  assert.equal(verified.checkedWikis, 1)
  assert.deepEqual(verified.errors, [])

  // Tampering backed-up file or injecting secrets/ MUST fail verifyBackup and block restoreBackup
  const tamperedDir = join(work, 'backup-tampered')
  await cp(standaloneDir, tamperedDir, { recursive: true })
  await writeFile(join(tamperedDir, 'files', storedFilePath), 'TAMPERED!')
  const badVerify = await verifyBackup(tamperedDir)
  assert.equal(badVerify.ok, false)
  assert.ok(badVerify.errors.some((e) => e.includes('校验不匹配')))
  await mkdir(join(tamperedDir, 'secrets'), { recursive: true })
  assert.ok((await verifyBackup(tamperedDir)).errors.some((e) => e.includes('secrets/')))
  await assert.rejects(restoreBackup(tamperedDir, join(work, 'should-not-exist')), (e: any) => e instanceof Fault && e.code === 'BACKUP_VERIFY_FAILED')

  // Refuses to overwrite non-empty existing live directory
  await assert.rejects(restoreBackup(standaloneDir, liveData), (e: any) => e instanceof Fault && e.status === 409 && e.code === 'RESTORE_TARGET_NOT_EMPTY')

  // Full verified restore -> paused schedule rules + meta_kv('restore','pending') + intact files & wiki
  const restored = await restoreBackup(standaloneDir, restoredData)
  assert.equal(restored.ok, true)
  assert.equal(restored.pausedRules, 1)
  assert.equal(restored.restoredFiles, 1)
  assert.equal(restored.restoredWikis, 1)
  assert.equal(restored.restorePending.status, 'pending')
  assert.equal(existsSync(join(restoredData, 'secrets')), false)
  assert.deepEqual(await readFile(join(restoredData, 'files', storedFilePath)), fileBytes)

  const restoredWikiDir = join(restoredData, 'wiki', vault.id)
  assert.equal(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: restoredWikiDir, encoding: 'utf8', windowsHide: true }).trim(), expectedWikiCommit)
  assert.match(await readFile(join(restoredWikiDir, 'ops', 'recovery.md'), 'utf8'), /Verified via git bundle/)

  const restoredStore = new Store(join(restoredData, 'host.db'))
  try {
    assert.equal(restoredStore.getProject(proj.id)?.name, 'Atlas')
    assert.equal(restoredStore.searchEvents('durability').length, 1)
    assert.equal(restoredStore.getRule<{ enabled: boolean }>('rule-1')?.enabled, false)
    assert.equal(restoredStore.getMeta<any>(RESTORE_META_NS, RESTORE_META_KEY)?.status, 'pending')
  } finally { restoredStore.close() }

  // runDoctor checks SQLite, user_version, files, wiki, secrets, restore_review & --storage breakdown
  const doc1 = await runDoctor(restoredData, { storage: true })
  assert.equal(doc1.ok, true)
  assert.equal(doc1.schemaVersion, 1)
  assert.equal(doc1.restorePending?.status, 'pending')
  assert.equal(doc1.checks.find((c) => c.name === 'sqlite')?.status, 'ok')
  assert.equal(doc1.checks.find((c) => c.name === 'wiki')?.status, 'ok')
  assert.equal(doc1.checks.find((c) => c.name === 'restore_review')?.status, 'warn')
  assert.ok((doc1.storage?.totalBytes ?? 0) > 0 && (doc1.storage?.dbBytes ?? 0) > 0 && (doc1.storage?.wikiBytes ?? 0) > 0)

  // Orphaned file warning
  await writeFile(join(restoredData, 'files', 'orphan-stray.bin'), 'orphan')
  const fileCheck = (await runDoctor(restoredData)).checks.find((c) => c.name === 'files')
  assert.equal(fileCheck?.status, 'warn')
  assert.deepEqual(fileCheck?.details?.orphanedOnDisk, ['orphan-stray.bin'])
  await rm(join(restoredData, 'files', 'orphan-stray.bin'))

  // Boot Host on restoredData -> GET /api/doctor & POST /api/restore/confirm
  const restoredHost = await startTestHost(restoredData)
  hosts.push(restoredHost.host)
  assert.equal((await restoredHost.api('doctor?storage=1')).restorePending?.status, 'pending')
  const confirmed = await restoredHost.api('restore/confirm', { enableRules: true })
  assert.equal(confirmed.confirmed, true)
  assert.equal(confirmed.enabledRules, 1)
  assert.equal(restoredHost.host.store.getRule<{ enabled: boolean }>('rule-1')?.enabled, true)
  assert.equal((await restoredHost.api('doctor')).restorePending, null)
})

test('Service M4: renderServiceSpec (linux/darwin/win32) + manageService dryRun (zero OS mutation)', async (t) => {
  const fakeHome = await mkdtemp(join(tmpdir(), 'tycho-svc-m4-'))
  t.after(() => rm(fakeHome, { recursive: true, force: true, maxRetries: 5 }))
  const common = {
    name: 'tycho-host', execPath: '/usr/local/bin/node', args: ['/opt/tycho/main.ts', 'host', '/etc/tycho/host.json'],
    workingDir: '/opt/tycho', homeDir: fakeHome, dataDir: join(fakeHome, 'data'), env: { NODE_ENV: 'production' },
  }

  const linux = renderServiceSpec('linux', common)
  assert.match(linux.unitPath, /systemd[\\/]user[\\/]tycho-host\.service$/)
  assert.match(linux.content, /\[Unit\][\s\S]*\[Service\][\s\S]*ExecStart=\/usr\/local\/bin\/node[\s\S]*Environment=NODE_ENV=production[\s\S]*\[Install\]/)
  assert.equal(linux.commands.install[0], 'systemctl')

  const darwin = renderServiceSpec('darwin', common)
  assert.match(darwin.unitPath, /LaunchAgents[\\/]io\.tycho\.tycho-host\.plist$/)
  assert.match(darwin.content, /<!DOCTYPE plist[\s\S]*<string>io\.tycho\.tycho-host<\/string>[\s\S]*<key>ProgramArguments<\/key>/)
  assert.equal(darwin.commands.install[0], 'launchctl')

  const win = renderServiceSpec('win32', { ...common, execPath: 'C:\\Program Files\\nodejs\\node.exe' })
  assert.match(win.unitPath, /tycho-host\.task\.xml$/)
  assert.match(win.content, /<Task version="1\.2"[\s\S]*<LogonTrigger>[\s\S]*<Command>C:\\Program Files\\nodejs\\node\.exe<\/Command>/)
  assert.equal(win.commands.install[0], 'schtasks')

  assert.throws(() => renderServiceSpec('linux', { ...common, description: 'bad\nExecStart=/bin/evil' }), Fault)

  for (const platform of ['linux', 'darwin', 'win32'] as const) {
    const res = await manageService('install', { ...common, platform, dryRun: true })
    assert.equal(res.ok, true)
    assert.equal(res.dryRun, true)
    assert.deepEqual(res.executed, [])
    assert.ok(res.planned.length >= 2)
    assert.equal(existsSync(res.spec.unitPath), false)
  }
})

test('Updater M4: installRelease (SHA-256 verify + lockfile + atomic switch), mismatch reject, rollback & install scripts', async (t) => {
  const work = await mkdtemp(join(tmpdir(), 'tycho-upd-m4-'))
  t.after(() => rm(work, { recursive: true, force: true, maxRetries: 10 }))
  const appRoot = join(work, 'app')

  async function makeRelease(dir: string, version: string, payload: string, useSums = false) {
    await mkdir(join(dir, 'dist'), { recursive: true })
    const entry = `export const VERSION = '${version}'\n`
    await writeFile(join(dir, 'main.ts'), entry)
    await writeFile(join(dir, 'dist', 'app.js'), payload)
    const files = { 'main.ts': sha256(entry), 'dist/app.js': sha256(payload) }
    if (useSums) await writeFile(join(dir, 'SHA256SUMS'), Object.entries(files).map(([p, h]) => `${h}  ${p}`).join('\n') + '\n')
    else await writeFile(join(dir, 'manifest.json'), JSON.stringify({ version, files }, null, 2))
  }

  const v1Src = join(work, 'rel-1.0.0')
  await makeRelease(v1Src, '1.0.0', 'console.log("v1")\n', false)
  const r1 = await installRelease(v1Src, appRoot)
  assert.equal(r1.version, '1.0.0')
  assert.equal(r1.previous, null)
  assert.equal(r1.verifiedFiles, 2)
  assert.equal(existsSync(join(appRoot, 'install.lock')), false)
  assert.match(await readFile(join(appRoot, 'current', 'dist', 'app.js'), 'utf8'), /v1/)

  // Tampered v2 rejected on SHA-256 mismatch; current remains on 1.0.0
  const v2Bad = join(work, 'rel-2.0.0-bad')
  await makeRelease(v2Bad, '2.0.0', 'console.log("v2")\n', true)
  await writeFile(join(v2Bad, 'dist', 'app.js'), 'console.log("EVIL")\n')
  await assert.rejects(installRelease(v2Bad, appRoot, { version: '2.0.0' }), (e: any) => e instanceof Fault && e.code === 'RELEASE_CHECKSUM_MISMATCH')
  assert.equal((await readReleaseState(appRoot)).current, '1.0.0')

  // Valid v2 switches current -> 2.0.0 and preserves previous -> 1.0.0
  const v2Src = join(work, 'rel-2.0.0')
  await makeRelease(v2Src, '2.0.0', 'console.log("v2")\n', true)
  const r2 = await installRelease(v2Src, appRoot, { version: '2.0.0' })
  assert.equal(r2.version, '2.0.0')
  assert.equal(r2.previous, '1.0.0')
  assert.match(await readFile(join(appRoot, 'current', 'dist', 'app.js'), 'utf8'), /v2/)
  assert.match(await readFile(join(appRoot, 'previous', 'dist', 'app.js'), 'utf8'), /v1/)

  // Active lock blocks rollback; stale PID lock is recovered automatically
  await writeFile(join(appRoot, 'install.lock'), JSON.stringify({ pid: process.pid, action: 'busy' }))
  await assert.rejects(rollbackRelease(appRoot), (e: any) => e instanceof Fault && e.code === 'INSTALL_LOCKED')
  await writeFile(join(appRoot, 'install.lock'), JSON.stringify({ pid: 999_999_991, action: 'stale' }))

  const rb = await rollbackRelease(appRoot)
  assert.equal(rb.current, '1.0.0')
  assert.equal(rb.rolledBackFrom, '2.0.0')
  assert.equal(rb.previous, '2.0.0')
  assert.equal(existsSync(join(appRoot, 'install.lock')), false)
  assert.match(await readFile(join(appRoot, 'current', 'dist', 'app.js'), 'utf8'), /v1/)

  const sh = await readFile(join(import.meta.dirname, '..', 'install', 'install.sh'), 'utf8')
  const ps1 = await readFile(join(import.meta.dirname, '..', 'install', 'install.ps1'), 'utf8')
  assert.match(sh, /--version[\s\S]*--prefix[\s\S]*--tarball[\s\S]*sha256sum[\s\S]*doctor/)
  assert.match(ps1, /\$Version[\s\S]*\$Prefix[\s\S]*\$Tarball[\s\S]*Get-FileHash -Algorithm SHA256[\s\S]*doctor/)
})
