import { ArrowLeft, ArrowRight, FolderGit2, GitBranch, Plus, RefreshCw } from 'lucide'
import type {Context,Topic} from '../../contracts/api.ts'
import type {Manifest,activity} from '../../modules/transfer/index.ts'
import type {TransferRecord} from '../../modules/handoff.ts'
import {tr,fmtDate} from '../i18n.ts'
import {button,el,field,icon,input,modal,notice,select} from '../ui.ts'

type Status=Awaited<ReturnType<typeof activity>>
type Capture={id:string,manifest:Manifest}
type HandbackReply={topic:Topic,id:string,node:string,cwd:string,driver:string,switched:boolean,inPlace:boolean}
const message=(reason:unknown)=>reason instanceof Error?reason.message:String(reason)
function change(v:string) {
  const map:Record<string,string>={M:tr('修改'),A:tr('新增'),D:tr('删除'),T:tr('类型更改'),U:tr('有冲突'),'?':tr('未跟踪')}
  return map[v]??v
}
function transferStatePill(state:TransferRecord['state']) {
  const cls=state==='verified'?'ok':state==='failed'||state==='unconfirmed'?'warn':''
  const label=state==='verified'?tr('已校验'):state==='unconfirmed'?tr('待确认'):state==='failed'?tr('失败'):tr('已取消')
  return el('span','status-pill '+cls,label)
}
function confirmHandback(ctx:Context,copyTopic:Topic,record:TransferRecord|undefined,onDone:()=>void) {
  const originTopic=copyTopic.from?ctx.state.topics.find(t=>t.id===copyTopic.from):undefined
  const destNodeId=record?.sourceNode||originTopic?.node||''
  const destNode=ctx.state.nodes.find(n=>n.id===destNodeId)
  const originCwd=record?.sourceCwd||originTopic?.cwd||destNode?.folders[0]||''
  const folders=destNode?[...new Set([originCwd,...destNode.folders].filter(Boolean))]:(originCwd?[originCwd]:[])
  const inPlace=input(); inPlace.type='checkbox'; inPlace.checked=true
  const switchTopic=input(); switchTopic.type='checkbox'; switchTopic.checked=false
  const targetFolder=select(folders.map(f=>[f,f]),originCwd)
  const staging=select([['',tr('不指定暂存目录')],...folders.map((f):[string,string]=>[f,f])],'')
  const driver=select((destNode?.drivers??[]).map(d=>[d.id,d.label]),originTopic?.driver||copyTopic.driver)
  const folderField=field(tr('原目标目录'),targetFolder)
  const stagingField=field(tr('暂存目录（可选，原目录有改动时使用）'),staging)
  const syncMode=()=>{
    stagingField.hidden=!inPlace.checked
    folderField.hidden=inPlace.checked
  }
  inPlace.onchange=syncMode
  syncMode()
  const err=el('p','error')
  const submit=button(tr('确认带回'),async()=>{
    submit.disabled=true
    err.textContent=''
    try{
      const res=await ctx.api<HandbackReply>('/api/handback',{
        topic:copyTopic.id,
        node:destNodeId||undefined,
        cwd:inPlace.checked?originCwd:targetFolder.value,
        stagingCwd:inPlace.checked&&staging.value?staging.value:undefined,
        driver:driver.value||undefined,
        switchTopic:switchTopic.checked,
      })
      dialog.close()
      notice(res.inPlace?tr('已原位带回原工作区'):tr('已带回工作区副本'))
      await ctx.refresh()
      onDone()
      ctx.navigate(res.topic.project,res.topic.id)
    }catch(e){err.textContent=message(e);submit.disabled=false}
  },ArrowLeft,'btn primary')
  const offline=!destNode||!destNode.online||!destNode.drivers.length
  submit.disabled=offline
  const dialog=modal(tr('确认带回原工作区'),
    el('b','',`${copyTopic.name} → ${destNode?.name||destNodeId||'?'} · ${originCwd}`),
    el('label','row',inPlace,tr('原位应用回原工作目录（未改动时直接合并）')),
    folderField,
    stagingField,
    destNode?.drivers.length?field(tr('原生工具'),driver):null,
    el('label','row',switchTopic,tr('带回后切换当前话题到原工作区')),
    offline&&el('p','warning',tr('原工作区机器离线，无法带回。')),
    err,
    el('div','row',el('span','grow'),button(tr('取消'),()=>dialog.close(),undefined,'btn'),submit))
  return dialog
}
function confirmTransfer(ctx:Context,source:Topic,capture:Capture) {
  const {id,manifest:m}=capture
  const project=ctx.state.projects.find(p=>p.id===source.project)
  const parent=project?.parent?ctx.state.projects.find(p=>p.id===project.parent):undefined
  const target=ctx.state.nodes.filter(n=>
    n.online&&
    n.id!==source.node&&
    n.folders.length>0&&
    n.drivers.length>0&&
    [project,parent].every(scope=>!scope?.machines?.length||scope.machines.includes(n.id))
  )
  const node=select(target.map(n=>[n.id,n.name]),target[0]?.id)
  const config=el('div','stack')
  let cwd:HTMLSelectElement,driver:HTMLSelectElement
  const reload=()=>{
    const n=target.find(x=>x.id===node.value)
    if(!n)return
    cwd=select(n.folders.map(f=>[f,f]))
    driver=select(n.drivers.map(d=>[d.id,d.label]),source.driver)
    config.replaceChildren(field(tr('目标父目录'),cwd),field(tr('原生工具'),driver))
  }
  node.onchange=reload
  reload()
  const status=el('p','error')
  const submit=button(tr('确认创建独立副本'),async()=>{
    submit.disabled=true
    status.textContent=''
    try{
      const next=await ctx.api<Topic>('/api/prepare',{topic:source.id,id,node:node.value,cwd:cwd.value,driver:driver.value})
      dialog.close()
      await ctx.refresh()
      ctx.navigate(next.project,next.id)
    } catch(e){status.textContent=message(e);submit.disabled=false}
  },ArrowRight,'btn primary')
  submit.disabled=!target.length
  const list=el('details','',el('summary','',tr('查看本次改动和校验编号')),
    el('pre','',[
      tr('移交编号 {0}',id),
      ...m.index.map(i=>tr('暂存 ')+i.path),
      ...m.work.map(i=>(m.files.includes(i.path)?tr('额外文件 '):tr('工作区 '))+i.path)
    ].join('\n')))
  const dialog=modal(tr('确认传送工作区'),
    el('b','',source.name+' · '+(m.branch??tr('分离头'))+' · '+m.head.slice(0,10)),
    el('p','muted',tr('包含所选提交的全部 Git 历史、{0} 项暂存和 {1} 项未暂存改动、{2} 个额外文件，共 {3} MiB。未选的 {4} 个文件不会传送。',
      m.staged,m.unstaged,m.files.length,(m.bytes/1048576).toFixed(2),m.omitted)),
    list,field(tr('目标机器'),node),config,
    el('p','',tr('仅在目标位置创建新目录与话题。原目录、原线程和正在运行的任务保持不变。不会发送消息。')),
    !target.length&&el('p','warning',tr('尚无已登记工作目录的其他在线机器。')),status,submit)
  return dialog
}

