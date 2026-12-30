import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID, createHmac } from 'node:crypto'
import { Host, type Request } from '../src/host/server.ts'
import { route, publicRoute } from '../src/modules/im/index.ts'
import type { Job } from '../src/contracts/protocol.ts'

test('GitHub and standard signatures scope inbound data. Only matching, opted-in replies are public',async t=>{
  const data=await mkdtemp(join(tmpdir(),'tycho-hook-'))
  const host=new Host({data,secret:randomUUID(),nodes:{},routes:[route],publicRoute})
  const url=await host.listen()
  const {hub,store}=host,jobs:Job[]=[]
  t.after(async()=>{await host.close();await rm(data,{recursive:true,force:true})})
  hub.connect({id:'n',name:'stub',online:true,folders:[data],platform:'test',drivers:[{id:'mock',label:'mock'}]},
    {deliver:p=>{if(p.type==='job')jobs.push(p.job)},close(){}})
  const project=hub.project({name:'通知',node:'n',driver:'mock',cwd:data}).id
  const topic=hub.topic({project,settings:{mode:'turbo'}}).id
  const make=(kind:string,mode='session')=>route({hub,store,data,url:new URL(url+'/api/im/source'),method:'POST',
    body:{kind,mode,name:'test',repo:'org/repo',topic,project,reply:true,instruction:'Summarize only'}} as Request) as {secret:string,path:string}
  const github=make('github'),standard=make('standard-webhooks'),tycho=make('tycho-v1','session')
  const body=(name:string)=>JSON.stringify({repository:{full_name:name}})
  const request=(content:string,flag=true)=>fetch(url+github.path,{method:'POST',body:content,
    headers:{'x-hub-signature-256':'sha256='+createHmac('sha256',flag?github.secret:'incorrect').update(content).digest('hex'),
      'x-github-delivery':randomUUID()}})
  assert.equal((await request(body('org/repo'),false)).status,401)
  assert.equal((await request(body('other/repo'))).status,403)
  assert.equal((await (await request(body('Org/Repo'))).json()).receipts[0].duplicate,false)
  assert.equal((await (await request(body('Org/Repo'))).json()).receipts[0].duplicate,true)
  const stamp=String(Math.floor(Date.now()/1000)),text=body('org/repo')
  const signature=createHmac('sha256',Buffer.from(standard.secret.slice(6),'base64')).update('evt.'+stamp+'.'+text).digest('base64')
  const standardReply=await fetch(url+standard.path,{method:'POST',body:text,
    headers:{'webhook-id':'evt','webhook-timestamp':stamp,'webhook-signature':'v1,invalid v1,'+signature}})
  assert.equal(standardReply.status,200)
  assert.equal(jobs.length,2)
  for(const [event,answer] of ['public','wrong-id','long'].entries()){
    const hmac=(s:string)=>createHmac('sha256',tycho.secret).update(s).digest('hex')
    const result=await fetch(url+tycho.path,{method:'POST',body:text,headers:{
      'x-tycho-project':project,'x-tycho-timestamp':stamp,'x-tycho-event-id':String(event),
      'x-tycho-signature':hmac(['v1',stamp,event,project,text].join('\n'))}})
    const receipt=(await result.json()).receipts[0].fire_id
    const job=jobs.at(-1)!
    if(job.command.op!=='send')assert.fail()
    const input=job.command.input
    assert.deepEqual(input.settings,{mode:'turbo'})
    assert.ok(input.text.includes('Summarize only')&&input.text.includes(receipt))
    const path=tycho.path+'/result/'+receipt
    const read=()=>fetch(url+path,{headers:{'x-tycho-timestamp':stamp,
      'x-tycho-signature':hmac(['tycho-result-v1','GET',path,stamp,''].join('\n'))}}).then(r=>r.json())
    assert.equal((await read()).status,'pending')
    const reply=JSON.stringify({tycho_receipt:answer==='wrong-id'?'other':receipt,private:'secret-value',
      reply:answer==='long'?'长'.repeat(700):answer})
    for(const type of ['answer','end'] as const)hub.receive('n',{id:randomUUID(),topic,
      event:{type,id:input.id,turn:input.id,state:'completed',text:reply}})
    const external=await read()
    assert.equal(external.status,'completed')
    assert.equal(external.reply,answer==='public'?'public':undefined)
    assert.ok(!JSON.stringify(external).includes('secret-value'))
  }
})
