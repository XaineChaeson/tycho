import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { Control, Input, Open, Option } from '../contracts/native.ts'
import { help, menuOrder, pipe, turns, type Row } from './stdio.ts'

const choices=(help:string,flag:string):Option[]=>{
  const block=help.split(/\n(?=\s*-(?:\w, )?-[\w-]+)/).find(row=>row.includes('--'+flag+' '))
  const pick=block?.split('(').find(part=>part.includes(',')&&part.includes(')'))?.split(')')[0]
  return (pick??'').replace(/^choices:/,'').split(',').map(s=>s.trim().replaceAll('"',''))
    .filter(s=>/^[a-zA-Z][\w-]*$/.test(s)).map(id=>({id,label:id}))
}

export const open:Open=async(cfg,emit)=>{
  const helpText=await help(cfg,['--help'])
  const modes=choices(helpText,'permission-mode')
  const actor=turns(emit)
  let thread=cfg.thread, launched='',closed=false, partial='',last='',mode:string|undefined
  let models:Row[]=[],current:Record<string,string>={}
  let rpc:ReturnType<typeof pipe>|undefined
  let done=Promise.withResolvers<Row>()
  const pending=new Map<string,PromiseWithResolvers<Row>>()
  const temp=cfg.mcp?.length?await mkdtemp(join(tmpdir(),'tycho-mcp-')):undefined
  const configFile=temp?join(temp,'servers.json'):undefined
  function controls(){
    const all:Control[]=[]
    if(modes.length)all.push({id:'mode',label:'权限模式',current:mode,options:modes,scope:'launch'})
    const model=current.model??models[0]?.value
    if(models.length)all.push({id:'model',label:'模型',current:model,scope:'launch',
      options:models.map(v=>({id:v.value,label:v.displayName??v.value,description:v.description}))})
    const selected=models.find(v=>v.value===model)
    const efforts=selected?.supportedEffortLevels?.map((id:string)=>({id,label:id}))??
      (selected?.supportsEffort===false?[]:choices(helpText,'effort'))
    if(efforts.length)all.push({id:'effort',label:'推理强度',scope:'launch',current:current.effort,options:menuOrder(efforts)})
    emit({type:'controls',thread,controls:all})
  }
  function request(subtype:string) {
    const id=randomUUID(),wait=Promise.withResolvers<Row>()
    const timer=setTimeout(()=>wait.reject(Error('Claude 未确认 '+subtype)),30000)
    pending.set(id,wait)
    try{rpc!.write({type:'control_request',request_id:id,request:{subtype}})}
    catch(e){wait.reject(e)}
    return wait.promise.finally(()=>{clearTimeout(timer);pending.delete(id)})
  }
  function reply(id:string,response:Row){
    rpc!.write({type:'control_response',response:{request_id:id,...response}})
  }
  function permit(id:string,req:Row){
    if(!actor.active||req?.subtype!=='can_use_tool')return reply(id,{subtype:'error',error:'Unsupported control request'})
    actor.start()
    const {tool_name:tool,input,tool_use_id:toolUseID}=req
    const questions=tool==='AskUserQuestion'?input?.questions:undefined
    const options=questions?[{id:'answer',label:'回答'},{id:'deny',label:'取消'}]:
      [{id:'allow',label:'允许这一次'},{id:'deny',label:'拒绝'}]
    actor.ask(id,questions?'需要你的回答':tool,{tool,input,questions,reason:req.decision_reason},options,(choice,value)=>{
      if(choice==='deny')return reply(id,{subtype:'success',response:{behavior:'deny',message:'User declined',toolUseID}})
      let updatedInput=input
      if(questions){
        const answers=Object.fromEntries(questions.map((q:Row,i:number)=>{
          const result=Array.isArray(value)?value[i]:(value as Row)?.[q.id||q.question]
          const answer=q.multiSelect&&Array.isArray(result)&&result.every(v=>typeof v==='string')?result.join(', '):result
          if(typeof answer!=='string'||!answer.trim())throw Error('请填写回答')
          return [q.question,answer]
        }))
        updatedInput={...input,answers}
      }
      reply(id,{subtype:'success',response:{behavior:'allow',updatedInput,toolUseID}})
    })
  }
  function receive(e:Row){
    if(e.type==='control_response'){
      const r=e.response
      const wait=pending.get(r?.request_id)
      if(r?.subtype==='success')wait?.resolve(r.response??{})
      else wait?.reject(Error(r?.error??'原生控制请求未完成'))
      return
    }
    if(e.type==='control_request')return permit(e.request_id,e.request)
    if(e.type==='control_cancel_request')return actor.forget(e.request_id)
    if(e.session_id&&thread&&thread!==e.session_id)throw Error('Claude 返回了其他会话')
    if(e.session_id&&!thread){thread=e.session_id;emit({type:'thread',thread})}
    if(e.type==='system'&&e.subtype==='init'){
      mode=e.permissionMode??mode
      controls()
    }
    if(!actor.active)return
    if(e.type==='stream_event'){
      actor.start()
      const piece=e.event?.delta
      if(piece?.type==='text_delta'){
        partial+=piece.text
        actor.post({type:'delta',text:piece.text})
      }
    }else if(e.type==='assistant'){
      actor.start()
      last=''
      for(const part of e.message?.content??[]){
        if(part.type==='text')last+=part.text
        if(part.type==='tool_use')actor.post({type:'progress',text:part.name,detail:part})
      }
      if(!partial&&last)actor.post({type:'delta',text:last})
      partial=''
    }else if(e.type==='user'&&e.tool_use_result){
      actor.post({type:'progress',detail:e.tool_use_result})
    }else if(e.type==='result')done.resolve(e)
  }
  async function connect(settings:Record<string,string>){
    const {mode:desired,model,effort}=settings
    const tag=JSON.stringify([desired,model,effort])
    if(rpc&&tag===launched)return
    if(desired&&modes.length&&!modes.some(o=>o.id===desired))throw Error('Claude 不支持此权限模式')
    if(rpc)await rpc.close()
    mode=desired
    current=settings
    const args=[...cfg.args??[],'--print','--input-format','stream-json','--output-format','stream-json','--verbose',
      '--include-partial-messages','--permission-prompt-tool','stdio']
    if(configFile)args.push('--mcp-config',configFile)
    if(desired)args.push('--permission-mode',desired)
    if(model)args.push('--model',model)
    if(effort)args.push('--effort',effort)
    if(thread)args.push('--resume',thread)
    const child=rpc=pipe(cfg,args,receive)
    child.done.then(reason=>{
      if(child!==rpc)return
      rpc=undefined
      for(const w of pending.values())w.reject(reason)
      if(actor.active)done.reject(reason)
    })
    try{
      const info=await request('initialize')
      models=info.models??[]
      launched=tag
      controls()
    }catch(e){await child.close();throw e}
  }
  async function close(){
    closed=true
    await rpc?.close()
    if(configFile&&temp){
      await rm(configFile,{force:true})
      await rm(temp,{recursive:true,force:true})
    }
  }
  try{
    if(configFile){
      const servers=Object.fromEntries(cfg.mcp!.map(({name,...rest})=>[name,{type:'stdio',...rest}]))
      await writeFile(configFile,JSON.stringify({mcpServers:servers}),{mode:0o600,flag:'wx'})
    }
    await connect(cfg.settings??{})
  }catch(e){await close();throw e}
  return {
    async send(input:Input){
      if(closed||actor.active)throw Error('会话已关闭或仍在运行')
      await connect(input.settings??cfg.settings??{})
      const content:Row[]=[{type:'text',text:input.text}]
      for(const f of input.files??[]){
        const image=f.mime?.startsWith('image/')
        if(image||f.mime==='application/pdf'){
          const data=(await readFile(f.path)).toString('base64')
          content.push({type:image?'image':'document',source:{type:'base64',media_type:f.mime,data}})
        }else content.push({type:'text',text:f.name+'\n'+f.path})
      }
      actor.begin(input.id)
      partial=last=''
      done=Promise.withResolvers<Row>()
      try{
        rpc!.write({type:'user',session_id:thread??'',parent_tool_use_id:null,message:{role:'user',content}})
        const result=await done.promise
        actor.start()
        const failure=result.is_error||result.subtype!=='success'
        const text=result.result||result.errors?.join('\n')||last||partial
        actor.post({type:failure?'error':'answer',text})
        actor.finish(failure?'failed':'completed',{usage:result.usage,cost:result.total_cost_usd})
      }finally{actor.reset()}
    },
    async cancel(){if(actor.active)await request('interrupt')},
    respond:actor.respond,close,
  }
}
