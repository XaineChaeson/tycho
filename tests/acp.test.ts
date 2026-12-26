import test from 'node:test'
import assert from 'node:assert/strict'
import { openACP, resolveAcpReadOnlyMode } from '../src/drivers/acp.ts'
import type { NativeEvent } from '../src/contracts/native.ts'

const fake=String.raw`
const send=v=>console.log(JSON.stringify({jsonrpc:'2.0',...v}))
const levels=['high','xhigh','medium','low'].map(value=>({value}))
const configOptions=[{id:'thought_level',options:levels,currentValue:'low'}]
let active,answer,external=67
const update=(kind,rest)=>send({method:'session/update',params:{sessionId:'original',update:{sessionUpdate:kind,...rest}}})
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
  const {id,method,params:p,result}=JSON.parse(line)
  if(method==='initialize')send({id,result:{agentCapabilities:{sessionCapabilities:{resume:{}}}}})
  if(method==='session/resume'){
    if(p.sessionId!=='original'||p.mcpServers[0].env[0].name!=='MODE')process.exit(5)
    send({id,result:{configOptions}})
  }
  if(method==='session/set_config_option'){
    if(p.configId!=='thought_level')process.exit(7)
    configOptions[0].currentValue=p.value
    send({id,result:{configOptions}})
  }
  if(method==='session/cancel')send({id:active,result:{stopReason:'cancelled'}})
  if(method==='session/prompt'){
    active=id
    update('tool_call',{toolCallId:'call',title:'native request',rawInput:{title:'detail'}})
    send({id:external,method:'session/request_permission',params:{sessionId:'original',
      toolCall:{toolCallId:'call'},options:[{optionId:'review',name:'Review'},{optionId:'no',name:'Deny'}]}})
  }
  if(result&&id===external){
    update('agent_message_chunk',{content:{type:'text',text:result.outcome.optionId+'/'+configOptions[0].currentValue+'/'+process.argv[1]}})
    send({id:active,result:{stopReason:'end_turn'}})
  }
})
`
test('ACP preserves native choices, orders effort, resumes original and expires requests on cancellation',async t=>{
  const events:NativeEvent[]=[]
  let next=Promise.withResolvers<NativeEvent>()
  const session=await openACP({command:process.execPath,cwd:process.cwd(),signal:AbortSignal.timeout(7000),
    thread:'original',mcp:[{name:'test',command:'stub',args:[],env:{MODE:'mock'}}]},e=>{
      events.push(e)
      if(e.type==='request')next.resolve(e)
    },[{id:'turbo',label:'Turbo'}],mode=>({args:['-e',fake,'--',mode||'native']}))
  t.after(()=>session.close())
  const effort=events.find(e=>e.type==='controls')?.controls?.find(c=>c.id==='effort')
  assert.deepEqual(effort?.options.map(o=>o.id),['low','medium','high','xhigh'])
  for(const mode of ['turbo','']){
    next=Promise.withResolvers()
    const work=session.send({id:'q'+mode,text:'x',settings:{mode,effort:'medium'}})
    const request=await next.promise
    assert.equal((request.detail as any).input.title,'detail')
    await assert.rejects(session.respond(request.request!,'other'))
    if(mode)await session.respond(request.request!,'no')
    else await session.cancel()
    await work
    await assert.rejects(session.respond(request.request!,'review'))
  }
  assert.equal(events.find(e=>e.type==='answer')?.text,'no/medium/turbo')
  assert.deepEqual(events.filter(e=>e.type==='end').map(e=>e.state),['completed','cancelled'])
  assert.deepEqual(events.filter(e=>e.type==='ack').map(e=>e.id),['qturbo','q'])

  // Neutral readOnly schedule works cleanly even when ACP server exposes no mode control,
  // and resolveAcpReadOnlyMode picks read-only -> plan -> default -> undefined cleanly.
  assert.equal(resolveAcpReadOnlyMode([{id:'default',label:'D'},{id:'plan',label:'P'},{id:'accept-edits',label:'A'}]),'plan')
  assert.equal(resolveAcpReadOnlyMode([{id:'default',label:'D'},{id:'accept-edits',label:'A'}]),'default')
  assert.equal(resolveAcpReadOnlyMode([{id:'read-only',label:'R'},{id:'plan',label:'P'}]),'read-only')
  assert.equal(resolveAcpReadOnlyMode([]),undefined)
  await session.configure({readOnly:'true',schedule:'true',effort:'low'})
})
