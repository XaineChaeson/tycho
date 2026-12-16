// Keep a memory dip from starting more local drivers or consuming queued input,
// and keep the default diagnostic tail from excluding a smaller, fully funded run.
import './guard.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { setup, until } from './session-host-fixture.ts';
import { hostMemory } from '../service/host-memory.ts';
import { outputFits } from '../service/resource-admission.ts';
import { createNodes } from '../service/nodes.ts';
import { Unreachable } from '../runner/host.ts';
import { fixture, USER, claudeTier, NODES_TUNED, OUTPUT_AVAILABLE } from './helpers.ts';
import { stage, until as waitFor } from './stage.ts';
import { captureController, DEFAULT_OUTPUT_POLICY } from '../node/capture.ts';
import { selectProcesses } from '../node/hostprocess.ts';
import { createOutputPool } from '../node/output-pool.ts';

const MiB = 1024 ** 2;

test('warm chat proceeds while cold scopes wait through low and missing readings, then drain once', async t => {
  let free = 2048 * MiB;
  t.mock.method(process, 'availableMemory', () => free);
  const { f, host, send, state, settled, starts, logLines } = setup(t);
  const first = send('先开一个会话');
  await host.start(1);
  assert.equal(await settled(first), 'processed');
  free = 128 * MiB;
  const pending = ['甲', '乙'].map(name => f.ledger.receiveMessage({
    projectId: f.ledger.createProject({ name, loginMode: 'all' }, USER),
    channel: 'console', externalId: name, actor: 'user', text: name,
  }).id);
  const lead = f.ledger.createLead(f.projectId, { name: '分管' }, USER);
  pending.push(f.ledger.receiveMessage({projectId:f.projectId, leadId:lead.id,
    channel:'console', externalId:'lead', actor:'user', text:'分管消息'}).id);
  const warm = send('继续');
  assert.equal(await settled(warm), 'processed');
  await until(() => starts().length > 1 || logLines.some(line => line.includes('内存不足')), '新会话启动或等待内存');
  assert.equal(starts().length, 1);
  assert.ok(logLines.some(line => line.includes('内存不足')), logLines.join('\n'));
  free = NaN;
  await until(() => logLines.some(line => line.includes('内存读数')), '报告读数缺失');
  assert.deepEqual(pending.map(state), pending.map(() => 'received'));
  free = 2048 * MiB;
  assert.deepEqual(await Promise.all(pending.map(settled)), pending.map(() => 'processed'));
  assert.equal(starts().length, 4);
});

test('a pinned light run fits a 64 MiB pool beside a queued standard run, without shrinking the result', async t => {
  const s = stage(t);
  const pool = createOutputPool({root: join(s.dataDir, 'isolated-output'), nodeId: 'fake'});
  const policy = { ...DEFAULT_OUTPUT_POLICY, store_bytes: 64 * MiB };
  let capacity = await pool.capacity(policy, {bytes:0});
  assert.equal(capacity.available_runs, 0);
  const service = await s.start({reportedOutput: () => ({bounded_output:1, capacity})});
  const {ledger} = service;
  const projectId = s.project(service);
  const machine = ledger.getMachine('h1')!;
  ledger.setProjectSources(projectId, [{kind:'folder',machine_uid:machine.uid,path:'/qa/pinned'}], USER);
  const big = s.queued(service, '大产物');
  const small = ledger.createTask({projectId, title:'小只读', goal:'读取', acceptance:'摘要', tier:'light'}, USER);
  ledger.queueTask(small.id,USER);
  await waitFor(() => ledger.getTask(small.id).reason || s.runsOf(service,small).length, '小任务首次派发');
  assert.equal(ledger.getTask(small.id).state,'running',ledger.getTask(small.id).reason ?? '');
  const run = await s.launched(service,small);
  assert.equal(run.machine_id,'h1');
  const spec = JSON.parse(run.snapshot_json).output_capture;
  assert.equal(spec.result_bytes,policy.result_bytes);
  assert.equal(spec.raw_bytes,MiB);
  const request = {run_dir:`tasks/${small.id}/runs/${run.id}`,spec};
  const other = {run_dir:'tasks/other/runs/other',spec:{...spec,source:'b'.repeat(64)}};
  const replies = await Promise.all([request, other, request].map(r => pool.reserve(r,policy,{bytes:0})));
  assert.deepEqual(replies.map(r => r.state), ['ready','capacity','ready']);
  assert.equal(ledger.getTask(big.id).state,'queued');
  assert.match(ledger.getTask(big.id).reason ?? '',/待传输出/);
  capacity = await pool.capacity(DEFAULT_OUTPUT_POLICY,{bytes:0});
  await s.launched(service,big);
  assert.equal(s.runsOf(service,small).length,1);
  assert.equal(s.runsOf(service,big).length,1);
});

