import type {Project,Topic} from './api.ts'
import type {Hub} from './hub.ts'
import type {Route} from './server.ts'
import {ensure,required,uid} from './store.ts'
import {saveRule,type Rule,type Work} from './work.ts'

type Field='string'|'boolean'|'number'
type Spec={title:string,fields:Record<string,Field>,required:string[],page?:string}
const action=(title:string,fields:Spec['fields'],...required:string[]):Spec=>({title,fields,required})
const card=(title:string,page:string):Spec=>({...action(title,{}),page})
const schedule={title:'string',text:'string',mode:'string',work:'string',enabled:'boolean',next:'number',tz:'string',cron:'string',missed:'string'} as const
const actions:Record<string,Spec>={
  'project.meta.update':action('修改项目资料',{name:'string',icon:'string',group:'string',note:'string'}),
  'project.pause.set':action('暂停或恢复项目对话和定时',{paused:'boolean'},'paused'),
  'lead.create':action('新建子项目',{name:'string',note:'string'},'name'),
  'trigger.create':action('新增定时',schedule,'title','text','mode'),
  'trigger.update':action('调整定时',{...schedule,id:'string'},'id'),
  'trigger.delete':action('删除定时',{id:'string'},'id'),
  'trigger.set_enabled':action('启停定时',{id:'string',enabled:'boolean'},'id','enabled'),
  'project.machines.update':card('调整项目机器范围','settings'),
  'project.grants.set':card('修改项目协作权限','settings'),
  'project.router.set':card('修改默认执行位置','settings'),
  'login.retry':card('在目标机器重新登录','machines'),
  'wiki.vault.sync':card('检查 Git 知识库同步','wiki'),
  'skill_source.sync':card('检查技能来源','knowledge'),
  'im.wecom.reconnect':card('检查企微连接','connections')
}
const schema=(s:Spec)=>({type:'object',properties:Object.fromEntries(Object.entries(s.fields).map(([k,type])=>[k,{type}])),
  required:s.required,additionalProperties:false})
type Proposal={id:string,project:string,actor:string,at:number,state:'pending'|'applied'|'declined'|'reviewed',
  action:string,reason:string,params:Record<string,any>,key?:string,base:string,origin:string}
const mechanism=(name:string,description:string,fields:string[],required:string[]=[])=>({name,description,
  inputSchema:{type:'object',properties:Object.fromEntries(fields.map(k=>[k,{type:k==='params'?'object':'string'}])),required,additionalProperties:false}})
export const tools=[
  mechanism('list_config_actions','获取当前项目支持的操作和字段。',['action_id']),
  mechanism('list_config_proposals','查看本项目已提出的变更及其处理结果。',[]),
  mechanism('propose_config_change','提交项目变更供用户确认。不要传入密钥。',['action_id','params','reason','idempotency_key'],['action_id','params','reason']),
  mechanism('request_action_card','提示用户打开相关设置。不会执行操作或读取密钥。',['action_id','reason','idempotency_key'],['action_id','reason'])
]
const view=({base,origin,...p}:Proposal)=>({...p,title:actions[p.action].title,page:actions[p.action].page})
function snapshot(hub:Hub,p:Project,action:string,params:Record<string,any>){
  const s=hub.store
  const items:unknown[]=[p]
  if(action==='lead.create')ensure(!p.parent,'子项目不能再创建子项目')
  if(action.startsWith('trigger.')){
    const rule=params.id?s.need<Rule>('rule',params.id):undefined
    ensure(!rule||rule.project===p.id,'定时不属于当前项目',403)
    const id=params.work??rule?.work
    const work=id?s.need<Work>('work',id):undefined
    ensure(!work||work.project===p.id,'工作不属于当前项目',403)
    const t=work?.topic?s.need<Topic>('topic',work.topic):undefined
    items.push(rule,work?.topic,t?.driver,t?.node,t?.cwd,t?.revision)
  }
  return JSON.stringify(items)
}
export function tool(hub:Hub,p:Project,actor:string,origin:string,name:string,a:any){
  const s=hub.store
  const list=()=>s.list<Proposal>('proposal',p.id).reverse()
  if(name==='list_config_proposals')return list().slice(0,100).map(view)
  if(name==='list_config_actions')return Object.entries(actions).filter(([k])=>!a.action_id||k===a.action_id)
    .map(([action_id,s])=>({action_id,title:s.title,delivery:s.page?'action_card':'proposal',input_schema:schema(s)}))
  const action=required(a.action_id)
  ensure(Object.hasOwn(actions,action),'未知操作')
  const spec=actions[action]
  ensure(!!spec.page===(name==='request_action_card'),'请按操作目录中的 delivery 提交')
  const params=spec.page?{}:a.params
  ensure(params&&typeof params==='object'&&!Array.isArray(params)&&Object.keys(params).every(k=>Object.hasOwn(spec.fields,k)
    &&typeof params[k]===spec.fields[k]&&(typeof params[k]!=='string'||params[k].length<=50000)),'变更字段无效')
  ensure(spec.page||Object.keys(params).length&&spec.required.every(k=>Object.hasOwn(params,k)),'缺少必要参数')
  const reason=required(a.reason,'原因',1500)
  const key=a.idempotency_key&&required(a.idempotency_key,'请求编号',128)
  const old=key&&list().find(x=>x.actor===actor&&x.key===key)
  if(old){
    ensure(old.action===action&&old.reason===reason&&JSON.stringify(old.params)===JSON.stringify(params),'请求编号已使用',409)
    return view(old)
  }
  const row:Proposal={id:uid(),project:p.id,actor,origin,at:Date.now(),state:'pending',action,reason,key,params,base:snapshot(hub,p,action,params)}
  s.put('proposal',row.id,row,p.id)
  hub.changed()
  return view(row)
}
export const route:Route=({hub,store:s,method,url,body})=>{
  if(url.pathname!=='/api/proposals')return
  if(method==='GET')return {items:s.list<Proposal>('proposal').reverse().filter(p=>p.state==='pending').map(view),
    mail:s.list('mail').reverse().slice(0,100)}
  return s.write(()=>{
    const q=s.need<Proposal>('proposal',required(body.id))
    ensure(q.state==='pending','该请求已处理',409)
    if(body.decision==='reject')q.state='declined'
    else{
      const p=s.need<Project>('project',q.project)
      const {action,params:a}=q
      ensure(p.mcp&&!p.archived&&s.get('scope',q.origin),'来源已失效',409)
      ensure(snapshot(hub,p,action,a)===q.base,'配置已经变化，请重新提议',409)
      if(actions[action].page){
        ensure(body.decision==='review','请在设置页中亲自操作')
        q.state='reviewed'
      }else{
        ensure(body.decision==='apply','请确认变更')
        if(action==='lead.create')hub.project({...a,parent:p.id})
        else if(action==='project.meta.update')hub.project({...a,id:p.id})
        else if(action==='project.pause.set')hub.project({id:p.id,chat:!a.paused})
        else if(action==='trigger.delete')s.remove('rule',a.id)
        else if(action==='trigger.set_enabled'){
          const old=s.need<Rule>('rule',a.id)
          ensure(!a.enabled||old.next&&!old.error,'请先调整时间和执行位置')
          s.put('rule',old.id,{...old,enabled:a.enabled},p.id)
        }else saveRule(hub,{...a.id?s.need<Rule>('rule',a.id):{},...a,project:p.id})
        q.state='applied'
      }
    }
    s.put('proposal',q.id,q,q.project)
    hub.changed()
    return view(q)
  })
}
