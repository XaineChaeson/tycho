import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { chromium } from 'playwright-core'
import { buildWeb, transformKatexCss } from '../build.ts'
import { createHost } from '../src/cli/main.ts'
import type { Emit, Input } from '../src/contracts/native.ts'
import { StaticAssetServer } from '../src/host/assets.ts'
import { AgentNode } from '../src/node/node.ts'
import { computePackageDepsHash } from '../src/util/build-id.ts'
import { extractMath, isSafeResolvedImgSrc } from '../src/web/content.ts'
import { getLoadedKatex, loadKatex, renderKatexToHtml } from '../src/web/lib/katex-loader.ts'
import { candidateAssets, until } from './rig.ts'

const executablePath = process.env.TYCHO_BROWSER

test('P25-1: buildWeb bundles KaTeX woff2-only CSS & fonts, registers manifest, and keeps app.js free of KaTeX runtime', async (t) => {
  const outDir = await mkdtemp(join(tmpdir(), 'tycho-p25-katex-build-'))
  t.after(async () => rm(outDir, { recursive: true, force: true, maxRetries: 6 }))

  const manifest = await buildWeb(outDir)
  assert.match(manifest.buildId ?? '', /^[a-f0-9]{16}$/)

  const katexCssPath = join(outDir, 'assets', 'katex.css')
  const katexCss = await readFile(katexCssPath, 'utf8')
  assert.ok(katexCss.length > 5_000, 'assets/katex.css must be populated')
  assert.equal(/\.ttf\b/i.test(katexCss), false, 'assets/katex.css must not reference .ttf fonts')
  assert.equal(/\.woff(?!2)\b/i.test(katexCss), false, 'assets/katex.css must not reference legacy .woff fonts')
  assert.equal(/url\(\s*['"]?fonts\//i.test(katexCss), false, 'assets/katex.css must rewrite all url(fonts/...)')

  const cssFontUrls = [...katexCss.matchAll(/url\(\/assets\/katex-fonts\/([^)]+\.woff2)\)\s*format\("woff2"\)/g)].map(
    (m) => m[1]!,
  )
  assert.equal(cssFontUrls.length, 20, 'Expected all 20 KaTeX @font-face woff2 declarations')

  const copiedFonts = (await readdir(join(outDir, 'assets', 'katex-fonts'))).sort()
  assert.equal(copiedFonts.length, 20)
  assert.ok(copiedFonts.every((name) => name.endsWith('.woff2')), 'Only .woff2 fonts may be copied')

  const manifestDisk = JSON.parse(await readFile(join(outDir, 'asset-manifest.json'), 'utf8'))
  assert.equal(manifestDisk.files['/assets/katex.css']?.path, 'assets/katex.css')
  assert.equal(manifestDisk.files['/assets/katex.css']?.mime, 'text/css; charset=utf-8')

  for (const fontName of cssFontUrls) {
    assert.ok(copiedFonts.includes(fontName), `Missing copied font ${fontName}`)
    const entry = manifestDisk.files[`/assets/katex-fonts/${fontName}`]
    assert.ok(entry, `Missing manifest entry for /assets/katex-fonts/${fontName}`)
    assert.equal(entry.path, `assets/katex-fonts/${fontName}`)
    assert.equal(entry.mime, 'font/woff2')
    assert.equal(entry.immutable, true)
  }

  // Re-running buildWeb cleans stale files in assets/katex-fonts/ and keeps katex.css valid
  await writeFile(join(outDir, 'assets', 'katex-fonts', 'stale-legacy.ttf'), 'junk')
  const manifest2 = await buildWeb(outDir)
  assert.equal(manifest2.buildId, manifest.buildId, 'Deterministic buildId across clean rebuilds')
  const fontsAfterRebuild = await readdir(join(outDir, 'assets', 'katex-fonts'))
  assert.equal(fontsAfterRebuild.includes('stale-legacy.ttf'), false)
  assert.equal(fontsAfterRebuild.length, 20)

  // Strictly lazy-loaded: zero KaTeX runtime code in dist/app.js or dist/app.css
  const appJs = await readFile(join(outDir, 'app.js'), 'utf8')
  const appCss = await readFile(join(outDir, 'app.css'), 'utf8')
  assert.equal(appJs.includes('katex-mathml'), false, 'dist/app.js must not inline KaTeX runtime')
  assert.equal(appJs.includes('KaTeX_Main'), false, 'dist/app.js must not inline KaTeX font metrics')
  assert.equal(appJs.includes('KaTeX_AMS'), false, 'dist/app.js must not inline KaTeX AMS metrics')
  assert.equal(appCss.includes('katex-mathml'), false, 'dist/app.css must not inline KaTeX styles')
  assert.equal(appCss.includes('KaTeX_Main'), false, 'dist/app.css must not inline KaTeX @font-face')

  // Separate lazy JS chunk exists and carries KaTeX runtime
  const assetJsFiles = (await readdir(join(outDir, 'assets'))).filter((f) => f.endsWith('.js'))
  let foundLazyKatexChunk = false
  for (const name of assetJsFiles) {
    const chunkText = await readFile(join(outDir, 'assets', name), 'utf8')
    if (chunkText.includes('katex-mathml')) {
      foundLazyKatexChunk = true
      assert.equal(manifestDisk.files[`/assets/${name}`]?.immutable, true)
    }
  }
  assert.equal(foundLazyKatexChunk, true, 'Expected a dedicated lazy-loaded KaTeX JS chunk in dist/assets/')

  // StaticAssetServer serves /assets/katex.css and /assets/katex-fonts/*.woff2 cleanly
  const assetServer = new StaticAssetServer()
  const probeServe = async (urlPath: string) => {
    const headers: Record<string, string> = {}
    let body: Buffer = Buffer.alloc(0)
    const req = { url: urlPath } as IncomingMessage
    const res = {
      setHeader(k: string, v: string) { headers[k.toLowerCase()] = String(v) },
      end(chunk?: Buffer | string) { body = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk ?? '') },
    } as unknown as ServerResponse
    const served = await assetServer.tryServe(req, urlPath, res, outDir)
    return { served, headers, body }
  }

  const cssRes = await probeServe('/assets/katex.css')
  assert.equal(cssRes.served, true)
  assert.equal(cssRes.headers['content-type'], 'text/css; charset=utf-8')
  assert.ok(cssRes.body.length > 5_000)

  const fontRes = await probeServe('/assets/katex-fonts/KaTeX_Main-Regular.woff2')
  assert.equal(fontRes.served, true)
  assert.equal(fontRes.headers['content-type'], 'font/woff2')
  assert.equal(fontRes.headers['cache-control'], 'public, max-age=31536000, immutable')
  assert.ok(fontRes.body.length > 5_000)

  await assert.rejects(() => probeServe('/assets/katex-fonts/KaTeX_Main-Regular.ttf'), { status: 404 })

  // package.json runtime dependencies hash stays unchanged (katex stays in devDependencies)
  const pkg = JSON.parse(await readFile(join(import.meta.dirname, '..', 'package.json'), 'utf8'))
  assert.equal(
    computePackageDepsHash(pkg),
    'f94b4182567882d9571907a70f5f917e7062d6a99651e28f781526a213e45416',
  )
})

test('P25-2: transformKatexCss strips legacy woff/ttf fallbacks cleanly', () => {
  const sample =
    '@font-face{font-family:KaTeX_Main;src:url(fonts/KaTeX_Main-Regular.woff2) format("woff2"),url(fonts/KaTeX_Main-Regular.woff) format("woff"),url(fonts/KaTeX_Main-Regular.ttf) format("truetype")}.katex{font-size:1.21em}'
  const out = transformKatexCss(sample)
  assert.equal(
    out,
    '@font-face{font-family:KaTeX_Main;src:url(/assets/katex-fonts/KaTeX_Main-Regular.woff2) format("woff2")}.katex{font-size:1.21em}',
  )
})

test('P25-3: loadKatex caches singleton, injects stylesheet once in browser, and renderKatexToHtml renders complex math safely', async () => {
  const appended: Array<{ tag: string; rel?: string; href?: string; attrs: Record<string, string> }> = []
  const prevDoc = globalThis.document
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: {
      compatMode: 'CSS1Compat',
      head: {
        querySelector(sel: string) {
          return sel === 'link[data-tycho-katex="1"]'
            ? appended.find((el) => el.attrs['data-tycho-katex'] === '1') ?? null
            : null
        },
        append(node: { tag: string; rel?: string; href?: string; attrs: Record<string, string> }) {
          appended.push(node)
        },
      },
      createElement(tag: string) {
        const attrs: Record<string, string> = {}
        return {
          tag,
          attrs,
          setAttribute(k: string, v: string) { attrs[k] = v },
        }
      },
    },
  })

  try {
    const [k1, k2] = await Promise.all([loadKatex(), loadKatex()])
    assert.equal(k1, k2)
    assert.equal(getLoadedKatex(), k1)
    assert.equal(appended.length, 1, 'KaTeX stylesheet link must be appended exactly once')
    assert.equal(appended[0]?.tag, 'link')
    assert.equal(appended[0]?.rel, 'stylesheet')
    assert.equal(appended[0]?.href, '/assets/katex.css')
    assert.equal(appended[0]?.attrs['data-tycho-katex'], '1')

    await loadKatex()
    assert.equal(appended.length, 1, 'Repeated loadKatex calls must not duplicate stylesheet link')

    const matrixHtml = renderKatexToHtml(k1, '\\begin{pmatrix} a & b \\\\ c & d \\end{pmatrix}', true)
    assert.match(matrixHtml, /katex-display/)
    assert.match(matrixHtml, /<math[^>]+display="block"/)
    assert.match(matrixHtml, /mtable/)

    const partialHtml = renderKatexToHtml(k1, '\\frac{\\partial L}{\\partial \\theta}', true)
    assert.match(partialHtml, /katex-display/)
    assert.match(partialHtml, /mfrac/)
    assert.match(partialHtml, /∂/)

    const sumHtml = renderKatexToHtml(k1, '\\sum_{i=1}^n x_i^2', false)
    assert.match(sumHtml, /class="katex"/)
    assert.equal(sumHtml.includes('katex-display'), false)
    assert.match(sumHtml, /∑/)

    // Invalid LaTeX and macro bomb must not throw (throwOnError: false, maxExpand: 200)
    const badHtml = renderKatexToHtml(k1, '\\frac{1}{', true)
    assert.match(badHtml, /katex-error/)
    const bombHtml = renderKatexToHtml(k1, '\\def\\a{\\a\\a}\\a', false)
    assert.match(bombHtml, /katex-error/)

    // Strict XSS safety (trust: false)
    const scriptHtml = renderKatexToHtml(k1, '<script>alert(1)</script>', false)
    assert.equal(/<script\b/i.test(scriptHtml), false)

    const imgHtml = renderKatexToHtml(k1, '<img src=x onerror="window.__xss=1">', false)
    assert.equal(/<img\b/i.test(imgHtml), false)

    const htmlDataOut = renderKatexToHtml(k1, '\\htmlData{evil=1}{x}', false)
    assert.equal(/\bdata-evil\s*=/i.test(htmlDataOut), false)

    const hrefOut = renderKatexToHtml(k1, '\\href{javascript:alert(1)}{click}', false)
    assert.equal(/<a\b/i.test(hrefOut), false)

    const urlOut = renderKatexToHtml(k1, '\\url{javascript:alert(1)}', false)
    assert.equal(/<a\b/i.test(urlOut), false)

    const includeImgOut = renderKatexToHtml(k1, '\\includegraphics{https://evil.example/x.png}', false)
    assert.equal(/<img\b/i.test(includeImgOut), false)
  } finally {
    Object.defineProperty(globalThis, 'document', { configurable: true, value: prevDoc })
  }
})

