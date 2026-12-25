import {ensure} from './store.ts'
import type {Hub} from './hub.ts'
import type {Route} from './server.ts'

export function busy(hub:Hub){
  const store=hub.store
  const pending=store.db.prepare("SELECT count(*) AS n FROM record WHERE kind='out'").get()!
  const active=store.db.prepare("SELECT count(*) AS n FROM record WHERE kind='inflight'").get()!
  const transfers=store.db.prepare("SELECT count(*) AS n FROM record WHERE kind='transfer' AND json_extract(data,'$.state')='unconfirmed'").get()!
  const operations=store.db.prepare("SELECT count(*) AS n FROM record WHERE kind='operation' AND json_extract(data,'$.state')='running'").get()!
  return {operations:Number(operations.n),outbox:Number(pending.n),active:Number(active.n),transfers:Number(transfers.n),queries:hub.probe.size,writers:hub.activeWrites}
}
export function drain(hub:Hub){
  return hub.store.write(()=>{
    const count=busy(hub)
    ensure(Object.values(count).every(v=>v===0),'仍有 Tycho 发起的工作未完成，请稍后重试',409)
    hub.paused=true
    return {paused:true,...count}
  })
}
export const route:Route=({url,method,body,hub})=>{
  if(url.pathname!=='/api/maintenance')return
  if(method==='GET')return {paused:hub.paused,...busy(hub)}
  if(body.action==='drain')return drain(hub)
  ensure(body.action==='resume','操作不支持')
  hub.paused=false
  return {paused:false}
}