test('a finished reservation invalidates the pre-reservation capacity even before the next poll survey', async t => {
  const f = fixture(t);
  const output = captureController(join(f.dir,'isolated-node'),'fake',selectProcesses());
  await output.refresh();
  const before = output.report().capacity;
  assert.ok(before.available_runs > 0);
  const spec = {version:1 as const,source:'a'.repeat(64),raw_bytes:32*MiB,result_bytes:16*MiB};
  assert.equal((await output.prepare('tasks/t/runs/r',spec)).state,'ready');
  assert.ok(output.report().capacity.available_runs < before.available_runs);
  await output.refresh(true);
  assert.equal(output.report().capacity.available_runs,before.available_runs-1);
});

test('shared startup budget warns once, throttles blind starts and requires recovery above the pause threshold', () => {
  let clock = 0, free = 384;
  const log: string[] = [];
  const memory = hostMemory(line => log.push(line), () => {
    if (free < 0) throw Error('no reading');
    return free * MiB;
  }, () => clock);
  assert.ok(memory.ready(true));
  assert.equal(memory.ready(true), false);
  assert.equal(log.length, 1);
  assert.match(log[0]!, /偏低/);
  clock += 1000;
  free = -1;
  assert.ok(memory.ready(true));
  assert.equal(memory.ready(true), false);
  clock += 1000;
  for (free of [0, -1, 400, 511]) assert.equal(memory.ready(true), false);
  free = 512;
  assert.deepEqual([1,2,3].map(() => memory.ready(true)), [true,true,false]);
});

test('host pressure leaves node polls and remote placement live, keeps a local pin queued and starts once on recovery', async t => {
  let free = 120 * MiB;
  t.mock.method(process, 'availableMemory', () => free);
  const account = {id:'a',name:'a',executor:'claude',tiers:{standard:claudeTier('/tiers/execute.json')}};
  const s = stage(t,{a:account},['h2']);
  const service = await s.start();
  const {ledger,nodes} = service;
  ledger.joinMachine({id:'local',host:'pc',nodeId:'node-local',tokenHash:'fixture',platform:'test',source:null,ephemeral:false,local:true},USER);
  const projectId = s.project(service);
  const local = ledger.getMachine('local')!;
  const poll = new AbortController();
  const heartbeat = nodes.poll('local',{facts:{node_id:local.nodeId,name:'local',hostname:'pc',platform:'test'},runs:[]},poll.signal);
  assert.equal(nodes.connected('local'),true);
  poll.abort();
  await heartbeat;
  ledger.setProjectSources(projectId,[{kind:'repo',url:'https://example.com/fixture.git'}], USER);
  const pin = ledger.createTask({projectId, title:'指定主机',goal:'工作',acceptance:'结果',machineId:local.id,machineUid:local.uid},USER);
  ledger.queueTask(pin.id,USER);
  const other = s.queued(service,'可跨机');
  assert.equal((await s.launched(service,other)).machine_id,'h2');
  await waitFor(() => ledger.getTask(pin.id).reason, '固定主机排队原因');
  assert.match(ledger.getTask(pin.id).reason ?? '',/主机内存/);
  assert.equal(s.runsOf(service,pin).length,0);
  free = 1024 * MiB;
  assert.equal((await s.launched(service,pin)).machine_id,'local');
  assert.equal(s.runsOf(service,pin).length,1);
});

