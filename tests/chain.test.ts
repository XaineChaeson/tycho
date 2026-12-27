import { test } from 'node:test'
import assert from 'node:assert/strict'
import {fixture} from './codex-provider.ts'
import {open} from '../src/drivers/codex.ts'
import {rig,until} from './rig.ts'
import type {State} from '../src/contracts/api.ts'
test('native turn → browser stream, same-directory parallel submission and continuation',
 {skip:!process.env.TYCHO_TEST_CODEX,timeout:60000},async()=>{
  const f=await fixture(process.env.TYCHO_TEST_CODEX)
  const {cwd,command,env}=f.config
  const r=await rig([{id:'c',label:'Codex',command,env,open}],cwd)
  const gate=f.hold(1)
  const abort=new AbortController()
  try{
    const a=await r.create('交接核对'),b=await r.create('交接回执')
    const stream=await fetch(r.base+'/api/stream?after='+r.host.hub.seq,{headers:{cookie:r.cookie},signal:abort.signal})
    let events=''
    const read=stream.body!.pipeTo(new WritableStream({write(chunk){events+=Buffer.from(chunk).toString()}}),{signal:abort.signal}).catch(()=>{})
    const first=await r.send(a,'check1')
    await until(()=>events.includes('"type":"progress"'),15000)
    await r.send(b,'receipt1')
    const receipt=await r.done(b,1)
    assert.ok(receipt.some(e=>e.type==='answer'&&e.text?.includes('第 2 轮')))
    assert.ok(!(await r.entries(a)).some(e=>e.type==='end'))
    const second=await r.send(a,'check2')
    await r.send(a,'check1',first.id)
    await until(async()=>(await r.entries(a)).find(e=>e.type==='ack'&&e.id===second.id))
    gate()
    const check=await r.done(a,2)
    assert.deepEqual(check.filter(e=>e.type==='user').map(e=>e.text),['check1','check2'])
    assert.equal(check.filter(e=>e.type==='answer').length,2)
    assert.equal(f.calls.length,3)
    const threads=(await r.api<State>('state')).topics.map(v=>v.thread)
    assert.ok(threads.every(Boolean)&&threads[0]!==threads[1])
    await until(()=>events.includes('"type":"end"'))
    abort.abort()
    await read
  }finally{gate();abort.abort();await r.close();await f.close()}
})
