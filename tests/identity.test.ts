import assert from 'node:assert/strict'
import test from 'node:test'
import { groups } from '../src/modules/identity/groups.ts'
import { discover, parseStatus, signInArgs } from '../src/modules/identity/discover.ts'
import { attach, preferred, route } from '../src/modules/identity/index.ts'
import { Store } from '../src/store/store.ts'
import { Hub } from '../src/host/hub.ts'
import type { Request } from '../src/host/server.ts'
import type { Driver, Machine } from '../src/contracts/api.ts'
import type { Installed } from '../src/node/node.ts'

const origin='Alice.Dev@example.org'
const status=(mail=origin)=>parseStatus('agy','Signed in as '+mail+' (Google OAuth).\r\n',0)
const machine=(id:string,d:Partial<Driver>=status()):Machine=>({id,name:id,drivers:[{adapter:'agy',id:id+'-agy',label:'AGY',...d}],
  platform:'test',folders:['test'],online:true})

test('Only current verified profiles merge. Labels are never proof of identity',async()=>{
  const info=status()
  assert.ok(info.identity&&!JSON.stringify(info).includes(origin))
  assert.equal(info.identity,status(origin.toLowerCase()).identity)
  assert.equal(status('a@e***.org').identity,undefined)
  assert.equal(parseStatus('agy','unavailable',null).login,undefined)
  assert.equal(parseStatus('agy','not signed in',1).login,false)
  const claude=(orgId:string)=>parseStatus('claude',JSON.stringify({orgId,email:origin,loggedIn:true,authMethod:'claude.ai'}),0)
  assert.notEqual(claude('org-a').identity,claude('org-b').identity)
  const nodes=[machine('a'),machine('b'),machine('c',{login:true,account:info.account}),
    machine('d',{login:true,account:info.account}),machine('e',{...info,login:false}),machine('f',{...info,adapter:'codex'})]
  assert.deepEqual(groups(nodes).map(g=>g.members.length),[2,1,1,1,1])
  const stub={id:'agy',command:process.execPath,env:{},args:['-e','throw Error()']} as Installed
  assert.deepEqual(signInArgs(stub),['login'])
  const out=await discover(stub)
  assert.equal(out.identity,undefined)
  assert.equal(out.login,undefined)
})

test('Central preferences follow a verified profile, retain explicit location and count terminal usage once',()=>{
  const store=new Store(':memory:'),hub=new Hub(store)
  const bridge={deliver(){},close(){}}
  hub.connect(machine('a'),bridge)
  hub.connect(machine('b'),bridge)
  hub.connect(machine('c',status('someone@else.example')),bridge)
  const call=(body?:object)=>route({hub,store,method:body?'POST':'GET',url:new URL('http://localhost/api/accounts'),body} as Request) as any
  const x={adapter:'agy',identity:status().identity,name:'Personal',preferred:true}
  assert.throws(()=>call({...x,nodes:['a','c']}))
  call({...x,nodes:['a','b']})
  assert.deepEqual(call().choice,{node:'a',driver:'a-agy'})
  assert.deepEqual(preferred(hub,'b'),{node:'b',driver:'b-agy'})
  assert.equal(preferred(hub,'c'),undefined)
  hub.connect(machine('a',{login:false}),bridge)
  assert.deepEqual(call().choice,{node:'b',driver:'b-agy'})
  hub.disconnect('b',bridge)
  assert.equal(call().choice,undefined)
  call({...x,remove:true})
  assert.equal(call().registrations.length,0)
  const p=hub.project({name:'usage',node:'a',driver:'a-agy',cwd:'test'})
  const topic=hub.topic({project:p.id})
  const off=attach(hub)
  hub.record(topic.id,{type:'end',state:'completed',detail:{usage:{input_tokens:7,output_tokens:9},cost:0.1}},'first')
  off()
  hub.record(topic.id,{type:'end',state:'failed',detail:{durationMs:800}},'second')
  attach(hub)()
  attach(hub)()
  assert.deepEqual(call().imported,[])
  const summary=call().usage[0]
  assert.deepEqual([summary.written,summary.priced],[0,1])
  assert.deepEqual([summary.turns,summary.billed,summary.input,summary.output,summary.failed,summary.duration],[2,1,7,9,1,800])
  store.close()
})
