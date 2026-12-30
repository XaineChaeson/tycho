import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Fault } from '../src/contracts/errors.ts'
import { Host } from '../src/host/server.ts'
import {
  RemotePreviewTokenStore,
  buildPreviewCsp,
  handleRemoteFileApiRoute,
  parseHttpRange,
  queryRemoteFileNode,
} from '../src/host/routes/remote-files.ts'
import {
  MAX_REMOTE_CHUNK_BYTES,
  detectMimeByExt,
  parseRemotePathInput,
  readRemoteFileChunk,
  resolveRemotePath,
} from '../src/node/fs-read.ts'
import { Inspector } from '../src/node/inspector.ts'
import { AgentNode } from '../src/node/node.ts'
import { marked } from 'marked'
import { LOCAL_FILE_URI_REGEXP } from '../src/web/content.ts'
import { buildNativeTakeoverInfo, isLocalFileHref } from '../src/web/components/chat/remote-file-helpers.ts'
import { trError, trLabel } from '../src/web/i18n.ts'
import { until } from './rig.ts'

function sha256(buf: Buffer | Uint8Array): string {
  return createHash('sha256').update(buf).digest('hex')
}

function rawHttpGet(baseUrl: string, rawPath: string): Promise<{ status: number; body: string }> {
  const parsed = new URL(baseUrl)
  return new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: parsed.hostname, port: parsed.port, path: rawPath, method: 'GET' },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c) => chunks.push(Buffer.from(c)))
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }))
      },
    )
    req.on('error', reject)
    req.end()
  })
}

test('parseRemotePathInput handles file URIs, CJK decoding, line ranges, and Windows/POSIX paths', () => {
  assert.deepEqual(parseRemotePathInput('file:///D:/foo/bar.md#L10-L40'), {
    path: 'D:/foo/bar.md',
    lineStart: 10,
    lineEnd: 40,
  })
  assert.deepEqual(parseRemotePathInput('file:///D:/%E4%B8%AD%E6%96%87/%E6%8A%A5%E5%91%8A%201.md#L5'), {
    path: 'D:/中文/报告 1.md',
    lineStart: 5,
  })
  assert.deepEqual(parseRemotePathInput('file:///home/u/a%20b.html'), {
    path: '/home/u/a b.html',
  })
  assert.deepEqual(parseRemotePathInput('file://localhost/D:/work/index.html?v=1#L12'), {
    path: 'D:/work/index.html',
    lineStart: 12,
  })
  assert.deepEqual(parseRemotePathInput('D:\\foo\\bar.ts:42:5'), {
    path: 'D:\\foo\\bar.ts',
    lineStart: 42,
  })
  assert.deepEqual(parseRemotePathInput('D:\\foo\\bar.ts:10-20'), {
    path: 'D:\\foo\\bar.ts',
    lineStart: 10,
    lineEnd: 20,
  })
  assert.deepEqual(parseRemotePathInput('/tmp/report.html'), {
    path: '/tmp/report.html',
  })
  assert.deepEqual(parseRemotePathInput('docs/plan.md#L5-L20'), {
    path: 'docs/plan.md',
    lineStart: 5,
    lineEnd: 20,
  })
  assert.equal(detectMimeByExt('.HTML'), 'text/html')
  assert.equal(detectMimeByExt('woff2'), 'font/woff2')
  assert.equal(detectMimeByExt('unknown_xyz'), 'application/octet-stream')
})

