// Prevents desktop aliases, failed probes and old clients from silently authorizing a CLI installation.
import './guard.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { createAccounts } from '../service/accounts.ts';
import { createConfigProposals } from '../service/config-proposals.ts';
import { createLogins } from '../service/logins.ts';
import { createSettings } from '../service/settings.ts';
import { createMachines } from '../service/machines.ts';
import type { HostOpsServices } from '../service/config-actions/index.ts';
import { placementListener } from '../service/executor-status.ts';
import { acceptRequest, workerAssist } from '../node/worker-assist.ts';
import { join, win32 } from 'node:path';
import { launchOf } from '../node/launch.ts';
import { probeExecutors } from '../node/executors.ts';
import { resolveExecutorUpdaterPlan } from '../node/executor-updater.ts';

const env = { USERPROFILE: 'C:\\Users\\Fixture', LOCALAPPDATA: 'C:\\Users\\Fixture\\AppData\\Local',
  SystemRoot: 'C:\\Windows', Path: 'C:\\Users\\Fixture\\AppData\\Local\\Microsoft\\WindowsApps' };
const cases = [
  ['codex', 'codex', 'Programs\\OpenAI\\Codex\\bin\\codex.exe', 'https://chatgpt.com/codex/install.ps1'],
  ['gemini', 'agy', 'agy\\bin\\agy.exe', 'https://antigravity.google/cli/install.ps1'],
] as const;
for (const [executor, name, file, url] of cases) {
  test(executor + ' chooses the standalone CLI for both probe and start despite a stale PATH and desktop alias', () => {
    const cli = win32.join(env.LOCALAPPDATA, file);
    const files = new Set([cli, win32.join(env.Path, name + '.exe')]);
    const options = { isFile: (p: string) => files.has(p), realpath: (p: string) => p };
    for (const arg of ['--version', 'exec']) assert.equal(launchOf([name, arg], env, 'win32', options).found, cli);
    const longForm = (target: string) => target.replace('Fixture', 'Fixture Person');
    assert.equal(launchOf([name, '--version'], env, 'win32', {...options, realpath:longForm}).found, cli);
    if (executor === 'codex') {
      const released = win32.join(env.USERPROFILE, '.codex', 'packages', 'standalone', 'releases', '1.5.9', 'bin', 'codex.exe');
      assert.equal(launchOf([name], env, 'win32', {...options, realpath:p=>p===cli ? released : p}).found, cli);
      const realpath = (target: string) => target === cli ? 'C:\\other\\unrelated.exe' : target;
      assert.throws(() => launchOf([name], env, 'win32', {...options, realpath}));
    }
    files.delete(cli);
    assert.throws(() => launchOf([name], env, 'win32', options));
  });
  test(executor + ' on Windows requires no global npm', () => {
    const plan = resolveExecutorUpdaterPlan(executor, undefined, { ...env, USERPROFILE: process.env.TYCHO_TEST_EXECUTOR_HOMES }, 'win32');
    assert.ok(plan.kind === 'run' && plan.argv[0]?.startsWith('C:\\Windows\\System32\\'));
    assert.ok(plan.argv.at(-1)?.includes(url));
  });
  test(executor + ' probe distinguishes absence, timeout, launch and version failure', async () => {
    const questions = [{ executor, command: name, version: ['--version'] }];
    for (const [expected, answer] of [
      ['missing', {code:null, commandMissing:true}], ['timeout', {code:null, timedOut:true}],
      ['launch', {code:null}], ['version', {code:1}], ['version', {code:0}],
    ] as const) {
      const [item] = (await probeExecutors({questions, run: async () => ({stdout:'', stderr:'', ...answer})})).executors;
      assert.equal(item?.probe_failure, expected);
      assert.equal(item?.command_missing, expected === 'missing' ? true : undefined);
    }
  });
}

