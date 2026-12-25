import {userInfo} from 'node:os'
import { Inspector } from './inspect.ts'
import { WebSocket } from 'ws'
import {realpathSync,existsSync} from 'node:fs'
import { mkdir,writeFile } from 'node:fs/promises'
import { join,basename } from 'node:path'
import type { Driver, FileRef, Machine } from './api.ts'
import type { Open, Native, NativeEvent } from './native.ts'
import type { Job, Packet, ToHost, ToNode } from './protocol.ts'
import { MAX_UPLOAD,sizeLimit } from './protocol.ts'
import { Store,uid,ensure } from './store.ts'

export type Installed=Driver & {open:Open,command:string,args?:string[],env?:NodeJS.ProcessEnv,loginArgs?:string[]}
export type NodeConfig={id:string,name:string,data:string,folders:string[],drivers:Installed[],url:string,secret:string}
type Session={native?:Native,abort:AbortController,busy:boolean,queue:boolean,starting:boolean,owned:Set<string>}
type Work=Job & {phase:'ready'|'started'}
export class AgentNode {
  config:NodeConfig
  store:Store
  sessions=new Map<string,Session>()
  ws?:WebSocket
  inspector=new Inspector(()=>this.send({type:'profile',machine:this.descriptor()}))
  grants=new Map<string,string>()
  stopped=false
  reconnect?:NodeJS.Timeout
  constructor(config:NodeConfig){
    this.config=config
    this.store=new Store(join(config.data,'node.db'))
    for(const item of this.store.list<{parent:string,path:string}>('prepared')){
      if(config.folders.includes(item.parent)&&existsSync(item.path)&&realpathSync(item.path)===item.path&&!config.folders.includes(item.path))
        config.folders.push(item.path)
    }
    for(const job of this.store.list<Work>('work')){
      if(job.phase==='ready'){
        // Ready jobs are offered by the Host again after scope checks.
        this.store.remove('seen',job.id)
        this.store.remove('work',job.id)
        continue
      }
      this.store.write(()=>{
        this.event(job.topic.id,{type:'status',id:job.command.op==='send'?job.command.input.id:undefined,
          state:'unconfirmed',text:'节点重启，尚未收到原生回执。未重发本次请求。'})
        this.store.remove('work',job.id)
      })
    }
  }
  descriptor():Machine{
    const {id,name,folders,drivers}=this.config
    return {id,name,folders,user:userInfo().username,online:true,platform:process.platform,
      drivers:drivers.map(({id,label,adapter,usage,account,identity,login,version,gateway})=>({id,label,adapter,usage,account,identity,login,version,gateway}))}
  }
  send(packet:ToHost){
    const ws=this.ws
    if(ws?.readyState===WebSocket.OPEN)ws.send(JSON.stringify(packet))
  }
  start(){
    const url=new URL('/link',this.config.url)
    ensure(url.protocol==='https:'||url.protocol==='http:'&&['127.0.0.1','[::1]','localhost'].includes(url.hostname),'远程节点需要 HTTPS')
    url.protocol=url.protocol==='https:'?'wss:':'ws:'
    const ws=this.ws=new WebSocket(url,{headers:{authorization:'Bearer '+this.config.secret},maxPayload:sizeLimit})
    ws.on('open',()=>{
      this.send({type:'hello',machine:this.descriptor()})
      for(const packet of this.store.list<Packet>('event'))this.send({type:'event',packet})
      // The Host still owns any unstarted job. Wait for a fresh offer.
    })
    ws.on('message',raw=>{
      if(this.stopped)return
      try{
        const msg=JSON.parse(raw.toString()) as ToNode
        if(msg.type==='stored')this.store.remove('event',msg.id)
        if(msg.type==='inspect'){
          void this.inspector.run(this.config,msg.op,msg.arg).then(
            value=>{
              if(msg.op==='prepare'&&!this.stopped && value && 'path' in value){
                this.store.put('prepared',String(value.path),{parent:JSON.parse(msg.arg).cwd,path:value.path})
              }
              this.send({id:msg.id,type:'result',value})
            },
            error=>this.send({id:msg.id,type:'result',error:error instanceof Error?error.message:'操作失败'}))
        }
        if(msg.type==='job'){
          if(msg.grant)this.grants.set(msg.job.topic.id,msg.grant)
          else this.grants.delete(msg.job.topic.id)
          this.accept(msg.job)
        }
      }catch{ws.close(1008)}
    })
    ws.on('error',()=>ws.terminate())
    ws.on('close',()=>{
      if(this.stopped||ws!==this.ws)return
      this.store.write(()=>{
        for(const job of this.store.list<Work>('work'))if(job.phase==='ready'){
          this.store.remove('work',job.id)
          this.store.remove('seen',job.id)
        }
      })
      this.reconnect=setTimeout(()=>this.start(),1000)
    })
    return this
  }
  accept(job:Job){
    const {id,topic}=job
    ensure(topic.node===this.config.id,'机器不一致')
    if(!this.store.get('seen',id)){
      this.store.write(()=>{
        this.store.put('seen',id,Date.now())
        this.store.put<Work>('work',id,{...job,phase:'ready'},topic.id)
      })
    }
    if(this.store.get<Work>('work',id)?.phase!=='ready'){
      this.send({type:'accepted',id});return
    }
    if(job.command.op==='respond'||job.command.op==='cancel')void this.control(job)
    else void this.pump(topic.id)
  }
  async control(job:Job){
    const {command,topic}=job
    if(this.store.get<Work>('work',job.id)?.phase!=='ready')return
    this.store.put<Work>('work',job.id,{...job,phase:'started'},topic.id)
    this.send({type:'accepted',id:job.id})
    const session=this.sessions.get(topic.id)?.native
    try{
      if(command.op==='respond'){
        ensure(session?.respond,'原生请求已失效')
        await session.respond(command.request,command.choice,command.value)
      } else if(command.op==='cancel'){
        ensure(session?.cancel,'没有可取消的原生回合')
        await session.cancel()
      }
    } catch(e){this.event(topic.id,{type:'error',text:String(e)})}
    finally{if(!this.stopped)this.store.remove('work',job.id)}
  }
  event(topic:string,event:NativeEvent){
    if(this.stopped)return
    const packet:Packet={id:uid(),topic,event}
    this.store.write(()=>{
      if(event.thread)this.store.put('thread',topic,event.thread)
      if(event.id&&(event.type==='end'||event.type==='status'&&['unconfirmed','failed'].includes(event.state??'')))
        this.store.remove('work','send:'+event.id)
      this.store.put('event',packet.id,packet)
      this.store.after(()=>this.send({type:'event',packet}))
    })
    const s=this.sessions.get(topic)
    if(!s)return
    if(event.type==='start')s.busy=true
    if(event.type==='end'||event.type==='status'&&event.state==='idle'){
      s.busy=false
      if(event.id)s.owned.delete(event.id)
    }
    if(event.type==='status' && event.state==='queue')s.queue=true
    if(event.type==='status' && event.state==='wait'){s.queue=false;s.busy=true}
    if(!s.starting && (!s.busy||s.queue))queueMicrotask(()=>void this.pump(topic))
  }
  async file(topic:string,file:FileRef){
    const url=new URL('/node/file',this.config.url)
    url.search=new URLSearchParams({id:file.path,topic}).toString()
    const res=await fetch(url,{headers:{authorization:'Bearer '+this.config.secret},redirect:'error',signal:AbortSignal.timeout(30000)})
    ensure(res.ok,'无法读取附件')
    const bytes=new Uint8Array(await res.arrayBuffer())
    ensure(bytes.byteLength<=MAX_UPLOAD,'附件太大')
    const folder=join(this.config.data,'attachments',uid())
    await mkdir(folder,{recursive:true,mode:0o700})
    const path=join(folder,basename(file.name).replace(/[^\p{L}\d._ -]/gu,'_')||'file')
    await writeFile(path,bytes,{flag:'wx',mode:0o600})
    return {...file,path}
  }
  async pump(topic:string){
    if(this.stopped||this.ws?.readyState!==WebSocket.OPEN)return
    let s=this.sessions.get(topic)
    if(s?.starting)return
    const job=this.store.list<Work>('work',topic).find(j=>j.phase==='ready')
    if(!job)return
    const {command,topic:t}=job
    if(command.op==='cancel'||command.op==='respond'){await this.control(job);return}
    if(s?.busy && !s.queue)return
    if(!s){
      s={starting:false,busy:false,queue:false,abort:new AbortController(),owned:new Set()}
      this.sessions.set(topic,s)
    }
    s.starting=true
    const session=s,link=this.ws
    const emit=(e:NativeEvent)=>{if(this.sessions.get(topic)===session)this.event(topic,e)}
    let attempted=false
    try{
      const d=this.config.drivers.find(d=>d.id===t.driver)
      ensure(d && this.config.folders.includes(t.cwd),'目标机器上的工具或目录已改变')
      if(!s.native){
        const grant=this.grants.get(topic)
        const mcp=grant?[{name:'tycho',command:process.execPath,args:[join(import.meta.dirname,'mcp-client.ts')],
          env:{TYCHO_MCP_URL:this.config.url,TYCHO_MCP_GRANT:grant}}]:undefined
        s.native=await d.open({mcp,command:d.command,args:d.args,env:d.env,cwd:t.cwd,
          thread:this.store.get<string>('thread',topic)??t.thread,settings:t.settings,signal:s.abort.signal},emit)
      }
      if(command.op==='observe'){
        if(this.stopped||this.ws!==link||this.ws.readyState!==WebSocket.OPEN)return
        this.store.remove('work',job.id)
        this.send({type:'accepted',id:job.id})
        return
      }
      if(s.busy && !s.queue)return
      const input=command.input
      if(s.native.prepare && !await s.native.prepare(input))return
      const files=input.files?await Promise.all(input.files.map(f=>this.file(topic,f))):undefined
      if(this.stopped||this.ws!==link||this.ws.readyState!==WebSocket.OPEN)return
      this.store.put('work',job.id,{...job,phase:'started'},topic)
      this.send({type:'accepted',id:job.id})
      attempted=true
      s.busy=true
      s.owned.add(input.id)
      await s.native.send({...input,files})
      // Keep the started marker through the final native receipt, even after enqueue.
    } catch(e){
      if(!this.stopped&&(attempted||this.ws===link&&link.readyState===WebSocket.OPEN)){
        this.store.write(()=>{
          this.store.remove('work',job.id)
          emit({type:'status',id:command.op==='send'?command.input.id:undefined,
            state:attempted?'unconfirmed':'failed',text:e instanceof Error?e.message:String(e)})
        })
        this.send({type:'accepted',id:job.id})
        if(command.op==='send')s.owned.delete(command.input.id)
        if(s.owned.size===0)s.busy=false
      }
    } finally{
      s.starting=false
      if(!this.stopped && (!s.busy||s.queue))queueMicrotask(()=>void this.pump(topic))
    }
  }
  async close(){
    this.stopped=true
    clearTimeout(this.reconnect)
    this.ws?.close()
    await Promise.allSettled([...this.sessions.values()].map(async s=>{s.abort.abort();await s.native?.close()}))
    this.store.close()
  }
}