test('resolveRemotePath validates safety rules and rootDir jail without owner whitelist', async (t) => {
  const base = await mkdtemp(join(tmpdir(), 'tycho-p21-unit-'))
  t.after(() => rm(base, { recursive: true, force: true, maxRetries: 6 }))

  const root = join(base, 'site')
  const outside = join(base, 'outside')
  await mkdir(root, { recursive: true })
  await mkdir(outside, { recursive: true })
  const insideFile = join(root, 'a.txt')
  const outsideFile = join(outside, 'secret.txt')
  await writeFile(insideFile, 'hello', 'utf8')
  await writeFile(outsideFile, 'top-secret', 'utf8')

  await assert.rejects(() => resolveRemotePath('bad\0path'), { status: 400, code: 'INVALID_PATH' })
  await assert.rejects(() => resolveRemotePath('a'.repeat(4001)), { status: 400, code: 'INVALID_PATH' })
  await assert.rejects(() => resolveRemotePath('\\\\server\\share\\x.txt'), { status: 400, code: 'INVALID_PATH' })
  await assert.rejects(() => resolveRemotePath('file://server/share/x.txt'), { status: 400, code: 'INVALID_PATH' })
  await assert.rejects(() => resolveRemotePath('relative/no-cwd.md'), { status: 400, code: 'INVALID_PATH' })
  await assert.rejects(() => resolveRemotePath(join(base, 'missing.txt')), { status: 404, code: 'FILE_NOT_FOUND' })

  // Authenticated owner without rootDir can resolve any local file
  const ownerOk = await resolveRemotePath(outsideFile)
  assert.equal(ownerOk.realPath.toLowerCase(), outsideFile.toLowerCase())

  // rootDir blocks relative and absolute escapes
  await assert.rejects(() => resolveRemotePath('../outside/secret.txt', undefined, root), {
    status: 403,
    code: 'PATH_OUT_OF_ROOT',
  })
  await assert.rejects(() => resolveRemotePath(outsideFile, undefined, root), {
    status: 403,
    code: 'PATH_OUT_OF_ROOT',
  })

  // Symlink escape inside rootDir -> blocked with 403 PATH_OUT_OF_ROOT when OS allows symlinks
  const linkPath = join(root, 'escape-link.txt')
  let symlinkCreated = false
  try {
    await symlink(outsideFile, linkPath)
    symlinkCreated = true
  } catch {
    // Windows without Developer Mode may forbid creating symlinks
  }
  if (symlinkCreated) {
    await assert.rejects(() => resolveRemotePath('escape-link.txt', undefined, root), {
      status: 403,
      code: 'PATH_OUT_OF_ROOT',
    })
  }

  // Chunk length clamping & EOF on 0-byte file
  const emptyFile = join(root, 'empty.txt')
  await writeFile(emptyFile, '')
  const emptyChunk = await readRemoteFileChunk(JSON.stringify({ path: emptyFile, offset: 0, length: 99_999_999 }))
  assert.equal(emptyChunk.size, 0)
  assert.equal(emptyChunk.length, 0)
  assert.equal(emptyChunk.eof, true)
  assert.equal(emptyChunk.dataBase64, '')

  // Range parser edge cases & TokenStore LRU cap
  assert.deepEqual(parseHttpRange('bytes=0-9', 100), { kind: 'partial', start: 0, end: 9 })
  assert.deepEqual(parseHttpRange('bytes=90-', 100), { kind: 'partial', start: 90, end: 99 })
  assert.deepEqual(parseHttpRange('bytes=-10', 100), { kind: 'partial', start: 90, end: 99 })
  assert.deepEqual(parseHttpRange('bytes=200-300', 100), { kind: 'invalid' })

  const store = new RemotePreviewTokenStore({ maxEntries: 2, ttlMs: 1000 })
  const t1 = store.mint({ nodeId: 'n1', rootDir: root, defaultRelPath: 'a.txt', sessionId: 's1', now: 100 })
  const t2 = store.mint({ nodeId: 'n1', rootDir: root, defaultRelPath: 'a.txt', sessionId: 's1', now: 101 })
  const t3 = store.mint({ nodeId: 'n1', rootDir: root, defaultRelPath: 'a.txt', sessionId: 's1', now: 102 })
  assert.equal(store.get(t1.token, 103), undefined)
  assert.ok(store.get(t2.token, 103))
  assert.ok(store.get(t3.token, 103))
  assert.equal(store.get(t2.token, 2000), undefined)
})

