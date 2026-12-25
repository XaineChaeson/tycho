import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { readFile,writeFile,mkdir } from 'node:fs/promises'
import { join,basename } from 'node:path'
import { WebSocketServer, WebSocket } from 'ws'
import { Hub,type Change,type Connection } from './hub.ts'
import { Store,ensure,Fault,required,uid } from './store.ts'
import { MAX_UPLOAD,sizeLimit,type ToHost } from './protocol.ts'
import type { FileRef,Topic } from './api.ts'

function fileType(bytes:Buffer,mime:string|undefined){
  const prefix=bytes.subarray(0,16).toString('hex')
  if(prefix.startsWith('89504e470d0a1a0a'))return 'image/png'
  if(prefix.startsWith('ffd8ff'))return 'image/jpeg'
  if(/^474946383[79]61/.test(prefix))return 'image/gif'
  if(/^52494646.{8}57454250/.test(prefix))return 'image/webp'
  if(prefix.startsWith('255044462d'))return 'application/pdf'
  if(mime && ['application/json','text/csv','text/markdown','text/plain'].includes(mime))return mime
  return 'application/octet-stream'
}
type StoredFile=FileRef & {project:string,size:number}
type Login={expires:number,device:string}
export type Request={url:URL,method:string,req:IncomingMessage,res:ServerResponse,body:any,hub:Hub,store:Store,login:string,data:string}
export type Route=(r:Request)=>unknown
export type Config={data:string,secret:string,nodes:Record<string,string>,port?:number,assets?:string,routes?:Route[],publicRoute?:Route}
const hash=(s:string)=>createHash('sha256').update(s).digest('hex')
const assets:Record<string,string>={'index.html':'text/html','app.js':'text/javascript','style.css':'text/css','app.css':'text/css','favicon.svg':'image/svg+xml',
  'manifest.webmanifest':'application/manifest+json','sw.js':'text/javascript','icon-192.png':'image/png','icon-512.png':'image/png'}
