import type { Context } from '../../contracts/api.ts'
import { tr, fmtDate } from '../i18n.ts'
import { el,field,input,select,button,modal,confirmModal } from '../ui.ts'

type Binding={id:string,bot:string,group:boolean,actor:string,chat:string,topic:string,project:string,channel?:string}
type Source={id:string,name:string,binding?:string,kind:string,topic:string,mode:string}
type Status={bot?:string,connection:string,personal:{id?:string,status:string},bindings:Binding[],sources:Source[],
  events:{id:string,source:string,at:number,topic:string,state:string}[],
  outgoing:{id:string,at:number,binding:string,state:string}[]}
type DndConfig={enabled:boolean,start:string,end:string,utcOffsetMinutes?:number,tz?:string,digestWindowMs?:number,allowUrgent?:boolean}
type DndReply={config:DndConfig,quiet:boolean,pending:{key:string,items:{id:string}[]}[]}

function formatDndZone(cfg:DndConfig):string {
  if(cfg.tz)return cfg.tz
  const mins=cfg.utcOffsetMinutes??0
  if(mins===0)return 'UTC'
  const sign=mins>0?'+':'-',abs=Math.abs(mins),h=Math.floor(abs/60),m=abs%60
  return `UTC${sign}${h}${m?':'+String(m).padStart(2,'0'):''}`
}

