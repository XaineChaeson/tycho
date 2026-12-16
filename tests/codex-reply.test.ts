// Prevent progress, unclassified text and lost or replayed answer items from becoming a successful reply.
import './guard.ts';
import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const server = `
const send = value => console.log(JSON.stringify(value));
let n = 0;
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const req = JSON.parse(line);
  if (!req.id) return;
  if (req.method !== 'turn/start') return send({id:req.id,result:{thread:{id:'t'}}});
  const turnId = String(++n);
  const {events, terminal} = JSON.parse(req.params.input[0].text);
  for (const [method, params] of events) send({ method, params:{ threadId:'t', turnId, ...params } });
  send({id:req.id, result:{turn:{id:turnId}}});
  const done = {method:'turn/completed', params:{threadId:'t', turn:{id:turnId, status:'completed', ...terminal}}};
  send(done);
  send(done);
});`;

type Frame = [string, Record<string, unknown>];
const agent = (id: string, phase: string | null, text: string) => ({ type: 'agentMessage', id, phase, text });
const start = (id: string, phase: string | null): Frame => ['item/started', { item: agent(id, phase, '') }];
const end = (id: string, phase: string | null, text: string): Frame => ['item/completed', { item: agent(id, phase, text) }];
const delta = (itemId: string, delta: string): Frame => ['item/agentMessage/delta', { itemId, delta }];
const final = end('b', 'final_answer', '乙。');
const progress = end('p', 'commentary', '公开进度');
type Turn = { events: Frame[]; terminal?: Record<string, unknown> };

async function replay(turns: Turn[], resume = false) {
  const dir = mkdtempSync(join(tmpdir(), 'codex-reply-'));
  const config = join(dir, 'config.json');
  const file = join(dir, 'server.cjs');
  writeFileSync(file, server);
  writeFileSync(config, JSON.stringify({ argv: [process.execPath, file], localAccess: 'controller',
    ...(resume ? { resume: 't' } : {}), prompt: '', tools: [], mcp: { command: 'proxy', args: [], env: {} } }));
  const child = spawn(process.execPath, ['service/router-codex.ts', '--marker', 'm', '--config', config],
    { env: { HOME: dir, CODEX_HOME: dir } });
  const closed = once(child, 'close');
  try {
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    const read = async () => JSON.parse((await lines.next()).value!) as Record<string, any>;
    assert.equal((await read()).session_id, 't');
    const replies = [];
    for (const turn of turns) {
      child.stdin.write(JSON.stringify({ type: 'user', message: { content: [{ type: 'text', text: JSON.stringify(turn) }] } }) + '\n');
      const frames = [];
      let result;
      do { result = await read(); frames.push(result); } while (result.type !== 'result');
      const drafts = frames.filter(f => f.type === 'stream_event').map(f => f.event.delta.text);
      replies.push({ result, drafts, frames });
    }
    return replies;
  } finally {
    child.stdin.end();
    await closed;
    rmSync(dir, { recursive: true, force: true });
  }
}

test('new thread keeps public commentary out of draft and ignores private events', async () => {
  const [reply] = await replay([{ events: [
    start('p', 'commentary'), delta('p', '公开进度'), progress,
    ['item/completed', { item: { type: 'reasoning', id: 'r', content: ['PRIVATE'] } }],
    start('b', 'final_answer'), delta('b', '乙'), final,
  ] }]);
  assert.deepEqual(reply!.drafts, ['乙', '。']);
  assert.equal(reply!.result.result, '乙。');
  assert.doesNotMatch(JSON.stringify(reply), /PRIVATE/);
  assert.match(JSON.stringify(reply!.frames), /公开进度/);
});

test('resume preserves both answer items in source order, once, across tools and late frames', async () => {
  const a = end('a', 'partial_answer', ' 甲\n');
  const replies = await replay([{ events: [
    start('a', null), delta('a', ' 甲'), a, a,
    ['item/started', { item: { id: 'tool', type: 'webSearch', query: 'example' } }],
    start('b', 'final_answer'), delta('b', '乙。'), final, final, progress,
  ] }, { events: [
    ['item/agentMessage/delta', { turnId: '1', itemId: 'b', delta: 'LATE' }],
    ['item/completed', { threadId: 'other', item: agent('x', 'final_answer', 'OTHER') }],
    end('a', 'final_answer', '甲'), final,
  ] }], true);
  assert.deepEqual(replies.map(r => r.result.result), [' 甲\n乙。', '甲乙。']);
  assert.equal(replies[0]!.drafts.join(''), ' 甲\n乙。');
  assert.equal(replies[0]!.result.tool_activity, true);
  assert.doesNotMatch(JSON.stringify(replies), /LATE|OTHER/);
});

