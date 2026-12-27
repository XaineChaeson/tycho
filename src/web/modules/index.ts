import './modules.css'
import {mount as manage} from './manage.ts'
import {mountOperations} from './operations.ts'
import {mountSkills} from './skills.ts'
import {mount as connections} from './connections.ts'
import {mount as wiki} from './wiki.ts'
import type {Context,Entry,Topic} from '../../contracts/api.ts'
import type {Work,Rule,Fire,IncomingHandoff,MailMessage} from '../../modules/work.ts'
import type {ActionCard} from '../../modules/action-cards.ts'
import type {DiffEntry} from '../../modules/proposals.ts'
import {tr,trLabel,fmtDate} from '../i18n.ts'
import {button,confirmModal,el,field,input,modal,select} from '../ui.ts'

type ProposalItem = {
  id: string; project: string; actor: string; at: number; state: string; action: string; title: string
  reason: string; params: Record<string, unknown>; page?: string; diff?: DiffEntry[]; reversible?: boolean
}

function stateLabel(key:string){
  const map:Record<string,string>={
    open:tr('未接手'),active:tr('进行中'),done:tr('已完成'),cancelled:tr('已取消'),paused:tr('已暂停'),
    completed:tr('已完成'),delivered:tr('已投递'),failed:tr('失败'),unconfirmed:tr('未确认'),skipped:tr('已跳过'),
    pending:tr('排队中'),start:tr('执行中'),ack:tr('已收到'),queued:tr('已入队'),
    in_progress:tr('处理中'),
  }
  return map[key]??key
}
function modeLabels():Record<string,string>{
  return {independent:tr('独立执行'),work:tr('跟进工作'),conversation:tr('接续原会话')}
}
function local(ms:number){
  return new Date(ms-new Date(ms).getTimezoneOffset()*60000).toISOString().slice(0,16)
}
function area(value=''){
  const e=el('textarea')
  e.rows=4;e.value=value;e.required=true
  return e
}
const bar=(...items:(HTMLElement|false|null|undefined)[])=>el('div','row wrap',...items)
const title=(s:string)=>el('h3','grow',s)
const hint=(s:string)=>el('small','muted',s)
function line(...children:(string|Node|undefined|false)[]){return el('article','stack record',...children)}
function cardTab(page:string){
  if(page==='accounts')return 'machines'
  if(page==='security'||page==='maintenance')return 'system'
  return page
}
function renderDiff(diff:DiffEntry[]|undefined,fallbackParams:Record<string,unknown>){
  if(!diff?.length)return el('pre','',JSON.stringify(fallbackParams,null,2))
  const box=el('div','diff-view')
  for(const d of diff){
    const cls=d.op==='add'?'diff-add':d.op==='remove'?'diff-del':'diff-mod'
    const prefix=d.op==='add'?'+ ':d.op==='remove'?'- ':'~ '
    const text=d.op==='replace'
      ? `${prefix}${d.path}: ${JSON.stringify(d.before)} → ${JSON.stringify(d.after)}`
      : `${prefix}${d.path}: ${JSON.stringify(d.op==='add'?d.after:d.before)}`
    box.append(el('div','diff-row '+cls,text))
  }
  return box
}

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
  const projectName=(id:string)=>ctx.state.projects.find(p=>p.id===id)?.name||tr('已归档')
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
  function editor(name:string,fields:HTMLElement[],save:()=>Promise<unknown>,submitLabel=tr('保存')){
    const form=el('form','form',...fields)
    const submit=el('button','btn primary',submitLabel)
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
      const name=input('',tr('工作名称'),true),text=area()
      const topic=select([['',tr('暂不关联')],...currentThreads.map(t=>[t.id,t.name] as [string,string])],ctx.topic?.id)
      editor(tr('记录工作'),[field(tr('名称'),name),field(tr('原始要求'),text),field(tr('关联话题'),topic),hint(tr('创建记录不会启动模型。'))],
        ()=>api('/api/work',{action:'create',name:name.value,text:text.value,project:scope,topic:topic.value||undefined}))
    }
    const cards=works.sort((a,b)=>b.at-a.at).map(w=>{
      const update=(action:string,extra={})=>api('/api/work',{project:w.project,id:w.id,action,version:w.version,...extra})
      const modify=(action:string)=>async()=>{await update(action);await reload()}
      const add=(label:string,action:string,ref?:string,content?:string)=>{
        const text=area(content)
        editor(label,[field(tr('内容'),text)],()=>update(action,{text:text.value,ref}))
      }
      const history=el('details','',el('summary','',tr('{0} 条原文和进度',w.notes.length)))
      const retired=new Set(w.notes.map(n=>n.ref))
      for(const n of w.notes){
        const valid=!retired.has(n.id)
        history.append(line(hint(fmtDate(n.at)+' · '+n.by+(valid?'':' · '+tr('已失效'))),el('p',valid?'':'muted',n.text),
          valid&&['request','revision'].includes(n.kind)&&bar(
            run(tr('更正'),()=>add(tr('更正要求'),'revision',n.id,n.text)),
            button(tr('撤回'),()=>confirmModal(tr('撤回要求'),tr('撤回这条要求？历史记录将保留。'),tr('撤回'),async()=>{
              await update('withdraw',{ref:n.id});await reload()
            }),undefined,'btn'))))
      }
      const workTopic=threads.find(t=>t.id===w.topic)
      const done=w.state==='done'||w.state==='cancelled'
      const actions=bar()
      if(workTopic)actions.append(run(tr('打开话题'),()=>jump(workTopic)))
      actions.append(run(tr('关联话题'),()=>{
        const topic=select(getThreads().map(t=>[t.id,t.name]),w.topic)
        editor(tr('关联已有话题'),[field(tr('话题'),topic)],()=>update('bind',{topic:topic.value}))
      }))
      if(w.state==='open')actions.append(run(tr('接手'),modify('claim')))
      if(w.holder)actions.append(run(tr('交还'),modify('release')))
      if(done||w.state==='paused')actions.append(run(tr('恢复'),modify('resume')))
      else actions.append(run(tr('暂停'),modify('pause')),run(tr('补充'),()=>add(tr('补充要求'),'request')),
        run(tr('记录进度'),()=>add(tr('记录进度'),'progress')),
        run(tr('报告'),()=>add(tr('记录报告'),'report')),run(tr('完成'),modify('complete')))
      return line(bar(title(w.name),hint(stateLabel(w.state))),history,actions)
    })
    const rows=threads.map(t=>{
      const previous=threads.find(x=>x.id===t.from)
      return line(bar(title(t.name),run(tr('查看对话'),()=>jump(t))),hint([t.driver,t.thread||tr('尚未绑定'),t.cwd].join(' · ')),
        previous&&bar(run(tr('返回原话题'),()=>jump(previous)),run(tr('预览交接内容'),async()=>{
          const preview=await api<{text:string}>('/api/continuity?topic='+encodeURIComponent(t.id))
          const text=area(preview.text)
          text.rows=14
          const panel=modal(tr('交接到「{0}」',t.name),hint(tr('可编辑。确认后只发送到当前话题。')),text,run(tr('发送交接内容'),async()=>{
            await api('/api/send',{topic:t.id,id:crypto.randomUUID(),text:text.value,revision:t.revision??0})
            panel.close()
            jump(t)
          },true))
        })))
    })
    return [bar(title(tr('工作记录')),run(tr('新建工作'),create,true)),...cards,!cards.length?hint(tr('尚无工作记录')):el('div'),title(tr('原生会话')),...rows]
  }
  function schedules(rules:Rule[],fires:Fire[],works:Work[]){
    const modes=modeLabels()
    function edit(r?:Rule){
      const project=select(ctx.state.projects.filter(p=>!p.archived).map(p=>[p.id,p.name]),r?.project||scope)
      project.disabled=!!r||!!query
      const name=input(r?.title,tr('定时名称'),true),text=area(r?.text)
      const mode=select(Object.entries(modes),r?.mode)
      const work=select([]),linked=field(tr('工作'),work)
      const when=input(local(r?.next||Date.now()+3600000))
      when.type='datetime-local'
      const cron=input(r?.cron,tr('例如 0 9 * * 1-5'))
      const repeat=select([['once',tr('只执行一次')],['cron',tr('定期执行')]],r?.cron?'cron':'once')
      const zone=input(r?.tz||Intl.DateTimeFormat().resolvedOptions().timeZone)
      const missed=select([['once',tr('补执行一次')],['skip',tr('跳过')]],r?.missed)
      const one=field(tr('执行时间'),when),many=el('div','stack',field(tr('Cron 表达式'),cron),field(tr('时区'),zone))
      const previewList=el('div','stack')
      let previewRev=0,previewTimer=0
      const loadPreview=async()=>{
        clearTimeout(previewTimer)
        const ticket=++previewRev
        const isCron=repeat.value==='cron'
        if(isCron&&!cron.value.trim()){previewList.replaceChildren(hint(tr('输入 Cron 表达式后可预览未来 3 次执行时间。')));return}
        const ts=!isCron&&when.value?new Date(when.value).getTime():NaN
        if(!isCron&&!Number.isFinite(ts)){previewList.replaceChildren(hint(tr('选择执行时间后可预览。')));return}
        const payload=isCron
          ? {kind:'cron',cron:cron.value.trim(),tz:zone.value.trim()||Intl.DateTimeFormat().resolvedOptions().timeZone,count:3}
          : {kind:'once',next:ts,count:3}
        try{
          const res=await api<{runs:number[]}>('/api/schedule/preview',payload)
          if(dead||ticket!==previewRev)return
          const runs=res?.runs??[]
          previewList.replaceChildren(...(runs.length?runs.map((t,i)=>el('small','',`${i+1}. ${fmtDate(t)}`)):[hint(tr('所选时间已过，不会触发执行。'))]))
        }catch(e){
          if(!dead&&ticket===previewRev)previewList.replaceChildren(el('small','error',e instanceof Error?e.message:String(e)))
        }
      }
      const schedulePreview=()=>{clearTimeout(previewTimer);previewTimer=window.setTimeout(()=>{if(previewBox.isConnected)void loadPreview()},200)}
      const previewBtn=button(tr('预览执行时间'),()=>void loadPreview(),undefined,'btn')
      const previewBox=el('div','schedule-preview stack',bar(el('small','grow muted',tr('未来 3 次执行预览')),previewBtn),previewList)
      function update(){
        linked.hidden=mode.value==='independent'
        work.required=!linked.hidden
        const choices=works.filter(w=>w.project===project.value&&['open','active'].includes(w.state)&&(mode.value!=='conversation'||w.topic))
        work.replaceChildren(...choices.map(w=>new Option(w.name,w.id,false,r?.work===w.id)))
        one.hidden=repeat.value!=='once';many.hidden=!one.hidden
        void loadPreview()
      }
      mode.onchange=project.onchange=repeat.onchange=update
      when.onchange=when.oninput=()=>void loadPreview()
      cron.oninput=zone.oninput=schedulePreview
      update()
      editor(r?tr('编辑定时'):tr('新建定时'),[field(tr('项目'),project),field(tr('名称'),name),field(tr('执行方式'),mode),linked,field(tr('消息'),text),field(tr('频率'),repeat),
        one,many,previewBox,field(tr('错过执行时间时'),missed)],()=>api('/api/schedule',{title:name.value,id:r?.id,project:project.value,work:work.value,mode:mode.value,
          next:one.hidden?undefined:when.value?new Date(when.value).getTime():undefined,tz:zone.value,cron:many.hidden?undefined:cron.value,missed:missed.value,text:text.value}))
    }
    const rows=rules.map(r=>{
      const exec=(action:string)=>async()=>{await api('/api/schedule',{id:r.id,action});await reload()}
      return line(bar(title(r.title),hint(projectName(r.project)+' · '+(modes[r.mode]??r.mode))),el('p','',r.text),
        hint(r.error||(!r.enabled?(r.next?tr('已暂停'):tr('已结束')):tr('下次执行 {0}',fmtDate(r.next!)))),
        bar(
          run(tr('编辑'),()=>edit(r)),
          button(tr('立即执行'),()=>confirmModal(tr('立即执行'),tr('立即提交一次这条消息？'),tr('立即执行'),exec('run')),undefined,'btn'),
          run(r.enabled?tr('暂停'):tr('恢复'),exec(r.enabled?'pause':'resume')),
          button(tr('删除'),()=>confirmModal(tr('删除定时'),tr('删除定时规则？已产生的记录将保留。'),tr('删除'),exec('delete')),undefined,'btn'),
        ))
    })
    const history=fires.reverse().map(f=>line(bar(title(rules.find(r=>r.id===f.rule)?.title||tr('已删除的定时')),hint(stateLabel(f.status))),
      hint(fmtDate(f.at)),f.result&&el('p','',f.result),!!f.topic&&run(tr('打开记录'),()=>ctx.navigate(f.project,f.topic))))
    return [bar(title(tr('定时')),run(tr('新建定时'),()=>edit(),true)),...rows,...(!rows.length?[hint(tr('尚无规则'))]:[]),title(tr('执行记录')),...history]
  }
  const searchOut=view==='search'?el('div','stack'):undefined
  const searchTerm=view==='search'?input('',tr('搜索对话内容')):undefined
  let searchQueryId=0
  let searchMounted=false
  const runSearch=async()=>{
    if(!searchOut||!searchTerm)return
    const id=++searchQueryId
    const hits=await api<Entry[]>('/api/search?q='+encodeURIComponent(searchTerm.value))
    if(dead||id!==searchQueryId)return
    searchOut.replaceChildren(...hits.map(e=>{
      const topic=ctx.state.topics.find(t=>t.id===e.topic)
      return line(hint((topic?projectName(topic.project)+' · '+topic.name:'')+' · '+fmtDate(e.time)),el('p','',e.text||tr('等待处理')),
        topic&&run(tr('打开对话'),()=>jump(topic)))
    }))
    if(!hits.length)searchOut.append(hint(tr('未找到对话')))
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
      rows=[title(tr('工作概览')),hint(tr('{0} 项未完成 · {1} 台在线 · {2} 个项目',active.length,s.nodes.filter(m=>m.online).length,s.projects.filter(p=>!p.archived).length)),
        ...active.map(w=>line(bar(title(w.name),run(tr('查看工作'),()=>ctx.navigate(w.project,w.topic,'work'))),hint(projectName(w.project)+' · '+stateLabel(w.state)))),
        title(tr('最近对话')),...s.topics.slice().sort((a,b)=>b.updated-a.updated).filter(t=>!t.archived).slice(0,25)
          .map(t=>line(bar(title(t.name),run(tr('继续'),()=>jump(t))),hint(projectName(t.project)+' · '+fmtDate(t.updated))))]
    }else if(view==='search'){
      if(!searchMounted&&searchTerm&&searchOut){
        searchMounted=true
        searchTerm.onkeydown=e=>{if(e.key==='Enter')runSearch().catch(ctx.notice)}
        panel.replaceChildren(title(tr('搜索')),bar(searchTerm,run(tr('搜索'),runSearch,true)),searchOut)
        setTimeout(()=>searchTerm.focus(),10)
      }else if(searchTerm?.value.trim()){
        await runSearch()
      }
      return
    }else if(view==='inbox'){
      const [hits,propRes,cardRes,handoffs,mailList]=await Promise.all([
        api<Entry[]>('/api/inbox'),
        api<{items:ProposalItem[],mail:MailMessage[]}>('/api/proposals?all=1').catch(()=>({items:[] as ProposalItem[],mail:[] as MailMessage[]})),
        api<{items:ActionCard[]}>('/api/action-cards').catch(()=>({items:[] as ActionCard[]})),
        api<IncomingHandoff[]>('/api/handoffs').catch(()=>[] as IncomingHandoff[]),
        api<MailMessage[]>('/api/mail').catch(()=>null),
      ])
      const out=el('div','stack')
      out.replaceChildren(...hits.map(e=>{
        const topic=ctx.state.topics.find(t=>t.id===e.topic)
        return line(hint((topic?projectName(topic.project)+' · '+topic.name:'')+' · '+fmtDate(e.time)),el('p','',e.text||tr('等待处理')),
          topic&&run(tr('打开对话'),()=>jump(topic)))
      }))
      if(!hits.length)out.append(hint(tr('暂无待处理请求')))
      rows=[title(tr('收件箱')),out]

      const openCards=cardRes.items.filter(c=>c.status==='open'||c.status==='in_progress')
      if(openCards.length){
        rows.push(title(tr('安全操作卡')))
        for(const card of openCards){
          const scopeLabel=card.project?projectName(card.project):tr('全局')
          const pill=el('span','status-pill '+(card.status==='in_progress'?'ok':'warn'),card.status==='in_progress'?tr('处理中'):tr('待开始'))
          const acts=bar()
          if(card.status==='open'){
            acts.append(
              run(tr('开始处理'),async()=>{await api('/api/action-card/start',{id:card.id});await reload()},true),
              run(tr('取消'),async()=>{await api('/api/action-card/cancel',{id:card.id});await reload()}),
            )
          }else{
            acts.append(
              run(tr('打开设置页'),()=>ctx.navigate(card.project||ctx.project?.id||'',undefined,cardTab(card.page))),
              run(tr('标记完成'),()=>{
                const note=input('',tr('完成回执说明（可选）'))
                editor(tr('标记完成'),[field(tr('完成回执说明（可选）'),note)],
                  ()=>api('/api/action-card/complete',{id:card.id,summary:note.value.trim()||undefined}),tr('标记完成'))
              },true),
              run(tr('取消'),async()=>{await api('/api/action-card/cancel',{id:card.id});await reload()}),
            )
          }
          rows.push(line(
            bar(title(scopeLabel+' · '+trLabel(card.kind,card.title)),pill),
            hint(card.actor+' · '+fmtDate(card.createdAt)+' · '+tr('到期时间 ')+fmtDate(card.expiresAt)),
            el('p','',card.reason),
            Object.keys(card.params||{}).length>0&&el('pre','',JSON.stringify(card.params,null,2)),
            acts,
          ))
        }
      }

      const pendingProps=propRes.items.filter(q=>q.state==='pending')
      if(pendingProps.length){
        rows.push(title(tr('配置提议')))
        for(const q of pendingProps){
          const decide=async(decision:string)=>{
            await api('/api/proposals',{id:q.id,decision})
            if(decision==='review'&&q.page)ctx.navigate(q.project,undefined,q.page)
            else await reload()
          }
          rows.push(line(title(projectName(q.project)+' · '+trLabel(q.action,q.title)),hint(q.actor+' · '+fmtDate(q.at)),el('p','',q.reason),
            !q.page&&renderDiff(q.diff,q.params),
            bar(run(tr('拒绝'),()=>decide('reject')),q.page?run(tr('前往设置'),()=>decide('review')):run(tr('确认应用'),()=>decide('apply'),true))))
        }
      }

      const appliedProps=propRes.items.filter(q=>q.state==='applied'&&q.reversible).slice(0,10)
      if(appliedProps.length){
        rows.push(title(tr('已应用提议')))
        for(const q of appliedProps){
          const propTitle=trLabel(q.action,q.title)
          rows.push(line(
            bar(title(projectName(q.project)+' · '+propTitle),el('span','status-pill ok',tr('已完成'))),
            hint(q.actor+' · '+fmtDate(q.at)),
            renderDiff(q.diff,q.params),
            bar(button(tr('回滚变更'),()=>confirmModal(tr('确认回滚配置'),
              tr('将把「{0}」恢复为应用前的状态。',propTitle),tr('回滚变更'),async()=>{
                await api('/api/proposal/revert',{id:q.id})
                ctx.notice(tr('已回滚配置变更'))
                await reload()
              }),undefined,'btn')),
          ))
        }
      }

      const pendingHandoffs=handoffs.filter(h=>h.state==='pending')
      if(pendingHandoffs.length){
        rows.push(title(tr('外部交接')))
        for(const h of pendingHandoffs){
          rows.push(line(
            bar(title(projectName(h.project)+' · '+h.title),hint(h.from+' · '+fmtDate(h.createdAt))),
            el('p','',h.summary),
            bar(
              run(tr('纳入工作'),async()=>{await api('/api/handoff/attach',{id:h.id});await reload()},true),
              run(tr('忽略'),async()=>{await api('/api/handoff/dismiss',{id:h.id});await reload()}),
            ),
          ))
        }
      }

      const mails=mailList??propRes.mail
      if(mails.length){
        rows.push(title(tr('协作来信')))
        for(const m of mails){
          rows.push(line(
            hint(projectName(m.from)+' → '+projectName(m.to)+' · '+fmtDate(m.at)),
            el('p','',m.text),
            bar(
              run(tr('查看项目'),()=>ctx.navigate(m.to)),
              Boolean(m.deliveryId&&m.seal)&&run(tr('回复来信'),()=>{
                const replyBox=area()
                editor(tr('回复协作来信'),[field(tr('内容'),replyBox)],
                  ()=>api('/api/mail/reply',{deliveryId:m.deliveryId,seal:m.seal,project:m.to,text:replyBox.value}),
                  tr('发送回复'))
              },true),
            ),
          ))
        }
      }
    }else rows=[title(tr('此模块还未接入'))]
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
