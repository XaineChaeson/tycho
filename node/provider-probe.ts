// This listener belongs to the trusted node account. The candidate receives only the
// loopback address and two public challenges. No part of its POST is forwarded.
import { createServer } from 'node:http';
import { once } from 'node:events';

export async function openProbeRelay(words: string[], send: (step: number, signal: AbortSignal) => Promise<{ word: string }>) {
  if (words.length !== 2 || words.some(word => !/^[a-f0-9]{10}$/.test(word))) throw Error('验收短词无效');
  const done = Promise.withResolvers<boolean>();
  const controller = new AbortController();
  let next = 0;
  let busy = false;
  let origin: string;
  function finish(success: boolean) {
    controller.abort();
    server.close();
    done.resolve(success);
  }
  const server = createServer({ requestTimeout: 10_000, headersTimeout: 5000 }, async (req, res) => {
    try {
      if (busy || next >= 6 || controller.signal.aborted || req.method !== 'POST' || req.headers.origin
        || 'http://' + req.headers.host !== origin || req.url !== '/v1/chat/completions') throw Error();
      busy = true;
      const step = next++;
      res.once('close', () => { if (!res.writableFinished) finish(false); });
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 512 * 1024) throw Error();
        chunks.push(chunk);
      }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const index = Math.floor(step / 3);
      const model = index === 0 ? 'fixture-standard' : 'fixture-light';
      const input = JSON.stringify(body.messages);
      if (body.model !== model || body.stream !== true || !Array.isArray(body.messages)
        || body.tools?.length !== 1 || body.tools[0]?.function?.name !== 'mcp__tycho__get_project'
        || input.includes(words[1 - index]!) || input.includes(words[index]!) !== (step % 3 !== 0)
        || (step % 3 === 2 && !body.messages.some((m: { role: string; content: unknown }) =>
          m.role === 'assistant' && JSON.stringify(m.content).includes(words[index]!)))) throw Error();
      const result = await send(step, controller.signal);
      if (controller.signal.aborted || result.word !== (step % 3 === 0 ? 'ping' : words[index])) throw Error();
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
      const chunk = (delta: object, finish_reason: string | null = null) => res.write('data: ' + JSON.stringify({
        id: 'chatcmpl-echo', object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta, finish_reason }],
      }) + '\n\n');
      chunk({ role: 'assistant' });
      chunk({ content: result.word });
      chunk({}, 'stop');
      res.end('data: [DONE]\n\n');
      busy = false;
      if (next === 6) finish(true);
    } catch {
      if (!res.headersSent) res.writeHead(403);
      res.end();
      finish(false);
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('回环启动失败');
  origin = 'http://127.0.0.1:' + address.port;
  return { url: origin + '/v1', done: done.promise, close() { finish(false); server.closeAllConnections(); } };
}
