import { relative,isAbsolute } from 'node:path'
import type { Emit,Input,NativeEvent,Open } from '../native.ts'
import { connect,Rejected,type Client } from './codex-rpc.ts'
import { requests,catalog,turnOptions } from './codex-controls.ts'
import type { Row } from './stdio.ts'

function parts({text,files}:Input) {
  return [{type:'text',text,text_elements:[]},...(files??[]).map(f=>
    f.mime?.startsWith('image/')?{type:'localImage',path:f.path}:{type:'mention',name:f.name,path:f.path})]
}
const textOf=(items:Row[])=>(items??[]).filter(i=>i.type==='text').map(i=>i.text).join('\n')
const visible=(i:Row)=>!i.hidden&&!i.isMeta&&!i.moderation?.moderated&&
  (!i.moderation?.display||i.moderation.display.mode==='show')

// Project both native history and live notifications through one set of item ids.
// A second app-server reports a live writer's turn as "interrupted" with no
// completedAt. Only an actual completion can fold that turn in the timeline.
function timeline(emit:Emit) {
  const shown=new Set<string>(), done=new Set<string>(), labels=new Map<string,string>()
  const deliveries=new Map<string,string>(), pending=new Map<string,string>(), messages=new Map<string,Row>()
  let active:string|undefined
  function post(e:NativeEvent) {
    if(e.key) {
      if(shown.has(e.key))return
      shown.add(e.key)
    }
    emit(e)
  }
  function start(turn:string,id?:string) {
    if(!turn||done.has(turn))return
    active=turn
    if(id)labels.set(turn,id)
    post({type:'start',turn,id:labels.get(turn),key:turn+'/start'})
  }
  function item(turn:string,i:Row) {
    if(!turn||!i?.id||!visible(i))return
    const key=turn+'/'+i.type+'/'+i.id
    if(i.type==='userMessage'){
      const text=textOf(i.content), id=i.clientId??'native:'+i.id
      if(i.clientId){
        deliveries.set(id,text)
        pending.delete(id)
      }
      labels.set(turn,id)
      post({type:'user',turn,id,text,key})
      return
    }
    const id=labels.get(turn)
    if(i.type==='agentMessage' && i.text) {
      const progress=i.phase==='commentary'||i.delivery==='async'
      post({type:progress?'progress':'answer',turn,id,key,text:i.text,state:i.phase})
      return
    }
    const text=activity(i)
    if(text)post({type:'progress',turn,id,key,text,state:i.status,detail:{kind:i.type}})
  }
  function consume(t:Row,live=false){
    if(!t.id||done.has(t.id))return
    const items:Row[]=t.items??[]
    for(const i of items)if(i.type==='userMessage')item(t.id,i)
    start(t.id)
    for(const i of items)if(i.type!=='userMessage')item(t.id,i)
    if(!live&&(t.status==='inProgress'||(t.status==='interrupted'&&t.completedAt==null)))return
    done.add(t.id)
    if(active===t.id)active=undefined
    post({type:'end',turn:t.id,id:labels.get(t.id),key:t.id+'/end',
      state:t.status,text:t.error?.message,detail:{durationMs:t.durationMs}})
  }
  return {get active(){return active},get id(){return active?labels.get(active):undefined},
    post,start,consume,deliveries,pending,
    notify(method:string,p:Row){
      const {turnId:turn,item:i,itemId}=p
      switch(method){
        case 'turn/started': start(p.turn.id);break
        case 'turn/completed': consume(p.turn,true);break
        case 'item/started':
          if(i.type==='agentMessage')messages.set(i.id,i)
          if(i.type==='userMessage')item(turn,i)
          break
        case 'item/completed':messages.delete(i.id);item(turn,i);break
        case 'item/agentMessage/delta':{
          const m=messages.get(itemId)
          if(m&&visible(m)&&m.phase!=='commentary'&&m.delivery!=='async')
            post({type:'delta',turn,id:labels.get(turn),text:p.delta})
          break
        }
      }
    }}
}

