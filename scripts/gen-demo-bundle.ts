import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { buildDemoEngineSource } from './demo-engine.ts';
import { collectSeed, RELEASE_VERSION } from './demo-seed.ts';

const consoleRoot = resolve(import.meta.dirname, '../console');

export async function buildInteractiveDemo(output: string): Promise<void> {
  const directory = resolve(output);
  mkdirSync(directory, { recursive: true });
  console.time('[preview] Console bundle');
  execFileSync(process.execPath, [join(consoleRoot, 'node_modules/vite/bin/vite.js'), 'build', '--base=./',
    `--outDir=${directory}`, '--emptyOutDir'], {
    cwd: consoleRoot, stdio: 'inherit',
    env: { ...process.env, TYCHO_CONSOLE_BASE: './', TYCHO_RELEASE_VERSION: RELEASE_VERSION },
  });
  console.timeEnd('[preview] Console bundle');
  for (const lang of ['zh', 'en'] as const) {
    console.time(`[preview] ${lang} seed`);
    const scene = await collectSeed(lang);
    writeFileSync(join(directory, `scene-${lang}.json`), JSON.stringify(scene));
    console.timeEnd(`[preview] ${lang} seed`);
  }
  const index = join(directory, 'index.html');
  const html = readFileSync(index, 'utf8');
  const entry = html.match(/<script type="module" crossorigin src="(\.\/assets\/[^"]+\.js)"><\/script>/);
  if (!entry) throw new Error('Missing relative Vite Console entry');
  writeFileSync(index, html.replace(entry[0], '<script type="module" src="./demo-bootstrap.js"></script>')
    .replace(/<link rel="manifest"[^>]*>/i, '').replace(/href="\/icons\//g, 'href="./icons/'));
  writeFileSync(join(directory, 'demo-engine.js'), buildDemoEngineSource());
  writeFileSync(join(directory, 'demo-bootstrap.js'), `import activateDemo from './demo-engine.js';
const lang = new URLSearchParams(location.search).get('lang') === 'en' ? 'en' : 'zh';
try {
  const response = await fetch('./scene-' + lang + '.json');
  if (!response.ok) throw new Error('Missing demo data');
  activateDemo(await response.json(), lang);
  await import(${JSON.stringify(entry[1])});
} catch (error) {
  document.body.textContent = lang === 'en' ? 'Unable to load the offline demo. Reload to try again.' : '离线示例未能加载，请刷新重试。';
  console.error(error);
}
`);
  rmSync(join(directory, 'sw.js'), { force: true });
  console.log('Built English and Chinese offline Console scenes from isolated ledgers');
}
