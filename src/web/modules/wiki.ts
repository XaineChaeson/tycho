import './modules.css'
import {BookOpen,Check,CloudSync,FileText,FolderGit2,GitCommitHorizontal,History,Link2,Pencil,Plus,RefreshCw,Search,Shield,Trash2,Upload} from 'lucide'
import {markdown} from '../content.ts'
import {tr,fmtDate} from '../i18n.ts'
import {button,confirmModal,el,field,icon,input,modal,select,tool} from '../ui.ts'
import type {Context} from '../../contracts/api.ts'
import type {Vault} from '../../modules/wiki/git.ts'
import type {Page} from '../../modules/wiki/pages.ts'

type ExtendedVault=Vault&{readPrefixes?:string[],pinnedCommit?:string,grants?:Record<string,{readPrefixes?:string[],writePrefixes?:string[],pinnedCommit?:string}>}
type Full=Page&{content:string,backlinks:Page[]}
type Revision={time:string,commit:string,title:string}

function rendered(body:string) {
  const result=el('article','markdown')
  markdown(result,body)
  return result
}

export function mount(root:HTMLElement,view:string,ctx:Context) {
  const global=view==='knowledge'
  const getProjects=()=>ctx.state.projects.filter(p=>!p.archived)
  let project=global?'':ctx.project?.id??''
  let selected='',focus='',epoch=0,detail=0
  let vaults:ExtendedVault[]=[]
  const page=el('section','wiki-view stack')
  const actions=el('div','row wiki-actions')
  const metaBar=el('div','row wrap')
  const nav=el('aside','wiki-nav'),article=el('div','wiki-body stack')
  const query=input('',tr('搜索标题和正文'))
  query.setAttribute('aria-label',tr('搜索知识库'))
  const hints=el('small','grow')
  const rows=el('div','wiki-items')
  const stage=el('div','wiki-stage',nav,article)
  const archived=input()
  archived.type='checkbox'
  archived.onchange=()=>void load()
  nav.append(el('div','row wiki-query',query,tool(tr('搜索'),Search,()=>void load())),
    el('div','row wiki-caption',hints,el('label','row',archived,tr('含废弃'))),rows)
  page.append(actions,metaBar,stage)
  root.replaceChildren(page)
  query.onkeydown=e=>{if(e.key==='Enter')void load()}
  query.oninput=()=>{if(!query.value)void load()}
  const params=(extra:Record<string,string>={})=>new URLSearchParams({project,vault_id:selected,...extra})
  const get=(path:string,extra?:Record<string,string>)=>ctx.api('/api/wiki/'+path+'?'+params(extra))
  const post=(path:string,b:object)=>ctx.api('/api/wiki/'+path,{project,vault_id:selected,...b})
  const vault=()=>vaults.find(v=>v.id===selected)
  const grantOf=(v?:ExtendedVault)=>v?.grants?.[project]??{readPrefixes:v?.readPrefixes,writePrefixes:v?.writePrefixes,pinnedCommit:v?.pinnedCommit}
  const isReadOnly=(v?:ExtendedVault)=>{
    if(!v||!project)return false
    const proj=ctx.state.projects.find(p=>p.id===project)
    const g=v.grants?.[project]
    const pg=proj?.parent?v.grants?.[proj.parent]:undefined
    if(g?.pinnedCommit||pg?.pinnedCommit||v.pinnedCommit)return true
    if(Array.isArray(g?.writePrefixes)&&!g.writePrefixes.length)return true
    if(Array.isArray(pg?.writePrefixes)&&!pg.writePrefixes.length)return true
    return false
  }
  const showError=(error:unknown)=>ctx.notice(error instanceof Error?error.message:String(error))
  function action(text:string,fn:()=>Promise<void>){
    const save=button(text,async()=>{
      save.disabled=true
      try{await fn()}catch(e){showError(e)}finally{save.disabled=false}
    },Check,'primary')
    return save
  }
  function configure(current?:ExtendedVault) {
    const name=input(current?.name,tr('项目资料')),remote=input('',tr('可留空，创建主机本地仓库')),branch=input('',tr('自动识别默认分支'))
    const box=el('div','stack')
    const checks=getProjects().map(p=>{
      const c=input()
      c.type='checkbox';c.checked=current?current.projects.includes(p.id):p.id===project
      box.append(el('label','row',c,p.name))
      return [p.id,c] as const
    })
    const save=action(current?tr('保存关联'):tr('连接知识库'),async()=>{
      const ids=checks.filter(([,c])=>c.checked).map(([id])=>id)
      if(!ids.length)throw Error(tr('请至少选择一个项目。'))
      const v=await post(current?'projects':'register',current?{projects:ids}:
        {projects:ids,name:name.value.trim(),remote:remote.value.trim(),branch:branch.value.trim()})
      d.close()
      project=ids.includes(project)?project:ids[0]
      selected=v.id;focus='';query.value=''
      await reload()
    })
    const d=modal(current?tr('关联项目'):tr('连接 Git 知识库'),
      current?el('b','',current.name):field(tr('知识库名称'),name),
      !current&&field(tr('Git 远端地址或主机上的绝对路径'),remote),
      !current&&field(tr('分支'),branch),el('b','',tr('允许使用的项目')),box,save)
  }
  function configureGrants(v:ExtendedVault) {
    const g=grantOf(v)
    const readArea=el('textarea');readArea.rows=3;readArea.value=(g.readPrefixes??[]).join('\n')
    const writeArea=el('textarea');writeArea.rows=3;writeArea.value=(g.writePrefixes??[]).join('\n')
    const pin=input(g.pinnedCommit??'','')
    const parseLines=(s:string)=>s.split(/\r?\n/).map(x=>x.trim()).filter(Boolean)
    const save=action(tr('保存'),async()=>{
      await post('grants',{
        readPrefixes:parseLines(readArea.value),
        writePrefixes:parseLines(writeArea.value),
        pinnedCommit:pin.value.trim()||undefined
      })
      d.close()
      ctx.notice(tr('已更新知识库权限'))
      await reload()
    })
    const d=modal(tr('权限与前缀'),
      field(tr('可读前缀（每行一个，留空表示全部）'),readArea),
      field(tr('可写前缀（每行一个，留空表示只读）'),writeArea),
      field(tr('固定只读提交（可选 SHA）'),pin),
      save)
  }
  function edit(original?:Full,restore?:Full) {
    const path=input(original?.path??'projects/'+project+'/','notes.md',true)
    path.disabled=!!original
    const content=el('textarea')
    content.rows=16;content.spellcheck=false
    content.value=restore?.content??original?.content??'# '
    const reason=input(restore?tr('恢复到 {0}',restore.commit.slice(0,9)):'',tr('说明本次改动'),true)
    const save=action(tr('提交到本地 Git'),async()=>{
      const next=await post('page',{path:path.value,content:content.value,rationale:reason.value,base_blob:original?.blob})
      d.close()
      focus=next.path;query.value='';archived.checked=next.status==='deprecated'
      await load()
    })
    const d=modal(restore?tr('恢复历史版本'):original?tr('编辑页面'):tr('新建 Markdown 页面'),
      field(tr('相对路径'),path),field(tr('Markdown 正文和 YAML 文件头'),content),field(tr('提交说明'),reason),
      el('small','',tr('提交只写入主机上的知识库。连接了远端时，可点「同步」推送。')),save)
    d.classList.add('wiki-modal')
    content.focus()
  }
  async function lintVault() {
    try{
      const result=await get('lint')
      const issues:string[]=Array.isArray(result?.issues)
        ? result.issues.map((i:any)=>typeof i==='string'?i:[i.kind||i.type,i.path,i.message||i.target].filter(Boolean).join(' · '))
        : []
      modal(tr('知识库巡检'),issues.length?el('pre','',issues.join('\n')):el('p','muted',tr('未发现断链、过期页或冲突标记。')))
    }catch(e){showError(e)}
  }
  async function history(p?:Full) {
    const gen=epoch
    const readOnly=isReadOnly(vault())
    try{
      const result=await get('history',p?{path:p.path}:{})
      if(gen!==epoch)return
      const list=el('div','stack')
      if(result.dirty)list.append(el('p','warning',tr('主机有未提交的修改。以下仅显示已提交的历史。')))
      const dialog=modal(p?tr('页面历史'):tr('提交历史'),list)
      for(const r of result.commits as Revision[]) {
        const row=el('div','row wiki-history-row',icon(GitCommitHorizontal),el('div','grow wiki-history-info',
          el('b','',r.title),el('div','muted',fmtDate(r.time)+' · '+r.commit.slice(0,9))))
        if(p)row.append(button(tr('查看'),async()=>{
          try{
            const prev=await get('page',{cite:'wiki:'+selected+'/'+p.path+'@'+r.commit})
            if(gen!==epoch||!dialog.open)return
            const show=modal(tr('版本 {0}',r.commit.slice(0,9)),el('pre','',prev.content),
              !readOnly&&p.blob!==prev.blob&&button(tr('恢复为新提交'),()=>{show.close();dialog.close();edit(p,prev)},History,'btn'))
            show.classList.add('wiki-modal')
          }catch(e){showError(e)}
        }))
        if(!readOnly)row.append(button(tr('回退此提交'),()=>confirmModal(tr('确认回退提交'),
          tr('将基于 {0} 创建一条反向回退提交？',r.commit.slice(0,9)),tr('回退此提交'),async()=>{
            await post('revert',{commit:r.commit})
            dialog.close()
            ctx.notice(tr('已回退提交'))
            await load()
          })))
        list.append(row)
      }
    }catch(e){showError(e)}
  }
  async function show(path:string) {
    const seq=++detail
    focus=path
    for(const row of rows.querySelectorAll('button'))row.setAttribute('aria-pressed',String(row.dataset.path===path))
    article.replaceChildren(el('small','',tr('正在读取页面…')))
    try{
      const p:Full=await get('page',{cite:'wiki:'+selected+'/'+path})
      if(detail!==seq)return
      const readOnly=isReadOnly(vault())
      const title=el('div','row wiki-actions',el('small','grow',p.path+' · '+p.commit.slice(0,9)),
        tool(tr('复制引用'),Link2,()=>navigator.clipboard.writeText(p.cite).then(()=>ctx.notice(tr('已复制页面引用')),showError)),
        button(tr('历史'),()=>void history(p),History),
        !readOnly&&button(tr('编辑'),()=>edit(p),Pencil,'btn'))
      article.replaceChildren(title)
      if(p.status==='deprecated')article.append(el('div','warning',tr('此页已废弃')))
      if(p.raw_frontmatter)article.append(el('details','',el('summary','muted',tr('页面属性')),el('pre','',p.raw_frontmatter)))
      article.append(rendered(p.body))
      if(p.backlinks.length)article.append(el('div','stack',el('b','',tr('引用此页')),
        ...p.backlinks.map(b=>button(b.title,()=>void show(b.path),FileText))))
    }catch(e){if(detail===seq)article.replaceChildren(el('p','error',e instanceof Error?e.message:String(e)))}
  }
  async function load() {
    const current=++epoch
    detail++
    rows.replaceChildren()
    hints.textContent=tr('正在读取…')
    article.replaceChildren()
    try{
      const r=await get('pages',{query:query.value.trim(),include_deprecated:String(archived.checked)})
      if(current!==epoch)return
      const pages:Page[]=r.items??r.pages
      hints.textContent=r.total>pages.length?tr('前 {0} / {1} 页',pages.length,r.total):tr('{0} 页',pages.length)
      for(const p of pages) {
        const row=button('',()=>void show(p.path))
        row.dataset.path=p.path
        row.append(el('b','clip',(p.status==='deprecated'?tr('已废弃 · '):'')+p.title),el('small','clip',p.summary||p.path))
        rows.append(row)
      }
      const readOnly=isReadOnly(vault())
      if(pages.length)await show(pages.find(p=>p.path===focus)?.path??pages[0].path)
      else {
        article.append(el('p','muted',query.value?tr('未找到匹配的页面。'):tr('当前目录下还没有页面。')))
        if(!query.value&&!readOnly)article.append(button(tr('新建页面'),()=>edit(),Plus,'btn'))
      }
    }catch(e){if(current===epoch){hints.textContent=tr('读取失败');article.replaceChildren(el('p','error',e instanceof Error?e.message:String(e)))}}
  }
  function synchronize() {
    const v=vault()
    if(!v)return
    const apply=action(tr('同步当前分支'),async()=>{
      const result=await post('sync',{})
      d.close()
      const labels:Record<string,string>={pushed:tr('已推送本地提交'),pulled:tr('已更新本地版本'),current:tr('与远端一致')}
      ctx.notice((labels[result.state]??result.state)+' · '+result.commit.slice(0,9))
      await load()
    })
    const d=modal(tr('同步 {0}',v.name),el('p','',v.remote),el('p','',tr('将拉取远端更新，或将本地领先的提交推送至 {0}。双方都有新提交时会暂停，保留两个版本。',v.branch)),apply)
  }
  async function reload() {
    const seq=++epoch
    detail++
    try{
      const result=await ctx.api('/api/wiki'+(global?'':'?'+new URLSearchParams({project})))
      if(seq!==epoch)return
      vaults=result.vaults
      if(!vault())selected=vaults[0]?.id??''
      const v=vault()
      const projects=getProjects()
      const links=projects.filter(p=>v?.projects.includes(p.id))
      if(global&&!links.some(p=>p.id===project))project=links[0]?.id??''
      const g=grantOf(v)
      const readOnly=isReadOnly(v)
      const chooser=select(vaults.map(v=>[v.id,v.name]),selected)
      chooser.setAttribute('aria-label',tr('选择知识库'))
      chooser.onchange=()=>{selected=chooser.value;focus='';query.value='';void reload()}
      const scope=select(links.map(p=>[p.id,p.name]),project)
      scope.setAttribute('aria-label',tr('以项目身份查看'))
      scope.onchange=()=>{project=scope.value;focus='';query.value='';void reload()}
      actions.replaceChildren(icon(BookOpen,19),el('h2','grow',tr('Git 知识库')))
      metaBar.replaceChildren()
      if(v){
        actions.append(chooser)
        if(global)actions.append(scope)
        actions.append(
          tool(tr('刷新'),RefreshCw,()=>void load()),
          button(tr('提交历史'),()=>void history(),History),
          button(tr('检查问题'),()=>void lintVault(),Search),
          button(tr('权限与前缀'),()=>configureGrants(v),Shield),
          button(tr('关联项目'),()=>configure(v),Link2),
        )
        if(v.remote){
          actions.append(button(tr('同步'),synchronize,CloudSync,'btn'))
          actions.append(button(tr('推送远端'),async()=>{
            try{await post('push',{});ctx.notice(tr('已推送到远端'));await load()}catch(e){showError(e)}
          },Upload,'btn'))
        }
        actions.append(tool(tr('解除关联'),Trash2,()=>confirmModal(tr('确认解除知识库关联'),
          tr('解除「{0}」在 Tycho 中的登记？本地 Git 仓库文件不会被删除。',v.name),tr('解除关联'),async()=>{
            await post('detach',{})
            selected=''
            await reload()
          })))
        if(g.pinnedCommit)metaBar.append(el('span','status-pill warn',tr('只读固定版本 · {0}',g.pinnedCommit.slice(0,9))))
        else if(readOnly)metaBar.append(el('span','status-pill',tr('只读权限')))
        if(g.readPrefixes?.length)metaBar.append(el('span','status-pill',tr('可读前缀 · {0}',g.readPrefixes.join(', '))))
        if(g.writePrefixes?.length)metaBar.append(el('span','status-pill',tr('可写前缀 · {0}',g.writePrefixes.join(', '))))
      }
      actions.append(button(tr('连接知识库'),()=>configure(),FolderGit2,v?'':'btn'))
      if(v&&project&&!readOnly)actions.append(button(tr('新建页面'),()=>edit(),Plus,'primary'))
      stage.hidden=!v||!project
      page.querySelector('.wiki-empty')?.remove()
      if(!stage.hidden)return await load()
      page.append(el('div','wiki-empty stack',icon(FolderGit2,34),el('h2','',v?tr('请关联可用项目'):tr('连接 Git 仓库，开始整理知识')),
        el('p','muted',tr('从已有仓库读取 Markdown，或在主机建立本地知识库。原生 Agent 可通过 MCP 检索和维护项目资料。')),
        projects.length?button(tr('连接知识库'),()=>configure(v),Plus,'primary'):el('p','',tr('请先创建一个项目。'))))
    }catch(e){if(seq===epoch)actions.replaceChildren(el('p','error',e instanceof Error?e.message:String(e)),button(tr('重新加载'),()=>void reload(),RefreshCw))}
  }
  void reload()
  return {
    dispose:()=>{epoch++;detail++},
    update:()=>{if(document.activeElement!==query&&!document.querySelector('dialog[open]'))void reload()}
  }
}
