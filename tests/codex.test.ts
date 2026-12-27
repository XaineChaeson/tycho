import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { setTimeout as sleep } from 'node:timers/promises'
import { randomUUID } from 'node:crypto'
import type { NativeEvent } from '../src/contracts/native.ts'
import { open } from '../src/drivers/codex.ts'
import { connect } from '../src/drivers/codex-rpc.ts'
import { requests } from '../src/drivers/codex-controls.ts'
import { fixture } from './codex-provider.ts'
import { until as waitFor } from './rig.ts'

test('approval choices and questionnaire replies stay bound to the native request',async()=>{
  const history:NativeEvent[]=[], replies:unknown[]=[]
  const {request,respond,forget}=requests(e=>history.push(e),r=>replies.push(r))
  const p={reason:'Read file',command:'cat test.md',availableDecisions:['accept','decline']}
  request('item/commandExecution/requestApproval',p,42)
  const key=history.at(-1)!.request!
  await assert.rejects(respond(key,'acceptForSession'))
  assert.equal(replies.length,0)
  await respond(key,'accept')
  await assert.rejects(respond(key,'accept'))
  request('item/tool/requestUserInput',{questions:[{id:'q',question:'Choose a city'}]},7)
  await respond(history.at(-1)!.request!,'submit',{q:'Tokyo'})
  request('item/fileChange/requestApproval',{},8)
  const expired=history.at(-1)!.request!
  forget(8)
  await assert.rejects(respond(expired,'accept'))
  assert.deepEqual(replies,[
    {id:42,result:{decision:'accept'}},
    {id:7,result:{answers:{q:{answers:['Tokyo']}}}},
  ])
})

const command=process.env.TYCHO_CODEX_TEST_BIN
test('real app-server: resume, observe, enqueue into the original writer, confirm once, and resume after release',
  {skip:!command,timeout:45_000},async()=>{
  const f=await fixture(command)
  const events:NativeEvent[]=[]
  const receives=(e:NativeEvent)=>events.push(e)
  async function until(predicate:()=>boolean) {
    for(let i=0;i<160;i++){
      if(predicate())return
      await sleep(50)
    }
    assert.fail('Missing event, saw '+events.map(e=>e.type+':'+(e.state??'')).join(' '))
  }
  const live:Array<{close:()=>Promise<void>}>=[]
  try{
    const one={id:randomUUID(),text:'first'},two={id:randomUUID(),text:'next'}
    const app=await open(f.config,receives)
    live.push(app)
    const threadId=events.find(e=>e.type==='thread')!.thread!
    assert.ok(threadId)
    const resume={...f.config,thread:threadId}
    await app.send(one)
    await until(()=>events.some(e=>e.type==='end'&&e.id===one.id))
    assert.ok(events.some(e=>e.type==='delta'&&e.id===one.id))
    await app.close()
    const desktop=await connect(f.config,()=>{},()=>{})
    live.push(desktop)
    await desktop.call('thread/resume',{threadId})
    const release=f.hold(2)
    await desktop.call('turn/start',{threadId,input:[{type:'text',text:'desktop',text_elements:[]}]})
    await until(()=>f.calls.length===2)
    events.length=0
    const other=await open(resume,receives)
    live.push(other)
    await until(()=>events.some(e=>e.type==='progress'&&e.text?.includes('2')))
    assert.equal(events.filter(e=>e.type==='end').length,1,'do not fold the writer’s unfinished second turn')
    await Promise.all([other.send(two),other.send(two)])
    await assert.rejects(other.send({...two,text:'changed'}))
    const {data}=await desktop.call('thread/queue/list',{threadId})
    assert.deepEqual(data.map((r:any)=>r.clientUserMessageId),[two.id])
    assert.equal(f.calls.length,2)
    release()
    await until(()=>events.some(e=>e.type==='end'&&e.id===two.id))
    assert.equal(events.filter(e=>e.type==='user').length,3)
    assert.equal(events.filter(e=>e.type==='end').length,3)
    assert.equal(events.filter(e=>e.type==='answer').length,3)
    assert.ok(f.calls[2].includes('desktop')&&f.calls[2].includes('next'))
    await other.send(two)
    const last={id:randomUUID(),text:'recover'}
    await other.send(last)
    await desktop.close()
    await until(()=>events.some(e=>e.type==='end'&&e.id===last.id))
    assert.equal(f.calls.length,4)
    assert.equal(events.at(-1)?.state,'completed')
    await other.close()
    const reader=await connect(f.config,()=>{},()=>{})
    live.push(reader)
    const {thread}=await reader.call('thread/read',{threadId,includeTurns:true})
    assert.equal(thread.id,threadId)
    assert.deepEqual(thread.turns.map((t:any)=>t.items[0].clientId),[one.id,null,two.id,last.id])
    await assert.rejects(open({...resume,cwd:f.config.env!.CODEX_HOME!},()=>{}))
  }finally{await Promise.all(live.map(c=>c.close()));await f.close()}
})

test('idle writer → explicit native start → no implicit override → resume after release',
  {skip:!command,timeout:30_000},async t=>{
  const f=await fixture(command)
  f.split.add(1)
  const events:NativeEvent[]=[]
  const app=await open(f.config,e=>events.push(e))
  const desktop=await connect(f.config,()=>{},()=>{})
  t.after(async()=>{await Promise.all([desktop.close(),app.close()]);await f.close()})
  const threadId=events.find(e=>e.type==='thread')!.thread!
  const first={id:randomUUID(),text:'initial',settings:{permissions:':read-only',approvalPolicy:'on-request',effort:'medium'}}
  assert.ok(await app.prepare!(first))
  await app.send(first)
  await waitFor(()=>events.some(e=>e.type==='end'&&e.id===first.id))
  assert.equal(events.filter(e=>e.type==='answer').at(-1)?.text,'已完成第 1 轮\n\n补充分段')
  const controls=events.filter(e=>e.type==='controls').at(-1)?.controls
  assert.equal(controls?.find(c=>c.id==='permissions')?.current,':read-only')
  assert.equal(controls?.find(c=>c.id==='effort')?.current,'medium')
  assert.equal(controls?.find(c=>c.id==='approvalPolicy')?.current,'on-request')
  await waitFor(async()=>{
    try{return await desktop.call('thread/resume',{threadId,excludeTurns:true})}
    catch(e){if(!(e as Error).message.includes('active writer'))throw e;await sleep(150)}
  })
  const input={id:randomUUID(),text:'while idle'}
  await app.send(input)
  const list=async()=>(await desktop.call('thread/queue/list',{threadId})).data
  const [item]=await list()
  assert.equal(item.clientUserMessageId,input.id)
  assert.equal(f.calls.length,1)
  await desktop.call('thread/queue/start',{threadId,queuedSubmissionId:item.id})
  await waitFor(()=>events.some(e=>e.type==='end'&&e.id===input.id))
  const third={id:randomUUID(),text:'explicit selection',settings:{effort:'low'}}
  assert.equal(await app.prepare!(third),false)
  assert.equal(events.at(-1)?.state,'wait')
  assert.equal((await list()).length,0)
  await desktop.close()
  await waitFor(()=>events.at(-1)?.state==='queue')
  assert.ok(await app.prepare!(third))
  await app.send(third)
  await waitFor(()=>events.some(e=>e.type==='end'&&e.id===third.id))
  assert.equal(f.calls.length,3)
  assert.equal(JSON.parse(f.calls[2]).reasoning.effort,'low')
})
