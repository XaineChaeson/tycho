import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';

const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css',
  '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.webp': 'image/webp', '.wasm': 'application/wasm',
  '.woff2': 'font/woff2', '.xml': 'application/xml' };

export async function serve(dist) {
  const server = createServer(async (req, res) => {
    try {
      const { pathname } = new URL(req.url, 'http://localhost');
      if (!pathname.startsWith('/tycho/')) throw Error();
      const path = resolve(dist, '.' + decodeURIComponent(pathname.slice('/tycho'.length)) + (pathname.endsWith('/') ? 'index.html' : ''));
      if (!path.startsWith(dist + sep)) throw Error();
      const bytes = await readFile(path);
      res.writeHead(200, { 'Content-Type': types[extname(path)] ?? 'application/octet-stream' });
      res.end(bytes);
    } catch {
      res.writeHead(404).end();
    }
  });
  await new Promise((ready, reject) => server.once('error', reject).listen(0, '127.0.0.1', ready));
  return { url: 'http://127.0.0.1:' + server.address().port + '/tycho/',
    close: () => new Promise(done => server.close(done)) };
}
