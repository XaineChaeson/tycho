import { compile, optimize } from '@tailwindcss/node'
import { Scanner } from '@tailwindcss/oxide'
import { build, type BuildResult } from 'esbuild'
import { createHash } from 'node:crypto'
import { copyFile, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, extname, join, relative, resolve } from 'node:path'
import { icon } from './src/cli/icon.ts'
import type { AssetManifest, AssetManifestEntry } from './src/contracts/browser.ts'

const ROOT_DIR = import.meta.dirname
const WEB_DIR = join(ROOT_DIR, 'src', 'web')
const KATEX_DIST_DIR = join(ROOT_DIR, 'node_modules', 'katex', 'dist')
const DEFAULT_OUT_DIR = join(ROOT_DIR, 'dist')
const MANIFEST_NAME = 'asset-manifest.json'

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
}

function addEntry(files: Record<string, AssetManifestEntry>, relPath: string, immutable?: boolean): void {
  const norm = relPath.replaceAll('\\', '/').replace(/^\.\//, '')
  if (!norm || norm.startsWith('/') || norm.split('/').includes('..') || norm === MANIFEST_NAME || norm.endsWith('.map')) return
  const entry: AssetManifestEntry = {
    path: norm,
    mime: MIME[extname(norm).toLowerCase()] ?? 'application/octet-stream',
    immutable: immutable ?? norm.startsWith('assets/'),
  }
  files[`/${norm}`] = entry
  if (norm === 'index.html') files['/'] = entry
}

function addMetafile(files: Record<string, AssetManifestEntry>, outDir: string, res: BuildResult): void {
  if (!res.metafile) return
  const absOut = resolve(outDir)
  for (const key of Object.keys(res.metafile.outputs)) {
    const rel = relative(absOut, resolve(process.cwd(), key)).replaceAll('\\', '/')
    if (rel && !rel.startsWith('/') && !rel.startsWith('..') && !rel.split('/').includes('..')) addEntry(files, rel)
  }
}

async function writeAtomic(targetPath: string, content: string | Buffer): Promise<void> {
  const tmp = `${targetPath}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`
  await writeFile(tmp, content)
  try { await rename(tmp, targetPath) } catch (err) { await rm(tmp, { force: true }).catch(() => {}); throw err }
}

export function transformKatexCss(rawCss: string): string {
  return rawCss.replace(/@font-face\s*\{[^}]*\}/g, (block) =>
    block.replace(/src\s*:[^;}]+/gi, (srcDecl) => {
      const woff2Urls = [
        ...srcDecl.matchAll(
          /url\(\s*(['"]?)fonts\/([^)'"]+\.woff2)\1\s*\)\s*format\(\s*(['"]?)woff2\3\s*\)/gi,
        ),
      ]
      if (!woff2Urls.length) return srcDecl
      return `src:${woff2Urls
        .map((m) => `url(/assets/katex-fonts/${m[2]}) format("woff2")`)
        .join(',')}`
    }),
  )
}

async function bundleKatexAssets(
  dir: string,
  files: Record<string, AssetManifestEntry>,
): Promise<void> {
  const assetsDir = join(dir, 'assets')
  const fontsOutDir = join(assetsDir, 'katex-fonts')
  await mkdir(fontsOutDir, { recursive: true })

  const fontsSrcDir = join(KATEX_DIST_DIR, 'fonts')
  const srcEntries = await readdir(fontsSrcDir, { withFileTypes: true })
  const woff2Names = srcEntries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.woff2'))
    .map((entry) => entry.name)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  const woff2Set = new Set(woff2Names)

  const staleFonts = await readdir(fontsOutDir, { withFileTypes: true }).catch(() => [])
  await Promise.all(
    staleFonts
      .filter((entry) => entry.isFile() && !woff2Set.has(entry.name))
      .map((entry) => rm(join(fontsOutDir, entry.name), { force: true })),
  )

  await Promise.all(
    woff2Names.map(async (name) => {
      const bytes = await readFile(join(fontsSrcDir, name))
      await writeAtomic(join(fontsOutDir, name), bytes)
    }),
  )
  for (const name of woff2Names) {
    addEntry(files, `assets/katex-fonts/${name}`, true)
  }

  const rawKatexCss = await readFile(join(KATEX_DIST_DIR, 'katex.min.css'), 'utf8')
  const katexCss = transformKatexCss(rawKatexCss)
  await writeAtomic(join(assetsDir, 'katex.css'), katexCss)
  addEntry(files, 'assets/katex.css', false)
}