test('Host <-> Node remote file API, >5MB chunk streaming, Range 206, HTML jail, logout/revoke, and offline 409', async (t) => {
  const workRoot = await mkdtemp(join(tmpdir(), 'tycho-p21-e2e-'))
  const cwd = join(workRoot, 'workspace')
  const outsideDir = join(workRoot, 'outside')
  const siteDir = join(cwd, 'site')
  const assetsDir = join(cwd, 'assets')
  await mkdir(siteDir, { recursive: true })
  await mkdir(assetsDir, { recursive: true })
  await mkdir(outsideDir, { recursive: true })

  // Fixtures
  const largeSize = MAX_REMOTE_CHUNK_BYTES + 1_572_864 // 5.5 MiB -> requires 2 chunks
  const largeBuf = randomBytes(largeSize)
  const largeSha = sha256(largeBuf)
  const largePath = join(cwd, 'large.bin')
  await writeFile(largePath, largeBuf)

  const htmlText = '<!doctype html><html><body><script src="./app.js"></script><img src="../assets/%E4%B8%AD%E6%96%87%20%E5%9B%BE.png"/></body></html>'
  await writeFile(join(siteDir, 'index.html'), htmlText, 'utf8')
  await writeFile(join(siteDir, 'app.js'), 'window.__ok = 42;\n', 'utf8')
  const fakePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01])
  await writeFile(join(assetsDir, '中文 图.png'), fakePng)
  await writeFile(join(outsideDir, 'secret.txt'), 'owner-outside-secret', 'utf8')
  await writeFile(join(cwd, 'notes.md'), '# Title\nline2\nline3\n', 'utf8')
  await writeFile(join(cwd, 'data.json'), '{"hello":"world"}', 'utf8')
  await writeFile(join(cwd, 'table.csv'), 'a,b\n1,2\n', 'utf8')
  await writeFile(join(cwd, 'probe.customtext'), 'plain utf8 custom file', 'utf8')
  await writeFile(join(cwd, 'probe.custombin'), Buffer.from([0x41, 0x42, 0x00, 0x43, 0x44]))
  await writeFile(join(cwd, '.hidden-file'), 'secret-dot', 'utf8')

  const bigLogBuf = Buffer.from('x'.repeat(2_400_000), 'utf8')
  await writeFile(join(cwd, 'big.log'), bigLogBuf)

  const secret = randomBytes(24).toString('hex')
  const nodeCred = randomBytes(24).toString('hex')
  const host = new Host({
    data: join(workRoot, 'host'),
    secret,
    nodes: { local: nodeCred },
  })
  const baseUrl = await host.listen()
  const node = new AgentNode({
    url: baseUrl,
    data: join(workRoot, 'node'),
    id: 'local',
    name: 'TestMachine',
    folders: [cwd],
    drivers: [],
    secret: nodeCred,
  }).start()

  let nodeClosed = false
  t.after(async () => {
    if (!nodeClosed) await node.close().catch(() => {})
    await host.close().catch(() => {})
    await rm(workRoot, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
  })

  const loginSession = async (): Promise<string> => {
    const res = await fetch(`${baseUrl}/api/login`, {
      method: 'POST',
      headers: { 'x-tycho': '1', 'content-type': 'application/json' },
      body: JSON.stringify({ secret }),
    })
    assert.equal(res.status, 200)
    return res.headers.get('set-cookie')!.split(';')[0]!
  }

  const cookie1 = await loginSession()
  await until(() => host.hub.live.has('local'))

  // 1. Unauthenticated /api/machines/file -> 401
  const unauthRes = await fetch(`${baseUrl}/api/machines/file?node=local&path=${encodeURIComponent(largePath)}`)
  assert.equal(unauthRes.status, 401)

  // 2. Multi-chunk > 5MB file metadata + streaming SHA-256 + download header
  const largeMetaRes = await fetch(
    `${baseUrl}/api/machines/file?node=local&path=${encodeURIComponent(largePath)}&cwd=${encodeURIComponent(cwd)}`,
    { headers: { cookie: cookie1 } },
  )
  assert.equal(largeMetaRes.status, 200)
  const largeMeta = (await largeMetaRes.json()) as any
  assert.equal(largeMeta.kind, 'file')
  assert.equal(largeMeta.previewKind, 'binary')
  assert.equal(largeMeta.size, largeSize)
  assert.equal(largeMeta.content, undefined)
  assert.match(largeMeta.previewUrl, /^\/api\/machines\/preview\/[A-Za-z0-9_-]+\/large\.bin$/)
  assert.equal(largeMeta.downloadUrl, `${largeMeta.previewUrl}?download=1`)

  // Fetch full >5MB stream WITHOUT cookies (opaque sandbox iframe compatible)
  const streamRes = await fetch(`${baseUrl}${largeMeta.previewUrl}`)
  assert.equal(streamRes.status, 200)
  assert.equal(streamRes.headers.get('accept-ranges'), 'bytes')
  assert.equal(streamRes.headers.get('x-content-type-options'), 'nosniff')
  assert.equal(streamRes.headers.get('cache-control'), 'private, no-store')
  assert.equal(streamRes.headers.get('referrer-policy'), 'no-referrer')
  assert.equal(streamRes.headers.get('content-length'), String(largeSize))
  const streamedBuf = Buffer.from(await streamRes.arrayBuffer())
  assert.equal(streamedBuf.length, largeSize)
  assert.equal(sha256(streamedBuf), largeSha)

  // Download query adds Content-Disposition attachment
  const dlRes = await fetch(`${baseUrl}${largeMeta.downloadUrl}`)
  assert.equal(dlRes.status, 200)
  assert.match(dlRes.headers.get('content-disposition') ?? '', /attachment;.*filename\*=UTF-8''large\.bin/)
  assert.equal(sha256(Buffer.from(await dlRes.arrayBuffer())), largeSha)

  // HEAD request
  const headRes = await fetch(`${baseUrl}${largeMeta.previewUrl}`, { method: 'HEAD' })
  assert.equal(headRes.status, 200)
  assert.equal(headRes.headers.get('content-length'), String(largeSize))
  assert.equal((await headRes.arrayBuffer()).byteLength, 0)

  // 3. HTTP Range 206 (bounded, cross-4MB-chunk boundary, suffix, open-ended, and 416 invalid)
  const r1 = await fetch(`${baseUrl}${largeMeta.previewUrl}`, { headers: { Range: 'bytes=0-1023' } })
  assert.equal(r1.status, 206)
  assert.equal(r1.headers.get('content-range'), `bytes 0-1023/${largeSize}`)
  assert.deepEqual(Buffer.from(await r1.arrayBuffer()), largeBuf.subarray(0, 1024))

  const crossStart = MAX_REMOTE_CHUNK_BYTES - 512
  const crossEnd = MAX_REMOTE_CHUNK_BYTES + 511
  const rCross = await fetch(`${baseUrl}${largeMeta.previewUrl}`, {
    headers: { Range: `bytes=${crossStart}-${crossEnd}` },
  })
  assert.equal(rCross.status, 206)
  assert.equal(rCross.headers.get('content-range'), `bytes ${crossStart}-${crossEnd}/${largeSize}`)
  assert.deepEqual(Buffer.from(await rCross.arrayBuffer()), largeBuf.subarray(crossStart, crossEnd + 1))

  const rSuffix = await fetch(`${baseUrl}${largeMeta.previewUrl}`, { headers: { Range: 'bytes=-512' } })
  assert.equal(rSuffix.status, 206)
  assert.equal(rSuffix.headers.get('content-range'), `bytes ${largeSize - 512}-${largeSize - 1}/${largeSize}`)
  assert.deepEqual(Buffer.from(await rSuffix.arrayBuffer()), largeBuf.subarray(largeSize - 512))

  const rOpen = await fetch(`${baseUrl}${largeMeta.previewUrl}`, { headers: { Range: `bytes=${largeSize - 128}-` } })
  assert.equal(rOpen.status, 206)
  assert.deepEqual(Buffer.from(await rOpen.arrayBuffer()), largeBuf.subarray(largeSize - 128))

  const rInvalid = await fetch(`${baseUrl}${largeMeta.previewUrl}`, { headers: { Range: 'bytes=99999999-' } })
  assert.equal(rInvalid.status, 416)
  assert.equal(rInvalid.headers.get('content-range'), `bytes */${largeSize}`)

  // 4. HTML site sibling asset loading, CJK asset, directory index.html fallback & ../../ escape blocked 403
  const htmlMetaRes = await fetch(
    `${baseUrl}/api/machines/file?node=local&path=${encodeURIComponent('site/index.html')}&cwd=${encodeURIComponent(cwd)}`,
    { headers: { cookie: cookie1 } },
  )
  assert.equal(htmlMetaRes.status, 200)
  const htmlMeta = (await htmlMetaRes.json()) as any
  assert.equal(htmlMeta.previewKind, 'html')
  assert.equal(htmlMeta.content, htmlText)
  const tokenMatch = /^\/api\/machines\/preview\/([^/]+)\/site\/index\.html$/.exec(htmlMeta.previewUrl)
  assert.ok(tokenMatch, `unexpected previewUrl: ${htmlMeta.previewUrl}`)
  const htmlToken = tokenMatch[1]!

  const htmlPageRes = await fetch(`${baseUrl}${htmlMeta.previewUrl}`)
  assert.equal(htmlPageRes.status, 200)
  assert.equal(htmlPageRes.headers.get('content-type'), 'text/html; charset=utf-8')
  assert.match(htmlPageRes.headers.get('content-security-policy') ?? '', /sandbox .*frame-ancestors 'self'/)
  assert.equal(htmlPageRes.headers.get('access-control-allow-origin'), '*')
  assert.equal(await htmlPageRes.text(), htmlText)

  const jsRes = await fetch(`${baseUrl}/api/machines/preview/${htmlToken}/site/app.js`)
  assert.equal(jsRes.status, 200)
  assert.equal(jsRes.headers.get('content-type'), 'text/javascript; charset=utf-8')
  assert.equal(await jsRes.text(), 'window.__ok = 42;\n')

  const imgRes = await fetch(`${baseUrl}/api/machines/preview/${htmlToken}/assets/${encodeURIComponent('中文 图.png')}`)
  assert.equal(imgRes.status, 200)
  assert.equal(imgRes.headers.get('content-type'), 'image/png')
  assert.deepEqual(Buffer.from(await imgRes.arrayBuffer()), fakePng)

  // Directory fallback -> index.html
  const dirFallbackRes = await fetch(`${baseUrl}/api/machines/preview/${htmlToken}/site`)
  assert.equal(dirFallbackRes.status, 200)
  assert.equal(await dirFallbackRes.text(), htmlText)

  // Path traversal blocked with 403 (raw .., raw %2e%2e, and fetch-safe ..%2f)
  const escSlash = await fetch(`${baseUrl}/api/machines/preview/${htmlToken}/..%2foutside/secret.txt`)
  assert.equal(escSlash.status, 403)
  assert.equal(((await escSlash.json()) as any).code, 'PATH_OUT_OF_ROOT')

  const escEncoded = await rawHttpGet(baseUrl, `/api/machines/preview/${htmlToken}/%2e%2e/outside/secret.txt`)
  assert.equal(escEncoded.status, 403)
  assert.equal(JSON.parse(escEncoded.body).code, 'PATH_OUT_OF_ROOT')

  const escRaw = await rawHttpGet(baseUrl, `/api/machines/preview/${htmlToken}/../../outside/secret.txt`)
  assert.equal(escRaw.status, 403)
  assert.equal(JSON.parse(escRaw.body).code, 'PATH_OUT_OF_ROOT')

  // 5. Multi-format classification, owner access outside workspace, binary probe, and >2MB truncation + full=1
  const mdRes = await fetch(
    `${baseUrl}/api/machines/file?node=local&path=${encodeURIComponent(`file:///${join(cwd, 'notes.md').replaceAll('\\', '/')}#L2-L3`)}`,
    { headers: { cookie: cookie1 } },
  )
  const mdData = (await mdRes.json()) as any
  assert.equal(mdData.previewKind, 'markdown')
  assert.equal(mdData.lineStart, 2)
  assert.equal(mdData.lineEnd, 3)

  const jsonData = (await (
    await fetch(`${baseUrl}/api/machines/file?node=local&path=${encodeURIComponent(join(cwd, 'data.json'))}`, {
      headers: { cookie: cookie1 },
    })
  ).json()) as any
  assert.equal(jsonData.previewKind, 'code')
  assert.equal(jsonData.ext, 'json')

  const customText = (await (
    await fetch(`${baseUrl}/api/machines/file?node=local&path=${encodeURIComponent(join(cwd, 'probe.customtext'))}`, {
      headers: { cookie: cookie1 },
    })
  ).json()) as any
  assert.equal(customText.previewKind, 'code')
  assert.equal(customText.content, 'plain utf8 custom file')

  const customBin = (await (
    await fetch(`${baseUrl}/api/machines/file?node=local&path=${encodeURIComponent(join(cwd, 'probe.custombin'))}`, {
      headers: { cookie: cookie1 },
    })
  ).json()) as any
  assert.equal(customBin.previewKind, 'binary')
  assert.equal(customBin.content, undefined)

  // Authenticated owner can preview file outside registered workspace folders
  const outsideRes = await fetch(
    `${baseUrl}/api/machines/file?node=local&path=${encodeURIComponent(join(outsideDir, 'secret.txt'))}`,
    { headers: { cookie: cookie1 } },
  )
  assert.equal(outsideRes.status, 200)
  const outsideData = (await outsideRes.json()) as any
  assert.equal(outsideData.content, 'owner-outside-secret')

  // Large text truncation at 2MB default and full load with full=1
  const truncLog = (await (
    await fetch(`${baseUrl}/api/machines/file?node=local&path=${encodeURIComponent(join(cwd, 'big.log'))}`, {
      headers: { cookie: cookie1 },
    })
  ).json()) as any
  assert.equal(truncLog.truncated, true)
  assert.equal(truncLog.loadedBytes, 2 * 1024 * 1024)

  const fullLog = (await (
    await fetch(`${baseUrl}/api/machines/file?node=local&path=${encodeURIComponent(join(cwd, 'big.log'))}&full=1`, {
      headers: { cookie: cookie1 },
    })
  ).json()) as any
  assert.equal(fullLog.truncated, false)
  assert.equal(fullLog.loadedBytes, bigLogBuf.length)

  // 6. Directory listing via /api/machines/files & /api/machines/file on directory
  const dirListRes = await fetch(
    `${baseUrl}/api/machines/files?node=local&path=${encodeURIComponent(cwd)}`,
    { headers: { cookie: cookie1 } },
  )
  assert.equal(dirListRes.status, 200)
  const dirList = (await dirListRes.json()) as any
  assert.equal(dirList.entries[0].kind, 'directory')
  assert.equal(dirList.entries[0].name, 'assets')
  assert.equal(dirList.entries[1].kind, 'directory')
  assert.equal(dirList.entries[1].name, 'site')
  assert.ok(!dirList.entries.some((e: any) => e.name === '.hidden-file'))

  const dirListHidden = (await (
    await fetch(`${baseUrl}/api/machines/files?node=local&path=${encodeURIComponent(cwd)}&showHidden=1`, {
      headers: { cookie: cookie1 },
    })
  ).json()) as any
  assert.ok(dirListHidden.entries.some((e: any) => e.name === '.hidden-file'))

  const dirViaFileApi = (await (
    await fetch(`${baseUrl}/api/machines/file?node=local&path=${encodeURIComponent(cwd)}`, {
      headers: { cookie: cookie1 },
    })
  ).json()) as any
  assert.equal(dirViaFileApi.kind, 'directory')
  assert.ok(Array.isArray(dirViaFileApi.entries) && dirViaFileApi.entries.length > 0)

  // 7. Token revocation on /api/logout and /api/revoke
  const logoutRes = await fetch(`${baseUrl}/api/logout`, {
    method: 'POST',
    headers: { cookie: cookie1, 'x-tycho': '1' },
  })
  assert.equal(logoutRes.status, 200)
  const afterLogout = await fetch(`${baseUrl}${htmlMeta.previewUrl}`)
  assert.equal(afterLogout.status, 404)
  assert.equal(((await afterLogout.json()) as any).code, 'PREVIEW_TOKEN_INVALID')

  const cookie2 = await loginSession()
  const cookie3 = await loginSession()
  const tok2Meta = (await (
    await fetch(`${baseUrl}/api/machines/file?node=local&path=${encodeURIComponent(join(cwd, 'notes.md'))}`, {
      headers: { cookie: cookie2 },
    })
  ).json()) as any
  assert.equal((await fetch(`${baseUrl}${tok2Meta.previewUrl}`)).status, 200)

  const sessionsRes = (await (
    await fetch(`${baseUrl}/api/auth/sessions`, { headers: { cookie: cookie3 } })
  ).json()) as { sessions: Array<{ id: string; current: boolean }> }
  const session2 = sessionsRes.sessions.find((s) => !s.current)
  assert.ok(session2)

  const revokeRes = await fetch(`${baseUrl}/api/revoke`, {
    method: 'POST',
    headers: { cookie: cookie3, 'x-tycho': '1', 'content-type': 'application/json' },
    body: JSON.stringify({ id: session2.id }),
  })
  assert.equal(revokeRes.status, 200)
  const afterRevoke = await fetch(`${baseUrl}${tok2Meta.previewUrl}`)
  assert.equal(afterRevoke.status, 404)
  assert.equal(((await afterRevoke.json()) as any).code, 'PREVIEW_TOKEN_INVALID')

  // Mint token in cookie3, then disconnect node -> 409 NODE_OFFLINE
  const tok3Meta = (await (
    await fetch(`${baseUrl}/api/machines/file?node=local&path=${encodeURIComponent(join(cwd, 'notes.md'))}`, {
      headers: { cookie: cookie3 },
    })
  ).json()) as any
  await node.close()
  nodeClosed = true
  await until(() => !host.hub.live.has('local'))

  const offlineFile = await fetch(
    `${baseUrl}/api/machines/file?node=local&path=${encodeURIComponent(join(cwd, 'notes.md'))}`,
    { headers: { cookie: cookie3 } },
  )
  assert.equal(offlineFile.status, 409)
  assert.equal(((await offlineFile.json()) as any).code, 'NODE_OFFLINE')

  const offlinePreview = await fetch(`${baseUrl}${tok3Meta.previewUrl}`)
  assert.equal(offlinePreview.status, 409)
  assert.equal(((await offlinePreview.json()) as any).code, 'NODE_OFFLINE')
})

