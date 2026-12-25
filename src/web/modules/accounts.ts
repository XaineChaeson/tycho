import { groups, keyOf, type Catalog } from '../../modules/identity/groups.ts'
import type { Context } from '../../contracts/api.ts'
import { el, button, field, input } from '../ui.ts'

export function mountAccounts(root:HTMLElement,ctx:Context){
  const section=el('div','stack')
  root.append(section)
  let revision=0
  async function render(){
    const ticket=++revision
    try{
      const data=await ctx.api<Catalog>('/api/accounts')
      if(ticket!==revision)return
      const available=groups(ctx.state.nodes).filter(group=>group.identity)
      const block=el('section','manage-block stack',el('h2','','账号偏好'),
        el('p','muted','为同一账号选择可用机器。只保存名称和选择，不复制登录凭据。'))
      const known=new Map(data.registrations.map(a=>[keyOf(a.adapter,a.identity),a]))
      async function save(payload:object){
        try{await ctx.api('/api/accounts',payload);ctx.notice('已更新账号偏好');await render()}
        catch(error){ctx.notice((error as Error).message)}
      }
      for(const {key,account,identity,adapter,members} of available){
        const saved=known.get(key),title=account||adapter
        known.delete(key)
        const name=input(saved?.name??title,'账号名称',true)
        const nodes=[...new Map(members.map(m=>[m.node.id,m.node])).values()]
        const targets=nodes.map(n=>{
          const check=input()
          check.type='checkbox'
          check.checked=saved?saved.nodes.includes(n.id):true
          return {id:n.id,check,label:el('label','row',check,n.name)}
        })
        const preferred=input()
        preferred.type='checkbox';preferred.checked=data.preferred===key
        const submit=button('保存',()=>save({identity,adapter,name:name.value,
          nodes:targets.filter(n=>n.check.checked).map(n=>n.id),preferred:preferred.checked}),undefined,'btn primary')
        block.append(el('details','',el('summary','',members[0].driver.label+' · '+(saved?.name||title)+
          (preferred.checked?' · 默认账号':'')),el('div','stack',field('名称',name),el('div','row',...targets.map(n=>n.label)),
          el('label','row',preferred,'设为默认账号'),el('div','row',submit,
            saved&&button('移除偏好',()=>save({identity,adapter,remove:true}),undefined,'btn')))))
      }
      for(const {adapter,identity,name} of known.values()){
        block.append(el('div','row',el('span','grow',name+' · 当前没有机器报告此登录'),
          button('移除偏好',()=>save({adapter,identity,remove:true}),undefined,'btn')))
      }
      if(!available.length&&!known.size)block.append(el('small','muted','原生工具报告账号身份后，可设置跨机器偏好。'))
      const usage=el('section','manage-block stack',el('h2','','用量与性能'),
        el('p','muted','仅统计原生工具报告的数据。未报告用量的回合不计入令牌总数。'))
      if(!data.usage.length)usage.append(el('p','muted','还没有原生回合记录。'))
      for(const row of data.usage){
        const n=ctx.state.nodes.find(n=>n.id===row.node)
        const p=ctx.state.projects.find(p=>p.id===row.project)
        const d=n?.drivers.find(d=>d.id===row.driver)
        const values=[row.turns+' 轮',row.failed?row.failed+' 轮失败':'',
          row.billed?'输入 '+row.input.toLocaleString()+' / 输出 '+row.output.toLocaleString()+' tokens（'+row.billed+' 轮）':'',
          row.cached?'缓存读取 '+row.cached.toLocaleString():'',
          row.cost?'US$'+row.cost.toFixed(4):'',row.durations?'平均耗时 '+(row.duration/row.durations/1000).toFixed(1)+' 秒':'']
        usage.append(el('div','manage-line',el('b','',[p?.name||row.project,n?.name||row.node,d?.label||row.driver].join(' · ')),
          el('p','muted',values.filter(Boolean).join(' · '))))
      }
      section.replaceChildren(block,usage)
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
