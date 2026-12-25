import {BookOpen,Check,CloudSync,FileText,FolderGit2,GitCommitHorizontal,History,Link2,Pencil,Plus,RefreshCw,Search} from 'lucide'
import {markdown} from '../content.ts'

import {button,el,field,icon,input,modal,select,tool} from '../ui.ts'
import type {Context} from '../../contracts/api.ts'
import type {Vault} from '../../modules/wiki/git.ts'
import type {Page} from '../../modules/wiki/pages.ts'

type Full=Page&{content:string,backlinks:Page[]}
type Revision={time:string,commit:string,title:string}
const styles=`
.wiki-view{max-width:1210px;margin:auto;padding:24px;overflow-wrap:anywhere;min-width:0}
.wiki-view h2{font-size:16px;min-width:110px}
.wiki-actions{flex-wrap:wrap}
.wiki-actions select{width:auto;max-width:210px}
.wiki-stage:not([hidden]){display:grid;grid-template-columns:minmax(200px,26%) minmax(0,1fr);border-top:1px solid var(--line);min-height:60vh}
.wiki-nav{border-right:1px solid var(--line);padding:18px 16px 16px 0}
.wiki-body{padding:18px 0 18px 26px;align-items:stretch}
.wiki-body>button{align-self:flex-start}
.wiki-items button{width:100%;display:grid;text-align:left;grid-template-columns:minmax(0,1fr);justify-items:start;gap:3px;padding:11px}
.wiki-items button>*{max-width:100%}
.wiki-caption{padding:14px 4px}
.wiki-empty{text-align:center;align-items:center;max-width:400px;margin:12vh auto}
.wiki-body table{display:block;max-width:100%;overflow:auto}
@media(max-width:780px){
.wiki-view{padding:12px}
.wiki-stage:not([hidden]){grid-template-columns:100%}
.wiki-nav{padding-right:0;border:0;border-bottom:1px solid var(--line)}
.wiki-body{padding-left:0}
.wiki-items{max-height:27vh;overflow:auto}
.wiki-actions select{max-width:100%;flex:auto}
}
`
function rendered(body:string) {
  const result=el('article','markdown')
  markdown(result,body)
  return result
}