test('LOCAL_FILE_URI_REGEXP preserves local file links while blocking XSS schemes', () => {
  // Mirror DOMPurify's ATTR_WHITESPACE compaction before testing ALLOWED_URI_REGEXP
  const compact = (v: string) =>
    v.replace(/[\u0000-\u0020\u00A0\u1680\u180E\u2000-\u2029\u205F\u3000]/g, '')

  const allowedLocal = [
    'file:///D:/foo/%E6%96%B9%E6%A1%88.md',
    'file:///home/a/app.ts#L12-L20',
    'file://localhost/D:/work/index.html',
    'D:/foo/bar.ts',
    'D:\\foo\\bar.ts:42:5',
    'src/app.ts:12-20',
    'app.ts:12-20',
    'app.ts:12',
    'app.ts:12:5',
    './notes.md',
  ]
  for (const href of allowedLocal) {
    assert.equal(LOCAL_FILE_URI_REGEXP.test(compact(href)), true, `expected allowed local URI: ${href}`)
    assert.equal(isLocalFileHref(href), true, `expected isLocalFileHref=true: ${href}`)
    const html = marked.parse(`[link](${href})`, { async: false })
    assert.match(html, /<a\s+href="[^"]+">link<\/a>/, `marked should preserve href for ${href}`)
  }

  for (const webHref of ['https://example.com/x', 'http://localhost:3000', 'mailto:a@b.com', 'ftp://files.local/a', 'tel:+12345']) {
    assert.equal(LOCAL_FILE_URI_REGEXP.test(compact(webHref)), true, `expected safe web URI: ${webHref}`)
    assert.equal(isLocalFileHref(webHref), false, `web URI must not be local file: ${webHref}`)
  }

  const blocked = [
    'javascript:alert(1)',
    'JAVASCRIPT:alert(1)',
    '  java\tscript\n:alert(1)',
    'javascript:foo.bar:12',
    'vbscript:foo',
    'data:text/html,<script>alert(1)</script>',
    'data:image/svg+xml,<svg onload=alert(1)>',
    'file://evil.example/share/secret.txt',
    'customscheme:payload',
  ]
  for (const href of blocked) {
    assert.equal(LOCAL_FILE_URI_REGEXP.test(compact(href)), false, `expected blocked URI: ${href}`)
    assert.equal(isLocalFileHref(href), false, `expected isLocalFileHref=false: ${href}`)
  }
})

