import { pathToFileURL } from 'node:url'
import { readFile } from 'node:fs/promises'
import { help, menuOrder, pipe, turns, type Row } from './stdio.ts'
import type { Control, Emit, Input, NativeConfig, Open, Option } from '../contracts/native.ts'

const turboFlag='--dangerously-skip-permissions'
export const open:Open=async (cfg,emit)=>{
  const args=[...cfg.args??[]]
  if(args.includes(turboFlag))throw Error('请在会话中选择 Turbo')
  const acp=args.includes('acp')?args:[...args,'acp','--stdio']
  const usage=await help(cfg,['acp','--help'])
  const options:Option[]=/^\s*--dangerously-skip-permissions(?:\s|$)/m.test(usage)?
    [{id:'turbo',label:'Turbo',description:'Antigravity 会跳过大多数权限确认。仅在可信环境中使用。'}]:[]
  return openACP(cfg,emit,options,mode=>({args:mode==='turbo'?[...acp,turboFlag]:acp}))
}

function select(items:Row[],group=''):Option[] {
  return items.flatMap((v):Option[]=>{
    if(Array.isArray(v.options))return select(v.options,v.name??v.group)
    const id=v.value??v.modeId??v.modelId
    return typeof id==='string'?[{id,label:(group?group+' / ':'')+(v.name||id),description:v.description}]:[]
  })
}
const key=(id:string)=>['thought_level','reasoning_effort'].includes(id)?'effort':id

