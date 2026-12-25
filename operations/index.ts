import type {Machine,Project,Topic} from '../api.ts'
import type {Route} from '../server.ts'
import type {Hub} from '../hub.ts'
import {required,ensure,uid} from '../store.ts'
import {digest,validate,type Action,type Result} from './execute.ts'

export type Origin={actor:string,node?:string,topic?:string}
export type Operation={
  id:string,project:string,origin:Origin,request_id:string,action:Action,
  state:'pending'|'rejected'|Result['state'],at:number,decided?:number,result?:Result
}
const string={type:'string'}
function schema(properties:Record<string,unknown>,required:string[]=[]){
  return {type:'object',properties,required,additionalProperties:false}
}
export const tools=[
  {name:'list_machines',description:'查看本项目允许的机器、系统用户和工作目录。本机使用原生工具。',inputSchema:schema({})},
  {name:'exec_node',description:'向收件箱提交跨机操作，待主人逐条确认。用 list_machines 的 machine_id 和 cwd。command 或 argv 二选一，勿传凭据。同一操作始终用原 request_id。用 get_node_operation 查收，不要重新提请。',
    inputSchema:schema({machine_id:string,cwd:string,request_id:string,command:string,argv:{type:'array',items:string},stdin:string},['machine_id','cwd','request_id'])},
  {name:'get_node_operation',description:'按原 operation_id 查询跨机操作。省略编号则列出本人近期申请。completed 只表示进程退出，请核对退出码。unknown 禁止重做。',
    inputSchema:schema({operation_id:string})},
]
function projectScope(hub:Hub,id:string,origin:Origin){
  const {store}=hub,p=store.need<Project>('project',id)
  ensure(p.mcp&&!p.archived,'该项目的 MCP 已停用。',403)
  const parent=p.parent?store.need<Project>('project',p.parent):undefined
  const allowed=(node:string)=>[p,parent].every(s=>!s||!s.archived&&(!s.machines?.length||s.machines.includes(node)))
  const valid=store.list<Partial<Origin>>('scope',id).some(t=>t.topic===origin.topic&&t.node===origin.node&&
    (t.actor??'topic:'+t.topic)===origin.actor)
  ensure(valid&&origin.actor,'原项目连接已撤销。',403)
  if(origin.node)ensure(allowed(origin.node),'来源不在当前项目范围。',403)
  if(origin.topic){
    const topic=store.need<Topic>('topic',origin.topic)
    ensure(!topic.archived&&topic.node===origin.node&&topic.project===id,'来源话题已改变。',403)
  }
  return allowed
}
function target(hub:Hub,project:string,origin:Origin,node:string){
  const allowed=projectScope(hub,project,origin)
  ensure(allowed(node)&&node!==origin.node,'仅允许向项目内的其他机器提出申请。',403)
  const m=hub.store.need<Machine>('machine',node)
  ensure(m.user&&hub.live.has(node),'目标不在线或未报告执行用户。',409)
  return {machine_id:m.id,user:m.user,name:m.name,platform:m.platform,folders:m.folders}
}
function save(hub:Hub,op:Operation){
  hub.store.put('operation',op.id,op,op.project)
  hub.changed()
  return op
}
function status(op:Operation){
  return {operation_id:op.id,request_id:op.request_id,machine_id:op.action.machine_id,at:op.at,...op.result,state:op.state}
}
async function dispatch(hub:Hub,op:Operation,read:boolean){
  const {action,id}=op,hash=digest(action)
  if(!read){
    ensure(op.state==='pending'&&op.at>Date.now()-900000,'操作已处理或已过期。',409)
    const current=target(hub,op.project,op.origin,action.machine_id)
    ensure(current.folders.includes(action.cwd)&&action.name===current.name&&action.platform===current.platform&&
      action.user===current.user,'执行环境已变化。',409)
    op.decided=Date.now()
    op.state='running'
    save(hub,op)
  }
  try{
    const value=await hub.query(action.machine_id,'operation',JSON.stringify({id,hash,read,action:read?undefined:action}))
    if(value?.id===id&&value.digest===hash&&['failed','unknown','completed'].includes(value.result?.state)){
      op.state=value.result.state
      op.result=value.result
    }
  }catch{/* A transport failure does not prove the operation failed. */}
  const current=hub.store.need<Operation>('operation',id)
  if(current.state==='completed'||current.state==='failed')return current
  if(op.state==='running')op.state='unknown'
  if(read&&op.state==='unknown')return current
  return save(hub,op)
}
export async function tool(hub:Hub,project:string,name:string,args:any,origin:Origin){
  const allowed=projectScope(hub,project,origin)
  if(name==='list_machines')return hub.store.list<Machine>('machine').filter(m=>allowed(m.id)).map(m=>({
    machine_id:m.id,name:m.name,current:m.id===origin.node,online:hub.live.has(m.id),platform:m.platform,
    user:m.user,folders:m.folders,native_commands:m.drivers.map(d=>d.id)
  }))
  const mine=()=>hub.store.list<Operation>('operation',project).filter(o=>o.origin.actor===origin.actor&&allowed(o.action.machine_id))
  if(name==='get_node_operation'){
    if(!args.operation_id)return mine().slice(-20).reverse().map(o=>status({...o,result:undefined}))
    const op=mine().find(o=>o.id===args.operation_id)
    ensure(op,'没有找到原操作。',404)
    if(op.state==='unknown'||op.state==='running'&&Date.now()-(op.decided??0)>45000){
      const checked=await dispatch(hub,op,true)
      ensure(projectScope(hub,project,origin)(op.action.machine_id),'项目范围已变化。',403)
      return status(checked)
    }
    return status(op)
  }
  ensure(name==='exec_node'&&Object.keys(args).every(k=>['machine_id','cwd','request_id','argv','command','stdin'].includes(k)),'申请参数无效。')
  const {request_id,command,argv,stdin}=args
  ensure(typeof request_id==='string'&&/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}$/.test(request_id),'请提供本次操作的稳定编号。')
  const {folders,...machine}=target(hub,project,origin,required(args.machine_id))
  ensure(folders.includes(args.cwd),'请选择登记的工作目录。',403)
  const action:Action={...machine,cwd:args.cwd,command,argv,stdin}
  validate(action)
  const existing=mine().find(o=>o.request_id===request_id)
  if(existing){
    ensure(digest(existing.action)===digest(action),'原编号已用于不同操作。',409)
    return status(existing)
  }
  return status(save(hub,{id:'op_'+uid(),project,origin,request_id,action,state:'pending',at:Date.now()}))
}

export const route:Route=async({url,method,body,store,hub})=>{
  if(url.pathname!=='/api/operations')return
  if(method==='GET')return store.db.prepare("SELECT data FROM record WHERE kind='operation' ORDER BY json_extract(data,'$.state')='pending' DESC,rowid DESC LIMIT 100")
    .all().map(r=>JSON.parse(String(r.data)))
  ensure(method==='POST','请核对本次操作。',405)
  const op=store.need<Operation>('operation',required(body.id))
  if(body.decision==='refresh'){
    ensure(op.state==='unknown'||op.state==='running'&&Date.now()-(op.decided??0)>45000,'请等待原操作回执。',409)
    return dispatch(hub,op,true)
  }
  ensure(op.state==='pending','该申请已处理。',409)
  if(body.decision==='reject')return save(hub,{...op,state:'rejected',decided:Date.now()})
  ensure(body.decision==='approve','请选择是否执行。')
  return dispatch(hub,op,false)
}