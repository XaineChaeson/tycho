import {tr} from './i18n.ts'
import { CircleHelp } from 'lucide'
import type { Entry, Context } from '../contracts/api.ts'
import { button, el, field, icon, input, select } from './ui.ts'

type Prompt = {id?:string,question:string,header?:string,isSecret?:boolean,multiSelect?:boolean,options?:{label:string,description?:string}[]}
type Property = {type:string,enum?:string[],title?:string,description?:string}
type Detail = {questions?:Prompt[],requestedSchema?:{properties?:Record<string,Property>,required?:string[]}}
type Answer = (string|string[]|number|boolean)
function collect(form:HTMLFormElement,detail:Detail) {
  const readers=new Map<string,()=>Answer>()
  for(const [i,p] of (detail.questions||[]).entries()) {
    const key=p.id||p.question
    const group=el('fieldset','stack',el('legend','',p.question||p.header||key))
    const values=(p.options||[]).map(o=>{
      const n=input(o.label)
      n.type=p.multiSelect?'checkbox':'radio'
      n.name=String(i)
      const label=el('label','row choice',n,el('span','',o.label,o.description&&el('small','muted',o.description)))
      group.append(label)
      return n
    })
    const custom=input('',values.length?tr('或填写自己的回答'):tr('请输入回答'),!values.length)
    if(p.isSecret){custom.type='password';custom.autocomplete='off'}
    if(!p.multiSelect){
      custom.oninput=()=>{for(const n of values)n.checked=false}
      for(const n of values)n.onchange=()=>{custom.value=''}
    }
    group.append(custom)
    form.append(group)
    readers.set(key,()=>{
      const answers=values.filter(x=>x.checked).map(x=>x.value)
      if(custom.value)answers.push(custom.value)
      if(!answers.length)throw new Error(tr('请回答「{0}」',p.header||p.question))
      return p.multiSelect?answers:answers[0]
    })
  }
  const schema=detail.requestedSchema
  for(const [key,p] of Object.entries(schema?.properties||{})) {
    const n=p.enum||p.type==='boolean'?select([['',tr('请选择')],...(p.enum||['true','false']).map((v):[string,string]=>[String(v),String(v)])]):input()
    n.required=schema?.required?.includes(key)||false
    if(n instanceof HTMLInputElement&&['number','integer'].includes(p.type)){n.type='number';n.step=p.type==='integer'?'1':'any'}
    form.append(field(p.title||key,n))
    if(p.description)form.append(el('small','muted',p.description))
    readers.set(key,()=>!n.value?'':p.type==='boolean'?n.value==='true':['integer','number'].includes(p.type)?Number(n.value):n.value)
  }
  return ()=>Object.fromEntries(Array.from(readers,([key,value])=>[key,value()]).filter(([,v])=>v!==''))
}

export function question(ctx:Context,e:Entry) {
  const detail=(e.detail??{}) as Detail
  const form=el('form','request stack',el('b','row',icon(CircleHelp),e.text||tr('原生会话请求')))
  form.onsubmit=ev=>ev.preventDefault()
  if(e.detail)form.append(el('details','',el('summary','',tr('原生详情')),el('pre','',JSON.stringify(e.detail,null,2))))
  const read=collect(form,detail)
  const choices=el('div','row choice-actions')
  const error=el('div','error')
  let sending=false
  const hasForm=Boolean(detail.questions?.length||Object.keys(detail.requestedSchema?.properties??{}).length)
  for(const option of e.options||[]) {
    const b=button(option.label,async()=>{
      if(sending)return
      try {
        const isNegative=/^(cancel|deny|decline|reject|abort|dismiss|no|skip)(?:$|[_-])/i.test(option.id)
        const needValue=hasForm&&!isNegative
        if(needValue&&!form.reportValidity())return
        const value=needValue?read():undefined
        sending=true
        choices.inert=true
        await ctx.api('/api/respond',{topic:e.topic,request:e.request,choice:option.id,value})
        form.replaceChildren(el('small','muted',tr('已提交「{0}」，正在等待原生回执。',option.label)))
      } catch(err) {
        sending=false
        choices.inert=false
        error.textContent=(err as Error).message
      }
    },undefined,'btn')
    if(option.description)b.title=option.description
    choices.append(b)
  }
  if(!e.options?.length)choices.append(el('span','muted',tr('请在原生会话中处理此请求。')))
  form.append(choices,error)
  return form
}
