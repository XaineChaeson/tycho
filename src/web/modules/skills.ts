import { Plus,RefreshCw,Trash2 } from 'lucide'
import type {Context} from '../../contracts/api.ts'
import type {Registry,Source,Skill,Grant} from '../../modules/skills/index.ts'
import {button,el,field,input,modal,notice,tool} from '../ui.ts'

export function mountSkills(root:HTMLElement,ctx:Context) {
  const list=el('div','stack')
  const add=button('登记技能源',()=>register(),Plus,'btn')
  const panel=el('section','module-page stack',
    el('div','row',el('h3','grow','个人技能'),add),
    el('p','muted','仅在登记和手动更新时从 Git 读取。内容有变化时，请重新选择可用机器。'),list)
  root.append(panel)
  let revision=0
  function editor(title:string,nodes:HTMLElement[],label:string,apply:()=>Promise<unknown>) {
    const error=el('p','error')
    const submit=el('button','btn primary',label)
    const form=el('form','stack',...nodes,error,submit)
    const d=modal(title,form)
    form.onsubmit=async e=>{
      e.preventDefault()
      submit.disabled=true
      try {await apply();d.close();await refresh()}
      catch(e){error.textContent=(e as Error).message;submit.disabled=false}
    }
  }
  function register(){
    const name=input('','个人技能库',true)
    const remote=input('','HTTPS、SSH 或主机上的绝对路径',true)
    const branch=input('main','',true),subpath=input('','留空使用仓库根目录')
    editor('登记个人技能源',[field('名称',name),field('Git 仓库',remote),field('分支',branch),field('技能子目录',subpath),
      el('small','','请使用主机已有的 Git 登录。只读取已提交的文件。')],'登记并读取',()=>
        ctx.api('/api/skill-sources',{action:'register',name:name.value,remote:remote.value,branch:branch.value,subpath:subpath.value}))
  }
  function choose(source:Source,skill:Skill,grant?:Grant){
    const nodes=ctx.state.nodes.map(n=>{
      const box=input()
      box.type='checkbox'
      box.checked=!!grant?.machines.includes(n.id)
      return {node:n,box}
    })
    const note=el('p','','选择允许读取此版本的机器。取消所有选择将撤销授权。此操作不会安装技能。')
    editor(skill.name,[note,el('code','',skill.revision.slice(0,12)),
      ...nodes.map(({node,box})=>el('label','row',box,node.name,node.online?'':' · 离线'))],'保存范围',()=>
        ctx.api('/api/skills',{source:source.id,slug:skill.slug,revision:skill.revision,machines:nodes.filter(m=>m.box.checked).map(m=>m.node.id)}))
  }
  function card(source:Source,grants:Grant[]){
    const send=(action:string)=>ctx.api('/api/skill-sources',{action,id:source.id,commit:source.commit})
    const sync=button('手动更新',async()=>{
      sync.disabled=true
      try{await send('refresh');await refresh();notice('已更新技能源')}
      catch(e){notice(e);sync.disabled=false}
    },RefreshCw,'btn')
    const remove=tool('移除 '+source.name,Trash2,()=>editor('移除技能源',
      [el('p','','将移除「'+source.name+'」的索引并撤销全部授权。原始 Git 仓库不变。')],'确认移除',()=>send('remove')))
    const node=el('div','manage-block stack',
      el('div','row',el('b','grow',source.name),sync,remove),
      el('small','',source.remote+' · '+source.branch+' · '+(source.subpath||'根目录')),
      el('small','',source.commit.slice(0,12)+' · '+new Date(source.updated).toLocaleString()))
    if(!source.skills.length)node.append(el('p','muted','没有找到 SKILL.md。请核对分支和技能目录。'))
    for(const skill of source.skills){
      const grant=grants.find(g=>g.source===source.id&&g.slug===skill.slug&&g.revision===skill.revision)
      const label=grant?grant.machines.length+' 台机器':'选择机器'
      node.append(el('div','row manage-line',
        el('div','grow',el('b','',skill.name),el('p','muted',skill.description),
          el('small','',skill.files+' 个文件 · '+skill.bytes.toLocaleString()+' 字节')),
        button(label,()=>choose(source,skill,grant),undefined,'btn')))
    }
    return node
  }
  async function refresh() {
    const id=++revision
    try{
      const {sources,grants}=await ctx.api<Registry>('/api/skill-sources')
      if(id!==revision)return
      list.replaceChildren(...sources.map(s=>card(s,grants)))
      if(!sources.length)list.append(el('p','muted','还没有登记个人技能源。'))
    }catch(e){
      if(id===revision)list.replaceChildren(el('p','error',(e as Error).message),button('重试',refresh,RefreshCw,'btn'))
    }
  }
  void refresh()
  return {
    dispose:()=>{revision++;panel.remove()},
    update:()=>{if(!document.querySelector('dialog[open]'))void refresh()}
  }
}