test('P25-4: extractMath skips code & escaped dollars; isSafeResolvedImgSrc allows /api/machines/image?', () => {
  const sample = [
    'Inline $E = mc^2$, cost \\$50, code `$raw$`.',
    '```tex',
    '$$\\frac{1}{2}$$',
    '```',
    '$$\\frac{\\partial L}{\\partial \\theta}$$',
  ].join('\n')
  const { tokens, masked } = extractMath(sample)
  assert.deepEqual(tokens, [
    { block: false, tex: 'E = mc^2' },
    { block: true, tex: '\\frac{\\partial L}{\\partial \\theta}' },
  ])
  assert.ok(masked.includes('\\$50'))
  assert.ok(masked.includes('`$raw$`'))
  assert.ok(masked.includes('$$\\frac{1}{2}$$'))

  // Allowed resolved image URLs
  assert.equal(isSafeResolvedImgSrc('/api/machines/image?node=n1&path=%2Ftmp%2Fplot.png'), true)
  assert.equal(isSafeResolvedImgSrc('/api/machines/preview/tok123/img/chart.png'), true)
  assert.equal(isSafeResolvedImgSrc('/api/file?id=abc&inline=1'), true)
  assert.equal(isSafeResolvedImgSrc('https://example.com/a.png'), true)
  assert.equal(isSafeResolvedImgSrc('blob:http://localhost:3000/123'), true)
  assert.equal(isSafeResolvedImgSrc('data:image/png;base64,iVBORw0KGgo='), true)

  // Rejected unsafe or unexpected image URLs
  assert.equal(isSafeResolvedImgSrc(''), false)
  assert.equal(isSafeResolvedImgSrc('/api/logout'), false)
  assert.equal(isSafeResolvedImgSrc('/api/machines/image'), false)
  assert.equal(isSafeResolvedImgSrc('//evil.example/a.png'), false)
  assert.equal(isSafeResolvedImgSrc('javascript:alert(1)'), false)
  assert.equal(isSafeResolvedImgSrc('data:image/svg+xml;base64,PHN2Zz4='), false)
  assert.equal(isSafeResolvedImgSrc('/api/machines/image?node=n1\nfoo'), false)
})

