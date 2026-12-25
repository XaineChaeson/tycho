import { pipe,type Row } from './stdio.ts'
import type { NativeConfig } from '../contracts/native.ts'

export class Rejected extends Error {
  code:number
  constructor(e:Row) {
    super(e.message || 'Codex 拒绝了请求')
    this.code=e.code
  }
}

// Losing a pipe is not a refusal. Recover with the original client message id.
export async function connect(cfg:NativeConfig, receive:(method:string,p:Row,id?:number|string)=>void,
  onExit:(reason:Error)=>void) {
  const pending=new Map<number,(packet:Row)=>void>()
  let next=1, closing=false
  const io=pipe(cfg,['app-server',...cfg.args??[]],packet=>{
    if(packet.method) receive(packet.method,packet.params??{},packet.id)
    else pending.get(packet.id)?.(packet)
  })
  void io.done.then(reason=>{
    for(const finish of pending.values()) finish({reason})
    if(!closing&&!cfg.signal.aborted)onExit(reason)
  })
  function call(method:string,params:Row={}) {
    return new Promise<Row>((resolve,reject)=>{
      const id=next++
      const timer=setTimeout(()=>finish({reason:new Error('Codex '+method+' 尚无回执')}),30_000)
      function finish({reason,error,result}:Row) {
        pending.delete(id)
        clearTimeout(timer)
        if(reason||error)reject(reason??new Rejected(error))
        else resolve(result??{})
      }
      pending.set(id,finish)
      try{io.write({method,id,params})}catch(reason){finish({reason})}
    })
  }
  function close(){closing=true;return io.close()}
  try{
    await call('initialize',{clientInfo:{name:'tycho',version:'3'},capabilities:{experimentalApi:true}})
    io.write({method:'initialized'})
    return {call,write:io.write,close}
  }catch(e){await close();throw e}
}
export type Client = Awaited<ReturnType<typeof connect>>
