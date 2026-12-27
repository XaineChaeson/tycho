import { groups, keyOf, type Catalog } from '../../modules/identity/groups.ts'
import type { Context } from '../../contracts/api.ts'
import { tr, fmtDate } from '../i18n.ts'
import { el, button, field, input } from '../ui.ts'

type QuotaEntry = {
  node?: string; nodeName?: string; driver?: string; label?: string; account?: string
  plan?: string; status?: string; note?: string; usage?: Record<string, unknown>; updatedAt?: number
}
type Rec = Record<string, unknown>
const isObj=(v:unknown):v is Rec=>Boolean(v)&&typeof v==='object'&&!Array.isArray(v)
const fmtReset=(v:unknown):string=>{
  if(typeof v==='number'&&Number.isFinite(v)&&v>0)return fmtDate(v>1e12?v:v>1e9?v*1000:v)
  if(typeof v==='string'&&v.trim())return Number.isFinite(Date.parse(v))?fmtDate(v):v.trim()
  return ''
}
const fmtDuration=(mins:unknown):string=>{
  if(typeof mins!=='number'||!Number.isFinite(mins)||mins<=0)return ''
  if(mins%1440===0)return `${mins/1440}d`
  if(mins%60===0)return `${mins/60}h`
  return `${Math.round(mins)}m`
}
function fmtWindow(w:Rec,fallbackLabel?:string):string {
  const used=w.usedPercent??w.used_percent
  const rem=w.remainingPercent??w.remaining_percent
  const pct=typeof used==='number'?used:typeof rem==='number'?100-rem:undefined
  const dur=fmtDuration(w.windowDurationMins??w.window_duration_mins)
  const reset=fmtReset(w.resetsAt??w.resets_at)
  const parts=[dur||fallbackLabel||'',pct!==undefined?tr('已用 {0}%',Math.round(pct)):'',reset?tr('重置于 {0}',reset):''].filter(Boolean)
  return parts.join(' · ')
}
function fmtCredits(c:Rec):string {
  if(c.unlimited===true)return tr('无限额度')
  const bal=c.balance??c.remaining??c.credits
  if(bal!==undefined&&bal!==null&&bal!=='')return tr('余额 {0}',String(bal))
  if(c.hasCredits===false||c.has_credits===false)return ''
  return fmtFlat(c,1).join(' · ')
}
function fmtLimitObj(obj:Rec,prefix?:string):string[] {
  const name=typeof obj.limitName==='string'?obj.limitName:typeof obj.limit_name==='string'?obj.limit_name:prefix
  const head=name?`${name}: `:''
  const out:string[]=[]
  const plan=obj.planType??obj.plan_type??obj.plan
  if(typeof plan==='string'&&plan)out.push(head+tr('方案 {0}',plan))
  if(isObj(obj.primary)){const s=fmtWindow(obj.primary,'primary');if(s)out.push(head+s)}
  if(isObj(obj.secondary)){const s=fmtWindow(obj.secondary,'secondary');if(s)out.push(head+s)}
  if(isObj(obj.credits)){const s=fmtCredits(obj.credits);if(s)out.push(head+s)}
  if(!out.length&&(obj.usedPercent!==undefined||obj.used_percent!==undefined||obj.remainingPercent!==undefined||obj.remaining_percent!==undefined)){
    const s=fmtWindow(obj,name)
    if(s)out.push(s)
  }
  return out
}
function fmtFlat(val:unknown,depth=0):string[] {
  if(val===null||val===undefined||depth>4)return []
  if(typeof val==='string')return val.trim()?[val.trim()]:[]
  if(typeof val==='number'||typeof val==='boolean')return [String(val)]
  if(Array.isArray(val))return val.flatMap(item=>fmtFlat(item,depth+1))
  if(!isObj(val))return []
  const structured=fmtLimitObj(val)
  if(structured.length)return structured
  const out:string[]=[]
  for(const [k,v] of Object.entries(val)){
    if(v===null||v===undefined||v==='')continue
    if(typeof v==='number'&&/(?:percent|_pct)$/i.test(k)){out.push(`${k}: ${Math.round(v)}%`);continue}
    if(/(?:resets?At|resets?_at|updatedAt|updated_at)$/i.test(k)){const d=fmtReset(v);if(d)out.push(tr('重置于 {0}',d));continue}
    if(typeof v==='string'||typeof v==='number'||typeof v==='boolean'){out.push(`${k}: ${v}`);continue}
    const nested=fmtFlat(v,depth+1)
    if(nested.length)out.push(...nested.map(line=>line.includes(':')?line:`${k}: ${line}`))
  }
  return out
}
export function formatQuotaDetails(usage:unknown):string[] {
  if(!isObj(usage))return fmtFlat(usage)
  const lines:string[]=[]
  const byId=isObj(usage.rateLimitsByLimitId)?usage.rateLimitsByLimitId:undefined
  const primaryLimits=isObj(usage.rateLimits)?usage.rateLimits:undefined
  const primaryId=primaryLimits&&typeof primaryLimits.limitId==='string'?primaryLimits.limitId:undefined
  if(primaryLimits)lines.push(...fmtLimitObj(primaryLimits))
  if(byId&&Object.keys(byId).length){
    for(const [id,val] of Object.entries(byId)){
      if(id===primaryId&&primaryLimits&&isObj(val)){
        for(const item of fmtLimitObj(val,id))if(!lines.some(existing=>existing.startsWith(item)))lines.push(item)
        continue
      }
      if(isObj(val))lines.push(...fmtLimitObj(val,id))
      else lines.push(...fmtFlat(val,1))
    }
  }
  if(isObj(usage.rateLimitResetCredits)){
    const c=fmtCredits(usage.rateLimitResetCredits)
    if(c)lines.push(c)
  }
  for(const [k,v] of Object.entries(usage)){
    if(['rateLimits','rateLimitsByLimitId','rateLimitResetCredits'].includes(k)||v===null||v===undefined)continue
    if(k==='credits'&&isObj(v)){const c=fmtCredits(v);if(c)lines.push(c);continue}
    lines.push(...fmtFlat({[k]:v},1))
  }
  return [...new Set(lines.filter(Boolean))]
}
function quotaStatusLabel(status?:string) {
  if(!status)return ''
  const map:Record<string,string>={confirmed:tr('已登录'),quota_only:tr('仅额度'),signed_out:tr('尚未登录'),unknown:tr('状态未知')}
  return map[status]??status
}

