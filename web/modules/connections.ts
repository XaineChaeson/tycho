import type { Context } from '../../api.ts'
import { el,field,input,select,button,modal } from '../ui.ts'

type Binding={id:string,bot:string,group:boolean,actor:string,chat:string,topic:string,project:string}
type Status={bot?:string,connection:string,bindings:Binding[],sources:{id:string,name:string,binding:string,kind:string}[],
  outgoing:{id:string,at:number,binding:string,state:string}[]}

const states:Record<string,string>={
  ready:'等待发送',sent:'已发送',rejected:'企微拒绝',withdrawn:'目标已撤销',unconfirmed:'发送未确认',
  offline:'未连接',connecting:'连接中',displaced:'机器人已在其他设备连接',
}
export function mount(root:HTMLElement,_view:string,ctx:Context){
  const page=el('section','stack module-page')
  const endpoint=(p:string)=>'/api/im/'+p
  root.replaceChildren(page)
  let active=true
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
    bot.open=!data.bot
    page.replaceChildren(row(el('h2','grow','外部连接'),act('刷新',refresh)),
      row(summary,...(data.bot?[act('重新连接',()=>post('reconnect',{}))]:[])),bot)
    if(!data.bot)return
    const choices=ctx.state.topics.filter(t=>!t.archived).map(t=>[t.id,topicName(t.id)] as [string,string])
    const topic=select(choices,ctx.topic?.id)
    const kind=select([['single','私聊'],['group','群聊']])
    const user=input('','允许反馈的成员 ID'),chat=input('','群 ID')
    chat.hidden=true
    kind.onchange=()=>{chat.hidden=kind.value!=='group'}
    page.append(el('h3','','报警与反馈'),el('p','muted','每条报警都带有独立反馈编号。成员在原聊天中按提示回复，消息会回到发送报警的话题。'))
    if(!choices.length)page.append(el('p','muted','请先在目标项目中创建话题。'))
    else page.append(field('接收反馈的话题',topic),row(kind,user,chat,act('绑定目标',()=>post('bind',{
      topic:topic.value,project:ctx.state.topics.find(t=>t.id===topic.value)?.project,group:kind.value==='group',actor:user.value,chat:chat.value
    }),'btn primary')))
    for(const b of data.bindings.filter(v=>v.bot===data.bot)){
      const create=async()=>{
        const name=input('','例如每日运行检查'),repo=input('','组织名/仓库名')
        const source=select([['tycho-v1','Tycho v1'],['standard-webhooks','Standard Webhooks'],['github','GitHub']])
        repo.hidden=true
        source.onchange=()=>{repo.hidden=source.value!=='github'}
        const dialog=modal('新建报警来源',field('来源名称',name),field('签名协议',source),repo,act('创建并显示密钥',async()=>{
          const result=await ctx.api(endpoint('source'),{binding:b.id,name:name.value,kind:source.value,repo:repo.value})
          dialog.close()
          const url=input(new URL(result.path,location.origin).href),token=input(result.secret)
          url.readOnly=token.readOnly=true
          modal('保存接入信息',field('回调地址',url),field('签名密钥',token),
            el('p','muted','密钥仅显示这一次。请妥善保存，部署于代理后请使用实际公网地址。'))
          await refresh()
        },'btn primary'))
      }
      const item=el('div','stack record',el('h3','',topicName(b.topic)),row(
        el('span','grow',b.group?'群 '+b.chat+' · 成员 '+b.actor:'私聊 · '+b.actor),
        act('新建报警来源',create),act('解除绑定',async()=>{
          if(confirm('解除绑定后，原报警的反馈将无法再投递。确认解除？'))await post('unbind',{id:b.id})
        })))
      for(const s of data.sources.filter(s=>s.binding===b.id))item.append(row(
        el('small','grow',s.name+' · '+s.kind+' · /inbound/'+s.id),
        act('撤销来源',async()=>{if(confirm('撤销后此签名密钥会失效。确认撤销？'))await post('remove-source',{id:s.id})})))
      page.append(item)
    }
    if(data.outgoing.length)page.append(el('h3','','最近发送'))
    for(const out of data.outgoing.reverse()){
      const b=data.bindings.find(b=>b.id===out.binding)
      page.append(row(el('span','grow',b?topicName(b.topic):'已解除绑定'),
        el('small','',new Date(out.at).toLocaleString('zh-CN')),el('span','',states[out.state]??out.state)))
    }
  }
  void refresh().catch(e=>ctx.notice(e.message))
  return ()=>{active=false}
}
