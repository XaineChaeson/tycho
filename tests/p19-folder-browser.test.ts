import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, parse } from 'node:path'
import { test } from 'node:test'
import { chromium } from 'playwright-core'
import { createHost } from '../src/cli/main.ts'
import type { BrowseDirsResult, BrowseMkdirResult, FolderOpResult, State } from '../src/contracts/api.ts'
import { Fault } from '../src/contracts/errors.ts'
import type { Emit, Input } from '../src/contracts/native.ts'
import { route as inspectRoute } from '../src/host/routes/inspect.ts'
import { Host } from '../src/host/server.ts'
import { assertSafeDirName, assertValidBrowsePath, parseWindowsDrivesOutput } from '../src/node/fs-browse.ts'
import { Inspector } from '../src/node/inspector.ts'
import { AgentNode, type NodeConfig } from '../src/node/node.ts'
import { candidateAssets, until } from './rig.ts'

const executablePath = process.env.TYCHO_BROWSER
const shotDir = process.env.TYCHO_P19_SHOT_DIR

function makeNodeConfig(root: string, folders: string[]): NodeConfig {
  return {
    id: 'test-node',
    name: 'Test Node',
    data: join(root, 'node-data'),
    folders,
    drivers: [],
    url: 'http://127.0.0.1:1',
    secret: 'test-secret',
  }
}

