import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const bookmarks = JSON.parse(readFileSync(new URL('../legacy-bookmarks.json', import.meta.url), 'utf8'));
const esc = value => value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

function writePage(dist, file, route, fragments, home = false) {
  const links = Object.entries(fragments).map(([id, url]) =>
    `<li id="${esc(id)}"><a href="/tycho/${esc(url)}">${esc(id)}</a></li>`).join('\n');
  const html = `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Tycho · 文档 / Documentation</title><meta name="robots" content="noindex">
<link rel="canonical" href="/tycho/${esc(route)}">
<body><main><h1>Tycho</h1><p><a id="destination" href="/tycho/${esc(route)}">继续阅读 / Continue reading</a></p>
${home ? '<p><a href="/tycho/zh/">中文首页</a> · <a href="/tycho/en/">English home</a></p>' : ''}
<ul>${links}</ul></main><script>
let id;
try { id = decodeURIComponent(location.hash.slice(1)); } catch { id = ''; }
const mapped = id && document.getElementById(id)?.querySelector('a');
const target = new URL((mapped || document.getElementById('destination')).href);
if (!mapped && id) target.hash = location.hash;
target.search = location.search;
location.replace(target.href);
</script></body></html>`;
  mkdirSync(dirname(join(dist, file)), { recursive: true });
  writeFileSync(join(dist, file), html);
}

export function writeBookmarks(dist) {
  for (const { from, to, fragments } of bookmarks.pages) {
    if (from !== to) writePage(dist, from, to, fragments, from === 'index.html');
  }
  // Old article templates link to their own homepage and sibling demo.
  writePage(dist, 'legacy/index.html', 'index.html', {});
  writePage(dist, 'legacy/demo/index.html', 'demo/index.html', {});
}
