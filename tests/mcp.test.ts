import {test} from 'node:test'
import {strict as assert} from 'node:assert'
import {spawn} from 'node:child_process'
import {once} from 'node:events'
import {join} from 'node:path'
import {rig} from './rig.ts'
import {route as proposals} from '../src/modules/proposals.ts'
import {route,publicRoute} from '../src/modules/mcp.ts'

test('external stdio calls scoped work tools and revocation takes effect',async t=>{
  const r=await rig([],undefined,{routes:[route,proposals],publicRoute})
  t.after(()=>r.close())
  const a=await r.api('project',{name:'一',mcp:true})
  const b=await r.api('project',{name:'二',mcp:true})
  const token=async(project:string)=>(await r.api('mcp',{project})).secret
  const first=await token(a.id),second=await token(b.id)
  async function call(grant:string,name:string,args:unknown){
    const child=spawn(process.execPath,[join(import.meta.dirname,'../src/modules/mcp-client.ts')],{
      env:{TYCHO_MCP_URL:r.base,TYCHO_MCP_GRANT:grant,SystemRoot:process.env.SystemRoot},windowsHide:true})
    let out=''
    child.stdout.on('data',d=>out+=String(d))
    child.stdin.end(JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}})+'\n')
    await once(child,'close')
    const {result,error}=JSON.parse(out)
    if(result?.isError||error)throw Error('not available')
    return JSON.parse(result.content[0].text)
  }
  const w=await call(first,'create_work',{name:'一个要求',text:'原始要求'})
  await assert.rejects(call(second,'get_work',{work_id:w.id}))
  await call(first,'correct_request',{work_id:w.id,ref:w.notes[0].id,text:'更正要求'})
  const read=await call(first,'get_work',{work_id:w.id})
  assert.deepEqual(read.effective.map((item:any)=>item.text),['更正要求'])
  const propose=(key:string)=>call(first,'propose_config_change',{action_id:'project.meta.update',reason:'调整名称',params:{name:'新名称'},idempotency_key:key})
  const {id}=await propose('one')
  assert.equal((await propose('one')).id,id)
  assert.deepEqual(await call(second,'list_config_proposals',{}),[])
  assert.equal((await r.api('state')).projects[0].name,'一')
  const apply=(id:string)=>r.api('proposals',{id,decision:'apply'})
  await r.api('project',{id:a.id,name:'更正'})
  await assert.rejects(apply(id))
  const fresh=await propose('two')
  await apply(fresh.id)
  assert.equal((await r.api('state')).projects.find((p:any)=>p.id===a.id).name,'新名称')
  await assert.rejects(apply(fresh.id))
  const stale=await propose('three')
  await r.api('mcp',{project:a.id,revoke:true})
  await assert.rejects(apply(stale.id))
  await assert.rejects(call(first,'get_work',{work_id:w.id}))
  assert.equal((await call(second,'list_work',{})).length,0)
})