test('no successful answer from a progress-only, ambiguous, cancelled or truncated turn', async () => {
  const replies = await replay([
    { events: [progress] }, { events: [] },
    { events: [delta('x', 'PRIVATE'), end('x', null, 'PRIVATE')] },
    { events: [end('x', 'partial_answer', '片段')] },
    { events: [start('x', 'final_answer'), delta('x', '片段')] },
    { events: [start('b', 'final_answer'), delta('b', '乙。'), end('b', 'final_answer', '')] },
    { events: [final], terminal: { status: 'interrupted' } },
    { events: [final], terminal: { status: 'failed' } },
    { events: [final, end('b', 'final_answer', '冲突')] },
    { events: [start('p', 'commentary'), end('p', 'final_answer', '冲突')] },
    { events: [end('x', 'unknown', 'PRIVATE')] },
    { events: [['item/completed', { item: { ...agent('a', 'final_answer', 'PRIVATE'), moderation: { display: { mode: 'hide' } } } }]] },
    { events: [start('a', 'partial_answer'), final] },
  ]);
  assert.deepEqual(replies.map(r => r.result.is_error), replies.map(() => true));
  assert.doesNotMatch(JSON.stringify(replies), /PRIVATE/);
});

test('only a full terminal item list can supply missing completions and late phases', async () => {
  const items = [agent('a', 'partial_answer', '甲'), agent('b', 'final_answer', '乙。')];
  const events = [delta('a', '甲'), end('a', null, '甲'), start('b', null)];
  const replies = await replay(['full', 'summary', 'notLoaded'].map(itemsView => ({ events, terminal: { items, itemsView } })));
  assert.deepEqual(replies.map(r => r.result.is_error), [false, true, true]);
  assert.equal(replies[0]!.result.result, '甲乙。');
  assert.ok(replies.every(r => r.drafts.length === 0));
});

test('transient failure after native work cannot trigger an automatic replay', async () => {
  const terminal = { status: 'failed', error: { codexErrorInfo: { httpStatusCode: 503 } } };
  const replies = await replay([
    { events: [progress], terminal },
    { events: [['item/started', { item: { type: 'commandExecution', id: 'native', command: 'true' } }]], terminal },
  ]);
  assert.equal(replies[0]!.result.error_kind, 'transient_network');
  assert.equal(replies[1]!.result.tool_activity, true);
  assert.equal(replies[1]!.result.error_kind, undefined);
  assert.ok(replies.every(r => r.result.is_error));
});