test(
  'P25-5: real browser strictly lazy-loads KaTeX chunk, CSS & woff2 fonts with zero 404s and XSS safety',
  {
    skip: executablePath ? false : 'Set TYCHO_BROWSER to Chromium/Edge binary',
    timeout: 60_000,
  },
  async (t) => {
    const data = await mkdtemp(join(tmpdir(), 'tycho-p25-katex-e2e-'))
    const cleanup: Array<() => Promise<void>> = []
    t.after(async () => {
      for (const close of cleanup.reverse()) await close().catch(() => {})
      await rm(data, { recursive: true, force: true, maxRetries: 6 })
    })

    const wsDir = join(data, 'ws')
    await mkdir(wsDir, { recursive: true })
    const secret = randomUUID()
    const nodeSecret = randomUUID()
    const host = createHost({
      data: join(data, 'host'),
      secret,
      nodes: { 'node-math': nodeSecret },
      assets: await candidateAssets(),
    })
    const url = await host.listen()
    cleanup.push(() => {
      host.server.closeAllConnections()
      return host.close()
    })

    let emit!: Emit
    let turnNum = 0
    const node = new AgentNode({
      data: join(data, 'node'),
      id: 'node-math',
      name: 'MathNode',
      folders: [wsDir],
      url,
      secret: nodeSecret,
      drivers: [{
        id: 'mock',
        command: 'fake',
        label: 'Mock',
        login: true,
        open: async (_cfg, output) => {
          emit = output
          return {
            async send(input: Input) {
              turnNum++
              emit({ type: 'ack', id: input.id })
              emit({ type: 'start', id: input.id, turn: input.id })
              const answer = turnNum === 1
                ? [
                    'Inline $E = mc^2$ and $\\sum_{i=1}^n x_i^2$, cost \\$50, code `$raw$`,',
                    'xss $<img src=x onerror="window.__xss=1">$ and $\\htmlData{evil=1}{x}$ and $\\href{javascript:alert(1)}{click}$.',
                    '',
                    '$$\\begin{pmatrix} a & b \\\\ c & d \\end{pmatrix}$$',
                    '',
                    '$$\\frac{\\partial L}{\\partial \\theta}$$',
                  ].join('\n')
                : 'Second render sync: $\\int_0^1 x^2\\,dx = \\frac{1}{3}$'
              emit({ type: 'answer', turn: input.id, id: input.id, text: answer })
              emit({ type: 'end', turn: input.id, id: input.id, state: 'completed' })
            },
            async close() {},
          }
        },
      }],
    }).start()
    cleanup.push(() => node.close())
    await until(() => host.hub.live.has('node-math'), 10_000)

    const proj = host.hub.project({ name: 'MathProj', node: 'node-math', driver: 'mock', cwd: wsDir })
    const topic = host.hub.topic({ project: proj.id, name: 'MathTopic', node: 'node-math', driver: 'mock', cwd: wsDir })

    const browser = await chromium.launch({ executablePath, headless: true })
    cleanup.push(() => browser.close())
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
    const pageErrors: string[] = []
    const responses: Array<{ url: string; status: number }> = []
    page.on('pageerror', (err) => pageErrors.push(err.message))
    page.on('response', (res) => responses.push({ url: res.url(), status: res.status() }))
    page.setDefaultTimeout(10_000)

    await page.goto(`${url}/#p=${proj.id}&v=chat&t=${topic.id}`)
    await page.getByLabel('连接密钥').fill(secret)
    await page.getByRole('button', { name: '连接', exact: true }).click()
    const editor = page.getByRole('textbox', { name: '消息' })
    await editor.waitFor({ state: 'visible' })

    // Before any math appears, zero KaTeX JS/CSS/font assets may be requested
    assert.equal(
      responses.some((r) => /katex/i.test(r.url)),
      false,
      `KaTeX must not load before math is rendered: ${JSON.stringify(responses.filter((r) => /katex/i.test(r.url)))}`,
    )

    await editor.fill('show math')
    await editor.press('Enter')

    await page.locator('.math-block .katex-display .katex').first().waitFor({ state: 'visible' })
    await page.locator('.math-inline .katex').first().waitFor({ state: 'visible' })

    const katexResponses = responses.filter((r) => /katex/i.test(r.url))
    assert.ok(katexResponses.some((r) => /\/assets\/katex-[^/]+\.js$/.test(r.url) && r.status === 200))
    assert.ok(katexResponses.some((r) => r.url.endsWith('/assets/katex.css') && r.status === 200))
    assert.ok(katexResponses.some((r) => /\/assets\/katex-fonts\/.+\.woff2$/.test(r.url) && r.status === 200))
    assert.equal(katexResponses.some((r) => r.status >= 400), false, `Unexpected 4xx/5xx: ${JSON.stringify(katexResponses)}`)
    assert.equal(responses.some((r) => /\.(?:ttf|woff)(?:\?|$)/i.test(r.url)), false, 'No legacy .ttf/.woff requests')

    const audit = await page.evaluate(() => ({
      linkCount: document.querySelectorAll('link[data-tycho-katex="1"]').length,
      blockKatexCount: document.querySelectorAll('.math-block .katex-display .katex').length,
      inlineKatexCount: document.querySelectorAll('.math-inline .katex').length,
      xss: (window as { __xss?: unknown }).__xss,
      badEls: document.querySelectorAll('[role="log"] script, [role="log"] [onerror], [role="log"] [data-evil], [role="log"] a[href^="javascript:"]').length,
      text: document.querySelector('[role="log"] .markdown')?.textContent ?? '',
    }))
    assert.equal(audit.linkCount, 1)
    assert.equal(audit.blockKatexCount, 2)
    assert.ok(audit.inlineKatexCount >= 2)
    assert.equal(audit.xss, undefined)
    assert.equal(audit.badEls, 0)
    assert.match(audit.text, /\$50/)
    assert.match(audit.text, /\$raw\$/)

    // Second math message uses cached KaTeX synchronously without duplicating <link>
    await editor.fill('more math')
    await editor.press('Enter')
    await page.getByText('Second render sync:').waitFor({ state: 'visible' })
    const linkCountAfter = await page.locator('link[data-tycho-katex="1"]').count()
    assert.equal(linkCountAfter, 1)
    assert.deepEqual(pageErrors, [])
  },
)