function activity(i:Row) {
  switch(i.type){
    case 'commandExecution':return i.command
    case 'fileChange':return i.changes?.map((c:Row)=>c.path).join('、')||'文件变更'
    case 'mcpToolCall':return [i.server,i.tool].join(' · ')
    case 'dynamicToolCall':return i.tool
    case 'collabAgentToolCall':return '子代理 · '+i.tool
    case 'webSearch':return i.query
    case 'plan':return i.text
  }
}

export const open:Open=async(cfg,emit)=>{
  const {cwd,signal}=cfg
  const config=cfg.mcp?.length?{
    mcp_servers:Object.fromEntries(cfg.mcp.map(({name,...options})=>[name,options]))
  }:undefined
  const stream=timeline(emit)
  let threadId=cfg.thread, owner=false, closed=false, timer:NodeJS.Timeout|undefined
  let client:Client, update:(meta:Row)=>void
  const prompts=requests(e=>emit({...e,turn:stream.active,id:stream.id}),packet=>client.write(packet))
  function shutdown(){
    closed=true
    clearTimeout(timer)
    prompts.forget()
  }
  function receive(method:string,p:Row,id?:string|number){
    if(closed)return
    if(p.threadId&&p.threadId!==threadId) {
      if(id!=null)client.write({id,error:{code:-32602,message:'Different thread'}})
      return
    }
    if(id!=null)return prompts.request(method,p,id)
    if(method==='serverRequest/resolved')prompts.forget(p.requestId)
    if(method==='turn/completed')prompts.forget()
    if(method==='thread/closed'){owner=false;schedule()}
    stream.notify(method,p)
  }
  client=await connect(cfg,receive,reason=>{
    shutdown()
    emit({type:'error',text:reason.message,id:stream.id,turn:stream.active})
  })
  const {call}=client
  const verify=(t:Row)=>{
    if(!t?.id||t.archived||t.ephemeral||!isAbsolute(t.cwd)||relative(cwd,t.cwd)!==''||(threadId&&threadId!==t.id))
      throw Error('Codex 线程与指定目录不一致')
  }
  async function inspect() {
    const {data}=await call('thread/list',{cwd,includedThreadIds:[threadId],modelProviders:[],currentAccountOnly:true})
    const found=data.find((t:Row)=>t.id===threadId)
    if(!found)throw Error('该原生登录或目录下找不到指定 Codex 线程')
    verify(found)
    const {thread}=await call('thread/read',{threadId,includeTurns:true})
    verify(thread)
    for(const t of thread.turns)stream.consume(t)
    return thread
  }
  // Observe by reading only. A writer is requested only when submitting input.
  async function acquire() {
    try{
      const info=await call('thread/resume',{threadId,excludeTurns:true,config})
      verify(info.thread)
      owner=true
      clearTimeout(timer)
      update(info)
    }catch(e){
      if(!(e instanceof Rejected&&e.code===-32600&&e.message==='thread '+threadId+' already has an active writer'))throw e
    }
  }
  function schedule(delay=450){
    clearTimeout(timer)
    if(!closed&&!owner&&!signal.aborted)timer=setTimeout(poll,delay)
  }
  let last:string|undefined, failed=false, nextCheck=0
  let chain=Promise.resolve()
  function serialize(job:()=>Promise<void>){
    const submitted=chain.then(job)
    chain=submitted.catch(()=>{})
    return submitted
  }
  // Only start our unchanged head item. A different owner may have cancelled,
  // edited, or reordered the queue while we were observing the thread.
  async function startPending() {
    if(stream.active||closed||!stream.pending.size)return
    const [first]=await queue()
    if(!first?.id||stream.pending.get(first.clientUserMessageId)!==textOf(first.input))return
    if(!owner)await acquire()
    if(!owner||stream.active)return
    const {turn}=await call('thread/queue/start',{threadId,queuedSubmissionId:first.id})
    if(turn?.id)stream.start(turn.id,first.clientUserMessageId)
  }
  async function poll(){
    if(closed||owner||signal.aborted)return
    try{
      const turns:Row[]=[]
      let cursor
      do{
        const page=await call('thread/turns/list',{threadId,limit:8,cursor,itemsView:'full',deferImages:true})
        if(closed||owner)return
        turns.push(...page.data)
        cursor=page.nextCursor
      }while(cursor&&last&&!turns.some(t=>t.id===last))
      if(turns.length)last=turns[0].id
      for(const t of turns.reverse())stream.consume(t)
      if(!stream.active&&stream.pending.size&&Date.now()>=nextCheck) {
        nextCheck=Date.now()+5000
        await serialize(startPending)
      }
      failed=false
    }catch{
      if(!failed&&!closed)emit({type:'status',state:'queue',text:'正在重新读取 Codex 原线程'})
      failed=true
    }
    schedule(failed?3000:stream.active||stream.pending.size?350:1200)
  }
  async function queue() {
    let cursor
    const list:Row[]=[]
    do {
      const page=await call('thread/queue/list',{threadId,cursor})
      list.push(...page.data)
      cursor=page.nextCursor
    }while(cursor)
    return list
  }
  async function send(input:Input){
    signal.throwIfAborted()
    const {id,text}=input
    const ack=(state:string,turn?:string)=>stream.post({type:'ack',id,state,turn,key:'ack/'+id})
    if(!owner)await inspect()
    const seen=stream.deliveries.get(id)??stream.pending.get(id)
    if(seen!==undefined) {
      if(text!==seen)throw Error('此投递编号已用于其他消息')
      return ack(stream.pending.has(id)?'queued':'accepted')
    }
    const queued=await queue()
    const match=queued.find(q=>q.clientUserMessageId===id)
    if(match) {
      if(textOf(match.input)!==text)throw Error('此投递编号已用于其他消息')
      stream.pending.set(id,text)
      return ack('queued')
    }
    if(!owner)await acquire()
    const args={threadId,clientUserMessageId:id,input:parts(input)}
    if(!owner||stream.active||queued.length) {
      const {queuedSubmission:q}=await call('thread/queue/add',args)
      if(!q?.id||q.clientUserMessageId!==id||textOf(q.input)!==text)throw Error('Codex 未确认入队')
      if(!stream.deliveries.has(id))stream.pending.set(id,text)
      ack('queued')
      emit({type:'status',state:'queue',text:'已进入 Codex 原生队列，使用原线程的设置'})
      if(owner&&!stream.active)await startPending().catch(()=>emit({type:'status',state:'queue',text:'请在 Codex 查看排队消息'}))
      return
    }
    const settings=input.settings??cfg.settings
    const {turn}=await call('turn/start',{...args,...turnOptions(settings)})
    if(!turn?.id)throw Error('Codex 未返回回合编号')
    if(!stream.deliveries.has(id))stream.pending.set(id,text)
    ack('accepted',turn.id)
    stream.start(turn.id,id)
  }
  try{
    if(threadId){
      const thread=await inspect()
      last=thread.turns.at(-1)?.id
      update=await catalog(client,cwd,emit)
      update(thread)
      schedule()
    }else{
      const info=await call('thread/start',{cwd,config})
      verify(info.thread)
      threadId=info.thread.id
      owner=true
      update=await catalog(client,cwd,emit)
      update(info)
    }
    emit({type:'thread',thread:threadId,key:'thread/'+threadId})
    emit({type:'status',state:'queue'})
    return {
      send:input=>serialize(()=>send(input)),
      respond:prompts.respond,
      async cancel(){
        if(!owner||!stream.active)throw Error('请从当前持有线程的原生客户端中断')
        await call('turn/interrupt',{threadId,turnId:stream.active})
      },
      async close(){shutdown();await client.close()}
    }
  }catch(e){shutdown();await client.close();throw e}
}
