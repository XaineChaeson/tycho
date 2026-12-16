// A synthetic peer lets the browser stop the real Host at a draft or a broken transport.
// Only the test's private directory is watched. No CLI, account or external channel is needed.
import './guard.ts';
import type { TestContext } from 'node:test';
import { join } from 'node:path';
import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { consoleApp } from './console-helpers.ts';
import { fixture, ROUTER_TUNED } from './helpers.ts';
import { createSessionHost } from '../service/session-host.ts';
import { createLeadProcessStore } from '../service/lead-process-store.ts';

const peer = String.raw`
const { existsSync, watch } = require('node:fs');
const send = x => console.log(JSON.stringify(x));
let n = 0;
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const { method, id, params } = JSON.parse(line);
  if (!id) return;
  const threadId = 'fixture';
  if (method.startsWith('thread/')) return send({id, result:{thread:{id:threadId}, sandbox:{type:'readOnly', networkAccess:false}}});
  if (method !== 'turn/start') return send({id, result:{}});
  const turnId = String(++n);
  send({id, result:{turn:{id:turnId}}});
  const note = (method, fields) => send({method, params:{threadId, turnId, ...fields}});
  const item = (id, phase, text) => note('item/completed', {item:{type:'agentMessage', id, phase, text}});
  const done = () => note('turn/completed', {turn:{id:turnId, status:'completed'}});
  if (!params.input.some(p => p.text?.includes('哪些记录需要补签'))) {
    item('mat', 'final_answer', '已接收');
    return done();
  }
  note('item/completed', {item:{type:'reasoning', id:'hidden', content:['PRIVATE_SENTINEL']}});
  item('p', 'commentary', '正在核对三份记录');
  for (const name of ['交接清单.md','复核结果.md','验收记录.md']) {
    const tool = {type:'commandExecution', id:name, command:'cat '+name};
    note('item/started', {item:{...tool, status:'inProgress'}});
    note('item/completed', {item:{...tool, status:'completed', exitCode:0, aggregatedOutput:'记录已确认'}});
  }
  if (process.argv[2] === 'progress') return done();
  const complete = process.argv[2] === 'complete';
  item('a', 'partial_answer', '三份记录都已核对。' + (complete ? '\n\n这是典型的**条件排序（Conditional Sort）' : ''));
  let formatted = false;
  const watcher = watch(__dirname, finish);
  function finish() {
    if (complete && !formatted && existsSync(__dirname+'/format')) {
      formatted = true;
      // Cross the draft flush threshold even when the browser reloads in under 200 ms.
      item('middle', 'partial_answer', '**应用。\n\n排序键为 \\(x_t\\)。先把需要补签的记录放到前面，再按登记时间排列。同一时间登记的记录沿用原来的先后顺序。这样就能直接看到待办，也能回到清单逐条核对。');
    }
    if (!existsSync(__dirname+'/release')) return;
    watcher.close();
    if (process.argv[2] === 'cut') return process.stdout.end('{"method":"turn/comple', () => process.exit(1));
    item('b', 'final_answer', '\n\n第二项需要补签，另外两项已通过。');
    done();
  }
  finish();
});
`;

const cleanups: (() => unknown)[] = [];
const t = { after(fn: () => unknown) { cleanups.unshift(fn); } } as TestContext;
const f = fixture(t);
const script = join(f.dir, 'peer.cjs');
writeFileSync(script, peer);
let app: Awaited<ReturnType<typeof consoleApp>>;
const publish: typeof app.stream.publish = (event, data) => app.stream.publish(event, data);
const leadProcess = createLeadProcessStore({ publish });
const session = createSessionHost({
  ...ROUTER_TUNED, turnTimeoutMs: () => 120_000, ledger: f.ledger, dataDir: f.dir, leadProcess, toolNames: [], publish,
  launchWith: async () => ({ claude: [process.execPath, script, process.argv[2]!], executor: 'codex', tier: {kind:'content', text:''} }),
});
try {
  app = await consoleApp(t, { f, consoleDir: join(import.meta.dirname, '../console/dist'), leadProcess, session });
  await session.start(app.port);
  f.ledger.receiveMessage({ projectId: f.projectId, channel: 'console', actor: 'console', externalId: 'demo', text: '哪些记录需要补签？' });
  session.kick();
  console.log(JSON.stringify({ url: app.url, login: await app.newLink(), project: f.projectId }));
  for await (const line of createInterface({input:process.stdin})) {
    if (line === 'format') writeFileSync(join(f.dir, 'format'), '');
    if (line === 'release') writeFileSync(join(f.dir, 'release'), '');
  }
} finally {
  await session.stop();
  for (const close of cleanups) await close();
}
