import {tr,trLabel,language} from './i18n.ts'
import { ArrowUp, ChevronDown, FileText, Monitor, Plus, RefreshCw, Shield, Square, X } from 'lucide'
import type { Context, Control, Entry, FileRef, Project, ThreadPreview, ThreadSummary, Topic } from '../contracts/api.ts'
import {attachFiles} from './desktop.ts'
import { Timeline } from './timeline.ts'
import { button, el, field, icon, input, modal, notice, popover, select, tool } from './ui.ts'

type Draft={text:string,files:FileRef[],topic?:string,pending?:{id:string,topic:string,revision:number,settings:Record<string,string>}}
type PriorHint={ref?:string,node?:string,cwd?:string,driver?:string}
const rank=['minimal','low','medium','high','xhigh','max','ultra']
const actualId=(c:Control)=>c.actual??c.current
const optionLabel=(c:Control,id?:string)=>id?c.options.find(x=>x.id===id)?.label??id:undefined
function cleanChoices(settings?:Record<string,string>):Record<string,string> {
  const next={...(settings||{})}
  if(next.mode==='turbo')delete next.mode
  delete next.confirmTurbo
  return next
}
function controlSummary(c:Control,settings:Record<string,string>) {
  const live=actualId(c)
  const next=settings[c.id]
  if(next&&live&&next!==live)return optionLabel(c,live)+' → '+optionLabel(c,next)
  return optionLabel(c,next||live)
}
function draft(key:string):Draft {
  try {
    const d=JSON.parse(sessionStorage.getItem(key)||'null')
    if(typeof d?.text==='string'&&Array.isArray(d.files))return d
  } catch {}
  return {text:'',files:[]}
}
export class Chat {
  root:HTMLElement
  ctx:Context
  project:Project
  topic?:Topic
  timeline:Timeline
  key:string
  editor=el('textarea')
  picker=el('input')
  chips=el('div','attachments')
  priorBanner=el('div','prior-banner')
  help=el('div','hint')
  stop=tool(tr('停止当前回合'),Square,async()=>{
    if(!this.topic)return
    this.stop.disabled=true
    try{await this.ctx.api('/api/cancel',{topic:this.topic.id})}catch(e){notice(e)}
    finally{this.stop.disabled=false}
  },'stop')
  submit=tool(tr('发送消息'),ArrowUp,()=>this.send(),'send')
  permission=button(tr('权限'),e=>this.pick(e.currentTarget as HTMLElement,true),Shield,'control')
  location=button(tr('执行环境'),()=>this.setup(),Monitor,'control')
  model=button(tr('模型'),e=>this.pick(e.currentTarget as HTMLElement,false),undefined,'control')
  attach=tool(tr('添加附件'),Plus,()=>this.picker.click())
  composer=el('div','composer')
  intro=el('div','empty intro')
  controls:Control[]=[]
  choices:Record<string,string>={}
  data:Draft
  observing=false
  loading=false
  closed=false
  sending=false
  preference?:{node:string,driver:string}
  prior?:PriorHint
  createdTopic?:Topic
  pendingTurbo=false
  detachFiles:()=>void
  uploadQueue:File[]=[]
  uploadActive=false
  last=0
  queue:Entry[]=[]
  get uploading(){return this.uploadQueue.length+(this.uploadActive?1:0)}
  constructor(root:HTMLElement,ctx:Context,project:Project,topic?:Topic) {
    this.root=root
    this.ctx=ctx
    this.project=project
    this.topic=topic
    this.key='tycho.draft.'+project.id+'.'+(topic?.id||'new')
    this.data=draft(this.key)
    this.choices=cleanChoices(topic?.settings||project.settings)
    this.timeline=new Timeline(ctx,{
      controls:items=>{this.controls=items;this.labels()},
      active:busy=>{this.stop.hidden=!busy;this.submit.title=busy?tr('排队发送'):tr('发送消息')},
      draft:text=>{this.editor.setRangeText(text,this.editor.selectionStart,this.editor.selectionEnd,'end');this.edit();this.editor.focus()}
    })
    this.stop.hidden=true
    this.picker.type='file'
    this.picker.multiple=true
    this.picker.hidden=true
    this.picker.onchange=()=>{if(this.picker.files)this.upload([...this.picker.files]);this.picker.value=''}
    const editor=this.editor
    editor.rows=1
    editor.maxLength=500000
    editor.value=this.data.text
    editor.setAttribute('aria-label',tr('消息'))
    editor.oninput=()=>this.edit()
    editor.onkeydown=e=>{
      if(e.key==='Enter'&&!e.isComposing&&!e.shiftKey&&!e.altKey&&(e.metaKey||e.ctrlKey||!matchMedia('(pointer:coarse)').matches)){
        e.preventDefault()
        this.send()
      }
    }
    this.detachFiles=attachFiles(root,editor,this.composer,files=>this.upload(files))
    this.location.classList.add('location')
    this.model.classList.add('model')
    this.permission.classList.add('permission')
    const tools=el('div','row composer-tools',this.attach,this.picker,this.permission,this.location,el('span','grow'),this.model,this.stop,this.submit)
    this.composer.append(this.chips,editor,tools)
    this.priorBanner.hidden=true
    this.help.setAttribute('role','status')
    this.timeline.log.append(this.intro)
    root.className='chat'
    root.append(this.timeline.scroller,el('div','compose-wrap',this.timeline.down,this.priorBanner,this.help,this.composer))
    this.labels()
    this.files()
    this.resize()
    this.sync()
    this.observe()
    if(topic&&(!topic.node||!topic.thread))void this.loadPrior()
    if(!topic&&!project.driver&&!project.node)this.ctx.api<{choice?:{node:string,driver:string}}>('/api/accounts').then(result=>{
      if(this.closed||this.sending||this.data.text||this.data.files.length||this.data.pending)return
      const choice=result.choice
      if(choice&&this.eligible.some(n=>n.id===choice.node&&n.online&&n.drivers.some(d=>d.id===choice.driver))){
        this.preference=choice
        this.labels()
      }
    },()=>{})
    if(!matchMedia('(pointer:coarse)').matches)editor.focus()
  }
  destroy() {
    this.closed=true
    this.detachFiles()
    this.timeline.destroy()
    for(const n of document.querySelectorAll<HTMLElement>('.popup:popover-open'))n.hidePopover()
  }
  observe(reconnect=false) {
    const t=this.topic
    const parent=this.ctx.state.projects.find(p=>p.id===this.project.parent)
    if(!t?.thread||t.archived||this.project.archived||this.project.chat===false||parent?.archived||parent?.chat===false||!this.eligible.some(n=>n.id===t.node&&n.online)){
      this.observing=false
      return
    }
    if(this.observing&&!reconnect)return
    this.observing=true
    this.ctx.api('/api/observe',{topic:t.id}).catch(e=>{if(!this.closed)notice(e)})
  }
  async loadPrior() {
    const t=this.topic
    if(!t||(t.node&&t.thread))return
    try {
      const res=await this.ctx.api<{topic:string,prior:PriorHint|null}>('/api/topic/prior?topic='+encodeURIComponent(t.id))
      if(this.closed||this.topic?.id!==t.id)return
      const prior=res.prior
      if(prior&&(prior.ref||prior.node||prior.driver||prior.cwd)) {
        this.prior=prior
        this.labels()
      }
    }catch{/* Optional legacy metadata lookup */}
  }
  update() {
    if(this.ctx.project)this.project=this.ctx.project
    if(this.ctx.topic) {
      const nextRev=this.ctx.topic.revision??0
      const prevRev=this.topic?.revision??0
      if(!this.topic||nextRev>prevRev) {
        this.topic=this.ctx.topic
        this.choices=cleanChoices(this.topic.settings)
      } else if(nextRev===prevRev) {
        this.topic=this.ctx.topic
      }
      if(this.topic.node&&this.topic.thread)this.prior=undefined
    }
    this.labels()
    this.observe()
  }
  get eligible() {
    const p=this.project
    const parent=this.ctx.state.projects.find(x=>x.id===p.parent)
    return this.ctx.state.nodes.filter(n=>[p,parent].every(x=>!x?.machines?.length||x.machines.includes(n.id)))
  }
  labels() {
    const p=this.project,t=this.topic
    const nodes=t?this.ctx.state.nodes:this.eligible
    const node=nodes.find(n=>n.id===(t?.node||p.node||this.preference?.node))||(!t&&!p.node?nodes.find(n=>n.online):undefined)
    const driver=node?.drivers.find(d=>d.id===(t?.driver||p.driver||this.preference?.driver))||(!t&&!p.driver?node?.drivers[0]:undefined)
    const cwd=t?.cwd||p.cwd||node?.folders[0]
    this.editor.placeholder=tr('发消息给「{0}」',p.name)
    this.intro.replaceChildren(el('h1','',tr('开始与「{0}」对话',p.name)))
    const path=node?[node.name,cwd].filter(Boolean).join(' · '):tr('选择执行机器')
    this.location.title=path
    this.location.setAttribute('aria-label',path)
    this.location.replaceChildren(icon(Monitor),el('span','clip',path),icon(ChevronDown,13))
    const display=this.pendingTurbo?{...this.choices,mode:'turbo'}:this.choices
    const access=this.controls.filter(c=>this.access(c)).map(c=>controlSummary(c,display)).filter(Boolean).join(' · ')||tr('沿用原生会话')
    this.permission.title=tr('权限 · ')+access
    this.permission.setAttribute('aria-label',access)
    this.permission.replaceChildren(icon(Shield),el('span','clip',access),icon(ChevronDown,13))
    const model=[driver?.label||t?.driver||p.driver||tr('选择工具'),...this.controls.filter(c=>!this.access(c)).map(c=>controlSummary(c,display))].filter(Boolean).join(' · ')
    this.model.title=model
    this.model.replaceChildren(el('span','clip',model),icon(ChevronDown,13))
    if(this.prior&&t&&(!t.node||!t.thread)) {
      const summary=[this.prior.ref,this.prior.driver,this.prior.cwd].filter(Boolean).join(' · ')
      this.priorBanner.hidden=false
      this.priorBanner.replaceChildren(
        el('span','grow',el('b','',tr('原线程提示')),summary?' · '+summary:''),
        button(tr('预览并绑定原线程'),()=>this.setup(this.prior),Monitor,'btn')
      )
    } else {
      this.priorBanner.hidden=true
      this.priorBanner.replaceChildren()
    }
    const parent=this.ctx.state.projects.find(x=>x.id===p.parent)
    if(p.chat===false||parent?.chat===false||node&&!this.eligible.includes(node)){
      const origin=parent?.chat===false?parent:p
      this.help.replaceChildren(button(tr('检查项目对话与机器设置'),()=>this.ctx.navigate(origin.id,undefined,'settings'),Monitor,'link'))
    }
    else if(!node||!driver||!cwd)this.help.replaceChildren(button(tr('选择执行环境'),()=>this.setup(),Monitor,'link'))
    else if(driver.login===false)this.help.replaceChildren(button(tr('在「{0}」上登录',node.name),()=>this.ctx.navigate(p.id,t?.id,'machines'),undefined,'link'))
    else if(!node.online)this.help.textContent=tr('执行机器已离线，新消息将排队。')
    else this.help.replaceChildren()
  }
  receive(entry:Entry) {
    if(this.closed||entry.topic!==this.topic?.id||entry.seq<=this.last)return
    if(this.loading){this.queue.push(entry);return}
    this.last=entry.seq
    if(this.data.pending?.id===entry.id&&entry.type==='user'&&!this.sending)this.clear()
    if(entry.type==='end'&&this.pendingTurbo){this.pendingTurbo=false;this.labels()}
    if(!['thread','controls','ack','resolved'].includes(entry.type))this.intro.hidden=true
    this.timeline.push(entry)
  }
  async sync() {
    if(this.loading||!this.topic)return
    this.loading=true
    try {
      const entries=await this.ctx.api<Entry[]>('/api/entries?topic='+encodeURIComponent(this.topic.id)+'&after='+this.last)
      if(this.closed)return
      this.loading=false
      for(const e of entries.concat(this.queue).sort((a,b)=>a.seq-b.seq))this.receive(e)
      this.queue=[]
      this.timeline.flush()
      this.timeline.restore()
    }catch(e) {
      if(!this.closed)this.help.replaceChildren(el('span','error',(e as Error).message),button(tr('重试'),()=>{this.labels();this.sync()},undefined,'link'))
    }finally{this.loading=false}
  }
  resize() {
    this.editor.style.height='auto'
    this.editor.style.height=this.editor.scrollHeight+'px'
    this.submit.disabled=this.sending||!!this.uploading||!(this.data.text.trim()||this.data.files.length)
    this.attach.disabled=this.sending||!!this.uploading
  }
  save() {
    try {
      if(!this.data.text&&!this.data.files.length)sessionStorage.removeItem(this.key)
      else sessionStorage.setItem(this.key,JSON.stringify(this.data))
    }catch{notice(tr('此窗口无法保存草稿，请在切换前复制。'))}
  }
  edit() {
    this.data.text=this.editor.value
    delete this.data.pending
    this.save()
    this.resize()
  }
  clear() {
    this.createdTopic=undefined
    this.data={text:'',files:[]}
    this.editor.value=''
    this.files()
    this.edit()
  }
  files() {
    this.chips.replaceChildren(...this.data.files.map((file,i)=>el('span','attachment',icon(FileText),el('span','clip',file.name),tool(tr('移除 ')+file.name,X,()=>{
      if(this.sending)return
      this.data.files.splice(i,1)
      this.files()
      this.edit()
    }))))
    if(this.uploading)this.chips.append(el('small','muted',tr('正在上传…')))
  }
  async upload(files:File[]) {
    if(this.closed||this.sending||!files.length)return
    if(files.length+this.uploading+this.data.files.length>12){notice(tr('最多添加 12 个附件'));return}
    this.uploadQueue.push(...files)
    this.files()
    this.resize()
    if(this.uploadActive)return
    this.uploadActive=true
    try {
      while(this.uploadQueue.length&&!this.closed) {
        const file=this.uploadQueue.shift()!
        try {
          const query=new URLSearchParams({project:this.project.id,name:file.name})
          const f=await this.ctx.api<FileRef>('/api/upload?'+query,file)
          if(this.closed)return
          this.data.files.push(f)
          this.edit()
        }catch(e){notice(e)}
        finally{this.files();this.resize()}
      }
    }finally{
      this.uploadActive=false
      this.files()
      this.resize()
    }
  }
  async send() {
    if(this.closed||this.submit.disabled||this.sending)return
    this.sending=true
    this.editor.readOnly=true
    this.resize()
    const body=this.data
    let target=this.topic
    try {
      if(!target&&this.createdTopic)target=this.ctx.state.topics.find(t=>t.id===this.createdTopic!.id)||this.createdTopic
      if(!target&&body.topic)target=this.ctx.state.topics.find(t=>t.id===body.topic)
      if(!target&&body.pending)target=this.ctx.state.topics.find(t=>t.id===body.pending?.topic)
      if(!target) {
        const p=this.project
        const node=this.eligible.find(n=>n.id===(p.node||this.preference?.node))||(!p.node&&this.eligible.find(n=>n.online))
        const driver=p.driver||this.preference?.driver||node&&node.drivers[0]?.id
        const cwd=p.cwd||node&&node.folders[0]
        if(!node||!driver||!cwd){this.setup();return}
        target=await this.ctx.api<Topic>('/api/topic',{project:p.id,node:node.id,driver,cwd,settings:this.choices})
        if(this.closed)return
        this.createdTopic=target
        body.topic=target.id
        this.save()
      }
      if(this.closed)return
      const sendSettings=cleanChoices(this.choices)
      const usingTurbo=this.pendingTurbo
      if(usingTurbo){sendSettings.mode='turbo';sendSettings.confirmTurbo='true'}
      const pending=body.pending??={id:crypto.randomUUID(),topic:target.id,revision:target.revision??0,settings:sendSettings}
      this.save()
      await this.ctx.api('/api/send',{...pending,text:body.text,files:body.files})
      if(usingTurbo){this.pendingTurbo=false;this.labels()}
      if(!this.closed) {
        this.clear()
        this.timeline.bottom()
        this.editor.focus()
      } else if(draft(this.key).pending?.id===pending.id)sessionStorage.removeItem(this.key)
      if(!this.topic&&!this.closed) {
        this.upsertTopic(target)
        await this.ctx.refresh()
        this.upsertTopic(target)
        if(!this.closed)this.ctx.navigate(this.project.id,pending.topic)
      }
    }catch(e){
      if(!this.closed&&(e as {status?:number}).status===409){
        if(this.pendingTurbo){this.pendingTurbo=false;this.labels()}
        delete this.data.pending
        this.save()
        await this.ctx.refresh().catch(notice)
        if(!this.closed&&!this.topic&&target) {
          this.createdTopic=this.ctx.state.topics.find(t=>t.id===target!.id)||target
        }
      }
      if(!this.closed)this.help.replaceChildren(el('span','error',(e as Error).message),button(tr('重新选择执行环境'),()=>this.setup(),undefined,'link'))
    }finally{
      this.sending=false
      this.editor.readOnly=false
      this.resize()
    }
  }
  upsertTopic(t:Topic) {
    const idx=this.ctx.state.topics.findIndex(x=>x.id===t.id)
    if(idx>=0)this.ctx.state.topics[idx]=t
    else this.ctx.state.topics.unshift(t)
  }
  access(c:Control){
    if(c.category)return c.category==='permission'||c.category==='mode'
    return ['mode','permissions','permission','approvalPolicy'].includes(c.id)
  }
  pick(anchor:HTMLElement,permissions:boolean) {
    const controls=this.controls.filter(c=>this.access(c)===permissions)
    const title=permissions?tr('原生权限模式'):tr('模型与推理')
    const form=el('form','stack',el('b','',title))
    const pending:Record<string,string>={}
    const menu=popover(anchor,title,form)
    if(!controls.length)form.append(el('small','muted',tr('当前原生会话尚未提供可切换选项。')))
    for(const c of controls) {
      const items=[...c.options]
      if((c.category==='effort'||c.id==='effort')&&items.every(v=>rank.includes(v.id)))items.sort((a,b)=>rank.indexOf(a.id)-rank.indexOf(b.id))
      const curVal=c.id==='mode'&&this.pendingTurbo?'turbo':(this.choices[c.id]??'')
      const s=select([['',tr('沿用原生会话')],...items.map((v):[string,string]=>[v.id,v.label])],curVal)
      pending[c.id]=curVal
      const note=el('small','muted')
      const nextNote=el('small','control-pending')
      const riskNote=el('small','warning')
      const live=actualId(c)
      const active=optionLabel(c,live)
      const hasStaticWarn=Boolean(c.sticky||c.warning)
      s.onchange=()=>{
        pending[c.id]=s.value
        const opt=items.find(o=>o.id===s.value)
        note.textContent=opt?.description||''
        nextNote.textContent=s.value&&live&&s.value!==live?tr('下条生效 · ')+(opt?.label||s.value):''
        riskNote.textContent=s.value&&(opt?.risky||c.requiresConfirm)&&!hasStaticWarn
          ? tr('该选项会放宽原生权限限制，应用前需要确认。')
          : ''
      }
      form.append(field(trLabel(c.id,c.label),s))
      if(active)form.append(el('small','muted',tr('原生当前值 · ')+active))
      form.append(nextNote,note,riskNote)
      if(hasStaticWarn)form.append(el('small','warning',c.warning||tr('此选项可能会被原生端持久化保存。')))
      s.dispatchEvent(new Event('change'))
      if(c.scope==='launch')form.append(el('small','warning',tr('该选项在下次启动原生进程时应用。')))
    }
    const revision=this.topic?.revision??0
    const closeMenu=()=>{if(menu.isConnected&&menu.matches(':popover-open'))menu.hidePopover()}
    const commitApply=async(reset=false)=>{
      const wantsTurbo=!reset&&pending.mode==='turbo'
      const next=cleanChoices(this.choices)
      for(const [k,v] of Object.entries(pending)){
        if(k==='mode'&&v==='turbo'){delete next.mode;continue}
        if(v&&!reset)next[k]=v
        else delete next[k]
      }
      const changed=JSON.stringify(next)!==JSON.stringify(cleanChoices(this.choices))||this.topic?.settings?.mode==='turbo'
      try{
        if(this.topic&&changed){
          const saved=await this.ctx.api<Topic>('/api/topic',{id:this.topic.id,revision,settings:next})
          if(this.closed)return
          if((saved.revision??0)>=(this.topic.revision??0))this.topic=saved
        }
        this.choices=cleanChoices(this.topic&&changed?this.topic.settings:next)
        if(reset||'mode' in pending)this.pendingTurbo=wantsTurbo
        this.labels()
        closeMenu()
      }catch(err){
        if((err as {status?:number}).status===409){
          closeMenu()
          await this.ctx.refresh().catch(notice)
        }
        notice(err)
      }
    }
    const apply=async(reset=false)=>{
      if(!reset){
        const risky=controls.flatMap(c=>{
          const val=pending[c.id]
          const curVal=c.id==='mode'&&this.pendingTurbo?'turbo':this.choices[c.id]
          if(!val||val===curVal)return []
          const opt=c.options.find(o=>o.id===val)
          if(!c.requiresConfirm&&!opt?.risky)return []
          return [{control:c,label:opt?.label||val,warning:c.warning||opt?.description||tr('该选项会放宽原生权限限制，应用前需要确认。')}]
        })
        if(risky.length){
          const confirmWin=modal(
            tr('确认更改原生权限'),
            ...risky.map(item=>el('div','stack',el('b','',trLabel(item.control.id,item.control.label)+' · '+item.label),el('p','warning',item.warning))),
            el('div','row',el('span','grow'),
              button(tr('取消'),()=>confirmWin.close(),undefined,'btn'),
              button(tr('确认应用'),()=>{
                confirmWin.close()
                void commitApply(false)
              },undefined,'btn primary'))
          )
          return
        }
      }
      await commitApply(reset)
    }
    if(controls.length){
      form.append(el('small','muted',tr('用于下条消息，已排队的消息保持原样。')),
        el('div','row',button(tr('沿用原生会话'),()=>apply(true),undefined,'link'),el('span','grow'),el('button','btn primary',tr('应用选择'))))
    }
    form.onsubmit=e=>{e.preventDefault();void apply()}
    if(!permissions)form.append(button(tr('切换 Harness、账号或机器'),()=>{menu.hidePopover();this.setup()},Monitor,'link'))
  }
  setup(prefill?:PriorHint) {
    const nodes=this.eligible
    if(!nodes.length) {
      const d=modal(tr('执行环境'),el('p','',tr('还没有执行机器。')),button(tr('接入机器'),()=>{d.close();this.ctx.navigate(this.project.id,this.topic?.id,'machines')},Monitor,'btn'))
      return
    }
    const chosen={
      node:prefill?.node||this.topic?.node||this.project.node||this.preference?.node,
      driver:prefill?.driver||this.topic?.driver||this.project.driver||this.preference?.driver,
      cwd:prefill?.cwd||this.topic?.cwd||this.project.cwd,
      thread:prefill?.ref||''
    }
    const node=select(nodes.map(n=>[n.id,n.name+(n.online?'':tr(' · 离线'))]),chosen.node)
    const driver=select([]),cwd=select([])
    const thread=input(chosen.thread,tr('留空会新建原生会话'))
    thread.autocomplete='off'
    const threadList=el('div','thread-list')
    const previewBox=el('div','thread-preview stack')
    previewBox.hidden=true
    const warning=el('div','warning')
    const manage=button(tr('账号与机器'),()=>{dialog.close();this.ctx.navigate(this.project.id,this.topic?.id,'machines')},Monitor,'link')
    const note=el('small','muted',tr('可接续本机已有的原生线程。当前对话与草稿将保留，运行中的回合不受影响。'))
    const canRebind=Boolean(this.topic)
    const submit=el('button','btn primary',canRebind?tr('重新绑定当前话题'):tr('确定'))
    const createNew=canRebind?button(tr('打开新对话'),()=>void save(true),undefined,'btn'):null
    let listRev=0,previewRev=0
    const machine=()=>nodes.find(n=>n.id===node.value)!
    const loadPreview=async(threadId:string)=>{
      const id=threadId.trim(),n=machine()
      if(!id||!n?.online||!driver.value){previewBox.hidden=true;return}
      const ticket=++previewRev
      previewBox.hidden=false
      previewBox.replaceChildren(el('small','muted',tr('正在读取预览…')))
      try {
        const {preview}=await this.ctx.api<{preview:ThreadPreview|null}>('/api/thread/preview',{
          node:n.id,driver:driver.value,threadId:id,cwd:cwd.value||undefined,limit:6
        })
        if(!dialog.open||ticket!==previewRev)return
        if(!preview){previewBox.replaceChildren(el('small','muted',tr('未找到该原生线程的预览。')));return}
        const meta=[preview.active?tr('运行中'):tr('空闲'),tr('{0} 轮',preview.totalTurns??preview.turns.length)].join(' · ')
        previewBox.replaceChildren(
          el('div','row',el('b','grow',preview.title||preview.id),el('small','muted',meta)),
          ...preview.turns.map(turn=>el('div','thread-turn',
            el('small','muted',turn.role==='user'?tr('用户'):tr('助手')),
            el('div','',turn.text.slice(0,260))))
        )
      }catch(err){
        if(dialog.open&&ticket===previewRev)previewBox.replaceChildren(el('small','error',(err as Error).message))
      }
    }
    const loadThreads=async()=>{
      const n=machine()
      const ticket=++listRev
      if(!n?.online||!driver.value){
        threadList.replaceChildren(el('small','muted',!n?.online?tr('机器离线，无法列出原生线程。'):tr('这台机器没有可用工具。')))
        return
      }
      threadList.replaceChildren(el('small','muted',tr('正在读取原线程…')))
      try {
        const {threads}=await this.ctx.api<{threads:ThreadSummary[]}>('/api/threads',{
          node:n.id,driver:driver.value,cwd:cwd.value||undefined,limit:20
        })
        if(!dialog.open||ticket!==listRev)return
        if(!threads.length){threadList.replaceChildren(el('small','muted',tr('当前目录未发现已有原生线程。')));return}
        threadList.replaceChildren(...threads.map(t=>{
          const meta=[
            t.active?tr('运行中'):'',
            t.turnCount!=null?tr('{0} 轮',t.turnCount):'',
            t.updatedAt?new Date(t.updatedAt).toLocaleString(language):''
          ].filter(Boolean).join(' · ')
          const pickBtn=button(t.title||t.id,()=>{
            thread.value=t.id
            for(const b of threadList.querySelectorAll('button.thread-item'))b.setAttribute('aria-pressed',String(b===pickBtn))
            void loadPreview(t.id)
          },undefined,'thread-item')
          pickBtn.replaceChildren(el('div','stack grow',el('b','clip',t.title||t.id),el('small','muted',meta||t.id)))
          if(thread.value.trim()===t.id)pickBtn.setAttribute('aria-pressed','true')
          return pickBtn
        }))
      }catch(err){
        if(dialog.open&&ticket===listRev)threadList.replaceChildren(el('small','error',(err as Error).message))
      }
    }
    thread.setAttribute('aria-label',tr('原生线程编号（可选）'))
    const previewBtn=button(tr('预览线程'),()=>void loadPreview(thread.value),undefined,'btn')
    const reloadThreadsBtn=tool(tr('读取原线程'),RefreshCw,()=>void loadThreads())
    const threadField=el('div','field',el('span','',tr('原生线程编号（可选）')),el('div','row',thread,previewBtn,reloadThreadsBtn))
    const form=el('form','stack',
      field(tr('执行机器'),node),
      field(tr('Harness 与账号'),driver),
      field(tr('工作目录'),cwd),
      threadField,
      threadList,
      previewBox,
      note,
      warning,
      el('div','row',manage,el('span','grow'),createNew,submit)
    )
    const dialog=modal(tr('选择执行环境'),form)
    dialog.classList.add('setup-modal')
    const update=()=>{
      const n=machine(),d=n.drivers.find(x=>x.id===driver.value)
      warning.textContent=!d?tr('这台机器没有可用工具。'):!cwd.value?tr('这台机器没有登记工作目录。'):d.login===false?tr('请先在该机器上登录。'):!n.online?tr('该机器当前离线，新消息将排队。'):''
      manage.textContent=d?.login===false?tr('前往登录'):tr('账号与机器')
      const disabled=!d||!cwd.value
      submit.disabled=disabled
      if(createNew)createNew.disabled=disabled
      previewBtn.disabled=!n.online||!d||!thread.value.trim()
      reloadThreadsBtn.disabled=!n.online||!d
    }
    node.onchange=()=>{
      const n=machine()
      const matchedDriver=n.drivers.find(d=>d.id===chosen.driver||d.adapter===chosen.driver)
      driver.replaceChildren(...n.drivers.map(d=>new Option([d.label,d.account].filter(Boolean).join(' · '),d.id,false,d.id===matchedDriver?.id)))
      cwd.replaceChildren(...n.folders.map(path=>new Option(path,path,false,path===chosen.cwd)))
      update()
      void loadThreads()
    }
    driver.onchange=()=>{update();void loadThreads()}
    cwd.onchange=()=>{update();void loadThreads()}
    thread.oninput=update
    node.dispatchEvent(new Event('change'))
    if(chosen.thread)void loadPreview(chosen.thread)
    const save=async(asNew:boolean)=>{
      submit.disabled=true
      if(createNew)createNew.disabled=true
      warning.textContent=''
      try {
        if(!asNew&&this.topic){
          const rebound=await this.ctx.api<Topic>('/api/topic',{
            id:this.topic.id,
            revision:this.topic.revision??0,
            node:node.value,
            driver:driver.value,
            cwd:cwd.value,
            thread:thread.value.trim()
          })
          if(this.closed)return
          this.topic=rebound
          this.controls=[]
          this.pendingTurbo=false
          this.choices=cleanChoices(rebound.settings)
          this.prior=undefined
          this.upsertTopic(rebound)
          dialog.close()
          await this.ctx.refresh()
          this.labels()
          this.sync()
          this.observe(true)
          return
        }
        const next=await this.ctx.api<Topic>('/api/topic',{project:this.project.id,from:this.topic?.id,node:node.value,driver:driver.value,cwd:cwd.value,thread:thread.value.trim()||undefined,settings:driver.value===this.project.driver&&node.value===this.project.node?cleanChoices(this.project.settings):{}})
        if(this.closed)return
        const to='tycho.draft.'+this.project.id+'.'+next.id
        if(!this.topic&&!sessionStorage.getItem(to)){
          delete this.data.pending
          sessionStorage.setItem(to,JSON.stringify(this.data))
          sessionStorage.removeItem(this.key)
        }
        this.upsertTopic(next)
        dialog.close()
        await this.ctx.refresh()
        this.upsertTopic(next)
        if(!this.closed)this.ctx.navigate(this.project.id,next.id)
      }catch(err){
        warning.textContent=(err as Error).message
        submit.disabled=false
        if(createNew)createNew.disabled=false
      }
    }
    form.onsubmit=e=>{e.preventDefault();void save(!canRebind)}
  }
}
