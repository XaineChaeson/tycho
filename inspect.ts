import {discover,signInArgs} from './identity/discover.ts'
import {readdir,realpath,stat} from 'node:fs/promises'
import {isAbsolute,join,relative,dirname,sep} from 'node:path'
import {spawn} from 'node:child_process'
import {stripVTControlCharacters} from 'node:util'
import {ensure,uid} from './store.ts'
import type {NodeConfig} from './node.ts'
import type {Route} from './server.ts'

export function inside(root:string,target:string){
  const path=relative(root,target)
  return !isAbsolute(path)&&path!=='..'&&!path.startsWith('..'+sep)
}
type Login={driver:string,state:string,text:string,url?:string,until:number}
export class Inspector {
  onChange:()=>void
  constructor(onChange:()=>void){this.onChange=onChange}
  logins=new Map<string,Login>()
  async run(cfg:NodeConfig,op:string,arg:string){
    if(op==='operation')return (await import('./operations/execute.ts')).execute(cfg,arg)
    if(op==='capture'||op==='activity'||op==='prepare'){
      const {cwd,files,snapshot,id}=JSON.parse(arg)
      ensure(cfg.folders.includes(cwd),'只允许在登记目录进行移交')
      const git=await import('./transfer/index.ts')
      if(op==='activity')return git.activity(cwd)
      if(op==='capture')return git.capture(cwd,files,12*1024*1024)
      const result=await git.prepare(cwd,snapshot,id,12*1024*1024)
      if(!cfg.folders.includes(result.path))cfg.folders.push(result.path)
      return result
    }
    if(op==='directories'){
      const path=await realpath(arg||cfg.folders[0])
      const roots=await Promise.all(cfg.folders.map(p=>realpath(p)))
      const root=roots.find(r=>inside(r,path))
      ensure(root,'只能查看已登记工作目录')
      const folders:string[]=[],files:{name:string,size:number}[]=[]
      for(const entry of (await readdir(path,{withFileTypes:true})).slice(0,2000)){
        if(entry.isDirectory())folders.push(entry.name)
        if(entry.isFile())files.push({name:entry.name,size:(await stat(join(path,entry.name)).catch(()=>null))?.size??0})
      }
      return {path,folders,files,parent:path===root?undefined:dirname(path)}
    }
    for(const [key,state] of this.logins)if(state.until<Date.now())this.logins.delete(key)
    if(op==='loginStatus'){
      const login=this.logins.get(arg)
      ensure(login,'登录请求已过期')
      return login
    }
    const driver=cfg.drivers.find(d=>d.id===arg)
    const args=driver&&signInArgs(driver)
    ensure(op==='login'&&driver&&args,'该工具需在执行机的原生客户端登录')
    for(const [id,item] of this.logins)if(item.driver===arg&&item.state==='waiting')return {id}
    const id=uid()
    const state:Login={driver:arg,state:'waiting',text:'请在执行机上完成原生登录',until:Date.now()+600000}
    this.logins.set(id,state)
    const child=spawn(driver.command,args,{env:driver.env,cwd:cfg.folders[0],windowsHide:true,timeout:540000,stdio:['ignore','pipe','pipe']})
    const consume=(chunk:Buffer)=>{
      const text=stripVTControlCharacters(chunk.toString())
      const link=text.match(/https:\/\/[^\s<>"']+/)?.[0]
      if(link)state.url=link
      const deviceCode=text.match(/\b[A-Z0-9]{4}-[A-Z0-9]{4}\b/)?.[0]
      if(deviceCode)state.text='原生登录验证码 '+deviceCode
    }
    child.stdout.on('data',consume)
    child.stderr.on('data',consume)
    const ended=async(success:boolean)=>{
      if(state.state!=='waiting')return
      delete state.url
      state.state=success?'completed':'failed'
      state.text=success?'原生登录已完成，请刷新账号列表':'登录未完成，请在执行机核对'
      if(success){
        Object.assign(driver,{account:undefined,identity:undefined,login:undefined},await discover(driver).catch(()=>({})))
        this.onChange()
      }
    }
    child.on('error',()=>ended(false))
    child.on('close',code=>ended(code===0))
    return {id}
  }
}
export const route:Route=async({hub,login,store,body:b,method,url})=>{
  const {pathname:p,searchParams:q}=url
  if(method==='POST'){
    if(p==='/api/sign-in'){
      const {id}=await hub.query(b.node,'login',b.driver)
      store.put('login',id,{node:b.node,browser:login})
      return {id}
    }
    if(p==='/api/revoke'){
      store.remove('browser',b.id)
      return {ok:true}
    }
    return
  }
  if(p==='/api/sign-in'){
    const id=q.get('id')??''
    const info=store.need<{node:string,browser:string}>('login',id)
    ensure(info.browser===login,'此请求属于另一个控制台',403)
    return hub.query(info.node,'loginStatus',id)
  }
  if(p==='/api/directories')return hub.query(q.get('node')??'','directories',q.get('path')??'')
  if(p==='/api/files')return store.list('file',q.get('project')??'')
  if(p==='/api/search'){
    const term=q.get('q')?.trim()
    if(!term)return []
    return store.db.prepare(`SELECT seq,topic,time,data FROM events WHERE json_extract(data,'$.type') IN ('user','answer')
       AND instr(lower(json_extract(data,'$.text')),lower(?))>0 ORDER BY seq DESC LIMIT 100`).all(term)
       .map(({seq,topic,time,data})=>({...JSON.parse(String(data)),seq,topic,time}))
  }
  if(p==='/api/inbox'){
    const pending=store.list<{topic:string,request:string}>('pending')
    const find=store.db.prepare(`SELECT seq,time,data FROM events WHERE topic=? AND json_extract(data,'$.type')='request'
      AND json_extract(data,'$.request')=? ORDER BY seq DESC LIMIT 1`)
    return pending.map(({topic,request})=>{
      const row=find.get(topic,request)!
      return {...JSON.parse(String(row.data)),seq:row.seq,time:row.time,topic}
    })
  }
  if(p==='/api/admin'){
    const rows=store.db.prepare("SELECT id,data FROM record WHERE kind='browser'").all()
    return {sessions:rows.map(r=>({...JSON.parse(String(r.data)),id:r.id,current:r.id===login})).filter(s=>s.expires>Date.now()),
      version:'3.0.0-dev.0',uptime:process.uptime(),connectionCount:hub.live.size,
      receipts:store.db.prepare("SELECT data FROM record WHERE kind='receipt' ORDER BY rowid DESC LIMIT 200").all()
        .map(r=>JSON.parse(String(r.data)))}
  }
}
