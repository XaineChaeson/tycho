import {tr} from './i18n.ts'
import {Check, Copy, Download, FileText} from 'lucide'
import { marked } from 'marked'
import DOMPurify from 'dompurify'
import type {FileRef} from '../contracts/api.ts'
import {button,el,icon,modal,notice,tool} from './ui.ts'

export const fileUrl=(f:FileRef)=>'/api/file?id='+encodeURIComponent(f.path)
export function documentLink(f:FileRef) {
  const b=button(f.name,()=>preview(f),FileText,'attachment')
  b.replaceChildren(icon(FileText),el('span','clip',f.name))
  b.title=tr('预览 ')+f.name
  return b
}
export function copyButton(text:()=>string) {
  return tool(tr('复制'),Copy,async e=>{
    const btn=e.currentTarget as HTMLElement
    try {
      await navigator.clipboard.writeText(text())
      btn.replaceChildren(icon(Check))
      setTimeout(()=>btn.replaceChildren(icon(Copy)),1500)
    } catch { notice(tr('未能复制，请选中文字后复制。')) }
  })
}
export function markdown(host:HTMLElement,text:string) {
  const fragment=DOMPurify.sanitize(marked.parse(text,{async:false}),{
    RETURN_DOM_FRAGMENT:true,
    ALLOWED_TAGS:['p','br','hr','strong','em','del','ul','ol','li','h1','h2','h3','h4','h5','h6','table','thead','tbody','tr','th','td','blockquote','code','pre','a','sub','sup','kbd'],
    ALLOWED_ATTR:['href','title','start','align'],ALLOW_DATA_ATTR:false,ALLOW_ARIA_ATTR:false
  })
  if(!fragment){host.textContent=text;return}
  for(const a of fragment.querySelectorAll('a')) {
    if(!/^(https?:\/\/|mailto:)/i.test(a.getAttribute('href')||'')){a.removeAttribute('href');continue}
    a.rel='noopener noreferrer'
    a.target='_blank'
  }
  for(const pre of fragment.querySelectorAll('pre')) {
    const copy=copyButton(()=>pre.textContent||'')
    copy.classList.add('code-copy')
    pre.prepend(copy)
  }
  for(const table of fragment.querySelectorAll('table')) {
    const wrap=el('div','table-wrap')
    table.replaceWith(wrap)
    wrap.append(table)
  }
  host.replaceChildren(fragment)
}

export function download(f:FileRef) {
  const a=el('a','btn row',icon(Download),tr('下载'))
  a.href=fileUrl(f)
  a.download=f.name
  return a
}
export async function preview(f:FileRef) {
  const area=el('div','preview',tr('正在读取…'))
  const d=modal(f.name,area,el('div','row',el('span','grow'),download(f)))
  d.classList.add('file-window')
  const abort=new AbortController()
  d.addEventListener('close',()=>abort.abort())
  try{
    const res=await fetch(fileUrl(f),{signal:abort.signal})
    if(!res.ok)throw new Error(tr('无法读取此文件'))
    const blob=await res.blob()
    const ext=f.name.split('.').pop()?.toLowerCase()||''
    const types:Record<string,string>={jpg:'image/jpeg',jpeg:'image/jpeg',png:'image/png',webp:'image/webp',gif:'image/gif',pdf:'application/pdf'}
    if(Object.hasOwn(types,ext)){
      const uri=URL.createObjectURL(blob.slice(0,blob.size,types[ext]))
      d.addEventListener('close',()=>URL.revokeObjectURL(uri))
      if(ext==='pdf') {
        const a=el('a','link',tr('在浏览器中预览 PDF'))
        a.target='_blank'
        a.rel='noopener noreferrer'
        a.href=uri
        area.replaceChildren(a)
      }else{
        const img=el('img')
        img.alt=f.name
        img.src=uri
        area.replaceChildren(img)
      }
      return
    }
    const text=await blob.slice(0,512*1024).text()
    if(text.includes('\0')){area.textContent=tr('请下载后使用本地应用查看。');return}
    area.classList.add('markdown')
    if(['md','markdown'].includes(ext))markdown(area,text)
    else {
      let source=text
      if(ext==='json'){try{source=JSON.stringify(JSON.parse(text),null,2)}catch{}}
      area.replaceChildren(el('pre','',source))
    }
    if(blob.size>512*1024)area.prepend(el('small','warning',tr('仅显示前 512 KB，可下载完整文件。')))
  }catch(e){area.textContent=(e as Error).message}
}