test('P19 Track D: Inspector browse_dirs enumerates subdirs only, anchors, hidden filter, registered badges & truncation', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'tycho-p19-browse-'))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 6 }))

  const workspace = join(root, 'workspace')
  const projA = join(workspace, 'Beta')
  const projB = join(workspace, 'alpha')
  const projC = join(workspace, 'gamma')
  const hiddenDir = join(workspace, '.hidden-vault')
  const hiddenGit = join(workspace, '.git')
  await Promise.all([
    mkdir(projA, { recursive: true }),
    mkdir(projB, { recursive: true }),
    mkdir(projC, { recursive: true }),
    mkdir(hiddenDir, { recursive: true }),
    mkdir(hiddenGit, { recursive: true }),
  ])

  // Regular files & dotfiles MUST NEVER appear in browse_dirs results
  const secretFile = join(workspace, 'secret.txt')
  await writeFile(secretFile, 'top-secret', 'utf8')
  await writeFile(join(workspace, '.env'), 'API_KEY=123', 'utf8')

  // Create symlinks/junctions where supported to verify dir-only + broken-link resilience
  const externalDir = join(root, 'linked-target')
  await mkdir(externalDir, { recursive: true })
  const dirLink = join(workspace, 'delta-link')
  let createdDirLink = false
  try {
    await symlink(externalDir, dirLink, process.platform === 'win32' ? 'junction' : 'dir')
    createdDirLink = true
  } catch {
    // Symlink/junction creation unavailable on restricted host; skip link assertions
  }
  const brokenLink = join(workspace, 'zzz-broken-link')
  try {
    await symlink(join(root, 'nonexistent-target'), brokenLink, process.platform === 'win32' ? 'junction' : 'dir')
  } catch {
    // Ignore if unsupported
  }

  const realWorkspace = await realpath(workspace)
  const realProjA = await realpath(projA)
  const realHome = await realpath(homedir())

  // Pass duplicate registered folder entry to verify anchor deduplication
  const cfg = makeNodeConfig(root, [realProjA, realProjA])
  const inspector = new Inspector(() => {})

  // 1. Default omitted path lands in first registered folder's parent (workspace)
  const initial = (await inspector.run(cfg, 'browse_dirs', '{}')) as BrowseDirsResult
  assert.equal(initial.path, realWorkspace)
  assert.equal(initial.parent, await realpath(root))
  assert.equal(initial.platform, process.platform)
  assert.equal(initial.registered, false)
  assert.equal(initial.truncated, undefined)

  // Anchors: home, deduped registered, platform drive/root
  assert.ok(initial.anchors.some((a) => a.kind === 'home' && a.path === realHome))
  const regAnchors = initial.anchors.filter((a) => a.kind === 'registered')
  assert.equal(regAnchors.length, 1)
  assert.equal(regAnchors[0]!.path, realProjA)
  if (process.platform === 'win32') {
    const driveRoot = parse(realWorkspace).root.toLowerCase()
    assert.ok(initial.anchors.some((a) => a.kind === 'drive' && a.path.toLowerCase() === driveRoot))
  } else {
    assert.ok(initial.anchors.some((a) => a.kind === 'root' && a.path === '/'))
  }

  // Subdirectories ONLY, sorted case-insensitively, hidden excluded by default, broken symlink skipped
  const names = initial.dirs.map((d) => d.name)
  assert.equal(names.includes('secret.txt'), false)
  assert.equal(names.includes('.env'), false)
  assert.equal(names.includes('.hidden-vault'), false)
  assert.equal(names.includes('.git'), false)
  assert.equal(names.includes('zzz-broken-link'), false)
  const expectedVisible = createdDirLink ? ['alpha', 'Beta', 'delta-link', 'gamma'] : ['alpha', 'Beta', 'gamma']
  assert.deepEqual(names, expectedVisible)
  assert.equal(initial.dirs.find((d) => d.name === 'Beta')?.registered, true)
  assert.equal(initial.dirs.find((d) => d.name === 'alpha')?.registered, false)
  assert.ok(initial.dirs.every((d) => d.hidden === false))

  // 2. showHidden: true reveals dotfiles directories ONLY (still excludes .env file!)
  const withHidden = (await inspector.run(
    cfg,
    'browse_dirs',
    JSON.stringify({ path: realWorkspace, showHidden: true }),
  )) as BrowseDirsResult
  const hiddenNames = withHidden.dirs.map((d) => d.name)
  assert.ok(hiddenNames.includes('.git'))
  assert.ok(hiddenNames.includes('.hidden-vault'))
  assert.equal(hiddenNames.includes('.env'), false)
  assert.equal(hiddenNames.includes('secret.txt'), false)
  assert.equal(withHidden.dirs.find((d) => d.name === '.hidden-vault')?.hidden, true)

  // 3. Browsing registered folder directly marks result.registered = true
  const insideRegistered = (await inspector.run(
    cfg,
    'browse_dirs',
    JSON.stringify({ path: realProjA }),
  )) as BrowseDirsResult
  assert.equal(insideRegistered.path, realProjA)
  assert.equal(insideRegistered.registered, true)
  assert.equal(insideRegistered.parent, realWorkspace)

  // 4. Browsing filesystem/drive root omits parent
  const fsRoot = parse(realWorkspace).root
  const atRoot = (await inspector.run(cfg, 'browse_dirs', JSON.stringify({ path: fsRoot }))) as BrowseDirsResult
  assert.equal(atRoot.parent, undefined)

  // 5. Fallback to homedir when no registered folders exist
  const emptyCfg = makeNodeConfig(root, [])
  const fallbackRes = (await inspector.run(emptyCfg, 'browse_dirs', '')) as BrowseDirsResult
  assert.equal(fallbackRes.path, realHome)

  // 6. Cap at 500 entries with truncated: true
  const crowded = join(root, 'crowded')
  await mkdir(crowded, { recursive: true })
  await Promise.all(
    Array.from({ length: 505 }, (_, i) => mkdir(join(crowded, `dir-${String(i).padStart(3, '0')}`))),
  )
  const capped = (await inspector.run(cfg, 'browse_dirs', JSON.stringify({ path: crowded }))) as BrowseDirsResult
  assert.equal(capped.dirs.length, 500)
  assert.equal(capped.truncated, true)
  assert.equal(capped.dirs[0]!.name, 'dir-000')
  assert.equal(capped.dirs[499]!.name, 'dir-499')

  // 7. Validation errors: relative path (400), missing path (404), file path (400)
  await assert.rejects(
    () => inspector.run(cfg, 'browse_dirs', JSON.stringify({ path: 'relative/sub' })),
    (err: unknown) => err instanceof Fault && err.status === 400 && err.code === 'INVALID_PATH',
  )
  await assert.rejects(
    () => inspector.run(cfg, 'browse_dirs', JSON.stringify({ path: join(root, 'does-not-exist') })),
    (err: unknown) => err instanceof Fault && err.status === 404 && err.code === 'DIR_NOT_FOUND',
  )
  await assert.rejects(
    () => inspector.run(cfg, 'browse_dirs', JSON.stringify({ path: secretFile })),
    (err: unknown) => err instanceof Fault && err.status === 400 && err.code === 'NOT_A_DIRECTORY',
  )
})

