// Guards against stale launch prompts, cross-scope fallback, and rewriting a live process's audit trail.
import './guard.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { test, type TestContext } from 'node:test';
import { routerPromptForLocale } from '../service/router-prompt.ts';
import { setup, options, until } from './session-host-fixture.ts';

const router = fs.readFileSync(new URL('../service/router-prompt.md', import.meta.url), 'utf8');
const lead = fs.readFileSync(new URL('../service/lead-prompt.md', import.meta.url), 'utf8');

function templates(t: TestContext) {
  const files = new Map<string, string | Buffer>([['router', router], ['lead', lead]]);
  const original = fs.readFileSync;
  const mock = t.mock.method(fs, 'readFileSync', (path: fs.PathOrFileDescriptor, encoding?: BufferEncoding) => {
    const scope = path instanceof URL && /\/(router|lead)-prompt\.md$/.exec(path.pathname)?.[1];
    if (!scope) return encoding ? original(path, encoding) : original(path);
    const value = files.get(scope);
    if (value === undefined) throw new Error('private read failure');
    return encoding ? value.toString() : Buffer.from(value);
  });
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  return files;
}

test('cold start without a valid template leaves the message queued until repair', options, async t => {
  const files = templates(t);
  files.delete('router');
  const { host, send, state, starts, settled } = setup(t);
  await host.start(1);
  const id = send('等修复');
  await until(() => host.status().error?.includes('总控启动模板不可用'), '等待模板不可用的停摆原因');
  assert.equal(state(id), 'received');
  assert.equal(starts().length, 0);
  files.set('router', router);
  await host.restart();
  assert.equal(await settled(id), 'processed');
});

test('running process keeps its launch text; restart on the same Host reads the edit and recovers after damage', options, async t => {
  const files = templates(t);
  const { f, host, send, settled, starts, logLines } = setup(t);
  await host.start(1);
  async function check(text: string, expected: string) {
    const id = send(text);
    assert.equal(await settled(id), 'processed');
    const { argv } = starts().at(-1)!;
    assert.equal(argv![argv!.indexOf('--append-system-prompt') + 1], expected);
    const trace = f.ledger.routerTurnTrace(f.projectId, id, null);
    assert.equal(trace.exchanges.at(-1)!.template, expected);
  }
  await check('第一次', router);
  const edited = router + '\n第二版';
  files.set('router', edited);
  await check('仍在原进程', router);
  assert.equal(starts().length, 1);
  await host.restart();
  await check('新进程', edited);
  files.delete('router');
  await host.restart();
  await check('缺少文件', edited);
  assert.ok(logLines.some(line => line.includes('上次有效模板')));
  assert.ok(!logLines.join('').includes('private read failure'));
  files.set('router', router);
  await host.restart();
  await check('恢复文件', router);
});

test('a bad Lead edit never replaces its own last good readonly source', t => {
  const files = templates(t);
  files.delete('lead');
  assert.throws(() => routerPromptForLocale('lead'), /分管启动模板不可用/);
  assert.equal(routerPromptForLocale(null), router);
  const good = lead + '\n分管新版本';
  files.set('lead', good);
  assert.equal(routerPromptForLocale('lead'), good);
  const warnings: string[] = [];
  const log = (line: string) => warnings.push(line);
  const invalid = [
    ' ', router, good + router, good.replace('ask_user', ''), good + '\0',
    Buffer.concat([Buffer.from(good), Buffer.of(255)]), good + good, good + 'x'.repeat(65_536),
  ];
  for (const bad of invalid) {
    files.set('lead', bad);
    assert.equal(routerPromptForLocale('lead', 'readonly', log), good);
    const granted = routerPromptForLocale('lead', 'controller', log);
    assert.match(granted, /分管新版本/);
    assert.doesNotMatch(granted, /改代码或机器派有回执的 Worker 线程/);
  }
  assert.equal(warnings.length, invalid.length * 2);
  assert.ok(warnings.every(line => line.includes('分管') && line.includes('上次有效模板')));
});