export function mountAccounts(root:HTMLElement,ctx:Context){
  const section=el('div','stack')
  root.append(section)
  let revision=0
  async function render(){
    const ticket=++revision
    try{
      const [data,quota]=await Promise.all([
        ctx.api<Catalog>('/api/accounts'),
        ctx.api<{items?:QuotaEntry[]}>('/api/quota').catch(()=>null)
      ])
      if(ticket!==revision)return
      const available=groups(ctx.state.nodes).filter(group=>group.identity)
      const block=el('section','manage-block stack',el('h2','',tr('账号偏好')),
        el('p','muted',tr('为同一账号选择可用机器。只保存名称和选择，不复制登录凭据。')))
      const known=new Map(data.registrations.map(a=>[keyOf(a.adapter,a.identity),a]))
      async function save(payload:object){
        try{await ctx.api('/api/accounts',payload);ctx.notice(tr('已更新账号偏好'));await render()}
        catch(error){ctx.notice((error as Error).message)}
      }
      for(const {key,account,identity,adapter,members} of available){
        const saved=known.get(key),title=account||adapter
        known.delete(key)
        const name=input(saved?.name??title,tr('账号名称'),true)
        const nodes=[...new Map(members.map(m=>[m.node.id,m.node])).values()]
        const targets=nodes.map(n=>{
          const check=input()
          check.type='checkbox'
          check.checked=saved?saved.nodes.includes(n.id):true
          return {id:n.id,check,label:el('label','row',check,n.name)}
        })
        const preferred=input()
        preferred.type='checkbox';preferred.checked=data.preferred===key
        const submit=button(tr('保存'),()=>save({identity,adapter,name:name.value,
          nodes:targets.filter(n=>n.check.checked).map(n=>n.id),preferred:preferred.checked}),undefined,'btn primary')
        block.append(el('details','',el('summary','',members[0].driver.label+' · '+(saved?.name||title)+
          (preferred.checked?' · '+tr('默认账号'):'')),el('div','stack',field(tr('名称'),name),el('div','row',...targets.map(n=>n.label)),
          el('label','row',preferred,tr('设为默认账号')),el('div','row',submit,
            saved&&button(tr('移除偏好'),()=>save({identity,adapter,remove:true}),undefined,'btn')))))
      }
      for(const {adapter,identity,name} of known.values()){
        block.append(el('div','row',el('span','grow',name+' · '+tr('当前没有机器报告此登录')),
          button(tr('移除偏好'),()=>save({adapter,identity,remove:true}),undefined,'btn')))
      }
      if(!available.length&&!known.size)block.append(el('small','muted',tr('原生工具报告账号身份后，可设置跨机器偏好。')))

      const blocks:HTMLElement[]=[block]
      if(data.imported?.length){
        const migrated=el('section','manage-block stack',el('h2','',tr('已迁移的旧版账号')),
          el('p','muted',tr('来自 2.9.44 的只读账号元数据，不含明文密钥。')))
        for(const item of data.imported){
          const meta=[item.adapter,item.node,item.origin,item.api,item.models?.length?item.models.join(', '):'',item.updated?fmtDate(item.updated):''].filter(Boolean).join(' · ')
          migrated.append(el('div','manage-line',el('b','',item.name||item.id),el('p','muted',meta)))
        }
        blocks.push(migrated)
      }

      const usageHeader=el('div','row',el('h2','grow',tr('用量与性能')))
      if(quota){
        const refreshQuota=button(tr('刷新额度'),async()=>{
          refreshQuota.disabled=true
          try{await ctx.api('/api/quota/refresh',{});await render()}
          catch(e){ctx.notice((e as Error).message)}
          finally{refreshQuota.disabled=false}
        },undefined,'btn')
        usageHeader.append(refreshQuota)
      }
      const usage=el('section','manage-block stack',usageHeader,
        el('p','muted',tr('仅统计原生工具报告的数据。未报告用量的回合不计入令牌总数。')))
      const quotaItems:QuotaEntry[]=quota?.items??ctx.state.nodes.flatMap(n=>n.drivers.filter(d=>d.plan||d.usage).map(d=>({
        node:n.id,nodeName:n.name,driver:d.id,label:d.label,account:d.account,plan:d.plan,note:d.note,usage:d.usage as Record<string,unknown>|undefined
      })))
      for(const q of quotaItems){
        const nodeName=q.nodeName||ctx.state.nodes.find(n=>n.id===q.node)?.name||q.node
        const usageLines=formatQuotaDetails(q.usage)
        const badges=[q.plan,quotaStatusLabel(q.status),q.note,q.updatedAt?tr('更新于 {0}',fmtDate(q.updatedAt)):''].filter(Boolean)
        if(!badges.length&&!usageLines.length)continue
        const header=[nodeName,q.label||q.driver,q.account].filter(Boolean).join(' · ')
        const details=el('div','stack')
        if(badges.length)details.append(el('div','row wrap',...badges.map(b=>el('span','status-pill',b))))
        for(const item of usageLines)details.append(el('p','muted',item))
        usage.append(el('div','manage-line stack',el('b','',header),details))
      }
      if(!data.usage.length)usage.append(el('p','muted',tr('还没有原生回合记录。')))
      for(const row of data.usage){
        const n=ctx.state.nodes.find(n=>n.id===row.node)
        const p=ctx.state.projects.find(p=>p.id===row.project)
        const d=n?.drivers.find(d=>d.id===row.driver)
        const values=[
          tr('{0} 轮',row.turns),
          row.failed?tr('{0} 轮失败',row.failed):'',
          row.billed?tr('输入 {0} / 输出 {1} tokens（{2} 轮）',row.input.toLocaleString(),row.output.toLocaleString(),row.billed):'',
          row.cached?tr('缓存读取 {0}',row.cached.toLocaleString()):'',
          row.cost?'US$'+row.cost.toFixed(4):'',
          row.durations?tr('平均耗时 {0} 秒',(row.duration/row.durations/1000).toFixed(1)):''
        ]
        usage.append(el('div','manage-line',el('b','',[p?.name||row.project,n?.name||row.node,d?.label||row.driver].join(' · ')),
          el('p','muted',values.filter(Boolean).join(' · '))))
      }
      blocks.push(usage)
      section.replaceChildren(...blocks)
    }catch(e){if(ticket===revision)section.replaceChildren(el('p','error',(e as Error).message))}
  }
  void render()
  return {
    dispose:()=>{revision++;section.remove()},
    update:()=>{
      const activeEl=document.activeElement
      if(activeEl&&section.contains(activeEl)&&['INPUT','TEXTAREA','SELECT'].includes(activeEl.tagName))return
      void render()
    }
  }
}