test('P19 Track D: Inspector browse_mkdir creates direct child safely and rejects traversal, reserved names & duplicates', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'tycho-p19-mkdir-'))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 6 }))

  const realRoot = await realpath(root)
  const existingFile = join(realRoot, 'already-file')
  await writeFile(existingFile, 'x', 'utf8')
  const cfg = makeNodeConfig(realRoot, [])
  const inspector = new Inspector(() => {})

  // Valid creation
  const created = (await inspector.run(
    cfg,
    'browse_mkdir',
    JSON.stringify({ parent: realRoot, name: 'fresh-project' }),
  )) as BrowseMkdirResult
  assert.equal(created.name, 'fresh-project')
  assert.equal(created.path, await realpath(join(realRoot, 'fresh-project')))
  assert.equal((await stat(created.path)).isDirectory(), true)

  // Duplicate rejection (409) for both existing dir and existing file
  await assert.rejects(
    () => inspector.run(cfg, 'browse_mkdir', JSON.stringify({ parent: realRoot, name: 'fresh-project' })),
    (err: unknown) => err instanceof Fault && err.status === 409 && err.code === 'DIR_EXISTS',
  )
  await assert.rejects(
    () => inspector.run(cfg, 'browse_mkdir', JSON.stringify({ parent: realRoot, name: 'already-file' })),
    (err: unknown) => err instanceof Fault && err.status === 409 && err.code === 'DIR_EXISTS',
  )

  // Traversal, nested paths, reserved Windows names (incl. conin$/conout$), control chars, trailing dots -> 400
  for (const badName of ['..', '.', '../escape', 'a/b', 'a\\b', 'CON', 'conin$', 'CONOUT$', 'conin$.txt', 'nul.txt', 'COM1', 'bad\x07name', 'trailing.']) {
    await assert.rejects(
      () => inspector.run(cfg, 'browse_mkdir', JSON.stringify({ parent: realRoot, name: badName })),
      (err: unknown) => err instanceof Fault && err.status === 400,
      `expected rejection for bad name: ${JSON.stringify(badName)}`,
    )
    assert.throws(
      () => assertSafeDirName(badName),
      (err: unknown) => err instanceof Fault && err.status === 400,
    )
  }

  // Windows UNC, device namespace & drive-relative paths MUST be rejected with 400 INVALID_PATH before realpath()
  const badWinPaths = ['\\\\server\\share', '//server/share', '\\\\?\\C:\\foo', '\\\\.\\NUL', '\\Windows', '/Windows', 'C:relative']
  for (const badPath of badWinPaths) {
    assert.throws(
      () => assertValidBrowsePath(badPath, '目标目录', 'win32'),
      (err: unknown) => err instanceof Fault && err.status === 400 && err.code === 'INVALID_PATH',
      `expected 400 INVALID_PATH for Windows path: ${JSON.stringify(badPath)}`,
    )
    if (process.platform === 'win32') {
      await assert.rejects(
        () => inspector.run(cfg, 'browse_dirs', JSON.stringify({ path: badPath })),
        (err: unknown) => err instanceof Fault && err.status === 400 && err.code === 'INVALID_PATH',
        `expected browse_dirs 400 INVALID_PATH for: ${JSON.stringify(badPath)}`,
      )
      await assert.rejects(
        () => inspector.run(cfg, 'browse_mkdir', JSON.stringify({ parent: badPath, name: 'ok' })),
        (err: unknown) => err instanceof Fault && err.status === 400 && err.code === 'INVALID_PATH',
        `expected browse_mkdir 400 INVALID_PATH for: ${JSON.stringify(badPath)}`,
      )
    }
  }
  assert.deepEqual(parseWindowsDrivesOutput('Drives: C:\\ D:\\ '), ['C:\\', 'D:\\'])
  assert.deepEqual(parseWindowsDrivesOutput('驱动器:C:\\\0E:\\\0c:\\'), ['C:\\', 'E:\\'])

  // Bad parent paths
  await assert.rejects(
    () => inspector.run(cfg, 'browse_mkdir', JSON.stringify({ parent: 'relative/parent', name: 'ok' })),
    (err: unknown) => err instanceof Fault && err.status === 400 && err.code === 'INVALID_PATH',
  )
  await assert.rejects(
    () => inspector.run(cfg, 'browse_mkdir', JSON.stringify({ parent: join(realRoot, 'missing'), name: 'ok' })),
    (err: unknown) => err instanceof Fault && err.status === 404 && err.code === 'DIR_NOT_FOUND',
  )
  await assert.rejects(
    () => inspector.run(cfg, 'browse_mkdir', JSON.stringify({ parent: existingFile, name: 'ok' })),
    (err: unknown) => err instanceof Fault && err.status === 400 && err.code === 'NOT_A_DIRECTORY',
  )
})

