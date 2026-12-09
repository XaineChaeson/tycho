// Historical notes retain the heading IDs emitted by the original publisher, including numbered sources.
import { cpSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, posix } from 'node:path';
import { createMarkdownProcessor } from '@astrojs/markdown-remark';

const xml = value => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
const siteURL = 'https://xainechaeson.github.io/tycho/';
const repo = 'https://github.com/XaineChaeson/tycho/blob/v1.3.0/';
const notesDir = 'docs/notes';
const root = new URL('../../', import.meta.url);

function historicalLinks() {
  return (tree, file) => {
    const counts = new Map();
    let inReferences = false;
    for (const node of tree.children) {
      if (node.type === 'heading') {
        const line = String(file.value).slice(node.position.start.offset, node.position.end.offset).replace(/^#+\s*/, '');
        const slug = line.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').toLowerCase()
          .replace(/[^\p{L}\p{N}\s-]/gu, '').trim().replace(/\s+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');
        const count = counts.get(slug) || 0;
        counts.set(slug, count + 1);
        node.data = { hProperties: { id: count ? slug + '-' + count : slug } };
        inReferences = /参考文献/.test(line);
      }
      if (inReferences && node.type === 'list' && node.ordered) {
        node.children.forEach((item, i) => { item.data = { hProperties: { id: 'ref-' + (i + (node.start || 1)) } }; });
      }
    }
  };
}

export async function publishHistory(dist) {
  const md = await createMarkdownProcessor({ remarkPlugins: [historicalLinks], syntaxHighlight: false, smartypants: false });
  const notes = [];
  function put(path, data) {
    mkdirSync(dirname(join(dist, path)), { recursive: true });
    writeFileSync(join(dist, path), data);
  }
  function layout(lang, title, body) {
    return '<!doctype html><html lang="' + lang + '"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>' + xml(title) +
      ' · Tycho</title><style>html{color-scheme:light dark;font:1.05rem/1.65 system-ui}body{max-width:72ch;margin:auto;padding:1.5rem;overflow-wrap:anywhere}pre,table{display:block;overflow:auto}img{max-width:100%}a{color:LinkText}</style><main>' + body + '</main></html>';
  }
  async function article(path, source, lang, title, body) {
    const linked = body.replace(/\]\(((?![A-Za-z][\w+.-]*:|[#/])[^)]+)\)/g, (_, url) => {
      const rel = posix.normalize(posix.join(posix.dirname(source), url));
      return '](' + (rel.startsWith('docs/assets/') ? '/tycho/' + rel.slice(5) : repo + rel) + ')';
    });
    const rendered = await md.render(linked);
    const nav = lang === 'en' ? '<a href="/tycho/en/docs/">Current manual</a> · Version history' :
      '<a href="/tycho/zh/docs/">当前使用文档</a> · <a href="/tycho/history/">历史资料</a>';
    put(path, layout(lang, title, '<nav>' + nav + '</nav><p><a href="' + repo + source + '">v1.3.0 · Git</a></p>' + rendered.code));
  }
  for (const file of readdirSync(new URL(notesDir + '/', root)).filter(f => f.endsWith('.md')).sort().reverse()) {
    const source = notesDir + '/' + file;
    const raw = readFileSync(new URL(source, root), 'utf8');
    const body = raw.replace(/^---\n[\s\S]*?\n---\n/, '');
    const title = /^# (.+)$/m.exec(body)[1];
    const slug = file.replace(/^\d{4}-\d{2}-\d{2}-/, '').replace(/\.md$/, '');
    const path = 'history/' + slug + '/';
    await article(path + 'index.html', source, 'zh-CN', title, body);
    notes.push({ path, title });
  }
  const links = notes.map(n => '<li><a href="/tycho/' + n.path + '">' + xml(n.title) + '</a></li>').join('');
  put('history/index.html', layout('zh-CN', '历史资料', '<a href="/tycho/zh/docs/">当前使用文档</a><h1>历史资料</h1><ul>' + links + '</ul>'));
  const changes = readFileSync(new URL('CHANGELOG.md', root), 'utf8');
  await article('history/changelog/index.html', 'CHANGELOG.md', 'en', 'Changelog through v1.2.0',
    '# Changelog through v1.2.0\n\n' + changes.slice(changes.indexOf('## [1.2.0]')));
  const ops = readFileSync(new URL('docs/guide/operations.md', root), 'utf8');
  await article('history/migrations/index.html', 'docs/guide/operations.md', 'zh-CN', '历史账本迁移',
    '# 历史账本迁移\n\n' + ops.slice(ops.indexOf('### v59 升到 v60'), ops.indexOf('### 控制台自动检测')));
  cpSync(new URL('docs/assets/', root), join(dist, 'assets'), { recursive: true });
  const items = notes.map(n => '<item><title>' + xml(n.title) + '</title><link>' + siteURL + n.path + '</link><guid>' + siteURL + n.path + '</guid></item>').join('');
  put('notes/feed.xml', '<?xml version="1.0" encoding="utf-8"?><rss version="2.0"><channel><title>Tycho · Notes</title><link>' +
    siteURL + 'history/</link><description>Tycho 历史资料</description>' + items + '</channel></rss>');
}
