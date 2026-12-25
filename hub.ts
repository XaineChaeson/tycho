import { createHash } from 'node:crypto'
import type { Entry, Machine, NativeEvent, Project, State, Topic, FileRef } from './api.ts'
import type { Command, Job, Packet, ToNode } from './protocol.ts'
import { Fault,ensure, options, required, Store, uid } from './store.ts'

export type Change = {type:'entry',entry:Entry}|{type:'state',seq:number}
type Receipt = { topic:string, id:string, digest:string, state:string, at:number }
export type Connection = {deliver:(packet:ToNode)=>void,close:()=>void}
type Pending = {topic:string,request:string,turn?:string,choices?:string[]}
const digest=(o:unknown)=>createHash('sha256').update(JSON.stringify(o)).digest('hex')
export class Hub {
  store:Store
  paused=false
  activeWrites=0
  live=new Map<string,Connection>()
  observed=new Map<string,Set<string>>()
  probe=new Map<string,{node:string,resolve:(v:any)=>void,reject:(e:Error)=>void}>()
  async query(node:string,op:import('./protocol.ts').InspectOp,arg:string):Promise<any>{
    ensure(!this.paused,'系统正在维护',503)
    const connection=this.live.get(node)
    ensure(connection,'目标机器离线',409)
    const id=uid()
    const {promise,resolve,reject}=Promise.withResolvers<any>()
    this.probe.set(id,{node,resolve,reject})
    const timer=setTimeout(()=>reject(new Fault('机器未响应，操作状态未知',504)),op==='prepare'||op==='capture'?120000:op==='operation'?45000:15000)
    try{
      connection.deliver({type:'inspect',op,arg,id})
      return await promise
    }finally{clearTimeout(timer);this.probe.delete(id)}
  }
  listeners=new Set<(change:Change)=>void>()
  constructor(store:Store){
    this.store=store
    store.db.exec(`
      CREATE TABLE IF NOT EXISTS events(
        seq INTEGER PRIMARY KEY AUTOINCREMENT, topic TEXT, time INTEGER, data TEXT, source TEXT UNIQUE
      );
      CREATE INDEX IF NOT EXISTS event_topic ON events(topic,seq);
      CREATE UNIQUE INDEX IF NOT EXISTS native_binding ON record(
        json_extract(data,'$.node'),json_extract(data,'$.driver'),json_extract(data,'$.thread')
      ) WHERE kind='topic' AND json_extract(data,'$.thread') IS NOT NULL;
    `)
  }
  get seq(){return Number(this.store.db.prepare('SELECT max(seq) AS n FROM events').get()!.n)}
  state():State{
    return {
      projects:this.store.list('project'),topics:this.store.list('topic'),
      nodes:this.store.list<Machine>('machine').map(n=>({...n,online:this.live.has(n.id)})),seq:this.seq
    }
  }
  read(after:number,topic?:string):Change[] {
    const rows=this.store.db.prepare('SELECT * FROM events WHERE seq>?'+(topic?' AND topic=?':'')+' ORDER BY seq')
      .all(after,...(topic?[topic]:[]))
    return rows.map(({seq,topic,time,data})=>data?
      {type:'entry',entry:{...JSON.parse(String(data)),seq,time,topic}}:
      {type:'state',seq:Number(seq)})
  }
  private notify(change:Change){
    this.store.after(()=>{for(const fn of this.listeners)fn(change)})
  }
  changed(){
    const row=this.store.db.prepare('INSERT INTO events(time) VALUES(?)').run(Date.now())
    this.notify({type:'state',seq:Number(row.lastInsertRowid)})
  }
  record(topic:string,event:NativeEvent,source?:string){
    const time=Date.now()
    const row=this.store.db.prepare('INSERT OR IGNORE INTO events(topic,time,data,source) VALUES(?,?,?,?)')
      .run(topic,time,JSON.stringify(event),source??null)
    if(!row.changes)return false
    const entry:Entry={...event,time,seq:Number(row.lastInsertRowid),topic}
    this.notify({type:'entry',entry})
    return true
  }
  project(p:Partial<Project>){
    const old=p.id?this.store.need<Project>('project',required(p.id)):undefined
    const parent=old?.parent??(old?undefined:p.parent)
    if(parent)ensure(!this.store.need<Project>('project',required(parent)).parent,'子项目只能属于主项目')
    const rec:Project={id:old?.id??uid(),parent,name:required(p.name??old?.name,'项目名',120).trim()}
    for(const k of ['icon','group','note','node','driver','cwd'] as const){
      const v=p[k]??old?.[k]
      if(v)rec[k]=required(v,k, k==='note'?50000:2048)
    }
    if(p.settings||old?.settings)rec.settings=options(p.settings??old?.settings)
    rec.mcp=p.mcp===undefined?old?.mcp:p.mcp===true
    rec.chat=p.chat===undefined?old?.chat:p.chat!==false
    if(p.machines){
      ensure(Array.isArray(p.machines)&&p.machines.every(id=>typeof id==='string'&&this.store.get('machine',id)),'机器无效')
      rec.machines=[...new Set(p.machines)]
    }else rec.machines=old?.machines
    if(p.contacts){
      ensure(Array.isArray(p.contacts)&&p.contacts.every(id=>typeof id==='string'&&this.store.get('project',id)),'协作项目无效')
      rec.contacts=[...new Set(p.contacts)]
    }else rec.contacts=old?.contacts
    rec.order=Number.isFinite(p.order)?p.order:old?.order
    rec.archived=p.archived===undefined?old?.archived:!!p.archived
    if(old?.mcp&&!rec.mcp)this.store.db.prepare("DELETE FROM record WHERE kind='scope' AND scope=?").run(rec.id)
    this.store.put('project',rec.id,rec,parent)
    this.changed()
    return rec
  }
  allowed(p:Project,node:string) {
    for(const project of p.parent?[p,this.store.need<Project>('project',p.parent)]:[p]){
      ensure(!project.archived && project.chat!==false,'该项目已暂停对话',409)
      ensure(!project.machines?.length||project.machines.includes(node),'当前机器不在项目范围内',403)
    }
  }
  topic(p:Partial<Topic>){
    if(p.id){
      const old=this.store.need<Topic>('topic',required(p.id))
      if(p.name)old.name=required(p.name,'话题',300)
      if(p.revision!==undefined)ensure(p.revision===(old.revision??0),'运行设置已变化，请刷新后核对',409)
      if(p.settings)old.settings=options(p.settings)
      if(p.settings||p.archived!==undefined)old.revision=(old.revision??0)+1
      if(p.archived!==undefined)old.archived=!!p.archived
      this.store.put('topic',old.id,old,old.project)
      this.changed()
      return old
    }
    const project=this.store.need<Project>('project',required(p.project,'项目'))
    ensure(!project.archived,'项目已归档')
    const machine=this.store.need<Machine>('machine',required(p.node??project.node,'机器'))
    this.allowed(project,machine.id)
    const cwd=required(p.cwd??project.cwd,'目录',4000)
    const driver=required(p.driver??project.driver,'工具')
    ensure(machine.folders.includes(cwd),'请选择已登记的目录')
    ensure(machine.drivers.some(d=>d.id===driver),'机器没有该工具')
    const t:Topic={id:uid(),project:project.id,node:machine.id,cwd,driver,name:required(p.name||'新对话','话题',300),
      settings:options(p.settings??project.settings),updated:Date.now()}
    if(p.from){
      const previous=this.store.need<Topic>('topic',required(p.from))
      ensure(previous.project===project.id,'不能跨项目关联会话',403)
      t.from=previous.id
    }
    if(p.thread){
      t.thread=required(p.thread,'原生会话')
      const bound=this.store.list<Topic>('topic').find(v=>v.node===t.node&&v.driver===t.driver&&v.thread===t.thread)
      if(bound){
        ensure(bound.project===t.project&&bound.cwd===t.cwd,'原线程已绑定到另一位置',409)
        if(!bound.archived)this.observe(bound.id)
        return bound
      }
    }
    this.store.put('topic',t.id,t,t.project)
    if(t.from){
      const previous=this.store.need<Topic>('topic',t.from)
      this.record(t.id,{type:'status',state:'linked',text:'已关联「'+previous.name+'」。原线程仍保留，可从工作记录查看。'})
    }
    if(t.thread)this.observe(t.id)
    this.changed()
    return t
  }
  observe(id:string){
    const t=this.store.need<Topic>('topic',id)
    const active=this.observed.get(t.node)
    if(!t.thread||!active||t.archived||this.paused)return false
    this.allowed(this.store.need<Project>('project',t.project),t.node)
    if(!active.has(id))this.command(t,{op:'observe'})
    return true
  }
  private deliver(link:Connection,job:Job){
    const {topic,command}=job
    const current=this.store.need<Topic>('topic',topic.id)
    if(command.op==='send'||command.op==='observe'){
      try{
        this.allowed(this.store.need<Project>('project',current.project),current.node)
        ensure(!current.archived&&current.node===topic.node&&current.driver===topic.driver&&current.cwd===topic.cwd,'原投递位置已改变')
      }catch(e){
        this.store.write(()=>{
          this.store.remove('out',job.id)
          if(command.op==='send')this.receive(topic.node,{topic:topic.id,id:uid(),event:{type:'status',state:'failed',
            id:command.input.id,text:e instanceof Error?e.message:'原投递位置不可用'}})
        })
        return
      }
      this.observed.get(topic.node)?.add(topic.id)
      if(!topic.thread&&current.thread)topic.thread=current.thread
    }
    link.deliver({type:'job',job})
  }
  command(topic:Topic,command:Command,id:string=uid()){
    ensure(!this.paused,'系统正在维护',503)
    const job:Job={id,topic,command}
    this.store.put('out',id,job,topic.node)
    if(command.op==='send')this.store.put('inflight',command.input.id,{topic:topic.id,node:topic.node},topic.id)
    this.store.after(()=>{
      const link=this.live.get(topic.node)
      if(link)this.deliver(link,job)
    })
    return id
  }
  send(b:{topic:string,id:string,text:string,revision?:number,files?:FileRef[],settings?:Record<string,string>}){
    return this.store.write(()=>{
      const id=required(b.id,'请求编号',160)
      const t=this.store.need<Topic>('topic',required(b.topic,'话题'))
      const text=b.text||''
      ensure(typeof text==='string' && text.length<=500000 && (text.trim()||b.files?.length),'消息正文无效')
      ensure(!b.files || Array.isArray(b.files)&&b.files.length<=12,'附件数量无效')
      const files=b.files?.map(ref=>{
        const file=this.store.need<FileRef & {project:string}>('file',required(ref.path,'附件'))
        ensure(file.project===t.project,'附件不属于当前项目')
        return {path:file.path,mime:file.mime,name:file.name}
      })
      const settings=b.settings?options(b.settings):undefined
      const hash=digest([t.id,text,files,settings])
      const prior=this.store.get<Receipt>('receipt',id)
      if(prior){ensure(prior.digest===hash,'同一请求编号的内容不一致',409);return {id}}
      if(b.revision!==undefined)ensure(b.revision===(t.revision??0),'其他窗口已更改运行设置，请确认后发送',409)
      ensure(t.node&&t.driver&&t.cwd,'请先选择原会话的机器、工具和工作目录',409)
      this.allowed(this.store.need<Project>('project',t.project),t.node)
      ensure(!t.archived && !this.store.need<Project>('project',t.project).archived,'已归档，无法发送')
      this.store.put<Receipt>('receipt',id,{id,digest:hash,topic:t.id,state:'pending',at:Date.now()},t.id)
      this.record(t.id,{type:'user',text,id,state:'pending',detail:{files}})
      t.updated=Date.now()
      if(t.name==='新对话')t.name=text.trim().slice(0,42)||files?.[0].name||t.name
      this.store.put('topic',t.id,t,t.project)
      this.command(t,{op:'send',input:{id,text,files,settings:settings??t.settings}},'send:'+id)
      this.changed()
      return {id}
    })
  }
  answer(topic:string,request:string,choice:string,value?:unknown){
    const t=this.store.need<Topic>('topic',topic)
    const key=JSON.stringify([topic,request])
    const pending=this.store.get<Pending>('pending',key)
    ensure(pending,'该请求已处理或过期',409)
    ensure(!pending.choices?.length||pending.choices.includes(choice),'请选择原生端提供的选项',409)
    ensure(this.live.has(t.node),'节点已离线',409)
    this.store.remove('pending',key)
    this.command(t,{op:'respond',request,choice:required(choice,'选项'),value})
  }
  connect(machine:Machine,link:Connection){
    const id=required(machine.id,'机器')
    const old=this.live.get(id)
    this.live.set(id,link)
    this.observed.set(id,new Set())
    old?.close()
    this.store.put('machine',id,machine)
    this.changed()
    for(const job of this.store.list<Job>('out',id))this.deliver(link,job)
  }
  disconnect(node:string,link:Connection){
    if(this.live.get(node)!==link)return
    this.live.delete(node)
    this.observed.delete(node)
    for(const call of this.probe.values())if(call.node===node)call.reject(new Fault('机器已断开，操作状态未知',503))
    this.changed()
  }
  accepted(node:string,id:string){
    const job=this.store.get<Job>('out',id)
    if(job?.topic.node===node)this.store.remove('out',id)
  }
  receive(node:string,{topic,id,event}:Packet){
    this.store.write(()=>{
      const t=this.store.need<Topic>('topic',topic)
      ensure(t.node===node,'节点与话题不匹配',403)
      const dedupe=JSON.stringify([topic,event.key?'native':'wire',event.key??id])
      const receipt=event.id&&this.store.get<Receipt>('receipt',event.id)
      if(event.type==='user' && receipt && receipt.topic===topic)return
      if(!this.record(topic,event,dedupe))return
      if(event.type==='status'&&event.state==='failed')this.observed.get(node)?.delete(topic)
      if(event.thread && t.thread!==event.thread){
        t.thread=required(event.thread,'原生会话编号')
        this.store.put('topic',t.id,t,t.project)
        this.changed()
      }
      if(receipt && receipt.topic===topic && ['ack','start','status','end','error'].includes(event.type)){
        if(event.type==='end'||event.type==='status'&&['unconfirmed','failed'].includes(event.state??''))
          this.store.remove('inflight',receipt.id)
        receipt.state=event.state??event.type
        this.store.put('receipt',receipt.id,receipt,t.id)
      }
      if(event.request){
        const key=JSON.stringify([topic,event.request])
        if(event.type==='request')this.store.put('pending',key,{topic,request:event.request,turn:event.turn,choices:event.options?.map(x=>x.id)},topic)
        if(event.type==='resolved')this.store.remove('pending',key)
      }
      if(event.type==='end'){
        for(const r of this.store.list<Pending>('pending',topic)){
          if(!r.turn||r.turn===event.turn)this.store.remove('pending',JSON.stringify([topic,r.request]))
        }
      }
    })
  }
}
