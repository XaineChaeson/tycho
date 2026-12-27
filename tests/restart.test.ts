import test from 'node:test'
import assert from 'node:assert/strict'
import {writeFile} from 'node:fs/promises'
import {join,dirname} from 'node:path'
import {once} from 'node:events'
import {fork,type ChildProcess} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {fixture} from './codex-provider.ts'
import {until} from './rig.ts'
import type {Entry,State} from '../src/contracts/api.ts'

test('separate host and node processes resume an existing thread after both have stopped',
{skip:!process.env.TYCHO_TEST_CODEX,timeout:60000},async()=>{
  const f=await fixture(process.env.TYCHO_TEST_CODEX)
  const {cwd,command,env}=f.config
  const root=dirname(cwd)
  const secret=randomUUID(),machine=randomUUID()
  const children=new Set<ChildProcess>()
  async function launch(kind:string,config:object){
    const file=join(root,kind+'.json')
    await writeFile(file,JSON.stringify(config))
    const p=fork(join(import.meta.dirname,'../main.ts'),[kind,file],{silent:true,env})
    children.add(p)
    p.stderr?.on('data',chunk=>console.error(String(chunk).slice(-500)))
    return p
  }
  async function stop(){
    for(const child of [...children].reverse()){
      if(child.connected){
        const ended=once(child,'exit')
        child.disconnect()
        await ended
      }
      children.delete(child)
    }
  }
  let cookie='',base=''
  async function api(path:string,data?:object){
    const res=await fetch(base+'/api/'+path,{method:data?'POST':'GET',
      headers:{cookie,'x-tycho':'1'},body:data?JSON.stringify(data):undefined})
    assert.ok(res.ok,String(res.status)+' '+path)
    if(path==='login')cookie=res.headers.get('set-cookie')!.split(';')[0]
    return await res.json() as any
  }
  async function start(){
    const host=await launch('host',{data:join(root,'host'),secret,nodes:{local:machine}})
    base=String((await once(host.stdout!,'data'))[0]).trim()
    if(!cookie)await api('login',{secret})
    await launch('node',{url:base,data:join(root,'worker'),secret:machine,id:'local',name:'测试机',folders:[cwd],
      drivers:[{id:'test',adapter:'codex',command,label:'测试工具'}]})
    await until(async()=>((await api('state')) as State).nodes.some(n=>n.online))
  }
  try{
    await start()
    const p=await api('project',{name:'测试',node:'local',driver:'test',cwd})
    const topic=(await api('topic',{project:p.id})).id
    const first={id:randomUUID(),text:'第一轮',topic}
    const done=async(n:number)=>until(async()=>{
      const entries:Entry[]=await api('entries?topic='+topic)
      if(entries.some(e=>e.type==='error'))throw Error(entries.find(e=>e.type==='error')!.text)
      return entries.filter(e=>e.type==='end'&&e.state==='completed').length>=n?entries:null
    })
    await api('send',first)
    await done(1)
    const thread=(await api('state')).topics[0].thread
    assert.ok(thread)
    await stop()
    await start()
    await api('send',first)
    await api('send',{topic,id:randomUUID(),text:'第二轮'})
    const rows=await done(2)
    assert.equal((await api('state')).topics[0].thread,thread)
    assert.equal(f.calls.length,2)
    assert.deepEqual(rows.filter(e=>e.type==='user').map(e=>e.text),['第一轮','第二轮'])
    assert.equal(rows.filter(e=>e.type==='answer').length,2)
  }finally{await stop();await f.close()}
})
