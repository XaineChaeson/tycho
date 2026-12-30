import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import type { Entry } from '../src/contracts/api.ts'
import { Fault } from '../src/contracts/errors.ts'
import { handleRemoteImageRoute } from '../src/host/routes/remote-files.ts'
import { Host } from '../src/host/server.ts'
import { MAX_REMOTE_CHUNK_BYTES } from '../src/node/fs-read.ts'
import { AgentNode } from '../src/node/node.ts'
import {
  LONG_USER_MSG_CHARS,
  LONG_USER_MSG_LINES,
  extractImageName,
  extractTurnFiles,
  isImageFileRef,
  isLongUserMessage,
  resolveChatImageUrl,
} from '../src/web/components/chat/remote-file-helpers.ts'
import { reduceTimeline, type NormalizedStep } from '../src/web/components/chat/timeline-model.ts'
import { translator } from '../src/web/i18n.ts'
import { until } from './rig.ts'

const trZh = translator('zh-CN')
const sha256 = (buf: Buffer | Uint8Array) => createHash('sha256').update(buf).digest('hex')

let seq = 1
const mkEntry = (partial: Omit<Entry, 'seq' | 'topic' | 'time'> & { seq?: number; time?: number }): Entry => ({
  seq: partial.seq ?? seq++,
  topic: 't-p25',
  time: partial.time ?? 1_750_000_000_000 + seq * 1000,
  ...partial,
})

