import { spawn, execFile } from 'node:child_process'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { randomUUID } from 'node:crypto'
import type { Emit, NativeConfig, NativeEvent, Option } from '../contracts/native.ts'

export type Row = Record<string,any>

export function help(cfg:NativeConfig, args:string[]):Promise<string> {
  const {command,cwd,env,signal}=cfg
  return new Promise(resolve=>{
    execFile(command,args,{cwd,env,signal,windowsHide:true,timeout:8000,encoding:'utf8'},
      (error,out,err)=>resolve(error?'':out+'\n'+err))
  })
}

// Each pipe owns only the process it started. Never kill by executable or directory.
export function pipe(cfg:NativeConfig,args:string[],receive:(msg:Row)=>void) {
  cfg.signal.throwIfAborted()
  const child=spawn(cfg.command,args,{cwd:cfg.cwd,env:cfg.env,windowsHide:true,stdio:'pipe'})
  const lines=createInterface({input:child.stdout,crlfDelay:Infinity})
  const {promise:done,resolve}=Promise.withResolvers<Error>()
  const exits=Promise.withResolvers<void>()
  let stopped=false, error:Error|undefined
  function fail(e:Error){
    if(error)return
    error=e
    resolve(e)
    void close()
  }
  child.stderr.resume()
  child.on('error',fail)
  child.stdin.on('error',fail)
  lines.on('error',fail)
  lines.on('line',line=>{
    let value
    try { value=JSON.parse(line) } catch { return } // Some CLIs print startup diagnostics here
    if(!stopped && value && typeof value==='object') {
      try {receive(value)} catch(e) {fail(e instanceof Error?e:Error(String(e)))}
    }
  })
  child.once('close',(code,signal)=>{
    cfg.signal.removeEventListener('abort',close)
    exits.resolve()
    fail(Error('原生程序已退出 ('+(signal??code)+')'))
  })
  function write(packet:Row) {
    if(stopped||!child.stdin.writable)throw error??Error('原生程序连接已断开')
    child.stdin.write(JSON.stringify(packet)+'\n')
  }
  async function close() {
    if(!stopped){
      stopped=true
      child.stdin.end()
      await Promise.race([exits.promise,delay(2000,undefined,{ref:false})])
      if(child.exitCode===null && child.signalCode===null)child.kill()
    }
    await exits.promise
  }
  cfg.signal.addEventListener('abort',close,{once:true})
  return {write,close,done}
}

export function menuOrder(options:Option[]) {
  const levels=['off','none','minimal','low','medium','high','xhigh','max','ultra']
  const index=(x:Option)=>levels.indexOf(x.id.toLowerCase())
  return options.every(v=>index(v)>=0)?options.slice().sort((a,b)=>index(a)-index(b)):options
}

// Only live, owner-local request handles can be answered. The public id never
// contains the provider id, which can be recycled after a process restart.
export function prompts(emit:Emit) {
  const active=new Map<string,{key:unknown,options:Option[],reply:(choice:string,value?:unknown)=>void}>()
  function forget(key?:unknown){
    for(const [request,entry] of active)if(key===undefined||key===entry.key) {
      active.delete(request)
      emit({type:'resolved',request})
    }
  }
  function ask(key:unknown,text:string,detail:unknown,options:Option[],reply:(choice:string,value?:unknown)=>void){
    forget(key)
    const request=randomUUID()
    active.set(request,{key,options,reply})
    emit({type:'request',request,text,detail,options})
  }
  async function respond(request:string,choice:string,value?:unknown){
    const entry=active.get(request)
    if(!entry||!entry.options.some(x=>x.id===choice))throw Error('申请或选项已失效')
    entry.reply(choice,value)
    forget(entry.key)
  }
  return {ask,forget,respond}
}

export function turns(emit:Emit) {
  let id:string|undefined, seen=false
  function post(e:NativeEvent){emit({...e,id,turn:id})}
  const questions=prompts(post)
  function start(){
    if(!seen){seen=true;post({type:'ack'});post({type:'start'})}
  }
  function begin(inputId:string){
    if(id)throw Error('原生回合仍在运行')
    id=inputId
    seen=false
  }
  function finish(state:string, detail?:unknown) {
    questions.forget()
    post({type:'end',state,detail})
    id=undefined
  }
  function reset(){questions.forget();id=undefined}
  return {get active(){return !!id},begin,start,post,finish,reset,...questions}
}