export function mountTransfer(root:HTMLElement,ctx:Context) {
  const getTopics=()=>ctx.state.topics.filter(t=>!t.archived&&t.project===ctx.project?.id)
  const panel=el('section','stack')
  root.append(panel)
  let version=0,dialog:HTMLDialogElement|undefined
  const selectTopic=select([],ctx.topic?.id)
  selectTopic.setAttribute('aria-label',tr('查看改动的话题'))
  const emptyNote=el('small','',tr('项目话题绑定 Git 仓库后，可查看改动并传送独立副本。'))
  const body=el('div','stack')
  const transfersBox=el('div','stack')
  const refresh=button(tr('查看改动'),()=>void load(),RefreshCw,'btn')
  panel.append(el('div','row',icon(FolderGit2),el('h3','grow',tr('Git 工作区')),refresh),emptyNote,selectTopic,body,transfersBox)
  let transferRecords:TransferRecord[]=[],transfersRev=0
  const nodeName=(id?:string)=>id?ctx.state.nodes.find(n=>n.id===id)?.name||id:'?'
  async function loadTransfers() {
    const pid=ctx.project?.id
    if(!pid){transfersBox.replaceChildren();return}
    const ticket=++transfersRev
    try{
      const rows=await ctx.api<TransferRecord[]>('/api/transfers?project='+encodeURIComponent(pid)+'&limit=20')
      if(ticket!==transfersRev||!panel.isConnected)return
      transferRecords=Array.isArray(rows)?rows:[]
      renderTransfers()
    }catch{if(ticket===transfersRev)transfersBox.replaceChildren()}
  }
  function renderTransfers() {
    if(!transferRecords.length){transfersBox.replaceChildren();return}
    const block=el('section','manage-block stack',el('h2','',tr('最近移交与副本')))
    for(const rec of transferRecords){
      const copyTopic=rec.target?ctx.state.topics.find(t=>t.id===rec.target&&!t.archived):undefined
      const dirLabel=rec.direction==='handback'?tr('回传'):tr('副本移交')
      const route=`${nodeName(rec.sourceNode)}:${rec.sourceCwd||'?'} → ${nodeName(rec.node)}:${rec.targetPath||rec.cwd}`
      const meta=[rec.updatedAt||rec.createdAt?fmtDate((rec.updatedAt||rec.createdAt)!):'',rec.reused?tr('复用副本'):'',rec.error||''].filter(Boolean).join(' · ')
      const acts=el('div','row wrap')
      if(copyTopic)acts.append(button(tr('打开话题'),()=>ctx.navigate(copyTopic.project,copyTopic.id),undefined,'btn'))
      if(rec.state==='verified'&&rec.direction!=='handback'&&copyTopic){
        acts.append(button(tr('带回原工作区'),()=>{dialog=confirmHandback(ctx,copyTopic,rec,()=>void loadTransfers())},ArrowLeft,'btn primary'))
      }
      block.append(el('div','manage-line row',
        el('div','grow',
          el('div','row wrap',el('b','',dirLabel),transferStatePill(rec.state)),
          el('p','muted',route),
          meta&&el('small','muted',meta)),
        acts))
    }
    transfersBox.replaceChildren(block)
  }
  function syncTopics() {
    const topics=getTopics()
    const current=selectTopic.value||ctx.topic?.id||topics[0]?.id
    selectTopic.replaceChildren(...topics.map(t=>new Option(t.name+' · '+t.cwd,t.id,false,t.id===current)))
    refresh.disabled=!topics.length
    emptyNote.hidden=topics.length>0
    selectTopic.hidden=!topics.length
    if(!topics.length)body.replaceChildren()
  }
  syncTopics()
  void loadTransfers()
  selectTopic.onchange=()=>{version++;body.replaceChildren();refresh.disabled=false}
  async function load(){
    const current=++version
    const topic=getTopics().find(t=>t.id===selectTopic.value)
    if(!topic)return
    refresh.disabled=true
    body.replaceChildren(el('small','',tr('正在读取执行机上的 Git 状态…')))
    try{
      const r=await ctx.api<Status>('/api/activity?topic='+encodeURIComponent(topic.id))
      if(current!==version)return
      const extras=new Set<string>()
      const rows=el('div','manage-block')
      for(const f of r.files) {
        const label=el('label','manage-line row')
        const extra=f.index==='?'
        if(extra) {
          const pick=input()
          pick.type='checkbox'
          pick.setAttribute('aria-label',tr('携带 ')+f.path)
          pick.onchange=()=>pick.checked?extras.add(f.path):extras.delete(f.path)
          label.append(pick)
        }
        const info=extra?tr('未跟踪'):[f.index!==' '&&tr('暂存')+change(f.index),f.work!==' '&&tr('工作区')+change(f.work)].filter(Boolean).join(' · ')
        label.append(el('code','grow',f.path),el('small','',info))
        rows.append(label)
      }
      if(!r.files.length)rows.append(el('p','muted',tr('工作区与当前提交一致。')))
      const feedback=el('small','error')
      const capture=button(tr('生成移交清单'),async()=>{
        capture.disabled=true
        feedback.textContent=''
        try{
          const snapshot=await ctx.api<Capture>('/api/capture',{topic:topic.id,files:[...extras]})
          if(current===version)dialog=confirmTransfer(ctx,topic,snapshot)
        }catch(e){feedback.textContent=message(e)}
        finally{capture.disabled=false}
      },Plus,'btn')
      capture.disabled=r.shallow
      const matchingTransfer=transferRecords.find(x=>x.target===topic.id&&x.state==='verified'&&x.direction!=='handback')
      const handbackBtn=(matchingTransfer||topic.from)?button(tr('带回原工作区'),()=>{
        dialog=confirmHandback(ctx,topic,matchingTransfer,()=>void loadTransfers())
      },ArrowLeft,'btn'):null
      body.replaceChildren(el('div','row',icon(GitBranch),el('b','grow',r.branch??tr('分离头')),el('code','',r.head.slice(0,10))),
        rows,el('small','',r.shallow?tr('浅仓库需补全历史后才能移交。'):
          tr('生成清单会将当前分支的完整历史和跟踪文件改动传到主机。额外文件仅携带勾选项，合计上限 12 MiB。')),
        el('div','row wrap',capture,handbackBtn,feedback))
    }catch(e){if(current===version)body.replaceChildren(el('p','error',message(e)))}
    finally{if(current===version)refresh.disabled=false}
  }
  return {
    dispose:()=>{version++;transfersRev++;dialog?.close();panel.remove()},
    update:()=>{syncTopics();void loadTransfers()}
  }
}