test('1. GET /api/machines/image enforces auth, serves PNG/JPEG/SVG with safe CSP, rejects non-images with 415, resolves cwd & streams >4MB', async (t) => {
  const workRoot = await mkdtemp(join(tmpdir(), 'tycho-p25-img-'))
  const cwd = join(workRoot, 'workspace')
  const chartsDir = join(cwd, 'charts')
  await mkdir(chartsDir, { recursive: true })

  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d])
  const jpgBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46])
  const svgBytes = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script><rect width="10" height="10"/></svg>', 'utf8')
  const largePngBytes = Buffer.concat([pngBytes, randomBytes(MAX_REMOTE_CHUNK_BYTES + 256 * 1024)])

  const absPng = join(chartsDir, 'loss curve.png')
  const absJpg = join(chartsDir, 'photo.jpeg')
  const absSvg = join(chartsDir, 'diagram.svg')
  const absLargePng = join(chartsDir, 'large.png')
  const absTxt = join(cwd, 'notes.txt')
  const absEnv = join(cwd, '.env')
  const absTs = join(cwd, 'index.ts')

  await writeFile(absPng, pngBytes)
  await writeFile(absJpg, jpgBytes)
  await writeFile(absSvg, svgBytes)
  await writeFile(absLargePng, largePngBytes)
  await writeFile(absTxt, 'plain text secret', 'utf8')
  await writeFile(absEnv, 'API_KEY=topsecret', 'utf8')
  await writeFile(absTs, 'export const x = 1\n', 'utf8')

  const secret = randomBytes(24).toString('hex')
  const nodeCred = randomBytes(24).toString('hex')
  const host = new Host({ data: join(workRoot, 'host'), secret, nodes: { imgnode: nodeCred } })
  const baseUrl = await host.listen()
  const node = new AgentNode({
    url: baseUrl,
    data: join(workRoot, 'node'),
    id: 'imgnode',
    name: 'ImageNode',
    folders: [cwd],
    drivers: [],
    secret: nodeCred,
  }).start()

  let closed = false
  t.after(async () => {
    if (!closed) await node.close().catch(() => {})
    await host.close().catch(() => {})
    await rm(workRoot, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
  })

  await until(() => host.hub.live.has('imgnode'))

  // Auth required
  const unauth = await fetch(`${baseUrl}/api/machines/image?node=imgnode&path=${encodeURIComponent(absPng)}`)
  assert.equal(unauth.status, 401)
  assert.equal(((await unauth.json()) as { code?: string }).code, 'UNAUTHENTICATED')

  const loginRes = await fetch(`${baseUrl}/api/login`, {
    method: 'POST',
    headers: { 'x-tycho': '1', 'content-type': 'application/json' },
    body: JSON.stringify({ secret }),
  })
  assert.equal(loginRes.status, 200)
  const cookie = loginRes.headers.get('set-cookie')!.split(';')[0]!

  // Serves PNG via relative path + cwd
  const pngRes = await fetch(
    `${baseUrl}/api/machines/image?node=imgnode&path=${encodeURIComponent('charts/loss curve.png')}&cwd=${encodeURIComponent(cwd)}`,
    { headers: { cookie } },
  )
  assert.equal(pngRes.status, 200)
  assert.equal(pngRes.headers.get('content-type'), 'image/png')
  assert.equal(pngRes.headers.get('x-content-type-options'), 'nosniff')
  assert.equal(pngRes.headers.get('cache-control'), 'private, max-age=60')
  assert.equal(pngRes.headers.get('referrer-policy'), 'no-referrer')
  assert.match(pngRes.headers.get('content-security-policy') ?? '', /script-src 'none'/)
  assert.deepEqual(Buffer.from(await pngRes.arrayBuffer()), pngBytes)

  // Serves JPEG via absolute path
  const jpgRes = await fetch(
    `${baseUrl}/api/machines/image?node=imgnode&path=${encodeURIComponent(absJpg)}`,
    { headers: { cookie } },
  )
  assert.equal(jpgRes.status, 200)
  assert.equal(jpgRes.headers.get('content-type'), 'image/jpeg')
  assert.deepEqual(Buffer.from(await jpgRes.arrayBuffer()), jpgBytes)

  // Serves SVG with strict sandboxed CSP + nosniff
  const svgRes = await fetch(
    `${baseUrl}/api/machines/image?node=imgnode&path=${encodeURIComponent('charts/diagram.svg')}&cwd=${encodeURIComponent(cwd)}`,
    { headers: { cookie } },
  )
  assert.equal(svgRes.status, 200)
  assert.equal(svgRes.headers.get('content-type'), 'image/svg+xml; charset=utf-8')
  assert.equal(svgRes.headers.get('x-content-type-options'), 'nosniff')
  const svgCsp = svgRes.headers.get('content-security-policy') ?? ''
  assert.match(svgCsp, /\bsandbox\b/)
  assert.match(svgCsp, /default-src 'none'/)
  assert.deepEqual(Buffer.from(await svgRes.arrayBuffer()), svgBytes)

  // Streams > 4MB multi-chunk image with exact SHA-256
  const largeRes = await fetch(
    `${baseUrl}/api/machines/image?node=imgnode&path=${encodeURIComponent(absLargePng)}`,
    { headers: { cookie } },
  )
  assert.equal(largeRes.status, 200)
  assert.equal(largeRes.headers.get('content-length'), String(largePngBytes.length))
  assert.equal(sha256(Buffer.from(await largeRes.arrayBuffer())), sha256(largePngBytes))

  // Rejects non-image files and directories with 415 UNSUPPORTED_IMAGE_TYPE
  for (const forbiddenPath of [absTxt, absEnv, absTs, chartsDir]) {
    const res = await fetch(
      `${baseUrl}/api/machines/image?node=imgnode&path=${encodeURIComponent(forbiddenPath)}`,
      { headers: { cookie } },
    )
    assert.equal(res.status, 415, `expected 415 for ${forbiddenPath}`)
    assert.equal(((await res.json()) as { code?: string }).code, 'UNSUPPORTED_IMAGE_TYPE')
  }

  // Live OS symlink tests when OS permits file symlinks (e.g. Linux/macOS or Windows Dev Mode)
  const trapEnvLink = join(chartsDir, 'trap-env.png')
  const trapSvgLink = join(chartsDir, 'trap-svg.png')
  let symlinksCreated = false
  try {
    await symlink(absEnv, trapEnvLink)
    await symlink(absSvg, trapSvgLink)
    symlinksCreated = true
  } catch (err) {
    const code = (err as { code?: string } | undefined)?.code
    if (code !== 'EPERM' && code !== 'EACCES') throw err
  }
  if (symlinksCreated) {
    for (const trapPath of [trapEnvLink, trapSvgLink]) {
      const res = await fetch(
        `${baseUrl}/api/machines/image?node=imgnode&path=${encodeURIComponent(trapPath)}`,
        { headers: { cookie } },
      )
      assert.equal(res.status, 415, `expected 415 for symlink ${trapPath}`)
      assert.equal(((await res.json()) as { code?: string }).code, 'UNSUPPORTED_IMAGE_TYPE')
    }
  }

  // Enforces 25 MB inline image size cap (unit check against handler)
  const fakeHub = {
    live: new Map([['imgnode', {}]]),
    query: async () => ({
      path: '/big.png', realPath: '/big.png', name: 'big.png', dir: '/',
      kind: 'file', size: 26 * 1024 * 1024, mtimeMs: 1, ext: 'png', mime: 'image/png',
    }),
  }
  const fakeStore = { needMachine: () => ({ id: 'imgnode', platform: 'linux' }) }
  await assert.rejects(
    () => handleRemoteImageRoute({
      res: {} as any,
      url: new URL('http://127.0.0.1/api/machines/image?node=imgnode&path=/big.png'),
      hub: fakeHub as any,
      store: fakeStore as any,
    }),
    (err: unknown) => err instanceof Fault && err.status === 413 && err.code === 'IMAGE_TOO_LARGE',
  )

  // Offline node -> 409 NODE_OFFLINE
  await node.close()
  closed = true
  await until(() => !host.hub.live.has('imgnode'))
  const offline = await fetch(
    `${baseUrl}/api/machines/image?node=imgnode&path=${encodeURIComponent(absPng)}`,
    { headers: { cookie } },
  )
  assert.equal(offline.status, 409)
  assert.equal(((await offline.json()) as { code?: string }).code, 'NODE_OFFLINE')
})

