import { execFileSync } from 'node:child_process';
import { cpSync, globSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { buildLegacyArticles } from '../../scripts/build-docs-site.ts';
import { writeBookmarks } from './bookmarks.mjs';
import { generateReference } from './reference.mjs';
import { checkTranslations } from './contracts.mjs';

const site = resolve(import.meta.dirname, '..');
const dist = join(site, 'dist');
const temp = mkdtempSync(join(tmpdir(), 'tycho-docs-preview-'));
const env = { PATH: process.env.PATH, HOME: temp, USERPROFILE: temp, TMPDIR: temp, TEMP: temp, TMP: temp,
  TYCHO_DATA: join(temp, 'data'), TYCHO_PREFIX: join(temp, 'app'), GIT_CONFIG_NOSYSTEM: '1',
  ASTRO_TELEMETRY_DISABLED: '1', SystemRoot: process.env.SystemRoot, LANG: 'en_US.UTF-8' };
function stage(name, fn) {
  const start = performance.now();
  fn();
  console.log(`[preview] ${name}: ${((performance.now() - start) / 1000).toFixed(2)}s`);
}
try {
  stage('reference', () => {
    generateReference(site, env);
    const files = globSync('**/*.md', { cwd: join(site, 'src/content/docs') });
    checkTranslations(files.map(file => file.replaceAll('\\', '/').slice(0, -3)));
  });
  stage('astro + pagefind', () => execFileSync(process.execPath,
    [join(site, 'node_modules/astro/bin/astro.mjs'), 'build'], { cwd: site, stdio: 'inherit',
      env: { ...process.env, ASTRO_TELEMETRY_DISABLED: '1' } }));
  stage('legacy articles + bookmarks', () => {
    cpSync(join(site, '../assets/tycho-logo.svg'), join(dist, 'tycho-logo.svg'));
    const legacy = join(dist, 'legacy');
    buildLegacyArticles(legacy);
    writeBookmarks(dist);
    mkdirSync(join(dist, 'notes'), { recursive: true });
    cpSync(join(legacy, 'notes/feed.xml'), join(dist, 'notes/feed.xml'));
    cpSync(join(legacy, 'search-index.json'), join(dist, 'search-index.json'));
    cpSync(join(legacy, 'assets'), join(dist, 'assets'), { recursive: true });
  });
  stage('isolated ledger + relative Console', () => execFileSync(process.execPath,
    [join(site, 'scripts/demo.mjs'), join(dist, 'demo')], { cwd: site, env, stdio: 'inherit' }));
} finally {
  rmSync(temp, { recursive: true, force: true });
}