test('P19 Track D: Host GET /api/machines/browse & POST /api/machines/browse/mkdir auth, offline guard & live register E2E', async (t) => {
  const folder = await mkdtemp(join(tmpdir(), 'tycho-p19-host-'))
  const workRoot = join(folder, 'ws')
  const initialFolder = join(workRoot, 'proj-one')
  const hiddenSub = join(workRoot, '.secret-sub')
  await mkdir(initialFolder, { recursive: true })
  await mkdir(hiddenSub, { recursive: true })
  await writeFile(join(workRoot, 'plain.txt'), 'not-a-dir', 'utf8')

  const realWorkRoot = await realpath(workRoot)
  const realInitial = await realpath(initialFolder)

  const secret = randomBytes(24).toString('hex')
  const nodeCred = randomBytes(24).toString('hex')
  const host = new Host({
    data: join(folder, 'host'),
    secret,
    nodes: { local: nodeCred },
    routes: [inspectRoute],
  })
  const base = await host.listen()

  // Seed an offline machine record to verify 409 NODE_OFFLINE
  host.store.putMachine({
    id: 'offline-box',
    name: 'Offline Box',
    online: false,
    platform: 'linux',
    folders: ['/tmp'],
    drivers: [],
  })

  const node = new AgentNode({
    url: base,
    data: join(folder, 'node'),
    id: 'local',
    name: 'Local Box',
    folders: [realInitial],
    drivers: [],
    secret: nodeCred,
  }).start()

  t.after(async () => {
    await node.close()
    await host.close()
    await rm(folder, { recursive: true, force: true, maxRetries: 6 })
  })

  // 1. Unauthenticated requests rejected with 401
  const unauthBrowse = await fetch(`${base}/api/machines/browse?node=local`)
  assert.equal(unauthBrowse.status, 401)
  const unauthMkdir = await fetch(`${base}/api/machines/browse/mkdir`, {
    method: 'POST',
    headers: { 'x-tycho': '1', 'content-type': 'application/json' },
    body: JSON.stringify({ node: 'local', parent: realWorkRoot, name: 'x' }),
  })
  assert.equal(unauthMkdir.status, 401)

  // Sign in console
  const loginRes = await fetch(`${base}/api/login`, {
    method: 'POST',
    headers: { 'x-tycho': '1', 'content-type': 'application/json' },
    body: JSON.stringify({ secret }),
  })
  assert.equal(loginRes.status, 200)
  const cookie = loginRes.headers.get('set-cookie')!.split(';')[0]!

  // Wait for node online
  await until(async () => {
    const res = await fetch(`${base}/api/state`, { headers: { cookie } })
    const state = (await res.json()) as State
    return state.nodes.find((n) => n.id === 'local')?.online
  })

  // 2. CSRF header check on POST mkdir (missing x-tycho -> 403)
  const noCsrf = await fetch(`${base}/api/machines/browse/mkdir`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ node: 'local', parent: realWorkRoot, name: 'x' }),
  })
  assert.equal(noCsrf.status, 403)

  // 3. Unknown machine (404) & offline machine (409 NODE_OFFLINE)
  const missingNode = await fetch(`${base}/api/machines/browse?node=ghost`, { headers: { cookie } })
  assert.equal(missingNode.status, 404)
  const offlineBrowse = await fetch(`${base}/api/machines/browse?node=offline-box`, { headers: { cookie } })
  assert.equal(offlineBrowse.status, 409)
  assert.equal((await offlineBrowse.json()).code, 'NODE_OFFLINE')
  const offlineMkdir = await fetch(`${base}/api/machines/browse/mkdir`, {
    method: 'POST',
    headers: { cookie, 'x-tycho': '1', 'content-type': 'application/json' },
    body: JSON.stringify({ node: 'offline-box', parent: '/tmp', name: 'x' }),
  })
  assert.equal(offlineMkdir.status, 409)
  assert.equal((await offlineMkdir.json()).code, 'NODE_OFFLINE')

  // 4. Live browse default path -> workRoot, hides .secret-sub, excludes plain.txt, marks proj-one registered
  const browseRes = await fetch(`${base}/api/machines/browse?node=local`, { headers: { cookie } })
  assert.equal(browseRes.status, 200)
  const browseData = (await browseRes.json()) as BrowseDirsResult
  assert.equal(browseData.path, realWorkRoot)
  assert.equal(browseData.parent, dirname(realWorkRoot))
  assert.deepEqual(
    browseData.dirs.map((d) => ({ name: d.name, registered: d.registered })),
    [{ name: 'proj-one', registered: true }],
  )

  // 5. showHidden=1 reveals .secret-sub (and still excludes plain.txt)
  const hiddenRes = await fetch(
    `${base}/api/machines/browse?${new URLSearchParams({ node: 'local', path: realWorkRoot, showHidden: '1' })}`,
    { headers: { cookie } },
  )
  assert.equal(hiddenRes.status, 200)
  const hiddenData = (await hiddenRes.json()) as BrowseDirsResult
  assert.deepEqual(
    hiddenData.dirs.map((d) => d.name),
    ['.secret-sub', 'proj-one'],
  )

  // 6. POST /api/machines/browse/mkdir creates a new folder on the live node
  const mkdirRes = await fetch(`${base}/api/machines/browse/mkdir`, {
    method: 'POST',
    headers: { cookie, 'x-tycho': '1', 'content-type': 'application/json' },
    body: JSON.stringify({ node: 'local', parent: realWorkRoot, name: 'proj-two' }),
  })
  assert.equal(mkdirRes.status, 200)
  const created = (await mkdirRes.json()) as BrowseMkdirResult
  assert.equal(created.name, 'proj-two')
  assert.equal(created.path, await realpath(join(realWorkRoot, 'proj-two')))

  // 6b. Live Host<->Node RPC Fault status & code preservation: 404 DIR_NOT_FOUND & 409 DIR_EXISTS
  const missingBrowse = await fetch(
    `${base}/api/machines/browse?${new URLSearchParams({ node: 'local', path: join(realWorkRoot, 'no-such-folder-404') })}`,
    { headers: { cookie } },
  )
  assert.equal(missingBrowse.status, 404)
  assert.equal((await missingBrowse.json()).code, 'DIR_NOT_FOUND')

  const dupMkdir = await fetch(`${base}/api/machines/browse/mkdir`, {
    method: 'POST',
    headers: { cookie, 'x-tycho': '1', 'content-type': 'application/json' },
    body: JSON.stringify({ node: 'local', parent: realWorkRoot, name: 'proj-two' }),
  })
  assert.equal(dupMkdir.status, 409)
  assert.equal((await dupMkdir.json()).code, 'DIR_EXISTS')

  // 7. Register the newly created folder via POST /api/machines/folders, then re-browse to see registered: true
  const addRes = await fetch(`${base}/api/machines/folders`, {
    method: 'POST',
    headers: { cookie, 'x-tycho': '1', 'content-type': 'application/json' },
    body: JSON.stringify({ node: 'local', action: 'add', path: created.path }),
  })
  assert.equal(addRes.status, 200)
  const added = (await addRes.json()) as FolderOpResult
  assert.equal(added.ok, true)
  assert.ok(added.folders.includes(created.path))

  const afterBrowse = await fetch(
    `${base}/api/machines/browse?${new URLSearchParams({ node: 'local', path: realWorkRoot })}`,
    { headers: { cookie } },
  )
  assert.equal(afterBrowse.status, 200)
  const afterData = (await afterBrowse.json()) as BrowseDirsResult
  assert.deepEqual(
    afterData.dirs.map((d) => ({ name: d.name, registered: d.registered })),
    [
      { name: 'proj-one', registered: true },
      { name: 'proj-two', registered: true },
    ],
  )
})

