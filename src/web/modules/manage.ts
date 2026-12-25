import {tr,fmtDate} from '../i18n.ts'
import { groups } from '../../modules/identity/groups.ts'
import { mountAccounts } from './accounts.ts'
import { ArrowUp, BookText, ChevronRight, Cpu, FileText, Folder, FolderOpen, LogIn, RefreshCw, Upload, UserRound, Users } from 'lucide'
import type { Context, Driver, FileRef, Machine, Project } from '../../contracts/api.ts'
import { button, confirmModal, el, field, icon, input, modal, notice, select, tool } from '../ui.ts'
import { download, preview } from '../content.ts'
import { mountTransfer } from './transfer.ts'
import './manage.css'

type Asset=FileRef&{size:number}
type Directory={path:string,folders:string[],files:{name:string,size:number}[],parent?:string}
type Admin={sessions:{id:string,device:string,expires:number,current:boolean}[],version:string,uptime:number,connectionCount:number,receipts:{state:string,id:string,topic:string,at:number}[]}
type Maintenance={state:'running'|'draining'|'paused',paused:boolean,operations:number,outbox:number,active:number,transfers:number,imOutbox?:number,queries:number,writers:number}


function heading(title:string,note='') {
  return el('div','manage-heading',el('h1','',title),note&&el('p','muted',note))
}
function line(label:string,detail:string,...actions:HTMLElement[]) {
  return el('div','manage-line row',el('div','grow',el('b','',label),detail&&el('p','muted',detail)),...actions)
}
function check(value:boolean) {
  const n=input()
  n.type='checkbox'
  n.checked=value
  return n
}
function tag(online:boolean) { return el('span','machine-tag'+(online?' online':''),online?tr('在线'):tr('离线')) }