test('1b. GET /api/machines/image blocks symlink-to-non-image and raster/SVG class mismatch, deriving Content-Type & CSP strictly from realPath', async () => {
  const fakeStore = { needMachine: () => ({ id: 'imgnode', platform: 'linux' }) }
  const runCase = async (stat: {
    path: string; realPath: string; name: string; ext: string; mime: string; size?: number
  }) => {
    let status = 0
    let headers: Record<string, string> = {}
    const res = {
      destroyed: false,
      writableEnded: false,
      headersSent: false,
      writeHead(code: number, h: Record<string, string>) {
        status = code
        headers = h
        this.headersSent = true
        return this
      },
      write() { return true },
      end() { this.writableEnded = true; return this },
      destroy() { this.destroyed = true; return this },
      once() { return this },
      off() { return this },
    }
    const fakeHub = {
      live: new Map([['imgnode', {}]]),
      query: async (_node: string, op: string) => {
        if (op === 'stat_file') {
          return { dir: '/workspace/charts', kind: 'file', size: stat.size ?? 0, mtimeMs: 1, ...stat }
        }
        return {
          path: stat.realPath, size: stat.size ?? 0, offset: 0, length: 0,
          eof: true, mtimeMs: 1, mime: stat.mime, dataBase64: '',
        }
      },
    }
    await handleRemoteImageRoute({
      res: res as any,
      url: new URL(`http://127.0.0.1/api/machines/image?node=imgnode&path=${encodeURIComponent(stat.path)}`),
      hub: fakeHub as any,
      store: fakeStore as any,
    })
    return { status, headers }
  }

  // Symlink trap.png -> ../.env (POSIX) and trap.png -> D:\ws\secret.ts (Windows) => 415
  for (const realPath of ['/workspace/.env', 'D:\\workspace\\.env', 'D:\\workspace\\secret.ts']) {
    await assert.rejects(
      () => runCase({ path: '/workspace/charts/trap.png', realPath, name: 'trap.png', ext: 'png', mime: 'image/png' }),
      (err: unknown) => err instanceof Fault && err.status === 415 && err.code === 'UNSUPPORTED_IMAGE_TYPE',
      `must reject symlink to ${realPath}`,
    )
  }

  // Symlink trap.png -> evil.svg AND trap.svg -> real.png (raster vs svg class mismatch) => 415
  await assert.rejects(
    () => runCase({
      path: '/workspace/charts/trap.png', realPath: '/workspace/charts/evil.svg',
      name: 'trap.png', ext: 'png', mime: 'image/png',
    }),
    (err: unknown) => err instanceof Fault && err.status === 415 && err.code === 'UNSUPPORTED_IMAGE_TYPE',
  )
  await assert.rejects(
    () => runCase({
      path: '/workspace/charts/trap.svg', realPath: '/workspace/charts/real.png',
      name: 'trap.svg', ext: 'svg', mime: 'image/svg+xml',
    }),
    (err: unknown) => err instanceof Fault && err.status === 415 && err.code === 'UNSUPPORTED_IMAGE_TYPE',
  )

  // Raster symlink alias.png -> real.webp ignores spoofed st.mime and derives Content-Type/CSP from realExt
  const rasterAlias = await runCase({
    path: '/workspace/charts/alias.png', realPath: 'D:\\workspace\\charts\\real.WEBP',
    name: 'alias.png', ext: 'png', mime: 'text/html',
  })
  assert.equal(rasterAlias.status, 200)
  assert.equal(rasterAlias.headers['Content-Type'], 'image/webp')
  assert.match(rasterAlias.headers['Content-Security-Policy'] ?? '', /script-src 'none'/)

  // SVG symlink alias.svg -> real.svg ignores spoofed st.mime and enforces strict sandboxed SVG CSP
  const svgAlias = await runCase({
    path: '/workspace/charts/alias.svg', realPath: '/workspace/charts/real.SVG',
    name: 'alias.svg', ext: 'svg', mime: 'image/png',
  })
  assert.equal(svgAlias.status, 200)
  assert.equal(svgAlias.headers['Content-Type'], 'image/svg+xml; charset=utf-8')
  assert.match(svgAlias.headers['Content-Security-Policy'] ?? '', /\bsandbox\b/)
  assert.match(svgAlias.headers['Content-Security-Policy'] ?? '', /default-src 'none'/)
})

