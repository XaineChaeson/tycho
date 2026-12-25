import { Plus,RefreshCw,RotateCcw,Trash2,UploadCloud } from 'lucide'
import type {Context} from '../../contracts/api.ts'
import type {Registry,Source,Skill,Grant} from '../../modules/skills/index.ts'
import {tr,fmtDate} from '../i18n.ts'
import {button,confirmModal,el,field,input,modal,notice,tool} from '../ui.ts'

type ExtendedGrant = Grant & { pendingRevision?: string }
type SyncReply = { installed?: string[]; updated?: string[]; removed?: string[]; preservedPersonal?: string[]; unchanged?: string[] }

export function mountSkills(root:HTMLElement,ctx:Context) {
  const list=el('div','stack')
  const add=button(tr('登记技能源'),()=>register(),Plus,'btn')
  const panel=el('section','module-page stack',
    el('div','row',el('h3','grow',tr('个人技能')),add),
    el('p','muted',tr('仅在登记和手动更新时从 Git 读取。内容有变化时，请重新选择可用机器。')),list)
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
    const name=input('',tr('个人技能库'),true)
    const remote=input('',tr('HTTPS、SSH 或主机上的绝对路径'),true)
    const branch=input('main','',true),subpath=input('',tr('留空使用仓库根目录'))
    editor(tr('登记个人技能源'),[field(tr('名称'),name),field(tr('Git 仓库'),remote),field(tr('分支'),branch),field(tr('技能子目录'),subpath),
      el('small','',tr('请使用主机已有的 Git 登录。只读取已提交的文件。'))],tr('登记并读取'),()=>
        ctx.api('/api/skill-sources',{action:'register',name:name.value,remote:remote.value,branch:branch.value,subpath:subpath.value}))
  }
  function choose(source:Source,skill:Skill,grant?:ExtendedGrant){
    const nodes=ctx.state.nodes.map(n=>{
      const box=input()
      box.type='checkbox'
      box.checked=!!grant?.machines.includes(n.id)
      return {node:n,box}
    })
    const note=el('p','',tr('选择允许读取此版本的机器。取消所有选择将撤销授权。'))
    editor(skill.name,[note,el('code','',skill.revision.slice(0,12)),
      ...nodes.map(({node,box})=>el('label','row',box,node.name,node.online?'':tr(' · 离线')))],tr('保存范围'),()=>
        ctx.api('/api/skills',{source:source.id,slug:skill.slug,revision:skill.revision,machines:nodes.filter(m=>m.box.checked).map(m=>m.node.id)}))
  }
  async function syncNodes(machineIds:string[]){
    const online=machineIds.filter(id=>ctx.state.nodes.some(n=>n.id===id&&n.online))
    if(!online.length)return
    let installed=0,updated=0,preserved=0
    for(const node of online){
      const res=await ctx.api<SyncReply>('/api/skills/sync',{node})
      installed+=res?.installed?.length??0
      updated+=res?.updated?.length??0
      preserved+=res?.preservedPersonal?.length??0
    }
    notice(tr('已同步技能（安装 {0} · 更新 {1} · 保留个人 {2}）',installed,updated,preserved))
  }
  function card(source:Source,grants:ExtendedGrant[]){
    const send=(action:string)=>ctx.api('/api/skill-sources',{action,id:source.id,commit:source.commit})
    const sync=button(tr('手动更新'),async()=>{
      sync.disabled=true
      try{await send('refresh');await refresh();notice(tr('已更新技能源'))}
      catch(e){notice(e);sync.disabled=false}
    },RefreshCw,'btn')
    const remove=tool(tr('移除 ')+source.name,Trash2,()=>editor(tr('移除技能源'),
      [el('p','',tr('将移除「{0}」的索引并撤销全部授权。原始 Git 仓库不变。',source.name))],tr('确认移除'),()=>send('remove')))
    const node=el('div','manage-block stack',
      el('div','row',el('b','grow',source.name),sync,remove),
      el('small','',source.remote+' · '+source.branch+' · '+(source.subpath||tr('根目录'))),
      el('small','',source.commit.slice(0,12)+' · '+fmtDate(source.updated)))
    if(!source.skills.length)node.append(el('p','muted',tr('没有找到 SKILL.md。请核对分支和技能目录。')))
    for(const skill of source.skills){
      const grant=grants.find(g=>g.source===source.id&&g.slug===skill.slug)
      const pendingUpdate=Boolean(grant&&(grant.pendingRevision||(grant.revision&&grant.revision!==skill.revision)))
      const label=grant?tr('{0} 台机器',grant.machines.length):tr('选择机器')
      const actions=el('div','row wrap')
      if(grant?.machines.length){
        const pushBtn=button(tr('同步到机器'),async()=>{
          pushBtn.disabled=true
          try{await syncNodes(grant.machines)}
          catch(e){notice(e)}
          finally{pushBtn.disabled=false}
        },UploadCloud,'btn')
        const rbBtn=button(tr('回滚版本'),()=>confirmModal(tr('确认回滚技能'),
          tr('在已授权在线机器上将「{0}」回滚到上一镜像版本？',skill.name),tr('回滚版本'),async()=>{
            const online=grant.machines.filter(id=>ctx.state.nodes.some(n=>n.id===id&&n.online))
            for(const nodeId of online)await ctx.api('/api/skills/rollback',{node:nodeId,slug:skill.slug})
            notice(tr('已回滚技能版本'))
          }),RotateCcw,'btn')
        actions.append(pushBtn,rbBtn)
      }
      actions.append(button(label,()=>choose(source,skill,grant),undefined,'btn'))
      node.append(el('div','row manage-line',
        el('div','grow',
          el('div','row wrap',el('b','',skill.name),pendingUpdate&&el('span','status-pill warn',tr('有新版本待确认'))),
          el('p','muted',skill.description),
          el('small','',tr('{0} 个文件 · {1} 字节',skill.files,skill.bytes.toLocaleString()))),
        actions))
    }
    return node
  }
  async function refresh() {
    const id=++revision
    try{
      const {sources,grants}=await ctx.api<Registry>('/api/skill-sources')
      if(id!==revision)return
      list.replaceChildren(...sources.map(s=>card(s,grants as ExtendedGrant[])))
      if(!sources.length)list.append(el('p','muted',tr('还没有登记个人技能源。')))
    }catch(e){
      if(id===revision)list.replaceChildren(el('p','error',(e as Error).message),button(tr('重试'),refresh,RefreshCw,'btn'))
    }
  }
  void refresh()
  return {
    dispose:()=>{revision++;panel.remove()},
    update:()=>{if(!document.querySelector('dialog[open]'))void refresh()}
  }
}
