// Run only in a disposable child. Even a broken gate cannot load Playwright or spawn a browser.
import './guard.ts';
import os from 'node:os';
import { existsSync } from 'node:fs';
import child from 'node:child_process';
import { registerHooks, syncBuiltinESMExports } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

for (const name of ['spawn', 'spawnSync', 'exec', 'execSync', 'fork', 'execFile', 'execFileSync']) {
  child[name] = () => { console.error('unexpected child', name); throw Error('blocked'); };
}
if (process.env.PROBE_NET) {
  os.networkInterfaces = () => process.env.PROBE_NET === 'isolated' ? { lo: [] } : { lo: [], eth0: [] };
  process.env.HOME = '/tmp/ty-ci.fixture/home';
}
syncBuiltinESMExports();
const [platform, file, ...args] = process.argv.slice(2);
const target = pathToFileURL(resolve(file)).href;
process.argv = [process.execPath, resolve(file), ...args];
Object.defineProperty(process, 'platform', { value: platform });
globalThis.recordHome = home => {
  if (!home || home === process.env.HOME || !existsSync(home)) throw Error('missing temporary home');
  process.on('exit', () => console.error(existsSync(home) ? 'home leaked' : 'home cleaned'));
};
const stub = `
  export const expect = () => { throw Error('unexpected assertion'); };
  export const chromium = { launch(options) {
    globalThis.recordHome(options?.env?.HOME);
    console.error('launch:', options?.channel ?? 'bundled');
    throw Error('synthetic launch failure');
  }};
  export const defineConfig = config => chromium.launch(config.use);
`;
registerHooks({
  resolve(id, context, next) {
    if (['playwright', '@playwright/test'].includes(id)) {
      if (process.env.PROBE_MISSING) throw Error('missing Playwright');
      return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(stub) };
    }
    if (id === './e2e/browser-policy') return next(id + '.ts', context);
    if (context.parentURL === target && (id === 'parse5' || /\/(public-files|contracts|bookmarks|reference|settings-reference|serve|pack)\./.test(id))) {
      const code = 'export const parse=0,elements=0,attr=0,bookmarks=0,articles=0,checkTranslations=0,checkWikiFacts=0,checkTarget=0,checkUnsupported=0,wikiTools=0,projectTools=0,settingGroups=0,serve=()=>({}),RELEASE_DIRS=[],RELEASE_FILES=[],checkDemoVersion=0';
      return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(code) };
    }
    return next(id, context);
  },
});
try {
  await import(target);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