const accountLabel=(d:Driver)=>[d.label,d.account].filter(Boolean).join(' · ')
const loginState=(d:Driver)=>d.login===false?tr('尚未登录'):d.login===true?tr('已登录'):tr('由原生工具管理')
const bytes=(size:number)=>size<1024?size+' B':size<1048576?(size/1024).toFixed(1)+' KB':(size/1048576).toFixed(1)+' MB'
function signIn(ctx:Context,node:Machine,driver:Driver,done:()=>void) {
  const status=el('p','muted',tr('正在打开原生登录…'))
  const actions=el('div','row')
  const d=modal(tr('登录 ')+driver.label,el('b','',node.name),status,actions)
  let timer=0,signInId='',settled=false
  const cancelRemote=()=>{
    if(settled||!signInId)return
    const id=signInId
    settled=true
    signInId=''
    void ctx.api('/api/sign-in/cancel',{id}).catch(()=>{})
  }
  const cancelBtn=()=>button(tr('取消'),()=>{cancelRemote();d.close()},undefined,'btn')
  actions.replaceChildren(cancelBtn())
  d.addEventListener('close',()=>{clearTimeout(timer);cancelRemote()})
  const error=(err:unknown)=>{
    settled=true
    if(!d.open)return
    status.textContent=(err as Error).message
    actions.replaceChildren(button(tr('重试'),()=>{d.close();signIn(ctx,node,driver,done)},RefreshCw,'btn'))
  }
  const poll=async(id:string)=>{
    if(!d.open||settled)return
    try{
      const r=await ctx.api<{state:string,text:string,url?:string}>('/api/sign-in?id='+encodeURIComponent(id))
      if(!d.open||settled)return
      status.textContent=r.text||tr('请在执行机上完成原生验证。')
      if(r.state==='completed'){
        settled=true
        await ctx.refresh()
        done()
        actions.replaceChildren(button(tr('完成'),()=>d.close(),undefined,'btn primary'))
      } else if(r.state==='cancelled'){
        settled=true
        status.textContent=r.text||tr('已取消登录')
        actions.replaceChildren(button(tr('关闭'),()=>d.close(),undefined,'btn'))
      } else if(r.state==='waiting'){
        const buttons:HTMLElement[]=[]
        if(r.url&&/^https:\/\//i.test(r.url)){
          const a=el('a','btn',tr('打开登录页面'))
          a.href=r.url
          a.rel='noopener noreferrer'
          a.target='_blank'
          buttons.push(a)
        }
        buttons.push(cancelBtn())
        if(actions.querySelector('a')?.href!==(r.url||undefined)||actions.childElementCount!==buttons.length){
          actions.replaceChildren(...buttons)
        }
        timer=window.setTimeout(()=>poll(id),1600)
      } else error(new Error(r.text||tr('原生登录未完成。')))
    }catch(e){error(e)}
  }
  ctx.api<{id:string}>('/api/sign-in',{node:node.id,driver:driver.id}).then(r=>{
    if(!d.open){
      void ctx.api('/api/sign-in/cancel',{id:r.id}).catch(()=>{})
      return
    }
    signInId=r.id
    void poll(r.id)
  },error)
}
function signInButton(ctx:Context,node:Machine,d:Driver,refresh:()=>void) {
  const b=button(d.login===true?tr('重新登录'):tr('登录'),()=>signIn(ctx,node,d,refresh),LogIn,'btn')
  b.disabled=!node.online
  b.title=b.disabled?tr('执行机上线后可登录'):d.label+' · '+node.name
  return b
}
function directory(ctx:Context,node:Machine,root:string) {
  const body=el('div','stack')
  const d=modal(node.name+tr(' · 工作目录'),body)
  d.classList.add('file-window')
  let revision=0
  async function read(path:string) {
    const current=++revision
    body.replaceChildren(el('p','muted',tr('正在读取…')))
    try{
      const q=new URLSearchParams({node:node.id,path})
      const folder=await ctx.api<Directory>('/api/directories?'+q)
      if(!d.open||revision!==current)return
      const sep=folder.path.includes('\\')?'\\':'/'
      const result=el('div','file-list')
      for(const name of folder.folders){
        const b=button(name,()=>read((folder.path.endsWith(sep)?folder.path:folder.path+sep)+name),Folder,'dir-entry')
        b.append(icon(ChevronRight,14))
        result.append(b)
      }
      for(const f of folder.files)result.append(el('span','dir-entry row',icon(FileText),el('span','grow',f.name),el('small','',bytes(f.size))))
      body.replaceChildren(el('div','row',folder.parent&&tool(tr('上级目录'),ArrowUp,()=>read(folder.parent!)),el('code','grow',folder.path)),
        result.childElementCount?result:el('p','muted',tr('空目录')))
    }catch(e){
      body.replaceChildren(el('p','error',(e as Error).message),button(tr('返回工作区'),()=>read(root),undefined,'btn'))
    }
  }
  void read(root)
}