test(
  'P19 Track D Web E2E: Universal FolderBrowserDialog & FolderPickerField across LocationSheet, ProjectSettings & NodeSheet',
  {
    skip: executablePath ? false : 'Set TYCHO_BROWSER to Chromium/Edge binary',
    timeout: 90_000,
  },
  async (t) => {
    const data = await mkdtemp(join(tmpdir(), 'tycho-p19-web-e2e-'))
    const cleanup: Array<() => Promise<void>> = []
    t.after(async () => {
      for (const close of cleanup.reverse()) await close().catch(() => {})
      await rm(data, { recursive: true, force: true, maxRetries: 6 })
    })

    const wsRoot = join(data, 'workspaces')
    const regMain = join(wsRoot, 'tycho-core')
    const unregAlpha = join(wsRoot, 'alpha-research')
    const unregBeta = join(wsRoot, 'beta-ops')
    const unregDocs = join(wsRoot, 'docs-portal')
    const hiddenFolder = join(wsRoot, '.hidden-scratch')
    await Promise.all([
      mkdir(regMain, { recursive: true }),
      mkdir(unregAlpha, { recursive: true }),
      mkdir(unregBeta, { recursive: true }),
      mkdir(unregDocs, { recursive: true }),
      mkdir(hiddenFolder, { recursive: true }),
    ])
    await writeFile(join(wsRoot, 'secret-notes.txt'), 'do-not-list', 'utf8')

    const [realWsRoot, realRegMain, realAlpha, realBeta] = await Promise.all([
      realpath(wsRoot),
      realpath(regMain),
      realpath(unregAlpha),
      realpath(unregBeta),
    ])

    const secret = randomUUID()
    const nodeSec = randomUUID()
    const host = createHost({
      data: join(data, 'host'),
      secret,
      nodes: { 'node-main': nodeSec },
      assets: await candidateAssets(),
    })
    const url = await host.listen()
    cleanup.push(() => {
      host.server.closeAllConnections()
      return host.close()
    })

    const node = new AgentNode({
      data: join(data, 'node'),
      id: 'node-main',
      name: '主力工作站',
      folders: [realRegMain],
      url,
      secret: nodeSec,
      drivers: [
        {
          id: 'codex',
          adapter: 'codex',
          command: process.execPath,
          label: 'Codex',
          version: '0.180.0',
          login: true,
          account: 'dev@example.com',
          open: async (cfg, emit: Emit) => {
            emit({ type: 'thread', thread: cfg.thread || `th-${randomUUID()}` })
            return {
              async send(input: Input) {
                emit({ type: 'ack', id: input.id })
                emit({ type: 'start', id: input.id, turn: input.id })
                emit({ type: 'answer', id: input.id, turn: input.id, text: 'OK' })
                emit({ type: 'end', id: input.id, turn: input.id, state: 'completed' })
              },
              async close() {},
            }
          },
        },
      ],
    }).start()
    cleanup.push(() => node.close())

    await until(() => host.hub.live.has('node-main'), 10_000)

    const proj = host.hub.project({ name: '多入口目录验证', node: 'node-main', driver: 'codex', cwd: realRegMain })

    const browser = await chromium.launch({ executablePath, headless: true })
    cleanup.push(() => browser.close())
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
    const errors: string[] = []
    page.on('pageerror', (e) => errors.push(e.message))
    page.setDefaultTimeout(10_000)

    // Force Light Mode for deterministic visual capture
    await page.addInitScript(() => {
      localStorage.setItem('tycho.theme', 'light')
      localStorage.setItem('tycho.language', 'zh-CN')
    })

    await page.goto(`${url}/#p=${proj.id}&v=chat&t=new`)
    await page.getByLabel('连接密钥').fill(secret)
    await page.getByRole('button', { name: '连接', exact: true }).click()
    await page.getByRole('heading', { name: '开始与「多入口目录验证」对话', exact: true }).waitFor()

    // =========================================================================
    // Entry 1: Chat LocationSheet -> FolderPickerField -> FolderBrowserDialog
    // =========================================================================
    await page.locator('.composer .control.location').click()
    const locSheet = page.getByRole('dialog', { name: '选择执行环境' })
    await locSheet.waitFor()

    await locSheet.getByRole('button', { name: '浏览', exact: true }).click()
    const browserDlg = page.getByRole('dialog', { name: '选择工作目录' })
    await browserDlg.waitFor()

    // Opens in initialPath (realRegMain) -> go up to wsRoot to inspect sibling dirs & registered badge
    await browserDlg.getByRole('button', { name: '上级目录', exact: true }).click()
    const dirList = browserDlg.getByRole('list', { name: '子目录列表' })
    await dirList.getByText('alpha-research', { exact: true }).waitFor()
    await dirList.getByText('tycho-core', { exact: true }).waitFor()

    // Verify files and hidden dirs are excluded by default
    const listText = await dirList.innerText()
    assert.equal(listText.includes('secret-notes.txt'), false, 'Files must never appear in FolderBrowserDialog')
    assert.equal(listText.includes('.hidden-scratch'), false, 'Hidden dirs must be excluded by default')

    // Verify anchors & registered badge
    await browserDlg.getByRole('button', { name: '主目录 ~', exact: true }).waitFor()
    const tychoRow = dirList.getByRole('listitem').filter({ hasText: 'tycho-core' })
    await tychoRow.getByText('已登记', { exact: true }).waitFor()

    // Single-click unregistered sibling to highlight & update footer CTA to 选择并登记此目录
    await dirList.getByRole('button', { name: 'alpha-research', exact: true }).click()
    await browserDlg.getByRole('button', { name: '选择并登记此目录', exact: true }).waitFor()

    if (shotDir) {
      await mkdir(shotDir, { recursive: true })
      await page.screenshot({ path: join(shotDir, 'p19-folder-browser-from-location-sheet.png'), fullPage: false })
    }

    // Toggle 显示隐藏目录 -> reveals .hidden-scratch -> toggle back off
    await browserDlg.getByRole('switch', { name: '显示隐藏目录' }).click()
    await dirList.getByText('.hidden-scratch', { exact: true }).waitFor()
    await browserDlg.getByRole('switch', { name: '显示隐藏目录' }).click()
    await dirList.getByText('.hidden-scratch', { exact: true }).waitFor({ state: 'hidden' })

    // Create a brand new subfolder inside wsRoot via inline 新建文件夹 prompt
    await browserDlg.getByRole('button', { name: '新建文件夹', exact: true }).click()
    await browserDlg.getByPlaceholder('输入新文件夹名称').fill('gamma-new-lab')
    await browserDlg.getByRole('button', { name: '创建', exact: true }).click()

    // Automatically navigates into gamma-new-lab; 1-click 选择并登记此目录
    const expectedGamma = await realpath(join(realWsRoot, 'gamma-new-lab'))
    await browserDlg.locator('code', { hasText: 'gamma-new-lab' }).waitFor()
    await browserDlg.getByRole('button', { name: '选择并登记此目录', exact: true }).click()
    await browserDlg.waitFor({ state: 'hidden' })

    // LocationSheet stays open with gamma-new-lab automatically selected (zero page navigation!)
    await locSheet.waitFor({ state: 'visible' })
    assert.ok(
      (await locSheet.getByRole('combobox', { name: '工作目录', exact: true }).innerText()).includes('gamma-new-lab'),
      'LocationSheet working folder select must immediately reflect newly registered gamma-new-lab',
    )
    assert.ok(host.store.needMachine('node-main').folders.includes(expectedGamma))

    if (shotDir) {
      await page.screenshot({ path: join(shotDir, 'p19-location-sheet-after-register.png'), fullPage: false })
    }

    await locSheet.getByRole('button', { name: '确定', exact: true }).click()
    await locSheet.waitFor({ state: 'hidden' })

    // =========================================================================
    // Entry 2: ProjectSettings -> FolderPickerField -> sees gamma-new-lab & registers alpha-research
    // =========================================================================
    await page.getByRole('button', { name: '项目设置', exact: true }).first().click()
    await page.getByRole('button', { name: '执行', exact: true }).first().click()

    // Verify gamma-new-lab is already present in ProjectSettings' FolderPickerField Select (same single source of truth)
    await page.getByRole('combobox', { name: '对话工作目录', exact: true }).click()
    const projListbox = page.getByRole('listbox').last()
    await projListbox.getByRole('option', { name: new RegExp('gamma-new-lab') }).waitFor()
    // Also verify '+ 浏览并添加新目录…' shortcut inside dropdown opens FolderBrowserDialog!
    await projListbox.getByRole('option', { name: '+ 浏览并添加新目录…' }).click()
    const projBrowser = page.getByRole('dialog', { name: '选择工作目录' })
    await projBrowser.waitFor()
    await projBrowser.getByRole('button', { name: '上级目录', exact: true }).click()
    await projBrowser.getByRole('list', { name: '子目录列表' }).getByRole('button', { name: 'alpha-research', exact: true }).click()
    await projBrowser.getByRole('button', { name: '选择并登记此目录', exact: true }).click()
    await projBrowser.waitFor({ state: 'hidden' })

    assert.ok(
      (await page.getByRole('combobox', { name: '对话工作目录', exact: true }).innerText()).includes('alpha-research'),
      'ProjectSettings FolderPickerField must immediately select newly registered alpha-research',
    )
    await page.getByRole('button', { name: '保存', exact: true }).first().click()
    await page.getByText('项目设置已保存', { exact: true }).first().waitFor()
    assert.equal(host.store.needProject(proj.id).cwd, realAlpha)

    // =========================================================================
    // Entry 3: NodeSheet -> sees all registered folders & registers beta-ops via mode="register-only"
    // =========================================================================
    await page.locator('#sidebar').getByRole('button', { name: /^设置/ }).click()
    await page.getByRole('button', { name: '节点与工具', exact: true }).first().click()
    await page.getByRole('button', { name: '主力工作站', exact: true }).first().click()
    const nodeSheet = page.getByRole('dialog', { name: '主力工作站' })
    await nodeSheet.waitFor()

    // Both gamma-new-lab (registered in LocationSheet) and alpha-research (registered in ProjectSettings) appear here!
    await nodeSheet.getByText(expectedGamma, { exact: true }).waitFor()
    await nodeSheet.getByText(realAlpha, { exact: true }).waitFor()

    // Click 浏览并添加 -> FolderBrowserDialog(mode="register-only")
    await nodeSheet.getByRole('button', { name: '浏览并添加', exact: true }).click()
    const regDlg = page.getByRole('dialog', { name: '浏览并登记工作目录' })
    await regDlg.waitFor()
    // Currently opened at realRegMain (already registered) -> CTA is disabled '已登记'
    const disabledRegBtn = regDlg.getByRole('button', { name: '已登记', exact: true })
    await disabledRegBtn.waitFor()
    assert.equal(await disabledRegBtn.isDisabled(), true)

    await regDlg.getByRole('button', { name: '上级目录', exact: true }).click()
    await regDlg.getByRole('list', { name: '子目录列表' }).getByRole('button', { name: 'beta-ops', exact: true }).click()
    await regDlg.getByRole('button', { name: '选择并登记此目录', exact: true }).click()
    await regDlg.waitFor({ state: 'hidden' })

    await nodeSheet.getByText(realBeta, { exact: true }).waitFor()
    assert.ok(host.store.needMachine('node-main').folders.includes(realBeta))
    assert.deepEqual(errors, [])
  },
)
