import type { Context } from '../../contracts/api.ts'
import { el,field,input,select,button,modal } from '../ui.ts'

type Binding={id:string,bot:string,group:boolean,actor:string,chat:string,topic:string,project:string,channel?:string}
type Source={id:string,name:string,binding?:string,kind:string,topic:string,mode:string}
type Status={bot?:string,connection:string,personal:{id?:string,status:string},bindings:Binding[],sources:Source[],
  events:{id:string,source:string,at:number,topic:string,state:string}[],
  outgoing:{id:string,at:number,binding:string,state:string}[]}

const states:Record<string,string>={
  ready:'等待发送',sent:'已发送',rejected:'未被接收',withdrawn:'目标已撤销',unconfirmed:'发送未确认',
  offline:'未连接',connecting:'连接中',displaced:'机器人已在其他设备连接',
  awaiting:'已连接，请先向机器人发送一条私聊消息',expired:'登录已过期，请重新扫码',
  storage:'状态文件无法读写，收发已暂停',retry:'稍后自动重连',
  recorded:'已记录',pending:'等待接收',completed:'已完成',failed:'执行失败',cancelled:'已取消',start:'运行中',ack:'已接收',
}
export function mount(root:HTMLElement,_view:string,ctx:Context){
  const page=el('section','stack module-page')
  const endpoint=(p:string)=>'/api/im/'+p
  root.replaceChildren(page)
  let active=true
  let qrDialog:HTMLDialogElement|undefined
  const act=(name:string,fn:()=>Promise<unknown>,cls='btn')=>{
    const b=button(name,async()=>{
      b.disabled=true
      try{await fn()}catch(e){ctx.notice(e instanceof Error?e.message:String(e))}
      finally{b.disabled=false}
    },undefined,cls)
    return b
  }
  const topicName=(id:string)=>{
    const t=ctx.state.topics.find(v=>v.id===id)
    return (ctx.state.projects.find(p=>p.id===t?.project)?.name??'已归档项目')+' · '+(t?.name??'已关闭话题')
  }
  const row=(...children:HTMLElement[])=>el('div','row wrap',...children)
  async function connect(){
    const {qr}=await ctx.api(endpoint('weixin/start'),{})
    if(!active)return
    const canvas=el('canvas')
    await (await import('qrcode')).default.toCanvas(canvas,qr,{width:240})
    const state=el('p','muted','请使用手机微信扫码并确认登录。'),pin=input('','手机显示的数字')
    pin.autocomplete='one-time-code'
    pin.inputMode='numeric'
    const send=act('验证',()=>poll(pin.value),'btn primary')
    const entry=row(pin,send)
    entry.hidden=true
    const dialog=qrDialog=modal('连接个人微信',canvas,state,entry)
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
        if(status==='expired'){state.textContent=states.expired;canvas.hidden=true;return}
        if(status==='pin'){state.textContent='请输入手机显示的验证码。';entry.hidden=false;pin.focus();return}
        if(status==='scanned')state.textContent='已扫码，请在手机端确认。'
        setTimeout(()=>void poll(),1000)
      }catch(e){state.textContent=(e as Error).message;canvas.hidden=true}
    }
    void poll()
  }
  async function refresh(){
    const data=await ctx.api<Status>(endpoint('status'))
    if(!active)return
    const post=async(action:string,b:object)=>{await ctx.api(endpoint(action),b);await refresh()}
    const id=input(data.bot,'机器人 ID'),secret=input('',data.bot?'留空保留原密钥':'机器人 Secret')
    secret.type='password'
    secret.autocomplete='new-password'
    const summary=el('small','grow',data.connection==='ready'?'企微已连接':states[data.connection])
    const bot=el('details','stack record',el('summary','','企业微信机器人设置'),
      el('div','stack',field('机器人 ID',id),field('连接密钥',secret),
        row(act('保存并连接',()=>post('config',{id:id.value,secret:secret.value}),'btn primary'),
          ...(data.bot?[act('断开并清除密钥',async()=>{
            if(confirm('断开企微连接并清除本机密钥？已保存的目标和历史报警会保留。'))await post('config',{disabled:true})
          })]:[]))))
    bot.open=!data.bot&&!data.personal.id
    const wx=data.personal
    page.replaceChildren(row(el('h2','grow','外部连接'),act('刷新',refresh)),
      row(summary,...(data.bot?[act('重新连接',()=>post('reconnect',{}))]:[])),bot,
      el('section','stack record',row(el('h3','grow','个人微信'),el('small','muted',wx.status==='ready'?'已连接':states[wx.status]),
        act(wx.id?'重新扫码':'连接微信',connect),...(wx.id?[act('断开',async()=>{
          if(confirm('断开个人微信并清除本机登录？'))await post('weixin/disconnect',{})
        })]:[])),el('small','muted','在微信私聊发送“我想换个项目”，回复序号选择话题。需要固定时发送“固定当前项目”。')))
    const choices=ctx.state.topics.filter(t=>!t.archived).map(t=>[t.id,topicName(t.id)] as [string,string])
    const create=async(b?:Binding)=>{
      const name=input('','例如每日运行检查'),repo=input('','组织名/仓库名')
      const target=select(choices,b?.topic??ctx.topic?.id)
      const protocol=select([['tycho-v1','Tycho v1'],['standard-webhooks','Standard Webhooks'],['github','GitHub']])
      const mode=select(b?[['notify','发到选定聊天']]:[['record','只记录'],['session','发到原生会话']])
      const instruction=el('textarea')
      const check=input()
      check.type='checkbox'
      const readback=el('label','row',check,'允许来源回读带本次编号的公开答复')
      const command=field('固定处理要求',instruction)
      protocol.onchange=mode.onchange=()=>{
        repo.hidden=protocol.value!=='github'
        command.hidden=mode.value!=='session'
        readback.hidden=command.hidden||protocol.value!=='tycho-v1'
      }
      protocol.dispatchEvent(new Event('change'))
      const dialog=modal('添加事件来源',field('来源名称',name),field('签名协议',protocol),repo,
        b?el('p','muted',topicName(b.topic)):field('接收话题',target),field('处理方式',mode),command,readback,
        act('创建并显示密钥',async()=>{
          const result=await ctx.api(endpoint('source'),{binding:b?.id,name:name.value,kind:protocol.value,repo:repo.value,
            mode:mode.value,topic:target.value,project:ctx.state.topics.find(t=>t.id===target.value)?.project,
            instruction:instruction.value,reply:check.checked})
          dialog.close()
          const url=input(new URL(result.path,location.origin).href),token=input(result.secret)
          url.readOnly=token.readOnly=true
          modal('保存接入信息',field('回调地址',url),field('签名密钥',token),
            el('p','muted','密钥仅显示这一次。请妥善保存，部署于代理后请使用实际公网地址。'))
          await refresh()
        },'btn primary'))
    }
    const describe=(s:Source)=>row(el('small','grow',s.name+' · '+s.kind+' · '+topicName(s.topic)+' · /inbound/'+s.id),
      act('撤销来源',async()=>{if(confirm('撤销后此签名密钥会失效。确认撤销？'))await post('remove-source',{id:s.id})}))
    page.append(row(el('h3','grow','外部事件'),...(choices.length?[act('添加事件来源',()=>create())]:[])))
    if(!choices.length)page.append(el('p','muted','先创建话题，再设置外部事件来源。'))
    for(const s of data.sources.filter(v=>!v.binding))page.append(describe(s))
    if(data.events.length)page.append(el('details','stack record',el('summary','','最近事件'),
      ...data.events.map(e=>row(el('span','grow',(data.sources.find(source=>source.id===e.source)?.name??'已撤销来源')+' · '+topicName(e.topic)),
        el('small','',new Date(e.at).toLocaleString('zh-CN')),el('span','',states[e.state]??e.state)))))
    if(!data.bot&&!wx.id)return
    const topic=select(choices,ctx.topic?.id)
    const kind=select([['single','私聊'],['group','群聊']])
    const user=input('','允许反馈的成员 ID'),chat=input('','群 ID')
    chat.hidden=true
    kind.onchange=()=>{chat.hidden=kind.value!=='group'}
    page.append(el('h3','','报警与反馈'),el('p','muted','每条报警都带有独立反馈编号。成员在原聊天中按提示回复，消息会回到发送报警的话题。'))
    if(!choices.length)page.append(el('p','muted','请先在目标项目中创建话题。'))
    else if(data.bot)page.append(field('接收企微反馈的话题',topic),row(kind,user,chat,act('绑定目标',()=>post('bind',{
      topic:topic.value,project:ctx.state.topics.find(t=>t.id===topic.value)?.project,group:kind.value==='group',actor:user.value,chat:chat.value
    }),'btn primary')))
    for(const b of data.bindings.filter(v=>v.bot===(v.channel==='weixin'?wx.id:data.bot))){
      const item=el('div','stack record',el('h3','',topicName(b.topic)),row(
        el('span','grow',b.channel==='weixin'?'个人微信私聊':b.group?'群 '+b.chat+' · 成员 '+b.actor:'私聊 · '+b.actor),
        act('新建报警来源',()=>create(b)),act('解除绑定',async()=>{
          if(confirm('解除绑定会撤销关联的来源及其签名密钥。原报警的反馈将无法再投递。确认解除？'))await post('unbind',{id:b.id})
        })))
      for(const s of data.sources.filter(s=>s.binding===b.id))item.append(describe(s))
      page.append(item)
    }
    if(data.outgoing.length)page.append(el('h3','','最近发送'))
    for(const out of data.outgoing.reverse()){
      const b=data.bindings.find(b=>b.id===out.binding)
      page.append(row(el('span','grow',b?topicName(b.topic):out.binding?'已解除绑定':'微信菜单'),
        el('small','',new Date(out.at).toLocaleString('zh-CN')),el('span','',states[out.state]??out.state)))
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
