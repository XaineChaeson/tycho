import type { Control, Emit, Option } from '../contracts/native.ts'
import { prompts,menuOrder,type Row } from './stdio.ts'
import type { Client } from './codex-rpc.ts'

export function turnOptions({model,effort,permissions,approvalPolicy}:Record<string,string>={}) {
  return {model,effort,permissions,approvalPolicy}
}
export async function catalog(client:Client,cwd:string,emit:Emit) {
  const list=async(method:string,params:Row={})=>{
    const all:Row[]=[]
    let cursor
    do{
      const page=await client.call(method,{...params,cursor})
      all.push(...page.data)
      cursor=page.nextCursor
    }while(cursor)
    return all
  }
  const [models,profiles,policy]=await Promise.all([
    list('model/list').catch(()=>[]),
    list('permissionProfile/list',{cwd}).catch(()=>[]),
    client.call('configRequirements/read').then(r=>r.requirements?.allowedApprovalPolicies??
      ['untrusted','on-request','never']).catch(()=>[]),
  ])
  return (active:Row)=>{
    const model=models.find(m=>m.model===active.model)
    const controls:Control[]=[
      {id:'model',label:'模型',current:active.model,scope:'turn',
        options:models.filter(m=>!m.hidden).map(m=>({id:m.model,label:m.displayName??m.model,description:m.description}))},
      {id:'effort',label:'推理强度',current:active.effort??active.reasoningEffort,scope:'turn',
        options:menuOrder((model?.supportedReasoningEfforts??[]).map((v:Row)=>
          ({id:v.reasoningEffort,label:v.reasoningEffort,description:v.description})))},
      {id:'permissions',label:'权限',current:active.activePermissionProfile?.id,scope:'turn',
        options:profiles.filter(p=>p.allowed===true).map(p=>({id:p.id,label:p.id,description:p.description}))},
      {id:'approvalPolicy',label:'命令审批',current:typeof active.approvalPolicy==='string'?active.approvalPolicy:undefined,
        scope:'turn',options:policy.filter((p:unknown)=>typeof p==='string').map((id:string)=>({id,label:id}))}
    ]
    emit({type:'controls',controls:controls.filter(c=>c.options.length)})
  }
}

const labels:Record<string,string>={
  accept:'允许本次',acceptForSession:'在本会话中允许',decline:'拒绝',cancel:'取消',
  submit:'提交回答',approved:'允许本次',approved_for_session:'在本会话中允许',denied:'拒绝',abort:'停止',
}

export function requests(emit:Emit,write:(value:Row)=>void) {
  const prompt=prompts(emit)
  function request(method:string,p:Row,id:number|string) {
    const options:Option[]=[]
    const choices=new Map<string,(value:any)=>Row>()
    function offer(name:string,result:(value:any)=>Row,label=labels[name]??name) {
      options.push({id:name,label})
      choices.set(name,result)
    }
    const meta:Row={method}
    let text=p.reason??p.message??'Codex 请求确认'
    switch(method) {
      case 'item/commandExecution/requestApproval':
      case 'item/fileChange/requestApproval':
      case 'execCommandApproval':
      case 'applyPatchApproval': {
        const legacy=method.endsWith('Approval')&&!method.startsWith('item/')
        const defaults=legacy?['approved','approved_for_session','denied','abort']:['accept','acceptForSession','decline','cancel']
        for(const decision of p.availableDecisions??defaults) {
          if(typeof decision==='string')offer(decision,()=>({decision}))
          else offer('option-'+options.length,()=>({decision}),JSON.stringify(decision))
        }
        const action=Array.isArray(p.command)?p.command.join(' '):p.command
        if(action)text+='\n'+action
        for(const k of ['cwd','grantRoot','additionalPermissions','networkApprovalContext','changes'])if(p[k]!=null)meta[k]=p[k]
        break
      }
      case 'item/permissions/requestApproval':
        text+='\n'+JSON.stringify(p.permissions)
        offer('accept',()=>({scope:'turn',permissions:p.permissions}))
        offer('acceptForSession',()=>({scope:'session',permissions:p.permissions}))
        offer('decline',()=>({scope:'turn',permissions:{}}))
        break
      case 'item/tool/requestUserInput':
        meta.questions=p.questions
        text='Codex 需要你的回答'
        offer('submit',value=>{
          const answers:Row={}
          for(const q of p.questions) {
            const given=value?.[q.id]
            const items=Array.isArray(given)?given:[given]
            if(!items.length||items.some(x=>typeof x!=='string'))throw Error('请回答 '+q.question)
            answers[q.id]={answers:items}
          }
          return {answers}
        })
        break
      case 'mcpServer/elicitation/request':
        meta.requestedSchema=p.requestedSchema
        if(p.url)text+='\n'+p.url
        for(const action of ['accept','decline','cancel'])offer(action,value=>({action,content:action==='accept'?value??null:null,_meta:null}))
        break
      default:
        // Unsupported RPC is a transport failure, never a fabricated user response.
        write({id,error:{code:-32601,message:'Unavailable client method '+method}})
        emit({type:'error',text:'Codex 请求需要原生客户端处理：'+method})
        return
    }
    if(!options.length){emit({type:'status',state:'waiting',text:method});return}
    prompt.ask(id,text,meta,options,(choice,value)=>write({id,result:choices.get(choice)!(value)}))
  }
  return {...prompt,request}
}
