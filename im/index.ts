import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import type { Topic } from '../api.ts'
import { content, type Request, type Route } from '../server.ts'
import { ensure, Fault, required, uid } from '../store.ts'
import { alert, attach, destination, hash, reconnect, status, type Binding, type BotConfig } from './core.ts'
import { service } from './wecom.ts'

export {alert,attach}
type Source={id:string,name:string,kind:'tycho-v1'|'standard-webhooks'|'github',project:string,topic:string,
  binding:string,file:string,repo?:string}
type Fire={id:string,code:string,source:string,project:string,topic:string,event:string,digest:string,at:number}

function saveKey(data:string,secret:string){
  const dir=join(data,'im-secrets')
  mkdirSync(dir,{mode:0o700,recursive:true})
  const file=join(dir,uid())
  writeFileSync(file,secret,{flag:'wx',mode:0o600})
  return file
}
function endpoint(value:unknown){
  if(!value||value===service)return service
  const url=new URL(required(value))
  ensure(url.protocol==='ws:'&&['127.0.0.1','[::1]'].includes(url.hostname)&&!url.username&&!url.password,
    '自定义网关仅支持本机测试地址')
  return url.href
}
function configure(r:Request){
  const {store,body:b,hub,data}=r
  const previous=store.get<BotConfig>('im','bot')
  if(b.disabled){
    store.remove('im','bot')
    reconnect(hub)
    if(previous)unlinkSync(previous.file)
    return {ok:true}
  }
  const id=required(b.id,'机器人编号',256),url=endpoint(b.url)
  const file=b.secret?saveKey(data,required(b.secret,'机器人密钥',2048)):
    (previous?.id===id&&previous.url===url?previous.file:undefined)
  ensure(file,'请输入此机器人的密钥')
  store.put<BotConfig>('im','bot',{id,url,file})
  reconnect(hub)
  if(previous&&previous.file!==file)unlinkSync(previous.file)
  return {id}
}
export const route:Route=r=>{
  const {url,method,store,hub,body:b}=r
  if(!url.pathname.startsWith('/api/im/'))return
  const action=url.pathname.slice('/api/im/'.length)
  if(method==='GET'&&action==='status'){
    const bot=store.get<BotConfig>('im','bot')
    return {bot:bot?.id,connection:status(hub),bindings:store.list<Binding>('im-binding'),
      sources:store.list<Source>('im-source').map(({file,...rest})=>rest),
      outgoing:store.list<{id:string,binding:string,state:string,at:number}>('im-out').slice(-30)
        .map(({id,binding,state,at})=>({id,binding,state,at}))}
  }
  if(method!=='POST')return
  if(action==='config')return configure(r)
  if(action==='reconnect'){reconnect(hub);return {ok:true}}
  if(action==='bind'){
    const bot=store.need<BotConfig>('im','bot').id
    const topic=store.need<Topic>('topic',required(b.topic))
    ensure(!topic.archived&&topic.project===b.project,'话题不属于此项目')
    const actor=required(b.actor,'成员编号',256),group=b.group===true,chat=group?required(b.chat,'群编号',256):actor
    const prior=store.list<Binding>('im-binding',topic.id).find(row=>
      row.bot===bot&&row.chat===chat&&row.actor===actor&&row.group===group)
    if(prior)return prior
    const id=uid()
    return store.put<Binding>('im-binding',id,{id,bot,chat,actor,group,project:topic.project,topic:topic.id},topic.id)
  }
  if(action==='unbind'){
    const id=required(b.id)
    store.remove('im-binding',id)
    for(const source of store.list<Source>('im-source'))if(source.binding===id){
      store.remove('im-source',source.id)
      unlinkSync(source.file)
    }
    return {ok:true}
  }
  if(action==='alert')return alert(hub,b)
  if(action==='source'){
    const binding=store.need<Binding>('im-binding',required(b.binding))
    destination(hub,binding.topic,binding.project,binding.id)
    const kind=b.kind??'tycho-v1',id=uid()
    ensure(['tycho-v1','standard-webhooks','github'].includes(kind),'不支持此来源')
    const name=required(b.name,'来源名称',120)
    const repo=kind==='github'?required(b.repo,'GitHub 仓库',512).toLowerCase():undefined
    const secret=kind==='standard-webhooks'?'whsec_'+randomBytes(32).toString('base64'):randomBytes(32).toString('base64url')
    const file=saveKey(r.data,secret)
    store.put<Source>('im-source',id,{id,name,kind,binding:binding.id,project:binding.project,topic:binding.topic,repo,file})
    return {id,secret,path:'/inbound/'+id}
  }
  if(action==='remove-source'){
    const source=store.need<Source>('im-source',required(b.id))
    store.remove('im-source',source.id)
    unlinkSync(source.file)
    return {ok:true}
  }
}