test('Inspector unknown op, old-node NODE_UPDATE_REQUIRED mapping, XML CSP sandbox, and i18n coverage', async () => {
  const inspector = new Inspector(() => {})
  const dummyCfg = {
    url: 'http://127.0.0.1:1',
    data: tmpdir(),
    id: 'n1',
    name: 'N1',
    folders: [tmpdir()],
    drivers: [],
    secret: 's',
  }
  await assert.rejects(() => inspector.run(dummyCfg, 'unknown_future_op', '{}'), (err: unknown) => {
    assert.ok(err instanceof Fault)
    assert.equal(err.status, 501)
    assert.equal(err.code, 'UNSUPPORTED_INSPECT_OP')
    return true
  })

  // Legacy node falls through to login check -> 400 with native-login message -> mapped to 409 NODE_UPDATE_REQUIRED
  const legacyHub = {
    live: new Map([['n1', {} as any]]),
    query: async () => { throw new Fault('该工具需在执行机的原生客户端登录', 400) },
  }
  await assert.rejects(() => queryRemoteFileNode(legacyHub, 'n1', 'stat_file', '{}'), (err: unknown) => {
    assert.ok(err instanceof Fault)
    assert.equal(err.status, 409)
    assert.equal(err.code, 'NODE_UPDATE_REQUIRED')
    return true
  })

  // Newer node explicitly returning 501 UNSUPPORTED_INSPECT_OP -> also mapped to 409 NODE_UPDATE_REQUIRED
  const unsupportedHub = {
    query: async () => { throw new Fault('不支持的节点检查操作', 501, 'UNSUPPORTED_INSPECT_OP') },
  }
  await assert.rejects(() => queryRemoteFileNode(unsupportedHub, 'n1', 'list_dir_files', '{}'), (err: unknown) => {
    assert.ok(err instanceof Fault)
    assert.equal(err.status, 409)
    assert.equal(err.code, 'NODE_UPDATE_REQUIRED')
    return true
  })

  // Non-compatibility errors pass through unchanged
  const notFoundHub = {
    query: async () => { throw new Fault('文件不存在', 404, 'FILE_NOT_FOUND') },
  }
  await assert.rejects(() => queryRemoteFileNode(notFoundHub, 'n1', 'read_file_chunk', '{}'), (err: unknown) => {
    assert.ok(err instanceof Fault)
    assert.equal(err.status, 404)
    assert.equal(err.code, 'FILE_NOT_FOUND')
    return true
  })

  // End-to-end route handler surfaces 409 NODE_UPDATE_REQUIRED on legacy node
  const fakeStore = { needMachine: () => ({ id: 'n1', platform: 'win32' }) } as any
  await assert.rejects(
    () => handleRemoteFileApiRoute({
      url: new URL('http://127.0.0.1/api/machines/file?node=n1&path=D:/a.md'),
      hub: legacyHub as any,
      store: fakeStore,
      login: 'sess1',
      previewTokens: new RemotePreviewTokenStore(),
    }),
    (err: unknown) => err instanceof Fault && err.status === 409 && err.code === 'NODE_UPDATE_REQUIRED',
  )
  await assert.rejects(
    () => handleRemoteFileApiRoute({
      url: new URL('http://127.0.0.1/api/machines/files?node=n1&path=D:/work'),
      hub: legacyHub as any,
      store: fakeStore,
      login: 'sess1',
      previewTokens: new RemotePreviewTokenStore(),
    }),
    (err: unknown) => err instanceof Fault && err.status === 409 && err.code === 'NODE_UPDATE_REQUIRED',
  )

  // XML responses must enforce object-src 'none' and sandbox
  for (const xmlMime of ['application/xml', 'text/xml']) {
    const csp = buildPreviewCsp(xmlMime, false)
    assert.match(csp, /object-src 'none'/)
    assert.match(csp, /\bsandbox\b/)
    assert.match(csp, /script-src 'none'/)
  }

  // English i18n error codes & native takeover notes
  for (const code of [
    'NODE_UPDATE_REQUIRED', 'FILE_NOT_FOUND', 'FILE_FORBIDDEN',
    'PATH_OUT_OF_ROOT', 'PREVIEW_TOKEN_INVALID', 'UNSUPPORTED_INSPECT_OP',
  ]) {
    const translated = trError(code, '中文回退', 'en')
    assert.notEqual(translated, '中文回退', `missing English errorMessages for ${code}`)
    assert.doesNotMatch(translated, /[\u4e00-\u9fff]/, `CJK leaked in English errorMessages for ${code}`)
  }
  for (const drv of ['agy', 'codex', 'claude']) {
    const info = buildNativeTakeoverInfo(drv, 'thread-123')
    assert.ok(info?.note)
    const translated = trLabel(undefined, info.note, 'en')
    assert.notEqual(translated, info.note, `missing English takeover note for ${drv}`)
    assert.doesNotMatch(translated, /[\u4e00-\u9fff]/, `CJK leaked in English takeover note for ${drv}`)
  }
})
