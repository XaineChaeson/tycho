import {test} from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {readFile} from 'node:fs/promises'
import type {Open} from '../src/contracts/native.ts'
import {rig,until} from './rig.ts'

test('HTTP → machine → native, independent conversations, reconnect-safe deliveries',async t=>{
  const calls:string[]=[]
  let file=''
  const open:Open=async(_,emit)=>{
    const thread=randomUUID()
    emit({type:'thread',thread})
    let finish:()=>void=()=>{}
    return {
      async send({text,id,files}){
        calls.push(text)
        if(files?.length)file=await readFile(files[0].path,'utf8')
        const turn=randomUUID()
        emit({type:'ack',id})
        emit({type:'start',id,turn})
        emit({type:'progress',id,turn,text:'读取中'})
        finish=()=>{
          emit({type:'answer',id,turn,text:'收到 '+text})
          emit({type:'end',id,turn,state:'completed'})
        }
        if(text==='ask')emit({type:'request',request:'q',turn,options:[{id:'yes',label:'继续'}]})
        else finish()
      },
      async respond(request,choice){
        assert.equal(choice,'yes')
        emit({type:'resolved',request})
        finish()
      },
      async close(){}
    }
  }
  const r=await rig([{id:'lab',command:'lab',label:'Test',open}])
  t.after(()=>r.close())
  const a=await r.create('a'),b=await r.create('b')
  const raw=await fetch(r.base+'/api/state')
  assert.equal(raw.status,401)
  const {id}=await r.send(a,'ask')
  await r.send(a,'ask',id)
  await assert.rejects(r.send(b,'ask',id))
  await until(async()=>(await r.entries(a)).some(e=>e.type==='request'))
  const second=await r.send(a,'waiting')
  const upload=await r.api('upload?project='+b.project+'&name=x.txt',new Blob(['abc']))
  await assert.rejects(r.api('send',{topic:a.id,id:randomUUID(),text:'not mine',files:[upload]}))
  await r.api('send',{topic:b.id,id:randomUUID(),text:'b',files:[upload]})
  await r.done(b,1)
  assert.equal(file,'abc')
  assert.deepEqual(calls,['ask','b'])
  r.node.ws?.terminate()
  await until(()=>r.host.hub.live.size===0)
  const revoked=await r.create('revoked')
  await r.send(revoked,'never deliver')
  await r.api('project',{id:revoked.project,archived:true})
  const offline=await r.send(b,'offline')
  await r.done(b,2)
  assert.equal((await r.entries(revoked)).at(-1)?.state,'failed')
  await Promise.all([r.api('observe',{topic:b.id}),r.api('observe',{topic:b.id})])
  assert.equal(r.node.sessions.size,2)
  await r.send(b,'offline',offline.id)
  await assert.rejects(r.api('respond',{topic:b.id,request:'q',choice:'yes'}))
  await assert.rejects(r.api('respond',{topic:a.id,request:'q',choice:'wrong'}))
  await r.api('respond',{topic:a.id,request:'q',choice:'yes'})
  const result=await r.done(a,2)
  assert.equal(result.find(e=>e.id===second.id&&e.type==='answer')?.text,'收到 waiting')
  assert.deepEqual(calls,['ask','b','offline','waiting'])
  await assert.rejects(r.api('respond',{topic:a.id,request:'q',choice:'yes'}))
})
