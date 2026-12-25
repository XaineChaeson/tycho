import test from 'node:test'
import assert from 'node:assert/strict'
import { open } from '../src/drivers/claude.ts'
import type { NativeEvent } from '../src/contracts/native.ts'

const fake=String.raw`
const send=value=>console.log(JSON.stringify(value))
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
 const m=JSON.parse(line)
 if(m.type==='control_request')send({type:'control_response',response:{request_id:m.request_id,subtype:'success',response:{models:[]}}})
 if(m.type==='user'){
   send({type:'system',subtype:'init',session_id:'same'})
   send({type:'control_request',request_id:'reusable',request:{subtype:'can_use_tool',tool_name:'AskUserQuestion',
     tool_use_id:'tool',input:{questions:[{id:'Q1',question:'Options',multiSelect:true}]}}})
 }
 if(m.type==='control_response'){
   const data=m.response.response
   send({type:'result',session_id:'same',subtype:'success',result:data.updatedInput?.answers.Options??data.behavior})
 }
})
`
test('Claude delivers questions once and maps native multi-select labels',async t=>{
  const records:NativeEvent[]=[]
  let answer=Promise.withResolvers<string>()
  const native=await open({command:process.execPath,args:['-e',fake,'--'],cwd:process.cwd(),signal:AbortSignal.timeout(7000)},e=>{
    records.push(e)
    if(e.type==='request')answer.resolve(e.request!)
  })
  t.after(()=>native.close())
  const first=native.send({text:'choose',id:'one'}),request=await answer.promise
  await native.respond!(request,'answer',{Q1:['a','b']})
  await first
  answer=Promise.withResolvers()
  const second=native.send({text:'again',id:'two'}),renewed=await answer.promise
  assert.notEqual(renewed,request)
  await assert.rejects(native.respond!(request,'deny'))
  await native.respond!(renewed,'deny')
  await second
  assert.deepEqual(records.filter(e=>e.type==='answer').map(e=>e.text),['a, b','deny'])
  assert.equal(records.filter(e=>e.type==='resolved').length,2)
})