import { writeFileSync, mkdirSync, realpathSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { workerInstallable, workerRepairable } from '../shared/executor-updates.ts';
import { desktopPresent, consoleExecutable } from '../node/windows-worker.ts';
import { executorAttempts } from '../node/executor-attempts.ts';
import { installation } from '../node/executor-install.ts';
import { createExecutorUpdates } from '../service/executor-updates.ts';
import { createNodes } from '../service/nodes.ts';
import { createDispatcher } from '../service/dispatcher.ts';
import { workerTargets } from '../service/worker-install.ts';
import { ADAPTERS } from '../adapters/all.ts';
import type { NodeExecutorAttempt, NodeExecutorReport } from '../shared/node-protocol.ts';
import { NODES_TUNED, DISPATCH_TUNED, USER, codexTier, content, fixture, holdMachine, tuned } from './helpers.ts';

test('rejects GUI executables and truncated headers without starting them', t => {
  const file = fixture(t, {}, false).dir + '/candidate.exe';
  const header = Buffer.alloc(256);
  header.write('MZ');
  header.writeUInt32LE(128, 60);
  header.write('PE', 128);
  header.writeUInt16LE(0x20b, 152);
  for (const subsystem of [2, 3]) {
    header.writeUInt16LE(subsystem, 152 + 68);
    writeFileSync(file, header);
    assert.equal(consoleExecutable(file), subsystem === 3);
  }
  writeFileSync(file, header.subarray(0, 200));
  assert.equal(consoleExecutable(file), false);
});

test('only current-user desktop evidence, never a command', async () => {
  assert.equal(await desktopPresent('codex', env, () => false, () => true), true);
  assert.equal(await desktopPresent('gemini', env, p => String(p).endsWith('Programs\\Antigravity\\Antigravity.exe')), true);
  assert.equal(await desktopPresent('gemini', env, () => false), false);
});

for (const [executor, name, file, url] of cases) {
  for (const mode of ['direct','repair','ssh-check','revoke','replace','ssh','cancel','paused','withdraw','lost','ssh-revoked']) test(executor+' recovery '+mode,async t=>{
    const ssh = mode.startsWith('ssh');
    const repair = mode==='repair';
    const action = mode==='ssh-check' ? 'check' : 'install';
    const f = fixture(t, {}, false);
    const ledger = f.ledger;
    holdMachine(ledger, {id:'desk', host:'desk', nodeId:'fixture-node-001', platform:'win32 v24'});
    const machine = ledger.getMachine('desk')!;
    const keyBytes = Buffer.concat([Buffer.from('0000000b7373682d6564323535313900000020','hex'),Buffer.alloc(32,1)]);
    const fingerprint = 'SHA256:'+createHash('sha256').update(keyBytes).digest('base64').replace(/=$/,'');
    if (ssh) {
      holdMachine(ledger,{id:'helper',host:'helper',nodeId:'fixture-node-002',platform:'linux v24'});
      ledger.setProjectMachines(f.projectId,[machine.uid,ledger.getMachine('helper')!.uid],USER);
      writeFileSync(join(f.dir,'worker-assist.json'),JSON.stringify({project:f.projectId,executor,action,
        helper:'fixture-node-002',target:machine.nodeId,hostKey:keyBytes.toString('base64'),address:'example.invalid',
        user:'fixture',port:22,expires:Date.now()+600000}));
    }
    const account = {id:'controlled', name:'fixture', executor, tiers:{standard:executor === 'codex' ? codexTier('standard') : content('{}')}};
    ledger.putAccount(account, USER, 'fixture-only');
    ledger.setProjectLogins(f.projectId, [account.id], USER);
    const task = ledger.createTask({projectId:f.projectId, title:'合成任务',sourceId:null,machineId:machine.id,tier:'standard',scope:'只读',goal:'返回固定文本', acceptance:'完成'}, USER);
    ledger.queueTask(task.id, USER);
    const target = workerTargets(ledger, ledger.getTask(task.id)).find(row => row.executor === executor)!;
    assert.equal(target.access, 'managed');
    const native = process.platform === 'win32';
    const home = native ? f.dir : env.USERPROFILE;
    const local = { ...env, USERPROFILE: home, LOCALAPPDATA: win32.join(home, 'AppData', 'Local') };
    const cli = win32.join(local.LOCALAPPDATA, file);
    if (native) {
      const app = executor === 'codex' ? 'Codex' : 'Antigravity';
      const desktop = win32.join(local.LOCALAPPDATA, 'Programs', app, app + '.exe');
      mkdirSync(win32.dirname(desktop), {recursive:true});
      writeFileSync(desktop, 'desktop marker only');
      if (repair) {
        mkdirSync(win32.dirname(cli),{recursive:true});
        const broken = win32.join(home,'Broken.cs');
        writeFileSync(broken,'class Broken { static int Main() { return 1; } }');
        const compiler = win32.join(process.env.SystemRoot!, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
        execFileSync(compiler,['/nologo','/target:exe','/out:'+cli,broken],{cwd:home});
      }
    }
    const stages: string[] = [];
    let count = 0;
    const invoke = (argument: string) => {
      const launch = launchOf([name, argument], local, 'win32', native ? {} :
        {isFile:p => count > 0 && p === cli, realpath:p => p});
      assert.equal(launch.command, cli);
      if (native) return execFileSync(launch.command, launch.args, {encoding:'utf8'}).trim();
      return argument === '--version' ? '1.5.9' : 'fixture-ok';
    };
    const probe = async () => {
      const result = await probeExecutors({questions:[{executor, command:name, version:['--version'],login:['login','status']}],
        env:local, run:native ? undefined : async args => {
          if (args[1] === 'login') return {stdout:'',stderr:'',code:1};
          if (!count && repair) return {stdout:'',stderr:'',code:1,path:cli};
          if (!count) return {stdout:'',stderr:'',code:null,commandMissing:true};
          return {stdout:invoke('--version'),stderr:'',code:0,path:cli};
        }});
      const item = result.executors[0]!;
      if (native) stages.push(item.probe_failure ?? (item.path === cli ? 'verified-path' : 'unexpected-path'));
      item.update_plan = installation(item, local, 'win32')?.descriptor;
      item.update_supported = !!item.update_plan;
      return result;
    };
    const hub = createNodes({...NODES_TUNED, ledger, log:()=>{}});
    const rawReport = await probe();
    const old = hub.noteExecutors(machine.id, {at:rawReport.at, executors:[{executor,installed:false,version:null,logged_in:null}]});
    assert.ok(old);
    assert.equal(workerInstallable(old.executors[0]), false);
    let report: NodeExecutorReport = hub.noteExecutors(machine.id, rawReport)!;
    const missing = report.executors[0]!;
    if (native && !repair) assert.equal(missing.desktop_present, true);
    assert.equal(workerInstallable(missing), !repair);
    assert.equal(workerRepairable(missing), repair);
    for (const change of [{command_missing:undefined}, {probe_failure:undefined}, {logged_in:false},
      {version:'1.0.0'}, {update_supported:false}, {install_block:'disabled'}, {probe_failure:'timeout'},
      {probe_failure:'version'}, {probe_failure:'launch'}, {update_plan:undefined}] as const) {
      assert.equal(workerInstallable({...missing, ...change}), false);
    }
    const node = () => executorAttempts({dataDir:f.dir, nodeId:machine.nodeId, report:()=>report, probe,
      env: async () => local, occupants: async () => [], runtime:{platform:'win32', run:async argv => {
        assert.ok(argv.at(-1)?.includes(url));
        assert.equal(++count, 1);
        if (native) {
          mkdirSync(win32.dirname(cli), {recursive:true});
          const source = win32.join(home, 'Fixture.cs');
          writeFileSync(source, 'class Fixture { static int Main(string[] args) { if (args[0]=="login") return 1; System.Console.WriteLine(args[0]=="--version" ? "1.5.9" : "fixture-ok"); return 0; } }');
          const compiler = win32.join(process.env.SystemRoot!, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
          execFileSync(compiler, ['/nologo', '/target:exe', '/out:' + cli, source], {cwd:home});
          stages.push(consoleExecutable(cli) ? 'console' : 'invalid-image');
          stages.push(win32.relative(local.LOCALAPPDATA, realpathSync.native(local.LOCALAPPDATA)) ? 'expanded-base' : 'canonical-base');
        }
        return {stdout:'',stderr:'',code:0};
      }}});
    let attempts = node();
    let busy = true;
    const sent: string[] = [];
    const machines = createMachines({ledger});
    const updates = createExecutorUpdates({ledger,machines,nodes:{
      connected:()=>true, reportedRuns:()=>busy ? [{task_id:'t',run_id:'r',alive:true}] : [],
      reportedExecutors:id=>id==='helper' ? {at:report.at,executors:[{executor,installed:true,version:'1.0.0',logged_in:true}]} : report, noteExecutors:(_,raw)=>report=hub.noteExecutors(machine.id,raw)!,
      send:async (id,command,_,valid)=>{
        if (command.kind==='probe') {
          sent.push('probe');
          return probe();
        }
        if (command.kind==='worker_assist') {
          assert.ok(valid?.());
          sent.push(command.step);
          const local = {dir:f.dir,node:machine.nodeId,principal:()=> 'fixture'};
          const result = await workerAssist({...local,node:ledger.getMachine(id)!.nodeId,
            run:async args=>acceptRequest(local,args.at(-1)!.split(' ').at(-1)!)},command.step,command.request);
          if (mode==='ssh-revoked') ledger.setProjectMachines(f.projectId,[machine.uid],USER);
          return result;
        }
        if (mode==='lost' && command.kind==='executor_update_status') {
          sent.push(command.kind);
          throw Error('offline');
        }
        sent.push(command.kind);
        const reply = await attempts.execute({...command,id:'test'} as NodeExecutorAttempt);
        if (native) stages.push(reply.ok ? 'receipt-ok' : reply.method);
        if (command.kind === 'apply_executor_update') throw new Error('lost response');
        return reply;
      },
    }});
    t.after(()=>updates.stop());
    const key = report.executors[0]!.update_plan!.key;
    const request = {executor,machineIds:['desk']};
    const approved = {...request, approvals:[[machine.uid,null,key,repair?'repair':'install',f.projectId,task.id,target.revision,report.at,target.access,target.scope]]};
    assert.deepEqual(updates.triggerUpdate(request), []);
    assert.deepEqual(updates.triggerUpdate({...approved,trigger:'auto'}), []);
    if (ssh) {
      const accounts = createAccounts({ledger,executors:ADAPTERS,credentialExecutors:[executor],routingExecutors:[],dataDir:f.dir,log:()=>{}});
      const logins = createLogins({ledger,accounts,executors:ADAPTERS});
      let checks = 0;
      const proposals = createConfigProposals({ledger,settings:createSettings({ledger}),logins,connected:()=>true,
        ops:{dataDir:f.dir,machines,executorUpdates:updates,
          runner:{checkMachine:async()=>{checks++;return {reachable:true};}},
          nodes:{connected:()=>true,reportedExecutors:()=>report}} as unknown as HostOpsServices});
      proposals.proposeAction({actor:'router',projectId:f.projectId,actionId:'machine.check',params:{machine_id:machine.id},reason:'检查命令'});
      assert.equal(checks,1);
      const detail = proposals.inspectAction('machine.check',f.projectId);
      assert.equal(JSON.stringify(detail.current).includes('fixture-only'),false);
      assert.ok(JSON.stringify(detail.current).includes('missing'));
      const params = {executor,machine_ids:['desk'],task_id:task.id,recovery:action,helper_id:'helper',
        host_key_sha256:fingerprint,expires_at:new Date(Date.now()+500000).toISOString()};
      const propose = (p:typeof params)=>proposals.proposeAction({actor:'router',actionId:'executor.updates.run',
        params:p,projectId:f.projectId,reason:'恢复原机'});
      assert.throws(()=>propose({...params,helper_id:'desk'}));
      const {proposal} = propose(params);
      assert.equal(proposal.status,'pending');
      assert.equal(proposal.risk_level,'L2');
      assert.equal(updates.status().jobs.length,0);
      proposals.approve(proposal.id,USER);
      await new Promise(resolve=>setImmediate(resolve));
      if (mode==='ssh-check') {
        busy = false;
        await updates.pumpWaitingJobs();
        assert.deepEqual(sent,['prepare','trigger','consume','probe']);
        assert.equal(count,0);
        assert.equal(updates.status().jobs[0]?.state,'succeeded');
        return;
      }
    }
    const [job] = updates.triggerUpdate(approved);
    assert.ok(job);
    assert.equal(updates.triggerUpdate(approved)[0]?.id, job.id);
    assert.equal(count,0);
    if (mode === 'revoke') ledger.setProjectLogins(f.projectId, [], USER);
    if (mode === 'replace') {
      ledger.putAccount({...account,id:'replacement',name:'second fixture'}, USER, 'fixture-only');
      ledger.setProjectLogins(f.projectId, ['replacement'], USER);
    }
    busy = false;
    await updates.pumpWaitingJobs();
    if (['revoke','replace','ssh-revoked'].includes(mode)) {
      if (ssh) assert.deepEqual(sent,['prepare']);
      assert.equal(count,0);
      assert.equal(updates.status().jobs[0]?.state,'failed');
      return;
    }
    assert.equal(updates.status().jobs[0]?.state,'reconciling');
    const ran: string[] = [];
    const dispatcher = createDispatcher({...DISPATCH_TUNED, ledger, executors:ADAPTERS, runTimeoutMs:tuned('run.timeoutMs'),
      logins:{get:id=>ledger.getAccount(id),list:()=>ledger.listAccounts()},
      machines:{get:id=>ledger.getMachine(id), list:()=>ledger.listMachines()},
      reported:(_,key)=>report.executors.find(e=>e.executor===key) ?? null,
      runner:{findMachine:async(_,offered)=>report.executors[0]?.installed ? offered[0] : undefined,launch:async run=>{
        assert.equal(run.machine_id,machine.id);
        assert.equal(run.login_id,account.id);
        assert.equal(invoke('synthetic'),'fixture-ok');
        ran.push(run.task_id);
      },watch:async()=>{},lostCandidates:()=>[],presume:async()=>'unknown',sweep:async()=>{}}, log:()=>{}});
    t.after(()=>dispatcher.stop());
    await dispatcher.tick();
    assert.equal(ledger.listRunsMeta(task.id).length,0);
    if (mode==='cancel') ledger.abandonTask(task.id,'结束',USER);
    if (mode==='paused') ledger.setProjectPaused(f.projectId,true,USER);
    if (mode==='withdraw') ledger.setProjectLogins(f.projectId,[],USER);
    let wakes = 0;
    let woken: Promise<unknown> | undefined;
    hub.onExecutors(placementListener(()=>{wakes++; woken=dispatcher.tick();}));
    attempts = node();
    await updates.pumpWaitingJobs();
    if (mode==='lost') {
      for (let i=0;i<5;i++) await updates.pumpWaitingJobs();
      assert.deepEqual(sent,['apply_executor_update','executor_update_status','executor_update_status']);
      assert.equal(updates.status().jobs[0]?.wait_reason,'unknown');
      assert.equal(count,1);
      return;
    }
    assert.deepEqual(sent,[...(ssh?['prepare','trigger','consume']:[]),'apply_executor_update','executor_update_status']);
    if (native) t.diagnostic(executor + ' fixture: ' + stages.join(' → '));
    assert.equal(updates.status().jobs[0]?.state,'succeeded', stages.join(' → '));
    assert.equal(report.executors[0]?.logged_in,false);
    hub.noteExecutors(machine.id,report);
    hub.noteExecutors(machine.id,report);
    await Promise.all([woken,dispatcher.tick(),dispatcher.tick()]);
    assert.equal(wakes,1);
    const expected = ['cancel','paused','withdraw'].includes(mode) ? [] : [task.id];
    assert.deepEqual(ran,expected);
    assert.equal(ledger.listRunsMeta(task.id).length,expected.length);
    assert.equal(ledger.getTask(task.id).revision,target.revision);
    t.diagnostic(mode+' '+executor+' sends='+sent.join(',')+' installs='+count+' wakes='+wakes+' runs='+ran.length);
    assert.equal(count,1);
  });
}
