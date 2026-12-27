import test from 'node:test'
import assert from 'node:assert/strict'
import type { Open } from '../src/contracts/native.ts'
import type {Work,Rule,Fire} from '../src/modules/work.ts'
import {attach,route,tick,effective} from '../src/modules/work.ts'
import {rig,until} from './rig.ts'

test('timers share a directory, only conversation resumes the original turn, no duplicate fire',async t=>{
  const complete=new Map<string,()=>void>()
  const open:Open=async(_,emit)=>({
    async send({id,text}){
      emit({type:'ack',id})
      emit({type:'start',turn:id,id})
      const done=()=>{
        emit({type:'answer',turn:id,id,text})
        emit({type:'end',turn:id,id,state:'completed'})
      }
      if(text==='foreground'||text==='background')complete.set(text,done)
      else done()
    },async close(){}
  })
  const r=await rig([{id:'a',command:'a',label:'Test',open}],undefined,{routes:[route]})
  const stop=attach(r.host.hub)
  t.after(async()=>{stop();await r.close()})
  const a=await r.create('交接核对'),b=await r.create('交接回执')
  const project=a.project,topic=a.id
  const work=(action:string,extra={})=>r.api<Work>('work',{action,project,...extra})
  const w=await work('create',{name:'任务',topic,text:'旧要求'})
  const updated=await work('revision',{id:w.id,ref:w.notes[0].id,text:'新要求'})
  assert.equal(effective(updated)[0].text,'新要求')
  await assert.rejects(work('withdraw',{id:w.id,ref:w.notes[0].id}))
  const now=Date.now()+60000
  const create=(mode:string,text:string)=>r.api<Rule>('schedule',{mode,project,text,work:w.id,next:now,title:mode})
  const independent=await create('independent','background')
  const conversation=await create('conversation','continue')
  const follow=await create('work','follow')
  await r.send(a,'foreground')
  await until(()=>complete.has('foreground'))
  const fires=()=>r.host.store.listFires<Fire>(project)
  tick(r.host.hub,now)
  tick(r.host.hub,now)
  await until(()=>complete.has('background'))
  await r.send(b,'separate')
  await r.done(b,1)
  const one=(rule:Rule)=>fires().find(f=>f.rule===rule.id)!
  await until(()=>one(follow).status==='completed')
  assert.match(one(follow).result!,/新要求/)
  assert.ok(!one(follow).result!.includes('旧要求'))
  assert.equal(one(conversation).topic,a.id)
  assert.equal(one(conversation).status,'pending')
  assert.equal(one(independent).status,'start')
  complete.get('foreground')!()
  await until(()=>one(conversation).status==='completed')
  complete.get('background')!()
  await until(()=>one(independent).status==='completed')
  assert.equal(fires().length,3)
  assert.equal(new Set(fires().map(f=>f.topic)).size,3)
  const task=await create('work','do not deliver')
  await work('complete',{id:w.id})
  tick(r.host.hub,now)
  assert.equal(fires().length,3)
  assert.ok(r.host.store.needRule<Rule>(task.id).error)
})
