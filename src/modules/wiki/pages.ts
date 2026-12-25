import {createHash} from 'node:crypto'
import {isDeepStrictEqual} from 'node:util'
import {parseDocument,isMap} from 'yaml'
import {ensure,required} from '../../contracts/errors.ts'
import type {Blob,Vault} from './git.ts'

export const sha=(text:string)=>createHash('sha256').update(text).digest('hex')
type RecordValue=Record<string,unknown>
const front=/^\uFEFF?---[ \t]*\r?\n([\s\S]*?)^---[ \t]*(?:\r?\n|$)/m
function parse(raw:string) {
  const m=front.exec(raw)
  if(!m||m.index!==0)return {body:raw,header:'',meta:{} as RecordValue,doc:undefined}
  const doc=parseDocument(m[1],{prettyErrors:false})
  ensure(!doc.errors.length&&(!doc.contents||isMap(doc.contents)),'请检查页面的 YAML 文件头。')
  const meta:RecordValue=doc.toJS({maxAliasCount:32})??{}
  return {body:raw.slice(m[0].length),header:m[1],meta,doc}
}
export function locked(body:string) {
  return [
    ...body.matchAll(/<!--\s*tycho:human-locked(?::[\w.-]+)?\s*-->[\s\S]*?(?:<!--\s*\/tycho:human-locked\s*-->|$)/g),
    ...body.matchAll(/^##[ \t]+My Notes[ \t]*\r?$[\s\S]*?(?=^##[ \t]|(?![\s\S]))/img)
  ].map(m=>m[0].trimEnd())
}
function field(value:unknown,fallback=''){return typeof value==='string'?value.trim():fallback}
export function markdown(path:string) {
  const parts=required(path,'Markdown 路径',500).split('/')
  ensure(parts.every(part=>part&&!part.startsWith('.')&&!/[. ]$|[\\:*?"<>|@\x00-\x1f]/.test(part)&&
    !/^(con|aux|prn|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))&&/\.md$/i.test(path),'请使用仓库内的相对 Markdown 路径，如 notes/setup.md。')
  return path
}
export function allowed(v:Vault,project:string,path:string,write=false) {
  const room=/^projects\/([^/]+)\//i.exec(path)
  if(room)return room[1]===project
  return !write||v.writePrefixes?.some(prefix=>path.startsWith(prefix+'/'))
}
export function describe(file:Blob,commit:string,v:Vault) {
  const {meta,header,body}=parse(file.content)
  const {path,blob}=file
  const page_id=field(meta.page_id,field(meta.id))||path.replace(/\.md$/i,'')
  const content_sha256=sha(file.content)
  const title=field(meta.title)||/^#[ \t]+(.+)$/m.exec(body)?.[1]?.trim()||page_id
  const summary=field(meta.summary)||body.replace(/^#+.*$/gm,'').trim().split(/\n\s*\n/)[0].slice(0,240)
  return {
    path,blob,commit,page_id,id:page_id,vault_id:v.id,vault_name:v.name,cite:'wiki:'+v.id+'/'+path+'@'+commit,
    title,summary,status:field(meta.status)||'active',loading:field(meta.loading)||'on_demand',
    owner:meta.owner,scope:meta.scope,projects:meta.projects,machines:meta.machines,review_after:meta.review_after,
    search_phrases:meta.search_phrases,sources:meta.sources,superseded_by:meta.superseded_by,
    links:[...new Set(Array.from(body.matchAll(/\[\[([^#|\]]+)(?:[|#][^\]]*)?\]\]/g),m=>m[1].trim()))],
    body,raw_frontmatter:header,locked_sections:locked(body),content_sha256,
    base_content_sha256:content_sha256,base_blob:blob,base_commit:commit,
    mutation_version:parseInt(content_sha256.slice(0,12),16)
  }
}
export type Page=ReturnType<typeof describe>
export function visible(page:Page,v:Vault,project:string) {
  const p=page.projects
  return allowed(v,project,page.path)&&(p==null||p===project||Array.isArray(p)&&(!p.length||p.includes(project)))
}
export function summary(p:Page){
  const {title,path,summary,page_id,cite,vault_id,status,loading,review_after,commit}=p
  return {title,path,summary,page_id,cite,vault_id,status,loading,review_after,commit,
    stale:typeof review_after==='string'&&Date.parse(review_after)<Date.now()}
}

function combine(prev:string,body:string,patch:RecordValue) {
  const old=parse(prev)
  const keys=Object.keys(patch)
  if(!keys.length)return prev.slice(0,prev.length-old.body.length)+body
  const doc=old.doc??parseDocument('{}')
  for(const key of keys)doc.set(key,patch[key])
  const eol=prev.includes('\r\n')?'\r\n':'\n'
  const header=doc.toString({lineWidth:0}).replace(/\n/g,eol)
  return (prev.startsWith('\uFEFF')?'\uFEFF':'')+'---'+eol+header+'---'+eol+body
}
export function change(project:string,old:Blob|undefined,page:Page|undefined,a:RecordValue,manual:boolean) {
  ensure(!a.action||['upsert','deprecate'].includes(String(a.action)),'请保存或废弃页面')
  if(page) {
    const checks=[['base_content_sha256',page.content_sha256],['base_blob',page.blob],['base_mutation_version',page.mutation_version],['base_commit',page.commit]] as const
    const provided=checks.filter(([k])=>a[k]!=null)
    ensure(provided.length>0&&provided.every(([k,expected])=>a[k]===expected),'原页面发生变化或未提供版本。请重新读取后比较，草稿仍可保留。',409)
    if(!manual)ensure(page.loading!=='resident'&&page.status!=='deprecated','常驻或废弃的页面请在知识与技能中编辑。')
  }else{
    ensure(a.action!=='deprecate'&&!a.base_blob&&!a.base_content_sha256&&a.base_mutation_version==null,'原页面不存在，请重新读取。',409)
  }
  if(a.action==='deprecate')return combine(old!.content,page!.body,{
    status:'deprecated',...a.superseded_by?{superseded_by:required(a.superseded_by,'替代页面')}:{}
  })
  const text=required(a.content,'Markdown 正文',1_900_000)
  const next=parse(text)
  if(manual)return text
  if(old) {
    const before=parse(old.content)
    for(const key of ['owner','scope','projects','machines','id','page_id']){
      if(Object.hasOwn(next.meta,key))ensure(isDeepStrictEqual(before.meta[key],next.meta[key]),'请保留原有页面身份与访问范围。')
    }
    const after=locked(next.body)
    for(const block of page!.locked_sections) {
      const i=after.indexOf(block)
      ensure(i!==-1,'请原样保留 My Notes 和人工锁定区块。')
      after.splice(i,1)
    }
  }else{
    ensure(!next.meta.machines&&(!next.meta.projects||isDeepStrictEqual(next.meta.projects,[project])),'请勿变更新页面的项目范围。')
  }
  ensure(next.meta.loading!=='resident','常驻资料请在知识与技能中手动编辑。')
  return old?combine(old.content,next.body,next.meta):text
}
