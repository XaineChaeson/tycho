import { groups, keyOf, type Catalog } from '../../modules/identity/groups.ts'
import type { Context } from '../../contracts/api.ts'
import { tr, fmtDate } from '../i18n.ts'
import { el, button, field, input } from '../ui.ts'

type QuotaEntry = { node?: string; driver?: string; label?: string; plan?: string; status?: string; note?: string; usage?: Record<string, unknown> }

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
        node:n.name,driver:d.label,plan:d.plan,note:d.note,usage:d.usage as Record<string,unknown>|undefined
      })))
      for(const q of quotaItems){
        const detail=[q.plan,q.status,q.note,q.usage&&typeof q.usage==='object'?Object.entries(q.usage).map(([k,v])=>k+': '+String(v)).join(', '):''].filter(Boolean).join(' · ')
        if(detail)usage.append(el('div','manage-line',el('b','',[q.node,q.driver||q.label].filter(Boolean).join(' · ')),el('p','muted',detail)))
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
