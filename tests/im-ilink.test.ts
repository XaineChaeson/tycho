import test from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Hub } from '../src/host/hub.ts'
import { Store } from '../src/store/store.ts'
import { route, attach, alert } from '../src/modules/im/index.ts'
import type { Request } from '../src/host/server.ts'
import type { Job } from '../src/contracts/protocol.ts'
import type { Binding } from '../src/modules/im/core.ts'

async function until(f:()=>boolean){
  for(let i=0;i<300;i++){
    if(f())return
    await delay(10)
  }
  assert.fail('waiting for local iLink')
}
test('iLink owner-only QR, verified messages, menus, exact notification reply, restart and expiry',async t=>{
  const data=await mkdtemp(join(tmpdir(),'tycho-ilink-'))
  const store=new Store(':memory:'),hub=new Hub(store)
  const jobs:Job[]=[],sent:string[]=[],cursors:string[]=[]
  const account='test-user',bot='test-bot',origin='https://ilinkai.weixin.qq.com'
  const batches=Array<string>()
  let sequence=0
  const replies=(...messages:object[])=>batches.push(JSON.stringify({msgs:messages,get_updates_buf:'cursor'+(++sequence)})
    .replace(/"message_id":"(\d+)"/g,'"message_id":$1'))
  const dataFor=(id:string,text:string)=>({message_id:id,from_user_id:account,to_user_id:bot,message_type:1,
    message_state:2,context_token:'local-context',item_list:[{type:1,text_item:{text}}]})
  const transport:typeof fetch=async(url,opts)=>{
    const path=new URL(String(url)),body=opts?.body?JSON.parse(String(opts.body)):{}
    assert.equal(path.origin,origin)
    assert.equal(opts?.redirect,'error')
    const headers=new Headers(opts?.headers)
    if(path.pathname.endsWith('/get_bot_qrcode'))return Response.json({qrcode:'ticket-private',qrcode_img_content:'qr'})
    if(path.pathname.endsWith('/get_qrcode_status')){
      if(!path.searchParams.has('verify_code'))return Response.json({status:'need_verifycode'})
      return Response.json({status:'confirmed',baseurl:origin,ilink_user_id:account,ilink_bot_id:bot,bot_token:'local-test-only'})
    }
    assert.equal(headers.get('authorization'),'Bearer local-test-only')
    if(path.pathname.endsWith('/getupdates')){
      cursors.push(body.get_updates_buf)
      while(!batches.length)await delay(10,undefined,{signal:opts?.signal??undefined})
      return new Response(batches.shift())
    }
    assert.equal(body.msg.to_user_id,account)
    assert.equal(body.msg.context_token,'local-context')
    sent.push(body.msg.item_list[0].text_item.text)
    return Response.json({})
  }
  let stop=attach(hub,transport)
  t.after(async()=>{stop();store.close();await rm(data,{recursive:true,force:true})})
  const call=async(p:string,body={},login='owner')=>route({hub,store,login,method:p==='status'?'GET':'POST',
    url:new URL('http://local/api/im/'+p),data,body} as Request) as any
  hub.connect({id:'n',name:'test',online:true,folders:[data],platform:'test',drivers:[{id:'native',label:'native'}]},
    {deliver:p=>{if(p.type==='job')jobs.push(p.job)},close(){}})
  const make=(name:string)=>{
    const p=hub.project({name,node:'n',driver:'native',cwd:data})
    return hub.topic({project:p.id,name,settings:{mode:'turbo'}})
  }
  const a=make('项目甲'),b=make('项目乙')
  assert.equal((await call('weixin/start')).qr,'qr')
  await assert.rejects(call('weixin/poll',{},'other'))
  assert.equal((await call('weixin/poll')).state,'pin')
  assert.equal((await call('weixin/poll',{pin:'111111'})).state,'connected')
  const first=dataFor('18446744073709551614','初始请求')
  replies({...first,from_user_id:'stranger',context_token:'ignored'},first,first)
  await until(()=>sent.length===1)
  assert.equal(jobs.length,0)
  const select=(name:string)=>sent.at(-1)!.split('\n').find(x=>x.includes(name))![0]
  replies(dataFor('18446744073709551615',select(a.name)))
  await until(()=>jobs.length===1)
  const binding=store.listImBindings<Binding>(a.id)[0]!
  const notice=alert(hub,{binding:binding.id,id:'fixed',project:a.project,topic:a.id,text:'甲报警'})
  replies(dataFor('3','固定当前项目'),dataFor('4','我想换个项目'),dataFor('5','解绑'),dataFor('6','我想换个项目'))
  await until(()=>sent.at(-1)?.includes('回复序号')===true)
  replies(dataFor('7',select(b.name)),dataFor('8','第二个话题'),dataFor('9','反馈 '+notice.code+' 延迟回复'),
    {...first,message_id:'10',item_list:[...first.item_list,{type:2}]})
  await until(()=>jobs.length===3)
  assert.deepEqual(jobs.map(j=>j.topic.id),[a.id,b.id,a.id])
  for(const j of jobs){
    if(j.command.op!=='send')assert.fail()
    assert.deepEqual(j.command.input.settings,{mode:'turbo'})
    const id=j.command.input.id
    hub.record(j.topic.id,{type:'answer',id,text:'确认'+j.topic.name})
    hub.record(j.topic.id,{type:'end',id,state:'completed'})
  }
  await until(()=>sent.filter(s=>s.startsWith('确认')).length===3)
  assert.ok(sent.some(s=>s.includes('目前支持文字')))
  stop();stop=attach(hub,transport)
  await until(()=>cursors.at(-1)==='cursor4')
  replies(first,dataFor('11','继续'))
  await until(()=>jobs.length===4)
  assert.equal(jobs[3].topic.id,b.id)
  const visible=JSON.stringify([await call('status'),store.db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'events_fts%'").all().map((t:any)=>store.db.prepare('SELECT * FROM "'+t.name+'"').all())])
  for(const privateValue of ['ticket-private','local-context','local-test-only','cursor4',account,bot])assert.ok(!visible.includes(privateValue))
  batches.push(JSON.stringify({ret:-14}))
  await until(()=>cursors.length>=7)
  await delay(40)
  assert.equal((await call('status')).personal.status,'expired')
  await call('weixin/disconnect')
  assert.equal((await call('status')).personal.status,'offline')
})
