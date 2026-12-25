import type {Context} from '../../contracts/api.ts'
import type {Operation} from '../../modules/operations/index.ts'
import {tr,fmtDate} from '../i18n.ts'
import {button,el,modal} from '../ui.ts'

function stateText(state:string) {
  const map:Record<string,string>={
    pending:tr('待确认'),
    rejected:tr('已拒绝'),
    running:tr('执行中'),
    completed:tr('进程已结束'),
    cancelled:tr('已取消'),
    failed:tr('未能启动'),
    unknown:tr('尚未收到回执')
  }
  return map[state]??state
}
function literal(text:string) {
  const n=el('pre','',text)
  n.style.cssText='white-space:pre-wrap;overflow-wrap:anywhere;max-height:18rem;overflow:auto;direction:ltr;unicode-bidi:plaintext'
  return n
}
export function mountOperations(root:HTMLElement,ctx:Context) {
  const box=el('section','stack')
  root.append(box)
  let closed=false,dialog:HTMLDialogElement|undefined
  async function load(){
    try{
      const rows=await ctx.api<Operation[]>('/api/operations')
      if(closed)return
      box.replaceChildren()
      if(!rows.length)return
      box.append(el('div','row',el('h3','grow',tr('跨机操作')),button(tr('刷新操作'),load,undefined,'link')))
      for(const op of rows) {
        const {action:a,origin:o,result,state}=op
        const project=ctx.state.projects.find(p=>p.id===op.project)?.name??op.project
        const from=o.topic?ctx.state.topics.find(t=>t.id===o.topic)?.name??o.topic:tr('项目 MCP 客户端')
        const target=a.name+' · '+a.user+' · '+a.platform
        const expired=op.at<Date.now()-900000
        const headline=state==='pending'&&expired?tr('已过期'):stateText(state)
        const details=()=>el('section','stack',
          el('p','',project+' · '+from),el('strong','',target),
          literal(a.machine_id+'\n'+a.cwd),el('small','',a.argv?tr('直接运行程序和参数'):a.platform==='win32'?tr('PowerShell 命令'):tr('sh 命令')),
          literal(a.argv?JSON.stringify(a.argv,null,2):a.command!),
          a.stdin!==undefined&&el('div','',el('small','',tr('标准输入')),literal(JSON.stringify(a.stdin))),
          el('small','muted',fmtDate(op.at)+' · '+op.id))
        async function decide(decision:string){
          try{
            await ctx.api('/api/operations',{id:op.id,decision})
            if(!closed)await load()
          }catch(e){ctx.notice((e as Error).message)}
        }
        const row=el('details','record',el('summary','',project+' · '+target+' · '+headline),details())
        if(state==='pending'){
          const ask=button(tr('核对并执行'),()=>{
            dialog=modal(tr('仅允许此次跨机操作'),details(),
              el('p','warning',tr('命令以目标机器的系统用户运行，可能更改工作目录之外的文件。执行结果会返回申请方。')),
              el('div','row',button(tr('取消'),()=>dialog?.close()),button(tr('允许执行一次'),()=>{dialog?.close();void decide('approve')},undefined,'primary')))
          })
          ask.disabled=expired
          row.append(el('div','row',button(tr('拒绝'),()=>decide('reject')),ask))
        }
        if(state==='running'){
          row.append(button(tr('停止执行'),async()=>{
            try{await ctx.api('/api/operation/control',{id:op.id,action:'cancel'});if(!closed)await load()}
            catch(e){ctx.notice((e as Error).message)}
          },undefined,'btn'))
        }
        if(state==='unknown'||state==='running'&&Date.now()-(op.decided??0)>45000)
          row.append(button(tr('查询原回执'),()=>decide('refresh')))
        if(result?.exit_code!=null)row.append(el('p','',tr('退出码 {0}',result.exit_code)))
        if(result?.stdout)row.append(literal(result.stdout))
        if(result?.stderr)row.append(literal(result.stderr))
        box.append(row)
      }
    }catch(e){if(!closed)box.replaceChildren(el('p','error',(e as Error).message),button(tr('重试'),load))}
  }
  void load()
  return {
    dispose:()=>{closed=true;dialog?.close();box.remove()},
    update:()=>{if(!closed&&!dialog?.open)void load()}
  }
}
