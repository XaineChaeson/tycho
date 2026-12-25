import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { once } from 'node:events'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { turns, type Row } from './stdio.ts'
import type { NativeConfig, Input, Emit } from '../contracts/native.ts'

// DSH's ACP protocol does not expose permission presets. Its headless client
// accepts them for one invocation and resumes the same persisted native thread.
export async function headless(cfg:NativeConfig,emit:Emit,session:string,input:Input,
    mode:string,cancel:AbortSignal) {
  const actor=turns(emit),args=[...cfg.args??[]]
  const slot=args.indexOf('acp')
  if(slot>=0)args[slot]='headless'
  else args.push('headless')
  const folder=cfg.mcp?.length?await mkdtemp(join(tmpdir(),'dsh-mcp-')):undefined
  try{
    if(folder){
      const patch=join(folder,'mcp.yml')
      const insert=cfg.mcp!.map(({name,command,args,env},i)=>({
        id:'tycho-'+i,name:'@deepseek-ai/dsh-mcp-client',
        config:{serverName:name,transport:'stdio',command,args,env,failOnStartupError:true}
      }))
      await writeFile(patch,JSON.stringify([{insert}]),{mode:0o600,flag:'wx'})
      args.push('--patch',patch)
    }
    args.push('--json','--session-id',session,'--permission-mode',mode,'-')
    const signal=AbortSignal.any([cfg.signal,cancel])
    signal.throwIfAborted()
    const child=spawn(cfg.command,args,{signal,cwd:cfg.cwd,env:cfg.env,stdio:'pipe',windowsHide:true})
    let receipt:Row|undefined,problem:string|undefined,bound=false
    child.stderr.resume()
    child.stdin.on('error',()=>{problem='原生输入未确认'})
    actor.begin(input.id)
    const stream=createInterface({input:child.stdout,crlfDelay:Infinity})
    stream.on('line',line=>{
      let e:Row
      try{e=JSON.parse(line)}catch{return}
      if(e.type==='session')bound=e.sessionId===session
      if(e.type==='error')problem=e.message
      if(!bound)return
      if(e.type==='status'&&e.phase==='turn_start')actor.start()
      if(e.type==='text')actor.post({type:'delta',text:e.text})
      if(e.type==='tool_call'||e.type==='tool_result')actor.post({type:'progress',text:e.tool,detail:e})
      if(e.type==='final'&&e.sessionId===session)receipt=e
    })
    const closed=once(child,'close')
    child.stdin.end([input.text,...input.files?.map(f=>f.path)??[]].join('\n'))
    const [code]=await closed.catch(e=>{if(!signal.aborted)throw e;return [-1]})
    if(signal.aborted)return actor.finish('cancelled')
    if(!receipt)throw Error(problem??'DSH 尚未返回执行回执')
    const ok=code===0&&receipt.reason?.kind==='completed'
    actor.post({type:ok?'answer':'error',text:ok?receipt.text:receipt.reason?.error?.message??problem??'DSH 执行失败'})
    actor.finish(ok?'completed':'failed',{usage:receipt.usage})
  }finally{if(folder)await rm(folder,{recursive:true,force:true})}
}