test('2. Frontend media helpers: isImageFileRef, isLongUserMessage, resolveChatImageUrl, extractImageName', () => {
  // isImageFileRef: accepts standard web images by mime or extension
  assert.equal(isImageFileRef({ name: 'shot.png', mime: 'image/png' }), true)
  assert.equal(isImageFileRef({ name: 'PHOTO.JPEG' }), true)
  assert.equal(isImageFileRef({ name: 'anim.webp', mime: 'application/octet-stream' }), true)
  assert.equal(isImageFileRef({ name: 'clip.gif' }), true)
  assert.equal(isImageFileRef({ name: 'bitmap.bmp' }), true)
  assert.equal(isImageFileRef({ name: 'modern.avif' }), true)
  assert.equal(isImageFileRef({ name: 'paste-blob', mime: 'image/png; charset=binary' }), true)

  // isImageFileRef: rejects raw / non-renderable formats & non-image files
  assert.equal(isImageFileRef({ name: 'camera.cr2', mime: 'image/x-canon-cr2' }), false)
  assert.equal(isImageFileRef({ name: 'camera.dng', mime: 'image/x-adobe-dng' }), false)
  assert.equal(isImageFileRef({ name: 'scan.tiff', mime: 'image/tiff' }), false)
  assert.equal(isImageFileRef({ name: 'iphone.heic', mime: 'image/heic' }), false)
  assert.equal(isImageFileRef({ name: 'design.psd', mime: 'image/vnd.adobe.photoshop' }), false)
  assert.equal(isImageFileRef({ name: 'vector.svg', mime: 'image/svg+xml' }), false)
  assert.equal(isImageFileRef({ name: 'notes.md', mime: 'text/markdown' }), false)
  assert.equal(isImageFileRef({ name: '.env' }), false)

  // isLongUserMessage: > 10 lines OR > 700 chars
  assert.equal(LONG_USER_MSG_LINES, 10)
  assert.equal(LONG_USER_MSG_CHARS, 700)
  assert.equal(isLongUserMessage(''), false)
  assert.equal(isLongUserMessage(Array.from({ length: 10 }, (_, i) => `line ${i + 1}`).join('\n')), false)
  assert.equal(isLongUserMessage(Array.from({ length: 11 }, (_, i) => `line ${i + 1}`).join('\n')), true)
  assert.equal(isLongUserMessage('a'.repeat(700)), false)
  assert.equal(isLongUserMessage('a'.repeat(701)), true)

  // resolveChatImageUrl: safe internal/data/local images only, never external trackers or non-images
  const ctx = { nodeId: 'node-1', cwd: 'D:/code/tycho' }
  const dataPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
  assert.equal(resolveChatImageUrl(dataPng, ctx), dataPng)
  assert.equal(resolveChatImageUrl('data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=', ctx), '')
  assert.equal(resolveChatImageUrl('/api/file?id=abc&inline=1', ctx), '/api/file?id=abc&inline=1')
  assert.equal(resolveChatImageUrl('/api/machines/preview/tok123/a.png', ctx), '/api/machines/preview/tok123/a.png')
  assert.equal(resolveChatImageUrl('/api/machines/image?node=n1&path=a.png', ctx), '/api/machines/image?node=n1&path=a.png')
  assert.equal(resolveChatImageUrl('https://tracker.example/pixel.png', ctx), '')
  assert.equal(resolveChatImageUrl('http://evil.local/img.jpg', ctx), '')
  assert.equal(resolveChatImageUrl('//cdn.example/img.png', ctx), '')
  assert.equal(resolveChatImageUrl('javascript:alert(1)', ctx), '')

  assert.equal(
    resolveChatImageUrl('./charts/eval.png', ctx),
    '/api/machines/image?node=node-1&path=charts%2Feval.png&cwd=D%3A%2Fcode%2Ftycho',
  )
  assert.equal(
    resolveChatImageUrl('D:\\plots\\diagram.svg', { nodeId: 'node-1' }),
    '/api/machines/image?node=node-1&path=D%3A%2Fplots%2Fdiagram.svg',
  )
  assert.equal(
    resolveChatImageUrl('file:///home/u/loss.webp', ctx),
    '/api/machines/image?node=node-1&path=%2Fhome%2Fu%2Floss.webp&cwd=D%3A%2Fcode%2Ftycho',
  )
  assert.equal(resolveChatImageUrl('src/secret.ts', ctx), '')
  assert.equal(resolveChatImageUrl('.env', ctx), '')
  assert.equal(resolveChatImageUrl('./charts/eval.png', {}), '')

  assert.equal(extractImageName('Loss Curve', '/api/machines/image?node=n1&path=a.png'), 'Loss Curve')
  assert.equal(extractImageName('', '/api/machines/image?node=n1&path=charts%2Fplot%201.png'), 'plot 1.png')
  assert.equal(extractImageName(null, dataPng), 'image')
})

