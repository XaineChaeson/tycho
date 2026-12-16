// A failed first write and a CLI's own exit can arrive in either order. Never replay an uncertain request.
import './guard.ts';
import assert from 'node:assert/strict';
import childProcess, { type spawn } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { test, type TestContext } from 'node:test';
import { ROUTER_TUNED } from './helpers.ts';
import { existingSession, options, setup, TOKEN, until } from './session-host-fixture.ts';

const refusal = `process.stderr.write("unknown option '--restricted' ${TOKEN}"); process.exitCode = 1;`;

// Keep the real spawn, stderr, exit and close. Only the pipe notification order is controlled.
function brokenFirst(t: TestContext, order: 'callback' | 'event' | 'close', beforeExit = '', alive = false) {
  const code = alive ? 'process.stdin.resume()' : `process.stdin.resume().once('end', () => { ${beforeExit} ${refusal} });`;
  let writes = 0;
  const original = childProcess.spawn;
  const hook = t.mock.method(childProcess, 'spawn', ((...args: Parameters<typeof spawn>) => {
    const child = original(...args);
    if (args[1]?.[1] !== code) return child;
    const input = child.stdin!;
    input.write = ((_line: string, cb: (e: Error) => void) => {
      ++writes;
      const err = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
      if (order === 'close') {
        child.once('close', () => { cb(err); input.emit('error', err); });
        input.end();
        return false;
      }
      if (order === 'callback') cb(err);
      input.emit('error', err);
      if (order === 'event') cb(err);
      if (!alive) input.end();
      return false;
    }) as typeof input.write;
    return child;
  }) as typeof spawn);
  syncBuiltinESMExports();
  t.after(() => { hook.mock.restore(); syncBuiltinESMExports(); });
  const ctx = setup(t, {}, { claude: [process.execPath, '-e', code, '--'], token: TOKEN });
  return { ...ctx, writes: () => writes };
}

for (const order of ['callback', 'event', 'close'] as const) {
  test('first material write failure and natural pre-init exit, first notification: ' + order, options, async t => {
    const { host, f, send, logLines, state, writes } = brokenFirst(t, order);
    await host.start(1);
    const id = send('保留原消息');
    await until(() => host.status().error || state(id) === 'unverified', '负责人结算启动失败');
    assert.match(host.status().error ?? '', /负责人起不来.*unknown option '--restricted'/);
    assert.equal(state(id), 'received');
    assert.equal(writes(), 1);
    assert.equal(logLines.filter(s => s.includes('写入负责人输入失败')).length, order === 'close' ? 0 : 1);
    assert(!JSON.stringify([logLines, host.status()]).includes(TOKEN));
    assert.equal(f.peek("SELECT 1 FROM change WHERE action='message.requeue'").length, 1);
    assert.equal(f.peek('SELECT 1 FROM usage').length, 0);
    assert.equal(f.peek('SELECT 1 FROM router_exchange').length, 1);
  });
}

for (const mode of ['deadline', 'stop', 'resume', 'tool', 'init']) {
  test('no pre-init requeue on broken input: ' + mode, options, async t => {
    const event = mode === 'tool' ? { type: 'assistant', message: { content: [{ type: 'tool_use', id: 't', name: 'file' }] } }
      : mode === 'init' ? { type: 'system', subtype: 'init', tools: ['mcp__tycho__list_tasks','mcp__tycho__get_project'] } : null;
    const { host, f, send, settled, logLines, writes } = brokenFirst(t, 'event',
      event ? `console.log(${JSON.stringify(JSON.stringify(event))});` : '', mode === 'deadline' || mode === 'stop');
    if (mode === 'resume') existingSession(f);
    await host.start(1);
    if (mode === 'deadline') t.mock.timers.enable({ apis: ['setTimeout'] });
    const id = send('不明时不重投');
    host.kick();
    await until(() => logLines.some(s => s.includes('写入负责人输入失败')), '首次写失败');
    if (mode === 'deadline') {
      t.mock.timers.tick(ROUTER_TUNED.initTimeoutMs());
      t.mock.timers.reset();
    }
    if (mode === 'stop') await host.stop();
    assert.equal(await settled(id), 'unverified');
    assert.equal(host.status().error, null);
    assert.equal(f.peek("SELECT 1 FROM change WHERE action='message.requeue'").length, 0);
    assert.equal(f.peek('SELECT 1 FROM router_exchange').length, 1);
    if (mode !== 'stop') assert.equal(writes(), 1);
  });
}

test('a completed material exchange without init does not prove the next input was never processed', options, async t => {
  const script = `let count = 0; require('node:readline').createInterface({input:process.stdin}).on('line', () => {
    if (++count === 1) console.log(JSON.stringify({type:'result',is_error:false,result:'ok',usage:{input_tokens:10,output_tokens:1}}));
    else process.exit(1);
  })`;
  const { host, f, send, state } = setup(t, {}, { claude: [process.execPath, '-e', script, '--'] });
  await host.start(1);
  const id = send('执行结果未知');
  await until(() => host.status().error || state(id) === 'unverified', '实际请求结算');
  assert.equal(state(id), 'unverified');
  assert.equal(host.status().error, null);
  assert.equal(f.peek('SELECT 1 FROM router_exchange').length, 2);
  assert.equal(f.peek('SELECT 1 FROM usage').length, 1);
  assert.equal(f.peek("SELECT 1 FROM change WHERE action='message.requeue'").length, 0);
});