function machines(root:HTMLElement,ctx:Context) {
  const tabs=el('div','manage-tabs row')
  const list=el('div','stack')
  root.append(tabs,list)
  let current='accounts'
  function render() {
    if(!root.isConnected)return
    const nodes=ctx.state.nodes
    const reprobeBtn=tool(tr('刷新机器'),RefreshCw,async()=>{
      reprobeBtn.disabled=true
      try{
        const online=ctx.state.nodes.filter(n=>n.online)
        await Promise.allSettled(online.map(n=>ctx.api('/api/machines/reprobe',{node:n.id})))
        await ctx.refresh()
        render()
      }catch(e){notice(e)}
      finally{reprobeBtn.disabled=false}
    })
    tabs.replaceChildren(...[['accounts',tr('账号')],['nodes',tr('机器节点')]].map(([id,label])=>
      button(label,()=>{current=id;render()},id==='accounts'?UserRound:Cpu,id===current?'on':'')),
      el('div','grow'),reprobeBtn)
    if(!nodes.length){
      list.replaceChildren(heading(tr('尚无执行机器'),tr('在执行机连接此 Host 后，刷新查看原生工具和工作目录。')))
      return
    }
    list.replaceChildren()
    if(current==='nodes'){
      list.append(heading(tr('在线机器与并发'),nodes.filter(n=>n.online).length+' / '+nodes.length+tr(' 台在线')))
      for(const n of nodes){
        const details=el('details','manage-block',el('summary','',n.name+' · '+n.platform+' ',tag(n.online)))
        details.open=nodes.length===1
        for(const d of n.drivers)details.append(line([d.label,d.version].filter(Boolean).join(' '),[d.account,loginState(d)].filter(Boolean).join(' · '),signInButton(ctx,n,d,render)))
        for(const path of n.folders){
          const b=button(tr('浏览'),()=>directory(ctx,n,path),FolderOpen,'btn')
          b.disabled=!n.online
          details.append(line(path,tr('工作目录'),b))
        }
        list.append(details)
      }
      return
    }
    list.append(heading(tr('Harness 与账号'),tr('同一身份在各台机器上的登录列在一起。登录与切换对话相互独立。')))
    const grouped=groups(nodes)
    if(!grouped.length)list.append(el('p','muted',tr('机器尚未报告可用工具。')))
    for(const {members:group} of grouped){
      const {driver:d}=group[0]
      const label=accountLabel(d)
      const card=el('section','manage-block',el('h2','row',icon(UserRound),label))
      for(const {node,driver} of group)card.append(line(node.name,[driver.version,loginState(driver)].filter(Boolean).join(' · '),tag(node.online),signInButton(ctx,node,driver,render)))
      list.append(card)
    }
  }
  render()
  return render
}

