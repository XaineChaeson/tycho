import { compile, optimize } from '@tailwindcss/node'
import { Scanner } from '@tailwindcss/oxide'
import { build, type BuildResult } from 'esbuild'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, extname, join, relative, resolve } from 'node:path'
import { icon } from './src/cli/icon.ts'
import type { AssetManifest, AssetManifestEntry } from './src/contracts/browser.ts'

const ROOT_DIR = import.meta.dirname
const WEB_DIR = join(ROOT_DIR, 'src', 'web')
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
  const files: Record<string, AssetManifestEntry> = {}
  const reactEntry = join(WEB_DIR, 'main.tsx')

  if (existsSync(reactEntry)) {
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
    for (const name of ['index.html', 'favicon.svg', 'manifest.webmanifest']) {
      await copyFile(join(WEB_DIR, name), join(dir, name))
      addEntry(files, name, false)
    }
  } else {
    const legacyBuild = await build({
      entryPoints: { app: join(WEB_DIR, 'main.ts'), sw: join(WEB_DIR, 'sw.ts'), style: join(WEB_DIR, 'style.css') },
      bundle: true,
      format: 'esm',
      target: 'es2022',
      outdir: dir,
      metafile: true,
    })
    addMetafile(files, dir, legacyBuild)
    for (const name of ['index.html', 'tokens.css', 'favicon.svg', 'manifest.webmanifest']) {
      await copyFile(join(WEB_DIR, name), join(dir, name))
      if (name !== 'tokens.css') addEntry(files, name, false)
    }
  }

  for (const size of [192, 512]) {
    const name = `icon-${size}.png`
    await writeFile(join(dir, name), icon(size))
    addEntry(files, name, false)
  }

  const manifest: AssetManifest = {
    version: 1,
    files: Object.fromEntries(Object.entries(files).sort(([a], [b]) => a.localeCompare(b))),
  }
  await writeAtomic(join(dir, MANIFEST_NAME), `${JSON.stringify(manifest, null, 2)}\n`)
  return manifest
}

if (import.meta.main) {
  await buildWeb()
}
