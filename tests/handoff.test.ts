import {test} from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {writeFile,readFile,mkdtemp,mkdir,rm} from 'node:fs/promises'
import {AgentNode,type Installed} from '../src/node/node.ts'
import {rig,until} from './rig.ts'
import {route} from '../src/modules/handoff.ts'
test('source confirmation bound to second registered node and fresh copy',async t=>{
  const temp=await mkdtemp(join(tmpdir(),'transfer-test-'))
  const src=join(temp,'source'),cwd=join(temp,'target')
  await mkdir(src);await mkdir(cwd)

  const git=(...args:string[])=>execFileSync('git',['-c','user.name=test','-c','user.email=t@localhost','-c','core.hooksPath=/dev/null',...args],
    {cwd:src,windowsHide:true,env:{...process.env,GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_NOSYSTEM:'1'}})
  git('init','-q','--template=')
  await writeFile(join(src,'a'),'one')
  git('add','a');git('commit','-qm','base')
  await writeFile(join(src,'a'),'two')
  const peer=randomUUID()
  const profiles:Installed[]=[{id:'demo',command:'dummy',label:'demo',open:async()=>{throw Error('must not start')}}]
  const r=await rig(profiles,src,{routes:[route],nodes:{peer}})
  const machine=new AgentNode({id:'peer',secret:peer,folders:[cwd],drivers:profiles,data:join(temp,'node'),url:r.base,name:'peer'}).start()
  t.after(async()=>{await machine.close();await r.close();await rm(temp,{recursive:true,force:true,maxRetries:3})})
  await until(()=>r.host.hub.live.has('peer'))
  const a=await r.create('work')
  const {id}=await r.api('capture',{topic:a.id,files:[]})
  const body={topic:a.id,id,node:'peer',cwd,driver:'demo'}
  await assert.rejects(r.api('prepare',{...body,node:'local',cwd:src}))
  const copy=await r.api('prepare',body)
  assert.equal(await readFile(join(copy.cwd,'a'),'utf8'),'two')
  assert.equal(copy.node,'peer')
  await assert.rejects(r.api('prepare',body))
  assert.ok(!r.host.hub.store.listOutbox().length)
})