export async function content(req:IncomingMessage,limit:number){
  const parts:Buffer[]=[]
  let length=0
  for await(const chunk of req){
    ensure((length+=chunk.length)<=limit,'内容超出大小限制',413)
    parts.push(chunk)
  }
  return Buffer.concat(parts)
}
export function json(res:ServerResponse,body:unknown){
  res.setHeader('Content-Type','application/json; charset=utf-8')
  res.end(JSON.stringify(body))
}
export class Host {
  config:Config
  hub:Hub
  store:Store
  sockets=new WebSocketServer({noServer:true,maxPayload:sizeLimit})
  server=createServer((req,res)=>void this.http(req,res))
  clients=new Map<ServerResponse,string>()
  private pulse:NodeJS.Timeout
  private grants=new Map<string,string>()
  private authorized=new Map<string,string>()
  constructor(config:Config){
    ensure(config.secret.length>=16,'需要至少 16 位的控制台密钥')
    this.config=config
    for(const [node,secret] of Object.entries(config.nodes)){
      ensure(secret.length>=16 && secret!==config.secret && !this.authorized.has(hash(secret)),'机器需要独立的连接密钥')
      this.authorized.set(hash(secret),node)
    }
    this.store=new Store(join(config.data,'host.db'))
    this.hub=new Hub(this.store)
    this.server.on('upgrade',(req,socket,head)=>{
      const node=this.identify(req)
      if(!node||req.url!=='/link'||req.headers.origin){socket.destroy();return}
      this.sockets.handleUpgrade(req,socket,head,ws=>this.attach(node,ws))
    })
    this.pulse=setInterval(()=>{
      for(const [res,id] of this.clients){
        if(this.signedIn(id))res.write(': ping\n\n')
        else res.end()
      }
      for(const ws of this.sockets.clients)ws.ping()
    },15000)
    this.pulse.unref()
  }
  identify(req:IncomingMessage){
    const auth=req.headers.authorization
    return auth?.startsWith('Bearer ')?this.authorized.get(hash(auth.slice(7))):undefined
  }
  attach(node:string,ws:WebSocket){
    const link:Connection={deliver:msg=>{
      if(ws.readyState!==WebSocket.OPEN)return
      if(msg.type==='job'){
        const topic=msg.job.topic
        const p=this.store.need<import('./api.ts').Project>('project',topic.project)
        if(p.mcp){
          let grant=this.grants.get(topic.id)
          if(!grant||!this.store.get('scope',hash(grant))){
            grant=randomBytes(32).toString('hex')
            this.grants.set(topic.id,grant)
            this.store.put('scope',hash(grant),{topic:topic.id,node},topic.project)
          }
          msg={...msg,grant}
        }
      }
      ws.send(JSON.stringify(msg))
    },close:()=>ws.close()}
    let ready=false
    ws.on('message',raw=>{
      try{
        const msg:ToHost=JSON.parse(raw.toString())
        if(msg.type==='hello'&&!ready){
          ensure(msg.machine.id===node&&Array.isArray(msg.machine.drivers)&&Array.isArray(msg.machine.folders),'机器登记已变化')
          this.hub.connect(msg.machine,link)
          ready=true
          return
        }
        ensure(this.hub.live.get(node)===link,'连接失效')
        if(msg.type==='profile'){
          ensure(msg.machine.id===node,'机器标识已更改')
          this.store.put('machine',node,msg.machine)
          this.hub.changed()
        }
        if(msg.type==='result'){
          const call=this.hub.probe.get(msg.id)
          if(call?.node===node){
            if(msg.error)call.reject(new Fault(msg.error))
            else call.resolve(msg.value)
          }
        }
        if(msg.type==='accepted')this.hub.accepted(node,msg.id)
        if(msg.type==='event'){
          this.hub.receive(node,msg.packet)
          link.deliver({type:'stored',id:msg.packet.id})
        }
      }catch{ws.close(1008)}
    })
    ws.on('close',()=>this.hub.disconnect(node,link))
    ws.on('error',()=>ws.terminate())
  }
  async listen(){
    this.server.listen(this.config.port??0,'127.0.0.1')
    await once(this.server,'listening')
    const addr=this.server.address()
    ensure(addr && typeof addr!=='string','本地监听失败')
    return 'http://127.0.0.1:'+addr.port
  }
  onClose:(()=>void)[]=[]
  async close(){
    for(const fn of this.onClose.splice(0))fn()
    clearInterval(this.pulse)
    for(const res of this.clients.keys())res.end()
    this.hub.live.clear()
    for(const ws of this.sockets.clients)ws.terminate()
    this.sockets.close()
    await new Promise<void>(resolve=>this.server.close(()=>resolve()))
    this.store.close()
  }
  signedIn(id:string){
    const login=this.store.get<Login>('browser',id)
    return login && login.expires>Date.now()
  }
  async file(id:string,res:ServerResponse,topic?:Topic){
    const file=this.store.need<StoredFile>('file',id)
    ensure(!topic||topic.project===file.project,'附件不属于当前项目',403)
    const bytes=await readFile(join(this.config.data,'files',file.path))
    res.setHeader('Content-Disposition',"attachment; filename*=UTF-8''"+encodeURIComponent(file.name))
    res.setHeader('Content-Type','application/octet-stream')
    res.end(bytes)
  }
  stream(res:ServerResponse,id:string,after:number){
    res.writeHead(200,{'Content-Type':'text/event-stream','X-Accel-Buffering':'no'})
    res.write(': connected\n\n')
    const write=(item:Change)=>{
      const id=item.type==='entry'?item.entry.seq:item.seq
      if(res.writableLength>2**22){res.destroy();return}
      res.write('id: '+id+'\ndata: '+JSON.stringify(item)+'\n\n')
    }
    this.clients.set(res,id)
    res.on('close',()=>{this.hub.listeners.delete(write);this.clients.delete(res)})
    for(const item of this.hub.read(after))write(item)
    this.hub.listeners.add(write)
  }
  async http(req:IncomingMessage,res:ServerResponse){
    const {config,hub,store}=this
    let writing=false
    res.setHeader('Cache-Control','no-store')
    res.setHeader('X-Content-Type-Options','nosniff')
    res.setHeader('Content-Security-Policy',"default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; frame-ancestors 'none'; base-uri 'none'; object-src 'none'; form-action 'self'")
    try{
      const url=new URL(req.url??'/','http://localhost')
      const path=url.pathname
      if(req.method==='POST'&&!['/api/maintenance','/api/logout'].includes(path)){
        ensure(!hub.paused,'系统正在维护',503)
        writing=true
        hub.activeWrites++
      }
      const q=(key:string)=>required(url.searchParams.get(key),key)
      const method=req.method||'GET'
      const name=path==='/'?'index.html':path.slice(1)
      if(method==='GET' && Object.hasOwn(assets,name)){
        const bytes=await readFile(join(config.assets??join(import.meta.dirname,'dist'),name))
        res.setHeader('Content-Type',assets[name]+'; charset=utf-8')
        res.end(bytes);return
      }
      const login=hash(req.headers.cookie?.match(/(?:^|;\s*)tycho=([a-f0-9]+)/)?.[1]??'')
      const request:Request={url,req,res,method,body:undefined,hub,store,login,data:config.data}
      if(config.publicRoute){
        const result=await config.publicRoute(request)
        if(res.headersSent)return
        if(result!==undefined)return json(res,result)
      }
      if(path==='/node/file'&&method==='GET'){
        const t=store.need<Topic>('topic',q('topic'))
        ensure(this.identify(req)===t.node,'没有该话题的附件访问权',403)
        await this.file(q('id'),res,t);return
      }
      ensure(method==='GET'||method==='POST'&&req.headers['x-tycho']==='1','请求来源无效',403)
      if(req.headers.origin)ensure(new URL(req.headers.origin).host===req.headers.host,'请求来源不匹配',403)
      const post=method==='POST'
      const parse=async()=>{
        const bytes=await content(req,2*1024*1024)
        try{const v=JSON.parse(bytes.toString()||'{}');if(v&&typeof v==='object'&&!Array.isArray(v))return v}catch{}
        throw new Fault('请求格式不正确')
      }
      if(post&&path==='/api/login'){
        const body=await parse()
        ensure(typeof body.secret==='string'&&hash(body.secret)===hash(config.secret),'连接密钥不正确',401)
        const token=randomBytes(32).toString('hex')
        store.put<Login>('browser',hash(token),{expires:Date.now()+86400000,device:req.headers['user-agent']?.slice(0,240)??''})
        res.setHeader('Set-Cookie','tycho='+token+'; Path=/; HttpOnly; SameSite=Strict; Max-Age=86400')
        return json(res,{ok:true})
      }
      ensure(this.signedIn(login),'请连接控制台',401)
      if(post&&path==='/api/logout'){
        store.remove('browser',login)
        for(const [other,id] of this.clients)if(id===login)other.end()
        res.setHeader('Set-Cookie','tycho=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0')
        return json(res,{ok:true})
      }
      if(post&&path==='/api/upload'){
        const project=store.need<ProjectId>('project',q('project')).id
        const bytes=await content(req,MAX_UPLOAD)
        const folder=join(config.data,'files')
        await mkdir(folder,{recursive:true,mode:0o700})
        const file:StoredFile={path:uid(),project,name:basename(q('name')).slice(0,210),size:bytes.length,mime:fileType(bytes,req.headers['content-type'])}
        await writeFile(join(folder,file.path),bytes,{mode:0o600,flag:'wx'})
        return json(res,store.put('file',file.path,file,project))
      }
      if(!post&&path==='/api/file'){await this.file(q('id'),res);return}
      const after=Number(req.headers['last-event-id']||url.searchParams.get('after')||0)
      if(!post&&path==='/api/stream')return this.stream(res,login,after)
      if(!post&&path==='/api/state')return json(res,hub.state())
      if(!post&&path==='/api/entries')return json(res,hub.read(after,q('topic')).map(item=>item.type==='entry'?item.entry:null))
      if(post){
        const b=request.body=await parse()
        if(path==='/api/project')return json(res,store.write(()=>hub.project(b)))
        if(path==='/api/topic')return json(res,store.write(()=>hub.topic(b)))
        if(path==='/api/observe')return json(res,{observing:hub.observe(required(b.topic))})
        if(path==='/api/send')return json(res,hub.send(b))
        if(path==='/api/respond'||path==='/api/cancel'){
          store.write(()=>{
            const t=store.need<Topic>('topic',required(b.topic))
            if(path==='/api/respond')hub.answer(t.id,required(b.request),b.choice,b.value)
            else{
              ensure(hub.live.has(t.node),'执行节点离线，无法取消',409)
              hub.command(t,{op:'cancel'})
            }
          })
          return json(res,{ok:true})
        }
      }
      for(const route of config.routes??[]){
        const reply=await route(request)
        if(res.headersSent)return
        if(reply!==undefined)return json(res,reply)
      }
      throw new Fault('找不到此功能',404)
    }catch(e){
      if(res.headersSent){res.end();return}
      res.statusCode=e instanceof Fault?e.status:500
      json(res,{error:e instanceof Fault?e.message:'请求处理失败'})
    } finally{if(writing)hub.activeWrites--}
  }
}
type ProjectId={id:string}