test('a failed result transfer keeps custody and reconnect adopts the same run once', async t => {
  const s = stage(t);
  let offline = false, failed = false;
  const service = await s.start({connect: machine => {
    const remote = s.remote.connect(machine);
    return {...remote,readResult: async request => {
      if (offline) { failed = true; throw new Unreachable('合成传输中断'); }
      return remote.readResult!(request);
    }};
  }});
  const task = s.queued(service);
  const run = await s.launched(service,task);
  const {source} = JSON.parse(run.snapshot_json).output_capture;
  const released = () => service.ledger.outputRelease(run.id,source,run.machine_id!,run.node_id!);
  offline = true;
  s.remote.finish(run.id,{status:'done',summary:'完整回执'});
  await waitFor(() => failed && service.ledger.getRun(run.id).state === 'unknown','传输中断待核实');
  assert.equal(released(),false);
  offline = false;
  await waitFor(() => service.ledger.getRun(run.id).capture_result_json,'重连后原轮结算');
  assert.equal(JSON.parse(service.ledger.getRun(run.id).receipt_json!).summary,'完整回执');
  assert.equal(released(),true);
  assert.equal(s.remote.called('start.sh',run.id),1);
  assert.equal(s.runsOf(service,task).length,1);
});

test('the exact frozen cost and inventory errors override nominal slots', () => {
  const capacity = {...OUTPUT_AVAILABLE.capacity,available_runs:0,free_bytes:64*MiB};
  const spec = {version:1 as const,source:'f'.repeat(64),raw_bytes:MiB,result_bytes:16*MiB};
  assert.equal(outputFits(capacity,DEFAULT_OUTPUT_POLICY,spec),true);
  assert.equal(outputFits(capacity,DEFAULT_OUTPUT_POLICY,{...spec,raw_bytes:32*MiB}),false);
  assert.equal(outputFits({...capacity,issue:'unknown'},DEFAULT_OUTPUT_POLICY,true),false);
  assert.equal(outputFits({...capacity,reserved_bytes:capacity.limit_bytes},DEFAULT_OUTPUT_POLICY,true),false);
  assert.equal(outputFits({...capacity,free_bytes:50*MiB},DEFAULT_OUTPUT_POLICY,true),false);
});

test('a late capacity page from the same node cannot reopen a recently full pool', async t => {
  const f = fixture(t), m = f.ledger.getMachine('h1')!;
  const nodes = createNodes({...NODES_TUNED,ledger:f.ledger,pollHoldMs:()=>1,log:()=>{}});
  const send = async (sequence: number, free: number) => {
    await nodes.poll('h1',{facts:{node_id:m.nodeId,name:'h1',hostname:'h1',platform:'test'},runs:[],bounded_output:1,
      output:{capacity:{...OUTPUT_AVAILABLE.capacity,available_runs:free,free_bytes:free*120*MiB,
        sample:{session:'a'.repeat(32),sequence}},references:{items:[]},legacy:{items:[]}}});
  };
  await send(2,0);
  await send(1,1);
  assert.equal(nodes.reportedOutput('h1')?.capacity.free_bytes,0);
  await send(3,1);
  assert.equal(nodes.reportedOutput('h1')?.capacity.available_runs,1);
});

test('parallel cold scopes cannot all begin expensive launch preparation before the first spawn', async t => {
  t.mock.method(process, 'availableMemory', () => 1024 * MiB);
  const barrier = Promise.withResolvers<void>();
  let entered = 0;
  const { f, host } = setup(t, {}, { launchWith: async projectId => {
    if (projectId) { entered++; await barrier.promise; }
    return {claude:[process.execPath]};
  }});
  for (let i=0; i<5; ++i) f.ledger.receiveMessage({
    projectId:f.ledger.createProject({name:'项目'+i,loginMode:'all'},USER),
    channel:'console',externalId:'cold'+i,actor:'user',text:'消息',
  });
  try {
    await host.start(1);
    await until(() => entered >= 2, '两项冷启动进入准备');
    assert.equal(entered,2);
  } finally {
    const stop = host.stop();
    barrier.resolve();
    await stop;
  }
});