test('3. Chronological turn stream preserves blocks=[steps, text, steps] while keeping flat steps & text intact', () => {
  const entries: Entry[] = [
    mkEntry({ type: 'start', turn: 't-chron' }),
    mkEntry({
      type: 'progress',
      turn: 't-chron',
      text: 'Read',
      detail: { toolCallId: 'c1', kind: 'read', name: 'Read', input: { file_path: '/repo/a.ts' }, status: 'running' },
    }),
    mkEntry({
      type: 'progress',
      turn: 't-chron',
      text: 'Read',
      detail: { toolCallId: 'c1', kind: 'read', name: 'Read', input: { file_path: '/repo/a.ts' }, status: 'completed' },
    }),
    mkEntry({ type: 'answer', turn: 't-chron', text: '已提交 #9536，正在运行验证…' }),
    mkEntry({ type: 'progress', turn: 't-chron', text: 'Thinking about step 2' }),
    mkEntry({
      type: 'progress',
      turn: 't-chron',
      text: 'npm test',
      detail: { toolCallId: 'c2', kind: 'execute', status: 'running' },
    }),
  ]

  const { items, activeBusy } = reduceTimeline(entries, new Set(), trZh)
  assert.equal(activeBusy, true)
  assert.equal(items.length, 1)
  const turn = items[0]
  assert.equal(turn?.kind, 'turn')
  if (turn?.kind === 'turn') {
    assert.equal(turn.steps.length, 3)
    assert.equal(turn.text, '已提交 #9536，正在运行验证…')
    assert.equal(turn.blocks.length, 3)
    assert.equal(turn.blocks[0]?.kind, 'steps')
    assert.equal(turn.blocks[1]?.kind, 'text')
    assert.equal(turn.blocks[2]?.kind, 'steps')
    if (turn.blocks[0]?.kind === 'steps') {
      assert.equal(turn.blocks[0].steps.length, 1)
      assert.equal(turn.blocks[0].steps[0]?.status, 'completed')
    }
    if (turn.blocks[1]?.kind === 'text') {
      assert.equal(turn.blocks[1].text, '已提交 #9536，正在运行验证…')
    }
    if (turn.blocks[2]?.kind === 'steps') {
      assert.equal(turn.blocks[2].steps.length, 2)
      assert.equal(turn.blocks[2].steps[0]?.kind, 'think')
      assert.equal(turn.blocks[2].steps[1]?.kind, 'shell')
      assert.equal(turn.blocks[2].steps[1]?.status, 'running')
    }
  }

  // Interleaved thoughts do NOT coalesce backwards across an interim text block,
  // and cumulative answers only append the new suffix after later steps.
  const entries2: Entry[] = [
    mkEntry({ type: 'start', turn: 't-cum' }),
    mkEntry({ type: 'progress', turn: 't-cum', text: 'First thought.' }),
    mkEntry({ type: 'answer', turn: 't-cum', text: 'Interim status' }),
    mkEntry({ type: 'progress', turn: 't-cum', text: 'Second thought.' }),
    mkEntry({ type: 'answer', turn: 't-cum', text: 'Interim status\n\nFinal summary' }),
    mkEntry({ type: 'end', turn: 't-cum', state: 'completed' }),
  ]
  const res2 = reduceTimeline(entries2, new Set(), trZh)
  const turn2 = res2.items[0]
  assert.equal(turn2?.kind, 'turn')
  if (turn2?.kind === 'turn') {
    assert.equal(turn2.blocks.length, 4)
    assert.deepEqual(
      turn2.blocks.map((b) => (b.kind === 'steps' ? `steps:${b.steps.length}` : `text:${b.text}`)),
      ['steps:1', 'text:Interim status', 'steps:1', 'text:Final summary'],
    )
    assert.equal(turn2.text, 'Interim status\n\nFinal summary')
  }
})