export async function compileTailwindCss(
  entryPath: string = join(WEB_DIR, 'app.css'),
  opts: { minify?: boolean } = {},
): Promise<string> {
  const source = await readFile(entryPath, 'utf8')
  const compiler = await compile(source, { base: dirname(entryPath), from: entryPath, onDependency: () => {} })
  const sources = [
    ...(compiler.root && compiler.root !== 'none'
      ? [{ base: compiler.root.base, pattern: compiler.root.pattern, negated: false }]
      : []),
    ...compiler.sources,
  ]
  const built = compiler.build(new Scanner({ sources }).scan())
  return optimize(built, { file: entryPath, minify: opts.minify ?? true }).code
}

export async function buildWeb(dir: string = DEFAULT_OUT_DIR): Promise<AssetManifest> {
  // Never wipe caller `dir`: test suites share `dir` with Host data files.
  await mkdir(dir, { recursive: true })
  const assetsDir = join(dir, 'assets')
  const staleAssets = await readdir(assetsDir, { withFileTypes: true }).catch(() => [])
  await Promise.all(
    staleAssets
      .filter((entry) => entry.isFile() && entry.name.endsWith('.js'))
      .map((entry) => rm(join(assetsDir, entry.name), { force: true })),
  )
  const files: Record<string, AssetManifestEntry> = {}
  const reactEntry = join(WEB_DIR, 'main.tsx')

  const [appBuild, swBuild, appCss] = await Promise.all([
    build({
      entryPoints: { app: reactEntry },
      bundle: true,
      splitting: true,
      format: 'esm',
      target: 'es2022',
      jsx: 'automatic',
      define: { 'process.env.NODE_ENV': '"production"' },
      outdir: dir,
      chunkNames: 'assets/[name]-[hash]',
      assetNames: 'assets/[name]-[hash]',
      metafile: true,
      minify: true,
    }),
    build({
      entryPoints: { sw: join(WEB_DIR, 'sw.ts') },
      bundle: true,
      splitting: false,
      format: 'esm',
      target: 'es2022',
      outdir: dir,
      metafile: true,
      minify: true,
    }),
    compileTailwindCss(join(WEB_DIR, 'app.css')),
  ])
  await writeAtomic(join(dir, 'app.css'), appCss)
  addMetafile(files, dir, appBuild)
  addMetafile(files, dir, swBuild)
  addEntry(files, 'app.css', false)
  await bundleKatexAssets(dir, files)

  const hashTargets = new Set<string>(['app.js', 'app.css'])
  for (const entry of Object.values(files)) {
    if (entry.path.startsWith('assets/')) hashTargets.add(entry.path)
  }
  const orderedHashTargets = [...hashTargets].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  const webHash = createHash('sha256')
  for (const rel of orderedHashTargets) {
    const bytes = await readFile(join(dir, ...rel.split('/')))
    webHash.update(rel)
    webHash.update('\0')
    webHash.update(bytes)
    webHash.update('\n')
  }
  const webBuildId = webHash.digest('hex').slice(0, 16)

  const rawIndex = await readFile(join(WEB_DIR, 'index.html'), 'utf8')
  const cleanedIndex = rawIndex.replace(/\s*<meta\s+name="tycho-build"[^>]*>\s*/gi, '\n')
  const metaTag = `<meta name="tycho-build" content="${webBuildId}" />`
  const builtIndex = cleanedIndex.includes('</head>')
    ? cleanedIndex.replace('</head>', `  ${metaTag}\n</head>`)
    : `${metaTag}\n${cleanedIndex}`
  await writeAtomic(join(dir, 'index.html'), builtIndex)
  addEntry(files, 'index.html', false)

  for (const name of ['favicon.svg', 'manifest.webmanifest']) {
    await copyFile(join(WEB_DIR, name), join(dir, name))
    addEntry(files, name, false)
  }

  for (const size of [192, 512]) {
    const name = `icon-${size}.png`
    await writeFile(join(dir, name), icon(size))
    addEntry(files, name, false)
  }

  const manifest: AssetManifest = {
    version: 1,
    buildId: webBuildId,
    files: Object.fromEntries(Object.entries(files).sort(([a], [b]) => a.localeCompare(b))),
  }
  await writeAtomic(join(dir, MANIFEST_NAME), `${JSON.stringify(manifest, null, 2)}\n`)
  return manifest
}

if (import.meta.main) {
  await buildWeb()
}
