import type { Machine, Driver } from '../api.ts'
export type Member={node:Machine,driver:Driver}
export type Group={key:string,adapter:string,account?:string,identity?:string,members:Member[]}
export type Registration={adapter:string,identity:string,name:string,nodes:string[],updated:number}
export type Usage={node:string,driver:string,project:string,turns:number,billed:number,input:number,output:number,
  cached:number,written:number,cost:number,priced:number,duration:number,durations:number,failed:number}
export type LedgerAccount={id:string,name:string,adapter:string,node?:string,updated:string,
  line?:string,origin?:string,api?:string,models:string[],tiers:{name:string,model:string,effort?:string}[]}
export type Catalog={registrations:Registration[],preferred?:string,usage:Usage[],imported:LedgerAccount[]}

export const provider=(d:Driver & {adapter?:string})=>d.adapter??d.id
export const keyOf=(adapter:string,identity:string)=>JSON.stringify([adapter,identity])
export function groups(nodes:Machine[]):Group[] {
  const index=new Map<string,Group>()
  for(const node of nodes)for(const driver of node.drivers){
    const adapter=provider(driver)
    const g=driver.gateway
    // A shared, operator-declared gateway is a selectable route, not an
    // assertion that the machine's local OAuth session belongs to its user.
    const identity=g?'gateway:'+JSON.stringify([g.id,g.origin,g.api]):driver.login===true&&driver.identity||undefined
    const key=identity?keyOf(adapter,identity):JSON.stringify([adapter,null,node.id,driver.id])
    let group=index.get(key)
    if(!group){
      group={key,adapter,identity,account:driver.account,members:[]}
      index.set(key,group)
    }
    group.members.push({node,driver})
  }
  return [...index.values()]
}
