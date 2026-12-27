import { build } from 'esbuild'
import { copyFile, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { icon } from './src/web/icon.ts'

const ROOT_DIR = import.meta.dirname
const WEB_DIR = join(ROOT_DIR, 'src', 'web')
const DEFAULT_OUT_DIR = join(ROOT_DIR, 'dist')

export async function buildWeb(dir: string = DEFAULT_OUT_DIR): Promise<void> {
  await mkdir(dir, { recursive: true })
  await build({
    entryPoints: {
      app: join(WEB_DIR, 'main.ts'),
      sw: join(WEB_DIR, 'sw.ts'),
      style: join(WEB_DIR, 'style.css'),
    },
    bundle: true,
    format: 'esm',
    target: 'es2022',
    outdir: dir,
  })
  for (const name of ['index.html', 'tokens.css', 'favicon.svg', 'manifest.webmanifest']) {
    await copyFile(join(WEB_DIR, name), join(dir, name))
  }
  for (const size of [192, 512]) {
    await writeFile(join(dir, `icon-${size}.png`), icon(size))
  }
}

if (import.meta.main) {
  await buildWeb()
}
