// A loopback-only stand-in for a driver that acknowledges selection and tools before any input.
import './guard.ts';
import { appendFileSync, watch } from 'node:fs';
import { createInterface } from 'node:readline';
import { dirname, basename } from 'node:path';

const [marker, model, effort, ...flags] = process.argv.slice(2);
const log = value => appendFileSync(process.env.FAKE_CLAUDE_LOG, JSON.stringify(value) + '\n');
const send = value => process.stdout.write(JSON.stringify(value) + '\n');
const tools = JSON.parse(process.env.FAKE_CLAUDE_TOOLS);
if (process.env.FIXTURE_BAD_INIT) tools.push('unexpected');
log({ argv: flags, pid: process.pid });
send({ type: 'system', subtype: 'init', session_id: marker, tools_verified: true, tools, model, effort });
for await (const raw of createInterface({ input: process.stdin })) {
  const input = JSON.parse(raw);
  if (input.type !== 'user') continue;
  const text = JSON.stringify(input.message.content);
  log({ user: typeof input.message.content === 'string' ? input.message.content : text });
  if (text.includes('长回合')) {
    const release = process.env.FAKE_CLAUDE_RELEASE_TURN;
    if (release) {
      const watcher = watch(dirname(release), (_, name) => {
        if (name !== basename(release)) return;
        watcher.close();
        send({ type: 'result', is_error: false, result: 'late answer' });
      });
    }
    send({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'draft' } } });
  } else send({ type: 'result', is_error: false, result: 'ok' });
}
