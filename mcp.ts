import {createHash,randomBytes} from 'node:crypto'
import type {Route,Request} from './server.ts'
import {content} from './server.ts'
import type {Topic,Project} from './api.ts'
import {changeWork,effective,type Work} from './work.ts'
import {ensure,Fault,required,uid} from './store.ts'
import * as proposals from './proposals.ts'
import * as operations from './operations/index.ts'
import * as wiki from './wiki/index.ts'

const changes:Record<string,string>={create_work:'create',claim_work:'claim',release_work:'release',
  record_progress:'progress',report_work:'report',append_request:'request',correct_request:'revision',withdraw_request:'withdraw'}
const descriptors:Record<string,string>={
  project_context:'查看项目近况、工作记录与关联话题。',workspace_status:'查看本项目已登记的执行范围。',
  list_work:'列出项目工作。',get_work:'核对有效要求、补充、更正、进度和报告。',
  create_work:'用户明确另开工作时创建，提供 name、text。不会启动模型。',
  claim_work:'接手工作。',release_work:'交还工作。',record_progress:'记录当前进度。',report_work:'保留报告和依据。',
  append_request:'记录用户明确补充的要求。',correct_request:'更正指定原始消息。',withdraw_request:'按用户指令撤回指定原文。',
  list_contacts:'列出允许联系的项目。',send_mail:'向授权的协作项目寄送工作信息，不会自动执行。',list_mail:'列出收到的协作信息。'
}
const tools=[...Object.entries(descriptors).map(([name,description])=>{
  const fields=changes[name]?[...(name==='create_work'?['name']:['work_id']),
    ...(['revision','withdraw'].includes(changes[name])?['ref']:[]),
    ...(['claim','release','withdraw'].includes(changes[name])?[]:['text'])]:
    name==='send_mail'?['target','text']:name==='get_work'?['work_id']:[]
  return {name,description,inputSchema:{type:'object',properties:Object.fromEntries(fields.map(k=>[k,{type:'string'}])),required:fields,additionalProperties:false}}
}),...wiki.tools,...operations.tools,...proposals.tools]
const fingerprint=(secret:string)=>createHash('sha256').update(secret).digest('hex')
function scope(r:Request){
  const auth=r.req.headers.authorization||''
  const key=fingerprint(auth.startsWith('Bearer ')?auth.slice(7):'')
  const token=r.store.get<{topic?:string,project?:string,node?:string,actor?:string}>('scope',key)
  ensure(token,'未登记的项目连接',401)
  const topic=token.topic?r.store.need<Topic>('topic',token.topic):undefined
  const p=r.store.need<Project>('project',required(topic?.project??token.project))
  ensure(p.mcp&&!p.archived&&(!topic||!topic.archived&&topic.node===token.node),'项目已停止共享',403)
  if(token.node)r.hub.allowed(p,token.node)
  return {project:p,topic,key,actor:token.actor??'topic:'+topic?.id}
}
async function call(r:Request,name:string,a:any){
  const {store,hub}=r
  const {project:p,topic,actor,key}=scope(r)
  if(proposals.tools.some(t=>t.name===name))return proposals.tool(hub,p,actor,key,name,a)
  const works=()=>store.list<Work>('work',p.id).reverse()
  const summary=(w:Work)=>({id:w.id,name:w.name,state:w.state,at:w.at,holder:w.holder,version:w.version})
  if(operations.tools.some(t=>t.name===name))return operations.tool(hub,p.id,name,a,{actor,node:topic?.node,topic:topic?.id})
  if(wiki.tools.some(t=>t.name===name))return wiki.tool(hub,p.id,name,a)
  if(name==='project_context')return {project:{id:p.id,name:p.name,note:p.note},topic:topic?.id,work:works().slice(0,12).map(summary)}
  if(name==='workspace_status')return {project:p.name,folder:topic?.cwd??p.cwd,machine:topic?.node??p.node,driver:topic?.driver??p.driver}
  if(name==='list_work')return works().map(summary)
  if(name==='get_work'){
    const w=store.need<Work>('work',required(a.work_id))
    ensure(w.project===p.id,'工作不在本项目内',403)
    return {...w,effective:effective(w)}
  }
  if(Object.hasOwn(changes,name)){
    return changeWork(hub,p.id,{action:changes[name],id:name==='create_work'?undefined:required(a.work_id),name:a.name,
      topic:topic?.id,ref:a.ref,text:a.text},actor)
  }
  if(name==='list_contacts')return store.list<Project>('project').filter(x=>!x.archived&&p.contacts?.includes(x.id)).map(({id,name})=>({id,name}))
  if(name==='list_mail')return store.list('mail',p.id)
  if(name==='send_mail'){
    const target=store.need<Project>('project',required(a.target))
    ensure(!target.archived&&p.contacts?.includes(target.id),'没有此联系对象',403)
    const id=uid()
    store.put('mail',id,{id,from:p.id,to:target.id,text:required(a.text,'内容',8192),at:Date.now()},target.id)
    hub.changed()
    return {id}
  }
  throw new Fault('未知工具',404)
}
export const publicRoute:Route=async r=>{
  if(r.url.pathname!=='/mcp')return
  ensure(r.method==='POST','请使用 MCP 请求',405)
  scope(r)
  const message=JSON.parse((await content(r.req,1024*1024)).toString())
  const {id,method,params}=message
  const reply=(result:unknown)=>({id,jsonrpc:'2.0',result})
  if(method==='initialize')return reply({protocolVersion:params?.protocolVersion||'2025-06-18',capabilities:{tools:{}},serverInfo:{name:'tycho',version:'3.0.0-dev'}})
  if(method==='ping')return reply({})
  if(String(method).startsWith('notifications/')){r.res.writeHead(202).end();return}
  if(method==='tools/list')return reply({tools})
  if(method!=='tools/call')return {id,jsonrpc:'2.0',error:{code:-32601,message:'Method not found'}}
  try{
    const result=await call(r,required(params?.name),params.arguments??{})
    return reply({content:[{type:'text',text:JSON.stringify(result)}]})
  }catch(e){return reply({isError:true,content:[{type:'text',text:e instanceof Fault?e.message:'工具请求未完成'}]})}
}
export const route:Route=({store,method,url,body})=>{
  if(url.pathname!=='/api/mcp'||method!=='POST')return
  const p=store.need<Project>('project',required(body.project))
  if(body.revoke){
    store.db.prepare("DELETE FROM record WHERE kind='scope' AND scope=?").run(p.id)
    return {ok:true}
  }
  ensure(p.mcp&&!p.archived,'请先启用此项目的 MCP')
  const secret=randomBytes(32).toString('hex')
  store.put('scope',fingerprint(secret),{project:p.id,actor:'mcp:'+uid()},p.id)
  return {secret}
}