test('4. extractTurnFiles collapses relative-vs-absolute duplicate file chips cleanly without collapsing ambiguous paths', () => {
  const mkStep = (key: string, kind: 'read' | 'write', path: string): NormalizedStep => ({
    key,
    kind,
    status: 'completed',
    verb: kind === 'read' ? '读取' : '编辑文件',
    rawText: path,
    detail: { Path: path },
    startedAt: 1,
  })

  // Absolute modified + relative sub-path + bare filename with line range -> 1 single chip!
  // Also read-only absolute + markdown bare filename -> merges into full absolute path chip!
  const collapsed = extractTurnFiles(
    [
      mkStep('s1', 'write', 'D:\\code\\cluster\\portal\\src\\components\\WorkspaceFallbackModal.test.tsx'),
      mkStep('s2', 'read', 'D:/code/cluster/config/release-upgrade-portal.json'),
    ],
    [
      'Updated [WorkspaceFallbackModal.test.tsx](portal/src/components/WorkspaceFallbackModal.test.tsx#L12-L30)',
      'and [test](WorkspaceFallbackModal.test.tsx)',
      'and verified [release-upgrade-portal.json](release-upgrade-portal.json).',
    ].join(' '),
  )

  assert.equal(collapsed.length, 2)
  assert.deepEqual(collapsed[0], {
    path: 'D:/code/cluster/portal/src/components/WorkspaceFallbackModal.test.tsx',
    name: 'WorkspaceFallbackModal.test.tsx',
    action: 'modified',
    lineStart: 12,
    lineEnd: 30,
  })
  assert.deepEqual(collapsed[1], {
    path: 'D:/code/cluster/config/release-upgrade-portal.json',
    name: 'release-upgrade-portal.json',
    action: 'referenced',
  })

  // Relative-only longer path + bare filename collapses to longer relative path
  const relOnly = extractTurnFiles(
    [],
    'Check [a](portal/src/Foo.tsx) and [b](Foo.tsx#L5).',
  )
  assert.deepEqual(relOnly, [
    { path: 'portal/src/Foo.tsx', name: 'Foo.tsx', action: 'referenced', lineStart: 5 },
  ])

  // Ambiguous bare filename matching two distinct absolute paths is NOT merged blindly
  const ambiguous = extractTurnFiles(
    [
      mkStep('a1', 'write', 'D:/repo/pkg-a/index.ts'),
      mkStep('a2', 'write', 'D:/repo/pkg-b/index.ts'),
    ],
    'See [index.ts](index.ts).',
  )
  assert.equal(ambiguous.length, 3)
  assert.deepEqual(
    ambiguous.map((f) => f.path),
    ['D:/repo/pkg-a/index.ts', 'D:/repo/pkg-b/index.ts', 'index.ts'],
  )

  // Cross-bucket promotion must NOT promote a relative primary entry from reads when primary has a competing suffix match
  const crossBucketCompeting = extractTurnFiles(
    [
      mkStep('w1', 'write', 'D:/repo/a/foo.ts'),
      mkStep('r1', 'read', 'D:/repo/b/foo.ts'),
    ],
    'Updated [foo.ts](foo.ts).',
  )
  assert.deepEqual(crossBucketCompeting, [
    { path: 'D:/repo/a/foo.ts', name: 'foo.ts', action: 'modified' },
  ])

  // Unambiguous same-path across primary + reads still merges cleanly (preserving line range)
  const crossBucketSame = extractTurnFiles(
    [
      mkStep('w2', 'write', 'D:/repo/a/bar.ts'),
      mkStep('r2', 'read', 'D:/repo/a/bar.ts'),
    ],
    'Updated [bar.ts](bar.ts#L10-L20).',
  )
  assert.deepEqual(crossBucketSame, [
    { path: 'D:/repo/a/bar.ts', name: 'bar.ts', action: 'modified', lineStart: 10, lineEnd: 20 },
  ])

  // Ambiguous reads with no match in primary keeps relative path unpromoted
  const ambiguousReads = extractTurnFiles(
    [
      mkStep('r3', 'read', 'D:/repo/a/baz.ts'),
      mkStep('r4', 'read', 'D:/repo/b/baz.ts'),
    ],
    'Check [baz.ts](baz.ts).',
  )
  assert.deepEqual(ambiguousReads, [
    { path: 'baz.ts', name: 'baz.ts', action: 'referenced' },
  ])
})
