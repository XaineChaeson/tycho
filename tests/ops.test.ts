import {test} from 'node:test'
import assert from 'node:assert/strict'
import {join} from 'node:path'
import {randomUUID} from 'node:crypto'
import {mkdir,readFile} from 'node:fs/promises'
import {rig,until} from './rig.ts'
import {AgentNode} from '../src/node/node.ts'
import {route,tool,type Operation} from '../src/modules/operations/index.ts'
import {execute,digest} from '../src/modules/operations/execute.ts'
import * as mcp from '../src/modules/mcp.ts'

test('project MCP request → explicit operator choice → registered node → durable receipt, never replay',async t=>{
  const secret=randomUUID()
  const r=await rig([],undefined,{routes:[route,mcp.route],publicRoute:mcp.publicRoute,nodes:{target:secret}})
  const cwd=join(r.node.config.folders[0],'target')
  await mkdir(cwd)
  const cfg={url:r.base,id:'target',name:'copy',secret,data:join(r.node.config.data,'isolated'),folders:[cwd],drivers:[]}
  const peer=new AgentNode(cfg).start()
  t.after(async()=>{await peer.close();await r.close()})
  const hub=r.host.hub
  await until(()=>hub.live.has('target'))
  const parent=await r.api('project',{name:'Alpha',machines:['local','target']})
  const project=(await r.api('project',{name:'Child',parent:parent.id,mcp:true})).id
  const secretFor=async()=>(await r.api('mcp',{project})).secret
  const token=await secretFor(),other=await secretFor()
  async function call(name:string,args:unknown,grant=token){
    const res=await fetch(r.base+'/mcp',{method:'POST',headers:{authorization:'Bearer '+grant,'Content-Type':'application/json'},
      body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}})})
    const body:any=await res.json()
    if(!res.ok||body.error||body.result?.isError)throw Error(body.result?.content[0]?.text??'unavailable')
    return JSON.parse(body.result.content[0].text)
  }
  const run=(request_id:string,more:object={})=>call('exec_node',{machine_id:'target',cwd,request_id,
    argv:[process.execPath,'-e',"require('node:fs').appendFileSync('proof','x'); process.stdout.write('ok')"],...more})
  const approve=(id:string,decision='approve')=>r.api('operations',{id,decision})
  const proof=()=>readFile(join(cwd,'proof'),'utf8')
  assert.equal((await call('list_machines',{})).length,2)
  await assert.rejects(run('bad',{cwd:join(cwd,'..')}))
  await assert.rejects(run('bad',{command:'ignored'}))
  await assert.rejects(run('bad',{argv:['\u202etest']}))
  await assert.rejects(tool(hub,project,'list_machines',{}, {actor:'spoof'}))
  const {operation_id:id}=await run('first')
  assert.equal((await run('first')).operation_id,id)
  await assert.rejects(run('first',{argv:['different']}))
  const record:Operation=(await r.api('operations'))[0]
  assert.equal(record.state,'pending')
  await assert.rejects(proof())
  await assert.rejects(call('get_node_operation',{operation_id:id},other))
  const approved=await Promise.allSettled([approve(id),approve(id)])
  assert.equal(approved.filter(p=>p.status==='fulfilled').length,1)
  const read=()=>call('get_node_operation',{operation_id:id})
  assert.equal((await read()).stdout,'ok')
  assert.equal((await read()).exit_code,0)
  const packet={id,hash:digest(record.action),action:record.action}
  const reply=await execute(cfg,JSON.stringify(packet))
  assert.equal(reply?.result.stdout,'ok')
  await assert.rejects(execute(cfg,JSON.stringify({...packet,hash:'0'.repeat(64)})))
  hub.store.putOperation({...record,state:'unknown'})
  assert.equal((await read()).state,'completed')
  assert.equal(await proof(),'x')
  const reject=(await run('decline')).operation_id
  await approve(reject,'reject')
  await assert.rejects(approve(reject))
  const stale=(await run('stale')).operation_id
  await r.api('project',{id:parent.id,machines:['local']})
  await assert.rejects(approve(stale))
  await assert.rejects(read())
  await r.api('project',{id:parent.id,machines:['local','target']})
  await r.api('mcp',{project,revoke:true})
  await assert.rejects(approve(stale))
  assert.equal(await proof(),'x')
})