import { groups, keyOf, type Catalog, type Registration, type Usage } from './groups.ts'
import type { Entry, Machine, Topic } from '../api.ts'
import type { Hub, Change } from '../hub.ts'
import type { Route } from '../server.ts'
import { ensure, required } from '../store.ts'

export { discover, signInArgs } from './discover.ts'
export { configureGateway } from './gateway.ts'

export function preferred(hub:Hub,node?:string,driver?:string){
  const key=hub.store.get<string>('accounts','default')
  const profile=key&&hub.store.get<Registration>('account',key)
  if(!profile)return
  const match=groups(hub.state().nodes).find(g=>g.key===key)
  if(!match)return
  for(const id of profile.nodes){
    if(node&&id!==node)continue
    const member=match.members.find(m=>m.node.online&&m.node.id===id&&(!driver||m.driver.id===driver))
    if(member)return {node:id,driver:member.driver.id}
  }
}

export const route:Route=({method,url,body:b,store,hub})=>{
  if(url.pathname!=='/api/accounts')return
  if(method==='GET'){
    const catalog:Catalog={registrations:store.list('account'),preferred:store.get('accounts','default'),
      imported:store.list('ledger-account'),usage:store.list<Usage>('account-usage').map(row=>({
        ...row,written:row.written??0,priced:row.priced??0
      }))}
    return {...catalog,choice:preferred(hub)}
  }
  if(method!=='POST')return
  return store.write(()=>{
    const adapter=required(b.adapter),identity=required(b.identity),key=keyOf(adapter,identity)
    const current=store.get<string>('accounts','default')
    if(b.remove){
      store.remove('account',key)
      if(current===key)store.remove('accounts','default')
    }else{
      const found=groups(store.list<Machine>('machine')).find(g=>g.key===key)
      const nodes=b.nodes
      ensure(found&&Array.isArray(nodes)&&nodes.length&&nodes.every(id=>found.members.some(m=>m.node.id===id)),
        '请选择仍报告此账号的机器',409)
      const name=required(b.name,'账号名称',120).trim()
      store.put<Registration>('account',key,{adapter,identity,name,nodes:[...new Set<string>(nodes)],updated:Date.now()})
      if(b.preferred===true)store.put('accounts','default',key)
      else if(b.preferred===false&&current===key)store.remove('accounts','default')
    }
    hub.changed()
    return {ok:true}
  })
}

const number=(n:unknown)=>typeof n==='number'&&Number.isFinite(n)&&n>=0?n:0
// Retain the route used for the turn. An old turn must never be attributed
// to the person who happens to be signed in on that machine today.
function collect(hub:Hub,e:Entry){
  const {store}=hub
  const topic=store.get<Topic>('topic',e.topic)
  if(!topic)return
  const {node,driver,project}=topic
  const id=JSON.stringify([node,driver,project])
  const row=store.get<Usage>('account-usage',id)??{node,driver,project,turns:0,billed:0,input:0,output:0,
    cached:0,written:0,cost:0,priced:0,duration:0,durations:0,failed:0}
  const detail=e.detail as Record<string,any>|undefined
  const usage=detail?.usage?.last??detail?.usage
  const input=usage?.inputTokens??usage?.input_tokens??usage?.promptTokenCount
  const output=usage?.outputTokens??usage?.output_tokens??usage?.candidatesTokenCount
  row.turns++
  if(e.state==='failed')row.failed++
  if(typeof input==='number'||typeof output==='number'){
    row.billed++
    row.input+=number(input)
    row.output+=number(output)
    row.cached+=number(usage.cachedInputTokens??usage.cache_read_input_tokens)
  }
  if(typeof detail?.durationMs==='number'){row.durations++;row.duration+=number(detail.durationMs)}
  row.written=(row.written??0)+number(usage?.cache_creation_input_tokens)
  const cost=detail?.cost
  row.priced=(row.priced??0)+Number(typeof cost==='number'&&Number.isFinite(cost)&&cost>=0)
  row.cost+=number(cost)
  store.put('account-usage',id,row,project)
}
export function attach(hub:Hub){
  const {store}=hub
  let last=store.get<number>('accounts','seq')??0
  const watch=(change:Change)=>{
    if(change.type!=='entry'||change.entry.type!=='end'||change.entry.seq<=last)return
    const {entry}=change
    store.write(()=>{
      collect(hub,entry)
      store.put('accounts','seq',entry.seq)
    })
    last=entry.seq
  }
  // Only replay terminal receipts when recovering from an unclean exit.
  const rows=store.db.prepare("SELECT seq,time,topic,data FROM events WHERE seq>? AND json_extract(data,'$.type')='end' ORDER BY seq")
  for(const {seq,time,topic,data} of rows.all(last))watch({type:'entry',entry:{...JSON.parse(String(data)),seq,time,topic}})
  store.put('accounts','seq',hub.seq)
  hub.listeners.add(watch)
  return ()=>{hub.listeners.delete(watch)}
}