function verify(r:Request,source:Source,bytes:Buffer){
  const h=(key:string)=>String(r.req.headers[key]??'')
  const secret=readFileSync(source.file,'utf8')
  const valid=(received:string,expected:string)=>{
    const x=Buffer.from(received),y=Buffer.from(expected)
    return x.length===y.length&&timingSafeEqual(x,y)
  }
  const checkTime=(stamp:string)=>ensure(/^\d{1,12}$/.test(stamp)&&Math.abs(Number(stamp)*1000-Date.now())<=300000,
    '签名时间已失效',401)
  const ts=h('x-tycho-timestamp'),sig=h('x-tycho-signature')
  const sign=(prefix:string)=>createHmac('sha256',secret).update(prefix).update(bytes).digest('hex')
  if(r.method==='GET'){
    checkTime(ts)
    ensure(valid(sig,sign(['tycho-result-v1','GET',r.url.pathname,ts,''].join('\n'))),'查询签名无效',401)
    return ''
  }
  if(source.kind==='github'){
    ensure(valid(h('x-hub-signature-256'),'sha256='+sign('')),'GitHub 签名无效',401)
    // GitHub does not sign the delivery header. Key retries on the signed bytes.
    return hash(bytes.toString('base64'))
  }
  if(source.kind==='standard-webhooks'){
    const event=required(h('webhook-id'),'事件编号',200),stamp=h('webhook-timestamp')
    checkTime(stamp)
    ensure(/^[!-~]+$/.test(event)&&!event.includes('.'),'事件编号不规范')
    const key=Buffer.from(secret.slice(6),'base64')
    const code=createHmac('sha256',key).update(event+'.'+stamp+'.').update(bytes).digest('base64')
    ensure(h('webhook-signature').split(' ').some(v=>valid(v,'v1,'+code)),'Webhook 签名无效',401)
    return event
  }
  const event=required(h('x-tycho-event-id'),'事件编号',200),project=h('x-tycho-project')
  checkTime(ts)
  ensure(/^[!-~]+$/.test(event)&&valid(sig,sign(['v1',ts,event,project,''].join('\n'))),'来源签名无效',401)
  ensure(!project||project===source.project,'来源没有此项目权限',403)
  return event
}
export const publicRoute:Route=async r=>{
  const {url,store,hub,req,method}=r
  const m=/^\/inbound\/([A-Za-z0-9-]+)(?:\/result\/([A-Za-z0-9-]+))?$/.exec(url.pathname)
  if(!m)return
  ensure(method===(m[2]?'GET':'POST'),'请求方法不支持',405)
  const bytes=method==='GET'?Buffer.alloc(0):await content(req,256000)
  const source=store.need<Source>('im-source',m[1]!)
  const event=verify(r,source,bytes)
  destination(hub,source.topic,source.project,source.binding)
  const receipt=(fire:Fire,duplicate:boolean)=>({fire_id:fire.id,project_id:fire.project,
    message_id:fire.id,status:'accepted',duplicate})
  if(m[2]){
    const old=store.need<Fire>('im-fire',m[2])
    ensure(old.source===source.id,'回执不属于该来源',404)
    return receipt(old,false)
  }
  let data:any
  try{data=JSON.parse(bytes.toString())}catch{throw new Fault('报警需要 JSON 内容')}
  if(source.kind==='github')ensure(data?.repository?.full_name?.toLowerCase()===source.repo,'仓库与来源不匹配',403)
  const digest=hash(bytes.toString('base64')),id=hash(source.id,event)
  return store.write(()=>{
    const old=store.get<Fire>('im-fire',id)
    if(old){
      ensure(old.digest===digest,'事件编号已用于不同内容',409)
      return {status:'accepted',receipts:[receipt(old,true)]}
    }
    const {project,topic,binding}=source
    const text=source.name+'\n'+JSON.stringify(data,null,2)
    const {code}=alert(hub,{id,project,topic,binding,text})
    const fire:Fire={id,code,source:source.id,event,project,topic,digest,at:Date.now()}
    store.put('im-fire',id,fire,source.id)
    hub.record(topic,{type:'status',state:'notification',text,detail:{source:source.id,id}})
    return {status:'accepted',receipts:[receipt(fire,false)]}
  })
}
