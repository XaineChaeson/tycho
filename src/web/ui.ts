import {tr} from './i18n.ts'
import { createElement, X, type IconNode } from 'lucide'

export function get<T extends HTMLElement = HTMLElement>(id:string) {
  return document.getElementById(id)! as T
}
type Child = string | Node | undefined | null | false
export function el<K extends keyof HTMLElementTagNameMap>(tag:K, cls = '', ...children:Child[]) {
  const n = document.createElement(tag)
  if (cls) n.className = cls
  for (const c of children) if (typeof c === 'string' || c instanceof Node) n.append(c)
  return n
}
export function icon(glyph:IconNode, size = 16) {
  const svg = createElement(glyph)
  svg.setAttribute('aria-hidden','true')
  svg.setAttribute('width',String(size))
  svg.setAttribute('height',String(size))
  return svg
}
export function button(label:string, run:(e:MouseEvent) => unknown, glyph?:IconNode, cls = '', compact = false) {
  const b = el('button',cls, glyph && icon(glyph), !compact && label)
  b.type = 'button'
  if (compact) {
    b.classList.add('icon')
    b.title = label
    b.setAttribute('aria-label',label)
  }
  b.addEventListener('click',run)
  return b
}
export const tool = (label:string, glyph:IconNode, run:(e:MouseEvent)=>unknown, cls='') => button(label,run,glyph,cls,true)
export function field(title:string, input:HTMLElement) {
  input.setAttribute('aria-label',title)
  return el('label','field',title,input)
}
export function input(value='', hint='', required=false) {
  const n=el('input')
  n.value=value
  n.placeholder=hint
  n.required=required
  return n
}
export function select(values:[string,string][], current?:string) {
  const n=el('select')
  for (const [value,label] of values) n.add(new Option(label,value,false,value===current))
  return n
}
export function notice(value:unknown) {
  const openDialogs=document.querySelectorAll<HTMLDialogElement>('dialog[open]')
  const topDialog=openDialogs.length?openDialogs[openDialogs.length-1]:null
  let host:HTMLElement=get('notices')
  if(topDialog){
    host=topDialog.querySelector<HTMLElement>(':scope > .dialog-notices')||(()=>{
      const box=el('div','dialog-notices')
      box.setAttribute('aria-live','polite')
      box.setAttribute('aria-atomic','true')
      topDialog.append(box)
      return box
    })()
  }
  const n=el('div','toast',value instanceof Error ? value.message : String(value))
  host.append(n)
  while(host.children.length>5)host.firstElementChild?.remove()
  setTimeout(()=>n.remove(),5000)
}
export function modal(title:string, ...content:Child[]) {
  const n=el('dialog','modal')
  const close=tool(tr('关闭'),X,()=>n.close())
  n.setAttribute('aria-label',title)
  n.setAttribute('closedby','any')
  n.append(el('div','row heading',el('h2','grow',title),close),el('div','modal-body stack',...content))
  n.addEventListener('close',()=>n.remove())
  if(!('closedBy' in HTMLDialogElement.prototype)) {
    const outside=(e:PointerEvent)=>{
      const r=n.getBoundingClientRect()
      return e.clientX<r.left||e.clientX>r.right||e.clientY<r.top||e.clientY>r.bottom
    }
    let pressedOutside=false
    n.addEventListener('pointerdown',e=>{pressedOutside=outside(e)})
    n.addEventListener('pointerup',e=>{if(pressedOutside&&outside(e))n.close()})
  }
  document.body.append(n)
  n.showModal()
  return n
}
export function confirmModal(title:string,detail:string,label:string,action:()=>unknown|Promise<unknown>) {
  const error=el('p','error')
  const ok=button(label,async()=>{
    ok.disabled=true
    try{await action();d.close()}
    catch(e){error.textContent=e instanceof Error?e.message:String(e);ok.disabled=false}
  },undefined,'btn primary')
  const d=modal(title,el('p','',detail),error,el('div','row',el('span','grow'),button(tr('取消'),()=>d.close()),ok))
  return d
}
export function popover(anchor:HTMLElement,title:string,...content:Child[]) {
  const pop=el('div','popup stack',...content)
  pop.popover='auto'
  pop.setAttribute('role','dialog')
  pop.setAttribute('aria-label',title)
  anchor.setAttribute('aria-expanded','true')
  document.body.append(pop)
  const reposition=()=>{
    if (!anchor.isConnected) return pop.hidePopover()
    const a=anchor.getBoundingClientRect()
    const vw=document.documentElement.clientWidth, vh=window.innerHeight
    pop.style.left=Math.max(8,Math.min(vw-8-pop.offsetWidth,a.left+a.width/2-pop.offsetWidth/2))+'px'
    const y=a.top>vh/2?a.top-pop.offsetHeight-6:a.bottom+6
    pop.style.top=Math.max(8,Math.min(vh-8-pop.offsetHeight,y))+'px'
  }
  const observer=new ResizeObserver(reposition)
  pop.addEventListener('toggle',()=>{
    if(pop.matches(':popover-open')) return
    observer.disconnect()
    window.removeEventListener('resize',reposition)
    anchor.removeAttribute('aria-expanded')
    pop.remove()
  })
  pop.showPopover()
  observer.observe(pop)
  window.addEventListener('resize',reposition)
  reposition()
  pop.addEventListener('keydown',e=>{
    if(e.key==='Escape'){ e.preventDefault();pop.hidePopover();anchor.focus() }
  })
  pop.querySelector<HTMLElement>('[autofocus], input:not([disabled]), button:not([disabled]), select')?.focus()
  return pop
}