function accessOptions(ctx:Context,p:Project) {
  const status=el('small','muted')
  const create=button(tr('生成外部连接'),async()=>{
    create.disabled=true
    try{
      const reply=await ctx.api<{secret:string}>('/api/mcp',{project:p.id})
      const grant=input(reply.secret)
      grant.readOnly=true
      grant.type='password'
      grant.autocomplete='off'
      const copy=button(tr('复制密钥'),async()=>{
        try{await navigator.clipboard.writeText(grant.value);copy.textContent=tr('已复制')}
        catch{grant.type='text';grant.select()}
      },undefined,'btn')
      const win=modal(tr('连接「{0}」',p.name),
        el('p','',tr('在外部客户端中使用以下启动命令，按名称分别设置两个环境变量。')),
        el('code','','node <tycho-native>/mcp-client.ts'),
        el('code','','TYCHO_MCP_URL = '+location.origin),
        field('TYCHO_MCP_GRANT',grant),
        el('p','warning',tr('密钥仅显示一次，请保存到客户端的私有配置。')),
        el('div','row',button(tr('显示或隐藏'),()=>{grant.type=grant.type==='password'?'text':'password'},undefined,'link'),copy))
      win.addEventListener('close',()=>{grant.value=''})
    }catch(e){status.textContent=(e as Error).message}
    finally{create.disabled=false}
  },undefined,'btn')
  const revoke=button(tr('撤销全部连接'),()=>confirmModal(tr('撤销项目连接'),tr('所有使用本项目连接密钥的客户端都将失去访问权。'),tr('撤销'),async()=>{
    await ctx.api('/api/mcp',{project:p.id,revoke:true})
    status.textContent=tr('已撤销全部项目连接。')
  }),undefined,'btn')
  return el('section','manage-block stack',el('h2','',tr('外部客户端')),el('small','',tr('先启用项目 MCP 并保存设置，再为每个外部客户端单独生成密钥。关闭 MCP 并保存会撤销已有密钥。')),el('div','row',create,revoke),status)
}
function projectSettings(root:HTMLElement,ctx:Context,p:Project) {
  const parent=ctx.state.projects.find(q=>q.id===p.parent)
  const nodes=ctx.state.nodes.filter(n=>!parent?.machines?.length||parent.machines.includes(n.id))
  const nav=el('div','manage-tabs')
  const form=el('form','stack')
  const name=input(p.name,'',true),emoji=input(p.icon),group=input(p.group)
  const note=el('textarea')
  note.rows=6
  note.value=p.note||''
  const chat=check(p.chat!==false),mcp=check(!!p.mcp)
  const contacts=ctx.state.projects.filter(q=>q.id!==p.id&&!q.archived).map(q=>({project:q,on:check(p.contacts?.includes(q.id)||false)}))
  const allowlist=el('section','manage-block stack',el('h2','',tr('允许联系的项目')),
    ...contacts.map(({project:q,on})=>el('label','row',on,q.parent?(ctx.state.projects.find(x=>x.id===q.parent)?.name||tr('主项目'))+' · '+q.name:q.name)))
  const limited=check(!!p.machines?.length)
  const candidates=nodes.map(n=>({machine:n,on:check(p.machines?.includes(n.id)||false)}))
  const members=el('div','stack')
  const position=select([]),driver=select([]),folder=select([])
  const login=el('div','row')
  const currentNode=()=>nodes.find(n=>n.id===position.value)
  const currentDriver=()=>currentNode()?.drivers.find(d=>d.id===driver.value)
  function updateLogin() {
    const n=currentNode(),d=currentDriver()
    login.replaceChildren()
    if(n&&d)login.append(el('small','grow',n.name+' · '+loginState(d)),signInButton(ctx,n,d,updateLogin))
  }
  function chooseMachine() {
    const n=currentNode()
    driver.replaceChildren(new Option(tr('使用机器默认工具'),''),...n?.drivers.map(d=>new Option(accountLabel(d),d.id,false,n.id===p.node&&d.id===p.driver))||[])
    folder.replaceChildren(new Option(tr('使用机器默认目录'),''),...n?.folders.map(path=>new Option(path,path,false,n.id===p.node&&path===p.cwd))||[])
    driver.disabled=folder.disabled=!n
    updateLogin()
  }
  function chooseScope() {
    members.hidden=!limited.checked
    const selected=position.value||p.node
    const eligible=candidates.filter(c=>!limited.checked||c.on.checked)
    position.replaceChildren(new Option(tr('跟随可用机器'),''),...eligible.map(({machine:n})=>new Option(n.name+(n.online?'':tr(' · 离线')),n.id,false,n.id===selected)))
    chooseMachine()
  }
  for(const {machine:n,on} of candidates){
    members.append(el('label','row',on,el('span','grow',n.name),tag(n.online)))
    on.onchange=chooseScope
  }
  limited.onchange=chooseScope
  position.onchange=chooseMachine
  driver.onchange=updateLogin
  chooseScope()
  const tabs=[
    {label:tr('基础与外观'),body:[field(tr('项目名称'),name),field(tr('项目图标'),emoji),field(tr('项目分组'),group)]},
    {label:tr('执行与模型'),body:[el('label','row',chat,tr('启用对话与定时')),field(tr('运行位置'),position),field(tr('Harness 与账号'),driver),field(tr('对话工作目录'),folder),login,
      el('small','muted',tr('这些设置用于新对话，正在运行的回合沿用原生设置。可在对话中切换原生模型和权限。'))]},
    {label:tr('职责与偏好'),body:[field(tr('项目说明'),note),el('label','row',mcp,tr('启用项目 MCP')),accessOptions(ctx,p)]},
    {label:tr('代码与机器'),body:[el('label','row',limited,tr('仅允许已勾选的执行机器')),members,el('small','muted',tr('取消限制后可用全部已登记机器。子项目仍需遵守主项目的范围。')),
      button(tr('前往账号与机器'),()=>ctx.navigate(p.id,ctx.topic?.id,'machines'),Cpu,'link')]},
    {label:tr('子项目与协作'),body:parent?[button(tr('主项目 · ')+parent.name,()=>ctx.navigate(parent.id,undefined,'settings'),Users,'btn')]:
      ctx.state.projects.filter(q=>q.parent===p.id&&!q.archived).map(q=>button(q.name,()=>ctx.navigate(q.id),Users,'btn'))}
  ]
  const error=el('p','error')
  const submit=el('button','btn primary',tr('保存项目设置'))
  const buttons=el('div','row',error,el('div','grow'),submit)
  const panels=tabs.map(t=>el('div','stack',heading(t.label,tr('项目级设置 · ')+p.name),...t.body))
  if(!tabs.at(-1)!.body.length)panels.at(-1)!.append(el('p','muted',tr('在左侧项目菜单中选择「新建子项目」。')))
  if(contacts.length)panels.at(-1)!.append(allowlist)
  const show=(i:number)=>{
    panels.forEach((panel,j)=>{panel.hidden=i!==j;nav.children[j].classList.toggle('on',j===i)})
    buttons.hidden=i===4&&!contacts.length
  }
  tabs.forEach(({label},i)=>nav.append(button(label,()=>show(i))))
  show(0)
  form.noValidate=true
  form.append(...panels,buttons)
  root.classList.add('settings-layout')
  root.append(nav,form)
  form.onsubmit=async e=>{
    e.preventDefault()
    const machines=limited.checked?candidates.filter(c=>c.on.checked).map(c=>c.machine.id):[]
    if(!name.value.trim()){show(0);name.focus();return}
    if(limited.checked&&!machines.length){show(3);error.textContent=tr('请勾选至少一台机器。');return}
    submit.disabled=true
    try {
      await ctx.api('/api/project',{id:p.id,name:name.value.trim(),icon:emoji.value.trim(),group:group.value.trim(),note:note.value,
        chat:chat.checked,mcp:mcp.checked,contacts:contacts.filter(c=>c.on.checked).map(c=>c.project.id),machines,node:position.value,driver:driver.value,cwd:folder.value})
      await ctx.refresh()
      notice(tr('项目设置已保存'))
      error.textContent=''
    }catch(e){error.textContent=(e as Error).message}finally{submit.disabled=false}
  }
}
function files(root:HTMLElement,ctx:Context,p:Project) {
  const picker=el('input')
  picker.type='file'
  picker.hidden=picker.multiple=true
  const list=el('div','manage-block')
  const buttonUpload=button(tr('上传文件'),()=>picker.click(),Upload,'btn')
  const filter=input('',tr('按文件名筛选'))
  const result=el('small','muted')
  root.append(el('div','row',heading(tr('项目文件'),p.name),el('span','grow'),buttonUpload),filter,result,picker,list)
  let items:Asset[]=[]
  function show() {
    const filtered=items.filter(f=>f.name.toLowerCase().includes(filter.value.trim().toLowerCase()))
    result.textContent=filtered.length+tr(' 个文件')
    list.replaceChildren(...filtered.map(f=>line(f.name,bytes(f.size),button(tr('预览'),()=>preview(f),BookText,'btn'),download(f))))
    if(!filtered.length)list.append(el('small','muted',tr('没有匹配的文件。')))
  }
  const reload=async()=>{
    try{items=await ctx.api('/api/files?project='+encodeURIComponent(p.id));show()}
    catch(e){result.textContent=(e as Error).message}
  }
  filter.oninput=show
  picker.onchange=async()=>{
    buttonUpload.disabled=true
    try{
      for(const f of Array.from(picker.files||[])){
        await ctx.api('/api/upload?'+new URLSearchParams({project:p.id,name:f.name}),f)
      }
    }catch(e){notice(e)}
    finally{picker.value='';buttonUpload.disabled=false;await reload()}
  }
  void reload()
  return {update:()=>{void reload()}}
}
function system(root:HTMLElement,ctx:Context) {
  let revision=0
  async function load() {
    const ticket=++revision
    try {
      const [a,maint]=await Promise.all([
        ctx.api<Admin>('/api/admin'),
        ctx.api<Maintenance>('/api/maintenance').catch(()=>null)
      ])
      if(ticket!==revision||!root.isConnected)return
      const sections:HTMLElement[]=[heading(tr('系统状态'),'Tycho '+a.version+tr(' · 已运行 ')+Math.floor(a.uptime/60)+tr(' 分钟 · ')+a.connectionCount+tr(' 台机器在线'))]
      if(maint) {
        const stateLabel=maint.state==='paused'?tr('已暂停'):maint.state==='draining'?tr('排空中'):tr('运行中')
        const pill=el('span','status-pill '+(maint.state==='running'?'ok':'warn'),stateLabel)
        const summary=tr('在途 {0} · 队列 {1} · 跨机操作 {2} · 移交 {3} · IM {4}',
          maint.active,maint.outbox,maint.operations,maint.transfers,maint.imOutbox??0)
        const runMaint=async(payload:object)=>{
          await ctx.api('/api/maintenance',payload)
          if(ticket===revision&&root.isConnected)await load()
        }
        const actions=maint.state==='running'
          ? [
              button(tr('进入排空'),()=>void runMaint({action:'drain',graceful:true}).catch(notice),undefined,'btn'),
              button(tr('立即暂停'),()=>confirmModal(tr('确认进入维护暂停'),tr('暂停后将拒绝新写入与定时触发，已有独立原生会话不受影响。'),tr('立即暂停'),()=>runMaint({action:'drain'})),undefined,'btn'),
            ]
          : [button(tr('恢复接单'),()=>void runMaint({action:'resume'}).catch(notice),undefined,'btn primary')]
        sections.push(el('section','manage-block',el('h2','row',el('span','grow',tr('维护与排空')),pill),line(stateLabel,summary,...actions)))
      }
      const sessions=el('section','manage-block',el('h2','',tr('已登录的控制台')))
      for(const s of a.sessions) {
        const detail=tr('到期时间 ')+fmtDate(s.expires)
        const revoke=button(tr('结束登录'),()=>confirmModal(tr('结束登录'),s.device,tr('确认结束'),async()=>{
          await ctx.api('/api/revoke',{id:s.id})
          if(ticket===revision&&root.isConnected)await load()
        }),undefined,'btn')
        sessions.append(line(s.device,detail,s.current?el('small','',tr('当前设备')):revoke))
      }
      const status:Record<string,string>={pending:tr('等待投递'),unconfirmed:tr('尚未确认送达'),failed:tr('失败'),ack:tr('已送达'),end:tr('已结束'),start:tr('已开始'),completed:tr('已完成')}
      const receipts=el('details','manage-block',el('summary','',tr('最近投递记录 · ')+a.receipts.length))
      for(const r of a.receipts){
        const t=ctx.state.topics.find(x=>x.id===r.topic)
        receipts.append(line(t?.name||r.topic,fmtDate(r.at)+' · '+r.id,el('small','',status[r.state]||r.state),
          t?button(tr('查看'),()=>ctx.navigate(t.project,t.id),undefined,'link'):el('span')))
      }
      sections.push(sessions,receipts)
      root.replaceChildren(...sections)
    }catch(e){if(ticket===revision&&root.isConnected)root.replaceChildren(el('p','error',(e as Error).message))}
  }
  void load()
  return {
    dispose:()=>{revision++},
    update:()=>{if(!document.querySelector('dialog[open]'))void load()}
  }
}
export function mount(root:HTMLElement,view:string,ctx:Context) {
  const content=el('div','manage stack')
  root.replaceChildren(content)
  const disposers:(()=>void)[]=[]
  const updaters:(()=>void)[]=[]
  if(view==='machines'){
    const renderMachines=machines(content,ctx)
    const accounts=mountAccounts(content,ctx)
    disposers.push(accounts.dispose)
    updaters.push(renderMachines,accounts.update)
  }
  if(view==='settings'&&ctx.project)projectSettings(content,ctx,ctx.project)
  if(view==='files'&&ctx.project) {
    const filesHandle=files(content,ctx,ctx.project)
    const transfer=el('section','stack')
    content.append(transfer)
    const transferHandle=mountTransfer(transfer,ctx)
    disposers.push(transferHandle.dispose)
    updaters.push(filesHandle.update,transferHandle.update)
  }
  if(view==='system'){
    const sys=system(content,ctx)
    disposers.push(sys.dispose)
    updaters.push(sys.update)
  }
  return {
    dispose:()=>{for(const fn of disposers)fn();content.remove()},
    update:()=>{for(const fn of updaters)fn()}
  }
}
