import { cpSync, globSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'parse5';

export function elements(node, out = []) {
  if (node.tagName) out.push(node);
  for (const child of node.childNodes || []) elements(child, out);
  return out;
}
export const attr = (node, name) => node?.attrs?.find(a => a.name === name)?.value;
const words = node => node.nodeName === '#text' ? node.value : (node.childNodes || []).map(words).join(' ');
const escape = s => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

export function writePublicFiles(site, dist) {
  const rows = [];
  for (const lang of ['en', 'zh']) {
    for (const file of globSync(lang + '/**/index.html', { cwd: dist }).sort()) {
      const nodes = elements(parse(readFileSync(join(dist, file), 'utf8')));
      const main = nodes.find(n => n.tagName === 'main');
      const title = nodes.find(n => n.tagName === 'h1');
      if (!main || !title) throw Error('Missing article in ' + file);
      const href = file.replaceAll('\\', '/').replace(/index\.html$/, '');
      rows.push({ slug: href.slice(3, -1), href, group: lang, title: words(title).trim(),
        excerpt: attr(nodes.find(n => attr(n, 'name') === 'description'), 'content') ?? '',
        text: words(main).replace(/\s+/g, ' ').trim() });
    }
    const url = 'https://xainechaeson.github.io/tycho/';
    const links = rows.filter(r => r.group === lang).map(r => '<item><title>' + escape(r.title) + '</title><link>' + url +
      r.href + '</link><guid>' + url + r.href + '</guid><description>' + escape(r.excerpt) + '</description></item>');
    writeFileSync(join(dist, lang, 'feed.xml'), '<?xml version="1.0" encoding="utf-8"?><rss version="2.0"><channel><title>Tycho</title><link>' +
      url + lang + '/</link><description>' + (lang === 'en' ? 'User manual' : '使用文档') + '</description>' + links.join('') + '</channel></rss>');
  }
  writeFileSync(join(dist, 'search-index.json'), JSON.stringify(rows));
  for (const name of ['tycho-logo.svg', 'tycho-logo-512.png']) cpSync(join(site, '../assets', name), join(dist, 'assets', name));
  writeFileSync(join(dist, '.nojekyll'), '');
}
