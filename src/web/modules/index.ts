import './modules.css'
import {mount as manage} from './manage.ts'
import {mountOperations} from './operations.ts'
import {mountSkills} from './skills.ts'
import {mount as connections} from './connections.ts'
import {mount as wiki} from './wiki.ts'
import type {Context,Entry,Topic} from '../../contracts/api.ts'
import type {Work,Rule,Fire} from '../../modules/work.ts'
import {button,el,field,input,modal,select} from '../ui.ts'

const states:Record<string,string>={open:'未接手',active:'进行中',done:'已完成',cancelled:'已取消',paused:'已暂停',
  completed:'已完成',failed:'失败',unconfirmed:'未确认',skipped:'已跳过',pending:'排队中',start:'执行中',ack:'已收到',queued:'已入队'}
const modes:Record<string,string>={independent:'独立执行',work:'跟进工作',conversation:'接续原会话'}
const at=(date:number)=>new Date(date).toLocaleString('zh-CN',{hour12:false})
function local(ms:number){
  return new Date(ms-new Date(ms).getTimezoneOffset()*60000).toISOString().slice(0,16)
}
function area(value=''){
  const e=el('textarea')
  e.rows=4;e.value=value;e.required=true
  return e
}
const bar=(...items:HTMLElement[])=>el('div','row wrap',...items)
const title=(s:string)=>el('h3','grow',s)
const hint=(s:string)=>el('small','muted',s)
function line(...children:(string|Node|undefined|false)[]){return el('article','stack record',...children)}
export type ModuleHandle={dispose:()=>void,update?:()=>void}
export function mount(root:HTMLElement,view:string,ctx:Context):ModuleHandle{
  if(view==='connections')return connections(root,view,ctx)
  if(view==='knowledge'){
    const top=el('div'),bottom=el('div')
    root.append(top,bottom)
    const s=mountSkills(top,ctx),w=wiki(bottom,view,ctx)
    return {
      dispose:()=>{w.dispose();s.dispose()},
      update:()=>{s.update();w.update()}
    }
  }
  if(view==='wiki')return wiki(root,view,ctx)
  if(['settings','system','files','machines'].includes(view))return manage(root,view,ctx)
  let dead=false,rev=0
  const scope=ctx.project?.id
  const query=scope&&!['schedules','overview','search','inbox'].includes(view)?'?project='+encodeURIComponent(scope):''
  const projectName=(id:string)=>ctx.state.projects.find(p=>p.id===id)?.name||'已归档'
  const jump=(topic:Topic)=>ctx.navigate(topic.project,topic.id)
  const getThreads=()=>ctx.state.topics.filter(t=>t.project===scope&&!t.archived)
  const api=ctx.api
  const panel=el('section','module-page stack')
  root.append(panel)
  const extra=el('div','module-page stack')
  if(view==='inbox')root.append(extra)
  const opsHandle=view==='inbox'?mountOperations(extra,ctx):undefined
  function run(label:string,task:()=>unknown,primary=false){
    const b=button(label,async()=>{
      b.disabled=true
      try{await task()}catch(e){ctx.notice(e instanceof Error?e.message:String(e))}finally{b.disabled=false}
    },undefined,'btn'+(primary?' primary':''))
    return b
  }
  function editor(name:string,fields:HTMLElement[],save:()=>Promise<unknown>){
    const form=el('form','form',...fields)
    const submit=el('button','btn primary','保存')
    form.append(submit)
    const dialog=modal(name,form)
    form.onsubmit=async e=>{
      e.preventDefault()
      submit.disabled=true
      try{await save();dialog.close();await reload()}catch(e){ctx.notice(e instanceof Error?e.message:String(e))}finally{submit.disabled=false}
    }
  }
  function workView(works:Work[]){
    const threads=getThreads()
    function create(){
      const currentThreads=getThreads()
      const name=input('','工作名称',true),text=area()
      const topic=select([['','暂不关联'],...currentThreads.map(t=>[t.id,t.name] as [string,string])],ctx.topic?.id)
      editor('记录工作',[field('名称',name),field('原始要求',text),field('关联话题',topic),hint('创建记录不会启动模型。')],
        ()=>api('/api/work',{action:'create',name:name.value,text:text.value,project:scope,topic:topic.value||undefined}))
    }
    const cards=works.sort((a,b)=>b.at-a.at).map(w=>{
      const update=(action:string,extra={})=>api('/api/work',{project:w.project,id:w.id,action,version:w.version,...extra})
      const modify=(action:string)=>async()=>{await update(action);await reload()}
      const add=(label:string,action:string,ref?:string,content?:string)=>{
        const text=area(content)
        editor(label,[field('内容',text)],()=>update(action,{text:text.value,ref}))
      }
      const history=el('details','',el('summary','',w.notes.length+' 条原文和进度'))
      const retired=new Set(w.notes.map(n=>n.ref))
      for(const n of w.notes){
        const valid=!retired.has(n.id)
        history.append(line(hint(at(n.at)+' · '+n.by+(valid?'':' · 已失效')),el('p',valid?'':'muted',n.text),
          valid&&['request','revision'].includes(n.kind)&&bar(
            run('更正',()=>add('更正要求','revision',n.id,n.text)),
            run('撤回',async()=>{if(confirm('撤回这条要求？历史记录将保留。')){await update('withdraw',{ref:n.id});await reload()}}))))
      }
      const workTopic=threads.find(t=>t.id===w.topic)
      const done=w.state==='done'||w.state==='cancelled'
      const actions=bar()
      if(workTopic)actions.append(run('打开话题',()=>jump(workTopic)))
      actions.append(run('关联话题',()=>{
        const topic=select(getThreads().map(t=>[t.id,t.name]),w.topic)
        editor('关联已有话题',[field('话题',topic)],()=>update('bind',{topic:topic.value}))
      }))
      if(w.state==='open')actions.append(run('接手',modify('claim')))
      if(w.holder)actions.append(run('交还',modify('release')))
      if(done||w.state==='paused')actions.append(run('恢复',modify('resume')))
      else actions.append(run('暂停',modify('pause')),run('补充',()=>add('补充要求','request')),run('记录进度',()=>add('记录进度','progress')),
        run('报告',()=>add('记录报告','report')),run('完成',modify('complete')))
      return line(bar(title(w.name),hint(states[w.state])),history,actions)
    })
    const rows=threads.map(t=>{
      const previous=threads.find(x=>x.id===t.from)
      return line(bar(title(t.name),run('查看对话',()=>jump(t))),hint([t.driver,t.thread||'尚未绑定',t.cwd].join(' · ')),
        previous&&bar(run('返回原话题',()=>jump(previous)),run('预览交接内容',async()=>{
          const preview=await api<{text:string}>('/api/continuity?topic='+encodeURIComponent(t.id))
          const text=area(preview.text)
          text.rows=14
          const panel=modal('交接到「'+t.name+'」',hint('可编辑。确认后只发送到当前话题。'),text,run('发送交接内容',async()=>{
            await api('/api/send',{topic:t.id,id:crypto.randomUUID(),text:text.value,revision:t.revision??0})
            panel.close()
            jump(t)
          },true))
        })))
    })
    return [bar(title('工作记录'),run('新建工作',create,true)),...cards,!cards.length?hint('尚无工作记录'):el('div'),title('原生会话'),...rows]
  }
  function schedules(rules:Rule[],fires:Fire[],works:Work[]){
    function edit(r?:Rule){
      const project=select(ctx.state.projects.filter(p=>!p.archived).map(p=>[p.id,p.name]),r?.project||scope)
      project.disabled=!!r||!!query
      const name=input(r?.title,'定时名称',true),text=area(r?.text)
      const mode=select(Object.entries(modes),r?.mode)
      const work=select([]),linked=field('工作',work)
      const when=input(local(r?.next||Date.now()+3600000))
      when.type='datetime-local'
      const cron=input(r?.cron,'例如 0 9 * * 1-5')
      const repeat=select([['once','只执行一次'],['cron','定期执行']],r?.cron?'cron':'once')
      const zone=input(r?.tz||Intl.DateTimeFormat().resolvedOptions().timeZone)
      const missed=select([['once','补执行一次'],['skip','跳过']],r?.missed)
      const one=field('执行时间',when),many=el('div','stack',field('Cron 表达式',cron),field('时区',zone))
      function update(){
        linked.hidden=mode.value==='independent'
        work.required=!linked.hidden
        const choices=works.filter(w=>w.project===project.value&&['open','active'].includes(w.state)&&(mode.value!=='conversation'||w.topic))
        work.replaceChildren(...choices.map(w=>new Option(w.name,w.id,false,r?.work===w.id)))
        one.hidden=repeat.value!=='once';many.hidden=!one.hidden
      }
      mode.onchange=project.onchange=repeat.onchange=update
      update()
      editor(r?'编辑定时':'新建定时',[field('项目',project),field('名称',name),field('执行方式',mode),linked,field('消息',text),field('频率',repeat),
        one,many,field('错过执行时间时',missed)],()=>api('/api/schedule',{title:name.value,id:r?.id,project:project.value,work:work.value,mode:mode.value,
          next:one.hidden?undefined:when.value?new Date(when.value).getTime():undefined,tz:zone.value,cron:many.hidden?undefined:cron.value,missed:missed.value,text:text.value}))
    }
    const rows=rules.map(r=>{
      const change=(action:string)=>async()=>{
        if(action==='delete'&&!confirm('删除定时规则？已产生的记录将保留。'))return
        if(action==='run'&&!confirm('立即提交一次这条消息？'))return
        await api('/api/schedule',{id:r.id,action})
        await reload()
      }
      return line(bar(title(r.title),hint(projectName(r.project)+' · '+modes[r.mode])),el('p','',r.text),
        hint(r.error||(!r.enabled?(r.next?'已暂停':'已结束'):'下次执行 '+at(r.next!))),
        bar(run('编辑',()=>edit(r)),run('立即执行',change('run')),run(r.enabled?'暂停':'恢复',change(r.enabled?'pause':'resume')),run('删除',change('delete'))))
    })
    const history=fires.reverse().map(f=>line(bar(title(rules.find(r=>r.id===f.rule)?.title||'已删除的定时'),hint(states[f.status]||f.status)),
      hint(at(f.at)),f.result&&el('p','',f.result),!!f.topic&&run('打开记录',()=>ctx.navigate(f.project,f.topic))))
    return [bar(title('定时'),run('新建定时',()=>edit(),true)),...rows,...(!rows.length?[hint('尚无规则')]:[]),title('执行记录'),...history]
  }
  const searchOut=view==='search'?el('div','stack'):undefined
  const searchTerm=view==='search'?input('','搜索对话内容'):undefined
  let searchQueryId=0
  let searchMounted=false
  const runSearch=async()=>{
    if(!searchOut||!searchTerm)return
    const id=++searchQueryId
    const hits=await api<Entry[]>('/api/search?q='+encodeURIComponent(searchTerm.value))
    if(dead||id!==searchQueryId)return
    searchOut.replaceChildren(...hits.map(e=>{
      const topic=ctx.state.topics.find(t=>t.id===e.topic)
      return line(hint((topic?projectName(topic.project)+' · '+topic.name:'')+' · '+at(e.time)),el('p','',e.text||'等待处理'),
        topic&&run('打开对话',()=>jump(topic)))
    }))
    if(!hits.length)searchOut.append(hint('未找到对话'))
  }
  async function reload(){
    const token=++rev
    let rows:HTMLElement[]=[]
    if(view==='work')rows=workView(await api('/api/work'+query))
    else if(view==='schedule'||view==='schedules'){
      const [{rules,fires},works]=await Promise.all([api('/api/schedule'+query),api('/api/work'+query)])
      rows=schedules(rules,fires,works)
    }else if(view==='overview'){
      const works=await api<Work[]>('/api/work')
      const active=works.filter(w=>!['done','cancelled'].includes(w.state))
      const s=ctx.state
      rows=[title('工作概览'),hint(active.length+' 项未完成 · '+s.nodes.filter(m=>m.online).length+' 台在线 · '+s.projects.filter(p=>!p.archived).length+' 个项目'),
        ...active.map(w=>line(bar(title(w.name),run('查看工作',()=>ctx.navigate(w.project,w.topic,'work'))),hint(projectName(w.project)+' · '+states[w.state]))),
        title('最近对话'),...s.topics.slice().sort((a,b)=>b.updated-a.updated).filter(t=>!t.archived).slice(0,25)
          .map(t=>line(bar(title(t.name),run('继续',()=>jump(t))),hint(projectName(t.project)+' · '+at(t.updated))))]
    }else if(view==='search'){
      if(!searchMounted&&searchTerm&&searchOut){
        searchMounted=true
        searchTerm.onkeydown=e=>{if(e.key==='Enter')runSearch().catch(ctx.notice)}
        panel.replaceChildren(title('搜索'),bar(searchTerm,run('搜索',runSearch,true)),searchOut)
        setTimeout(()=>searchTerm.focus(),10)
      }else if(searchTerm?.value.trim()){
        await runSearch()
      }
      return
    }else if(view==='inbox'){
      const out=el('div','stack')
      const hits=await api<Entry[]>('/api/inbox')
      out.replaceChildren(...hits.map(e=>{
        const topic=ctx.state.topics.find(t=>t.id===e.topic)
        return line(hint((topic?projectName(topic.project)+' · '+topic.name:'')+' · '+at(e.time)),el('p','',e.text||'等待处理'),
          topic&&run('打开对话',()=>jump(topic)))
      }))
      if(!hits.length)out.append(hint('暂无待处理请求'))
      rows=[title('收件箱'),out]
      const {items,mail}=await api('/api/proposals')
      for(const q of items){
        const decide=async(decision:string)=>{
          await api('/api/proposals',{id:q.id,decision})
          if(decision==='review')ctx.navigate(q.project,undefined,q.page)
          else await reload()
        }
        rows.push(line(title(projectName(q.project)+' · '+q.title),hint(q.actor+' · '+at(q.at)),el('p','',q.reason),
          !q.page&&el('pre','',JSON.stringify(q.params,null,2)),
          bar(run('拒绝',()=>decide('reject')),q.page?run('前往设置',()=>decide('review')):run('确认应用',()=>decide('apply'),true))))
      }
      if(mail.length)rows.push(title('协作来信'))
      for(const m of mail)rows.push(line(hint(projectName(m.from)+' → '+projectName(m.to)+' · '+at(m.at)),el('p','',m.text),
        run('查看项目',()=>ctx.navigate(m.to))))
    }else rows=[title('此模块还未接入')]
    if(!dead&&rev===token)panel.replaceChildren(...rows)
  }
  reload().catch(ctx.notice)
  return {
    dispose:()=>{dead=true;opsHandle?.dispose()},
    update:()=>{
      if(dead)return
      reload().catch(ctx.notice)
      opsHandle?.update()
    }
  }
}