export async function openACP(cfg:NativeConfig,emit:Emit,launchOptions:Option[],
    launch:(mode:string|undefined)=>{args:string[],env?:NodeJS.ProcessEnv}){
  let thread=cfg.thread, processMode:string|undefined, closed=false
  let child:ReturnType<typeof pipe>|undefined
  let sequence=0,answer='',caps:Row={}
  const actor=turns(emit)
  const pending=new Map<number,{resolve:(result:Row)=>void,reject:(error:Error)=>void}>()
  const fields=new Map<string,{control:Control,id:string,api:string}>()
  const tools=new Map<string,Row>()
  const publish=()=>{
    const display=new Map([...fields].map(([k,v])=>[k,v.control]))
    if(launchOptions.length){
      const base=display.get('mode')
      const options=[...base?.options??[],...launchOptions.filter(o=>!base?.options.some(x=>x.id===o.id))]
      display.set('mode',{id:'mode',label:base?.label??'权限模式',scope:processMode||!base?'launch':'session',
        options,current:processMode??base?.current})
    }
    emit({type:'controls',thread,controls:[...display.values()]})
  }
  // A config response and later notifications can arrive in the same read.
  // Apply both synchronously in wire order, before resolving the waiting call.
  function ingest(data:Row){
    if(Array.isArray(data.configOptions)){
      fields.clear()
      for(const field of data.configOptions){
        if(!field?.id||!Array.isArray(field.options))continue
        const id=key(field.id),options=select(field.options)
        fields.set(id,{id:field.id,api:'config',control:{id,label:field.name??id,current:field.currentValue,
          options:id==='effort'?menuOrder(options):options,scope:'session'}})
      }
    }
    for(const id of ['mode','model']){
      const group=data[id+'s']
      const options=group?.[id==='model'?'availableModels':'availableModes']
      if(!fields.has(id)&&Array.isArray(options))fields.set(id,{id,api:id,control:{id,label:id,
        current:group[id==='model'?'currentModelId':'currentModeId'],options:select(options),scope:'session'}})
      const current=id==='model'?data.currentModelId:data.currentModeId
      if(typeof current==='string'&&fields.has(id))fields.get(id)!.control.current=current
    }
    if(data.configOptions||data.models||data.modes||data.currentModeId||data.currentModelId)publish()
  }
  function receive(msg:Row){
    const {method,params:p={},id}=msg
    if(!method){
      const request=pending.get(id)
      if(!request)return
      pending.delete(id)
      if(msg.error)request.reject(Error(String(msg.error.message??msg.error.code)))
      else {
        try{ingest(msg.result??{});request.resolve(msg.result??{})}
        catch(e){request.reject(e as Error)}
      }
      return
    }
    if(id!=null){
      const send=(value:Row)=>child?.write({jsonrpc:'2.0',id,...value})
      if(method!=='session/request_permission')return send({error:{code:-32601,message:'Method unavailable'}})
      if(!actor.active||p.sessionId!==thread)return send({result:{outcome:{outcome:'cancelled'}}})
      const raw=p.toolCall??{}, call={...tools.get(raw.toolCallId),...raw}
      const options:Option[]=(p.options??[]).map((o:Row)=>({id:o.optionId,label:o.name,description:o.kind}))
      actor.start()
      actor.ask(id,call.title||call.name||'原生工具申请',
        {tool:call.name??call.kind,input:call.rawInput,call},options,choice=>
          send({result:{outcome:{outcome:'selected',optionId:choice}}}))
      return
    }
    if(method==='$/cancel_request'||method==='$/cancelRequest')return actor.forget(p.requestId??p.id)
    if(method!=='session/update'||!p.update||(thread&&p.sessionId!==thread))return
    const u=p.update,kind=u.sessionUpdate
    if(kind==='config_option_update'||kind==='current_mode_update')return ingest(u)
    if(!actor.active)return
    if(kind==='agent_message_chunk'){
      actor.start()
      const text=u.content?.text
      if(typeof text==='string'){answer+=text;actor.post({type:'delta',text})}
      else actor.post({type:'progress',detail:u.content})
    }else if(kind==='tool_call'||kind==='tool_call_update'){
      actor.start()
      const call={...tools.get(u.toolCallId),...u}
      tools.set(u.toolCallId,call)
      actor.post({type:'progress',state:call.status,text:call.title||call.name||call.kind,detail:call})
    }else if(kind==='agent_thought_chunk'||kind==='plan'){
      actor.start()
      actor.post({type:'progress',text:u.content?.text,detail:kind==='plan'?u:undefined})
    }
  }
  function call(method:string,params:Row,timeout=30000){
    const id=++sequence,wait=Promise.withResolvers<Row>()
    const timer=timeout?setTimeout(()=>wait.reject(Error(method+' 未收到响应')),timeout):undefined
    pending.set(id,wait)
    try{child!.write({jsonrpc:'2.0',id,method,params})}
    catch(e){wait.reject(e)}
    return wait.promise.finally(()=>{clearTimeout(timer);pending.delete(id)})
  }
  function launchMode(value?:string){
    return launchOptions.some(x=>x.id===value)?value:undefined
  }
  async function stop(){
    const old=child
    if(!old)return
    if(thread&&caps.sessionCapabilities?.close&&!actor.active)
      await call('session/close',{sessionId:thread},2000).catch(()=>{})
    await old.close()
    if(old===child)child=undefined
  }
  async function connect(mode?:string){
    await stop()
    fields.clear()
    processMode=mode
    const {args,env}=launch(mode)
    const owner=pipe({...cfg,env:env??cfg.env},args,receive)
    child=owner
    owner.done.then(reason=>{
      if(owner!==child)return
      child=undefined
      for(const wait of pending.values())wait.reject(reason)
    })
    try{
      const info=await call('initialize',{protocolVersion:1,clientInfo:{name:'tycho',version:'3'},clientCapabilities:{}})
      caps=info.agentCapabilities??{}
      const method=!thread?'new':caps.sessionCapabilities?.resume?'resume':'load'
      const mcpServers=(cfg.mcp??[]).map(s=>({...s,env:Object.entries(s.env).map(([name,value])=>({name,value}))}))
      const session=await call('session/'+method,{cwd:cfg.cwd,mcpServers,sessionId:thread})
      if(!thread)thread=session.sessionId
      if(!thread||session.sessionId&&session.sessionId!==thread)throw Error('未接续指定的原生会话')
      emit({type:'thread',thread})
      publish()
    } catch(e){await owner.close();throw e}
  }
  async function configure(settings:Record<string,string>){
    const mode=launchMode(settings.mode)
    if(!child||mode!==processMode)await connect(mode)
    for(const id of new Set(['model','effort','mode',...fields.keys()])){
      const value=settings[id],f=fields.get(id)
      if(!value||value===f?.control.current||id==='mode'&&mode)continue
      if(!f||!f.control.options.some(x=>x.id===value))throw Error('当前原生会话不支持 '+id+' = '+value)
      const data=f.api==='config'?{configId:f.id,value}:{[id+'Id']:value}
      await call('session/set_'+(f.api==='config'?'config_option':id),{sessionId:thread,...data})
      const next=fields.get(id)
      if(next===f&&f.api!=='config'){f.control.current=value;publish()}
      else if(next?.control.current!==value)throw Error('原生会话未切换 '+id)
    }
  }
  async function prompt(input:Input){
    const content:Row[]=[{type:'text',text:input.text}]
    for(const file of input.files??[]){
      if(file.mime?.startsWith('image/')&&caps.promptCapabilities?.image)
        content.push({type:'image',mimeType:file.mime,data:(await readFile(file.path)).toString('base64')})
      else content.push({type:'resource_link',uri:pathToFileURL(file.path).href,name:file.name,mimeType:file.mime})
    }
    return content
  }
  await connect(launchMode(cfg.settings?.mode))
  return {
    configure,
    async send(input:Input){
      if(closed||actor.active)throw Error('会话已关闭或仍在运行')
      await configure(input.settings??cfg.settings??{})
      answer=''
      tools.clear()
      const blocks=await prompt(input)
      actor.begin(input.id)
      try{
        const result=await call('session/prompt',{sessionId:thread,prompt:blocks},0)
        actor.start()
        if(answer)actor.post({type:'answer',text:answer})
        const reason=result.stopReason
        const state=reason==='end_turn'?'completed':reason==='cancelled'?'cancelled':'failed'
        if(state==='failed')actor.post({type:'error',text:reason??'原生回合结束原因不明'})
        actor.finish(state,result)
      } finally {actor.reset();tools.clear()}
    },
    respond:actor.respond,
    async cancel(){
      if(actor.active)child?.write({jsonrpc:'2.0',method:'session/cancel',params:{sessionId:thread}})
    },
    async close(){closed=true;await stop()}
  }
}
