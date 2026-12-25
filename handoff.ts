import type {Topic,Project,Machine} from './api.ts'
import type {Snapshot} from './transfer/index.ts'
import {ensure,required} from './store.ts'
import type {Route} from './server.ts'

type Handoff={snapshot:Snapshot,scope:string,expires:number,owner:string}
const stamp=(t:Topic)=>JSON.stringify([t.id,t.node,t.driver,t.cwd,t.thread,t.project])
export const route:Route=async({store,login,method,body,url,hub})=>{
  if(!['/api/activity','/api/capture','/api/prepare'].includes(url.pathname))return
  const key=required(method==='GET'?url.searchParams.get('topic'):body.topic)
  const read=()=>store.need<Topic>('topic',key)
  const t=read()
  const project=store.need<Project>('project',t.project)
  hub.allowed(project,t.node)
  if(url.pathname==='/api/activity')return hub.query(t.node,'activity',JSON.stringify({cwd:t.cwd}))
  ensure(method==='POST','请确认操作',405)
  if(url.pathname==='/api/capture'){
    const files:string[]=body.files||[]
    ensure(Array.isArray(files)&&files.every(x=>typeof x==='string'),'请选择文件')
    const snapshot:Snapshot=await hub.query(t.node,'capture',JSON.stringify({cwd:t.cwd,files}))
    ensure(stamp(read())===stamp(t),'源话题已更改',409)
    store.put<Handoff>('capture',JSON.stringify([key,snapshot.id]),{snapshot,scope:stamp(t),owner:login,expires:Date.now()+15*60000})
    return {id:snapshot.id,manifest:snapshot.manifest}
  }
  const node=required(body.node),driver=required(body.driver),cwd=required(body.cwd),id=required(body.id)
  const record=JSON.stringify([key,id])
  const saved=store.need<Handoff>('capture',record)
  ensure(saved.owner===login&&saved.scope===stamp(t)&&saved.expires>Date.now(),'请先重新预览本次移交',409)
  ensure(node!==t.node,'跨机移交需要另一台已登记机器')
  const machine=store.need<Machine>('machine',node)
  hub.allowed(project,node)
  ensure(machine.folders.includes(cwd)&&machine.drivers.some(d=>d.id===driver),'目标环境已变化')
  ensure(hub.live.has(node),'目标节点离线')
  store.remove('capture',record)
  store.put('transfer',record,{id,topic:key,node,cwd,state:'unconfirmed'},t.project)
  const result=await hub.query(node,'prepare',JSON.stringify({cwd,snapshot:saved.snapshot,id}))
  ensure(result.id===id&&typeof result.path==='string','节点未确认相同副本',409)
  return store.write(()=>{
    ensure(stamp(read())===stamp(t),'源话题已更改',409)
    const current=store.need<Machine>('machine',node)
    if(!current.folders.includes(result.path))current.folders.push(result.path)
    store.put('machine',node,current)
    const next=hub.topic({project:t.project,from:t.id,node,cwd:result.path,driver,name:t.name+' · 副本',settings:{}})
    store.put('transfer',record,{id,topic:key,node,cwd,state:'verified',target:next.id},t.project)
    hub.record(next.id,{type:'status',state:'ready',text:'已接收工作区副本。原始话题和原生会话仍保留在原处。'})
    return next
  })
}