export function mount(root:HTMLElement,view:string,ctx:Context) {
  const global=view==='knowledge',projects=ctx.state.projects.filter(p=>!p.archived)
  let project=global?'':ctx.project?.id??''
  let selected='',focus='',epoch=0,detail=0
  let vaults:Vault[]=[]
  const page=el('section','wiki-view stack')
  const actions=el('div','row wiki-actions')
  const nav=el('aside','wiki-nav'),article=el('div','wiki-body stack')
  const query=input('','搜索标题和正文')
  query.setAttribute('aria-label','搜索知识库')
  const hints=el('small','grow')
  const rows=el('div','wiki-items')
  const stage=el('div','wiki-stage',nav,article)
  const archived=input()
  archived.type='checkbox'
  archived.onchange=()=>void load()
  nav.append(el('div','row wiki-query',query,tool('搜索',Search,()=>void load())),
    el('div','row wiki-caption',hints,el('label','row',archived,'含废弃')),rows)
  page.append(el('style','',styles),actions,stage)
  root.replaceChildren(page)
  query.onkeydown=e=>{if(e.key==='Enter')void load()}
  query.oninput=()=>{if(!query.value)void load()}
  const params=(extra:Record<string,string>={})=>new URLSearchParams({project,vault_id:selected,...extra})
  const get=(path:string,extra?:Record<string,string>)=>ctx.api('/api/wiki/'+path+'?'+params(extra))
  const post=(path:string,b:object)=>ctx.api('/api/wiki/'+path,{project,vault_id:selected,...b})
  const vault=()=>vaults.find(v=>v.id===selected)
  const showError=(error:unknown)=>ctx.notice(error instanceof Error?error.message:String(error))
  function action(text:string,fn:()=>Promise<void>){
    const save=button(text,async()=>{
      save.disabled=true
      try{await fn()}catch(e){showError(e)}finally{save.disabled=false}
    },Check,'primary')
    return save
  }
  function configure(current?:Vault) {
    const name=input(current?.name,'项目资料'),remote=input('','可留空，创建主机本地仓库'),branch=input('','自动识别默认分支')
    const box=el('div','stack')
    const checks=projects.map(p=>{
      const c=input()
      c.type='checkbox';c.checked=current?current.projects.includes(p.id):p.id===project
      box.append(el('label','row',c,p.name))
      return [p.id,c] as const
    })
    const save=action(current?'保存关联':'连接知识库',async()=>{
      const ids=checks.filter(([,c])=>c.checked).map(([id])=>id)
      if(!ids.length)throw Error('请至少选择一个项目。')
      const v=await post(current?'projects':'register',current?{projects:ids}:
        {projects:ids,name:name.value.trim(),remote:remote.value.trim(),branch:branch.value.trim()})
      d.close()
      project=ids.includes(project)?project:ids[0]
      selected=v.id;focus='';query.value=''
      await reload()
    })
    const d=modal(current?'关联项目':'连接 Git 知识库',
      current?el('b','',current.name):field('知识库名称',name),
      !current&&field('Git 远端地址或主机上的绝对路径',remote),
      !current&&field('分支',branch),el('b','','允许使用的项目'),box,save)
  }
  function edit(original?:Full,restore?:Full) {
    const path=input(original?.path??'projects/'+project+'/','notes.md',true)
    path.disabled=!!original
    const content=el('textarea')
    content.rows=16;content.spellcheck=false
    content.value=restore?.content??original?.content??'# '
    const reason=input(restore?'恢复到 '+restore.commit.slice(0,9):'','说明本次改动',true)
    const save=action('提交到本地 Git',async()=>{
      const next=await post('page',{path:path.value,content:content.value,rationale:reason.value,base_blob:original?.blob})
      d.close()
      focus=next.path;query.value='';archived.checked=next.status==='deprecated'
      await load()
    })
    const d=modal(restore?'恢复历史版本':original?'编辑页面':'新建 Markdown 页面',
      field('相对路径',path),field('Markdown 正文和 YAML 文件头',content),field('提交说明',reason),
      el('small','','提交只写入主机上的知识库。连接了远端时，可点「同步」推送。'),save)
    d.style.width='min(840px,94vw)'
    content.focus()
  }
  async function history(p?:Full) {
    const gen=epoch
    try{
      const result=await get('history',p?{path:p.path}:{})
      if(gen!==epoch)return
      const list=el('div','stack')
      if(result.dirty)list.append(el('p','warning','主机有未提交的修改。以下仅显示已提交的历史。'))
      const dialog=modal(p?'页面历史':'提交历史',list)
      for(const r of result.commits as Revision[]) {
        const row=el('div','row',icon(GitCommitHorizontal),el('div','grow',
          el('b','',r.title),el('div','muted',new Date(r.time).toLocaleString()+' · '+r.commit.slice(0,9))))
        if(p)row.append(button('查看',async()=>{
          try{
            const prev=await get('page',{cite:'wiki:'+selected+'/'+p.path+'@'+r.commit})
            if(gen!==epoch||!dialog.open)return
            const show=modal('版本 '+r.commit.slice(0,9),el('pre','',prev.content),
              p.blob!==prev.blob&&button('恢复为新提交',()=>{show.close();dialog.close();edit(p,prev)},History,'btn'))
            show.style.width='min(820px,94vw)'
          }catch(e){showError(e)}
        }))
        list.append(row)
      }
    }catch(e){showError(e)}
  }
  async function show(path:string) {
    const seq=++detail
    focus=path
    for(const row of rows.querySelectorAll('button'))row.setAttribute('aria-pressed',String(row.dataset.path===path))
    article.replaceChildren(el('small','','正在读取页面…'))
    try{
      const p:Full=await get('page',{cite:'wiki:'+selected+'/'+path})
      if(detail!==seq)return
      const title=el('div','row wiki-actions',el('small','grow',p.path+' · '+p.commit.slice(0,9)),
        tool('复制引用',Link2,()=>navigator.clipboard.writeText(p.cite).then(()=>ctx.notice('已复制页面引用'),showError)),
        button('历史',()=>void history(p),History),button('编辑',()=>edit(p),Pencil,'btn'))
      article.replaceChildren(title)
      if(p.status==='deprecated')article.append(el('div','warning','此页已废弃'))
      if(p.raw_frontmatter)article.append(el('details','',el('summary','muted','页面属性'),el('pre','',p.raw_frontmatter)))
      article.append(rendered(p.body))
      if(p.backlinks.length)article.append(el('div','stack',el('b','','引用此页'),
        ...p.backlinks.map(b=>button(b.title,()=>void show(b.path),FileText))))
    }catch(e){if(detail===seq)article.replaceChildren(el('p','error',String(e)))}
  }
  async function load() {
    const current=++epoch
    detail++
    rows.replaceChildren()
    hints.textContent='正在读取…'
    article.replaceChildren()
    try{
      const r=await get('pages',{query:query.value.trim(),include_deprecated:String(archived.checked)})
      if(current!==epoch)return
      const pages:Page[]=r.items??r.pages
      hints.textContent=r.total>pages.length?'前 '+pages.length+' / '+r.total+' 页':pages.length+' 页'
      for(const p of pages) {
        const row=button('',()=>void show(p.path))
        row.dataset.path=p.path
        row.append(el('b','clip',(p.status==='deprecated'?'已废弃 · ':'')+p.title),el('small','clip',p.summary||p.path))
        rows.append(row)
      }
      if(pages.length)await show(pages.find(p=>p.path===focus)?.path??pages[0].path)
      else {
        article.append(el('p','muted',query.value?'未找到匹配的页面。':'当前目录下还没有页面。'))
        if(!query.value)article.append(button('新建页面',()=>edit(),Plus,'btn'))
      }
    }catch(e){if(current===epoch){hints.textContent='读取失败';article.replaceChildren(el('p','error',String(e)))}}
  }
  function synchronize() {
    const v=vault()
    if(!v)return
    const apply=action('同步当前分支',async()=>{
      const result=await post('sync',{})
      d.close()
      const labels:Record<string,string>={pushed:'已推送本地提交',pulled:'已更新本地版本',current:'与远端一致'}
      ctx.notice(labels[result.state]+' · '+result.commit.slice(0,9))
      await load()
    })
    const d=modal('同步 '+v.name,el('p','',v.remote),el('p','','将拉取远端更新，或将本地领先的提交推送至 '+v.branch+'。双方都有新提交时会暂停，保留两个版本。'),apply)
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
      const links=projects.filter(p=>v?.projects.includes(p.id))
      if(global&&!links.some(p=>p.id===project))project=links[0]?.id??''
      const chooser=select(vaults.map(v=>[v.id,v.name]),selected)
      chooser.setAttribute('aria-label','选择知识库')
      chooser.onchange=()=>{selected=chooser.value;focus='';query.value='';void reload()}
      const scope=select(links.map(p=>[p.id,p.name]),project)
      scope.setAttribute('aria-label','以项目身份查看')
      scope.onchange=()=>{project=scope.value;focus='';query.value='';void load()}
      actions.replaceChildren(icon(BookOpen,19),el('h2','grow','Git 知识库'))
      if(v){
        actions.append(chooser)
        if(global)actions.append(scope)
        actions.append(tool('刷新',RefreshCw,()=>void load()),button('提交历史',()=>void history(),History),
          button('关联项目',()=>configure(v),Link2))
        if(v.remote)actions.append(button('同步',synchronize,CloudSync,'btn'))
      }
      actions.append(button('连接知识库',()=>configure(),FolderGit2,v?'':'btn'))
      if(v&&project)actions.append(button('新建页面',()=>edit(),Plus,'primary'))
      stage.hidden=!v||!project
      page.querySelector('.wiki-empty')?.remove()
      if(!stage.hidden)return await load()
      page.append(el('div','wiki-empty stack',icon(FolderGit2,34),el('h2','',v?'请关联可用项目':'连接 Git 仓库，开始整理知识'),
        el('p','muted','从已有仓库读取 Markdown，或在主机建立本地知识库。原生 Agent 可通过 MCP 检索和维护项目资料。'),
        projects.length?button('连接知识库',()=>configure(v),Plus,'primary'):el('p','','请先创建一个项目。')))
    }catch(e){if(seq===epoch)actions.replaceChildren(el('p','error',String(e)),button('重新加载',()=>void reload(),RefreshCw))}
  }
  void reload()
  return ()=>{epoch++;detail++}
}
