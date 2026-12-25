import {test} from 'node:test'
import assert from 'node:assert/strict'
import type {Emit} from '../native.ts'
import {rig,until} from './rig.ts'
import {busy,route} from '../maintenance.ts'
test('maintenance excludes independent native owners, gates new writes atomically and preserves pending receipts',async t=>{
  let finish:(()=>void)|undefined,notify:Emit=()=>{}
  const r=await rig([{label:'app',id:'tool',command:'lab',open:async(_,emit)=>{
    notify=emit
    return {async send({id}){
      emit({id,type:'start',turn:id})
      finish=()=>emit({id,type:'end',turn:id,state:'completed'})
    },async close(){}}
  }}],undefined,{routes:[route]})
  t.after(()=>r.close())
  const topic=await r.create('test')
  r.host.store.put('receipt','old',{id:'old',topic:topic.id,state:'unconfirmed'},topic.id)
  await r.send(topic,'first')
  await until(()=>finish)
  const drain=()=>r.api('maintenance',{action:'drain'})
  await assert.rejects(drain())
  finish!()
  await until(()=>busy(r.host.hub).active===0)
  notify({type:'start',id:'external',turn:'native'})
  await until(async()=>(await r.entries(topic)).some(e=>e.id==='external'))
  const competing=await Promise.allSettled([drain(),r.send(topic,'competing')])
  assert.equal(competing.filter(x=>x.status==='fulfilled').length,1)
  if(competing[1].status==='fulfilled'){
    notify({type:'end',id:'external',turn:'native'})
    await until(async()=>(await r.entries(topic)).filter(e=>e.type==='start').length===3)
    finish!()
    await until(()=>busy(r.host.hub).active===0)
    await drain()
  }
  await assert.rejects(r.send(topic,'must be rejected'))
  assert.equal(r.host.store.need<{state:string}>('receipt','old').state,'unconfirmed')
  await r.api('maintenance',{action:'resume'})
  await r.send(topic,'resumed')
  assert.equal((await r.entries(topic)).at(-1)?.text==='must be rejected',false)
})
