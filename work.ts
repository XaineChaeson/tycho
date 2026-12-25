import {CronExpressionParser} from 'cron-parser'
import type {Change,Hub} from './hub.ts'
import type {Project,Topic} from './api.ts'
import type {Route} from './server.ts'
import {ensure,Fault,required,uid} from './store.ts'

export type Note={id:string,kind:'request'|'revision'|'withdraw'|'progress'|'report'|'handoff',text:string,at:number,ref?:string,by:string}
export type Work={id:string,name:string,project:string,topic?:string,notes:Note[],state:'open'|'active'|'paused'|'done'|'cancelled',version:number,at:number,holder?:string}
export type Rule={id:string,project:string,title:string,text:string,mode:'independent'|'conversation'|'work',work?:string,
  topic?:string,binding:string,next:number|null,cron?:string,tz:string,missed:'skip'|'once',enabled:boolean,error?:string}
export type Fire={id:string,rule:string,project:string,at:number,topic?:string,status:string,result?:string}
export type WorkChange={id?:string,name?:string,topic?:string,version?:number,action:string,text?:string,ref?:string,holder?:string}

export function changeWork(hub:Hub,project:string,b:WorkChange,by:string){
  const s=hub.store
  return s.write(()=>{
    const p=s.need<Project>('project',project)
    ensure(!p.archived,'项目已归档')
    const now=Date.now()
    const w:Work=b.id?s.need('work',b.id):{id:uid(),name:required(b.name,'工作名称',200),
      project,version:0,notes:[],state:'open',at:now}
    ensure(w.project===project,'工作不属于此项目',403)
    ensure(b.version===undefined||b.version===w.version,'记录有更新，请刷新后再试',409)
    const note=(kind:Note['kind'],text:string,ref?:string)=>w.notes.push({id:uid(),kind,text,ref,by,at:now})
    const bind=()=>{
      if(b.topic){
        const t=s.need<Topic>('topic',b.topic)
        ensure(t.project===project&&!t.archived,'话题不属于此项目')
        w.topic=b.topic
      }
    }
    const action=required(b.action)
    ensure(!!b.id!==(action==='create'),'工作编号错误')
    if(w.holder && by!=='owner')ensure(w.holder===by,'工作已由其他客户端接手',409)
    switch(action){
      case 'create':
        bind()
        note('request',required(b.text||b.name,'原始要求',50000))
        break
      case 'bind':bind();break
      case 'claim':
        ensure(w.state==='open'||w.holder===by,'当前无法接手',409)
        w.holder=by;w.state='active';note('handoff','已接手');break
      case 'release':
        ensure(w.holder,'工作未被接手',409)
        w.holder=undefined;w.state='open';note('handoff',b.text||'已交还');break
      case 'pause':case 'resume':case 'complete':case 'cancel':
        w.state=({pause:'paused',resume:'open',complete:'done',cancel:'cancelled'} as const)[action]
        w.holder=undefined
        note('handoff',b.text||({pause:'已暂停',resume:'已恢复',complete:'已完成',cancel:'已取消'} as const)[action])
        break
      case 'rename':w.name=required(b.name,'工作名称',200);break
      case 'revision':case 'withdraw':
        ensure(w.notes.some(n=>n.id===b.ref&&['request','revision'].includes(n.kind))&&!w.notes.some(n=>n.ref===b.ref),'只能更正或撤回仍然有效的要求',409)
        note(action,action==='revision'?required(b.text,'要求',50000):'已撤回',b.ref)
        break
      case 'request':case 'report':case 'progress':note(action,required(b.text,'记录',50000));break
      default:throw new Fault('未知的工作操作')
    }
    w.at=now;w.version++
    s.put('work',w.id,w,project)
    hub.changed()
    return w
  })
}
export function effective(w:Work){
  const replaced=new Set(w.notes.map(n=>n.ref))
  return w.notes.filter(n=>['request','revision'].includes(n.kind)&&!replaced.has(n.id))
}
function nextTime(cron:string,tz:string,after:number){
  try{return CronExpressionParser.parse(cron,{tz,currentDate:new Date(after)}).next().getTime()}
  catch{throw new Fault('无法计算执行时间，请检查时区和 Cron 表达式')}
}
function target(hub:Hub,rule:Pick<Rule,'project'|'work'|'mode'>){
  const s=hub.store,p=s.need<Project>('project',rule.project)
  ensure(!p.archived,'项目已归档')
  const w=rule.work?s.need<Work>('work',rule.work):undefined
  if(rule.mode!=='independent')ensure(w && w.project===p.id && !['done','paused','cancelled'].includes(w.state),'工作不可用')
  const t=w?.topic?s.need<Topic>('topic',w.topic):undefined
  if(t)ensure(t.project===p.id&&!t.archived,'关联的话题不可用')
  if(rule.mode==='conversation')ensure(t,'请先将工作绑定到原话题')
  const {node,driver,cwd}=t??p
  ensure(node&&driver&&cwd,'请先在项目设置中指定机器、工具和目录')
  return {p,t,w,node,driver,cwd,binding:JSON.stringify([p.id,w?.id,t?.id,node,driver,cwd])}
}
export function saveRule(hub:Hub,b:Partial<Rule>){
  const {store:s}=hub
  const id=b.id??uid()
  const before=b.id?s.need<Rule>('rule',b.id):undefined
  const project=required(before?.project??b.project)
  const mode=b.mode??before?.mode
  ensure(mode==='independent'||mode==='conversation'||mode==='work','请选择执行方式')
  const work=mode==='independent'?undefined:required(b.work??before?.work,'工作')
  const dest=target(hub,{project,mode,work})
  const tz=required(b.tz??before?.tz??Intl.DateTimeFormat().resolvedOptions().timeZone)
  const cron=b.cron?.trim()||undefined
  const next=cron?nextTime(cron,tz,Date.now()):Number(b.next)
  ensure(next && Number.isSafeInteger(next),'请设置时间')
  const r:Rule={id,project,work,mode,topic:dest.t?.id,binding:dest.binding,next,cron,tz,enabled:b.enabled!==false,
    missed:b.missed==='skip'?'skip':'once',text:required(b.text,'定时内容',50000),title:required(b.title,'定时名称',140)}
  s.put('rule',id,r,project)
  hub.changed()
  return r
}
export function fire(hub:Hub,id:string,manual=false,now=Date.now()){
  const {store:s}=hub
  return s.write(()=>{
    const r=s.need<Rule>('rule',id)
    if(!manual&&(!r.enabled||!r.next||r.next>now))return
    const key='timer:'+r.id+':'+(manual?uid():r.next)
    const prior=s.get<Fire>('fire',key)
    if(prior)return prior
    const run:Fire={rule:r.id,id:key,project:r.project,at:now,status:'pending'}
    const miss=!manual && r.missed==='skip' && now-r.next!>60000
    if(miss)run.status='skipped'
    else{
      const dest=target(hub,r)
      ensure(dest.binding===r.binding,'工作或运行位置已改变，请重新选择定时目标',409)
      const {p,w,t,node,driver,cwd}=dest
      const session=r.mode==='conversation'?t!:hub.topic({project:p.id,node,driver,cwd,name:'定时 · '+r.title,settings:{}})
      const text=r.mode==='work'?
        ['关联工作：'+w!.name,...effective(w!).map(n=>n.text),'本次定时：'+r.text].join('\n'):r.text
      run.topic=session.id
      hub.send({id:key,topic:session.id,text,settings:{}})
    }
    if(!manual){
      r.next=r.cron?nextTime(r.cron,r.tz,now):null
      if(!r.next)r.enabled=false
      s.put('rule',id,r,r.project)
    }
    s.put('fire',key,run,r.project)
    hub.changed()
    return run
  })
}
export function tick(hub:Hub,now=Date.now()){
  if(hub.paused)return
  const {store:s}=hub
  for(const r of s.list<Rule>('rule')){
    if(!r.enabled||!r.next||r.next>now)continue
    try{fire(hub,r.id,false,now)}
    catch(e){
      r.enabled=false
      r.error=e instanceof Fault?e.message:'本次执行未确认，请检查原记录'
      s.put('rule',r.id,r,r.project)
      hub.changed()
    }
  }
}
export function attach(hub:Hub){
  const callback=(c:Change)=>{
    if(c.type!=='entry')return
    const e=c.entry
    if(!e.id||!['answer','end','ack','status','start'].includes(e.type))return
    const row=hub.store.get<Fire>('fire',e.id)
    if(!row||e.topic!==row.topic)return
    if(e.type==='answer')row.result=e.text
    else row.status=e.state??e.type
    hub.store.put('fire',row.id,row,row.project)
    if(e.type==='end')hub.changed()
  }
  hub.listeners.add(callback)
  const timer=setInterval(()=>tick(hub),1000)
  timer.unref()
  return ()=>{clearInterval(timer);hub.listeners.delete(callback)}
}
export const route:Route=({store,hub,method,url,body:b})=>{
  const scope=url.searchParams.get('project')||undefined
  if(method==='GET'){
    if(url.pathname==='/api/work')return store.list('work',scope)
    if(url.pathname==='/api/schedule')return {rules:store.list('rule',scope),fires:store.list('fire',scope)}
    return
  }
  if(url.pathname==='/api/work')return changeWork(hub,required(b.project),b,'owner')
  if(url.pathname!=='/api/schedule')return
  return store.write(()=>{
    if(!b.action||b.action==='save')return saveRule(hub,b)
    if(b.action==='run')return fire(hub,required(b.id),true)
    const rule=store.need<Rule>('rule',required(b.id))
    if(b.action==='delete')store.remove('rule',rule.id)
    else{
      ensure(['pause','resume'].includes(b.action),'定时操作无效')
      rule.enabled=b.action==='resume'
      if(rule.enabled)ensure(rule.next&&!rule.error,'请先重新设置定时')
      store.put('rule',rule.id,rule,rule.project)
    }
    hub.changed()
    return {ok:true}
  })
}