for (const mode of ['disconnect', 'timeout', 'progress', 'complete'] as const) {
  test(`Host settles ${mode} once and exposes only the authorized text to the channel`, { timeout: 15000 }, async t => {
    const { fixture, ROUTER_TUNED } = await import('./helpers.ts');
    const { createSessionHost } = await import('../service/session-host.ts');
    let stop: (() => Promise<void>) | undefined;
    t.after(() => stop?.());
    const f = fixture(t);
    const script = join(f.dir, 'peer.cjs');
    writeFileSync(script, `
      const send = x => console.log(JSON.stringify(x));
      let n = 0;
      require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
        const {method,id,params} = JSON.parse(line);
        if (!id) return;
        if (method.startsWith('thread/')) return send({id,result:{thread:{id:'t'},sandbox:{type:'readOnly',networkAccess:false}}});
        if (method === 'turn/interrupt') process.exit(0);
        if (method !== 'turn/start') return send({id,result:{}});
        const turnId = String(++n);
        send({id,result:{turn:{id:turnId}}});
        const note=(method,data)=>send({method,params:{threadId:'t',turnId,...data}});
        const complete=(id,phase,text)=>note('item/completed',{item:{type:'agentMessage',id,phase,text}});
        const done=()=>note('turn/completed',{turn:{id:turnId,status:'completed'}});
        if (!params.input[0].text.includes('FIXTURE')) {complete('m','final_answer','MATERIAL');done();return}
        note('item/completed',{item:{type:'reasoning',id:'x',content:['PRIVATE']}});
        complete('p','commentary','PROGRESS');
        const mode = '${mode}';
        if(mode === 'progress') return done();
        complete('a','partial_answer','甲');
        if(mode === 'disconnect') {process.stdout.end('{"method":"turn/comple',()=>process.exit(0));return}
        if(mode === 'timeout') return;
        complete('b','final_answer','乙');
        done();done();
      });
    `);
    const settled = Promise.withResolvers<string>();
    const drafts: string[] = [], finals: string[] = [];
    const reasons: (string | undefined)[] = [];
    const messages: unknown[] = [];
    const host = createSessionHost({
      ...ROUTER_TUNED, ledger: f.ledger, dataDir: f.dir, toolNames: [], turnTimeoutMs: () => mode === 'timeout' ? 1000 : 8000,
      launchWith: async () => ({ claude: [process.execPath, script], executor: 'codex', tier: { kind: 'content', text: '' } }),
      observer: {
        onQueued() {}, onTurnStart() {}, onTool() {}, onDraft: (_, text) => drafts.push(text),
        onTurnEnd: (_, state) => settled.resolve(state),
      },
      notify: { finalReply: (_, reply) => finals.push(reply?.text ?? ''), unverified(_, info) { reasons.push(info?.reason); } },
      publish(event, data) { if (event === 'message' || event === 'delta') messages.push(data); },
    });
    stop = () => host.stop();
    await host.start(1);
    const msg = f.ledger.receiveMessage({ projectId:f.projectId, channel:'wecom', actor:'user', externalId:'chan', text:'FIXTURE' });
    host.kick();
    assert.equal(await settled.promise, mode === 'complete' ? 'processed' : 'unverified');
    assert.equal(f.ledger.getMessage(msg.id).attempt_seq, 1);
    const rows = f.ledger.listMessages({ projectId: f.projectId, limit: 10 }).filter(m => m.direction === 'out');
    assert.deepEqual(finals, mode === 'complete' ? ['甲乙'] : []);
    assert.deepEqual(rows.filter(r => r.final).map(r => r.text), finals);
    assert.doesNotMatch(JSON.stringify({ drafts, finals, rows, messages }), /PROGRESS|MATERIAL|PRIVATE/);
    const scope = { projectId: f.projectId, segmentId: f.ledger.currentSegment(f.projectId, null)!.id, leadId: null };
    const recovered = f.ledger.recoveryChatRows(scope.projectId, scope.segmentId, null, 20, 64_000);
    assert.equal(recovered.find(row => row.id === msg.id)?.reply_text, finals[0]);
    assert.doesNotMatch(JSON.stringify([recovered, f.ledger.requestEvidence(scope, 20)]), /PROGRESS|MATERIAL|PRIVATE/);
    if (mode === 'progress') {
      assert.deepEqual(reasons, ['未收到完整答复，结果待核实']);
    } else {
      assert.ok(drafts.includes('甲'));
      assert.equal(rows.length, 1);
      assert.equal(f.ledger.evidenceText(scope, rows[0]!.id), finals[0]);
      assert.equal(rows[0]!.final, Number(mode === 'complete'));
    }
  });
}

test('new and resumed turns preserve two finals around tools, and reject terminal rewrites of streamed text', async () => {
  const tool: Frame = ['item/completed', { item: { type: 'commandExecution', id: 'c', command: 'true', status: 'completed' } }];
  const a = agent('a', 'final_answer', '甲 \n');
  const b = agent('b', 'final_answer', '乙。');
  const events = [end('a', a.phase, a.text), tool, progress, delta('b', '乙'), final];
  for (const resume of [false, true]) {
    const [ok, reordered, unphased, legacy] = await replay([
      { events },
      { events, terminal: { itemsView: 'full', items: [b, agent('p', 'commentary', '公开进度'), a] } },
      { events: [tool, end('legacy', null, 'UNKNOWN')] },
      { events: [tool, ['item/completed', { item: { type: 'agentMessage', id: 'old', text: 'UNKNOWN' } }]] },
    ], resume);
    assert.equal(ok!.drafts.join(''), '甲 \n乙。');
    assert.equal(ok!.result.result, '甲 \n乙。');
    assert.equal(reordered!.result.is_error, true);
    for (const turn of [unphased, legacy]) {
      assert.equal(turn!.result.is_error, true);
      assert.doesNotMatch(JSON.stringify(turn), /UNKNOWN/);
    }
  }
});

test('async and question items stay private without swallowing an independent public answer', async () => {
  const replies = await replay([{ events: [
    ['item/completed', { item: { ...agent('q', 'final_answer', 'PRIVATE'), questions: [{ id: 'choice' }] } }],
  ] }, { events: [
    delta('x', 'PRIVATE'),
    ['item/completed', { item: { ...agent('x', 'final_answer', 'PRIVATE'), delivery: 'async' } }],
    ['item/completed', { item: { ...agent('q', 'commentary', 'PRIVATE'), questions: [{ id: 'choice' }] } }],
    final,
  ] }]);
  assert.doesNotMatch(JSON.stringify(replies), /PRIVATE/);
  assert.equal(replies[0]!.result.is_error, true);
  assert.equal(replies[1]!.result.result, '乙。');
  assert.deepEqual(replies[1]!.drafts, ['乙。']);
});