function stateLabel(key:string) {
  const map:Record<string,string>={
    ready:tr('等待发送'),sent:tr('已发送'),rejected:tr('未被接收'),withdrawn:tr('目标已撤销'),unconfirmed:tr('发送未确认'),
    offline:tr('未连接'),connecting:tr('连接中'),displaced:tr('机器人已在其他设备连接'),
    awaiting:tr('已连接，请先向机器人发送一条私聊消息'),expired:tr('登录已过期，请重新扫码'),
    storage:tr('状态文件无法读写，收发已暂停'),retry:tr('稍后自动重连'),
    recorded:tr('已记录'),pending:tr('等待接收'),completed:tr('已完成'),delivered:tr('已投递'),failed:tr('执行失败'),cancelled:tr('已取消'),start:tr('运行中'),ack:tr('已接收'),
  }
  return map[key]??key
}
export function mount(root:HTMLElement,_view:string,ctx:Context){
  const page=el('section','stack module-page')
  const endpoint=(p:string)=>'/api/im/'+p
  root.replaceChildren(page)
  let active=true
  let qrDialog:HTMLDialogElement|undefined
  const act=(name:string,fn:()=>Promise<unknown>|unknown,cls='btn')=>{
    const b=button(name,async()=>{
      b.disabled=true
      try{await fn()}catch(e){ctx.notice(e instanceof Error?e.message:String(e))}
      finally{b.disabled=false}
    },undefined,cls)
    return b
  }
  const topicName=(id:string)=>{
    const t=ctx.state.topics.find(v=>v.id===id)
    return (ctx.state.projects.find(p=>p.id===t?.project)?.name??tr('已归档项目'))+' · '+(t?.name??tr('已关闭话题'))
  }
  const row=(...children:HTMLElement[])=>el('div','row wrap',...children)
  async function connect(){
    const {qr}=await ctx.api(endpoint('weixin/start'),{})
    if(!active)return
    const canvas=el('canvas')
    await (await import('qrcode')).default.toCanvas(canvas,qr,{width:240})
    const state=el('p','muted',tr('请使用手机微信扫码并确认登录。')),pin=input('',tr('手机显示的数字'))
    pin.autocomplete='one-time-code'
    pin.inputMode='numeric'
    const send=act(tr('验证'),()=>poll(pin.value),'btn primary')
    const entry=row(pin,send)
    entry.hidden=true
    const dialog=qrDialog=modal(tr('连接个人微信'),canvas,state,entry)
    let connected=false
    dialog.addEventListener('close',()=>{
      if(!connected)void ctx.api(endpoint('weixin/cancel'),{}).catch(()=>{})
    })
    async function poll(value?:string){
      if(!dialog.open||!active)return
      entry.hidden=true
      pin.value=''
      try{
        const {state:status}=await ctx.api(endpoint('weixin/poll'),{pin:value})
        if(!dialog.open)return
        if(status==='connected'){
          connected=true
          dialog.close()
          await refresh()
          return
        }
        if(status==='expired'){state.textContent=stateLabel('expired');canvas.hidden=true;return}
        if(status==='pin'){state.textContent=tr('请输入手机显示的验证码。');entry.hidden=false;pin.focus();return}
        if(status==='scanned')state.textContent=tr('已扫码，请在手机端确认。')
        setTimeout(()=>void poll(),1000)
      }catch(e){state.textContent=(e as Error).message;canvas.hidden=true}
    }
    void poll()
  }
  async function refresh(){
    const [data,dnd]=await Promise.all([
      ctx.api<Status>(endpoint('status')),
      ctx.api<DndReply>(endpoint('dnd')).catch(()=>null),
    ])
    if(!active)return
    const post=async(action:string,b:object)=>{await ctx.api(endpoint(action),b);await refresh()}
    const id=input(data.bot,tr('机器人 ID')),secret=input('',data.bot?tr('留空保留原密钥'):tr('机器人 Secret'))
    secret.type='password'
    secret.autocomplete='new-password'
    const summary=el('small','grow',data.connection==='ready'?tr('企微已连接'):stateLabel(data.connection))
    const bot=el('details','stack record',el('summary','',tr('企业微信机器人设置')),
      el('div','stack',field(tr('机器人 ID'),id),field(tr('连接密钥'),secret),
        row(act(tr('保存并连接'),()=>post('config',{id:id.value,secret:secret.value}),'btn primary'),
          ...(data.bot?[button(tr('断开并清除密钥'),()=>confirmModal(tr('断开并清除密钥'),
            tr('断开企微连接并清除本机密钥？已保存的目标和历史报警会保留。'),tr('断开并清除密钥'),
            ()=>post('config',{disabled:true})),undefined,'btn')]:[]))))
    bot.open=!data.bot&&!data.personal.id
    const wx=data.personal
    const dndSection=dnd?(()=>{
      const cfg=dnd.config
      const enabled=input(); enabled.type='checkbox'; enabled.checked=Boolean(cfg.enabled)
      const start=input(cfg.start||'22:00'); start.type='time'
      const end=input(cfg.end||'08:00'); end.type='time'
      const tz=input(formatDndZone(cfg),'Asia/Shanghai / UTC+8')
      const digestMin=input(String(Math.round((cfg.digestWindowMs??0)/60000))); digestMin.type='number'; digestMin.min='0'; digestMin.max='1440'
      const urgent=input(); urgent.type='checkbox'; urgent.checked=cfg.allowUrgent!==false
      const pill=el('span','status-pill '+(dnd.quiet?'warn':cfg.enabled?'ok':''),dnd.quiet?tr('当前免打扰中'):cfg.enabled?tr('已启用'):tr('未启用'))
      const saveBtn=act(tr('保存免打扰设置'),async()=>{
        const mins=Math.max(0,Math.min(1440,Math.round(Number(digestMin.value||0))))
        await ctx.api(endpoint('dnd'),{
          enabled:enabled.checked,start:start.value,end:end.value,
          tz:tz.value.trim()||'UTC',allowUrgent:urgent.checked,digestWindowMs:mins*60000,
        })
        ctx.notice(tr('已保存免打扰设置'))
        await refresh()
      },'btn primary')
      const flushBtn=dnd.pending.length?act(tr('立即发送摘要'),async()=>{
        const res=await ctx.api<{flushed:number}>(endpoint('dnd'),{action:'flush',force:true})
        ctx.notice(tr('已发送 {0} 组摘要',res?.flushed??0))
        await refresh()
      }):null
      return el('section','stack record',
        row(el('h3','grow',tr('免打扰与摘要')),pill,
          ...(dnd.pending.length?[el('small','muted',tr('待发摘要 {0} 组',dnd.pending.length))]:[]),
          ...(flushBtn?[flushBtn]:[])),
        el('label','row',enabled,tr('启用免打扰时段')),
        row(field(tr('开始时间'),start),field(tr('结束时间'),end),field(tr('时区或 UTC 偏移'),tz),field(tr('摘要聚合窗口（分钟）'),digestMin)),
        el('label','row',urgent,tr('允许紧急报警突破免打扰')),
        row(saveBtn))
    })():null
    page.replaceChildren(row(el('h2','grow',tr('外部连接')),act(tr('刷新'),refresh)),
      row(summary,...(data.bot?[act(tr('重新连接'),()=>post('reconnect',{}))]:[])),bot,
      el('section','stack record',row(el('h3','grow',tr('个人微信')),el('small','muted',wx.status==='ready'?tr('已连接'):stateLabel(wx.status)),
        act(wx.id?tr('重新扫码'):tr('连接微信'),connect),...(wx.id?[button(tr('断开'),()=>confirmModal(tr('断开'),
          tr('断开个人微信并清除本机登录？'),tr('断开'),()=>post('weixin/disconnect',{})),undefined,'btn')]:[])),
        el('small','muted',tr('在微信私聊发送“我想换个项目”，回复序号选择话题。需要固定时发送“固定当前项目”。'))),
      ...(dndSection?[dndSection]:[]))
    const choices=ctx.state.topics.filter(t=>!t.archived).map(t=>[t.id,topicName(t.id)] as [string,string])
    const create=async(b?:Binding)=>{
      const name=input('',tr('例如每日运行检查')),repo=input('',tr('组织名/仓库名'))
      const target=select(choices,b?.topic??ctx.topic?.id)
      const protocol=select([['tycho-v1','Tycho v1'],['standard-webhooks','Standard Webhooks'],['github','GitHub']])
      const mode=select(b?[['notify',tr('发到选定聊天')]]:[['record',tr('只记录')],['session',tr('发到原生会话')]])
      const instruction=el('textarea')
      const check=input()
      check.type='checkbox'
      const readback=el('label','row',check,tr('允许来源回读带本次编号的公开答复'))
      const command=field(tr('固定处理要求'),instruction)
      protocol.onchange=mode.onchange=()=>{
        repo.hidden=protocol.value!=='github'
        command.hidden=mode.value!=='session'
        readback.hidden=command.hidden||protocol.value!=='tycho-v1'
      }
      protocol.dispatchEvent(new Event('change'))
      const dialog=modal(tr('添加事件来源'),field(tr('来源名称'),name),field(tr('签名协议'),protocol),repo,
        b?el('p','muted',topicName(b.topic)):field(tr('接收话题'),target),field(tr('处理方式'),mode),command,readback,
        act(tr('创建并显示密钥'),async()=>{
          const result=await ctx.api(endpoint('source'),{binding:b?.id,name:name.value,kind:protocol.value,repo:repo.value,
            mode:mode.value,topic:target.value,project:ctx.state.topics.find(t=>t.id===target.value)?.project,
            instruction:instruction.value,reply:check.checked})
          dialog.close()
          const url=input(new URL(result.path,location.origin).href),token=input(result.secret)
          url.readOnly=token.readOnly=true
          modal(tr('保存接入信息'),field(tr('回调地址'),url),field(tr('签名密钥'),token),
            el('p','muted',tr('密钥仅显示这一次。请妥善保存，部署于代理后请使用实际公网地址。')))
          await refresh()
        },'btn primary'))
    }
    const describe=(s:Source)=>row(el('small','grow',s.name+' · '+s.kind+' · '+topicName(s.topic)+' · /inbound/'+s.id),
      button(tr('撤销来源'),()=>confirmModal(tr('撤销来源'),tr('撤销后此签名密钥会失效。确认撤销？'),tr('撤销'),
        ()=>post('remove-source',{id:s.id})),undefined,'btn'))
    page.append(row(el('h3','grow',tr('外部事件')),...(choices.length?[act(tr('添加事件来源'),()=>create())]:[])))
    if(!choices.length)page.append(el('p','muted',tr('先创建话题，再设置外部事件来源。')))
    for(const s of data.sources.filter(v=>!v.binding))page.append(describe(s))
    if(data.events.length)page.append(el('details','stack record',el('summary','',tr('最近事件')),
      ...data.events.map(e=>row(el('span','grow',(data.sources.find(source=>source.id===e.source)?.name??tr('已撤销来源'))+' · '+topicName(e.topic)),
        el('small','',fmtDate(e.at)),el('span','',stateLabel(e.state))))))
    if(!data.bot&&!wx.id)return
    const topic=select(choices,ctx.topic?.id)
    const kind=select([['single',tr('私聊')],['group',tr('群聊')]])
    const user=input('',tr('允许反馈的成员 ID')),chat=input('',tr('群 ID'))
    chat.hidden=true
    kind.onchange=()=>{chat.hidden=kind.value!=='group'}
    page.append(el('h3','',tr('报警与反馈')),el('p','muted',tr('每条报警都带有独立反馈编号。成员在原聊天中按提示回复，消息会回到发送报警的话题。')))
    if(!choices.length)page.append(el('p','muted',tr('请先在目标项目中创建话题。')))
    else if(data.bot)page.append(field(tr('接收企微反馈的话题'),topic),row(kind,user,chat,act(tr('绑定目标'),()=>post('bind',{
      topic:topic.value,project:ctx.state.topics.find(t=>t.id===topic.value)?.project,group:kind.value==='group',actor:user.value,chat:chat.value
    }),'btn primary')))
    for(const b of data.bindings.filter(v=>v.bot===(v.channel==='weixin'?wx.id:data.bot))){
      const item=el('div','stack record',el('h3','',topicName(b.topic)),row(
        el('span','grow',b.channel==='weixin'?tr('个人微信私聊'):b.group?tr('群 {0} · 成员 {1}',b.chat,b.actor):tr('私聊 · {0}',b.actor)),
        act(tr('新建报警来源'),()=>create(b)),
        button(tr('解除绑定'),()=>confirmModal(tr('解除绑定'),
          tr('解除绑定会撤销关联的来源及其签名密钥。原报警的反馈将无法再投递。确认解除？'),tr('解除绑定'),
          ()=>post('unbind',{id:b.id})),undefined,'btn')))
      for(const s of data.sources.filter(s=>s.binding===b.id))item.append(describe(s))
      page.append(item)
    }
    if(data.outgoing.length)page.append(el('h3','',tr('最近发送')))
    for(const out of data.outgoing.reverse()){
      const b=data.bindings.find(b=>b.id===out.binding)
      page.append(row(el('span','grow',b?topicName(b.topic):out.binding?tr('已解除绑定'):tr('微信菜单')),
        el('small','',fmtDate(out.at)),el('span','',stateLabel(out.state))))
    }
  }
  void refresh().catch(e=>ctx.notice(e.message))
  return {
    dispose:()=>{active=false;qrDialog?.close()},
    update:()=>{
      if(!active||qrDialog?.open||document.querySelector('dialog[open]'))return
      const activeEl=document.activeElement
      if(activeEl&&page.contains(activeEl)&&['INPUT','TEXTAREA','SELECT'].includes(activeEl.tagName))return
      void refresh().catch(e=>ctx.notice(e.message))
    }
  }
}
